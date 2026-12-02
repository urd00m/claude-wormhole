import "dotenv/config";
import { z } from "zod";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const configSchema = z.object({
  SLACK_APP_TOKEN: z.string().startsWith("xapp-", "must start with xapp-"),
  SLACK_BOT_TOKEN: z.string().startsWith("xoxb-", "must start with xoxb-"),
  SLACK_SIGNING_SECRET: z.string().min(1),
  // Empty/unset blocks unrestricted access. Restricted Docker users have a separate channel-scoped policy.
  SLACK_ALLOWED_USER_IDS: z.string().default("").transform((value) =>
    [...new Set(value.split(",").map((id) => id.trim()).filter(Boolean))],
  ).refine((ids) => ids.every((id) => /^U[A-Z0-9]+$/.test(id)), {
    message: "must contain comma-separated Slack user IDs (U...)",
  }),
  // Channels where allowed users may speak without mentioning the bot.
  // Other channels require a direct bot mention; direct messages always work.
  SLACK_UNMENTIONED_CHANNEL_IDS: z.string().default("").transform((value) =>
    [...new Set(value.split(",").map((id) => id.trim()).filter(Boolean))],
  ).refine((ids) => ids.every((id) => /^[CG][A-Z0-9]+$/.test(id)), {
    message: "must contain comma-separated Slack channel IDs (C... or G...)",
  }),
  // Optional: leave unset (or blank) and `claude login` into a Claude Pro/Max
  // subscription instead. When unset/empty, the SDK uses the OAuth credentials
  // at ~/.claude/. Empty strings are treated as "not set" downstream.
  ANTHROPIC_API_KEY: z.string().optional(),
  ANTHROPIC_MODEL: z.string().default("claude-opus-4-7"),
  // Codex auth — same pattern as Claude: leave OPENAI_API_KEY unset/blank and
  // run `codex login` to authenticate via your ChatGPT / Codex subscription;
  // credentials get stored at ~/.codex/ and the Codex CLI uses them
  // automatically. Empty strings are treated as "not set" downstream.
  OPENAI_API_KEY: z.string().optional(),
  /**
   * Model arg passed to `codex exec -m <model>`. Leave EMPTY (the default)
   * to skip the flag entirely — codex then picks an auth-appropriate
   * default. `gpt-5-codex` is rejected under ChatGPT subscription auth
   * ("model is not supported when using Codex with a ChatGPT account"),
   * so blanking the default lets the same .env work across both auth
   * modes. Override here only if you specifically need a model name
   * (and know your auth tier accepts it).
   */
  OPENAI_MODEL: z.string().default(""),
  /**
   * Default runtime for new threads. A per-thread override (set via the
   * runtime-switch control phrase in Slack — "switch to codex" etc.,
   * persisted in `data/runtimes.json`) wins for any thread that has one;
   * everything else falls back to this.
   */
  DEFAULT_RUNTIME: z.enum(["claude", "codex"]).default("claude"),
  WORMHOLE_STATE_DIR: z.string().min(1).refine(path.isAbsolute, "must be an absolute persistent path").optional(),
  WORMHOLE_DATA_DIR: z.string().min(1).refine(path.isAbsolute, "must be an absolute data path").optional(),
  WORMHOLE_SESSIONS_DIR: z.string().min(1).refine(path.isAbsolute, "must be an absolute sessions path").optional(),
  /**
   * Per-session context-usage footer on Claude replies. "on" (default)
   * appends a compact "🧠 [▰▰▱▱▱] 38% · 380k/1M" line to each reply,
   * computed from the session transcript via the arch-common
   * context_length skill. "off" disables it.
   */
  CONTEXT_INDICATOR: z.enum(["on", "off"]).default("on"),
  /**
   * Context window size (tokens) used to compute the % full in the
   * indicator. Default 1M matches claude-opus-4-7[1m]; set to 200000 for a
   * 200k-tier session.
   */
  CONTEXT_WINDOW_TOKENS: z.coerce.number().int().positive().default(1_000_000),
  /**
   * Comma-separated list of paths to Claude credential directories. Each
   * path should be a ~/.claude/-style directory containing .credentials.json
   * (produced by `claude login`). The pool round-robins across them,
   * skipping rate-limited accounts automatically. When empty/unset, the bot
   * uses the single default auth (ANTHROPIC_API_KEY or ~/.claude/).
   */
  CLAUDE_CREDENTIAL_DIRS: z.string().optional(),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
});

/**
 * Pure config parser. Exposed so tests can probe the schema's validation
 * + defaulting behavior without importing the live `env` (which triggers
 * `process.exit(1)` on bad input).
 */
export function parseConfig(raw: Record<string, string | undefined>): z.infer<typeof configSchema> {
  return configSchema.parse(raw);
}

// Container workers validate runtime settings without requiring Slack credentials.
export const workerConfigSchema = configSchema.omit({ SLACK_APP_TOKEN: true, SLACK_BOT_TOKEN: true, SLACK_SIGNING_SECRET: true, SLACK_ALLOWED_USER_IDS: true, SLACK_UNMENTIONED_CHANNEL_IDS: true });
function invalidConfig(error: z.ZodError): never {
  console.error("Invalid environment:");
  for (const issue of error.issues) console.error(`  ${issue.path.join(".")}: ${issue.message}`);
  process.exit(1);
}
function loadEnvironment(): z.infer<typeof configSchema> {
  if (process.env.WORMHOLE_WORKER === "1") {
    const parsed = workerConfigSchema.safeParse(process.env);
    if (!parsed.success) invalidConfig(parsed.error);
    return { ...parsed.data, SLACK_APP_TOKEN: "", SLACK_BOT_TOKEN: "", SLACK_SIGNING_SECRET: "", SLACK_ALLOWED_USER_IDS: [], SLACK_UNMENTIONED_CHANNEL_IDS: [] };
  }
  const parsed = configSchema.safeParse(process.env);
  if (!parsed.success) invalidConfig(parsed.error);
  return parsed.data;
}
export const env = loadEnvironment();

const here = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(here, "..");
export const SESSIONS_DIR = process.env.WORMHOLE_WORKER === "1" ? "/user/sessions" : env.WORMHOLE_SESSIONS_DIR ?? path.join(ROOT_DIR, "sessions");
export const DATA_DIR = process.env.WORMHOLE_WORKER === "1" ? "/user/data" : env.WORMHOLE_DATA_DIR ?? path.join(ROOT_DIR, "data");
export const CRONS_FILE = path.join(DATA_DIR, "crons.json");
export const WORKDIRS_FILE = path.join(DATA_DIR, "workdirs.json");
export const RUNTIMES_FILE = path.join(DATA_DIR, "runtimes.json");
export const MACROS_FILE = path.join(DATA_DIR, "macros.json");
export const ALIASES_FILE = path.join(DATA_DIR, "aliases.json");
export const THREAD_ALIASES_FILE = path.join(DATA_DIR, "thread-aliases.json");
