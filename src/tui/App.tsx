import { useEffect, useReducer, useRef, useState } from "react";
import { Box, useApp, useInput, useStdout } from "ink";
import type { Provider } from "../agent/types.js";
import type { SessionStore } from "../session.js";
import { TOOLS } from "../tools/registry.js";
import { InputBox } from "./InputBox.js";
import { StatusBar, SPINNER_FRAMES } from "./StatusBar.js";
import { PermissionPrompt, Transcript } from "./Transcript.js";
import { createInitialState, tuiReducer } from "./state.js";
import { useAgentRun } from "./useAgent.js";

export interface AppProps {
  provider: Provider;
  cwd: string;
  systemPrompt: string;
  session: SessionStore;
  initialModel: string;
  autoAllow: boolean;
  maxSteps: number;
  maxCostUsd?: number;
  resumed: boolean;
}

const HELP = `Commands: /help /model [id] /tools /session /clear /exit
Enter: send · ↑/↓: history or menu · Tab: complete · Ctrl-C: interrupt/exit · Ctrl-D: exit`;

export function App(props: AppProps) {
  const { exit } = useApp();
  const { stdout } = useStdout();
  const columns = (stdout as { columns?: number }).columns;
  const width = columns && columns > 0 ? columns : 80;

  const [model, setModel] = useState(props.initialModel);
  const modelRef = useRef(model);
  modelRef.current = model;

  const [state, dispatch] = useReducer(tuiReducer, undefined, () =>
    createInitialStateWithWelcome(props),
  );
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (!state.running) return;
    const id = setInterval(() => setTick((t) => t + 1), 100);
    return () => clearInterval(id);
  }, [state.running]);

  const runner = useAgentRun({
    provider: props.provider,
    cwd: props.cwd,
    systemPrompt: props.systemPrompt,
    session: props.session,
    autoAllow: props.autoAllow,
    maxSteps: props.maxSteps,
    maxCostUsd: props.maxCostUsd,
    getModel: () => modelRef.current,
    dispatch,
  });

  const handleSubmit = (raw: string) => {
    const text = raw.trim();
    if (!text || state.running || state.pendingPermission) return;

    if (text.startsWith("/")) {
      const [cmd, ...rest] = text.split(/\s+/);
      const arg = rest.join(" ");
      switch (cmd) {
        case "/help":
          dispatch({ type: "system", text: HELP });
          return;
        case "/model":
          if (arg) {
            setModel(arg);
            dispatch({ type: "system", text: `Model set to ${arg}` });
          } else {
            dispatch({ type: "system", text: `Current model: ${modelRef.current}` });
          }
          return;
        case "/tools":
          dispatch({
            type: "system",
            text: TOOLS.map((t) => `${t.name}${t.requiresPermission ? " (permission)" : ""} — ${t.description}`).join("\n"),
          });
          return;
        case "/session":
          dispatch({ type: "system", text: `${props.session.id}\n${props.session.file}` });
          return;
        case "/clear":
          props.session.append({ type: "clear" });
          dispatch({ type: "clear_context" });
          dispatch({ type: "system", text: "(context cleared for next task)" });
          return;
        case "/exit":
        case "/quit":
          exit();
          return;
        default:
          dispatch({ type: "system", text: `Unknown command: ${cmd} (try /help)` });
          return;
      }
    }

    void runner.run(text);
  };

  // Global keys: permission answers + interrupt. Typing itself lives in InputBox.
  useInput((input, key) => {
    if (state.pendingPermission) {
      if (input === "y" || input === "Y") runner.resolvePermission(true);
      else if (input === "n" || input === "N" || key.escape) runner.resolvePermission(false);
      else if (key.ctrl && input === "c") runner.resolvePermission(false);
      return;
    }
    if (state.running && key.ctrl && input === "c") runner.abort();
  });

  const spinner = SPINNER_FRAMES[tick % SPINNER_FRAMES.length];
  const elapsedMs = state.running && state.startedAt ? Date.now() - state.startedAt : 0;

  return (
    <Box flexDirection="column" width={width}>
      <Transcript entries={state.entries} active={state.active} spinner={spinner} width={width} />
      {state.pendingPermission && (
        <PermissionPrompt
          toolName={state.pendingPermission.toolName}
          argsSummary={state.pendingPermission.argsSummary}
        />
      )}
      <InputBox
        disabled={state.running || state.pendingPermission !== null}
        placeholder={
          state.pendingPermission
            ? "Waiting for permission…"
            : state.running
              ? "Agent is running… (Ctrl-C to interrupt)"
              : "Type a message, / for commands"
        }
        onSubmit={handleSubmit}
        onExit={() => exit()}
      />
      <StatusBar
        running={state.running}
        elapsedMs={elapsedMs}
        tick={tick}
        model={model}
        usage={state.usage}
        autoAllow={props.autoAllow}
        width={width}
      />
    </Box>
  );
}

function createInitialStateWithWelcome(props: AppProps) {
  const welcome = props.resumed
    ? `ai-harness · resumed session ${props.session.id} · model ${props.initialModel}`
    : `ai-harness · model ${props.initialModel} · session ${props.session.id}`;
  return {
    ...createInitialState(),
    entries: [{ id: 1, kind: "system" as const, text: `${welcome}\n${HELP}` }],
    nextId: 2,
  };
}
