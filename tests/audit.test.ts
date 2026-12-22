/**
 * Regression tests for the 2026-12 audit findings (P1–P3). Fakes only: no
 * test reaches the Telegram API.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { groupLocked, isGroupChatId, loadConfig } from "../src/config.ts";
import { createLogger } from "../src/context.ts";
import { createRouter, resetProcessEventDedupe } from "../src/events.ts";
import { optionLabel, safeCut, truncate, truncateHtml, withOutcome } from "../src/format.ts";
import { createV1EventMapper } from "../src/legacy.ts";
import { openPollerLock } from "../src/lock.ts";
import { dispatch, resetProcessUpdateDedupe, startPoller } from "../src/poller.ts";
import { formTap, permissionTap, resetTapRouting } from "../src/taps.ts";
import {
  isPreSendError,
  redactToken,
  TelegramClient,
  TelegramError,
  type TelegramUpdate,
} from "../src/telegram.ts";
import type { FormCreatedData } from "../src/types.ts";
import { env, fakeClient, mkContext, permissionAsked, waitFor } from "./helpers.ts";

const TOKEN = "1111111111:AAABBBsecretTOKEN_abc-def";

/** No lone UTF-16 surrogate (what Telegram would reject as invalid UTF-8). */
function wellFormed(value: string | undefined): boolean {
  return (
    typeof value === "string" &&
    !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(value)
  );
}

function tmpdir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "otn-audit-"));
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Manual clock + sleep: sleeps resolve only when the test releases them. */
function manualClock() {
  let now = 1_000_000;
  const sleeps: { ms: number; release: () => void }[] = [];
  return {
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
    sleeps,
    sleep(ms: number): Promise<void> {
      return new Promise((resolve) => {
        sleeps.push({
          ms,
          release: () => {
            now += ms;
            resolve();
          },
        });
      });
    },
  };
}

const singleSelectForm = (id = "frm_1", sessionID = "ses_1"): FormCreatedData => ({
  form: {
    id,
    sessionID,
    title: "Pick one",
    fields: [
      {
        key: "q0",
        type: "string",
        title: "Choice",
        options: [
          { value: "a", label: "Alpha" },
          { value: "b", label: "Beta" },
        ],
      },
    ],
  },
});

const cb = (messageId: number, data: string, user = 5, chat = 5): TelegramUpdate => ({
  update_id: 1,
  callback_query: {
    id: `cb_${messageId}_${data}`,
    data,
    from: { id: user, username: "owner" },
    message: { message_id: messageId, chat: { id: chat }, text: "🔐 old text" },
  },
});

beforeEach(() => {
  resetProcessEventDedupe();
  resetProcessUpdateDedupe();
  resetTapRouting();
});

/* ------------------------------ P1-1 groups ------------------------------ */

describe("P1-1 group chats fail closed without allowedUserIds", () => {
  const group = { botToken: "1:x", chatId: "-100123", allowedUserIds: [] as string[] };

  test("groupLocked/isGroupChatId", () => {
    expect(isGroupChatId("-100123")).toBe(true);
    expect(isGroupChatId("123")).toBe(false);
    expect(groupLocked(group)).toBe(true);
    expect(groupLocked({ ...group, allowedUserIds: ["7"] })).toBe(false);
    expect(groupLocked({ ...group, allowAnyGroupMember: true })).toBe(false);
    expect(groupLocked({ ...group, chatId: "42" })).toBe(false);
  });

  test("loadConfig parses allowAnyGroupMember and v1 env fallbacks", () => {
    const base = { telegram: { botToken: "1:abc", chatId: "-100" } };
    expect(loadConfig(base, {}).telegram.allowAnyGroupMember).toBe(false);
    expect(
      loadConfig({ telegram: { ...base.telegram, allowAnyGroupMember: true } }, {}).telegram
        .allowAnyGroupMember
    ).toBe(true);
    const fromEnv = loadConfig(base, {
      TELEGRAM_ALLOWED_USER_IDS: "7, 8",
      TELEGRAM_ALLOW_ANY_GROUP_MEMBER: "1",
    });
    expect(fromEnv.telegram.allowedUserIds).toEqual(["7", "8"]);
    expect(fromEnv.telegram.allowAnyGroupMember).toBe(true);
  });

  test("a random member's 'always' tap is ignored and permission is notify-only", async () => {
    const { ctx, calls, answered } = mkContext("/tmp/proj", { telegram: { ...group } });
    const router = createRouter(ctx, { autoRecover: false });
    await router.handle(env("e1", "permission.asked", permissionAsked("per_g")));
    expect(calls.sent).toHaveLength(1);
    expect(calls.sent[0].buttons).toBeUndefined();
    expect(calls.sent[0].text).toContain("⌨️");
    // Even a crafted callback on that message cannot answer.
    ctx.pending.set(901, { sessionID: "ses_1", requestID: "per_g", action: "shell" });
    await dispatch(ctx, cb(901, "always", 424242, -100123));
    expect(answered).toHaveLength(0);
    expect(calls.toasts).toHaveLength(0);
  });

  test("/stop from a group member is ignored", async () => {
    const { ctx, calls } = mkContext("/tmp/proj", { telegram: { ...group } });
    await dispatch(ctx, {
      update_id: 3,
      message: { message_id: 1, chat: { id: -100123 }, text: "/stop", from: { id: 424242 } },
    });
    expect(ctx.silenced).toBe(false);
    expect(calls.sent).toHaveLength(0);
  });

  test("allowAnyGroupMember: true is the explicit opt-out", async () => {
    const { ctx, calls, answered } = mkContext("/tmp/proj", {
      telegram: { ...group, allowAnyGroupMember: true },
    });
    const router = createRouter(ctx, { autoRecover: false });
    await router.handle(env("e1", "permission.asked", permissionAsked("per_g")));
    expect(calls.sent[0].buttons).toBeDefined();
    await dispatch(ctx, cb(901, "allow", 424242, -100123));
    expect(answered).toHaveLength(1);
  });

  test("startup logs the fail-closed policy clearly", async () => {
    const { ctx } = mkContext("/tmp/proj", { telegram: { ...group } });
    const logs: string[] = [];
    ctx.log = (m) => logs.push(m);
    const stop = startPoller(ctx, { lockDir: tmpdir(), acquireDelayMs: 5, pollIntervalMs: 5 });
    stop();
    expect(logs.some((l) => l.includes("failing closed") && l.includes("allowedUserIds"))).toBe(
      true
    );
  });
});

