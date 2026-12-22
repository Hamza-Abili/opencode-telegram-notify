/**
 * opencode-telegram-notify — Telegram poller.
 *
 * Exactly one activation per bot token on the host (guaranteed by the poller
 * lock, which lives in a directory namespaced by a hash of the token) long-polls
 * getUpdates and routes:
 *   - inline button presses → permission decisions (tap-only, never auto);
 *   - chat commands (/start /help /status /setup /stop).
 *
 * Only the bound chat is served; unknown chats are ignored. Messages that are
 * not commands are ignored silently (this is a notifier, not a general bot).
 *
 * State persistence: the last processed update_id and the /stop silence flag
 * are stored in poller.offset.json next to the poller lock. Both survive
 * process restarts and, because the directory is shared per token, propagate
 * to the other activations of the same bot (standby instances mirror the
 * silence flag). A process-level dedupe set (Symbol.for) additionally guards
 * against redelivery within the same process lifetime.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { groupLocked, isGroupChatId } from "./config.ts";
import type { AppContext, FormChoice, PendingForm } from "./context.ts";
import {
  isInvalidAnswerError,
  isSettledError,
  logReplyError,
  replyPermission,
  replyQuestion,
} from "./context.ts";
import { escapeHtml, truncateHtml, withOutcome } from "./format.ts";
import { decisionLabel, t } from "./i18n/index.ts";
import { openPollerLock, tokenNamespace } from "./lock.ts";
import {
  forgetFormTap,
  forgetPermissionTap,
  formTap,
  permissionTap,
  registerPollerOwner,
} from "./taps.ts";
import type { TelegramUpdate } from "./telegram.ts";
import { type CallOptions, INTERACTIVE_MAX_WAIT_MS, sleep, TelegramError } from "./telegram.ts";
import type { PermissionDecision } from "./types.ts";

export { tokenNamespace };

export interface PollerOptions {
  /**
   * Directory for the cross-process lock and state file. Default:
   * `<OS cache dir>/opencode-telegram-notify/<token namespace>`. An explicit
   * value is used as-is, so it must be absolute and shared on purpose
   * (`loadConfig` enforces the absolute path for plugin users).
   */
  lockDir?: string;
  /** How many seconds to wait on getUpdates long polling. */
  longPollSeconds?: number;
  /** Back-off while another instance owns the lock (ms). */
  acquireDelayMs?: number;
  /** Back-off after a 409 / other failure (ms). */
  standstillMs?: number;
  failureDelayMs?: number;
  /** Pause between empty long-poll cycles (ms). */
  pollIntervalMs?: number;
  /** Called when this activation gains/loses poller ownership. */
  onInteractiveChange?: (interactive: boolean) => void;
}

const POLL_ACQUIRE_DELAY_MS = 15_000;
const STANDSTILL_MS = 45_000;
const FAILURE_DELAY_MS = 5_000;
/** Offset + silence state; one file, written atomically, per bot token. */
const STATE_FILE = "poller.offset.json";
const SEEN_MAX = 2000;

/**
 * Process-level seen-update registry, keyed by `<token namespace>:<update_id>`.
 * `update_id` is per bot, so the namespace keeps two tokens in one process
 * from skipping each other's updates. Survives plugin reloads.
 */
const SEEN_SYMBOL = Symbol.for("opencode-telegram-notify/seen-updates");
function seenSet(): Set<string> {
  const store = globalThis as unknown as Record<symbol, Set<string>>;
  let set = store[SEEN_SYMBOL];
  if (!set) {
    set = new Set<string>();
    store[SEEN_SYMBOL] = set;
  }
  return set;
}
const seenUpdates = seenSet();

/** @internal clear the process-level dedupe set (test hook). */
export function resetProcessUpdateDedupe(): void {
  seenUpdates.clear();
}

function offsetFilePath(lockDir: string): string {
  return path.join(lockDir, STATE_FILE);
}

interface PollerState {
  offset: number;
  /** Persisted /stop silence, shared by every activation of this bot token. */
  silenced: boolean;
}

