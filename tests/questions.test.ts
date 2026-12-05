import { beforeEach, describe, expect, test } from "bun:test";
import { createRouter, resetProcessEventDedupe } from "../src/events.ts";
import { dispatch, resetProcessUpdateDedupe } from "../src/poller.ts";
import type { FormCreatedData } from "../src/types.ts";
import { env, fakeClient, mkContext, waitFor } from "./helpers.ts";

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

const cbUpdate = (messageId: number, data: string) => ({
  update_id: 1,
  callback_query: {
    id: `cb_${messageId}`,
    data,
    from: { id: 5, first_name: "Owner" },
    message: { message_id: messageId, chat: { id: CHAT }, text: "❓ Question" },
  },
});

describe("questions — notify", () => {
  beforeEach(() => {
    resetProcessEventDedupe();
    resetProcessUpdateDedupe();
  });

  test("single-select form sends tap buttons and registers the pending form", async () => {
    const { ctx, calls } = mkContext();
    const router = createRouter(ctx);
    await router.handle(env("f1", "form.created", singleSelectForm()));
    expect(calls.sent).toHaveLength(1);
    expect(calls.sent[0].text).toContain("👆");
    const buttons = calls.sent[0].buttons as { callback_data: string }[][];
    expect(buttons.flat().map((b) => b.callback_data)).toEqual(["q:0", "q:1", "qskip"]);
    expect(ctx.pendingForms.size).toBe(1);
    expect(ctx.formMsgs.get("frm_1")).toBe(901);
  });

  test("skip button is omitted when the client cannot skip", async () => {
    const { ctx, calls } = mkContext();
    if (ctx.client.question) ctx.client.question.reject = undefined;
    const router = createRouter(ctx);
    await router.handle(env("f1", "form.created", singleSelectForm()));
    const buttons = calls.sent[0].buttons as { callback_data: string }[][];
    expect(buttons.flat().map((b) => b.callback_data)).toEqual(["q:0", "q:1"]);
  });

  test("notify-only when the client exposes no reply surface", async () => {
    const { ctx, calls } = mkContext();
    ctx.client.question = {};
    ctx.client.session = undefined;
    const router = createRouter(ctx);
    await router.handle(env("f1", "form.created", singleSelectForm()));
    expect(calls.sent[0].buttons).toBeUndefined();
    expect(calls.sent[0].text).toContain("⌨️");
    expect(ctx.pendingForms.size).toBe(0);
  });

  test("multi-field form stays notify-only with the terminal pointer", async () => {
    const { ctx, calls } = mkContext();
    const form = singleSelectForm();
    form.form.fields = [...form.form.fields, { key: "notes", title: "Notes", type: "string" }];
    const router = createRouter(ctx);
    await router.handle(env("f1", "form.created", form));
    expect(calls.sent[0].buttons).toBeUndefined();
    expect(calls.sent[0].text).toContain("⌨️");
    expect(ctx.pendingForms.size).toBe(0);
  });

  test("MCP global form stays notify-only and skips session lookups", async () => {
    const { ctx, calls } = mkContext("/tmp/proj", {
      ignore: { titles: ["background"], agents: [] },
    });
    const lookups: string[] = [];
    ctx.client.session = {
      async get(input) {
        lookups.push(input.sessionID);
        return { id: input.sessionID };
      },
    };
    const form = singleSelectForm();
    form.form.sessionID = "global";
    const router = createRouter(ctx);
    await router.handle(env("f1", "form.created", form));
    expect(calls.sent).toHaveLength(1);
    expect(calls.sent[0].buttons).toBeUndefined();
    expect(calls.sent[0].text).toContain("⌨️");
    expect(ctx.pendingForms.size).toBe(0);
    expect(lookups).toEqual([]);
  });

  test("multiselect with minItems > 1 stays notify-only", async () => {
    const { ctx, calls } = mkContext();
    const form = singleSelectForm();
    form.form.fields[0].minItems = 2;
    const router = createRouter(ctx);
    await router.handle(env("f1", "form.created", form));
    expect(calls.sent[0].buttons).toBeUndefined();
    expect(calls.sent[0].text).toContain("⌨️");
    expect(ctx.pendingForms.size).toBe(0);
  });

  test("multiselect with minItems 1 still offers tap buttons", async () => {
    const { ctx, calls } = mkContext();
    const form = singleSelectForm();
    form.form.fields[0].minItems = 1;
    const router = createRouter(ctx);
    await router.handle(env("f1", "form.created", form));
    const buttons = calls.sent[0].buttons as { callback_data: string }[][];
    expect(buttons.flat().map((b) => b.callback_data)).toEqual(["q:0", "q:1", "qskip"]);
  });

  test("multiselect with maxItems 0 stays notify-only", async () => {
    const { ctx, calls } = mkContext();
    const form = singleSelectForm();
    form.form.fields[0].maxItems = 0;
    const router = createRouter(ctx);
    await router.handle(env("f1", "form.created", form));
    expect(calls.sent[0].buttons).toBeUndefined();
    expect(ctx.pendingForms.size).toBe(0);
  });

  test("repeated form.created for the same id does not duplicate", async () => {
    const { ctx, calls } = mkContext();
    const router = createRouter(ctx);
    await router.handle(env("f1", "form.created", singleSelectForm()));
    await router.handle(env("f2", "form.created", singleSelectForm()));
    expect(calls.sent).toHaveLength(1);
  });

  test("form.replied closes the message and clears the pending form", async () => {
    const { ctx, calls } = mkContext();
    const router = createRouter(ctx);
    await router.handle(env("f1", "form.created", singleSelectForm()));
    await router.handle({
      id: "f2",
      type: "form.replied",
      data: { id: "frm_1", sessionID: "ses_1" },
    });
    expect(calls.edits.some((e) => e.messageId === 901 && e.text.includes("✅"))).toBe(true);
    expect(ctx.formMsgs.size).toBe(0);
    expect(ctx.pendingForms.size).toBe(0);
  });

  test("restart recovery re-notifies pending questions from question.list without duplicates", async () => {
    const { ctx, calls } = mkContext();
    const client = fakeClient("/tmp/proj");
    if (client.question) {
      client.question.list = async () => [singleSelectForm("frm_pending").form];
    }
    ctx.client = client;
    const router = createRouter(ctx);
    await new Promise((resolve_) => setTimeout(resolve_, 10)); // recovery is fire-and-forget
    expect(calls.sent).toHaveLength(1);
    expect(calls.sent[0].buttons).toBeDefined();
    // The later stream event for the same form must not duplicate.
    await router.handle(env("f9", "form.created", singleSelectForm("frm_pending")));
    expect(calls.sent).toHaveLength(1);
  });

  test("restart recovery re-notifies pending v2 forms from session.form.list", async () => {
    const { ctx, calls } = mkContext();
    const client = fakeClient("/tmp/proj");
    const listCalls: { sessionID: string }[] = [];
    client.session = {
      async get() {
        return { id: "ses_1" };
      },
      async list() {
        return { data: [{ id: "ses_1" }, { id: "ses_2" }] };
      },
      form: {
        async list(input) {
          listCalls.push(input);
          return input.sessionID === "ses_1" ? [singleSelectForm("frm_pending").form] : [];
        },
        async reply() {
          return undefined;
        },
      },
    };
    ctx.client = client;
    const router = createRouter(ctx);
    await waitFor(() => calls.sent.length === 1, "recovered v2 question");
    expect(calls.sent[0].buttons).toBeDefined();
    expect(listCalls).toEqual([{ sessionID: "ses_1" }, { sessionID: "ses_2" }]);
    // The later stream event for the same form must not duplicate.
    await router.handle(env("f9", "form.created", singleSelectForm("frm_pending")));
    expect(calls.sent).toHaveLength(1);
  });
});

