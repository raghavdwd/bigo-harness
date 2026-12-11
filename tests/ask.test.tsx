import { createElement } from "react";
import { renderToString } from "ink";
import { describe, expect, it } from "vitest";
import { runAgent } from "../src/agent/loop.js";
import type { Provider } from "../src/agent/types.js";
import { askQuestion } from "../src/tools/ask.js";
import { QuestionPrompt } from "../src/tui/QuestionPrompt.js";
import { createInitialState, tuiReducer } from "../src/tui/state.js";

describe("ask_question tool", () => {
  it("returns the user's answer", async () => {
    let seen: { question: string; options?: string[] } | undefined;
    const out = await askQuestion.execute(
      { question: "Which DB?", options: ["postgres", "sqlite"] },
      {
        cwd: ".",
        askQuestion: async (req) => {
          seen = req;
          return "sqlite";
        },
      },
    );
    expect(seen).toEqual({ question: "Which DB?", options: ["postgres", "sqlite"] });
    expect(out).toBe("User answered: sqlite");
  });

  it("reports dismissal and errors without an interactive handler", async () => {
    const dismissed = await askQuestion.execute(
      { question: "Which DB?" },
      { cwd: ".", askQuestion: async () => null },
    );
    expect(dismissed).toContain("dismissed");
    await expect(askQuestion.execute({ question: "?" }, { cwd: "." })).rejects.toThrow(
      /interactive/,
    );
  });

  it("loop feeds the answer back to the model", async () => {
    const seenMessages: string[] = [];
    let calls = 0;
    const provider: Provider = {
      async stream(_m, messages) {
        calls++;
        seenMessages.push(JSON.stringify(messages));
        return calls === 1
          ? {
              content: "",
              toolCalls: [
                {
                  id: "q1",
                  type: "function",
                  function: {
                    name: "ask_question",
                    arguments: JSON.stringify({ question: "Which DB?", options: ["postgres", "sqlite"] }),
                  },
                },
              ],
            }
          : { content: "using sqlite", toolCalls: [] };
      },
    };
    const result = await runAgent({
      provider,
      model: "fake",
      cwd: ".",
      task: "set up a db",
      systemPrompt: "s",
      permission: async () => true,
      askQuestion: async () => "sqlite",
    });
    expect(result.text).toBe("using sqlite");
    expect(seenMessages[1]).toContain("User answered: sqlite");
  });
});

describe("question reducer + prompt", () => {
  it("pending/resolved lifecycle", () => {
    let s = tuiReducer(createInitialState(), {
      type: "question_pending",
      question: "Which DB?",
      options: ["postgres"],
    });
    expect(s.pendingQuestion).toEqual({ question: "Which DB?", options: ["postgres"] });
    s = tuiReducer(s, { type: "question_resolved" });
    expect(s.pendingQuestion).toBeNull();
  });

  it("renders options and a custom-answer row", () => {
    const out = renderToString(
      createElement(QuestionPrompt, {
        question: "Which DB?",
        options: ["postgres", "sqlite"],
        onAnswer: () => {},
        onCancel: () => {},
        width: 100,
      }),
      { columns: 100 },
    ).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
    expect(out).toContain("Question for you");
    expect(out).toContain("Which DB?");
    expect(out).toContain("postgres");
    expect(out).toContain("sqlite");
    expect(out).toContain("Type a custom answer");
  });
});