function readState(lockDir: string): PollerState {
  try {
    const raw = fs.readFileSync(offsetFilePath(lockDir), "utf8");
    const parsed = JSON.parse(raw);
    return {
      offset:
        typeof parsed.offset === "number" && Number.isInteger(parsed.offset) && parsed.offset >= 0
          ? parsed.offset
          : 0,
      silenced: parsed.silenced === true,
    };
  } catch {
    // missing or malformed → start fresh
  }
  return { offset: 0, silenced: false };
}

function writeState(lockDir: string, state: PollerState): void {
  try {
    fs.mkdirSync(lockDir, { recursive: true, mode: 0o700 });
    const tmp = `${offsetFilePath(lockDir)}.tmp`;
    // Explicit 0600: never depend on the process umask for state files.
    fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
    fs.renameSync(tmp, offsetFilePath(lockDir));
  } catch {
    // best effort; next successful write will catch up
  }
}

function defaultLockDir(): string {
  const base = process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache");
  return path.join(base, "opencode-telegram-notify");
}

/**
 * One-time startup log of the group policy. A group chat without
 * `allowedUserIds` fails closed (notify-only, taps and commands ignored)
 * unless `allowAnyGroupMember` is set, which only earns a warning.
 */
function logGroupPolicy(ctx: AppContext): void {
  const tg = ctx.config.telegram;
  if (tg.allowedUserIds.length > 0 || !isGroupChatId(tg.chatId)) return;
  const chat = tg.chatId.trim();
  if (groupLocked(tg)) {
    ctx.log(
      `group chat ${chat} has no allowedUserIds: failing closed — notifications are notify-only (no buttons) and bot commands, including /stop and /start, are ignored. Set options.telegram.allowedUserIds (v1: TELEGRAM_ALLOWED_USER_IDS) to enable taps, or allowAnyGroupMember: true to let every member answer. A chat silenced by /stop stays silenced until then: set the allowlist and send /start`
    );
    if (ctx.silenced) {
      ctx.log(
        `group chat ${chat} is silenced by an earlier /stop and /start is ignored while it fails closed: set allowedUserIds, then send /start to re-enable notifications`
      );
    }
  } else {
    ctx.log(
      `group chat ${chat} has allowAnyGroupMember enabled: any member can tap buttons (including "Always allow") or run bot commands`
    );
  }
}

function sameChat(ctx: AppContext, chatId: number | undefined): boolean {
  return chatId !== undefined && String(chatId) === String(ctx.config.telegram.chatId);
}

function userAllowed(ctx: AppContext, fromId: number | undefined): boolean {
  if (!fromId) return false;
  const allowed = ctx.config.telegram.allowedUserIds;
  // Empty list: anyone in a private chat, nobody in a locked group.
  if (allowed.length === 0) return !groupLocked(ctx.config.telegram);
  return allowed.includes(String(fromId));
}

/** Short, escaped-later label of who tapped, for the outcome line. */
function tapper(from: { id: number; username?: string; first_name?: string } | undefined): string {
  if (!from) return "?";
  if (from.username) return `@${from.username}`;
  return from.first_name?.trim() || String(from.id);
}

const DECISIONS: Record<string, PermissionDecision> = {
  allow: "once",
  always: "always",
  reject: "reject",
};

function setupSnippet(ctx: AppContext): string {
  const lines = [
    "{",
    '  "plugins": [',
    "    {",
    '      "package": "@hamzaabili/opencode-telegram-notify",',
    '      "options": {',
    '        "telegram": {',
    '          "botToken": "${TELEGRAM_BOT_TOKEN}",',
    '          "chatId": "${TELEGRAM_CHAT_ID}"',
    "        },",
    `        "language": "${ctx.config.language}"`,
    "      }",
    "    }",
    "  ]",
    "}",
  ];
  return lines.join("\n");
}

