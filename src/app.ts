/**
 * opencode-telegram-notify — application wiring.
 *
 * One activation = one config → one Telegram client → one event router +
 * one poller (poller ownership is cross-process via a file lock).
 */

import fs from "node:fs";
import { basename, resolve as resolvePath } from "node:path";
import { ConfigError, loadConfig, resolveLogFile } from "./config.ts";
import { type AppContext, createLogger } from "./context.ts";
import { createRouter } from "./events.ts";
import { startPoller } from "./poller.ts";
import { consumeEvents, subscribeEvents } from "./stream.ts";
import { forgetActivationTaps, hasPollerOwner } from "./taps.ts";
import { TelegramClient } from "./telegram.ts";
import type { V2Client } from "./types.ts";

export interface App {
  dispose(): void;
}

function noop(): void {}

function logConfigFailure(rawOptions: Record<string, unknown>, error: unknown): void {
  const logFile = resolveLogFile(rawOptions);
  const line = `configuration error: ${error instanceof Error ? error.message : String(error)}`;
  if (logFile) {
    try {
      fs.appendFileSync(
        logFile,
        `${new Date().toISOString()} [opencode-telegram-notify] ${line}\n`,
        { mode: 0o600 }
      );
    } catch {
      // ignore
    }
  }
  console.error(`[opencode-telegram-notify] ${line}`);
}

export function createApp(client: V2Client): App {
  try {
    const config = loadConfig(client.options ?? {});
    return startConfigured(config, client);
  } catch (error) {
    const rawOptions = (client.options ?? {}) as Record<string, unknown>;
    logConfigFailure(rawOptions, error);
    if (!(error instanceof ConfigError)) {
      console.error(`[opencode-telegram-notify] unexpected startup error: ${String(error)}`);
    }
    return { dispose: noop };
  }
}

function startConfigured(config: ReturnType<typeof loadConfig>, client: V2Client): App {
  const { log, logError } = createLogger(config.telegram.botToken, config.logFile);

  const root = resolvePath(client.location?.directory ?? process.cwd());
  const telegram = new TelegramClient({
    token: config.telegram.botToken,
    chatId: config.telegram.chatId,
  });

  let silenced = false;
  let interactive = false;
  let router: ReturnType<typeof createRouter> | undefined;

  const ctx: AppContext = {
    config,
    client,
    telegram,
    root,
    project: basename(root) || "opencode",
    sessionTitles: new Map(),
    sessionAgents: new Map(),
    sessionLookups: new Set(),
    sessionParents: new Map(),
    sessionDirs: new Map(),
    pending: new Map(),
    pendingForms: new Map(),
    permMsgs: new Map(),
    formMsgs: new Map(),
    msgBodies: new Map(),
    disposed: false,
    get silenced(): boolean {
      return silenced;
    },
    set silenced(value: boolean) {
      silenced = value;
    },
    get interactive(): boolean {
      return interactive;
    },
    set interactive(value: boolean) {
      interactive = value;
    },
    log,
    logError,
  };

  const controller = new AbortController();
  // Start the poller before the router so `ctx.interactive` is known before
  // the first permission/question event is rendered.
  const stopPoller = startPoller(ctx, {
    lockDir: config.lockDir,
    onInteractiveChange(value) {
      interactive = value;
      if (value) void router?.recover();
    },
  });
  router = createRouter(ctx, { autoRecover: false });
  // A standby still recovers its own root when another activation in this
  // process owns the poller and can route its taps. (If ownership arrives
  // later from another process, only the acquiring activation's
  // onInteractiveChange triggers recovery; a sibling started earlier stays
  // unrecovered until its next reload.)
  if (interactive || hasPollerOwner(ctx)) void router.recover();

  const stream = subscribeEvents(client, controller.signal);
  if (!stream) {
    logError("client.event.subscribe() unavailable — notifications disabled");
  } else {
    void consumeEvents(
      stream,
      controller.signal,
      (envelope) => router?.handle(envelope),
      (error) => logError(`event stream ended: ${String(error)}`)
    );
  }

  return {
    dispose(): void {
      // First: a notification still awaiting sendMessage must not register a
      // tap route to this (now dead) activation when it resolves.
      ctx.disposed = true;
      controller.abort();
      router?.dispose();
      stopPoller();
      forgetActivationTaps(ctx);
      interactive = false;
    },
  };
}
