import fs from "node:fs";
import path from "node:path";
import type { Message } from "./agent/types.js";

export function sessionsDir(): string {
  const base = process.env.AI_HARNESS_HOME ?? path.join(process.env.HOME ?? ".", ".ai-harness");
  return path.join(base, "sessions");
}

export function newSessionId(): string {
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  return `${ts}-${Math.random().toString(36).slice(2, 8)}`;
}

/** JSONL session store: one event per line, inspectable with tail/jq. */
export class SessionStore {
  readonly id: string;
  readonly file: string;

  constructor(id: string = newSessionId()) {
    this.id = id;
    this.file = path.join(sessionsDir(), `${id}.jsonl`);
  }

  append(event: Record<string, unknown>): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.appendFileSync(this.file, JSON.stringify(event) + "\n", "utf8");
  }

  appendMessage(message: Message): void {
    if (message.role === "system") return;
    this.append({ type: "message", message });
  }

  loadMessages(): Message[] {
    if (!fs.existsSync(this.file)) return [];
    const messages: Message[] = [];
    for (const line of fs.readFileSync(this.file, "utf8").split("\n").filter(Boolean)) {
      try {
        const ev = JSON.parse(line);
        if (ev.type === "clear") messages.length = 0;
        else if (ev.type === "message") messages.push(ev.message as Message);
      } catch {
        // skip corrupt lines
      }
    }
    return messages;
  }

  static latestId(): string | undefined {
    const dir = sessionsDir();
    if (!fs.existsSync(dir)) return undefined;
    const files = fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl")).sort();
    const last = files[files.length - 1];
    return last ? last.replace(/\.jsonl$/, "") : undefined;
  }
}
