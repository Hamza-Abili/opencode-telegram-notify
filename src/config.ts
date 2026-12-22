/**
 * opencode-telegram-notify — configuration loading and validation.
 *
 * Token values support `${VAR}` expansion from the process environment so
 * secrets never have to live inside opencode.jsonc.
 */

import path from "node:path";

export const LANGUAGES = ["en", "it", "zh"] as const;
export type Language = (typeof LANGUAGES)[number];
export const DEFAULT_LANGUAGE: Language = "en";

/** Non-standard but common shorthand; `cn` is a country code, not a language. */
const LANGUAGE_ALIASES = new Map<string, Language>([["cn", "zh"]]);

function isLanguage(value: string): value is Language {
  return (LANGUAGES as readonly string[]).includes(value);
}

/**
 * Resolve a BCP-47-style language tag (`zh-CN`, `zh-Hans`, `it_IT`, `en-US`).
 * Matching is case-insensitive and falls back to the primary subtag. Unknown
 * tags use English so a config typo never disables notifications.
 */
export function parseLanguage(value: unknown): Language {
  if (typeof value !== "string") return DEFAULT_LANGUAGE;

  const tag = value.trim().toLowerCase().replace(/_/g, "-");
  if (tag === "") return DEFAULT_LANGUAGE;
  if (isLanguage(tag)) return tag;

  // Full-tag aliases first so future region aliases (e.g. zh-tw -> zh-hant)
  // can be added without changing the base-language path below.
  const exactAlias = LANGUAGE_ALIASES.get(tag);
  if (exactAlias) return exactAlias;

  const primary = tag.split("-")[0];
  if (isLanguage(primary)) return primary;
  return LANGUAGE_ALIASES.get(primary) ?? DEFAULT_LANGUAGE;
}

export interface EventsConfig {
  permission: boolean;
  question: boolean;
  idle: boolean;
  error: boolean;
  usage: boolean;
}

export interface TelegramConfig {
  botToken: string;
  chatId: string;
  allowedUserIds: string[];
  /**
   * Explicit opt-out of the group fail-closed rule: with an empty
   * `allowedUserIds`, any group member may tap buttons and run commands.
   */
  allowAnyGroupMember?: boolean;
}

/** Telegram group and supergroup chat ids are negative. */
export function isGroupChatId(chatId: string): boolean {
  return /^-\d+$/.test(chatId.trim());
}

/**
 * Fail-closed rule for groups: a group chat without `allowedUserIds` (and
 * without the explicit `allowAnyGroupMember` opt-out) gets notify-only
 * messages, and its taps and commands are ignored. Otherwise any member could
 * approve a permission or `/stop` the bot.
 */
export function groupLocked(telegram: TelegramConfig): boolean {
  return (
    isGroupChatId(telegram.chatId) &&
    telegram.allowedUserIds.length === 0 &&
    telegram.allowAnyGroupMember !== true
  );
}

/**
 * Sessions that never produce notifications.
 *
 * Background and automation runs (`opencode run --agent reviewer --title …`)
 * show up on the same event stream as interactive work, so the only way to keep
 * them out of the chat is to match the session: by title (case-insensitive
 * substring, because hosts append suffixes) or by agent name (case-insensitive
 * exact match, the stable identifier behind `opencode run --agent`).
 */
export interface IgnoreConfig {
  titles: string[];
  agents: string[];
}

export interface AppConfig {
  telegram: TelegramConfig;
  language: Language;
  events: EventsConfig;
  /** Sessions whose notifications are dropped (background/automation runs). */
  ignore: IgnoreConfig;
  /** Allow inline tap buttons (permissions). Notification-only when false. */
  interactions: boolean;
  /** Debounce window before an idle/completion notification fires (ms). */
  idleDebounceMs: number;
  /** Minimum gap between completion notifications for the same session (ms); 0 disables. */
  idleCooldownMs: number;
  /** Maximum characters of a formatted message body. */
  maxMessageChars: number;
  /** Hide command/tool args from notification bodies (privacy). */
  hideCommands: boolean;
  /** Optional append-only debug log file path. */
  logFile?: string;
  /** Optional override for the poller lock/state directory. */
  lockDir?: string;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

/** Resolve `${VAR}` references inside a string against the environment. */
export function expandEnv(
  value: string,
  env: Record<string, string | undefined> = process.env
): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, name: string) => env[name] ?? "");
}

/**
 * Resolve an optional debug log file path from raw options. Shared by
 * `loadConfig` and the pre-config failure reporter, so a bad config can still
 * be written to the very log file the user asked for.
 */
export function resolveLogFile(
  raw: unknown,
  env: Record<string, string | undefined> = process.env
): string | undefined {
  const value = (raw as { logFile?: unknown } | null | undefined)?.logFile;
  return typeof value === "string" && value.trim() !== ""
    ? expandEnv(value.trim(), env)
    : undefined;
}

function asBool(value: unknown, fallback: boolean): boolean {
  if (value === true || value === "true" || value === "1" || value === 1) return true;
  if (value === false || value === "false" || value === "0" || value === 0) return false;
  return fallback;
}

