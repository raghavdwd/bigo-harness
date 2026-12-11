import fs from "node:fs";
import path from "node:path";

export const INIT_FILENAME = "AGENTS.md";

export function getInitFilePath(cwd: string): string {
  return path.join(cwd, INIT_FILENAME);
}

export function hasInitFile(cwd: string): boolean {
  return fs.existsSync(getInitFilePath(cwd));
}

/** The agent task behind `/init` / `--init`: explore the repo, then write only AGENTS.md. */
export function buildInitTask(): string {
  return [
    `Explore this project and create an ${INIT_FILENAME} file at the project root.`,
    "",
    "Use tools to inspect the repo first: list_files, then read the key manifests and docs (package.json / pyproject.toml / Cargo.toml / go.mod / Makefile, README, tsconfig or equivalent), entry points, and test setup. Base every claim on files you actually read — do not invent commands, paths, or conventions.",
    "",
    `Create ONLY the ${INIT_FILENAME} file. Do not modify any other file.`,
    "",
    `Structure ${INIT_FILENAME} with these sections (omit any that do not apply, keep it under ~150 lines):`,
    "",
    `- ## Project overview — what this is, who it is for, in 2-3 sentences`,
    "- ## Tech stack — languages, frameworks, key dependencies",
    "- ## Commands — exact install / dev / build / test / lint / typecheck commands, copied from the project's own config files",
    "- ## Architecture — key directories and entry points, and how the pieces fit together",
    "- ## Code style — conventions you actually observed in the code (formatting, naming, error handling)",
    "- ## Testing — how tests are organized and run",
    "- ## Gotchas — anything surprising a future agent must know",
    "",
    `After writing ${INIT_FILENAME}, read it back with read_file to verify, then briefly summarize what you put in it.`,
  ].join("\n");
}
