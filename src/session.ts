import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { addUsage, type Message, type Usage } from "./agent/types.js";
import { limitToolResultForContext, repairOrphanedToolMessages } from "./agent/context.js";
import { resolveHarnessHome } from "./config/env.js";
import { isImage, MAX_IMAGE_BYTES, MAX_REQUEST_IMAGE_BYTES, MAX_REQUEST_IMAGES, type DraftImage, type ImageAttachment } from "./images.js";

export function sessionsDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveHarnessHome(env), "sessions");
}

export function newSessionId(): string {
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  return `${ts}-${Math.random().toString(36).slice(2, 8)}`;
}

function contextFingerprint(message: Message): string {
  return createHash("sha256").update(JSON.stringify(message)).digest("hex");
}

interface ContextUpdate {
  index: number;
  fingerprint: string;
  content: string;
}

export interface CompletedTurn {
  fromMessage: number;
  elapsedMs: number;
}

export interface SessionInfo {
  id: string;
  file: string;
  modifiedAt: number;
  /** Project directory recorded in the session's meta/resume events, if any. */
  cwd?: string;
  projectLabel: string;
  messageCount: number;
  preview: string;
  draftPreview?: string;
}

function draftPath(dir: string, file: string): string {
  const key = createHash("sha256").update(path.relative(dir, file)).digest("hex");
  return path.join(dir, "drafts", key);
}

function readDraft(file: string): string {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

function parseSessionFile(file: string): { cwd?: string; messageCount: number; preview: string } {
  let cwd: string | undefined;
  const previews: string[] = [];
  try {
    for (const line of fs.readFileSync(file, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const ev = JSON.parse(line);
        if (!cwd && (ev.type === "meta" || ev.type === "resume") && typeof ev.cwd === "string") {
          cwd = ev.cwd;
        } else if (ev.type === "message") {
          const m = ev.message as Message;
          let p = "";
          if ((m.role === "user" || m.role === "assistant") && typeof m.content === "string" && m.content.trim()) {
            p = m.content.replace(/\s+/g, " ").trim().slice(0, 140);
          } else if (m.role === "user" && Array.isArray(m.images) && m.images.length) {
            p = "(image attachment)";
          }
          previews.push(p);
        } else if (ev.type === "clear") {
          previews.length = 0;
        } else if (ev.type === "rewind" && Number.isInteger(ev.toMessageCount)) {
          previews.length = Math.min(previews.length, Math.max(0, ev.toMessageCount));
        }
      } catch {
        // skip corrupt lines
      }
    }
  } catch {
    // unreadable session file: treated as empty
  }
  const messageCount = previews.length;
  // Last non-empty preview, so a truncation doesn't surface a stale one.
  let preview = "";
  for (let i = previews.length - 1; i >= 0; i--) {
    if (previews[i]) {
      preview = previews[i];
      break;
    }
  }
  return { cwd, messageCount, preview };
}

/** All sessions, most recently active first. */
export function listSessions(env: NodeJS.ProcessEnv = process.env): SessionInfo[] {
  const dir = sessionsDir(env);
  let files: string[];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
  } catch {
    return [];
  }
  const infos: SessionInfo[] = [];
  for (const f of files) {
    const file = path.join(dir, f);
    let modifiedAt: number;
    try {
      modifiedAt = fs.statSync(file).mtimeMs;
    } catch {
      continue;
    }
    const parsed = parseSessionFile(file);
    const draftPreview = readDraft(draftPath(dir, file)).replace(/\s+/g, " ").trim().slice(0, 140);
    infos.push({
      id: f.replace(/\.jsonl$/, ""),
      file,
      modifiedAt,
      cwd: parsed.cwd,
      projectLabel: parsed.cwd ? path.basename(parsed.cwd) || parsed.cwd : "unknown project",
      messageCount: parsed.messageCount,
      preview: parsed.preview || "(no messages yet)",
      ...(draftPreview ? { draftPreview } : {}),
    });
  }
  return infos.sort((a, b) => b.modifiedAt - a.modifiedAt);
}

