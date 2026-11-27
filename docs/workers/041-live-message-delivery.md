# 041. Live message delivery (`alba say`)

Messages sent with `alba say <TAG> --text ...` or from the console's **Thread** panel are always written to `.alba/inbox.md` in the order's worktree. On supported local engines, Alba also delivers those messages into the running worker automatically instead of waiting for the worker to remember to read the file.

## Send to a group

`alba say @running --text "Check the updated build"` uses the same delivery path as messaging each matching order separately. Use `--dry-run` to list the targets and `--json` for machine-readable results. Quote group names in shells that interpret `@`, for example `alba say '@worker:demo' --dry-run` in PowerShell.

| Group | Selected orders |
|---|---|
| `@running` | Every order with an open run |
| `@monitoring` | Orders in the monitoring stage |
| `@waiting` | Orders in awaiting-user or blocked |
| `@worker:<id>` | Orders with an open run owned by that worker |
| `@all` | The union of running, monitoring and waiting targets |

Alba resolves the targets once and sends in tag order. Each result gives the tag and delivery mode (`live`, `steer`, `file`, or `queued` for the next run), or the error for that order. Delivery continues after an error. The CLI exits with status 1 if any delivery failed. Group delivery does not support `--restart` or replies to an individual thread. The [HTTP API](../console/010-api.md) exposes the same operation.

## Delivery by engine

### Claude Code (`claude-cli`)

| Property | Detail |
|---|---|
| Mechanism | Per-run `--settings <state_dir>/runs/<TAG>-<run>.claude-settings.json` with `PostToolUse` and `Stop` command hooks invoking `.alba/bin/inbox-hook.mjs`. |
| When a message lands | `PostToolUse`: right after the next tool call completes (`additionalContext`). `Stop`: before the session exits (`{"decision":"block","reason":"..."}`); never loops when `stop_hook_active` is true and nothing new is waiting. |
| Installed where | `.alba/bin/inbox-hook.mjs` in the worktree (locally excluded via `info/exclude`) and the per-run settings JSON in Alba's state folder. Never writes to `~/.claude` or any user settings file. |
| Verified on CLI | Claude Code `2.1.317`: verified `--settings <file-or-json>` via `claude --help`; hook stdin/stdout contracts tested against `inbox-hook.mjs` subprocesses. |
| Fallback | `.alba/inbox.md` file inbox (and when `live_messages: false` or on remote hosts, no hook or settings file is installed). |

### Antigravity (`agy-cli`)

| Property | Detail |
|---|---|
| Mechanism | Named group `"alba"` merged into workspace `<worktree>/.agents/hooks.json` with `PreInvocation` and `Stop` command hooks invoking `.alba/bin/inbox-hook.mjs`. |
| When a message lands | `PreInvocation`: before the next model invocation (`{"injectSteps":[{"userMessage":"..."}]}`). `Stop`: when the execution loop would terminate (`{"decision":"continue","reason":"..."}`, or `{}` when nothing is waiting). |
| Installed where | `.alba/bin/inbox-hook.mjs` and the `"alba"` group inside `<worktree>/.agents/hooks.json`, both excluded locally via `info/exclude`. Other groups in `.agents/hooks.json` are preserved and left untouched on clean. Never writes to `~/.gemini` or global `.agents`. |
| Verified on CLI | Antigravity CLI `1.5.12`: verified `agy --help` and built-in `hooks.md` schema (`PreInvocation` and `Stop` flat handler arrays, `injectSteps`/`userMessage`, `decision: "continue"`). Headless `agy -p` live hook execution against a live model was not run in tests; the file inbox remains the fallback. |
| Fallback | If `.agents/hooks.json` is tracked in git, Alba does not edit it, records a launch warning, and falls back to the file inbox. |

### Codex app-server (`codex-app`)

