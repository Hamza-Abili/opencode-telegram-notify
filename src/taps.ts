/**
 * opencode-telegram-notify — process-level tap routing.
 *
 * OpenCode loads the plugin once per location. Every activation may send
 * notifications for its own root, but only the activation that owns the
 * Telegram poller receives button callbacks. Activations in the same process
 * share this registry, so the poller owner can route a callback to the
 * activation that sent the message and answer it through that activation's
 * host client (permissions/forms are location-scoped).
 *
 * Activations in another process are invisible here. They keep sending
 * notify-only messages, because their buttons could not be answered.
 *
 * The store lives on `globalThis` with a Symbol.for key, like the seen-event
 * registries, so a plugin reload in one process keeps the routes.
 */

import type { AppContext, PendingForm, PendingPermission } from "./context.ts";
import { trimMap } from "./context.ts";
import { tokenNamespace } from "./lock.ts";

const STORE_SYMBOL = Symbol.for("opencode-telegram-notify/tap-routes");
const MAX_ROUTES = 500;

interface PermissionRoute {
  ctx: AppContext;
  entry: PendingPermission;
}

interface FormRoute {
  ctx: AppContext;
  entry: PendingForm;
}

interface TapStore {
  /** Token+chat namespace -> number of live poller owners in this process. */
  owners: Map<string, number>;
  /** Token+chat namespace -> Telegram message id -> pending permission. */
  permissions: Map<string, Map<number, PermissionRoute>>;
  /** Token+chat namespace -> Telegram message id -> pending question. */
  forms: Map<string, Map<number, FormRoute>>;
}

function store(): TapStore {
  const registry = globalThis as unknown as Record<symbol, TapStore>;
  let current = registry[STORE_SYMBOL];
  if (!current) {
    current = { owners: new Map(), permissions: new Map(), forms: new Map() };
    registry[STORE_SYMBOL] = current;
  }
  return current;
}

function namespace(ctx: AppContext): string {
  // Callback authorization is scoped to bot token AND chat: message ids are
  // only unique per chat, and a poller for another chat never receives these
  // updates. Keying by chat keeps routes collision-free and prevents a
  // standby bound to a different chat from showing dead buttons.
  return `${tokenNamespace(ctx.config.telegram.botToken)}:${ctx.config.telegram.chatId}`;
}

function permissionRoutes(ctx: AppContext): Map<number, PermissionRoute> {
  const key = namespace(ctx);
  const all = store().permissions;
  let routes = all.get(key);
  if (!routes) {
    routes = new Map();
    all.set(key, routes);
  }
  return routes;
}

function formRoutes(ctx: AppContext): Map<number, FormRoute> {
  const key = namespace(ctx);
  const all = store().forms;
  let routes = all.get(key);
  if (!routes) {
    routes = new Map();
    all.set(key, routes);
  }
  return routes;
}

/**
 * Mark this activation as a poller owner for its bot token and chat. Returns
 * an idempotent release function. Ownership is reference-counted because two
 * activations of the same token in one process can briefly overlap during a
 * reload.
 */
export function registerPollerOwner(ctx: AppContext): () => void {
  const key = namespace(ctx);
  const owners = store().owners;
  owners.set(key, (owners.get(key) ?? 0) + 1);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    const count = owners.get(key) ?? 0;
    if (count <= 1) owners.delete(key);
    else owners.set(key, count - 1);
  };
}

/** Whether a poller owner for this token and chat is live in this process. */
export function hasPollerOwner(ctx: AppContext): boolean {
  return (store().owners.get(namespace(ctx)) ?? 0) > 0;
}

/** Register a permission message this activation can answer. */
export function rememberPermissionTap(
  ctx: AppContext,
  messageId: number,
  entry: PendingPermission
): void {
  // A send that resolves after the activation was disposed (plugin reload)
  // must not leave a route to a dead host client.
  if (ctx.disposed) return;
  ctx.pending.set(messageId, entry);
  trimMap(ctx.pending);
  const routes = permissionRoutes(ctx);
  routes.set(messageId, { ctx, entry });
  trimMap(routes, MAX_ROUTES);
}

/** Register a question message this activation can answer. */
export function rememberFormTap(ctx: AppContext, messageId: number, entry: PendingForm): void {
  if (ctx.disposed) return;
  ctx.pendingForms.set(messageId, entry);
  trimMap(ctx.pendingForms);
  const routes = formRoutes(ctx);
  routes.set(messageId, { ctx, entry });
  trimMap(routes, MAX_ROUTES);
}

/**
 * Find the activation that owns a pending permission message. The local map
 * wins (the poller owner's own notifications); otherwise the shared registry
 * covers another activation in this process.
 */
export function permissionTap(ctx: AppContext, messageId: number): PermissionRoute | undefined {
  const local = ctx.pending.get(messageId);
  if (local) return { ctx, entry: local };
  const routes = permissionRoutes(ctx);
  const route = routes.get(messageId);
  if (route?.ctx.disposed) {
    routes.delete(messageId);
    return undefined;
  }
  return route;
}

/** Find the activation that owns a pending question message. */
export function formTap(ctx: AppContext, messageId: number): FormRoute | undefined {
  const local = ctx.pendingForms.get(messageId);
  if (local) return { ctx, entry: local };
  const routes = formRoutes(ctx);
  const route = routes.get(messageId);
  if (route?.ctx.disposed) {
    routes.delete(messageId);
    return undefined;
  }
  return route;
}

/** Drop a settled/expired permission route from both views. */
export function forgetPermissionTap(ctx: AppContext, messageId: number): void {
  ctx.pending.delete(messageId);
  permissionRoutes(ctx).delete(messageId);
}

/** Drop a settled/expired question route from both views. */
export function forgetFormTap(ctx: AppContext, messageId: number): void {
  ctx.pendingForms.delete(messageId);
  formRoutes(ctx).delete(messageId);
}

/** Drop every tap target for a deleted session. */
export function forgetSessionTaps(ctx: AppContext, sessionID: string): void {
  for (const [messageId, entry] of ctx.pending) {
    if (entry.sessionID === sessionID) ctx.pending.delete(messageId);
  }
  for (const [messageId, entry] of ctx.pendingForms) {
    if (entry.sessionID === sessionID) ctx.pendingForms.delete(messageId);
  }
  for (const [messageId, route] of permissionRoutes(ctx)) {
    if (route.entry.sessionID === sessionID) permissionRoutes(ctx).delete(messageId);
  }
  for (const [messageId, route] of formRoutes(ctx)) {
    if (route.entry.sessionID === sessionID) formRoutes(ctx).delete(messageId);
  }
}

/**
 * Drop the routes of a disposed activation. Its poller owner marker is
 * released separately by `stopPoller` / `setInteractive(false)`.
 */
export function forgetActivationTaps(ctx: AppContext): void {
  for (const [messageId, route] of permissionRoutes(ctx)) {
    if (route.ctx === ctx) permissionRoutes(ctx).delete(messageId);
  }
  for (const [messageId, route] of formRoutes(ctx)) {
    if (route.ctx === ctx) formRoutes(ctx).delete(messageId);
  }
}

/** @internal clear the process-level registry (test hook). */
export function resetTapRouting(): void {
  const registry = globalThis as unknown as Record<symbol, TapStore | undefined>;
  delete registry[STORE_SYMBOL];
}