/** All sessions recorded for exactly this project directory, most recently active first. */
export function listSessionsForProject(
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): SessionInfo[] {
  const target = path.resolve(cwd);
  return listSessions(env).filter((s) => s.cwd && path.resolve(s.cwd) === target);
}

/** Most recently active session recorded for exactly this project directory. */
export function findLatestSessionForProject(
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): SessionInfo | undefined {
  const target = path.resolve(cwd);
  return listSessions(env).find((s) => s.cwd && path.resolve(s.cwd) === target);
}

/** JSONL session store: one event per line, inspectable with tail/jq. */
export class SessionStore {
  readonly id: string;
  readonly file: string;
  /** Absolute sessions directory (`<home>/sessions`), parent of this file. */
  readonly sessionsDir: string;
  /** Per-session scratchpad directory (`<sessions>/<id>/scratch`), created lazily. */
  readonly scratchDir: string;
  private readonly imageDir: string;

  constructor(id: string = newSessionId(), private readonly cwd = process.cwd()) {
    this.id = id;
    const dir = sessionsDir();
    this.sessionsDir = dir;
    this.file = path.join(dir, `${id}.jsonl`);
    this.scratchDir = path.join(dir, id, "scratch");
    const sessionKey = createHash("sha256").update(path.relative(dir, this.file)).digest("hex");
    this.imageDir = path.join(dir, "attachments", sessionKey);
  }

  exists(): boolean {
    return fs.existsSync(this.file);
  }

  loadDraft(): string {
    return readDraft(draftPath(this.sessionsDir, this.file));
  }