| Property | Detail |
|---|---|
| Mechanism | Alba launches `src/workers/adapters/codex-app-run.mjs` under Node, which drives `codex app-server` over JSON-RPC on stdio and polls `.alba/inbox.md` once per second. |
| When a message lands | Mid-turn via `turn/steer` (`{ threadId, expectedTurnId, input }`); after a turn completes (or if `turn/steer` is refused because the turn ended) via `turn/start`. Waits 3 seconds after a completed turn for late messages before closing. |
| Installed where | Runs from Alba's own adapter module; writes only inside the worktree (`.alba/inbox-delivered`) and Alba's state folder / `last_file`. Never writes to `~/.codex/config.toml` or `$CODEX_HOME`. |
| Verified on CLI | `codex-cli 0.167.2`: verified `codex app-server --help` and generated the protocol schema with `codex app-server generate-ts` (`initialize`/`initialized`, `thread/start`, `thread/resume`, `turn/start`, `turn/steer`, `item/started`, `item/completed`, `turn/completed`, `thread/tokenUsage/updated`, `error`). |
| Fallback | `codex-cli` (`codex exec --json`) remains unchanged and file-only; Codex exec hooks are not used because they require user-level trust hashes in `~/.codex/config.toml`. |

### Antigravity over ACP (`agy-acp`)

| Property | Detail |
|---|---|
| Mechanism | Alba launches `src/workers/adapters/agy-acp-run.mjs` under Node. The driver keeps one `agy acp` session over JSON-RPC on stdio and polls `.alba/inbox.md` once per second. No hooks are installed. |
| When a message lands | While a turn runs, as another `session/prompt` (`via: steer`): agy answers the running prompt with `end_turn` at once and continues the work under the new one. After a turn ends, as a new `session/prompt` (`via: turn`). The driver waits 3 seconds after the last turn for late messages before it closes the session. |
| Installed where | Nothing in the worktree except `.alba/inbox-delivered` and the claim markers. Never writes to `~/.gemini` or the person's agy settings. |
| Verified on CLI | Antigravity CLI `1.5.18`: a real `agy acp` session took a steering prompt during a 20-second command and followed it in its final message. |
| Fallback | `live_messages: false` or a remote worker: file inbox only. |

### Other engines and remote runs

| Engine / mode | Delivery mode | Notes |
|---|---|---|
| `codex-cli` | `file` | Unchanged `codex exec --json`; reads `.alba/inbox.md` per worker rules. |
| `opencode`, `grok-cli`, `script`, custom | `file` | File inbox only; setting `live_messages` emits a config warning and is ignored. |
| Any remote worker (`host` set) | `file` | Remote runs do not install local hook scripts or settings; file inbox only. |

## Message framing and size cap

When a message is delivered by a hook or steered into `codex-app` or `agy-acp`, each unread, undelivered entry is framed oldest first:

```text
[alba message id=<id> from=<author> at=<ISO time>]
<message text>
After acting on this message, append <id> to .alba/inbox-ack; if a reply is needed, append a JSON line to .alba/outbox.jsonl with "reply": "<id>".
```

- Multiple waiting entries are joined in one payload separated by a blank line.
- One payload is capped at **16 KiB** UTF-8; longer payloads are cut cleanly on a UTF-8 boundary with a note pointing to `.alba/inbox.md` for the full text.
- Concurrent hook invocations claim each entry atomically (exclusive marker files under `.alba/inbox-claimed/`, excluded locally) so an entry is delivered at most once.
- Any error inside `inbox-hook.mjs` prints nothing and exits `0` so the worker is never disrupted.

## Delivery states

Each inbox entry moves through up to six states in `readInbox`, `OrderDetail.messages`, `OrderDetail.thread`, `alba orders show`, and the console:

1. **`sent`**: written to `.alba/inbox.md`; not yet delivered or read.
2. **`delivered`**: recorded in `.alba/inbox-delivered` (`{"id":"...","at":"<ISO>","via":"hook|steer|turn","event":"..."}`), with `delivered_at` and `via`.
3. **`read`**: acknowledged in `.alba/inbox-ack`, marked with a legacy `seen <time>` line, the run opened `.alba/inbox.md`, **or** the run's event stream shows model activity (a message, tool call, command, or file change) after `delivered_at`.
4. **`answered`**: an outbox entry has `reply` matching the inbox entry's `id` (or an agent message followed `seen`).
5. **`requeued`**: the run ended before the entry was delivered, acknowledged, or marked `seen`, and Alba copied it into a queued `message` action (`requeued_at`, `action_seq`) for the next run.
6. **`dropped`**: the run ended before the entry was delivered, acknowledged, or marked `seen`, and the order does not continue (`merged`, `cancelled`, or `dropped`), recorded with `dropped_at` and `drop_reason`.

