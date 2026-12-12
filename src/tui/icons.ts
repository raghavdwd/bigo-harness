export const ICONS = {
  prompt: "❯",
  shell: "$",
  file: "≡",
  edit: "✎",
  search: "⌕",
  web: "◎",
  tool: "◇",
  subagent: "↳",
  connection: "↔",
  tasks: "▤",
  attachment: "▧",
  question: "?",
  warning: "!",
  ready: "●",
  paused: "‖",
  pending: "○",
  inProgress: "▶",
  done: "✓",
  error: "×",
  cancelled: "⊘",
  collapsed: "▸",
  expanded: "▾",
} as const;

const TOOL_ICONS = new Map([
  ["bash", ICONS.shell],
  ["read_file", ICONS.file],
  ["list_files", ICONS.file],
  ["scratchpad", ICONS.file],
  ["write_file", ICONS.edit],
  ["edit_file", ICONS.edit],
  ["multi_edit_file", ICONS.edit],
  ["glob", ICONS.search],
  ["grep", ICONS.search],
  ["diagnostics", ICONS.search],
  ["web_search", ICONS.web],
  ["web_fetch", ICONS.web],
  ["delegate", ICONS.subagent],
  ["todo", ICONS.tasks],
  ["ask_question", ICONS.question],
]);

export function toolIcon(name: string): string {
  return name.startsWith("mcp__") ? ICONS.connection : TOOL_ICONS.get(name) ?? ICONS.tool;
}
