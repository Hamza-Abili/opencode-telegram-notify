/**
 * opencode-telegram-notify — runtime context shared by the event router
 * and the Telegram poller.
 */

import fs from "node:fs";
import type { AppConfig } from "./config.ts";
import { redactToken, type TelegramClient } from "./telegram.ts";
import type {
  FormAnswer,
  LooseQuestion,
  PermissionDecision,
  PermissionReplyField,
  TokenUsageInfo,
  V2Client,
} from "./types.ts";

export interface PendingPermission {
  sessionID: string;
  requestID: string;
  action: string;
}

/** One answer choice of a choice question. */
export interface FormChoice {
  value: string;
  label: string;
}

/** Form field types that can be rendered as tap choices. */
export type ChoiceFieldType = "string" | "multiselect";

/** A pending question with one choice field rendered as tap buttons. */
export interface PendingForm {
  formID: string;
  sessionID: string;
  fieldKey: string;
  fieldType: ChoiceFieldType;
  options: FormChoice[];
}

/** Upper bound for the session caches; oldest entries are evicted first. */
export const CACHE_MAX = 500;

/** Recent sessions scanned once at startup for pending forms (v2 recovery). */
export const RECOVERY_SESSION_LIMIT = 50;

/** Drop oldest insertion-order entries so long-lived hosts stay bounded. */
export function trimMap<K, V>(map: Map<K, V>, max = CACHE_MAX): void {
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) return;
    map.delete(oldest);
  }
}

export function trimSet<T>(set: Set<T>, max = CACHE_MAX): void {
  while (set.size > max) {
    const oldest = set.values().next().value;
    if (oldest === undefined) return;
    set.delete(oldest);
  }
}

export interface AppContext {
  config: AppConfig;
  client: V2Client;
  telegram: TelegramClient;
  /** Resolved plugin root (equals client.location.directory). */
  root: string;
  /** Basename of the root project directory, for headers. */
  project: string;
  /** Cache of session titles seen on the event stream. */
  sessionTitles: Map<string, string>;
  /** Cache of session agent names, used by the `ignore.agents` matcher. */
  sessionAgents: Map<string, string>;
  /**
   * SessionIDs whose `session.get` lookup already settled, plus deleted
   * sessions. A host may report no title/agent/parent, so the caches cannot
   * tell "not known yet" from "asked and absent"; this set keeps the matcher
   * from asking again (and from querying a deleted ancestor).
   */
  sessionLookups: Set<string>;
  /** sessionID -> parentID; null means the session is known to be top-level. */
  sessionParents: Map<string, string | null>;
  /** sessionID -> directory attribution index (for events without location). */
  sessionDirs: Map<string, string>;
  /** Telegram message id -> pending permission (callback routing). */
  pending: Map<number, PendingPermission>;
  /** Telegram message id -> pending choice question (callback routing). */
  pendingForms: Map<number, PendingForm>;
  /** permission request id -> telegram message id (close notifications). */
  permMsgs: Map<string, number>;
  /** form id -> telegram message id, to close question messages. */
  formMsgs: Map<string, number>;
  /**
   * Telegram message id -> closed-form body of the request (no buttons hint),
   * so outcome edits keep what was asked instead of erasing it.
   */
  msgBodies: Map<number, string>;
  /** Set when the activation is disposed; late sends must not register routes. */
  disposed?: boolean;
  /** True after /stop in the bound chat; re-enabled by /start. */
  silenced: boolean;
  /**
   * Whether this activation currently owns the Telegram poller. Only the
   * owner receives button callbacks directly; same-process standbys share tap
   * routing with it (see taps.ts), while standbys in other processes send
   * plain notifications instead of dead buttons.
   */
  interactive: boolean;
  /** Cached permission reply shape that this host accepted. */
  permissionReplyField?: PermissionReplyField;
  log(message: string): void;
  logError(message: string): void;
}