/* ------------------------- P1-2 reply during send ------------------------ */

function deferredTelegram(ctx: ReturnType<typeof mkContext>["ctx"]) {
  const pendingSends: { text: string; buttons: unknown; resolve: (id: number) => void }[] = [];
  const edits: { messageId: number; text: string }[] = [];
  ctx.telegram = {
    sendMessage(text: string, opts: { buttons?: unknown } = {}) {
      return new Promise<number>((resolve) => {
        pendingSends.push({ text, buttons: opts.buttons, resolve });
      });
    },
    async editMessageText(messageId: number, text: string) {
      edits.push({ messageId, text });
    },
    async answerCallbackQuery() {},
  } as unknown as typeof ctx.telegram;
  return { pendingSends, edits };
}

describe("P1-2 a request answered while its send is in flight is closed", () => {
  test("permission: no live route, message edited with the outcome", async () => {
    const { ctx } = mkContext();
    const { pendingSends, edits } = deferredTelegram(ctx);
    const router = createRouter(ctx, { autoRecover: false });
    const asked = router.handle(env("e1", "permission.asked", permissionAsked("per_1")));
    await waitFor(() => pendingSends.length === 1, "send in flight");
    await router.handle(
      env("e2", "permission.replied", { sessionID: "ses_1", requestID: "per_1", reply: "once" })
    );
    pendingSends[0]?.resolve(777);
    await asked;
    expect(permissionTap(ctx, 777)).toBeUndefined();
    expect(ctx.permMsgs.has("per_1")).toBe(false);
    expect(edits).toHaveLength(1);
    expect(edits[0]?.messageId).toBe(777);
    expect(edits[0]?.text).toContain("Allowed");
    expect(edits[0]?.text).toContain("shell"); // original request kept
  });

  test("question: no live route, message edited with the outcome", async () => {
    const { ctx } = mkContext();
    const { pendingSends, edits } = deferredTelegram(ctx);
    const router = createRouter(ctx, { autoRecover: false });
    const created = router.handle(env("f1", "form.created", singleSelectForm()));
    await waitFor(() => pendingSends.length === 1, "send in flight");
    await router.handle(env("f2", "form.replied", { id: "frm_1", sessionID: "ses_1" }));
    pendingSends[0]?.resolve(778);
    await created;
    expect(formTap(ctx, 778)).toBeUndefined();
    expect(edits[0]?.messageId).toBe(778);
    expect(edits[0]?.text).toContain("Answered");
    expect(edits[0]?.text).toContain("Pick one");
  });

  test("answered during the mute lookup: nothing is sent", async () => {
    const { ctx, calls } = mkContext("/tmp/proj", {
      ignore: { titles: ["background"], agents: [] },
    });
    let release: (() => void) | undefined;
    ctx.client.session = {
      get: () =>
        new Promise((resolve) => {
          release = () => resolve({ id: "ses_1", title: "interactive" });
        }),
    };
    const router = createRouter(ctx, { autoRecover: false });
    const asked = router.handle(env("e1", "permission.asked", permissionAsked("per_m")));
    await waitFor(() => release !== undefined, "mute lookup");
    await router.handle(
      env("e2", "permission.replied", { sessionID: "ses_1", requestID: "per_m", reply: "once" })
    );
    release?.();
    await asked;
    expect(calls.sent).toHaveLength(0);
    expect(ctx.permMsgs.has("per_m")).toBe(false);
  });
});

/* ------------------------- P1-3 / P1-4 transport ------------------------- */