  saveDraft(text: string, cwd: string): void {
    const file = draftPath(this.sessionsDir, this.file);
    if (!text) {
      fs.rmSync(file, { force: true });
      return;
    }
    if (!this.exists()) this.appendRaw({ type: "meta", cwd, createdAt: new Date().toISOString() });
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporary, text, { mode: 0o600 });
      fs.renameSync(temporary, file);
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  }

  append(event: Record<string, unknown>): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    if (!fs.existsSync(this.file)) {
      const meta = { type: "meta", cwd: this.cwd, createdAt: new Date().toISOString() };
      fs.appendFileSync(this.file, `${JSON.stringify(meta)}\n`, "utf8");
    }
    fs.appendFileSync(this.file, `${JSON.stringify(event)}\n`, "utf8");
  }

  private appendRaw(event: Record<string, unknown>): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.appendFileSync(this.file, `${JSON.stringify(event)}\n`, "utf8");
  }

  /** Backfill project metadata on a pre-meta session file being resumed here. */
  ensureMeta(cwd: string = process.cwd()): void {
    if (!this.exists()) return;
    try {
      for (const line of fs.readFileSync(this.file, "utf8").split("\n")) {
        try {
          const ev = JSON.parse(line);
          if (ev.type === "meta" && typeof ev.cwd === "string") return;
        } catch {
          // skip
        }
      }
    } catch {
      return;
    }
    this.appendRaw({ type: "meta", cwd, recovered: true });
  }

  /** Mark this session as the most recently active one (picker selection). */
  touch(cwd: string = process.cwd()): void {
    if (!this.exists()) return;
    this.appendRaw({ type: "resume", cwd, at: new Date().toISOString() });
  }

  appendMessage(message: Message): void {
    if (message.role === "system") return;
    this.append({ type: "message", message });
  }

  appendUserMessage(text: string, draftImages: readonly DraftImage[] = []): Message {
    const message: Message = { role: "user", content: text };
    if (!draftImages.length) {
      this.appendMessage(message);
      return message;
    }
    if (draftImages.length > MAX_REQUEST_IMAGES ||
        draftImages.reduce((sum, image) => sum + image.bytes.length, 0) > MAX_REQUEST_IMAGE_BYTES ||
        !draftImages.every(isImage)) {
      throw new Error("Cannot save invalid or oversized image attachments.");
    }

    fs.mkdirSync(this.imageDir, { recursive: true, mode: 0o700 });
    const created: string[] = [];
    try {
      message.images = draftImages.map(({ bytes, mediaType }) => {
        const id = randomUUID();
        const file = path.join(this.imageDir, id);
        const fd = fs.openSync(file, "wx", 0o600);
        created.push(file);
        try {
          fs.writeFileSync(fd, bytes);
        } finally {
          fs.closeSync(fd);
        }
        return { id, mediaType };
      });
      this.appendMessage(message);
      return message;
    } catch (err) {
      for (const file of created) {
        try {
          fs.unlinkSync(file);
        } catch {
          // Preserve the original error if cleanup also fails.
        }
      }
      throw err;
    }
  }

  readImage(image: ImageAttachment): Buffer | undefined {
    if (typeof image?.id !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(image.id)) return;
    try {
      const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
      const fd = fs.openSync(path.join(this.imageDir, image.id), flags);
      try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || !stat.size || stat.size > MAX_IMAGE_BYTES) return;
        const bytes = Buffer.alloc(stat.size);
        if (fs.readSync(fd, bytes) === bytes.length && isImage({ bytes, mediaType: image.mediaType })) return bytes;
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      // Missing or unreadable attachments are reported when building the request.
    }
  }

  loadMessages(): Message[] {
    return this.readMessages(false);
  }

  loadContextMessages(): Message[] {
    return this.readMessages(true);
  }

  loadTranscript(): { messages: Message[]; completedTurns: Map<number, CompletedTurn> } {
    const completedTurns = new Map<number, CompletedTurn>();
    return { messages: this.readMessages(false, completedTurns), completedTurns };
  }

  appendCompletedTurn(turn: CompletedTurn): void {
    this.append({ type: "turn_completed", ...turn });
  }

  /** Number of `clear` events in this session (checkpoint clear-epoch). */
  clearEpoch(): number {
    let epoch = 0;
    try {
      for (const line of fs.readFileSync(this.file, "utf8").split("\n")) {
        try {
          if (JSON.parse(line).type === "clear") epoch++;
        } catch {
          // skip corrupt lines
        }
      }
    } catch {
      return 0;
    }
    return epoch;
  }

  /** Truncate context to `toMessageCount` messages (append-only rewind event). */
  truncateContext(toMessageCount: number, restoreTranscript = false): void {
    this.append({
      type: "rewind",
      toMessageCount: Math.max(0, Math.floor(toMessageCount)),
      ...(restoreTranscript ? { restoreTranscript: true } : {}),
    });
  }

  appendUsage(usage: Usage): void {
    this.append({ type: "usage", usage });
  }

  loadUsage(): Usage {
    let total: Usage = { promptTokens: 0, completionTokens: 0 };
    let jsonl: string;
    try {
      jsonl = fs.readFileSync(this.file, "utf8");
    } catch {
      return total;
    }
    for (const line of jsonl.split("\n")) {
      try {
        const event = JSON.parse(line);
        if (event.type === "usage" && Number.isFinite(event.usage?.promptTokens) && Number.isFinite(event.usage?.completionTokens)) {
          total = addUsage(total, event.usage as Usage);
        }
      } catch {
        // Skip corrupt lines.
      }
    }
    return total;
  }

  /** Last provider-reported prompt size since the last compaction/clear/rewind; seeds the 80% compaction gate on resume. */
  lastReportedPromptTokens(): number | undefined {
    let lines: string[];
    try {
      lines = fs.readFileSync(this.file, "utf8").split("\n");
    } catch {
      return undefined;
    }
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const event = JSON.parse(lines[i]) as { type?: string; usage?: Usage };
        if (event.type === "compaction" || event.type === "clear" || event.type === "rewind") return undefined;
        if (event.type !== "usage") continue;
        const candidate = event.usage?.lastPromptTokens && event.usage.lastPromptTokens > 0
          ? event.usage.lastPromptTokens
          : event.usage?.promptTokens;
        if (candidate !== undefined && Number.isFinite(candidate) && candidate > 0) return candidate;
      } catch {
        // Skip corrupt lines.
      }
    }
    return undefined;
  }

  appendCompaction(beforeCount: number, summary: Message, tail: Message[]): void {
    this.append({
      type: "compaction",
      beforeCount,
      summary,
      fingerprint: createHash("sha256").update(JSON.stringify(summary)).digest("hex"),
      tail,
    });
  }

  appendContextCheckpoint(before: Message[], after: Message[]): void {
    const updates: ContextUpdate[] = [];
    for (const [index, message] of before.entries()) {
      const replacement = after[index];
      if (replacement === message || typeof replacement?.content !== "string" || replacement.content === message.content) continue;
      updates.push({ index, fingerprint: contextFingerprint(message), content: replacement.content });
    }
    if (updates.length) this.append({ type: "context_checkpoint", updates });
  }

  private readMessages(forContext: boolean, completedTurns?: Map<number, CompletedTurn>): Message[] {
    if (!fs.existsSync(this.file)) return [];
    const messages: Message[] = [];
    const transcript = forContext ? [] as Message[] : undefined;
    for (const line of fs.readFileSync(this.file, "utf8").split("\n").filter(Boolean)) {
      try {
        const ev = JSON.parse(line);
        if (ev.type === "clear") {
          messages.length = 0;
          if (transcript) transcript.length = 0;
          completedTurns?.clear();
        } else if (ev.type === "compaction" && ev.summary && Array.isArray(ev.tail)) {
          if (forContext) {
            messages.length = 0;
            completedTurns?.clear();
            messages.push(ev.summary as Message, ...(ev.tail as Message[]).map(limitToolResultForContext));
          }
          // loadMessages (non-context) keeps the full transcript: the summary
          // and tail are already represented by their original message events.
        } else if (ev.type === "rewind" && Number.isInteger(ev.toMessageCount)) {
          const keep = Math.max(0, ev.toMessageCount);
          if (transcript) transcript.length = Math.min(transcript.length, keep);
          if (transcript && ev.restoreTranscript === true) {
            messages.length = 0;
            for (const message of transcript) messages.push(limitToolResultForContext(message));
          } else {
            messages.length = Math.min(messages.length, keep);
          }
          for (const index of completedTurns?.keys() ?? []) {
            if (index >= messages.length) completedTurns?.delete(index);
          }
        } else if (ev.type === "message") {
          const message = ev.message as Message;
          transcript?.push(message);
          messages.push(forContext ? limitToolResultForContext(message) : message);
        } else if (ev.type === "turn_completed" && completedTurns &&
          Number.isInteger(ev.fromMessage) && ev.fromMessage >= 0 && ev.fromMessage < messages.length &&
          Number.isFinite(ev.elapsedMs) && ev.elapsedMs >= 0) {
          completedTurns.set(messages.length - 1, { fromMessage: ev.fromMessage, elapsedMs: ev.elapsedMs });
        } else if (forContext && ev.type === "context_checkpoint" && Array.isArray(ev.updates)) {
          for (const update of ev.updates as ContextUpdate[]) {
            if (!Number.isInteger(update.index) || typeof update.content !== "string") continue;
            const message = messages[update.index];
            if (message && contextFingerprint(message) === update.fingerprint) {
              messages[update.index] = { ...message, content: update.content };
            }
          }
        }
      } catch {
        // skip corrupt lines
      }
    }
    return forContext ? repairOrphanedToolMessages(messages) : messages;
  }

  static latestId(env: NodeJS.ProcessEnv = process.env): string | undefined {
    return listSessions(env)[0]?.id;
  }
}
