# Changelog

## 0.9.1 — Test isolation

Same runtime code as 0.9.0, whose release was not published: one test
failed on CI because a tap route left in the process-wide registry by an
earlier test file answered a later test's callback (file order differs
between machines). Tests now clear that registry before each test
(`tests/setup.ts`, preloaded through `bunfig.toml`). The 0.9.0 notes below
apply to this release.

## 0.9.0 — Fail-closed groups and delivery robustness

**Behavior change (groups):** a group chat (negative `chatId`) without
`telegram.allowedUserIds` now fails closed. Permission and question messages
are notify-only (no buttons), and taps and commands, including `/stop`, are
ignored. A startup log line explains this. Set `allowedUserIds`, or opt out
explicitly with `telegram.allowAnyGroupMember: true`. v1 hosts can use
`TELEGRAM_ALLOWED_USER_IDS` and `TELEGRAM_ALLOW_ANY_GROUP_MEMBER`. Private
chats are unchanged. A group that ran `/stop` before upgrading stays silenced
while it fails closed, because `/start` is ignored as well. Set
`allowedUserIds`, then send `/start`; the startup log says so. `${VAR}` values
in `allowedUserIds` are expanded before splitting, so one variable can hold a
comma-separated list.

- A permission or question answered while its notification was still being
  sent (or during the mute lookup) is now closed as soon as the send resolves.
  Before, it kept live buttons that answered "answered in terminal".
- Telegram 429 `retry_after` is honoured in full per lane. Before, it was
  clamped to 30 s and retried inside the flood window. Callback acks, edits and
  notifications use separate lanes, so a tap's toast never waits behind queued
  notifications or behind an edit in a flood wait. A call's wait budget starts
  when it is queued, and both the budget and the abort signal apply while the
  call is still waiting behind earlier calls on its lane. Acks have 10 s. Calls made while the poller handles an
  update (tap edits, command replies) have 15 s and use the poller's abort
  signal, so a long `retry_after` can neither stall polling nor hold the lock
  after dispose. Completion, failure and cancellation messages that would wait
  more than 60 s are dropped and logged. The poller also honours a
  `getUpdates` 429, and the bot-menu registration (`setMyCommands`) no longer
  blocks polling.
- `sendMessage` is no longer retried after an ambiguous failure (timeout,
  connection reset, 5xx), which could create duplicate messages with orphan
  buttons. Only DNS/connect failures, where nothing was delivered, are retried.
  Edits, acks and `setMyCommands` stay retried because they are idempotent.
  `sendMessage` uses one 20 s attempt.
- A callback whose data does not match its message (a question button on a
  permission message, or an out-of-range option) only gets a toast. It no
  longer strips the keyboard of a request that is still pending.
- An activation disposed while a send was in flight (plugin hot-reload) no
  longer registers a tap route to the dead activation.
- Truncation is grapheme-safe (no lone surrogates, no split emoji sequences),
  including question button labels. An empty option label falls back to the
  value, then to "Option N". A message rejected with HTTP 400 while it has
  buttons is re-sent once without buttons, so the request is not lost.
- Reload/handover recovery now also re-announces pending **permissions**
  through the v2 plugin context's `permission.list({sessionID})`. Its presence
  and bare-array return were verified live on OpenCode 2.6.6. Recovery is
  single-flight, runs at most once per 10 minutes, and makes at most 4
  per-session calls at a time.
- v1 lifecycle event ids carry a per-mapper nonce. A reloaded v1 plugin no
  longer collides with the previous instance's ids in the process-wide dedupe
  set, which silently dropped completion and failure notifications.
- Outcome edits keep the original request text, with the outcome line
  underneath (`by @user` for taps). Stale "outdated" edits keep the message's
  visible text.
- The first `getUpdates` 409 Conflict of a streak is logged, with a
  `deleteWebhook` hint when a webhook is the cause (the README already
  described this log line).
- README: the chat-id instructions no longer claim that `/start` works before a
  chat id is configured. Use `@userinfobot` or `getUpdates`.
