import {
  estimateCost,
  type AskQuestionFn,
  type PermissionFn,
  type Pricing,
  type Provider,
  type Usage,
} from "./types.js";
import type { Message } from "./types.js";
import { DEFAULT_MAX_STEPS, DENIED_ARGS_PREVIEW_CHARS } from "../config/constants.js";
import type { PermissionMode } from "../permissions.js";
import type { SubagentEvent, SubagentManager } from "../subagents/manager.js";
import { getTool, getToolDefinitions } from "../tools/registry.js";
import type { SessionStore } from "../session.js";

export interface RunAgentOptions {
  provider: Provider;
  model: string;
  cwd: string;
  task: string;
  systemPrompt: string;
  history?: Message[];
  maxSteps?: number;
  /** Stop (without executing pending tools) once estimated spend exceeds this USD budget. */
  maxCostUsd?: number;
  pricing?: Pricing;
  permission: PermissionFn;
  askQuestion?: AskQuestionFn;
  signal?: AbortSignal;
  session?: SessionStore;
  /** Restrict this run to these tools (subagents). */
  allowedTools?: ReadonlySet<string>;
  /** 0 = main agent, 1 = subagent (cannot delegate further). */
  agentDepth?: number;
  subagentManager?: SubagentManager;
  getProvider?: (providerId: string) => Provider;
  providerId?: string;
  permissionMode?: PermissionMode;
  onSubagentEvent?: (event: SubagentEvent) => void;
  onText?: (delta: string) => void;
  onToolCall?: (name: string, args: Record<string, unknown>) => void;
  onToolResult?: (name: string, result: string, isError: boolean) => void;
}

export interface RunAgentResult {
  text: string;
  steps: number;
  usage: Usage;
  /** Total estimated/reported spend in USD, if known. */
  costUsd?: number;
  interrupted?: boolean;
  /** Full message list for this run (used to resume subagents later). */
  messages: Message[];
}

/**
 * The harness loop: stream the model, execute any tool calls, feed results
 * back, repeat until the model answers with plain text or steps run out.
 * Tool failures are returned as observations so the model can recover.
 */
export async function runAgent(opts: RunAgentOptions): Promise<RunAgentResult> {
  const maxSteps = opts.maxSteps ?? DEFAULT_MAX_STEPS;
  const tools = getToolDefinitions({
    allowedTools: opts.allowedTools,
    agentDepth: opts.agentDepth ?? 0,
  });
  const userMessage: Message = { role: "user", content: opts.task };
  const messages: Message[] = [
    { role: "system", content: opts.systemPrompt },
    ...(opts.history ?? []),
    userMessage,
  ];
  opts.session?.appendMessage(userMessage);

  const usage: Usage = { promptTokens: 0, completionTokens: 0 };
  let costUsd = 0;
  let costKnown = false;
  const result = (text: string, steps: number, interrupted = false): RunAgentResult => ({
    text,
    steps,
    usage: { ...usage, costUsd: costKnown ? costUsd : undefined },
    costUsd: costKnown ? costUsd : undefined,
    ...(interrupted ? { interrupted: true } : {}),
    messages: [...messages],
  });
  let lastText = "";

  for (let step = 1; step <= maxSteps; step++) {
    if (opts.signal?.aborted) {
      return result(`${lastText}\n[interrupted]`.trim(), step - 1, true);
    }
    // Deliver finished background-subagent results into the parent context.
    if ((opts.agentDepth ?? 0) === 0 && opts.subagentManager) {
      for (const note of opts.subagentManager.drainNotifications()) {
        const m: Message = { role: "user", content: note };
        messages.push(m);
        opts.session?.appendMessage(m);
      }
    }
    let response;
    try {
      response = await opts.provider.stream(opts.model, messages, tools, opts.onText ?? (() => {}), opts.signal);
    } catch (err) {
      if (opts.signal?.aborted) return result(`${lastText}\n[interrupted]`.trim(), step, true);
      throw err;
    }
    if (response.usage) {
      usage.promptTokens += response.usage.promptTokens;
      usage.completionTokens += response.usage.completionTokens;
      const stepCost = estimateCost(response.usage, opts.pricing);
      if (stepCost !== undefined) {
        costKnown = true;
        costUsd += stepCost;
      }
    }
    lastText = response.content;

    const assistant: Message = {
      role: "assistant",
      content: response.content || null,
      ...(response.toolCalls.length ? { tool_calls: response.toolCalls } : {}),
    };
    messages.push(assistant);
    opts.session?.appendMessage(assistant);

    if (opts.maxCostUsd !== undefined && costKnown && costUsd > opts.maxCostUsd) {
      return result(
        `${lastText}\n[stopped: cost budget $${opts.maxCostUsd} exceeded ($${costUsd.toFixed(6)} spent); pending tool calls not executed]`.trim(),
        step,
      );
    }

    if (response.toolCalls.length === 0) {
      // Background results still in flight (or landed during the final model
      // call): collect them, inject, and let the model synthesize instead of
      // ending the turn early.
      if ((opts.agentDepth ?? 0) === 0 && opts.subagentManager) {
        let notes = opts.subagentManager.drainNotifications();
        if (!notes.length && opts.subagentManager.hasRunningBackground()) {
          notes = await opts.subagentManager.waitForNextNotification(opts.signal);
        }
        if (opts.signal?.aborted) {
          return result(`${lastText}\n[interrupted]`.trim(), step, true);
        }
        if (notes.length) {
          for (const note of notes) {
            const m: Message = { role: "user", content: note };
            messages.push(m);
            opts.session?.appendMessage(m);
          }
          step--; // notification rounds don't consume the step budget
          continue;
        }
      }
      return result(lastText, step);
    }

    // Parallel-safe calls (reads, web, delegate) run concurrently in batches;
    // mutating tools stay sequential and in order.
    let callIndex = 0;
    while (callIndex < response.toolCalls.length) {
      const call = response.toolCalls[callIndex];
      const spec = getTool(call.function.name, {
        allowedTools: opts.allowedTools,
        agentDepth: opts.agentDepth ?? 0,
      });
      const pushResult = (tc: (typeof response.toolCalls)[number], content: string) => {
        const toolMessage: Message = {
          role: "tool",
          content,
          tool_call_id: tc.id,
          name: tc.function.name,
        };
        messages.push(toolMessage);
        opts.session?.appendMessage(toolMessage);
      };
      if (spec?.parallelSafe) {
        const group = [call];
        let j = callIndex + 1;
        while (
          j < response.toolCalls.length &&
          getTool(response.toolCalls[j].function.name, {
            allowedTools: opts.allowedTools,
            agentDepth: opts.agentDepth ?? 0,
          })?.parallelSafe
        ) {
          group.push(response.toolCalls[j]);
          j++;
        }
        const results = await Promise.all(
          group.map((c) => executeToolCall(c.function.arguments, c.function.name, opts)),
        );
        results.forEach((r, k) => pushResult(group[k], r.content));
        callIndex = j;
      } else {
        const r = await executeToolCall(call.function.arguments, call.function.name, opts);
        pushResult(call, r.content);
        callIndex++;
      }
    }
  }

  return result(`${lastText}\n[stopped: max steps (${maxSteps}) reached]`, maxSteps);
}