async function handleCommand(
  ctx: AppContext,
  command: string,
  chatId: number,
  call: CallOptions
): Promise<void> {
  const raw = command.split(/\s+/, 1)[0];
  const cmd = (raw ?? "").replace(/@\S+$/, "").toLowerCase();
  try {
    switch (cmd) {
      case "/start": {
        ctx.silenced = false;
        await ctx.telegram.sendMessage(
          t(ctx.config.language, "start", { chatId: String(chatId) }),
          call
        );
        return;
      }
      case "/stop": {
        ctx.silenced = true;
        await ctx.telegram.sendMessage(t(ctx.config.language, "shuttingDone"), {
          ...call,
          silent: true,
        });
        return;
      }
      case "/status": {
        const events = [
          ctx.config.events.permission ? "permission" : null,
          ctx.config.events.question ? "question" : null,
          ctx.config.events.idle ? "idle" : null,
          ctx.config.events.error ? "error" : null,
          ctx.config.events.usage ? "usage" : null,
        ]
          .filter(Boolean)
          .join(", ");
        const lang = ctx.config.language;
        const ignore = [
          ctx.config.ignore.titles.length > 0
            ? `${t(lang, "ignoreTitles")}: ${ctx.config.ignore.titles.join(", ")}`
            : null,
          ctx.config.ignore.agents.length > 0
            ? `${t(lang, "ignoreAgents")}: ${ctx.config.ignore.agents.join(", ")}`
            : null,
        ]
          .filter(Boolean)
          .join(" · ");
        const text = [
          t(lang, "statusOnline"),
          `${t(lang, "project")}: <b>${escapeHtml(ctx.project)}</b>`,
          ctx.silenced ? t(lang, "statusSilenced") : t(lang, "statusActive"),
          ctx.interactive ? t(lang, "statusInteractive") : t(lang, "statusStandby"),
          `${t(lang, "eventsLabel")}: ${events}`,
          `${t(lang, "ignoreLabel")}: ${escapeHtml(ignore || t(lang, "ignoreNone"))}`,
        ].join("\n");
        await ctx.telegram.sendMessage(truncateHtml(text, ctx.config.maxMessageChars), call);
        return;
      }
      case "/setup": {
        const snippet = `<pre>${escapeHtml(setupSnippet(ctx))}</pre>`;
        await ctx.telegram.sendMessage(
          [
            "<b>opencode.jsonc</b>",
            snippet,
            `${t(ctx.config.language, "envVars")} <code>TELEGRAM_BOT_TOKEN</code> · <code>TELEGRAM_CHAT_ID=${escapeHtml(ctx.config.telegram.chatId)}</code>`,
          ].join("\n"),
          call
        );
        return;
      }
      default: {
        await ctx.telegram.sendMessage(t(ctx.config.language, "help"), call);
        return;
      }
    }
  } catch (error) {
    ctx.logError(`command ${cmd} failed: ${String(error)}`);
  }
}

async function handleMessage(
  ctx: AppContext,
  update: TelegramUpdate,
  call: CallOptions
): Promise<void> {
  const msg = update.message;
  if (!msg || typeof msg.text !== "string") return;
  if (!sameChat(ctx, msg.chat?.id)) return;
  if (!userAllowed(ctx, msg.from?.id)) return;
  const text = msg.text.trim();
  if (!text.startsWith("/")) return; // notifier bot: plain text ignored
  await handleCommand(ctx, text, msg.chat.id, call);
}

