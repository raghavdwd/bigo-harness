import { runAgent, type RunAgentOptions } from "../agent/loop.js";
import type { AskQuestionFn, CostLedger, Message, PermissionFn, Provider, Usage } from "../agent/types.js";
import { buildSystemPrompt } from "../prompt.js";
import { loadActivePromptAddendum } from "../learning/prompts.js";
import type { PermissionMode } from "../permissions.js";
import { truncate } from "../util.js";
import { getSubagentDefs, READONLY_TOOL_NAMES, type SubagentDef } from "./registry.js";
import type { BackgroundTaskManager } from "../tools/background.js";

export type SubagentStatus = "running" | "done" | "error" | "cancelled";

export interface SubagentTaskInfo {
  id: string;
  type: string;
  description: string;
  prompt: string;
  status: SubagentStatus;
  background: boolean;
  withheldTools: string[];
  startedAt: number;
  endedAt?: number;
  /** Current tool activity while running (e.g. `read_file src/auth.ts`). */
  activity?: string;
  result?: string;
  error?: string;
  usage?: Usage;
}

export type SubagentEvent =
  | { type: "start"; task: SubagentTaskInfo }
  | { type: "progress"; task: SubagentTaskInfo; activity: string }
  | { type: "done"; task: SubagentTaskInfo };

/** One-line description of the child's current tool call, for activity feeds. */
export function activityFor(toolName: string, args: Record<string, unknown>): string {
  const str = (k: string) => (typeof args[k] === "string" ? (args[k] as string) : undefined);
  const detail =
    str("path") ?? str("command") ?? str("query") ?? str("pattern") ?? JSON.stringify(args).slice(0, 60);
  const text = `${toolName} ${detail}`.trim();
  return text.length > 90 ? `${text.slice(0, 90)}…` : text;
}

/** Everything a child run needs from its parent run. */
export interface SpawnContext {
  cwd: string;
  provider: Provider;
  providerId: string;
  model: string;
  /** Parent model's context window (tokens) for the 80%-fill compaction gate; undefined = resolve in child or legacy budget. */
  getContextWindowTokens?: () => number | undefined;
  getLastPromptTokens?: () => number | undefined;
  /** Shared spend ledger from the spawning run; child spend counts against the same --max-cost. */
  costLedger?: CostLedger;
  getProvider: (providerId: string) => Provider;
  permission: PermissionFn;
  permissionMode: PermissionMode;
  askQuestion?: AskQuestionFn;
  memorySnapshot?: string;
  scratchDir?: string;
  backgroundTasks?: BackgroundTaskManager;
  signal?: AbortSignal;
  /** Captures a child's mutation targets into the parent turn's file checkpoint. */
  captureForCheckpoint?: (toolName: string, validated: unknown, cwd: string) => void;
  checkpoints?: import("../checkpoint.js").CheckpointStore;
  onSubagentEvent?: (event: SubagentEvent) => void;
  onSubagentToolCall?: RunAgentOptions["onToolCall"];
  onSubagentToolResult?: RunAgentOptions["onToolResult"];
}

interface TaskRecord {
  info: SubagentTaskInfo;
  controller: AbortController;
  promise: Promise<SubagentTaskInfo>;
  messages?: Message[];
  toolCalls: number;
  activities: string[];
  partialText: string;
}

export interface SubagentTaskSnapshot extends SubagentTaskInfo {
  toolCalls: number;
  recentActivities: string[];
  partialText: string;
}

/** Human-readable mid-flight progress report for one subagent task. */
export function formatTaskStatus(snap: SubagentTaskSnapshot): string {
  const elapsed = Math.max(0, Math.round(((snap.endedAt ?? Date.now()) - snap.startedAt) / 1000));
  const lines = [
    `${snap.id} (${snap.type}) · ${snap.status} · ${snap.background ? "background" : "foreground"} · ${elapsed}s`,
    `Task: ${snap.description}`,
    `Tool calls so far: ${snap.toolCalls}`,
  ];
  if (snap.recentActivities.length) {
    lines.push("Recent activity:");
    for (const a of snap.recentActivities.slice(-5)) lines.push(`- ${a}`);
  }
  if (snap.status === "running" && snap.partialText.trim()) {
    lines.push(`Latest output: ${truncate(snap.partialText.trim().slice(-300), 300)}`);
  }
  if (snap.result) lines.push(`Result: ${truncate(snap.result, 500)}`);
  if (snap.error) lines.push(`Error: ${snap.error}`);
  return lines.join("\n");
}

const DEFAULT_TASK_TIMEOUT_MS = 300_000;
const NOTIFICATION_RESULT_CHARS = 8_000;

