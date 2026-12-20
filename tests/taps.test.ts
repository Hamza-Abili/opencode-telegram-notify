import { beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRouter, resetProcessEventDedupe } from "../src/events.ts";
import { dispatch, resetProcessUpdateDedupe, startPoller } from "../src/poller.ts";
import {
  forgetActivationTaps,
  formTap,
  hasPollerOwner,
  permissionTap,
  registerPollerOwner,
  resetTapRouting,
} from "../src/taps.ts";
import type { FormCreatedData } from "../src/types.ts";
import { env, mkContext, permissionAsked, waitFor } from "./helpers.ts";

const CHAT = 5;

const singleSelectForm = (id = "frm_1"): FormCreatedData => ({
  form: {
    id,
    sessionID: "ses_1",
    title: "Deploy?",
    fields: [
      {
        key: "env",
        title: "Environment",
        type: "multiselect",
        options: [
          { value: "staging", label: "Alpha (staging)" },
          { value: "prod", label: "Beta (prod)" },
        ],
      },
    ],
  },
});

const cbUpdate = (
  messageId: number,
  data: string,
  opts: { chat?: number; from?: number } = {}
) => ({
  update_id: 1,
  callback_query: {
    id: `cb_${messageId}`,
    data,
    from: { id: opts.from ?? 5, first_name: "Owner" },
    message: {
      message_id: messageId,
      chat: { id: opts.chat ?? CHAT },
      text: "❓ Question",
    },
  },
});

function tmpdir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "otn-taps-"));
}