/** Append-only, redacting logger. Line-oriented; safe to file or console. */
export function createLogger(
  token: string,
  logFile?: string
): { log: (m: string) => void; logError: (m: string) => void } {
  let write: (line: string) => void = (line) => console.log(line);
  if (logFile) {
    write = (line) => {
      try {
        // 0600 at creation: log lines carry session titles and project paths.
        fs.appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`, { mode: 0o600 });
      } catch {
        // never let logging break the plugin
      }
    };
  }
  const safe = (m: string) => redactToken(String(m), token);
  return {
    log: (m) => write(`[opencode-telegram-notify] ${safe(m)}`),
    logError: (m) => write(`[opencode-telegram-notify][error] ${safe(m)}`),
  };
}

/**
 * Reply to a pending permission using the v2 client.
 *
 * opencode 2.0.32 uses `decision`; early v2 builds and the v1 adapter use
 * `reply`. The first successful shape is cached, so the fallback is probed at
 * most once per activation instead of on every tap.
 */
export async function replyPermission(
  ctx: AppContext,
  sessionID: string,
  requestID: string,
  decision: PermissionDecision,
  message?: string
): Promise<void> {
  const perm = ctx.client.permission;
  if (!perm) throw new Error("permission client not available");

  const preferred = ctx.permissionReplyField ?? ctx.client.permissionReplyField;
  const order: PermissionReplyField[] =
    preferred === "reply" ? ["reply", "decision"] : ["decision", "reply"];

  let firstError: unknown;
  for (const field of order) {
    try {
      if (field === "decision") {
        await perm.reply({ sessionID, requestID, decision, message });
      } else {
        await perm.reply({ sessionID, requestID, reply: decision, message });
      }
      if (ctx.permissionReplyField !== field) {
        ctx.permissionReplyField = field;
        if (field === "reply") ctx.log("permission.reply uses the legacy `reply` field");
      }
      return;
    } catch (error) {
      firstError ??= error;
    }
  }
  throw firstError instanceof Error ? firstError : new Error(String(firstError));
}

/** True when an error means the permission/form was already settled. */
export function isSettledError(error: unknown): boolean {
  const err = error as { code?: unknown; status?: unknown; message?: unknown } | undefined;
  const code = Number(err?.code ?? err?.status);
  if (code === 404 || code === 409 || code === 410) return true;
  const message = String(err?.message ?? error).toLowerCase();
  return /already (answered|replied|resolved|settled)|not found|no pending|does not exist|unknown (request|permission|form)|\bsettled\b|expired/.test(
    message
  );
}

/**
 * True when a form answer was rejected by the host's field validation. Unlike
 * a settled form, the form is still pending: retrying the same tap can never
 * succeed, so the message must point back to the terminal instead of offering
 * the button again.
 */
export function isInvalidAnswerError(error: unknown): boolean {
  const err = error as { name?: unknown; _tag?: unknown; message?: unknown } | undefined;
  const kind = String(err?.name ?? err?._tag ?? "");
  if (/InvalidAnswer/i.test(kind)) return true;
  return /too few selections|too many selections|invalid option|does not match pattern|has invalid pattern|missing required form field|form field is too (short|long|small|large)|form field is not active|unknown form field|expected .* for form field/i.test(
    String(err?.message ?? error)
  );
}

/**
 * The v2 form client only accepts real session IDs (`ses…`). MCP elicitation
 * forms are owned by the `"global"` sentinel and cannot be answered through
 * `session.form`, so they stay notify-only.
 */
export function isSessionOwnedID(sessionID: string): boolean {
  return sessionID.startsWith("ses");
}

/** Check if any question reply surface is available on the client. */
export function hasQuestionReplySurface(ctx: AppContext): boolean {
  return !!(
    ctx.client.session?.form?.reply ||
    ctx.client.question?.reply ||
    ctx.client.session?.question?.reply
  );
}

/** Check if any question skip surface is available. */
export function hasQuestionSkipSurface(ctx: AppContext): boolean {
  return !!(
    ctx.client.session?.form?.cancel ||
    ctx.client.question?.reject ||
    ctx.client.session?.question?.reject
  );
}

/** Log the full error details for debugging permission/form replies. */
export function logReplyError(ctx: AppContext, label: string, error: unknown): void {
  const err = error as
    | { code?: unknown; status?: unknown; message?: unknown; cause?: unknown; response?: unknown }
    | undefined;
  const details = {
    code: err?.code ?? err?.status,
    message: err?.message,
    cause: err?.cause ? String(err.cause).slice(0, 200) : undefined,
    response: err?.response ? String(err.response).slice(0, 200) : undefined,
  };
  ctx.logError(`${label} failed: ${JSON.stringify(details)}`);
}

function questionSurface(ctx: AppContext, scoped?: boolean): LooseQuestion | undefined {
  if (scoped) return ctx.client.session?.question;
  return ctx.client.question;
}

async function replyWithQuestionSurface(
  ctx: AppContext,
  formID: string,
  sessionID: string,
  choice: FormChoice
): Promise<void> {
  // Legacy surfaces expect answer labels; the official form surface below
  // receives machine values.
  const answers = [[choice.label]];
  const surface = questionSurface(ctx);
  if (surface?.reply) {
    await surface.reply({ requestID: formID, answers });
    return;
  }
  const scoped = questionSurface(ctx, true);
  if (scoped?.reply) {
    await scoped.reply({
      requestID: formID,
      sessionID,
      questionV2Reply: { answers },
    });
    return;
  }
  throw new Error("question reply surface not available");
}

/**
 * Answer a pending question (form) from a Telegram tap.
 *
 * Preference order: official `session.form.reply` with the field key and
 * machine value, then the legacy global/scoped `question.reply` with labels.
 * `null` means "skip": use `session.form.cancel` first, then `question.reject`.
 * A missing surface throws.
 */
export async function replyQuestion(
  ctx: AppContext,
  formID: string,
  sessionID: string,
  fieldKey: string,
  fieldType: ChoiceFieldType,
  choice: FormChoice | null
): Promise<void> {
  if (choice === null) {
    const form = ctx.client.session?.form;
    if (form?.cancel) {
      await form.cancel({ sessionID, formID });
      return;
    }
    // Older hosts only expose the legacy question surfaces.
    const surface = [questionSurface(ctx), questionSurface(ctx, true)].find((s) => s?.reject);
    if (!surface?.reject) throw new Error("question reject surface not available");
    await surface.reject({ requestID: formID, sessionID });
    return;
  }

  const form = ctx.client.session?.form;
  if (form?.reply) {
    const answer: FormAnswer =
      fieldType === "multiselect" ? { [fieldKey]: [choice.value] } : { [fieldKey]: choice.value };
    try {
      await form.reply({ sessionID, formID, answer });
      return;
    } catch (error) {
      // Without a fallback surface, surface the real error so settled
      // requests are still recognized instead of being reported as retryable.
      if (!ctx.client.question?.reply && !ctx.client.session?.question?.reply) throw error;
      ctx.log(`session.form.reply failed, trying question.reply: ${String(error)}`);
    }
  }
  await replyWithQuestionSurface(ctx, formID, sessionID, choice);
}

/**
 * One `session.get` call: warms the title, agent and parent caches (used by the
 * mute matcher) and returns the session's cumulative cost/token counters when
 * the host reports them (opencode v2 sessions do; v1 and minimal surfaces do
 * not, and the caller then simply omits the usage line).
 */
export async function sessionInfo(
  ctx: AppContext,
  sessionID: string
): Promise<{ title?: string; cost?: number; tokens?: TokenUsageInfo } | undefined> {
  const get = ctx.client.session?.get;
  if (!get) return undefined;
  try {
    const info = await get({ sessionID });
    const title = typeof info?.title === "string" && info.title !== "" ? info.title : undefined;
    // A `session.created` / `session.renamed` / `session.agent.selected` event
    // that landed while this lookup was in flight is newer than the snapshot,
    // so it must win: only fill gaps, never overwrite.
    if (title && !ctx.sessionTitles.has(sessionID)) ctx.sessionTitles.set(sessionID, title);
    const agent = typeof info?.agent === "string" && info.agent !== "" ? info.agent : undefined;
    if (agent && !ctx.sessionAgents.has(sessionID)) ctx.sessionAgents.set(sessionID, agent);
    const parentID =
      typeof info?.parentID === "string" && info.parentID !== "" ? info.parentID : undefined;
    if (!ctx.sessionParents.has(sessionID)) {
      // A completed lookup settles the parent question either way, so the
      // subagent check does not repeat the API call. An event that landed
      // while the lookup was in flight already populated the map and wins.
      ctx.sessionParents.set(sessionID, parentID ?? null);
      trimMap(ctx.sessionParents);
    }
    // Remember the lookup even when the host reports neither field: the mute
    // matcher must not retry it on every later event. Failed calls are not
    // recorded, so a transient error is retried.
    ctx.sessionLookups.add(sessionID);
    trimSet(ctx.sessionLookups);
    const tokens = info?.tokens;
    return {
      title,
      cost: typeof info?.cost === "number" && Number.isFinite(info.cost) ? info.cost : undefined,
      tokens:
        tokens && typeof tokens.input === "number" && typeof tokens.output === "number"
          ? tokens
          : undefined,
    };
  } catch (error) {
    ctx.logError(`session.get failed: ${String(error)}`);
    return undefined;
  }
}

/** Concurrent per-session list calls during recovery. */
const RECOVERY_CONCURRENCY = 4;

/** Run `task` over `items` with at most `limit` calls in flight. */
async function eachLimited<T>(
  items: T[],
  limit: number,
  task: (item: T) => Promise<void>
): Promise<void> {
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const item = items[next++] as T;
      await task(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

function listItems(result: unknown): unknown[] {
  if (Array.isArray(result)) return result;
  const data = (result as { data?: unknown; items?: unknown } | undefined)?.data;
  if (Array.isArray(data)) return data;
  const items = (result as { items?: unknown } | undefined)?.items;
  return Array.isArray(items) ? items : [];
}

/** Pending requests found by restart/handover recovery. */
export interface PendingRequests {
  /** Bare form/question objects; normalized by the router. */
  questions: unknown[];
  /** Pending permission requests (`Permission.Request` shape). */
  permissions: unknown[];
}

/**
 * List pending questions and permissions for restart recovery: the legacy
 * global `question.list` when the host exposes it, plus, for the newest
 * sessions of this root, pending v2 forms (`session.form.list`, 2.4.5+) and
 * pending permissions (`permission.list({sessionID})`). One `session.list`
 * call, then bounded-concurrency per-session calls.
 */
export async function listPendingRequests(ctx: AppContext): Promise<PendingRequests> {
  const out: PendingRequests = { questions: [], permissions: [] };

  const list = questionSurface(ctx)?.list;
  if (list) {
    try {
      out.questions.push(...listItems(await list({ directory: ctx.root })));
    } catch (error) {
      ctx.logError(`question.list failed: ${String(error)}`);
    }
  }

  // Forms and permission requests live in the running server's memory, so
  // recovery scans recent sessions of this root and asks each one.
  const formList = ctx.client.session?.form?.list;
  const permissionList = ctx.client.permission?.list;
  const sessionList = ctx.client.session?.list;
  if ((formList || permissionList) && sessionList) {
    try {
      const page = await sessionList({
        limit: RECOVERY_SESSION_LIMIT,
        archived: false,
        directory: ctx.root,
      });
      const ids = listItems(page)
        .map((session) => (session as { id?: unknown } | undefined)?.id)
        .filter((id): id is string => typeof id === "string")
        .slice(0, RECOVERY_SESSION_LIMIT);
      await eachLimited(ids, RECOVERY_CONCURRENCY, async (sessionID) => {
        if (formList) {
          try {
            out.questions.push(...listItems(await formList({ sessionID })));
          } catch (error) {
            ctx.logError(`session.form.list failed for ${sessionID}: ${String(error)}`);
          }
        }
        if (permissionList) {
          try {
            out.permissions.push(...listItems(await permissionList({ sessionID })));
          } catch (error) {
            ctx.logError(`permission.list failed for ${sessionID}: ${String(error)}`);
          }
        }
      });
    } catch (error) {
      ctx.logError(`session.list failed: ${String(error)}`);
    }
  }

  return out;
}