describe("P1-3 retry_after is honoured and taps have a priority lane", () => {
  test("the full retry_after is waited before the retry", async () => {
    const clock = manualClock();
    let attempts = 0;
    const client = new TelegramClient({
      token: TOKEN,
      chatId: "1",
      now: clock.now,
      sleep: (ms) => clock.sleep(ms),
      fetchImpl: async () => {
        attempts++;
        return attempts === 1
          ? json({ ok: false, description: "flood", parameters: { retry_after: 60 } }, 429)
          : json({ ok: true, result: { message_id: 3 } });
      },
    });
    const sent = client.sendMessage("x");
    await waitFor(() => clock.sleeps.length === 1, "flood wait");
    expect(clock.sleeps[0]?.ms).toBe(60_000);
    expect(attempts).toBe(1); // no early retry inside the window
    clock.sleeps[0]?.release();
    expect(await sent).toBe(3);
    expect(attempts).toBe(2);
  });

  test("a callback ack is not blocked behind a 429'd send", async () => {
    const clock = manualClock();
    const methods: string[] = [];
    const client = new TelegramClient({
      token: TOKEN,
      chatId: "1",
      now: clock.now,
      sleep: (ms) => clock.sleep(ms),
      fetchImpl: async (url) => {
        const method = url.split("/").pop() ?? "";
        methods.push(method);
        if (method === "sendMessage" && methods.filter((m) => m === method).length === 1) {
          return json({ ok: false, description: "flood", parameters: { retry_after: 60 } }, 429);
        }
        return json({ ok: true, result: method === "sendMessage" ? { message_id: 1 } : true });
      },
    });
    const send = client.sendMessage("bulk");
    await waitFor(() => clock.sleeps.length === 1, "send waiting");
    await client.answerCallbackQuery("cb", "ok"); // resolves while the send waits
    await client.editMessageText(1, "edited");
    expect(methods).toEqual(["sendMessage", "answerCallbackQuery", "editMessageText"]);
    clock.sleeps[0]?.release();
    await send;
  });

  test("a send whose wait exceeds its budget is dropped without another request", async () => {
    const clock = manualClock();
    let attempts = 0;
    const client = new TelegramClient({
      token: TOKEN,
      chatId: "1",
      now: clock.now,
      sleep: (ms) => clock.sleep(ms),
      fetchImpl: async () => {
        attempts++;
        return json({ ok: false, description: "flood", parameters: { retry_after: 600 } }, 429);
      },
    });
    const error = await client.sendMessage("done", { maxWaitMs: 60_000 }).catch((e) => e);
    expect(error).toBeInstanceOf(TelegramError);
    expect((error as TelegramError).code).toBe(429);
    expect(attempts).toBe(1);
    // The lane stays blocked: the next low-value send fails fast, no request.
    await expect(client.sendMessage("again", { maxWaitMs: 1000 })).rejects.toBeInstanceOf(
      TelegramError
    );
    expect(attempts).toBe(1);
  });

  test("getUpdates 429 carries retry_after for the poller", async () => {
    const client = new TelegramClient({
      token: TOKEN,
      chatId: "1",
      fetchImpl: async () =>
        json({ ok: false, description: "flood", parameters: { retry_after: 7 } }, 429),
    });
    const error = (await client.getUpdates(0, 0).catch((e) => e)) as TelegramError;
    expect(error.code).toBe(429);
    expect(error.retryAfterMs).toBe(7000);
  });

  test("the poller honours a getUpdates 429 retry_after", async () => {
    const { ctx } = mkContext();
    const polls: number[] = [];
    ctx.telegram.getUpdates = async () => {
      polls.push(Date.now());
      if (polls.length === 1) throw new TelegramError("flood", 429, 300);
      return [];
    };
    const stop = startPoller(ctx, {
      lockDir: tmpdir(),
      longPollSeconds: 0,
      pollIntervalMs: 1,
      failureDelayMs: 1,
      acquireDelayMs: 1,
    });
    await waitFor(() => polls.length >= 2, "second poll", 3000);
    stop();
    expect((polls[1] ?? 0) - (polls[0] ?? 0)).toBeGreaterThanOrEqual(280);
  });
});

describe("P1-4 sendMessage is never repeated after an ambiguous failure", () => {
  test("an idempotent edit is retried after a timeout", async () => {
    let deliveries = 0;
    const client = new TelegramClient({
      token: TOKEN,
      chatId: "1",
      timeoutMs: 20,
      sleep: async () => undefined,
      fetchImpl: (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          deliveries++; // the server got it; the response is lost
          init?.signal?.addEventListener("abort", () =>
            reject(new DOMException("Aborted", "AbortError"))
          );
        }),
    });
    await expect(client.editMessageText(1, "x")).rejects.toBeInstanceOf(TelegramError);
    expect(deliveries).toBe(4);
  });

  test("network reset on sendMessage: one attempt only", async () => {
    let deliveries = 0;
    const client = new TelegramClient({
      token: TOKEN,
      chatId: "1",
      fetchImpl: async () => {
        deliveries++;
        throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
      },
    });
    await expect(client.sendMessage("x")).rejects.toBeInstanceOf(TelegramError);
    expect(deliveries).toBe(1);
  });

  test("aborted (timed-out) sendMessage: one attempt only", async () => {
    let deliveries = 0;
    const client = new TelegramClient({
      token: TOKEN,
      chatId: "1",
      fetchImpl: async () => {
        deliveries++;
        throw new DOMException("The operation timed out.", "TimeoutError");
      },
    });
    await expect(client.sendMessage("x")).rejects.toBeInstanceOf(TelegramError);
    expect(deliveries).toBe(1);
  });

  test("5xx on sendMessage is not retried; on editMessageText it is", async () => {
    let sends = 0;
    let edits = 0;
    const client = new TelegramClient({
      token: TOKEN,
      chatId: "1",
      sleep: async () => undefined,
      fetchImpl: async (url) => {
        if (url.endsWith("/sendMessage")) {
          sends++;
          return json({ ok: false, description: "Bad Gateway" }, 502);
        }
        edits++;
        return edits === 1
          ? json({ ok: false, description: "Bad Gateway" }, 502)
          : json({ ok: true, result: true });
      },
    });
    await expect(client.sendMessage("x")).rejects.toBeInstanceOf(TelegramError);
    expect(sends).toBe(1);
    await client.editMessageText(1, "y");
    expect(edits).toBe(2);
  });

  test("a pre-send connect failure is retried (nothing was delivered)", async () => {
    let attempts = 0;
    const client = new TelegramClient({
      token: TOKEN,
      chatId: "1",
      sleep: async () => undefined,
      fetchImpl: async () => {
        attempts++;
        if (attempts === 1) {
          throw Object.assign(new TypeError("fetch failed"), {
            cause: { code: "ECONNREFUSED" },
          });
        }
        return json({ ok: true, result: { message_id: 9 } });
      },
    });
    expect(await client.sendMessage("x")).toBe(9);
    expect(attempts).toBe(2);
    expect(isPreSendError({ code: "ConnectionRefused" })).toBe(true);
    expect(isPreSendError(new DOMException("x", "AbortError"))).toBe(false);
  });
});