function xmlEscape(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export class SubagentManager {
  private tasks = new Map<string, TaskRecord>();
  private notifications: string[] = [];
  private notificationWaiters: Array<() => void> = [];
  private counter = 0;
  readonly maxConcurrentBackground: number;

  constructor(
    private opts: { cwd: string; env?: NodeJS.ProcessEnv; maxConcurrentBackground?: number },
  ) {
    this.maxConcurrentBackground = opts.maxConcurrentBackground ?? 3;
  }

  getDefs(): SubagentDef[] {
    return getSubagentDefs(this.opts.cwd, this.opts.env);
  }

  listTasks(): SubagentTaskInfo[] {
    return [...this.tasks.values()]
      .map((r) => ({ ...r.info }))
      .sort((a, b) => b.startedAt - a.startedAt);
  }

  private snapshot(record: TaskRecord): SubagentTaskSnapshot {
    return {
      ...record.info,
      toolCalls: record.toolCalls,
      recentActivities: [...record.activities],
      partialText: record.partialText,
    };
  }

  getTaskStatus(id: string): SubagentTaskSnapshot | undefined {
    const record = this.tasks.get(id);
    return record ? this.snapshot(record) : undefined;
  }

  listTaskStatuses(): SubagentTaskSnapshot[] {
    return [...this.tasks.values()]
      .map((r) => this.snapshot(r))
      .sort((a, b) => b.startedAt - a.startedAt);
  }

  private activeBackgroundCount(): number {
    return [...this.tasks.values()].filter((r) => r.info.background && r.info.status === "running").length;
  }

  async waitForTask(id: string): Promise<SubagentTaskInfo> {
    const record = this.tasks.get(id);
    if (!record) throw new Error(`Unknown subagent task: ${id}`);
    return record.promise;
  }

  cancel(id: string): boolean {
    const record = this.tasks.get(id);
    if (!record || record.info.status !== "running") return false;
    record.controller.abort();
    return true;
  }

  cancelAll(): void {
    for (const r of this.tasks.values()) {
      if (r.info.status === "running") r.controller.abort();
    }
  }

  drainNotifications(): string[] {
    const out = this.notifications;
    this.notifications = [];
    return out;
  }

  hasRunningBackground(): boolean {
    return this.activeBackgroundCount() > 0;
  }

  /** Resolves with the next batch of completion notifications (or [] on abort). */
  waitForNextNotification(signal?: AbortSignal): Promise<string[]> {
    if (this.notifications.length) return Promise.resolve(this.drainNotifications());
    return new Promise((resolve) => {
      const done = () => {
        signal?.removeEventListener("abort", done);
        resolve(this.drainNotifications());
      };
      this.notificationWaiters.push(done);
      signal?.addEventListener("abort", done, { once: true });
    });
  }

  private startTask(
    def: SubagentDef,
    prompt: string,
    description: string,
    parent: SpawnContext,
    background: boolean,
  ): TaskRecord {
    if (background && this.activeBackgroundCount() >= this.maxConcurrentBackground) {
      throw new Error(
        `Too many background subagents running (max ${this.maxConcurrentBackground}). Wait for one to finish or run in the foreground.`,
      );
    }
    const readonly = new Set<string>(READONLY_TOOL_NAMES);
    const withoutDelegate = def.tools.filter((t) => t !== "delegate");
    const withheld = background ? withoutDelegate.filter((t) => !readonly.has(t)) : [];
    const effectiveTools = withoutDelegate.filter((t) => !withheld.includes(t));

    const id = `${def.id}-${++this.counter}`;
    const controller = new AbortController();
    const info: SubagentTaskInfo = {
      id,
      type: def.id,
      description,
      prompt,
      status: "running",
      background,
      withheldTools: withheld,
      startedAt: Date.now(),
    };
    const record: TaskRecord = {
      info,
      controller,
      promise: Promise.resolve(info),
      toolCalls: 0,
      activities: [],
      partialText: "",
    };
    this.tasks.set(id, record);
    record.promise = this.execute(record, def, prompt, effectiveTools, withheld.length > 0, parent);
    return record;
  }

  async runForeground(
    def: SubagentDef,
    prompt: string,
    description: string,
    parent: SpawnContext,
  ): Promise<SubagentTaskInfo> {
    return this.startTask(def, prompt, description, parent, false).promise;
  }

  spawnBackground(
    def: SubagentDef,
    prompt: string,
    description: string,
    parent: SpawnContext,
  ): SubagentTaskInfo {
    const record = this.startTask(def, prompt, description, parent, true);
    return { ...record.info };
  }

  private buildChildPrompt(
    def: SubagentDef,
    parent: SpawnContext,
    withheldNote: boolean,
  ): string {
    const base = buildSystemPrompt(parent.cwd, {
      env: this.opts.env,
      permissionMode: parent.permissionMode,
      includeSubagents: false,
      includeTodoRule: false,
      includeSkills: def.tools.includes("skill"),
      memorySnapshot: parent.memorySnapshot,
      scratchDir: !withheldNote && def.tools.includes("scratchpad") ? parent.scratchDir : undefined,
      promptAddendum: loadActivePromptAddendum(parent.cwd, this.opts.env),
    });
    const parts = [
      base,
      "",
      `You are a BigO subagent of type \`${def.id}\`, working autonomously on the task below.`,
      def.systemPrompt,
    ];
    if (withheldNote) {
      parts.push(
        "",
        "Note: this is a background run, so mutating tools are withheld — work read-only and report what should be changed instead of changing it.",
      );
    }
    parts.push(
      "",
      "Return only your final summary for the main agent: findings/results, files touched (if any), verification performed, and anything uncertain. Be concise; the main agent has not seen your intermediate tool calls.",
    );
    return parts.join("\n");
  }

  private async execute(
    record: TaskRecord,
    def: SubagentDef,
    prompt: string,
    effectiveTools: string[],
    withheldNote: boolean,
    parent: SpawnContext,
  ): Promise<SubagentTaskInfo> {
    const { info, controller } = record;
    parent.onSubagentEvent?.({ type: "start", task: { ...info } });

    const onParentAbort = () => controller.abort();
    if (parent.signal?.aborted) controller.abort();
    parent.signal?.addEventListener("abort", onParentAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), DEFAULT_TASK_TIMEOUT_MS);

    try {
      const provider = def.providerId ? parent.getProvider(def.providerId) : parent.provider;
      const model = def.model ?? parent.model;
      const pricing = await provider.getPricing?.(model).catch(() => undefined);
      const permission: PermissionFn = (req) =>
        parent.permission({ ...req, subagent: { id: info.id, type: def.id } });

      const result = await runAgent({
        provider,
        model,
        cwd: parent.cwd,
        task: prompt,
        systemPrompt: this.buildChildPrompt(def, parent, withheldNote),
        maxSteps: def.maxSteps,
        contextWindowTokens: (!def.model || def.model === parent.model) && (!def.providerId || def.providerId === parent.providerId) ? parent.getContextWindowTokens?.() : undefined,
        lastPromptTokens: (!def.model || def.model === parent.model) && (!def.providerId || def.providerId === parent.providerId) ? parent.getLastPromptTokens?.() : undefined,
        costLedger: parent.costLedger,
        pricing,
        permission,
        checkpoints: parent.checkpoints,
        captureForCheckpoint: parent.captureForCheckpoint,
        readFiles: new Set<string>(),
        signal: controller.signal,
        onToolCall: (name, args, callId) => {
          parent.onSubagentToolCall?.(name, args, callId, info.id);
          info.activity = activityFor(name, args);
          record.toolCalls++;
          record.activities.push(info.activity);
          if (record.activities.length > 10) record.activities.shift();
          parent.onSubagentEvent?.({ type: "progress", task: { ...info }, activity: info.activity });
        },
        onToolResult: (name, output, isError, callId) =>
          parent.onSubagentToolResult?.(name, output, isError, callId, info.id),
        onText: (delta) => {
          record.partialText = (record.partialText + delta).slice(-2000);
        },
        // Foreground children ask the user (same Yes/No picker as the main
        // agent) before stopping at the step limit; background ones stop and
        // report partial results instead of interrupting.
        confirmContinuation:
          !withheldNote && parent.askQuestion
            ? async () =>
                parent.askQuestion!({
                  question: `Subagent ${def.id} (${info.id}) reached its ${def.maxSteps}-step limit and is still working. Continue?`,
                  options: ["No", "Yes"],
                  optionsOnly: true,
                })
            : undefined,
        allowedTools: new Set(effectiveTools),
        agentDepth: 1,
        subagentManager: this,
        getProvider: parent.getProvider,
        providerId: def.providerId ?? parent.providerId,
        permissionMode: parent.permissionMode,
        scratchDir: withheldNote ? undefined : parent.scratchDir,
        backgroundTasks: withheldNote ? undefined : parent.backgroundTasks,
      });
      record.messages = result.messages;
      info.usage = result.usage;
      info.status = result.interrupted ? "cancelled" : "done";
      info.result = truncate(result.text || "(no output)", 20_000);
    } catch (err) {
      info.status = controller.signal.aborted ? "cancelled" : "error";
      info.error = (err as Error).message;
      info.result = info.error;
    } finally {
      clearTimeout(timer);
      parent.signal?.removeEventListener("abort", onParentAbort);
      info.activity = undefined;
      info.endedAt = Date.now();
      if (info.status === "running") info.status = "done";
    }

    const snapshot = { ...info };
    parent.onSubagentEvent?.({ type: "done", task: snapshot });
    if (info.background) {
      this.notifications.push(
        [
          "<task_notification>",
          `<task_id>${xmlEscape(info.id)}</task_id>`,
          `<subagent_type>${xmlEscape(info.type)}</subagent_type>`,
          `<status>${info.status}</status>`,
          `<description>${xmlEscape(truncate(info.description, 200))}</description>`,
          "<summary>",
          xmlEscape(truncate(info.result ?? info.error ?? "", NOTIFICATION_RESULT_CHARS)),
          "</summary>",
          "</task_notification>",
        ].join("\n"),
      );
      const waiters = this.notificationWaiters;
      this.notificationWaiters = [];
      for (const w of waiters) w();
    }
    return snapshot;
  }
}