Engines without live delivery stay in `sent` until read or requeued at run end, matching earlier releases.

## Requeueing undelivered messages on run finish

When a local run ends (for any end kind, including `report`, crashes, `quota`, `killed-by-alba`, `hold`/`cancel`, and `alba say --restart`), Alba inspects `.alba/inbox.md` for entries written during that run (`at >= run.started`) that are not in `.alba/inbox-delivered`, not in `.alba/inbox-ack`, have no `seen` line, and have no outbox reply:

- If the order can continue, each untouched entry is **requeued at most once**: Alba appends one queued `message` action (`queued: true`, original author and text, `requeued_from: <id>`), records `{ id, state: "requeued", at, run, action_seq }` in `.alba/inbox-requeued` (locally excluded from git), and claims the entry in `.alba/inbox-claimed/` so later runs' hooks or steering never deliver the old inbox entry again.
- The next run receives the requeued message through the normal pending-note path with one sentence explaining that it arrived during the previous run and may already be handled, so the worker checks before redoing anything. That requeued action then follows the normal thread states (`sent` → `delivered` → `read`) as the subsequent run picks it up and completes.
- If the order is already terminal (`merged`, `cancelled`, or `dropped`), the untouched entry is not requeued; Alba records `{ id, state: "dropped", at, run, reason }` in `.alba/inbox-requeued` instead.
- Remote runs (`host` set) keep their file inbox and are left untouched at finish because remote `.alba/inbox-ack` and `seen` updates are not synced back to the local worktree.

## Worker setting `live_messages`

```yaml
workers:
  - id: claude-main
    engine: claude-cli
    live_messages: true    # default true for claude-cli, agy-cli, codex-app, agy-acp; false keeps file-only inbox
```

- Default is `true` for `claude-cli`, `agy-cli`, `codex-app`, and `agy-acp`.
- Setting `live_messages: false` disables hook/steering delivery and keeps the file-only inbox.
- Setting `live_messages` on any other engine is ignored with a configuration warning.
- `alba say` (CLI and `POST /api/orders/:tag/say`) and the console's message box report how the message will travel for the current run: **`live`** (hook at next tool or model call), **`steer`** (`codex-app` and `agy-acp` direct steering), or **`file`** (worker reads `.alba/inbox.md` itself).

## `codex-app` configuration mapping

A `codex-app` worker uses `launch.program` as the Codex binary (default `codex`) and maps familiar `codex exec` template flags in `launch.args` to `codex app-server` parameters at config load:

| Template flag in `launch.args` | Mapped to |
|---|---|
| `-c key=value` / `--config key=value` | Passed through to `codex app-server -c key=value` (including role MCP `-c mcp_servers.*` overrides). |
| `-m <model>` / `--model <model>` | `thread/start` and `thread/resume` `model` (worker `model` / order model takes precedence). |
| `-s <mode>` / `--sandbox <mode>` | `thread/start` and `thread/resume` `sandbox` (`read-only`, `workspace-write`, `danger-full-access`). |
| `-a <policy>` / `--ask-for-approval <policy>` | `thread/start` and `thread/resume` `approvalPolicy` (`untrusted`, `on-request`, `never`). |
| `--full-auto` | `approvalPolicy: "on-request"`, `sandbox: "workspace-write"`. |
| `--dangerously-bypass-approvals-and-sandbox` | `approvalPolicy: "never"`, `sandbox: "danger-full-access"`. |
| `-C <dir>` / `--cd <dir>`, `-o <file>` / `--output-last-message <file>`, `exec`, `--json`, `--skip-git-repo-check`, `{session_args}`, `{prompt_file}`, `{last_file}`, `{cwd}` | Handled directly by `codex-app-run.mjs` (`cwd`, `promptFile`, `lastFile`, session resume via `thread/resume`). |

Any other flag in `launch.args` that `codex-app` cannot map is refused at configuration load with an error naming the unsupported flag.

`codex-app-run.mjs` translates app-server notifications into the `codex exec --json` event stream (`thread.started`, `turn.started`, `item.started`, `item.completed`, `turn.completed` with `usage`, `turn.failed`, `error`), so `LiveFold`, `TranscriptFold`, usage accounting, and session resume work identically to `codex-cli`.