/* ------------------------------ P2-1 kinds ------------------------------- */

describe("P2-1 a callback of the wrong kind never strips pending buttons", () => {
  test("q:* on a permission message: toast only, request still pending", async () => {
    const { ctx, calls, answered } = mkContext();
    const router = createRouter(ctx, { autoRecover: false });
    await router.handle(env("e1", "permission.asked", permissionAsked("per_1")));
    await dispatch(ctx, cb(901, "q:0"));
    await dispatch(ctx, cb(901, "qskip"));
    expect(calls.edits).toHaveLength(0);
    expect(calls.toasts).toHaveLength(2);
    expect(permissionTap(ctx, 901)).toBeDefined();
    expect(answered).toHaveLength(0);
  });

  test("allow on a question message, or an out-of-range option: toast only", async () => {
    const { ctx, calls } = mkContext();
    ctx.client.session = {
      async get() {
        return { id: "ses_1" };
      },
      form: {
        async reply() {
          return undefined;
        },
        async cancel() {
          return undefined;
        },
      },
    };
    const router = createRouter(ctx, { autoRecover: false });
    await router.handle(env("f1", "form.created", singleSelectForm()));
    await dispatch(ctx, cb(901, "allow"));
    await dispatch(ctx, cb(901, "q:99"));
    expect(calls.edits).toHaveLength(0);
    expect(calls.toasts).toHaveLength(2);
    expect(formTap(ctx, 901)).toBeDefined();
  });

  test("no route of either kind: outdated edit keeps the visible text", async () => {
    const { ctx, calls } = mkContext();
    await dispatch(ctx, cb(950, "allow"));
    expect(calls.edits).toHaveLength(1);
    expect(calls.edits[0]?.text).toContain("old text");
    expect(calls.edits[0]?.text).toContain("Outdated");
  });
});

/* ---------------------------- P2-2 disposal ------------------------------ */

describe("P2-2 an activation disposed mid-send registers no route", () => {
  test("late send after dispose leaves no tap route", async () => {
    const { ctx } = mkContext();
    const { pendingSends } = deferredTelegram(ctx);
    const router = createRouter(ctx, { autoRecover: false });
    const asked = router.handle(env("e1", "permission.asked", permissionAsked("per_d")));
    await waitFor(() => pendingSends.length === 1, "send in flight");
    ctx.disposed = true; // app dispose
    pendingSends[0]?.resolve(801);
    await asked;
    expect(ctx.pending.size).toBe(0);
    const { ctx: owner } = mkContext();
    expect(permissionTap(owner, 801)).toBeUndefined();
  });

  test("a route whose origin was disposed is ignored by the router", async () => {
    const { ctx: origin } = mkContext();
    origin.interactive = false;
    const { ctx: owner, calls } = mkContext();
    const { rememberPermissionTap } = await import("../src/taps.ts");
    rememberPermissionTap(origin, 802, { sessionID: "ses_1", requestID: "r", action: "x" });
    origin.disposed = true;
    expect(permissionTap(owner, 802)).toBeUndefined();
    await dispatch(owner, cb(802, "allow"));
    expect(calls.toasts[0]?.text).toContain("Outdated");
  });
});

/* --------------------------- P2-3 / P2-4 text ---------------------------- */

describe("P2-3 grapheme-safe truncation", () => {
  test("truncate never leaves a lone surrogate or splits a ZWJ emoji", () => {
    const out = truncate(`a${"😀".repeat(10)}`, 3);
    expect(wellFormed(out)).toBe(true);
    const family = "👨‍👩‍👧";
    const cut = truncate(`ab${family}cd`, 5);
    expect(wellFormed(cut)).toBe(true);
    expect(cut === "ab…" || cut.includes(family)).toBe(true);
    expect(safeCut("a😀", 2)).toBe(1);
  });

  test("truncateHtml is well-formed at an emoji boundary", () => {
    const html = `<b>${"😀".repeat(400)}</b>`;
    for (const max of [9, 10, 11, 12, 13]) {
      const out = truncateHtml(html, max);
      expect(wellFormed(out)).toBe(true);
      expect(out.length).toBeLessThanOrEqual(max);
    }
  });

  test("question button labels are cut on grapheme boundaries", async () => {
    const { ctx, calls } = mkContext();
    const router = createRouter(ctx, { autoRecover: false });
    const form = singleSelectForm("frm_e");
    const field = form.form.fields[0];
    if (field?.options?.[0]) field.options[0].label = `${"x".repeat(59)}😀tail`;
    await router.handle(env("f1", "form.created", form));
    const buttons = calls.sent[0]?.buttons as { text: string }[][];
    expect(wellFormed(buttons[0]?.[0]?.text)).toBe(true);
  });
});

