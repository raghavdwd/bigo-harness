export const APP_NAME = "BigO Harness";
export const BIN_NAME = "bigo";
export const SESSION_DIR_NAME = ".bigo";
/** Pre-rename state dir, used as a fallback when it already has data. */
export const LEGACY_SESSION_DIR_NAME = ".ai-harness";

export const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";
export const DEFAULT_MODEL = "meta/muse-ember-1.1:free";

/** Unlimited by default; a finite cap is opt-in via --max-steps or /max. */
export const DEFAULT_MAX_STEPS = Infinity;
/** Batch size granted when the user approves continuing past a finite cap. */
export const STEP_CONTINUE_BATCH = 25;
export const DEFAULT_TIMEOUT_SEC = 120;
export const DEFAULT_TIMEOUT_MS = DEFAULT_TIMEOUT_SEC * 1000;
export const ACP_MODEL_DISCOVERY_TIMEOUT_MS = 8_000;
export const DEFAULT_RETRIES = 2;
export const RETRY_BASE_MS = 500;
export const RETRY_MAX_MS = 8_000;
export const PROVIDER_ERROR_BODY_CHARS = 500;

export const MAX_TOOL_OUTPUT_CHARS = 12_000;
export const CONTEXT_BUDGET_CHARS = 120_000;
export const USER_TASK_REMINDER_CHARS = 2_400;
export const USER_CORRECTION_REMINDER_CHARS = 1_000;
export const USER_CORRECTION_REMINDER_COUNT = 3;
export const MEMORY_INDEX_MAX_LINES = 200;
export const MEMORY_PROMPT_MAX_CHARS = 2_000;
export const MEMORY_REFLECTION_USER_CHARS = 6_000;
export const EVAL_MAX_STEPS = 15;
export const CONTEXT_CHECKPOINT_TARGET_CHARS = 90_000;
export const MODEL_TOOL_RESULT_CHARS = 8_000;
export const COMPACT_KEEP_RECENT_TOOL_RESULTS = 6;
export const COMPACT_OLD_TOOL_RESULT_CHARS = 1_000;
/** Read-only calls without a mutation before the loop warns the model to act. */
export const PROGRESS_GUARD_WARN_READS = 8;
/** Read-only calls without a mutation before further reads are blocked this turn. */
export const PROGRESS_GUARD_BLOCK_READS = 16;
/** Chars per message kept verbatim when a summarized compaction boundary keeps recent turns. */
export const SUMMARY_KEEP_RECENT_CHARS = 80_000;
/** Summaries longer than this are truncated (the full text stays in the session file). */
export const SUMMARY_MAX_CHARS = 16_000;
/** Approx chars per prompt token, for budgeting when a provider doesn't report usage. */
export const CHARS_PER_TOKEN_ESTIMATE = 4;
/** Auto-compact at a turn boundary once the estimated prompt size passes this fraction of the budget. */
export const AUTO_COMPACT_PROMPT_FRACTION = 0.8;
/** Assumed window when a provider exposes listModels but yields no context length; avoids the tiny legacy char budget. */
export const ASSUMED_CONTEXT_WINDOW_TOKENS = 128_000;
export const PERMISSION_PREVIEW_CHARS = 6_000;
export const ARG_SUMMARY_CHARS = 160;
export const DENIED_ARGS_PREVIEW_CHARS = 300;
export const TOOL_CALL_LOG_CHARS = 200;
export const TOOL_RESULT_LOG_CHARS = 160;

export const TODO_MAX_ITEMS = 100;
export const TODO_TEXT_MAX_CHARS = 200;
export const TODO_PROMPT_MAX_ITEMS = 20;

export const DEFAULT_BASH_TIMEOUT_SEC = 60;
export const MAX_BASH_TIMEOUT_SEC = 600;
export const BASH_OUTPUT_BUFFER_CHARS = 200_000;

export const MULTI_EDIT_MAX_EDITS = 20;

export const GREP_MAX_MATCHES = 100;
export const MAX_GREP_FILE_BYTES = 1_000_000;
export const MAX_WALK_FILES = 2_000;
export const MAX_WALK_DEPTH = 6;
export const MAX_GLOB_MATCHES = 500;
export const IGNORED_DIRS = new Set(["node_modules", ".git", "dist", SESSION_DIR_NAME]);

export const MAX_DIFF_CELLS = 250_000;

// File checkpoints (shadow copies taken before mutating tools, restored by /rewind)
export const CHECKPOINT_MAX_FILE_BYTES = 2_000_000;
export const CHECKPOINT_MAX_FILES_PER_TURN = 200;
export const CHECKPOINT_MAX_TOTAL_BYTES = 20_000_000;
export const CHECKPOINT_BASH_MAX_FILES = 500;
export const DIFF_PREVIEW_LINES = 40;

export const MAX_INSTRUCTIONS_CHARS = 4_000;

export const EXA_API_URL = "https://api.exa.ai/search";
export const EXA_CONTENTS_URL = "https://api.exa.ai/contents";
export const EXA_MCP_URL = "https://mcp.exa.ai/mcp";
export const DEFAULT_WEB_SEARCH_RESULTS = 5;
export const MAX_WEB_SEARCH_RESULTS = 10;
export const WEB_SEARCH_TIMEOUT_MS = 30_000;
export const WEB_FETCH_TIMEOUT_MS = 60_000;
export const DEFAULT_WEB_FETCH_MAX_CHARS = 20_000;
export const MAX_WEB_FETCH_URLS = 5;
export const MAX_WEB_FETCH_CHARS_REQUEST = 50_000;

export const HISTORY_LIMIT = 100;
export const TRANSCRIPT_PAGE_SIZE = 16;
export const RESULT_PREVIEW_LINES = 5;
export const RESULT_PREVIEW_CHARS = 600;

export const ACCENT_COLOR = "#d97757";
export const CODE_COLOR = "#9ecb9e";