function asNumber(value: unknown, fallback: number, min: number, max: number): number {
  if (value === undefined || value === null || value === "") return fallback;
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

/**
 * Normalize a string list. Arrays are the documented shape; a plain string is
 * split on `separator`, which is whitespace for id lists but comma-only for
 * the `ignore` rules (a session title may contain spaces).
 */
function asStringList(value: unknown, separator: RegExp = /[,\s]+/): string[] {
  if (Array.isArray(value)) {
    return value.map((v) => String(v).trim()).filter((v) => v.length > 0);
  }
  if (typeof value === "string") {
    return value
      .split(separator)
      .map((v) => v.trim())
      .filter((v) => v.length > 0);
  }
  return [];
}

/**
 * Validate and normalize raw plugin options into an AppConfig.
 * Throws ConfigError with a precise message when required values are missing.
 *
 * OpenCode v1 has no per-plugin options, so the flat environment variables
 * `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `TELEGRAM_LANGUAGE`,
 * `TELEGRAM_ALLOWED_USER_IDS` and `TELEGRAM_ALLOW_ANY_GROUP_MEMBER` act as
 * fallbacks for the corresponding values.
 */
export function loadConfig(
  raw: unknown,
  env: Record<string, string | undefined> = process.env
): AppConfig {
  const root = (raw ?? {}) as Record<string, unknown>;
  const tg = (root.telegram ?? {}) as Record<string, unknown>;
  const events = (root.events ?? {}) as Record<string, unknown>;

  let botToken = expandEnv(String(tg.botToken ?? ""), env).trim();
  // Backwards- and configs-friendly: allow flat TELEGRAM_BOT_TOKEN env.
  if (botToken === "") botToken = env.TELEGRAM_BOT_TOKEN?.trim() ?? "";
  if (botToken === "") {
    throw new ConfigError(
      "options.telegram.botToken is required (use " +
        "${TELEGRAM_BOT_TOKEN} to read it from the environment)"
    );
  }
  if (!/^\d+:[A-Za-z0-9_-]+$/.test(botToken)) {
    throw new ConfigError(
      "options.telegram.botToken does not look like a Telegram token (<numeric-id>:<secret>)"
    );
  }

  const chatIdRaw =
    expandEnv(String(tg.chatId ?? ""), env).trim() || env.TELEGRAM_CHAT_ID?.trim() || "";
  if (chatIdRaw === "") {
    throw new ConfigError(
      "options.telegram.chatId is required (use " +
        "${TELEGRAM_CHAT_ID} to read it from the environment)"
    );
  }

  // A non-empty explicit string option wins even when unsupported:
  // parseLanguage falls back to English rather than silently taking a
  // different value from the env.
  const configuredLanguage =
    typeof root.language === "string" && root.language.trim() !== ""
      ? root.language
      : env.TELEGRAM_LANGUAGE;
  const language = parseLanguage(configuredLanguage);
  const ignore = (root.ignore ?? {}) as Record<string, unknown>;

  // A relative lockDir resolves against each process's cwd, so two instances
  // of the same bot could take different locks and both poll. Require an
  // absolute path (the default is already host-wide and per token).
  const lockDirRaw =
    typeof root.lockDir === "string" && root.lockDir.trim() !== ""
      ? expandEnv(root.lockDir.trim(), env)
      : undefined;
  const lockDir = lockDirRaw === "" ? undefined : lockDirRaw;
  if (lockDir !== undefined && !path.isAbsolute(lockDir)) {
    throw new ConfigError(
      "options.lockDir must be an absolute path (it is shared by every instance of the bot)"
    );
  }

  return {
    telegram: {
      botToken,
      chatId: chatIdRaw,
      // v1 has no per-plugin options: TELEGRAM_ALLOWED_USER_IDS and
      // TELEGRAM_ALLOW_ANY_GROUP_MEMBER are the environment fallbacks.
      // Expand first, then split: "${TELEGRAM_ALLOWED_USER_IDS}" may itself
      // hold a comma/space separated list.
      allowedUserIds: asStringList(tg.allowedUserIds ?? env.TELEGRAM_ALLOWED_USER_IDS)
        .flatMap((v) => asStringList(expandEnv(v, env)))
        .filter((v) => v.length > 0),
      allowAnyGroupMember: asBool(
        tg.allowAnyGroupMember ?? env.TELEGRAM_ALLOW_ANY_GROUP_MEMBER,
        false
      ),
    },
    language,
    events: {
      permission: asBool(events.permission, true),
      question: asBool(events.question, true),
      idle: asBool(events.idle, true),
      error: asBool(events.error, true),
      usage: asBool(events.usage, true),
    },
    interactions: asBool(root.interactions, true),
    ignore: {
      titles: asStringList(ignore.titles, /,/).map((v) => v.toLowerCase()),
      agents: asStringList(ignore.agents, /,/).map((v) => v.toLowerCase()),
    },
    idleDebounceMs: asNumber(root.idleDebounceMs, 60_000, 0, 600_000),
    idleCooldownMs: asNumber(root.idleCooldownMs, 600_000, 0, 3_600_000),
    maxMessageChars: asNumber(root.maxMessageChars, 3800, 500, 3900),
    hideCommands: asBool(root.hideCommands, false),
    logFile: resolveLogFile(root, env),
    lockDir,
  };
}