describe("P2-4 empty option labels and rejected button messages", () => {
  test("empty label and value fall back to a numbered label", async () => {
    expect(optionLabel({ label: "", value: "" }, 1, "en")).toBe("Option 2");
    expect(optionLabel({ label: "", value: "v" }, 0, "en")).toBe("v");
    const { ctx, calls } = mkContext();
    const router = createRouter(ctx, { autoRecover: false });
    const form = singleSelectForm("frm_empty");
    const field = form.form.fields[0];
    if (field)
      field.options = [
        { value: "", label: "" },
        { value: "b", label: "" },
      ];
    await router.handle(env("f1", "form.created", form));
    const buttons = calls.sent[0]?.buttons as { text: string }[][];
    expect(buttons.flat().map((b) => b.text)).toEqual(["Option 1", "b", "⏹ Skip"]);
  });

  test("a 400 on a message with buttons is re-sent notify-only once", async () => {
    const { ctx, calls } = mkContext();
    const original = ctx.telegram.sendMessage.bind(ctx.telegram);
    let first = true;
    ctx.telegram.sendMessage = async (text, opts) => {
      if (first && opts?.buttons) {
        first = false;
        throw new TelegramError("Bad Request: text must be non-empty", 400);
      }
      return original(text, opts);
    };
    const router = createRouter(ctx, { autoRecover: false });
    await router.handle(env("e1", "permission.asked", permissionAsked("per_400")));
    expect(calls.sent).toHaveLength(1);
    expect(calls.sent[0]?.buttons).toBeUndefined();
    expect(calls.sent[0]?.text).toContain("⌨️");
    expect(ctx.pending.size).toBe(0);
  });
});

/* -------------------------- P2-5 / P2-8 recovery ------------------------- */

describe("P2-5 / P2-8 recovery re-sends pending permissions, bounded", () => {
  function recoveringClient(sessions: number, perSession: (id: string) => unknown[]) {
    const client = fakeClient("/tmp/proj");
    let inFlight = 0;
    let maxInFlight = 0;
    let listCalls = 0;
    const track = async <T>(value: T): Promise<T> => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 2));
      inFlight--;
      return value;
    };
    client.session = {
      async get() {
        return { id: "ses_1" };
      },
      async list() {
        listCalls++;
        return { data: Array.from({ length: sessions }, (_, i) => ({ id: `ses_${i}` })) };
      },
    };
    const reply = client.permission?.reply;
    client.permission = {
      reply: reply as NonNullable<typeof client.permission>["reply"],
      list: (input: { sessionID: string }) =>
        track({ data: perSession(input.sessionID) as never[] }),
    };
    return {
      client,
      stats: () => ({ maxInFlight, listCalls }),
    };
  }

  test("pending permissions are re-announced with buttons after a reload", async () => {
    const { ctx, calls } = mkContext();
    const { client } = recoveringClient(2, (id) =>
      id === "ses_1" ? [{ id: "per_r", sessionID: "ses_1", action: "edit", resources: ["a"] }] : []
    );
    ctx.client = client;
    const router = createRouter(ctx, { autoRecover: false });
    await router.recover();
    expect(calls.sent).toHaveLength(1);
    expect(calls.sent[0]?.buttons).toBeDefined();
    expect(calls.sent[0]?.text).toContain("edit");
    expect(ctx.permMsgs.get("per_r")).toBe(901);
  });

  test("per-session calls are bounded and repeated recovery is rate-limited", async () => {
    const { ctx } = mkContext();
    const { client, stats } = recoveringClient(20, () => []);
    ctx.client = client;
    const router = createRouter(ctx, { autoRecover: false });
    await Promise.all([router.recover(), router.recover()]); // single-flight
    await router.recover(); // inside the interval: no new scan
    expect(stats().listCalls).toBe(1);
    expect(stats().maxInFlight).toBeLessThanOrEqual(4);
    expect(stats().maxInFlight).toBeGreaterThan(1);
  });
});

/* ------------------------------ P2-7 v1 ids ------------------------------ */

describe("P2-7 v1 occurrence ids differ across mapper instances", () => {
  test("a reloaded mapper does not reuse the previous ids", () => {
    const a = createV1EventMapper("/tmp/proj");
    const b = createV1EventMapper("/tmp/proj");
    const idle = { type: "session.idle", properties: { sessionID: "ses_1" } };
    expect(a(idle)?.id).not.toBe(b(idle)?.id);
    // Within one mapper, ids stay unique per occurrence.
    expect(a(idle)?.id).not.toBe(a(idle)?.id);
  });
});

/* ------------------------------ P3 findings ------------------------------ */

describe("P3-1 a 409 Conflict is logged once per streak", () => {
  test("webhook conflict logs a deleteWebhook hint once", async () => {
    const { ctx } = mkContext();
    const logs: string[] = [];
    ctx.log = (m) => logs.push(m);
    let polls = 0;
    ctx.telegram.getUpdates = async () => {
      polls++;
      throw new TelegramError(
        "Conflict: can't use getUpdates method while webhook is active; use deleteWebhook to delete the webhook first",
        409
      );
    };
    const stop = startPoller(ctx, {
      lockDir: tmpdir(),
      longPollSeconds: 0,
      pollIntervalMs: 1,
      standstillMs: 1,
      acquireDelayMs: 1,
      failureDelayMs: 1,
    });
    await waitFor(() => polls >= 4, "several 409s");
    stop();
    const conflicts = logs.filter((l) => l.includes("409"));
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toContain("deleteWebhook");
  });
});

