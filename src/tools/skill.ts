import { z } from "zod";
import {
  formatLoadedSkill,
  loadSkill,
  loadSkillResource,
  loadSkills,
} from "../skills/registry.js";
import type { ToolSpec } from "./registry.js";

const skillSchema = z.object({
  name: z.string().min(1),
  path: z.string().min(1).optional(),
});

export const skill: ToolSpec = {
  name: "skill",
  description:
    "Load an agent skill by name: returns the skill's full SKILL.md instructions plus a listing of its bundled resources. Load a skill when the task matches its description in the available-skills catalog. To read a bundled file (references/, scripts/, assets/), call skill again with `path` set to its skill-relative path.",
  parameters: {
    type: "object",
    properties: {
      name: { type: "string", description: "skill name from the available-skills catalog" },
      path: {
        type: "string",
        description: "optional skill-relative resource path (e.g. references/guide.md) to load instead of the main instructions",
      },
    },
    required: ["name"],
  },
  schema: skillSchema,
  requiresPermission: false,
  parallelSafe: true,
  async execute(raw, ctx) {
    const args = skillSchema.parse(raw);
    const skills = loadSkills(ctx.cwd);
    const def = skills.find((s) => s.name === args.name);
    if (!def) {
      const available = skills.filter((s) => !s.disableModelInvocation).map((s) => s.name);
      throw new Error(
        `Unknown skill "${args.name}". Available: ${available.join(", ") || "(none)"}`,
      );
    }
    if (def.disableModelInvocation) {
      throw new Error(
        `Skill "${def.name}" is user-invoked only (disable-model-invocation); the model cannot load it.`,
      );
    }
    if (args.path) {
      const content = loadSkillResource(def, args.path);
      return `<skill-resource name="${def.name}" path="${args.path}">\n${content}\n</skill-resource>`;
    }
    return formatLoadedSkill(loadSkill(def));
  },
};