- The token redaction also covers the URL-encoded token and the bare secret
  half. The log, lock and state files are created `0600` (lock dir `0700`),
  whatever the umask.
- Poller back-off sleeps are abortable, so dispose releases the lock promptly.
  An update whose handling throws is logged and skipped instead of being
  replayed forever.
- 273 tests (53 new audit regressions in `tests/audit.test.ts`, all fakes).

## 0.8.1 — Same-process tap routing for multi-root hosts

- Fixed question (and permission) notifications arriving as plain notify-only
  text when a project root's plugin activation is a standby for the poller.
  OpenCode loads the plugin once per location: the first activation (usually
  the global config root) wins the Telegram poller lock, while the activation
  for the project root that actually emits the event never gets `interactive`.
  Activations in the same process now share a process-level tap registry:
  standbys show real buttons, and the poller owner routes each callback back
  to the activation that sent the message, which answers through its own
  location-scoped host client. Routes are keyed by bot token and chat, and
  the originating activation's own chat/user allowlist gate is re-checked
  before a routed tap is answered. Activations in a different process remain
  notify-only (no dead buttons).
- Pending-question recovery now also runs for a same-process standby when the
  process has a poller owner; session deletion and activation dispose clear
  the shared routes.
- 220 tests; live smoke 4/4 on OpenCode 2.6.5.

## 0.8.0 — Tap-answerable questions on OpenCode 2.4.5+