async function handleCallback(
  ctx: AppContext,
  update: TelegramUpdate,
  call: CallOptions
): Promise<void> {
  const cb = update.callback_query;
  if (!cb?.message) return;
  if (!sameChat(ctx, cb.message.chat?.id)) return;
  if (!userAllowed(ctx, cb.from?.id)) return;

  const messageId = cb.message.message_id;
  if (messageId === undefined) return;
  const chatId = cb.message.chat?.id;
  const fromId = cb.from?.id;
  const who = tapper(cb.from);

  // Resolve the message first, across both kinds: a callback whose data does
  // not match its message (a crafted callback, or a stale keyboard) must only
  // get a toast, never strip the buttons of a request that is still pending.
  const permRoute = permissionTap(ctx, messageId);
  const formRoute = formTap(ctx, messageId);
  if (!permRoute && !formRoute) {
    // Buttons from a previous instance / already settled.
    await staleCallbackAck(ctx, cb.id, messageId, call, cb.message.text);
    return;
  }
  const isQuestionData = !!cb.data && (cb.data === "qskip" || cb.data.startsWith("q:"));

  // Question buttons: "q:<index>" answers the form's single field, "qskip"
  // rejects the question. Same ownership/chat gates as permission taps.
  if (isQuestionData) {
    const route = formRoute;
    if (!route) {
      await staleToast(ctx, cb.id, call);
      return;
    }
    // The origin activation may restrict users more tightly than the poller
    // owner: enforce its own chat/allowlist gate before answering its route.
    if (!sameChat(route.ctx, chatId) || !userAllowed(route.ctx, fromId)) return;
    if (cb.data === "qskip") {
      await answerForm(route.ctx, messageId, route.entry, null, cb.id, who, call);
      return;
    }
    const choice = route.entry.options[Number(cb.data?.slice(2))];
    if (choice === undefined) {
      await staleToast(ctx, cb.id, call);
      return;
    }
    await answerForm(route.ctx, messageId, route.entry, choice, cb.id, who, call);
    return;
  }

  const route = permRoute;
  const decision = cb.data ? DECISIONS[cb.data] : undefined;
  if (!route || !decision) {
    await staleToast(ctx, cb.id, call);
    return;
  }
  if (!sameChat(route.ctx, chatId) || !userAllowed(route.ctx, fromId)) return;

  const origin = route.ctx;
  const entry = route.entry;
  const lang = origin.config.language;
  // Take the close bookkeeping away from the reply event while the tap is
  // answered: its plain "answered" edit would race and erase "by <user>".
  const previous = origin.permMsgs.get(entry.requestID);
  origin.permMsgs.delete(entry.requestID);
  try {
    await replyPermission(origin, entry.sessionID, entry.requestID, decision);
    forgetPermissionTap(origin, messageId);
    const text =
      decision === "reject"
        ? t(lang, "doneRejected")
        : t(lang, "doneAllowed", { decision: decisionLabel(lang, decision) });
    await reportOutcome(origin, messageId, cb.id, text, call, { by: who, final: true });
  } catch (error) {
    logReplyError(origin, "permission reply", error);
    if (isSettledError(error)) {
      forgetPermissionTap(origin, messageId);
      await reportOutcome(origin, messageId, cb.id, t(lang, "answeredInTerminal"), call, {
        final: true,
      });
    } else {
      // Keep the pending entry and the message with its buttons: the user can
      // tap again after a transient network/server failure. Editing the body
      // here would remove the inline keyboard and the only interactive path.
      if (previous !== undefined && !origin.permMsgs.has(entry.requestID)) {
        origin.permMsgs.set(entry.requestID, previous);
      }
      await reportOutcome(origin, undefined, cb.id, t(lang, "replyFailedRetry"), call);
    }
  }
}

/** Toast-only answer for a callback that does not match a live request. */
async function staleToast(ctx: AppContext, callbackId: string, call: CallOptions): Promise<void> {
  await reportOutcome(ctx, undefined, callbackId, t(ctx.config.language, "expiredOrStale"), call);
}

/**
 * Acknowledge a callback whose message has no live request (outdated, or
 * settled elsewhere): toast, and close the message keeping its visible text.
 */
async function staleCallbackAck(
  ctx: AppContext,
  callbackId: string,
  messageId: number,
  call: CallOptions,
  messageText?: string
): Promise<void> {
  await reportOutcome(ctx, messageId, callbackId, t(ctx.config.language, "expiredOrStale"), call, {
    style: "italic",
    fallbackBody: typeof messageText === "string" ? escapeHtml(messageText) : undefined,
  });
}

/**
 * Show a tap outcome in both places: a toast on the button and the message
 * body (which also drops the now-useless keyboard). The original request text
 * is kept above the outcome line, plus who answered. Feedback is best-effort:
 * a failed edit/ack never turns a successful reply into an error path.
 */
