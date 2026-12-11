import { z } from "zod";
import type { ToolSpec } from "./registry.js";

const askSchema = z.object({
  question: z.string().min(1),
  options: z.array(z.string().min(1)).max(4).optional(),
});

export const askQuestion: ToolSpec = {
  name: "ask_question",
  description:
    "Ask the user a clarifying question when you are genuinely blocked by ambiguity or a decision only they can make. Offer up to 4 concrete options (put the recommended one first) or omit options for a free-text answer. The user picks/types and their answer is returned as the tool result. Do not use this for anything you can determine yourself from the project or tools.",
  parameters: {
    type: "object",
    properties: {
      question: { type: "string", description: "the question to ask the user" },
      options: {
        type: "array",
        items: { type: "string" },
        description: "up to 4 candidate answers; the user can always type a custom one instead",
      },
    },
    required: ["question"],
  },
  schema: askSchema,
  requiresPermission: false,
  async execute(raw, ctx) {
    const args = askSchema.parse(raw);
    if (!ctx.askQuestion) {
      throw new Error("ask_question is only available in interactive sessions");
    }
    const answer = await ctx.askQuestion({ question: args.question, options: args.options });
    return answer ? `User answered: ${answer}` : "User dismissed the question without answering.";
  },
};
