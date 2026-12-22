/**
 * opencode-telegram-notify — zero-dependency Telegram Bot API client.
 *
 * Design rules:
 *  - no external bot framework (supply chain stays empty);
 *  - every network call has a timeout and tolerates failure without crashing opencode;
 *  - the bot token never appears in logs or thrown error messages;
 *  - calls are serialized per lane: tap feedback (acks, edits) never waits
 *    behind bulk notifications, and each lane honours Telegram 429 windows;
 *  - sendMessage is never repeated after an ambiguous failure (no duplicates).
 */

const API_BASE = "https://api.telegram.org/bot";
const DEFAULT_TIMEOUT_MS = 10_000;
/**
 * sendMessage is not idempotent, so it gets one longer attempt instead of
 * several short ones: a timeout after Telegram accepted the request would
 * otherwise duplicate the message (and its buttons).
 */
const SEND_TIMEOUT_MS = 20_000;
const MAX_RETRIES = 3;
/**
 * Upper bound for one honoured Telegram 429 `retry_after`. Telegram's flood
 * waits are normally seconds to minutes; the cap only protects against a
 * nonsensical value. The wait is honoured in full (never retried early).
 */
const DEFAULT_MAX_RETRY_AFTER_MS = 3_600_000;
/** Default budget a call may spend waiting for a rate-limit window. */
const DEFAULT_MAX_WAIT_MS = 300_000;
/** A callback query toast is useless after Telegram's short answer window. */
const CALLBACK_MAX_WAIT_MS = 10_000;
/**
 * Budget for calls made while the poller dispatches an update (tap edits,
 * command replies): a long flood wait must not stall polling or dispose.
 */
export const INTERACTIVE_MAX_WAIT_MS = 15_000;

/**
 * Convert a Telegram `retry_after` (seconds) to milliseconds: at least 1 s,
 * 3 s when missing, and at most `maxMs` (a sanity cap, 1 h by default).
 */
export function boundedRetryAfter(
  seconds: number | undefined,
  maxMs: number = DEFAULT_MAX_RETRY_AFTER_MS
): number {
  const value = typeof seconds === "number" && Number.isFinite(seconds) ? seconds : 3;
  return Math.min(Math.max(value * 1000, 1000), maxMs);
}

/**
 * Redact any token fragment found in a string: the full token, its
 * URL-encoded form, the secret half on its own and the numeric bot id.
 */
export function redactToken(text: string, token: string): string {
  if (!token) return text;
  const colon = token.indexOf(":");
  const head = colon > 0 ? token.slice(0, colon) : token;
  const secret = colon > 0 ? token.slice(colon + 1) : "";
  let out = text;
  const replace = (needle: string, label: string): void => {
    if (needle) out = out.split(needle).join(label);
  };
  replace(token, "<redacted-token>");
  replace(encodeURIComponent(token), "<redacted-token>");
  // Short secrets would redact ordinary words; real secrets are ~35 chars.
  if (secret.length >= 8) {
    replace(secret, "<redacted-secret>");
    replace(encodeURIComponent(secret), "<redacted-secret>");
  }
  replace(head, "<redacted-id>");
  return out;
}

export class TelegramError extends Error {
  constructor(
    message: string,
    readonly code?: number,
    /** For 429: how long Telegram asked us to wait (ms). */
    readonly retryAfterMs?: number
  ) {
    super(message);
    this.name = "TelegramError";
  }
}

/** Error codes raised before any byte of the request reached the server. */
const PRE_SEND_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ConnectionRefused",
  "FailedToOpenSocket",
  "DNSError",
]);

/**
 * Whether a fetch failure proves the request was never delivered (DNS or
 * connect failure). Timeouts, resets and aborts are ambiguous: Telegram may
 * already have processed the call.
 */
export function isPreSendError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; current && depth < 4; depth++) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && PRE_SEND_CODES.has(code)) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/**
 * Send lanes, each with its own FIFO and 429 window. Callback acks and edits
 * (the reaction to a tap) never wait behind bulk notifications, and an ack
 * never waits behind an edit that is sitting out a flood wait.
 */
type Lane = "ack" | "edit" | "bulk";

interface RequestOptions {
  timeoutMs?: number;
  retries?: number;
  signal?: AbortSignal;
  /** Lane whose rate-limit window applies (getUpdates uses none). */
  lane?: Lane;
  /**
   * Retry after an ambiguous failure (timeout, network reset, 5xx). Only safe
   * for idempotent methods; sendMessage would duplicate the message.
   */
  idempotent?: boolean;
  /**
   * Absolute time after which the call gives up instead of waiting for a 429
   * window. Set when the call is queued, so time spent behind other calls on
   * the same lane counts against the budget.
   */
  deadline?: number;
}