describe("P3-3 outcome edits keep the request and who answered", () => {
  test("tap outcome keeps the body and appends 'by @user'", async () => {
    const { ctx, calls } = mkContext();
    const router = createRouter(ctx, { autoRecover: false });
    await router.handle(env("e1", "permission.asked", permissionAsked("per_1")));
    await dispatch(ctx, cb(901, "always"));
    const edit = calls.edits.at(-1)?.text ?? "";
    expect(edit).toContain("shell");
    expect(edit).toContain("<code>ls</code>");
    expect(edit).toContain("Allowed (always)");
    expect(edit).toContain("by @owner");
    expect(edit).not.toContain("<b><b>");
  });

  test("a reply event racing the tap does not erase the 'by' line", async () => {
    const { ctx, calls } = mkContext();
    const router = createRouter(ctx, { autoRecover: false });
    ctx.client.permission = {
      async reply() {
        // The host emits permission.replied while the reply is in flight.
        await router.handle(
          env("e2", "permission.replied", {
            sessionID: "ses_1",
            requestID: "per_1",
            reply: "once",
          })
        );
      },
    };
    await router.handle(env("e1", "permission.asked", permissionAsked("per_1")));
    await dispatch(ctx, cb(901, "allow"));
    expect(calls.edits).toHaveLength(1);
    expect(calls.edits[0]?.text).toContain("by @owner");
  });

  test("terminal close keeps the original body", async () => {
    const { ctx, calls } = mkContext();
    const router = createRouter(ctx, { autoRecover: false });
    await router.handle(env("e1", "permission.asked", permissionAsked("per_1")));
    await router.handle(
      env("e2", "permission.replied", { sessionID: "ses_1", requestID: "per_1", reply: "reject" })
    );
    expect(calls.edits[0]?.text).toContain("shell");
    expect(calls.edits[0]?.text).toContain("Rejected");
    expect(calls.edits[0]?.text).not.toContain("⌨️");
  });

  test("withOutcome keeps the outcome within the limit", () => {
    const out = withOutcome("x".repeat(5000), "<b>done</b>", 600);
    expect(out.length).toBeLessThanOrEqual(600);
    expect(out.endsWith("<b>done</b>")).toBe(true);
  });
});

describe("P3-4 redaction and file modes", () => {
  test("URL-encoded token and the bare secret are redacted", () => {
    const encoded = encodeURIComponent(TOKEN);
    const secret = TOKEN.split(":")[1] ?? "";
    const out = redactToken(`a ${encoded} b ${secret} c ${TOKEN}`, TOKEN);
    expect(out).not.toContain(secret);
    expect(out).not.toContain("1111111111");
    expect(out).not.toContain("%3A");
  });

  describe("files are created 0600 even with a permissive umask", () => {
    let previous = 0;
    beforeEach(() => {
      previous = process.umask(0o022);
    });
    afterEach(() => {
      process.umask(previous);
    });

    test("log, lock and state files", async () => {
      const dir = tmpdir();
      const logFile = path.join(dir, "plugin.log");
      createLogger(TOKEN, logFile).log("hello");
      expect(fs.statSync(logFile).mode & 0o777).toBe(0o600);

      const lockDir = path.join(dir, "lock");
      const lock = openPollerLock(lockDir);
      expect(lock.tryAcquire()).toBe(true);
      expect(fs.statSync(lock.file).mode & 0o777).toBe(0o600);
      expect(fs.statSync(lockDir).mode & 0o777).toBe(0o700);
      lock.heartbeat();
      expect(fs.statSync(lock.file).mode & 0o777).toBe(0o600);
      lock.release();

      const { ctx } = mkContext();
      let served = false;
      ctx.telegram.getUpdates = async () => {
        if (served) return [];
        served = true;
        return [{ update_id: 10, message: { message_id: 1, chat: { id: 99 }, text: "x" } }];
      };
      const stateDir = path.join(dir, "state");
      const stop = startPoller(ctx, {
        lockDir: stateDir,
        longPollSeconds: 0,
        pollIntervalMs: 1,
      });
      const stateFile = path.join(stateDir, "poller.offset.json");
      await waitFor(() => fs.existsSync(stateFile), "state file");
      stop();
      expect(fs.statSync(stateFile).mode & 0o777).toBe(0o600);
    });
  });
});