describe("questions — taps", () => {
  beforeEach(() => {
    resetProcessEventDedupe();
    resetProcessUpdateDedupe();
  });

  function withPendingForm(): ReturnType<typeof mkContext> {
    const built = mkContext();
    built.ctx.pendingForms.set(901, {
      formID: "frm_1",
      sessionID: "ses_1",
      fieldKey: "env",
      fieldType: "multiselect",
      options: [
        { value: "staging", label: "Alpha (staging)" },
        { value: "prod", label: "Beta (prod)" },
      ],
    });
    return built;
  }

  test("tap q:1 answers with the selected label and closes the message", async () => {
    const { ctx, calls, questionAnswers } = withPendingForm();
    await dispatch(ctx, cbUpdate(901, "q:1"));
    expect(questionAnswers).toEqual([{ requestID: "frm_1", answers: [["Beta (prod)"]] }]);
    expect(calls.edits.some((e) => e.messageId === 901 && e.text.includes("✅"))).toBe(true);
    expect(calls.toasts.some((t) => t.text.includes("✅"))).toBe(true);
    expect(ctx.pendingForms.size).toBe(0);
  });

  test("official session.form.reply sends a one-item array for a multiselect field", async () => {
    const { ctx, calls } = mkContext();
    const replies: unknown[] = [];
    ctx.client.session = {
      async get() {
        return { id: "ses_1" };
      },
      form: {
        async reply(input) {
          replies.push(input);
        },
      },
    };
    const router = createRouter(ctx);
    await router.handle(env("f12", "form.created", singleSelectForm()));
    await dispatch(ctx, cbUpdate(901, "q:1"));
    expect(replies).toEqual([{ sessionID: "ses_1", formID: "frm_1", answer: { env: ["prod"] } }]);
    expect(calls.edits.some((e) => e.text.includes("✅"))).toBe(true);
    expect(ctx.pendingForms.size).toBe(0);
  });

  test("official session.form.reply sends a string for a string field", async () => {
    const built = withPendingForm();
    const { ctx, calls } = built;
    const replies: unknown[] = [];
    ctx.client.session = {
      async get() {
        return { id: "ses_1" };
      },
      form: {
        async reply(input) {
          replies.push(input);
        },
      },
    };
    const form = singleSelectForm();
    form.form.fields[0].type = "string";
    const router = createRouter(ctx);
    await router.handle(env("f10", "form.created", form));
    await dispatch(ctx, cbUpdate(901, "q:1"));
    expect(replies).toEqual([{ sessionID: "ses_1", formID: "frm_1", answer: { env: "prod" } }]);
    expect(calls.edits.some((e) => e.text.includes("✅"))).toBe(true);
    expect(ctx.pendingForms.size).toBe(0);
  });

  test("a transient question failure keeps the pending button active", async () => {
    const built = withPendingForm();
    const { ctx, calls } = built;
    if (ctx.client.question) {
      ctx.client.question.reply = async () => {
        throw new Error("network down");
      };
    }
    await dispatch(ctx, cbUpdate(901, "q:0"));
    expect(calls.toasts.some((t) => t.text.includes("tap again"))).toBe(true);
    expect(calls.edits).toHaveLength(0); // message + buttons stay intact
    expect(ctx.pendingForms.has(901)).toBe(true);
  });

  test("tap qskip prefers session.form.cancel over question.reject", async () => {
    const { ctx, calls, questionRejects, questionAnswers } = withPendingForm();
    const cancelled: unknown[] = [];
    ctx.client.session = {
      async get() {
        return { id: "ses_1" };
      },
      form: {
        async reply() {
          return undefined;
        },
        async cancel(input) {
          cancelled.push(input);
        },
      },
    };
    await dispatch(ctx, cbUpdate(901, "qskip"));
    expect(cancelled).toEqual([{ sessionID: "ses_1", formID: "frm_1" }]);
    expect(questionRejects).toHaveLength(0);
    expect(questionAnswers).toHaveLength(0);
    expect(calls.edits.some((e) => e.messageId === 901 && e.text.includes("⏹"))).toBe(true);
    expect(ctx.pendingForms.size).toBe(0);
  });

  test("skip button is offered when only session.form.cancel can skip", async () => {
    const { ctx, calls } = mkContext();
    ctx.client.question = {};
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
    const router = createRouter(ctx);
    await router.handle(env("f11", "form.created", singleSelectForm()));
    expect(calls.sent).toHaveLength(1);
    const buttons = calls.sent[0].buttons as { callback_data: string }[][];
    expect(buttons.flat().map((b) => b.callback_data)).toEqual(["q:0", "q:1", "qskip"]);
  });

  test("tap qskip rejects through question.reject on older hosts", async () => {
    const { ctx, calls, questionRejects, questionAnswers } = withPendingForm();
    await dispatch(ctx, cbUpdate(901, "qskip"));
    expect(questionRejects).toEqual([{ requestID: "frm_1" }]);
    expect(questionAnswers).toHaveLength(0);
    expect(calls.edits.some((e) => e.messageId === 901 && e.text.includes("⏹"))).toBe(true);
    expect(ctx.pendingForms.size).toBe(0);
  });

  test("skip falls back to a scoped reject surface", async () => {
    const { ctx, questionRejects } = withPendingForm();
    const scoped: { requestID: string }[] = [];
    ctx.client.question = { reply: async () => undefined };
    ctx.client.session = {
      async get() {
        return { id: "ses_1" };
      },
      question: {
        async reject(input) {
          scoped.push({ requestID: input.requestID });
        },
      },
    };
    await dispatch(ctx, cbUpdate(901, "qskip"));
    expect(scoped).toEqual([{ requestID: "frm_1" }]);
    expect(questionRejects).toHaveLength(0);
  });

  test("official form errors are recognized when no fallback surface exists", async () => {
    const { ctx, calls } = withPendingForm();
    ctx.client.question = {};
    ctx.client.session = {
      async get() {
        return { id: "ses_1" };
      },
      form: {
        async reply() {
          throw Object.assign(new Error("not found"), { status: 404 });
        },
      },
    };
    await dispatch(ctx, cbUpdate(901, "q:1"));
    expect(calls.toasts.some((t) => t.text.includes("terminal"))).toBe(true);
    expect(ctx.pendingForms.size).toBe(0);
  });

  test("a failed confirmation edit never reports the answer as failed", async () => {
    const { ctx, calls, questionAnswers } = withPendingForm();
    ctx.telegram.editMessageText = async () => {
      throw new Error("message edit down");
    };
    await dispatch(ctx, cbUpdate(901, "q:1"));
    expect(questionAnswers).toHaveLength(1);
    expect(ctx.pendingForms.size).toBe(0);
    expect(calls.toasts.some((t) => t.text.includes("✅"))).toBe(true);
    expect(calls.toasts.some((t) => t.text.includes("tap again"))).toBe(false);
  });

  test("stale question tap answers nowhere and marks the message stale", async () => {
    const { ctx, calls, questionAnswers } = mkContext();
    await dispatch(ctx, cbUpdate(901, "q:1"));
    expect(questionAnswers).toHaveLength(0);
    expect(calls.toasts.some((t) => t.text.includes("Outdated"))).toBe(true);
    expect(calls.edits.some((e) => e.text.includes("Outdated"))).toBe(true);
  });

  test("unknown tap index falls back to the stale path without replying", async () => {
    const { ctx, calls, questionAnswers } = withPendingForm();
    await dispatch(ctx, cbUpdate(901, "q:9"));
    expect(questionAnswers).toHaveLength(0);
    expect(calls.toasts.some((t) => t.text.includes("Outdated"))).toBe(true);
  });

  test("settled question (reply throws) marks 'answered elsewhere'", async () => {
    const built = withPendingForm();
    const { ctx, calls } = built;
    if (ctx.client.question) {
      ctx.client.question.reply = async () => {
        throw new Error("settled");
      };
    }
    await dispatch(ctx, cbUpdate(901, "q:0"));
    expect(calls.toasts.some((t) => t.text.includes("terminal"))).toBe(true);
    expect(ctx.pendingForms.size).toBe(0);
  });

  test("host-rejected answer drops the buttons instead of retrying forever", async () => {
    const built = withPendingForm();
    const { ctx, calls } = built;
    ctx.client.question = {};
    ctx.client.session = {
      async get() {
        return { id: "ses_1" };
      },
      form: {
        async reply() {
          throw Object.assign(new Error("Too few selections for form field: env"), {
            name: "Form.InvalidAnswerError",
          });
        },
      },
    };
    await dispatch(ctx, cbUpdate(901, "q:0"));
    expect(calls.toasts.some((t) => t.text.includes("cannot be sent by tap"))).toBe(true);
    expect(calls.toasts.some((t) => t.text.includes("tap again"))).toBe(false);
    expect(calls.edits.some((e) => e.messageId === 901 && e.text.includes("⌨️"))).toBe(true);
    expect(ctx.pendingForms.size).toBe(0);
  });

  test("unknown form field is an invalid answer, not a settled one", async () => {
    const built = withPendingForm();
    const { ctx, calls } = built;
    ctx.client.question = {};
    ctx.client.session = {
      async get() {
        return { id: "ses_1" };
      },
      form: {
        async reply() {
          throw new Error("Unknown form field: env");
        },
      },
    };
    await dispatch(ctx, cbUpdate(901, "q:0"));
    expect(calls.toasts.some((t) => t.text.includes("cannot be sent by tap"))).toBe(true);
    expect(calls.toasts.some((t) => t.text.includes("Already answered"))).toBe(false);
    expect(ctx.pendingForms.size).toBe(0);
  });
});
