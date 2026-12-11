import { estimateCost, type PermissionFn, type Pricing, type Provider, type Usage } from "./types.js";
import type { Message } from "./types.js";
import { DEFAULT_MAX_STEPS, DENIED_ARGS_PREVIEW_CHARS } from "../config/constants.js";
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
  signal?: AbortSignal;
  session?: SessionStore;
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
}

/**
 * The harness loop: stream the model, execute any tool calls, feed results
 * back, repeat until the model answers with plain text or steps run out.
 * Tool failures are returned as observations so the model can recover.
 */
export async function runAgent(opts: RunAgentOptions): Promise<RunAgentResult> {
  const maxSteps = opts.maxSteps ?? DEFAULT_MAX_STEPS;
  const tools = getToolDefinitions();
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
  });
  let lastText = "";

  for (let step = 1; step <= maxSteps; step++) {
    if (opts.signal?.aborted) {
      return result(`${lastText}\n[interrupted]`.trim(), step - 1, true);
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
      return result(lastText, step);
    }

    for (const call of response.toolCalls) {
      const name = call.function.name;
      const result = await executeToolCall(call.function.arguments, name, opts);
      const toolMessage: Message = {
        role: "tool",
        content: result.content,
        tool_call_id: call.id,
        name,
      };
      messages.push(toolMessage);
      opts.session?.appendMessage(toolMessage);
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

  const tool = getTool(name);
  if (!tool) {
    return done(`Unknown tool: ${name}. Available: ${getToolDefinitions().map((t) => t.function.name).join(", ")}`, true);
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
    preview = tool.preview?.(validated as never, { cwd: opts.cwd });
  } catch {
    preview = undefined; // preview is best-effort; execute() surfaces the real error
  }

  if (tool.requiresPermission && !(await opts.permission({ toolName: name, args, preview }))) {
    return done(`Permission denied for ${name} with args ${JSON.stringify(args).slice(0, DENIED_ARGS_PREVIEW_CHARS)}.`, true);
  }

  try {
    const output = await tool.execute(validated, { cwd: opts.cwd, signal: opts.signal });
    return done(output, false);
  } catch (err) {
    return done(`Error in ${name}: ${(err as Error).message}`, true);
  }
}