describe("process-level tap routing", () => {
  beforeEach(() => {
    resetTapRouting();
    resetProcessEventDedupe();
    resetProcessUpdateDedupe();
  });

  test("a standby in the owner's process sends permission buttons; the owner routes the tap", async () => {
    const owner = mkContext("/tmp/owner");
    const release = registerPollerOwner(owner.ctx);
    try {
      const standby = mkContext("/tmp/standby");
      standby.ctx.interactive = false;
      const router = createRouter(standby.ctx);
      await router.handle(env("p1", "permission.asked", permissionAsked("per_1"), "/tmp/standby"));
      expect(standby.calls.sent).toHaveLength(1);
      const buttons = standby.calls.sent[0].buttons as { callback_data: string }[][];
      expect(buttons.flat().map((b) => b.callback_data)).toEqual(["allow", "reject", "always"]);
      expect(standby.ctx.pending.size).toBe(1);
      expect(permissionTap(owner.ctx, 901)).toBeDefined();

      await dispatch(owner.ctx, cbUpdate(901, "allow"));
      expect(standby.answered).toEqual([
        { sessionID: "ses_1", requestID: "per_1", decision: "once" },
      ]);
      expect(standby.ctx.pending.size).toBe(0);
      expect(permissionTap(owner.ctx, 901)).toBeUndefined();
      expect(standby.calls.edits.some((e) => e.messageId === 901)).toBe(true);

      // A second tap is stale: the route is gone, no duplicate answer.
      await dispatch(owner.ctx, cbUpdate(901, "always"));
      expect(standby.answered).toHaveLength(1);
    } finally {
      release();
    }
  });

  test("a standby in the owner's process sends question buttons; the owner routes the tap", async () => {
    const owner = mkContext("/tmp/owner");
    const release = registerPollerOwner(owner.ctx);
    try {
      const standby = mkContext("/tmp/standby");
      standby.ctx.interactive = false;
      const router = createRouter(standby.ctx);
      await router.handle(env("f1", "form.created", singleSelectForm(), "/tmp/standby"));
      expect(standby.calls.sent).toHaveLength(1);
      const buttons = standby.calls.sent[0].buttons as { callback_data: string }[][];
      expect(buttons.flat().map((b) => b.callback_data)).toEqual(["q:0", "q:1", "qskip"]);
      expect(standby.ctx.pendingForms.size).toBe(1);
      expect(formTap(owner.ctx, 901)).toBeDefined();

      await dispatch(owner.ctx, cbUpdate(901, "q:0"));
      expect(standby.questionAnswers).toEqual([
        { requestID: "frm_1", answers: [["Alpha (staging)"]] },
      ]);
      expect(standby.ctx.pendingForms.size).toBe(0);
      expect(formTap(owner.ctx, 901)).toBeUndefined();
      expect(standby.calls.toasts.some((t) => t.text.includes("Answered"))).toBe(true);
    } finally {
      release();
    }
  });

  test("a standby without an owner in its process stays notify-only", async () => {
    const { ctx, calls } = mkContext("/tmp/standby");
    ctx.interactive = false;
    const router = createRouter(ctx);
    await router.handle(env("p1", "permission.asked", permissionAsked("per_1"), "/tmp/standby"));
    expect(calls.sent).toHaveLength(1);
    expect(calls.sent[0].buttons).toBeUndefined();
    expect(ctx.pending.size).toBe(0);
  });

  test("a poller owner for another bot token does not enable buttons", async () => {
    const owner = mkContext("/tmp/owner");
    const release = registerPollerOwner(owner.ctx);
    try {
      const standby = mkContext("/tmp/standby", {
        telegram: { botToken: "2:other", chatId: String(CHAT), allowedUserIds: [] },
      });
      standby.ctx.interactive = false;
      expect(hasPollerOwner(standby.ctx)).toBe(false);
      const router = createRouter(standby.ctx);
      await router.handle(env("p1", "permission.asked", permissionAsked("per_1"), "/tmp/standby"));
      expect(standby.calls.sent[0].buttons).toBeUndefined();
    } finally {
      release();
    }
  });

  test("a standby bound to a different chat of the same bot stays notify-only", async () => {
    const owner = mkContext("/tmp/owner");
    const release = registerPollerOwner(owner.ctx);
    try {
      const standby = mkContext("/tmp/standby", {
        telegram: { botToken: "1:x", chatId: "6", allowedUserIds: [] },
      });
      standby.ctx.interactive = false;
      expect(hasPollerOwner(standby.ctx)).toBe(false);
      const router = createRouter(standby.ctx);
      await router.handle(env("f1", "form.created", singleSelectForm(), "/tmp/standby"));
      expect(standby.calls.sent).toHaveLength(1);
      expect(standby.calls.sent[0].buttons).toBeUndefined();
      expect(standby.ctx.pendingForms.size).toBe(0);
    } finally {
      release();
    }
  });

  test("a standby's own allowedUserIds gate still applies to routed taps", async () => {
    const owner = mkContext("/tmp/owner");
    const release = registerPollerOwner(owner.ctx);
    try {
      const standby = mkContext("/tmp/standby", {
        telegram: { botToken: "1:x", chatId: String(CHAT), allowedUserIds: ["99"] },
      });
      standby.ctx.interactive = false;
      const router = createRouter(standby.ctx);
      await router.handle(env("p1", "permission.asked", permissionAsked("per_1"), "/tmp/standby"));
      expect(standby.calls.sent[0].buttons).toBeDefined();
      expect(permissionTap(owner.ctx, 901)).toBeDefined();

      // The owner's empty allowlist admits user 5, but the origin standby only
      // allows user 99: no answer and the unanswered message keeps its buttons.
      await dispatch(owner.ctx, cbUpdate(901, "allow", { from: 5 }));
      expect(standby.answered).toHaveLength(0);
      expect(permissionTap(owner.ctx, 901)).toBeDefined();
      expect(owner.calls.edits).toHaveLength(0);
      expect(owner.calls.toasts).toHaveLength(0);

      await dispatch(owner.ctx, cbUpdate(901, "allow", { from: 99 }));
      expect(standby.answered).toEqual([
        { sessionID: "ses_1", requestID: "per_1", decision: "once" },
      ]);
      expect(permissionTap(owner.ctx, 901)).toBeUndefined();
    } finally {
      release();
    }
  });

  test("permission.replied clears the shared route so a late tap is stale", async () => {
    const owner = mkContext("/tmp/owner");
    const release = registerPollerOwner(owner.ctx);
    try {
      const standby = mkContext("/tmp/standby");
      standby.ctx.interactive = false;
      const router = createRouter(standby.ctx);
      await router.handle(env("p1", "permission.asked", permissionAsked("per_1"), "/tmp/standby"));
      expect(permissionTap(owner.ctx, 901)).toBeDefined();

      await router.handle({
        id: "p2",
        type: "permission.replied",
        location: { directory: "/tmp/standby" },
        data: { sessionID: "ses_1", requestID: "per_1", reply: "once" },
      });
      expect(permissionTap(owner.ctx, 901)).toBeUndefined();

      await dispatch(owner.ctx, cbUpdate(901, "allow"));
      expect(standby.answered).toHaveLength(0);
      expect(owner.calls.toasts.some((t) => t.text.includes("Outdated"))).toBe(true);
    } finally {
      release();
    }
  });

  test("disposing an activation drops its shared routes", async () => {
    const owner = mkContext("/tmp/owner");
    const release = registerPollerOwner(owner.ctx);
    try {
      const standby = mkContext("/tmp/standby");
      standby.ctx.interactive = false;
      const router = createRouter(standby.ctx);
      await router.handle(env("p1", "permission.asked", permissionAsked("per_1"), "/tmp/standby"));
      await router.handle(env("f1", "form.created", singleSelectForm(), "/tmp/standby"));
      expect(permissionTap(owner.ctx, 901)).toBeDefined();

      forgetActivationTaps(standby.ctx);
      expect(permissionTap(owner.ctx, 901)).toBeUndefined();
      expect(formTap(owner.ctx, 902)).toBeUndefined();
    } finally {
      release();
    }
  });

  test("form.replied clears the shared route so a late tap is stale", async () => {
    const owner = mkContext("/tmp/owner");
    const release = registerPollerOwner(owner.ctx);
    try {
      const standby = mkContext("/tmp/standby");
      standby.ctx.interactive = false;
      const router = createRouter(standby.ctx);
      await router.handle(env("f1", "form.created", singleSelectForm(), "/tmp/standby"));
      expect(formTap(owner.ctx, 901)).toBeDefined();

      await router.handle({
        id: "f2",
        type: "form.replied",
        location: { directory: "/tmp/standby" },
        data: { id: "frm_1", sessionID: "ses_1" },
      });
      expect(formTap(owner.ctx, 901)).toBeUndefined();

      await dispatch(owner.ctx, cbUpdate(901, "q:0"));
      expect(standby.questionAnswers).toHaveLength(0);
      expect(owner.calls.toasts.some((t) => t.text.includes("Outdated"))).toBe(true);
    } finally {
      release();
    }
  });

  test("session.deleted drops shared routes for that session", async () => {
    const owner = mkContext("/tmp/owner");
    const release = registerPollerOwner(owner.ctx);
    try {
      const standby = mkContext("/tmp/standby");
      standby.ctx.interactive = false;
      const router = createRouter(standby.ctx);
      await router.handle(env("p1", "permission.asked", permissionAsked("per_1"), "/tmp/standby"));
      expect(permissionTap(owner.ctx, 901)).toBeDefined();

      await router.handle({
        id: "d1",
        type: "session.deleted",
        location: { directory: "/tmp/standby" },
        data: { sessionID: "ses_1" },
      });
      expect(permissionTap(owner.ctx, 901)).toBeUndefined();
      expect(standby.ctx.pending.size).toBe(0);
    } finally {
      release();
    }
  });

  test("a started poller registers the process owner and releases it on dispose", async () => {
    const { ctx } = mkContext();
    const lockDir = tmpdir();
    const stop = startPoller(ctx, {
      lockDir,
      longPollSeconds: 0,
      pollIntervalMs: 5,
      acquireDelayMs: 5,
      standstillMs: 5,
      failureDelayMs: 5,
    });
    expect(ctx.interactive).toBe(true);
    expect(hasPollerOwner(ctx)).toBe(true);
    stop();
    expect(hasPollerOwner(ctx)).toBe(false);
    await waitFor(() => !fs.existsSync(path.join(lockDir, "poller.lock")), "lock release");
  });
});