describe("P3-5 poller sleeps are abortable", () => {
  test("dispose during a long failure back-off releases the lock promptly", async () => {
    const { ctx } = mkContext();
    let polls = 0;
    ctx.telegram.getUpdates = async () => {
      polls++;
      throw new Error("offline");
    };
    const lockDir = tmpdir();
    const stop = startPoller(ctx, {
      lockDir,
      longPollSeconds: 0,
      failureDelayMs: 60_000,
      pollIntervalMs: 1,
    });
    await waitFor(() => polls === 1, "first poll");
    const started = Date.now();
    stop();
    await waitFor(() => !fs.existsSync(path.join(lockDir, "poller.lock")), "lock released", 1000);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe("P3-6 a throwing update does not poison the loop", () => {
  test("offset advances past an update whose handling throws", async () => {
    const { ctx, calls } = mkContext();
    const errors: string[] = [];
    ctx.logError = (m) => errors.push(m);
    let served = 0;
    const poison = {
      update_id: 20,
      get callback_query(): never {
        throw new Error("boom");
      },
    } as unknown as TelegramUpdate;
    ctx.telegram.getUpdates = async (offset: number) => {
      served++;
      if (offset <= 20) return [poison];
      if (offset === 21) {
        return [
          {
            update_id: 21,
            message: { message_id: 2, chat: { id: 5 }, text: "/help", from: { id: 5 } },
          },
        ];
      }
      return [];
    };
    const stop = startPoller(ctx, { lockDir: tmpdir(), longPollSeconds: 0, pollIntervalMs: 1 });
    await waitFor(() => calls.sent.length === 1, "next update handled");
    stop();
    expect(served).toBeGreaterThanOrEqual(2);
    expect(errors.some((e) => e.includes("update 20 handling failed"))).toBe(true);
  });
});

/* ---------------------- review follow-ups (0.9.0) ------------------------ */

describe("review: tap-path calls have short budgets and honour dispose", () => {
  test("an ack never waits behind an edit sitting out a flood wait", async () => {
    const clock = manualClock();
    const methods: string[] = [];
    const client = new TelegramClient({
      token: TOKEN,
      chatId: "1",
      now: clock.now,
      sleep: (ms) => clock.sleep(ms),
      fetchImpl: async (url) => {
        const method = url.split("/").pop() ?? "";
        methods.push(method);
        if (method === "editMessageText" && methods.length === 1) {
          return json({ ok: false, description: "flood", parameters: { retry_after: 60 } }, 429);
        }
        return json({ ok: true, result: true });
      },
    });
    const edit = client.editMessageText(1, "x");
    await waitFor(() => clock.sleeps.length === 1, "edit waiting");
    await client.answerCallbackQuery("cb", "ok");
    expect(methods).toEqual(["editMessageText", "answerCallbackQuery"]);
    clock.sleeps[0]?.release();
    await edit;
  });

  test("an ack queued behind another ack keeps its own 10 s budget", async () => {
    const clock = manualClock();
    let acks = 0;
    const client = new TelegramClient({
      token: TOKEN,
      chatId: "1",
      now: clock.now,
      sleep: (ms) => clock.sleep(ms),
      fetchImpl: async () => {
        acks++;
        return acks === 1
          ? json({ ok: false, description: "flood", parameters: { retry_after: 9 } }, 429)
          : json({ ok: true, result: true });
      },
    });
    const first = client.answerCallbackQuery("cb1", "a");
    const second = client.answerCallbackQuery("cb2", "b").catch((e) => e);
    await waitFor(() => clock.sleeps.some((x) => x.ms === 9_000), "first ack waiting");
    // The queued ack's own budget timer fires while the first still waits.
    const budget = clock.sleeps.find((x) => x.ms === 10_000);
    expect(budget).toBeDefined();
    budget?.release();
    expect(await second).toBeInstanceOf(TelegramError);
    clock.sleeps.find((x) => x.ms === 9_000)?.release();
    await first;
    expect(acks).toBe(2); // the second ack never reached Telegram
  });

  test("a tap's edit under a long flood wait is dropped, not waited for", async () => {
    const clock = manualClock();
    const methods: string[] = [];
    const { ctx } = mkContext();
    ctx.telegram = new TelegramClient({
      token: TOKEN,
      chatId: "5",
      now: clock.now,
      sleep: (ms) => clock.sleep(ms),
      fetchImpl: async (url) => {
        const method = url.split("/").pop() ?? "";
        methods.push(method);
        if (method === "editMessageText") {
          return json({ ok: false, description: "flood", parameters: { retry_after: 300 } }, 429);
        }
        return json({ ok: true, result: true });
      },
    });
    ctx.pending.set(901, { sessionID: "ses_1", requestID: "per_1", action: "shell" });
    const errors: string[] = [];
    ctx.logError = (m) => errors.push(m);
    await dispatch(ctx, cb(901, "allow"));
    expect(clock.sleeps).toHaveLength(0); // no 300 s wait inside dispatch
    expect(methods.sort()).toEqual(["answerCallbackQuery", "editMessageText"]);
    expect(errors.some((e) => e.includes("tap feedback failed"))).toBe(true);
  });

  test("dispose aborts a command reply waiting on retry_after and frees the lock", async () => {
    const { ctx } = mkContext();
    let sends = 0;
    const client = new TelegramClient({
      token: TOKEN,
      chatId: "5",
      fetchImpl: async (url) => {
        if (url.endsWith("/setMyCommands")) return json({ ok: true, result: true });
        sends++;
        return json({ ok: false, description: "flood", parameters: { retry_after: 10 } }, 429);
      },
    });
    let served = false;
    ctx.telegram = client;
    ctx.telegram.getUpdates = async () => {
      if (served) return [];
      served = true;
      return [
        {
          update_id: 30,
          message: { message_id: 4, chat: { id: 5 }, text: "/help", from: { id: 5 } },
        },
      ];
    };
    const lockDir = tmpdir();
    const stop = startPoller(ctx, { lockDir, longPollSeconds: 0, pollIntervalMs: 1 });
    await waitFor(() => sends === 1, "command reply rate limited");
    const started = Date.now();
    stop();
    await waitFor(() => !fs.existsSync(path.join(lockDir, "poller.lock")), "lock released", 2000);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(sends).toBe(1);
  });
});

describe("review: settled outcomes are only kept for in-flight sends", () => {
  test("a reply with no pending send leaves no trace", async () => {
    const { ctx, calls } = mkContext();
    const router = createRouter(ctx, { autoRecover: false });
    await router.handle(
      env("e1", "permission.replied", { sessionID: "ses_1", requestID: "per_x", reply: "once" })
    );
    // An entry here would suppress this (hypothetical) later notification.
    await router.handle(env("e2", "permission.asked", permissionAsked("per_x")));
    expect(calls.sent).toHaveLength(1);
  });

  test("a send without a message id is cleaned up by its reply", async () => {
    const { ctx } = mkContext();
    ctx.telegram.sendMessage = async () => undefined;
    const router = createRouter(ctx, { autoRecover: false });
    await router.handle(env("e1", "permission.asked", permissionAsked("per_n")));
    expect(ctx.permMsgs.get("per_n")).toBe(-1);
    await router.handle(
      env("e2", "permission.replied", { sessionID: "ses_1", requestID: "per_n", reply: "once" })
    );
    expect(ctx.permMsgs.has("per_n")).toBe(false);
  });
});

describe("review: locked groups and config", () => {
  test("a silenced locked group logs how to recover", () => {
    const { ctx } = mkContext("/tmp/proj", {
      telegram: { botToken: "1:x", chatId: "-100123", allowedUserIds: [] },
    });
    const dir = tmpdir();
    fs.writeFileSync(
      path.join(dir, "poller.offset.json"),
      JSON.stringify({ offset: 0, silenced: true })
    );
    const logs: string[] = [];
    ctx.log = (m) => logs.push(m);
    const stop = startPoller(ctx, { lockDir: dir, acquireDelayMs: 5, pollIntervalMs: 5 });
    stop();
    expect(logs.some((l) => l.includes("failing closed") && l.includes("/start"))).toBe(true);
    expect(logs.some((l) => l.includes("silenced by an earlier /stop"))).toBe(true);
  });

  test("allowedUserIds expands ${VAR} before splitting", () => {
    const cfg = loadConfig(
      { telegram: { botToken: "1:abc", chatId: "-100", allowedUserIds: "${IDS}" } },
      { IDS: "7, 8 9" }
    );
    expect(cfg.telegram.allowedUserIds).toEqual(["7", "8", "9"]);
    const list = loadConfig(
      { telegram: { botToken: "1:abc", chatId: "-100", allowedUserIds: ["${IDS}", "10"] } },
      { IDS: "7,8" }
    );
    expect(list.telegram.allowedUserIds).toEqual(["7", "8", "10"]);
  });
});

describe("review: queued calls honour their budget and abort while queued", () => {
  function floodClient(clock: ReturnType<typeof manualClock>, methods: string[]) {
    const seen = new Map<string, number>();
    return new TelegramClient({
      token: TOKEN,
      chatId: "5",
      now: clock.now,
      sleep: (ms) => clock.sleep(ms),
      fetchImpl: async (url) => {
        const method = url.split("/").pop() ?? "";
        methods.push(method);
        const n = (seen.get(method) ?? 0) + 1;
        seen.set(method, n);
        // The first call of each method sits out a 120 s flood wait.
        if (n === 1 && method !== "setMyCommands") {
          return json({ ok: false, description: "flood", parameters: { retry_after: 120 } }, 429);
        }
        return json({ ok: true, result: method === "sendMessage" ? { message_id: n } : true });
      },
    });
  }

  test("a send queued behind a 120 s flood wait rejects at its 15 s budget", async () => {
    const clock = manualClock();
    const methods: string[] = [];
    const client = floodClient(clock, methods);
    const first = client.sendMessage("completion");
    await waitFor(() => clock.sleeps.some((x) => x.ms === 120_000), "flood wait");
    const queued = client.sendMessage("reply", { maxWaitMs: 15_000 }).catch((e) => e);
    await waitFor(() => clock.sleeps.some((x) => x.ms === 15_000), "budget timer");
    clock.sleeps.find((x) => x.ms === 15_000)?.release();
    const error = await queued;
    expect(error).toBeInstanceOf(TelegramError);
    expect(String(error)).toContain("wait budget");
    expect(methods).toEqual(["sendMessage"]); // the queued reply never ran
    // The lane stays serialized: a later call still runs after the first.
    const later = client.sendMessage("later");
    clock.sleeps.find((x) => x.ms === 120_000)?.release();
    expect(await first).toBe(2);
    expect(await later).toBe(3);
    expect(methods).toEqual(["sendMessage", "sendMessage", "sendMessage"]);
  });

  test("a queued send rejects immediately on abort", async () => {
    const clock = manualClock();
    const methods: string[] = [];
    const client = floodClient(clock, methods);
    void client.sendMessage("completion").catch(() => undefined);
    await waitFor(() => clock.sleeps.some((x) => x.ms === 120_000), "flood wait");
    const controller = new AbortController();
    const queued = client
      .sendMessage("reply", { maxWaitMs: 15_000, signal: controller.signal })
      .catch((e) => e);
    controller.abort();
    const error = await queued;
    expect(error).toBeInstanceOf(TelegramError);
    expect(String(error)).toContain("aborted");
    expect(methods).toEqual(["sendMessage"]);
  });

  test("a tap edit queued behind a router close edit rejects at 15 s", async () => {
    const clock = manualClock();
    const methods: string[] = [];
    const client = floodClient(clock, methods);
    // Router close edit: default 5 min budget, sits out the 120 s window.
    const close = client.editMessageText(1, "closed");
    await waitFor(() => clock.sleeps.some((x) => x.ms === 120_000), "flood wait");
    const tap = client.editMessageText(2, "tap", { maxWaitMs: 15_000 }).catch((e) => e);
    await waitFor(() => clock.sleeps.some((x) => x.ms === 15_000), "budget timer");
    clock.sleeps.find((x) => x.ms === 15_000)?.release();
    expect(await tap).toBeInstanceOf(TelegramError);
    expect(methods).toEqual(["editMessageText"]);
    clock.sleeps.find((x) => x.ms === 120_000)?.release();
    await close;
  });

  test("dispose frees the lock while a command reply is queued behind a flood wait", async () => {
    const clock = manualClock();
    const methods: string[] = [];
    const { ctx } = mkContext();
    const client = floodClient(clock, methods);
    ctx.telegram = client;
    // A completion notification already waits out a 120 s window.
    void client.sendMessage("completion").catch(() => undefined);
    await waitFor(() => clock.sleeps.some((x) => x.ms === 120_000), "flood wait");
    let served = false;
    ctx.telegram.getUpdates = async () => {
      if (served) return [];
      served = true;
      return [
        {
          update_id: 40,
          message: { message_id: 4, chat: { id: 5 }, text: "/help", from: { id: 5 } },
        },
      ];
    };
    const lockDir = tmpdir();
    const stop = startPoller(ctx, { lockDir, longPollSeconds: 0, pollIntervalMs: 1 });
    await waitFor(() => clock.sleeps.some((x) => x.ms === 15_000), "reply queued");
    const started = Date.now();
    stop();
    await waitFor(() => !fs.existsSync(path.join(lockDir, "poller.lock")), "lock released", 2000);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(methods.filter((m) => m === "sendMessage")).toHaveLength(1);
  });
});