async function executeToolCall(
  rawArgs: string,
  name: string,
  opts: RunAgentOptions,
): Promise<{ content: string; isError: boolean }> {
  const done = (content: string, isError: boolean) => {
    opts.onToolResult?.(name, content, isError);
    return { content, isError };
  };

  let args: Record<string, unknown>;
  try {
    args = JSON.parse(rawArgs || "{}");
  } catch (err) {
    return done(`Invalid JSON arguments for ${name}: ${(err as Error).message}`, true);
  }

  const tool = getTool(name, {
    allowedTools: opts.allowedTools,
    agentDepth: opts.agentDepth ?? 0,
  });
  if (!tool) {
    return done(
      `Unknown tool: ${name}. Available: ${getToolDefinitions({ allowedTools: opts.allowedTools, agentDepth: opts.agentDepth ?? 0 }).map((t) => t.function.name).join(", ")}`,
      true,
    );
  }

  opts.onToolCall?.(name, args);

  let validated: unknown;
  try {
    validated = tool.schema.parse(args);
  } catch (err) {
    return done(`Error in ${name}: ${(err as Error).message}`, true);
  }

  let preview: string | undefined;
  try {
    preview = tool.preview?.(validated as never, { cwd: opts.cwd, signal: opts.signal });
  } catch {
    preview = undefined; // preview is best-effort; execute() surfaces the real error
  }

  if (tool.requiresPermission && !(await opts.permission({ toolName: name, args, preview }))) {
    return done(`Permission denied for ${name} with args ${JSON.stringify(args).slice(0, DENIED_ARGS_PREVIEW_CHARS)}.`, true);
  }

  try {
    const output = await tool.execute(validated, {
      cwd: opts.cwd,
      signal: opts.signal,
      askQuestion: opts.askQuestion,
      subagents:
        opts.subagentManager && (opts.agentDepth ?? 0) === 0
          ? {
              manager: opts.subagentManager,
              parent: {
                cwd: opts.cwd,
                provider: opts.provider,
                providerId: opts.providerId ?? "",
                model: opts.model,
                getProvider: opts.getProvider ?? (() => opts.provider),
                permission: opts.permission,
                permissionMode: opts.permissionMode ?? "ask",
                signal: opts.signal,
                onSubagentEvent: opts.onSubagentEvent,
              },
            }
          : undefined,
    });
    return done(output, false);
  } catch (err) {
    return done(`Error in ${name}: ${(err as Error).message}`, true);
  }
}
