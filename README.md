# opencode-telegram-notify

[![CI](https://github.com/Hamza-Abili/opencode-telegram-notify/actions/workflows/ci.yml/badge.svg)](https://github.com/Hamza-Abili/opencode-telegram-notify/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/%40hamzaabili/opencode-telegram-notify)](https://www.npmjs.com/package/@hamzaabili/opencode-telegram-notify)
[![npm downloads](https://img.shields.io/npm/dt/%40hamzaabili/opencode-telegram-notify)](https://www.npmjs.com/package/@hamzaabili/opencode-telegram-notify)
[![GitHub stars](https://img.shields.io/github/stars/Hamza-Abili/opencode-telegram-notify?style=social)](https://github.com/Hamza-Abili/opencode-telegram-notify/stargazers)
[![license](https://img.shields.io/badge/license-MIT-blue)](https://github.com/Hamza-Abili/opencode-telegram-notify/blob/main/LICENSE)

Telegram notifications for [OpenCode][] — **v1 and v2** — with **tap-only
inline buttons** for permission requests. Never auto-approves anything.

> 🔐 "OpenCode needs you" — permission requests, questions, completions and
> failures land in your Telegram chat while OpenCode keeps running on your
> server or workstation.

[OpenCode]: https://opencode.ai

```
🔐 Permission request
Project: my-app · Session: Fix login

shell
  > npm test

[ Allow once ] [ Reject ]
[ Always allow ]
        → tap ✅ → OpenCode continues. Nothing runs without you.
```

## Why another OpenCode Telegram plugin?

Since OpenCode v2 ({id, setup} plugin contract) landed, the Telegram extensions
people know — `opencode-telegram-bot-plugin`, `opencode-channels-*`,
Tommertom's list entries — are still written against the **v1 SDK** and either
stop loading, lack permission handling, or pull a bot framework + extra shared
runtime for a task that needs none of it.

This plugin is different in four ways:

| | opencode-telegram-notify | typical alternatives |
| --- | --- | --- |
| OpenCode versions | **v1 + v2** (two entries, one shared core) | v1 SDK only |
| Runtime dependencies | **zero** (plain `fetch`) | bot frameworks / channels stacks |
| Permissions | tap-only inline buttons → supported reply surface | missing or reply-as-prompt (hallucination risk) |
| Safety model | one bot = one chat, single-poller lock, ownership gate, event dedupe | assumptions |

Scope is deliberate: **notifications + tap-only permission buttons**. It is not
a chat-with-your-agent relay, it never injects text into your sessions.

## Features

- 🔌 **Works with OpenCode v1 and v2** — the v2 default export (`{id, setup}`)
  and a v1 `legacy` entry share the same core; only events transport and
  permission reply surface differ per version.
- 🔐 **Permission requests** as messages with three buttons: *Allow once*,
  *Always allow*, *Reject* — mapped to `client.permission.reply`
  (`once` / `always` / `reject`). Tap-only: no free text, no prompt injection,
  no auto-approval.
- ✍️ **Live feedback** — on tap the buttons are replaced with a ✅/🚫 outcome
  line *under the original request* (so the chat keeps what was allowed, and
  `by @user` for taps), and a toast appears; a request answered in the
  terminal closes the same way, even when it was answered while the
  notification was still being sent. Buttons from an older activation answer
  politely with "outdated" instead of dying silently; a button that does not
  match its message only gets a toast and never removes the keyboard of a
  pending request.
- 🔁 **Reload recovery** — after a plugin reload or a poller handover, pending
  permissions (OpenCode v2 `permission.list`, verified on 2.6.6) and pending
  questions in the newest 50 sessions of the project are re-announced with
  buttons. The scan runs at most once per 10 minutes with at most 4 calls in
  flight.
- ❓ **Questions** (v2 `form.*`) answered in chat: questions with one choice
  field (2–5 options) arrive as tap buttons on OpenCode **2.4.5+** (answer via
  `session.form.reply`, skip via `session.form.cancel`; older hosts fall back to
  `question.reply` / `question.reject`). String fields send the selected value
  and multiselect fields send a one-item array. Forms that cannot be answered
  with one tap stay notify-only with the terminal pointer: multiple fields,
  more than five options, multiselect `minItems` above 1, and MCP elicitation
  forms owned by the `"global"` sentinel (the host's form client only accepts
  real `ses…` session IDs). After a plugin reload, pending questions in the
  newest 50 sessions of the project are re-announced on 2.4.5+ via
  `session.form.list` (older hosts use `question.list` when available); forms
  live in the running server's memory, so a full server restart still ends
  them. When the host exposes no reply surface at all, the message is
  notify-only instead of showing dead buttons. Activations in the same
  process as the poller owner share tap routing, so a project standby still
  gets real buttons; activations in a different process stay notify-only.
- ✅ / ❌ / ⏹ **Lifecycle events** — completion (debounced so mid-run pauses
  don't spam), failure with error type, cancellation (silent). Completion
  messages include the session's cumulative **token and cost usage** when the
  host reports it (OpenCode v2; `⚡ 13.2k in · 3.2k out · $0.042`). Failures
  caused by a **usage limit** (OpenCode free tier, provider quota, rate
  limits; Console budgets on hosts that emit them) get a friendly headline
  instead of the raw error code, e.g. `⛔ Free usage limit reached`.
- 🤖 **Bot command menu** — `/start`, `/status`, `/setup`, `/stop`, `/help`
  registered via `setMyCommands`, so the ☰ menu works out of the box.
  `/setup` prints a copy-paste-ready `opencode.jsonc` block.
- 🏠 **Multi-instance safe** — several OpenCode instances on one host: each
  notifies only for its own project root; one file lock per bot token
  guarantees a single `getUpdates` consumer; process-level event-id dedupe
  means reloads don't double-send; same-process activations route button taps
  through the poller owner.
- 🌐 **en / it / zh** notification language (BCP-47 tags accepted).
- 🔒 **Private by default** — `hideCommands: true` replaces shell/tool args with
  a count; every log line and error message is token-redacted.

## Requirements

- OpenCode **v2** (tested on 2.6.7; the 2.0.x line is also supported) or **v1.18+**
  (the hooks-based `@opencode-ai/plugin` contract, e.g. the 1.18/1.19 line).
  v1 has no per-plugin options, so its configuration is environment-driven only.
- A Telegram bot token (via [@BotFather] — takes one minute) and the chat id of
  your user or group.
- [Bun] **only if you run the dev tooling** (typecheck/tests). The plugin itself
  runs inside OpenCode with zero extra installs.

[@BotFather]: https://t.me/BotFather
[Bun]: https://bun.sh

## Install (3 minutes)

### 1. Create the bot and get your chat id

1. In Telegram, chat with `@BotFather`, send `/newbot`, follow prompts, copy the
   token (looks like `123456789:AA…`).
2. Find your numeric chat id **before** configuring the plugin (the plugin
   needs it to start and ignores every other chat): message `@userinfobot`
   (private chat), or send any message to your bot and open
   `https://api.telegram.org/bot<token>/getUpdates` in a browser — the id is
   `message.chat.id` (negative for groups). Do this while the plugin is not
   running: only one `getUpdates` consumer per token is allowed. Once
   configured, `/start` in the bound chat echoes the id again.

### 2. Point OpenCode at the plugin

**OpenCode v2** — add it to `~/.config/opencode/opencode.jsonc`. Use a source
checkout path (works on every v2 build) or the npm name where supported:

```jsonc
{
  "plugins": [
    {
      "package": "/absolute/path/to/opencode-telegram-notify",
      "options": {
        "telegram": {
          "botToken": "${TELEGRAM_BOT_TOKEN}",
          "chatId": "${TELEGRAM_CHAT_ID}"
        },
        "language": "en"
      }
    }
  ]
}
```

(the npm form `"package": "@hamzaabili/opencode-telegram-notify"` is verified:
the v2 loader resolves the name from the registry and caches it under
`~/.cache/opencode/npm/`; other builds may only accept absolute paths.)

**OpenCode v1** — register the `legacy` entry as a plugin name in
`opencode.json`:

```json
{
  "plugin": [
    "@hamzaabili/opencode-telegram-notify/legacy"
  ]
}
```

If your v1 build does not resolve npm package specifiers, clone this repo and
point the entry at the local file:

```json
{ "plugin": ["/absolute/path/to/opencode-telegram-notify/src/legacy.ts"] }
```

### 3. Provide the environment

The plugin expands `${VAR}` in option values and falls back to the flat env
names, so secrets never sit in `opencode.jsonc`:

```sh
export TELEGRAM_BOT_TOKEN="123456789:AA…"
export TELEGRAM_CHAT_ID="123456789"        # negative number for group chats
export TELEGRAM_LANGUAGE="en"              # optional: en, it, zh, or a tag like zh-CN
export TELEGRAM_ALLOWED_USER_IDS="123456789"  # required for buttons in group chats (v1 fallback)
```

(For a `systemd` unit or `docker compose` install, pass these environment
variables into the OpenCode process environment.)

### 4. Restart OpenCode

- `/start` in the bound chat confirms the connection (the plugin refuses to
  start without a chat id, so get it first, see step 1);
- every future permission request arrives as a message you can answer by tap
  (in a group chat only once `allowedUserIds` is set, see below).

## Configuration reference

All options live under `options.` of the plugin entry. Only `botToken` and
`chatId` are required.

| Option | Type | Default | What it does |
| --- | --- | --- | --- |
| `telegram.botToken` | string | — | Bot token; `"${VAR}"` expands from process env |
| `telegram.chatId` | string | — | Destination chat (user id or negative group id) |
| `telegram.allowedUserIds` | string[] | `[]` | Only these Telegram user ids may tap buttons or run commands (v1: `TELEGRAM_ALLOWED_USER_IDS`, comma/space separated). Empty in a private chat = the chat owner. **Empty in a group chat = fail closed**: messages are notify-only (no buttons) and commands, including `/stop`, are ignored, with a startup log line |
| `telegram.allowAnyGroupMember` | boolean | `false` | Explicit opt-out of the group fail-closed rule: with an empty `allowedUserIds`, every group member can answer permissions (including *Always allow*) and run commands (v1: `TELEGRAM_ALLOW_ANY_GROUP_MEMBER=1`). Not recommended |
| `language` | string | `"en"` | Notification language: `en`, `it`, `zh`. Tags such as `zh-CN`, `zh-Hans` or `it-IT` match by base language; unknown tags fall back to `en`; `cn` is accepted as a `zh` alias |
| `events.permission` | boolean | `true` | Permission request notifications + buttons |
| `events.question` | boolean | `true` | Question (`form.created`) notifications |
| `events.idle` | boolean | `true` | Completion notifications (debounced) |
| `events.error` | boolean | `true` | Failure and cancellation notifications (limit refusals included, with a friendly label) |
| `events.usage` | boolean | `true` | Token and cost line on completion notifications (v2 only; v1 hosts report no usage and the line is omitted) |
| `interactions` | boolean | `true` | When `false`, permissions go out as simple messages (no buttons) |
| `ignore.titles` | string[] | `[]` | Sessions whose **title contains** one of these strings (case-insensitive) send no notifications - for background/automation runs (v2 only) |
| `ignore.agents` | string[] | `[]` | Sessions whose **agent name equals** one of these strings (case-insensitive) send no notifications (v2 only) |
| `idleDebounceMs` | number | 60000 | Wait after `execution.succeeded` before pinging you; any new activity cancels it |
| `idleCooldownMs` | number | 600000 | Min gap between completion notifications for the same session — conversational pauses never spam (0 disables) |
| `maxMessageChars` | number | 3800 | Max body length (Telegram hard limit is 4096) |
| `hideCommands` | boolean | `false` | Replace shell/tool arguments with `[n]` in bodies |
| `logFile` | string | off | Append-only debug log path (token-redacted, one line per event) |
| `lockDir` | string | cache dir | Absolute path override for the poller lock/state directory (`~` is not expanded); the default is namespaced per bot token (see Multi-instance behavior). A shared path is shared by every bot pointed at it |

`language` is process-wide (one chat per plugin instance). `zh` currently
contains Simplified Chinese; `zh-TW`/`zh-Hant` resolve to it until a
Traditional Chinese catalog is added.

## Muting background sessions

Headless and scheduled runs share the event stream with your interactive work:
a self-learning plugin, a nightly reviewer, a CI agent. They finish often with
nobody watching the terminal — so their notifications are noise, and a
permission request from one of them can never be answered in time.

Unlike `/stop`, which silences the whole chat, `ignore` silences individual
sessions. Match by title (case-insensitive substring, because hosts append
suffixes such as `#2`) or by agent name (the stable identifier behind
`opencode run --agent …`):

```json
{
  "options": {
    "ignore": {
      "titles": ["autolearn review"],
      "agents": ["autolearn-reviewer"]
    }
  }
}
```

A matched session produces **no** messages at all: no completion, no failure, no
permission request with buttons, no question. Muting only suppresses the
Telegram message — it never answers or denies anything, so the run itself
behaves exactly as if the plugin were not installed. Sessions that started
before the plugin reloaded are resolved through `session.get` on their first
event, those lookups are remembered, and renaming a session into a matching
title cancels a completion notification that is still inside its debounce
window.

Titles are matched against the session's current title, which the host can
rewrite (auto-titling, `/rename`). Agent names are the more stable selector:
prefer `ignore.agents` when a run always starts with `--agent`.

Both options take an array; a plain string is also accepted and split on commas
(so `"ignore": { "titles": "autolearn review, nightly sweep" }` works, while an
actual array keeps a multi-word title intact).

Rules are inherited through the session's `parentID`: muting a parent also mutes
the permissions, questions and lifecycle messages of its subagents. On v2,
subagent sessions never produce completion, failure or cancellation messages
themselves; their permission/question messages follow the same rules as the
parent. `/status` lists the active title/agent rules so you can confirm what is
muted.

## Commands

Registered on the bot menu (☰); unknown commands and plain messages are
ignored — this is a notifier, not a chat relay.

| Command | Effect |
| --- | --- |
| `/start` | Re-enables a silenced chat; echoes the bound chat's id in a copy-block |
| `/status` | Running state, project root, which event groups are on, active ignore rules |
| `/setup` | Copy-paste-ready `opencode.jsonc` snippet (with placeholders, never your token) |
| `/stop` | Silence notifications in this chat until `/start` (persisted across restarts and shared by every instance of the same bot) |
| `/help` | Short command list |

## How it fits OpenCode

- v2 plugin entry is the `{id, setup}` contract — `setup` subscribes to the
  event stream, starts the poller, and returns a dispose.
- v1 entry (`./legacy`) is a hooks factory: bus events arrive through the
  `event` hook and permission answers go over the v1 SDK surface
  `POST /session/{id}/permissions/{permissionID}` with body `{ response }`
  (or the modern `permission.reply` client namespace when present). Both v1
  permission generations are accepted on the event side:
  `permission.updated {id, title, metadata}` (pre-rework hosts) and
  `permission.asked {id, permission, patterns, metadata, always, tool?}`
  (post-rework v1.x). On v1, `MessageAbortedError` maps to the *silent*
  interruption notification (a user abort is not a failure); v1 has no
  `form.*` flow, so questions are simply not available there. Note: the bot's
  `/setup` reply always prints the v2 `plugins[]` config shape; on v1 copy the
  `plugin: [...]` entry from this README instead.
- Events used: `permission.asked/replied`, `form.created/replied/cancelled`,
  `session.execution.succeeded/failed/interrupted`, plus `session.created`,
  `session.renamed` and activity events for the debounce/ownership logic.
- Permission answers go through the supported surface
  `client.permission.reply({ sessionID, requestID, decision })`; a legacy
  `reply`-key shape is attempted (and logged) if the server rejects `decision`.
- Question answers prefer `client.session.form.reply({ sessionID, formID,
  answer })` (OpenCode 2.4.5+), falling back to the legacy global/scoped
  `question.reply`; skips prefer `session.form.cancel`, then `question.reject`.
  A host-rejected answer drops the buttons and points at the terminal instead
  of retrying the same invalid tap.
- Only events whose `location.directory` resolves to this OpenCode root are
  handled — a conversation in another project never triggers your bot.

## Multi-instance behavior

One host can run several OpenCode instances (different roots, same bot token):

- the first instance that wins the file lock consumes Telegram updates and
  serves the chat. Lock and state live under
  `~/.cache/opencode-telegram-notify/<sha256(token) prefix>/poller.lock` and
  `poller.offset.json`, so **bots with different tokens never share a lock or
  an update offset**; instances of the *same* token share both on purpose;
- every instance is notified only about its own root. Activations in the same
  process as the poller owner share a process-level tap registry, so the owner
  routes a button press back to the activation that sent the message and that
  activation answers through its own host client (permissions and forms are
  location-scoped). Activations in another process cannot be reached that way,
  so they send notify-only messages with the terminal hint instead of dead
  buttons;
- losing activation (crash, machine restart), staleness after ~30 s lets the
  next instance take over. The last processed `update_id` and the `/stop`
  silence survive the handover, and standby instances mirror the silence flag
  so `/stop` reaches every project served by that bot. Standbys re-read the
  state on their acquire retry (15 s by default), so a project can still send
  one notification for up to that long after `/stop`;
- after upgrading from 0.7.0 or earlier the per-token state starts empty and
  the old shared `poller.offset.json` is ignored (safe to delete). Telegram
  only replays updates it still holds (a 24 h window), so a recent notification
  can repeat once; no new update is ever skipped. Downgrading to 0.7.0 is safe
  too: it ignores the per-token directory and reads the old shared file again,
  so at worst recent updates replay;
- `/stop` is stored per bot token, so it applies to the one chat bound to that
  token. Use one bot per chat.

## Troubleshooting

- **`getUpdates 409 Conflict` in the log** (logged once per streak) — another
  process (old activation or another app) is polling the same token; the poller
  backs off automatically. Check you did not reuse a token in
  `opencode-telegram-monitor` or another bot. If the line mentions a
  **webhook**, the bot has a webhook set and `getUpdates` can never work: remove
  it with the Bot API `deleteWebhook` method.
- **No buttons in a group chat** — groups fail closed without
  `telegram.allowedUserIds`; the log says `failing closed`. Add your user id.
  If the group was silenced with `/stop` before 0.9.0, send `/start` once the
  allowlist is set (commands are ignored while the group fails closed).
- **Rate limits** — Telegram 429 `retry_after` is honoured in full. Tap
  feedback (toasts, edits) uses its own lanes and never waits behind queued
  notifications; tap feedback and command replies give up after 10–15 s, and a
  completion/failure message that would wait more than a minute is dropped
  (logged) instead of arriving late. `sendMessage` is never
  retried after an ambiguous failure (timeout, reset, 5xx), so a flaky network
  can lose one notification but never duplicates it.
- **Nothing arrives** — verify the two env vars are visible *to the OpenCode
  process*, and that `options.telegram.botToken` is not a literal placeholder.
  Set `logFile` to a path and watch it while you drive OpenCode.
- **Buttons say "outdated"** — the message predates the current activation
  (buttons are routed through this instance's pending map). On OpenCode v2 the
  pending request is re-announced with fresh buttons after a reload; otherwise
  answer in the terminal as usual.
- **Config error** — misconfiguration never crashes OpenCode: you get a clear
  `configuration error: …` line (stderr/`logFile`) and the plugin disables
  itself for that session.

## Deferred ideas

Deliberately not scheduled; revisit when they earn their complexity:

- menu-style settings keyboard (runtime config writes are outside the
  current plugin surface);
- reply-to-message → in-session notes (extra control channel);
- multi-field question wizards (open, keep notify-only for now).

## Other OpenCode plugins by the same author

Same constraints: MIT, zero runtime dependencies, OpenCode V1 + V2.

- [opencode-sandbox](https://github.com/Hamza-Abili/opencode-sandbox) — native command sandbox: bubblewrap on Linux, Seatbelt on macOS, fail-closed, network denied by default.
- [opencode-agent-plugins](https://github.com/Hamza-Abili/opencode-agent-plugins) — Agent Plugins 1.0 client: portable skills and MCP servers from standard directories and npm, trusted before enabled.
- [opencode-claude-hooks](https://github.com/Hamza-Abili/opencode-claude-hooks) — run existing Claude Code hooks natively in OpenCode, with trust, timeouts and a compatibility doctor.
- [opencode-integrity](https://github.com/Hamza-Abili/opencode-integrity) — lock plugins, MCP tool definitions and skills; detect drift, tool poisoning and rug pulls.

## Support

- Bugs: [open an issue](https://github.com/Hamza-Abili/opencode-telegram-notify/issues/new/choose)
  with the matching template and redact secrets or private paths.
- Setup and design questions: use
  [Discussions](https://github.com/Hamza-Abili/opencode-telegram-notify/discussions).
- Security: [private advisory](https://github.com/Hamza-Abili/opencode-telegram-notify/security/advisories/new),
  never a public issue.
- If this saves you time, a [star](https://github.com/Hamza-Abili/opencode-telegram-notify/stargazers)
  helps other OpenCode users find it.

## Development

```sh
bun install     # dev only: typescript + @types/bun
bun run ci      # lint + typecheck + tests
bun run typecheck
bun test
bun run smoke   # live OpenCode host check (OPENCODE_BIN to override)
bun run compat  # ci + smoke; used by upstream-watch before it moves the anchor
```

### Adding a language

1. Add the base code to `LANGUAGES` in `src/config.ts`.
2. Copy `src/i18n/it.ts` to `src/i18n/<code>.ts`, replace the values, and keep the HTML tags, `{placeholders}` and `satisfies Catalog` intact.
3. Register the catalog in `src/i18n/index.ts`.
4. Run `bun run ci`: the compiler and `tests/i18n.test.ts` enforce key and placeholder parity.

### Monitoring

- **Downloads**: always-visible badge on top (npm total); live numbers via
  the [npm downloads API](https://api.npmjs.org/downloads/point/last-week/@hamzaabili/opencode-telegram-notify)
  and the package page on npmjs.com. npm's downloads index starts reporting
  a few days after the first publish; the badge fills in once indexed.
- **GitHub**: the repo *Insights → Traffic* tab shows clones and stargazers;
  the stars badge is in the header.

## License

MIT — see [LICENSE](LICENSE).