interface LaneTail {
  /** Settles (never rejects) once every call queued so far has finished. */
  promise: Promise<void>;
  done: boolean;
}

function queuedTooLong(method: string): TelegramError {
  return new TelegramError(`telegram ${method} dropped: queued past its wait budget`, 429);
}

/** Per-call options shared by the queued methods. */
export interface CallOptions {
  /**
   * Maximum time this call may spend queued or waiting for a Telegram
   * rate-limit window before it is dropped (ms).
   */
  maxWaitMs?: number;
  /** Abort (for example the poller's dispose): stops any wait immediately. */
  signal?: AbortSignal;
}

export interface TelegramUpdate {
  update_id: number;
  callback_query?: {
    id: string;
    data?: string;
    from: { id: number; username?: string; first_name?: string };
    message?: {
      message_id: number;
      chat: { id: number };
      text?: string;
    };
  };
  message?: {
    message_id: number;
    chat: { id: number };
    text?: string;
    from?: { id: number; username?: string; first_name?: string };
  };
}

export interface InlineButton {
  text: string;
  callback_data: string;
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface TelegramClientOptions {
  token: string;
  /** Destination chat (id can be negative for groups). */
  chatId: string;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  /** Internal/test knob: sanity cap for one honoured 429 wait (default 1 h). */
  maxRetryAfterMs?: number;
  /** Internal/test knobs: clock and sleep. */
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface SendOptions extends CallOptions {
  buttons?: InlineButton[][];
  silent?: boolean;
  // maxWaitMs defaults to 5 min; low-value notifications (completion) use a
  // short budget instead of arriving minutes late.
}

export class TelegramClient {
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;
  private readonly maxRetryAfterMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Per lane: the settled-or-pending tail of the FIFO. */
  private readonly tails: Record<Lane, LaneTail> = {
    ack: { promise: Promise.resolve(), done: true },
    edit: { promise: Promise.resolve(), done: true },
    bulk: { promise: Promise.resolve(), done: true },
  };
  /** Per lane: Telegram asked us not to call before this timestamp (429). */
  private readonly blockedUntil: Record<Lane, number> = { ack: 0, edit: 0, bulk: 0 };

  constructor(private readonly options: TelegramClientOptions) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxRetryAfterMs = options.maxRetryAfterMs ?? DEFAULT_MAX_RETRY_AFTER_MS;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? sleep;
  }

  /**
   * Internal: one API call with a timeout and bounded retries.
   *
   * - 429: the lane is blocked for the full `retry_after`; the call waits for
   *   it (within `maxWaitMs`) and retries, because a 429 guarantees that the
   *   request was not executed.
   * - 4xx: terminal.
   * - Pre-send network errors (DNS/connect): retried, nothing was delivered.
   * - Timeouts, resets and 5xx are ambiguous: retried only for idempotent
   *   methods.
   */
  private async request<T>(
    method: string,
    payload: Record<string, unknown>,
    opts: RequestOptions = {}
  ): Promise<T> {
    const url = `${API_BASE}${this.options.token}/${method}`;
    const JJ = Math.max(0, opts.retries ?? MAX_RETRIES);
    const lane = opts.lane;
    const deadline = opts.deadline ?? this.now() + DEFAULT_MAX_WAIT_MS;
    let lastError: unknown;
    for (let attempt = 0; attempt <= JJ; attempt++) {
      if (opts.signal?.aborted) {
        throw new TelegramError(`telegram ${method} aborted`);
      }
      if (lane) {
        const wait = this.blockedUntil[lane] - this.now();
        if (wait > 0) {
          if (this.now() + wait > deadline) {
            throw new TelegramError(
              `telegram ${method} dropped: rate limited for another ${Math.ceil(wait / 1000)} s`,
              429,
              wait
            );
          }
          await this.sleep(wait, opts.signal);
          if (opts.signal?.aborted) throw new TelegramError(`telegram ${method} aborted`);
        }
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? this.timeoutMs);
      // An outer signal (caller dispose) aborts the in-flight attempt promptly.
      const onOuterAbort = (): void => controller.abort();
      if (opts.signal) {
        if (opts.signal.aborted) controller.abort();
        else opts.signal.addEventListener("abort", onOuterAbort, { once: true });
      }
      let retryDelay = 0;
      try {
        const res = await this.fetchImpl(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
          signal: controller.signal,
        });
        const body = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          result?: T;
          description?: string;
          parameters?: { retry_after?: number };
        };
        if (res.ok && body.ok && body.result !== undefined) {
          return body.result;
        }
        const code = res.status;
        const description = redactToken(
          String(body.description ?? `HTTP ${code}`),
          this.options.token
        );
        if (code === 429) {
          const waitMs = boundedRetryAfter(body.parameters?.retry_after, this.maxRetryAfterMs);
          if (lane) {
            this.blockedUntil[lane] = Math.max(this.blockedUntil[lane], this.now() + waitMs);
          }
          lastError = new TelegramError(description, code, waitMs);
          if (!lane) throw lastError; // caller (poller) owns its own back-off
          continue; // the lane window above enforces the wait
        }
        if (code >= 500) {
          lastError = new TelegramError(description, code);
          if (!opts.idempotent) throw lastError; // may have been executed
          retryDelay = 500 * 2 ** attempt;
        } else {
          // 4xx: terminal, do not retry.
          throw new TelegramError(description, code);
        }
      } catch (error) {
        if (error instanceof TelegramError) throw error; // terminal
        lastError = error;
        // Aborted from outside, or out of attempts: no point backing off.
        if (opts.signal?.aborted || attempt === JJ) break;
        // A timeout or reset may have reached Telegram: never repeat a
        // non-idempotent call then, or the chat gets duplicate messages.
        if (!opts.idempotent && !isPreSendError(error)) break;
        retryDelay = 500 * 2 ** attempt;
      } finally {
        clearTimeout(timer);
        opts.signal?.removeEventListener("abort", onOuterAbort);
      }
      if (retryDelay > 0 && attempt < JJ) await this.sleep(retryDelay, opts.signal);
    }
    if (lastError instanceof TelegramError) throw lastError;
    throw new TelegramError(
      redactToken(`telegram ${method} failed: ${String(lastError)}`, this.options.token)
    );
  }

  /**
   * Queue a task on one lane so concurrent calls never collide.
   *
   * The deadline starts now, and both the deadline and the abort signal are
   * live while the call is still queued: the wait for earlier calls (which may
   * be sitting out a long `retry_after`) is raced against them, and a call
   * that loses the race rejects without ever running. The lane stays
   * serialized: the next call waits for the earlier calls and this one.
   */
  private enqueue<T>(
    lane: Lane,
    method: string,
    call: CallOptions,
    defaultWaitMs: number,
    task: (deadline: number) => Promise<T>
  ): Promise<T> {
    const deadline = this.now() + (call.maxWaitMs ?? defaultWaitMs);
    const previous = this.tails[lane];
    const turn = previous.done
      ? Promise.resolve()
      : this.waitTurn(previous.promise, deadline, call.signal, method);
    const run = turn.then(async (): Promise<T> => {
      if (call.signal?.aborted) throw new TelegramError(`telegram ${method} aborted`);
      if (this.now() > deadline) throw queuedTooLong(method);
      return task(deadline);
    });
    const tail: LaneTail = {
      promise: Promise.allSettled([previous.promise, run]).then(() => undefined),
      done: false,
    };
    void tail.promise.then(() => {
      tail.done = true;
    });
    this.tails[lane] = tail;
    return run;
  }

  /**
   * Resolve when `previous` settles; reject first if `signal` aborts or the
   * deadline passes. The deadline timer and the abort listener are cleared as
   * soon as the race is decided.
   */
  private waitTurn(
    previous: Promise<void>,
    deadline: number,
    signal: AbortSignal | undefined,
    method: string
  ): Promise<void> {
    if (signal?.aborted) return Promise.reject(new TelegramError(`telegram ${method} aborted`));
    const remaining = deadline - this.now();
    if (remaining <= 0) return Promise.reject(queuedTooLong(method));
    return new Promise<void>((resolve, reject) => {
      const timer = new AbortController();
      let decided = false;
      const decide = (outcome: () => void): void => {
        if (decided) return;
        decided = true;
        timer.abort(); // stops the deadline sleep
        signal?.removeEventListener("abort", onAbort);
        outcome();
      };
      const onAbort = (): void =>
        decide(() => reject(new TelegramError(`telegram ${method} aborted`)));
      signal?.addEventListener("abort", onAbort, { once: true });
      void previous.then(() => decide(resolve));
      void this.sleep(remaining, timer.signal).then(() =>
        decide(() => reject(queuedTooLong(method)))
      );
    });
  }

  /** Send a message; returns the created message id (for later edits). */
  sendMessage(text: string, options: SendOptions = {}): Promise<number | undefined> {
    return this.enqueue("bulk", "sendMessage", options, DEFAULT_MAX_WAIT_MS, async (deadline) => {
      const payload: Record<string, unknown> = {
        chat_id: this.options.chatId,
        text,
        parse_mode: "HTML",
        disable_web_page_preview: true,
        disable_notification: options.silent === true,
      };
      if (options.buttons?.length) payload.reply_markup = { inline_keyboard: options.buttons };
      const result = await this.request<{ message_id: number }>("sendMessage", payload, {
        lane: "bulk",
        idempotent: false,
        timeoutMs: Math.max(this.timeoutMs, SEND_TIMEOUT_MS),
        deadline,
        signal: options.signal,
      });
      return result?.message_id;
    });
  }

  /** Edit a previously sent message (also replaces inline buttons). */
  editMessageText(
    messageId: number,
    text: string,
    options: { buttons?: InlineButton[][] } & CallOptions = {}
  ): Promise<void> {
    return this.enqueue(
      "edit",
      "editMessageText",
      options,
      DEFAULT_MAX_WAIT_MS,
      async (deadline) => {
        const payload: Record<string, unknown> = {
          chat_id: this.options.chatId,
          message_id: messageId,
          text,
          parse_mode: "HTML",
          disable_web_page_preview: true,
        };
        payload.reply_markup = options.buttons?.length
          ? { inline_keyboard: options.buttons }
          : { inline_keyboard: [] };
        try {
          // Re-applying the same edit is harmless ("not modified"), so it is
          // safe to retry after an ambiguous failure.
          await this.request<boolean>("editMessageText", payload, {
            lane: "edit",
            idempotent: true,
            deadline,
            signal: options.signal,
          });
        } catch (error) {
          // Editing to identical content is a Telegram no-op, not a failure.
          if (error instanceof TelegramError && /message is not modified/i.test(error.message)) {
            return;
          }
          throw error;
        }
      }
    );
  }

  /** Acknowledge a button press (hides the spinner, shows the toast). */
  answerCallbackQuery(
    callbackQueryId: string,
    text: string,
    options: CallOptions = {}
  ): Promise<void> {
    // The budget is capped: a toast after Telegram's answer window is useless.
    const call = {
      ...options,
      maxWaitMs: Math.min(options.maxWaitMs ?? CALLBACK_MAX_WAIT_MS, CALLBACK_MAX_WAIT_MS),
    };
    return this.enqueue(
      "ack",
      "answerCallbackQuery",
      call,
      CALLBACK_MAX_WAIT_MS,
      async (deadline) => {
        await this.request<boolean>(
          "answerCallbackQuery",
          { callback_query_id: callbackQueryId, text, show_alert: false },
          { lane: "ack", idempotent: true, deadline, signal: options.signal }
        );
      }
    );
  }

  /** Long-poll updates. One consumer per bot token; conflict handling is upstream. */
  getUpdates(
    offset: number,
    longPollSeconds = 25,
    signal?: AbortSignal
  ): Promise<TelegramUpdate[]> {
    // Long polling needs a longer timeout than the server wait, and no retries:
    // the caller loop retries every cycle anyway (and honours a 429 itself).
    return this.request<TelegramUpdate[]>(
      "getUpdates",
      { offset, timeout: longPollSeconds, allowed_updates: ["callback_query", "message"] },
      { timeoutMs: (longPollSeconds + 5) * 1000, retries: 0, signal }
    );
  }

  /** Register the bot command menu (the ☰ menu button in Telegram). */
  setMyCommands(
    commands: { command: string; description: string }[],
    options: CallOptions = {}
  ): Promise<boolean> {
    return this.enqueue("bulk", "setMyCommands", options, 60_000, async (deadline) => {
      await this.request<boolean>(
        "setMyCommands",
        { commands },
        { lane: "bulk", idempotent: true, deadline, signal: options.signal }
      );
      return true;
    });
  }
}

/** Sleep that resolves early (without throwing) when `signal` aborts. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const done = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    (timer as unknown as { unref?: () => void }).unref?.();
    signal?.addEventListener("abort", done, { once: true });
  });
}