async function reportOutcome(
  ctx: AppContext,
  messageId: number | undefined,
  callbackId: string,
  text: string,
  call: CallOptions,
  opts: { style?: "bold" | "italic"; by?: string; final?: boolean; fallbackBody?: string } = {}
): Promise<void> {
  const lang = ctx.config.language;
  const line = opts.by ? `${text} — ${t(lang, "answeredBy", { who: opts.by })}` : text;
  const escaped = escapeHtml(line);
  const outcome = opts.style === "italic" ? `<i>${escaped}</i>` : `<b>${escaped}</b>`;
  const body =
    messageId === undefined ? undefined : (ctx.msgBodies.get(messageId) ?? opts.fallbackBody);
  if (messageId !== undefined && opts.final) ctx.msgBodies.delete(messageId);
  const results = await Promise.allSettled([
    ctx.telegram.answerCallbackQuery(callbackId, text, call),
    ...(messageId === undefined
      ? []
      : [
          ctx.telegram.editMessageText(
            messageId,
            withOutcome(body, outcome, ctx.config.maxMessageChars),
            call
          ),
        ]),
  ]);
  for (const result of results) {
    if (result.status === "rejected") {
      ctx.logError(`tap feedback failed: ${String(result.reason)}`);
    }
  }
}

/**
 * Settle a pending question from an explicit tap: reply through the active
 * form/question surface ({@link replyQuestion}), close the message, and fall
 * back to the "answered elsewhere" wording when the request was settled in the
 * meantime. Tap-only: the initial message is never a source of answers.
 */
async function answerForm(
  ctx: AppContext,
  messageId: number,
  formEntry: PendingForm,
  choice: FormChoice | null,
  callbackId: string,
  who: string,
  call: CallOptions
): Promise<void> {
  const lang = ctx.config.language;
  // Same as permissions: keep the reply event's plain edit from racing ours.
  const previous = ctx.formMsgs.get(formEntry.formID);
  ctx.formMsgs.delete(formEntry.formID);
  const restore = (): void => {
    if (previous !== undefined && !ctx.formMsgs.has(formEntry.formID)) {
      ctx.formMsgs.set(formEntry.formID, previous);
    }
  };
  try {
    await replyQuestion(
      ctx,
      formEntry.formID,
      formEntry.sessionID,
      formEntry.fieldKey,
      formEntry.fieldType,
      choice
    );
    forgetFormTap(ctx, messageId);
    const text = choice === null ? t(lang, "doneSkipped") : t(lang, "doneAnswered");
    await reportOutcome(ctx, messageId, callbackId, text, call, { by: who, final: true });
  } catch (error) {
    logReplyError(ctx, "question reply", error);
    if (isInvalidAnswerError(error)) {
      // The form is still pending, but the host rejected this answer shape.
      // Retrying the same tap can never succeed, so drop the buttons and
      // point at the terminal instead of looping "tap again". Checked before
      // the settled classifier: "Unknown form field" also contains "unknown form".
      // The close bookkeeping stays, so a later terminal answer still closes it.
      forgetFormTap(ctx, messageId);
      restore();
      await reportOutcome(ctx, messageId, callbackId, t(lang, "answerNotTappable"), call);
    } else if (isSettledError(error)) {
      forgetFormTap(ctx, messageId);
      await reportOutcome(ctx, messageId, callbackId, t(lang, "answeredInTerminal"), call, {
        final: true,
      });
    } else {
      // Keep the pending entry and the message with its buttons so the tap can
      // be retried; an edit would strip the inline keyboard.
      restore();
      await reportOutcome(ctx, undefined, callbackId, t(lang, "replyFailedRetry"), call);
    }
  }
}

/** Route one Telegram update (commands and callbacks). Exported for tests. */
export async function dispatch(
  ctx: AppContext,
  update: TelegramUpdate,
  signal?: AbortSignal
): Promise<void> {
  // Every Telegram call made while handling an update has a short wait budget
  // and the poller's abort signal: a long flood wait must neither stall
  // polling nor keep the lock held after dispose.
  const call: CallOptions = { maxWaitMs: INTERACTIVE_MAX_WAIT_MS, signal };
  if (update.callback_query) {
    await handleCallback(ctx, update, call);
    return;
  }
  if (update.message) {
    await handleMessage(ctx, update, call);
    return;
  }
}