- Question notifications become tap-answerable on OpenCode 2.4.5+, the first
  release that exposes `ctx.session.form` (`list/create/get/reply/cancel`,
  upstream anomalyco/opencode#67863). One choice field with 2–5 options gets
  buttons; answers use `session.form.reply` with the field key and machine
  value (string fields send the value, multiselect fields a one-item array),
  and Skip uses `session.form.cancel`. Older hosts keep the previous
  `question.reply`/`question.reject` fallbacks or stay notify-only.
- One-tap safety: MCP elicitation forms owned by the `"global"` sentinel stay
  notify-only because the form client only accepts real `ses…` session IDs,
  and multiselect fields with `minItems > 1` (or `maxItems < 1`) stay
  notify-only because a single tap cannot satisfy them. No dead buttons.
- A host-rejected answer (`Form.InvalidAnswerError`, e.g. a field constraint
  the plugin could not see) now replaces the buttons with a terminal pointer
  instead of offering a tap that can never succeed.
- Question messages now include the field description — the built-in
  `question` tool puts the actual question text there — so a tap message shows
  what is being asked, not just the short header.
- Restart recovery now also scans the newest 50 sessions in this root and
  re-notifies their pending forms via `session.form.list` (OpenCode 2.4.5+),
  so question buttons survive a plugin reload. Forms are in-memory, so a full
  server restart still ends them. Legacy `question.list` recovery is kept.
- Tested on OpenCode 2.4.5: 209 tests, live smoke 4/4, and a live
  create → reply → get probe through the plugin helpers.

## 0.7.1 — Per-token poller state, persisted silence, hardening

- The poller lock and update offset now live in a directory namespaced by a
  hash of the bot token (`~/.cache/opencode-telegram-notify/<hash>/`). Two
  different bots on one host no longer fight over a single lock or pollute
  each other's `update_id` offset; instances of the same token still share
  both on purpose. Upgrades start with an empty per-token state: the old
  shared offset file is ignored (safe to delete), so Telegram may replay
  recent unconfirmed updates once instead of risking a wrong offset.
- `/stop` silence is persisted in the poller state file: it survives restarts
  and is mirrored by standby instances, so it reaches every project served by
  that bot instead of only the polling activation.
- A group chat configured without `allowedUserIds` now logs a one-time
  warning: any member could otherwise tap permission buttons or run `/stop`.
  Behavior is unchanged (the empty list still means "no extra gate").
- Telegram 429 back-off is clamped to at most 30 s, so a single `retry_after`
  response can no longer stall the send queue.
- `editMessageText` treats Telegram's "message is not modified" as success
  instead of logging a spurious error.
- `dispose()` now aborts the in-flight long poll and keeps the heartbeat and
  lock until the update being dispatched has been persisted, so a reload can
  no longer let a standby take over mid-write and lose `/stop`.
- `isSettledError` no longer classifies "unsettled" errors as already settled
  (word-boundary match), keeping the retry path for transient failures.
- Stricter bot-token shape validation (`<numeric-id>:<secret>`) with a clearer
  configuration error.
- New `lockDir` option to override the poller lock/state directory (absolute
  paths only).
- `/status` lists the `usage` event toggle; startup failures now go to stderr.
- Rolling back to 0.7.0 is safe: it ignores the per-token directory and reads
  the old shared offset file again, so at worst recent updates replay.

## 0.7.0 — Session muting, subagent inheritance, status rules

- Added `ignore.titles` and `ignore.agents` to mute individual sessions.
  Background and automation runs (`opencode run --agent reviewer --title …`)
  arrive on the same event stream as interactive work; a muted session now
  produces no completion, failure, permission or question message. Muting only
  suppresses the notification - it does not answer or deny the permission, so
  the run behaves exactly as if the plugin were not installed. Titles match as
  case-insensitive substrings (hosts append suffixes), agents as
  case-insensitive exact names; sessions that started before a plugin reload are
  resolved through `session.get` on their first event, and both a rename and an
  agent switch inside the debounce window cancel a completion that would
  otherwise leak.
- A failed or interrupted run now always cancels a completion notification that
  is still inside its debounce window, including when `events.error` is off.
- Ignore rules are inherited through the session's `parentID`: a muted parent
  keeps its subagents' permissions, questions and lifecycle messages quiet too.
  On v2, subagent failures and cancellations are now suppressed together with
  their completions.
- `/status` lists the active `ignore.titles` / `ignore.agents` rules (escaped
  for Telegram HTML), or `none` when the feature is off.
- The completion timer re-checks the current timer identity and `/stop` before
  sending, including after the final mute lookup.

## 0.6.0 — Simplified Chinese, per-locale catalogs, compatibility watchdog

- Added Simplified Chinese (`zh`) notifications, including permission buttons,
  lifecycle messages and all bot commands.
  `language` now resolves BCP-47-style tags (`zh-CN`, `zh-Hans`, `it-IT`,
  `en-US`, case-insensitive, `_` accepted) by primary language, accepts `cn`
  as a `zh` alias, and falls back to `en` for unsupported tags.
- Messages now live in one catalog per locale
  (`src/i18n/{en,it,zh}.ts`) behind a typed `t()` helper. Adding a language is
  one file plus one registry entry; the compiler and `tests/i18n.test.ts`
  enforce key and placeholder parity.
- Fixed the `/setup` reply leaving its `Env vars:` label untranslated.
- `upstream-watch` now closes its own compatibility loop: it installs the
  exact new OpenCode version, runs `bun run compat` (CI plus live smoke),
  opens a docs-only pull request that moves the `tested on X.Y.Z;` README
  anchor, and comments the evidence. Merging the PR updates the anchor and
  closes the issue; a failed check leaves it open for the next daily run.
  The anchor never moves backwards.
- New `bun run smoke`: starts an ephemeral OpenCode host with a dummy
  Telegram token, proves the options path through the poller lock, and
  fails on configuration, event-subscription or poller startup errors.
  The child environment is an allowlist, so Telegram, GitHub and npm
  credentials are never inherited.

## 0.5.2 — packaging and discoverability only

- No runtime changes: `src/` and `index.ts` are identical to 0.5.1.
- Added `homepage` and the `telegram-bot` keyword to `package.json`, and a
  short cross-link section for the other plugins by the same author.

## 0.5.1 — question answers match the form schema

- `session.form.reply` now sends a string for `string` fields and a one-item
  array for `multiselect` fields. The old array-only shape was rejected by
  `Form.validateAnswer` for the built-in `question` tool's single-select
  fields, so taps would have failed as soon as a host exposed the form reply
  surface.
- Skip prefers `session.form.cancel` when the host exposes it, falling back
  to `question.reject` on older hosts; the skip button is offered when either
  surface exists.
- Tests cover both answer shapes and both skip surfaces (130 tests). On
  OpenCode 2.1.x the plugin context still exposes no form surface, so
  questions remain notify-only until upstream
  [#51108](https://github.com/anomalyco/opencode/issues/51108) lands.

## 0.5.0 — token usage on completions and limit labels

- Completion notifications now append the session's cumulative usage line
  (`⚡ 13.2k in · 3.2k out · $0.042`) read through the supported
  `session.get` surface — no HTTP port sniffing, no per-event accounting.
  Folded into the existing single completion lookup (which already fetched
  the title); `events.usage: false` disables the line. v1 hosts simply omit
  it. Prompt side folds in cache read+write, response side reasoning (same
  grouping upstream bills); the cost segment is dropped when it rounds to
  zero.
- Failure notifications caused by a usage limit (`provider.free-limit`,
  `provider.quota`, `provider.rate-limit`, `provider.budget-limit`,
  `provider.model-budget-limit`) show a friendly en/it headline instead of
  the raw error code; the upstream message is kept underneath.
- New tests cover the usage line, its omission when the host reports
  nothing, the `events.usage` flag, the formatting helpers, and the limit
  labels (127 tests). The two Console-budget labels are forward-looking:
  v2.1.4 core emits the free-tier/quota/rate-limit types; budget types land
  when the Console budget flow reaches core.

## 0.4.4 — discoverability and upstream version watch

- npm keywords expanded for search/discovery, and the package now declares its
  OpenDock-detectable compatibility explicitly: `engines.opencode`
  (`>=1.18 <2 || >=2.0`) plus the `opencode-v1` / `opencode-v2` keywords
  (the plugin has zero runtime deps, so the SDK-dependency signal OpenDock
  usually uses is absent by design). GitHub topics extended too.
- New `upstream-watch` workflow (weekly + manual): opens a "Review
  compatibility with OpenCode <version>" issue when a new upstream release
  lands, with the release notes and the compatibility checklist, instead of
  letting the plugin drift silently. It reads upstream **tags** (OpenCode
  publishes GitHub Releases only for the v1 line; v2 ships as tags + npm),
  and skips with a warning if the README version anchor is missing.
- README: tested on OpenCode 2.1.4; v1 floor documented as 1.18+; the
  question-button fallback now links the upstream tracking issue
  ([anomalyco/opencode#51108](https://github.com/anomalyco/opencode/issues/51108)).

## 0.4.3 — question surface guard and safer taps

- Question buttons are attached only when the client actually exposes a reply
  surface; otherwise the form is notify-only with the terminal pointer
  (OpenCode 2.1.1 currently exposes none, so questions there are notify-only).
- Permission and question taps share one best-effort outcome helper. Failed
  replies keep the message **and its buttons** for a retry (toast only), while
  a failed confirmation edit can no longer turn a successful reply into a
  misleading "tap again" error.
- Question skip is offered only when a reject surface exists, prefers the
  global surface and falls back to the scoped one when the global cannot
  reject, and `session.form.reply` errors are preserved when there is no
  fallback so settled requests are still recognized.
- Completion notifications show project + cached session title once (no
  duplicated title); every message header now carries the project name.
- Bot command registration is attempted once per ownership acquisition (and
  retried after a lost/regained lock) instead of every poll cycle, so a failing
  `setMyCommands` cannot hammer the API.
- CI runs Biome lint and installs with `--frozen-lockfile` (release too).
- README: tested on OpenCode 2.1.1; stale `dedupTtlMs` row removed;
  `session.form.cancel` noted as a future skip surface.

## 0.4.2

- Version bump to refresh the OpenCode npm cache; contains the 0.4.1 reply
  diagnostics.

## 0.4.1

- `logReplyError()` records code/status/message/cause/response (token-redacted)
  to diagnose false "already answered" reports.

## 0.4.0 — reliability, safety and ergonomics

- **Event stream cancellation**: proper `AbortSignal` integration with
  `subscribe({ signal })`, positional fallback, and iterator `return()` on
  dispose — works on official 2.0.32 and is forward-compatible.
- **Poller lock hardening**: per-activation token in the lock file prevents
  same-process double-release; atomic heartbeat via tmp+rename; stale-lock
  recovery now tolerates torn writes without deadlocking.
- **Permission reply shape caching**: first successful `decision`/`reply`
  key is remembered per activation, eliminating repeated fallback probes.
- **Pending reply semantics**: transient failures (network, 5xx) keep the
  button active for retry; settled errors (404/409, "already answered") close
  the message with "already answered" toast.
- **Multi-instance honesty**: only the poller lock owner attaches interactive
  buttons; standby instances send notify-only messages with a terminal hint.
  `/status` shows interactive/standby state.
- **Session cleanup**: `session.deleted` events clear titles, attribution
  indexes and pending button state; all caches bounded (500 entries) to
  prevent unbounded growth on long-running hosts.
- **HTML-safe truncation**: `truncateHtml()` never cuts tags/entities and
  closes open tags when `maxMessageChars` forces a cut.
- **Config fixes**: `allowedUserIds` expansion drops empty entries; numeric
  parsing rejects partial strings (`"15s"` → fallback); `dedupTtlMs` removed.
- **i18n polish**: per-session cooldown never spams; new strings for
  `PERMISSION_ANSWER_IN_TERMINAL`, `REPLY_FAILED_RETRY`, `/status` labels,
  command descriptions; Italian translations updated.
- **Test isolation**: poller tests use unique temp dirs (`mkdtempSync`) and
  fast timers (`longPollSeconds: 0`, `pollIntervalMs: 5`), eliminating
  flakiness from shared state.
- **Code quality**: Biome lint/format added (`biome.json`, `lint`, `format`
  scripts); dead code removed (`formatError`, `listPermissions`, `TITLE`,
  `dedupTtlMs`, `TelegramError` re-export); types aligned with official
  `@opencode/plugin@2.0.32` surfaces.

## 0.3.1 — no more completion spam

- **Per-session completion cooldown** (`idleCooldownMs`, default 10 min):
  an interactive session pauses often, but Telegram now receives at most one
  "✅ Task completed" per session per cooldown window. Permission, question,
  failure and cancellation notifications are never delayed.
- **Details always meaningful**: the title is resolved at send time — cache,
  then `session.get` write-through — and falls back to the project name, so
  "(no details)" no longer appears on completions for sessions that started
  before the plugin activation.
- **Calmer default debounce**: `idleDebounceMs` default 15 s → 60 s.

## 0.3.0 — in-chat question answering (wizard)

- **Answer questions from Telegram**: single-select questions (`form.created`
  with one option field) now arrive as inline tap buttons; one tap sends
  `question.reply` (global surface first, session-scoped
  `session.question.reply` fallback, logged). Tap-only still: nothing is ever
  auto-submitted.
- **⏹ Skip button** on questions uses `question.reject`.
- **Restart recovery**: pending questions are re-listed on activation
  (`question.list`) and re-rendered with buttons; a later `form.created` for
  the same form id no longer duplicates the message.
- Multi-field and free-form questions remain notify-only with the terminal
  pointer (documented in README "Deferred ideas").
- Dependabot: npm ecosystem removed (Bun-managed lockfile kept failing weekly
  updates); GitHub Actions ecosystem stays.
- Release workflow: npm publish idempotence guard is now name-agnostic
  (`npm pkg get name`) with a staging-window comment.

## 0.2.2 — poller offset persistence and redelivery fixes

- Offset now persisted to `poller.offset.json` alongside the lock file; survives
  process restarts and prevents reprocessing old updates on plugin reload.
- Process-level dedupe set (`Symbol.for("opencode-telegram-notify/seen-updates")`)
  ignores already-seen `update_id` values within the same process lifetime.
- Offset is advanced **only after** successful `dispatch()` and persisted
  immediately; on `getUpdates` failure (non-409) the offset is not advanced and
  the same offset is retried next cycle.
- New test coverage: offset persistence across restarts, in-process dedupe on
  redelivery, and proper offset advancement ordering.

## 0.2.1 — (internal) offset advancement fix

## 0.2.0 — dual v1/v2 support and npm distribution

- One package, two entry points sharing the same core:
  - `.` — OpenCode v2 default export `{id, setup}` (unchanged);
  - `./legacy` — OpenCode v1 hooks factory, usable as
    `@hamzaabili/opencode-telegram-notify/legacy` in the v1 `"plugin"` config.
- v1 event mapping: `permission.updated` (pre-rework:
  `{id, sessionID, title, metadata}`) and `permission.asked` (post-rework
  v1.x: `{id, sessionID, permission, patterns, metadata, always, tool?}`)
  both map to the shared asked-envelope; `permission.replied` accepts both
  `{permissionID, response}` and `{requestID, reply}` field generations;
  `session.created/updated/deleted` with a title ledger that only forwards
  real changes; `session.status` → activity; `session.idle` → completion;
  `session.error` → failure, with `MessageAbortedError` mapped to the
  *silent* interruption notice.
- Permissions on v1 are answered through the legacy surface
  `POST /session/{id}/permissions/{permissionID}` body `{ response }`, with
  an automatic fallback to the modern `permission.reply({requestID, reply})`
  client namespace when the host exposes it (the fallback is logged).
- `TELEGRAM_LANGUAGE` environment fallback (v1 has no per-plugin options);
  explicit options keep precedence.
- Poller heartbeat and idle timers are unref'ed so the plugin can never keep
  a server process alive on v1 hosts, which expose no dispose chain.
- npm distribution as the scoped package `@hamzaabili/opencode-telegram-notify`
  (the unscoped name is occupied by an unrelated project) and free CI/CD:
  `release.yml` (tag → typecheck/tests → GitHub Release → optional
  `NPM_TOKEN`-based npm publish) plus Dependabot.
- v1 host test hooks: mapper (both permission generations), client shim
  (legacy + modern surfaces incl. fallback), bounded queue, and disabled-path
  factory tested — 72 tests across 7 files.

## 0.1.0 — first public release

- v2-native plugin contract: `export default { id, setup }`, zero runtime
  dependencies (plain `fetch`).
- Permission notifications with tap-only inline buttons (*Allow once* /
  *Always allow* / *Reject*) through `client.permission.reply`
  (`decision`, with logged fallback to the legacy `reply` key shape).
- Question (`form.created`) notify-only messages with fields and options;
  auto-close on `form.replied` / `form.cancelled` ("answered"/"cancelled").
- Lifecycle notifications: completion (debounced by activity),
  failure with error type/message, silent cancellation.
- Chat bindings and allowlists: `telegram.chatId`, optional
  `telegram.allowedUserIds`; unknown chats ignored.
- Bot command menu via `setMyCommands`: `/start`, `/status`, `/setup`,
  `/stop`, `/help`; unknown commands get help, plain text ignored.
- `/setup` reply with copy-paste `opencode.jsonc` snippet and env hints.
- Safety: single-poller file lock (pid + heartbeat), ownership gate on
  `location.directory`, process-level event-id dedupe (Symbol.for set, capped),
  subagent sessions excluded from lifecycle noise, stale-button toasts.
- Privacy: `hideCommands` option, token redaction in errors/`logFile`,
  `${VAR}`-based secrets, optional append-only `logFile`.
- i18n: English and Italian.
- Test suite (bun): config, formatting, router, callbacks, lock, telegram
  client — `bun run ci`.
