import { spawn, type ChildProcess } from "node:child_process";
import { BASH_OUTPUT_BUFFER_CHARS } from "../config/constants.js";
import { killProcessTree, truncate } from "../util.js";

export interface BackgroundTaskInfo {
  id: string;
  command: string;
  status: "running" | "done" | "error";
  startedAt: number;
  endedAt?: number;
  exitCode?: number | null;
  signal?: string | null;
  /** True once detached (Ctrl+B) or started in the background by the agent. */
  backgrounded: boolean;
  output: string;
}

const NOTIFICATION_OUTPUT_CHARS = 2_000;

function xmlEscape(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

interface RunningExec {
  info: BackgroundTaskInfo;
  child: ChildProcess;
  timer?: ReturnType<typeof setTimeout>;
  onAbort?: () => void;
  signal?: AbortSignal;
  termination?: NodeJS.Signals;
  resolveForeground?: (text: string) => void;
  done: Promise<void>;
  finishDone: () => void;
}

export interface SpawnBashOptions {
  command: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  /** Kill after this long; null = no timeout (agent-started background default). */
  timeoutMs: number | null;
  background: boolean;
}

/**
 * Owns bash child processes so a foreground command can be detached
 * mid-flight (Ctrl+B) or started in the background by the agent.
 * Completed background tasks queue a <bash_notification> for the agent.
 */
export class BackgroundTaskManager {
  private execs = new Map<string, RunningExec>();
  private notifications: string[] = [];
  private counter = 0;
  private foreground?: RunningExec;
  private listeners = new Set<() => void>();

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(): void {
    for (const l of this.listeners) l();
  }

  list(): BackgroundTaskInfo[] {
    return [...this.execs.values()]
      .map((e) => ({ ...e.info, output: e.info.output }))
      .sort((a, b) => a.startedAt - b.startedAt);
  }

  get(id: string): BackgroundTaskInfo | undefined {
    const e = this.execs.get(id);
    return e ? { ...e.info } : undefined;
  }

  hasRunning(): boolean {
    return [...this.execs.values()].some((e) => e.info.status === "running");
  }

  hasNotifications(): boolean {
    return this.notifications.length > 0;
  }

  drainNotifications(): string[] {
    const out = this.notifications;
    this.notifications = [];
    return out;
  }

  /** Resolve once every currently-running task has finished. */
  async waitForAll(): Promise<void> {
    const running = [...this.execs.values()].filter((e) => e.info.status === "running");
    await Promise.allSettled(running.map((e) => e.done));
  }

  kill(id: string): boolean {
    const exec = this.execs.get(id);
    if (!exec || exec.info.status !== "running") return false;
    try {
      exec.termination = "SIGTERM";
      killProcessTree(exec.child, "SIGTERM");
      return true;
    } catch {
      return false;
    }
  }

  /** Detach the current foreground bash exec, if any. Returns its task id. */
  backgroundForeground(): string | null {
    const exec = this.foreground;
    if (!exec || exec.info.status !== "running") return null;
    this.detach(exec);
    return exec.info.id;
  }

  private detach(exec: RunningExec): void {
    if (exec.info.backgrounded) return;
    exec.info.backgrounded = true;
    if (exec.timer) clearTimeout(exec.timer);
    exec.timer = undefined;
    if (exec.onAbort && exec.signal) exec.signal.removeEventListener("abort", exec.onAbort);
    exec.onAbort = undefined;
    if (this.foreground === exec) this.foreground = undefined;
    const resolve = exec.resolveForeground;
    exec.resolveForeground = undefined;
    if (resolve) {
      const out = exec.info.output.trim() ? `\n${truncate(exec.info.output)}` : "";
      resolve(
        `$ ${exec.info.command}\n[moved to background as ${exec.info.id}; still running — you will be notified when it completes]${out}`,
      );
    }
    this.emit();
  }

  spawnBash(opts: SpawnBashOptions): { id: string; foregroundPromise?: Promise<string> } {
    const id = `bash-${++this.counter}`;
    const child = spawn("bash", ["-c", opts.command], { cwd: opts.cwd, env: opts.env });
    const info: BackgroundTaskInfo = {
      id,
      command: opts.command,
      status: "running",
      startedAt: Date.now(),
      backgrounded: opts.background,
      output: "",
    };
    let finishDone!: () => void;
    const done = new Promise<void>((resolve) => {
      finishDone = resolve;
    });
    const exec: RunningExec = { info, child, signal: opts.signal, done, finishDone };
    this.execs.set(id, exec);

    let foregroundPromise: Promise<string> | undefined;
    if (!opts.background) {
      this.foreground = exec;
      foregroundPromise = new Promise<string>((resolve) => {
        exec.resolveForeground = resolve;
      });
    }

    if (opts.timeoutMs !== null) {
      exec.timer = setTimeout(() => {
        exec.termination = "SIGKILL";
        killProcessTree(child, "SIGKILL");
      }, opts.timeoutMs);
    }
    if (opts.signal && !opts.background) {
      exec.onAbort = () => {
        exec.termination = "SIGTERM";
        killProcessTree(child, "SIGTERM");
      };
      opts.signal.addEventListener("abort", exec.onAbort, { once: true });
    }
    const collect = (d: Buffer) => {
      info.output += d.toString();
      if (info.output.length > BASH_OUTPUT_BUFFER_CHARS) {
        info.output = info.output.slice(-BASH_OUTPUT_BUFFER_CHARS);
      }
    };
    child.stdout?.on("data", collect);
    child.stderr?.on("data", collect);

    const cleanup = () => {
      if (exec.timer) clearTimeout(exec.timer);
      exec.timer = undefined;
      if (exec.onAbort && exec.signal) exec.signal.removeEventListener("abort", exec.onAbort);
      exec.onAbort = undefined;
    };
    child.on("error", (err) => {
      cleanup();
      info.status = "error";
      info.endedAt = Date.now();
      if (this.foreground === exec) this.foreground = undefined;
      const text = `$ ${info.command}\n[failed to start: ${err.message}]`;
      if (info.backgrounded) this.notify(exec, `failed to start: ${err.message}`);
      exec.resolveForeground?.(text);
      exec.resolveForeground = undefined;
      finishDone();
      this.emit();
    });
    child.on("close", (code, rawSignal) => {
      cleanup();
      const signal = rawSignal ?? exec.termination ?? null;
      info.exitCode = code;
      info.signal = signal;
      info.endedAt = Date.now();
      info.status = code === 0 && !signal ? "done" : "error";
      if (this.foreground === exec) this.foreground = undefined;
      const status = signal ? `killed by ${signal} (timeout or interrupted)` : `exit ${code}`;
      if (info.backgrounded) this.notify(exec, status);
      const out = info.output.trim() ? `\n${info.output}` : "";
      exec.resolveForeground?.(truncate(`$ ${info.command}\n[${status}]${out}`));
      exec.resolveForeground = undefined;
      finishDone();
      this.emit();
    });

    this.emit();
    return { id, foregroundPromise };
  }

  private notify(exec: RunningExec, status: string): void {
    const { info } = exec;
    const secs = Math.max(0, Math.round(((info.endedAt ?? Date.now()) - info.startedAt) / 1000));
    const tail = truncate(info.output.trim(), NOTIFICATION_OUTPUT_CHARS);
    this.notifications.push(
      [
        "<bash_notification>",
        `<task_id>${info.id}</task_id>`,
        `<command>${xmlEscape(info.command)}</command>`,
        `<status>${xmlEscape(status)} · ${secs}s</status>`,
        ...(tail ? [`<output>${xmlEscape(tail)}</output>`] : []),
        "</bash_notification>",
      ].join("\n"),
    );
  }

  /** Kill every running child (process-exit / shutdown path). */
  shutdownSync(): void {
    for (const exec of this.execs.values()) {
      if (exec.info.status !== "running") continue;
      if (exec.timer) clearTimeout(exec.timer);
      exec.termination = "SIGKILL";
      killProcessTree(exec.child, "SIGKILL");
    }
  }
}