/**
 * Start the polling loop. Returns a dispose that stops the loop at the next
 * cycle boundary; the lock is released only after the in-flight update has
 * been dispatched and persisted. If a host SDK call never settles, the lock
 * is kept (and heartbeated) rather than risking a split-brain standby; the
 * process then needs a restart.
 */
export function startPoller(ctx: AppContext, options: PollerOptions = {}): () => void {
  // An explicit lockDir is used as-is (tests, power users); the default is
  // namespaced per bot token so two bots on one host can never share a lock
  // or cross-pollute each other's update offset.
  const namespace = tokenNamespace(ctx.config.telegram.botToken);
  const lockDir = options.lockDir ?? path.join(defaultLockDir(), namespace);
  const longPoll = options.longPollSeconds ?? 20;
  const acquireDelay = options.acquireDelayMs ?? POLL_ACQUIRE_DELAY_MS;
  const standstill = options.standstillMs ?? STANDSTILL_MS;
  const failureDelay = options.failureDelayMs ?? FAILURE_DELAY_MS;
  const pollInterval = options.pollIntervalMs ?? 250;
  const lock = openPollerLock(lockDir, { log: ctx.log });

  let running = true;
  let owned = false;
  let releaseOwner: (() => void) | undefined;
  let commandsAttempted = false;
  /** Consecutive 409 responses; only the first of a streak is logged. */
  let conflictStreak = 0;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  const controller = new AbortController();

  const initial = readState(lockDir);
  let offset = initial.offset;
  /**
   * Persist offset + silence in one atomic write. Called after every handled
   * update (and every dedupe hit) so a dispose mid-batch, a crash or a lost
   * write can never make Telegram redeliver an update forever.
   */
  const commit = (next: number): void => {
    offset = next;
    writeState(lockDir, { offset, silenced: ctx.silenced });
  };
  if (initial.silenced) {
    ctx.silenced = true;
    ctx.log("resuming silenced state persisted by /stop");
  }
  logGroupPolicy(ctx);

  function setInteractive(value: boolean): void {
    if (owned === value) return;
    owned = value;
    if (value) {
      // Let other activations in this process send real buttons: their taps
      // are routed back here and answered through the origin activation.
      releaseOwner = registerPollerOwner(ctx);
    } else {
      releaseOwner?.();
      releaseOwner = undefined;
      commandsAttempted = false; // retry the menu after regaining ownership
    }
    ctx.interactive = value;
    try {
      options.onInteractiveChange?.(value);
    } catch (error) {
      ctx.logError(`interactive callback failed: ${String(error)}`);
    }
  }

  const loopDone = (async () => {
    while (running) {
      if (!lock.tryAcquire()) {
        setInteractive(false);
        // A live owner persists /stop; standby instances mirror it so silence
        // reaches every project of this bot token, not just the poller.
        const shared = readState(lockDir);
        if (shared.silenced !== ctx.silenced) ctx.silenced = shared.silenced;
        await sleep(acquireDelay, controller.signal);
        continue;
      }
      // Another instance may have polled while we waited: never replay its
      // updates, and honor the silence it persisted. Read-only: a standby that
      // writes here could clobber a live owner's state.
      if (!owned) {
        const shared = readState(lockDir);
        offset = Math.max(offset, shared.offset);
        ctx.silenced = shared.silenced;
      }
      setInteractive(true);
      if (!heartbeat) {
        heartbeat = setInterval(lock.heartbeat, 10_000);
        // v1 hosts have no plugin dispose chain: never keep a server process
        // alive just because of a poller heartbeat.
        (heartbeat as unknown as { unref?: () => void }).unref?.();
      }
      if (!commandsAttempted) {
        // The menu is cosmetic: attempt it once per ownership acquisition
        // instead of retrying every poll cycle (which would hammer the API on
        // failure). A lost/regained lock resets the flag, so a boot-time
        // network failure still recovers.
        commandsAttempted = true;
        // Not awaited: the bulk lane may be sitting out a flood wait, and the
        // menu must never delay polling (taps and commands).
        const failed = (error: unknown): void => {
          // Dispose aborts an in-flight menu update: not a failure.
          if (controller.signal.aborted) return;
          ctx.logError(`setMyCommands failed: ${String(error)}`);
        };
        try {
          const lang = ctx.config.language;
          void ctx.telegram
            .setMyCommands(
              [
                { command: "start", description: t(lang, "commandStart") },
                { command: "status", description: t(lang, "commandStatus") },
                { command: "setup", description: t(lang, "commandSetup") },
                { command: "stop", description: t(lang, "commandStop") },
                { command: "help", description: t(lang, "commandHelp") },
              ],
              { signal: controller.signal }
            )
            .catch(failed);
        } catch (error) {
          failed(error);
        }
      }
      try {
        const updates = await ctx.telegram.getUpdates(offset, longPoll, controller.signal);
        conflictStreak = 0;
        for (const update of updates) {
          if (!running) break;
          const seenKey = `${namespace}:${update.update_id}`;
          if (seenUpdates.has(seenKey)) {
            // Already dispatched in this process lifetime (the state write may
            // have been lost to a crash): confirm it, or Telegram returns it
            // on every poll and the offset never moves again.
            commit(update.update_id + 1);
            continue;
          }
          if (seenUpdates.size >= SEEN_MAX) {
            const oldest = seenUpdates.values().next().value;
            if (oldest !== undefined) seenUpdates.delete(oldest);
          }
          try {
            await dispatch(ctx, update, controller.signal);
          } catch (error) {
            // Never let one update poison the loop: it would be replayed on
            // every cycle. Log it and move the offset past it.
            ctx.logError(`update ${update.update_id} handling failed: ${String(error)}`);
          }
          // Persist per update, without a `running` guard: the update was
          // handled, so a dispose during the batch must not replay it (or
          // discard the /stop it just recorded).
          commit(update.update_id + 1);
          seenUpdates.add(seenKey);
        }
      } catch (error) {
        if (!running) break; // aborted by dispose
        if (error instanceof TelegramError && error.code === 409) {
          // Another consumer polls this token, or a webhook is set. Log the
          // first conflict of a streak (a webhook would otherwise stay silent
          // forever), then stand by until it stops.
          if (conflictStreak++ === 0) {
            const webhook = /webhook/i.test(error.message);
            ctx.log(
              `getUpdates 409 Conflict: ${error.message}${
                webhook
                  ? " — a webhook is set for this bot; remove it with the Bot API deleteWebhook method to use this plugin"
                  : " — another process is polling this bot token; standing by"
              }`
            );
          }
          lock.release();
          setInteractive(false);
          await sleep(standstill, controller.signal);
          continue;
        }
        // Non-409 error: do not advance offset, retry with same offset next cycle.
        // A 429 is honoured in full.
        ctx.logError(`getUpdates failed: ${String(error)}`);
        const retryAfter =
          error instanceof TelegramError && error.code === 429 ? (error.retryAfterMs ?? 0) : 0;
        await sleep(Math.max(failureDelay, retryAfter), controller.signal);
      }
      // Short pause between long-poll cycles: keeps the loop off the CPU when
      // updates come back empty and (in tests or offline mode) prevents a
      // microtask-only spin from starving timers.
      if (running) await sleep(pollInterval, controller.signal);
    }
  })().catch((error) => {
    ctx.logError(`poller crashed: ${String(error)}`);
  });

  return () => {
    running = false;
    controller.abort();
    setInteractive(false);
    // Keep the heartbeat and lock until the loop drains: releasing first lets
    // a standby acquire the lock, read stale state and overwrite the /stop
    // silence or offset that the in-flight dispatch is about to commit.
    void loopDone.finally(() => {
      if (heartbeat) clearInterval(heartbeat);
      lock.release();
    });
  };
}
