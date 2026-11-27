# Worker adapters

`src/workers/adapters/types.ts` defines `WorkerAdapter`. The registry in `index.ts` resolves an engine ID. Unknown engines use a generic launch template and plain report files.

An adapter supplies `id`, `structured`, `nativeResume`, `prepare(args, context)` and `usage(text, cut)` plus optional `finalMessagePrompt(worker, lastFile)` and restricted verifier hooks (`verifierArgs`, `verifierEnvironment`, `verifierServers`). Preparation returns command arguments, an optional `program` override (used when the adapter runs a Node driver such as `codex-app-run.mjs` instead of invoking the engine binary directly), and an environment with explicit removals. The context contains the worker, selected skills, state directory, prompt and report paths, optional worktree `cwd`, optional `inboxHook` script path, optional configured `program`, optional resumed session and whether execution is remote. Adapters own CLI flags, isolated engine configuration and text/JSON encoding conventions. The core owns worktrees, routing, quotas, report validation and state transitions.

The built-in adapters are Codex CLI (`codex-cli`), Codex App Server (`codex-app`), Claude CLI (`claude-cli`), Antigravity CLI (`agy-cli`), Antigravity ACP (`agy-acp`, [below](#antigravity-over-acp-agy-acp)), OpenCode (`opencode`), Grok CLI (`grok-cli`) and `script`. The script adapter exports `ALBA_PROMPT_FILE` and `ALBA_LAST_FILE` and invokes the configured local command without a shell. See [the executable demo](../examples/demo/README.md).

To add an engine, create an adapter module, register it, add representative protocol fixtures and exercise a real subprocess through launch and report ingestion. Preserve unknown usage when the engine supplies no numbers. Do not infer success from process exit. Session continuation must be explicitly supported. Keep secrets in environment lookups rather than project files.

Shared protocol folds and final-message decoding live in the adapter directory as well. They handle complete JSON lines and partial tails without leaking engine cases into scheduling or accounting callers.

The adapter registry's `index.ts` is also the public interface for shared stream, action, activity, role and accounting protocols. Core dispatch, monitoring and accounting import this entry point instead of engine implementation modules.

Remote transport also lives under the adapter directory. The registry exports `remoteTarget` and `writeRemoteSpec`; the core resolves template values and starts the returned command through its usual process interface. The transport owns SSH, staging, reverse tunnels and Git synchronization. `runRemote(spec, transport)` accepts injected command/process functions for tests. See [remote machine configuration and limits](operations/028-machines.md#workers-on-another-machine).

OpenCode's adapter asks the worker to save its final UTF-8 message, including the report block, to `last_file` when the launch does not already supply that placeholder. Completion reads a fresh final-message file before the printed stream, whose last message can lose lines.

## Read-only launches

Planning and split phases ([044](workflow/044-phases.md), [045](workflow/045-split-and-integrate.md)), first-pass review ([039](workflow/039-first-pass-review.md)), consult ([043](workers/043-consult.md)) and independent checks ([026](workflow/026-acceptance-pipeline.md)) choose only workers whose adapter has `verifierArgs`, a launch template and no `card_only`. `verifierArgs(worker, cwd, prompt, lastFile, mcpServers, resume, stateDir)` returns the arguments of a launch in which the engine itself refuses edits, commands and web access; the worker's own `launch.args` are never used. An adapter with `verifierLocalOnly` needs files on this machine, so its workers on an SSH `host` do not qualify. Each feature compares the checked worktree before and after the run as described in its document.

| Engine | Read-only launch |
|---|---|
| `codex-cli`, `codex-app` | `codex exec` with the read-only sandbox, approvals `never`, apps and plugins off and every configured MCP server disabled. |
| `claude-cli` | `claude -p` with only Read, Glob and Grep, an empty strict MCP configuration and an isolated configuration folder. |
| `agy-cli` | `agy` with a custom agent and session settings of Alba's own (below). Local workers only. |

### Antigravity (`agy-cli`)

agy has no command-line option for a tool list or MCP servers, so each read-only launch writes a custom agent with a random name, `<state_dir>/agy-read-only/.agents/agents/alba-read-only-<random>.md`, and runs:

```text
agy --output-format stream-json --agent alba-read-only-<random> --settings <state_dir>/agy-read-only/agy-settings.json
    --disable-slash-commands --print-timeout 8h [--model <model>] --add-dir <state_dir>/agy-read-only [--conversation <id>] -p <prompt>
```

in the checked worktree. agy finds custom agents in folders added with `--add-dir` as well as in the folder it runs in, so nothing is written into the worktree or into the person's agy configuration.

- The agent lists `tools: ["read_file"]` (agy 1.5's file reader, which also reads images and PDFs), `inheritMcp: false`, `inheritCustomizations: false` (no rules, skills, hooks or subagents of the person or of the worktree) and `commandExecutionPolicy: "off"`.
- agy 1.5 has no other read-only built-in tool: `list_dir`, `grep_search` and `find_by_name` are deprecated and have no effect. The agent therefore gets one MCP server, `alba-read` (`src/workers/adapters/agy-read-mcp.mjs`, run with Node), with two tools: `list_files` (files under a folder, Git's view for a work tree, optional glob) and `search_text` (a JavaScript regular expression, line by line, skipping binary files and files over 2 MiB and stopping after 30 seconds with a note). It accepts only absolute paths inside the worktree it was started for, never follows symbolic links and writes nothing.
- The session settings (used for this run only; agy never saves them) set the default agent mode with `request-review`, allow `read_file(*)`, `mcp(alba-read/list_files)` and `mcp(alba-read/search_text)`, and deny `command(*)`, `write_file(*)`, `read_url(*)`, `execute_url(*)`, `download_url(*)` and `unsandboxed(*)`. Deny rules win over the person's own allow rules, headless agy refuses whatever would ask for approval, and `--dangerously-skip-permissions` is never passed.
- The name is random because agy prefers a same-named agent inside the checked worktree to one in an added folder; a worktree cannot know a name chosen at launch. Agent files older than seven days are removed at the next launch.
- agy writes no final-message file; Alba reads the final message and usage from the stream-json log as for ordinary agy runs. agy caches the `alba-read` tool schemas under `~/.gemini/antigravity-cli/mcp/alba-read/`.

The model comes from the worker entry (`model`, else `launch.model`). To plan or review on another model than the worker's usual one, add a second worker entry for the same agy program with that model and point the role at it, as in [044](workflow/044-phases.md#choosing-the-planning-model).

### Report schema

Ordinary `agy-cli` runs (not the read-only launches above) also pass `--json-schema <state_dir>/agy/report.schema.json`. The file is written from `src/workers/adapters/agy-report-schema.ts`: the report fields of [the structured report](workflow/002-orders-and-stages.md#4-structured-report) with `status` and `summary` required. Gemini accepts only an OpenAPI subset, so every array names its items and every object its properties; otherwise agy fails with `400 INVALID_ARGUMENT ... missing field`. agy checks the final answer against the schema and prints it as the result's `structured_output`; `parseStreamLog` turns that object into a report block, so `validateReport` still gives the exact error for a wrong value. The run prompt tells the worker that its last answer is the report object. `--json-schema off` in `launch.args` removes the flag; a template that already names another schema file keeps it.
`agy-acp` runs do not use it: ACP has no schema option, so their report stays the text block.

`agy-acp` workers have no read-only launch, so phases and checks that need one choose other workers.

## Antigravity over ACP (`agy-acp`)

Engine `agy-acp` runs the same official `agy` (1.5.18 or later) as an Agent Client Protocol server, `agy acp`, instead of `agy -p`. Alba starts `src/workers/adapters/agy-acp-run.mjs` under Node with a spec file (`<state_dir>/runs/<TAG>-<run>.agy-acp.json`). The driver speaks JSON-RPC 2.0 on agy's stdin and stdout and prints agy-cli's `stream-json` events. Usage, failure classification, the live view, the transcript and session resume therefore work as for `agy-cli`.

```yaml
workers:
  - id: agy-acp
    engine: agy-acp
    model: gemini-4-neon-high
    launch:
      program: agy            # or the full path of agy.exe
      args: []
```

| Step | What the driver does |
|---|---|
| Start | `agy acp --dangerously-skip-permissions --add-dir <prompt folder> [--add-dir ...] [--agent <name>] [--sandbox]` in the order's worktree. |
| Session | `initialize` (no file system or terminal capabilities), then `session/new` with the worktree as `cwd`. On a resumed run: `session/resume` with the saved conversation id. If agy does not offer resume, or resume fails, it falls back to `session/load` and drops the replayed history. An unknown id ends the run with `could not resume conversation <id>: Session not found`, which Alba reads as a lost session. |
| Model | `session/set_model` with the worker's model (`model`, else `launch.model`, else `--model` in `launch.args`). agy ids carry the thinking level, for example `gemini-3.8-flash-low`. An unknown id ends the run with `invalid model selection ...: Unknown model ID`. |
| Prompt | One `session/prompt`: `Read the UTF-8 file <prompt file> in full and follow it exactly.` |
| Permissions | agy approves tool calls itself (`--dangerously-skip-permissions`). Any `session/request_permission` that still arrives gets the `allow_always` option, else `allow_once`, else the first option, and is logged as a `permission` event. |
| Questions | A question from the agent or a subagent (`ask_question`) ends agy's turn with the call still pending. The driver answers it with a new prompt: no person is available, decide yourself, take the recommended option, and note the question and the decision in the report. It sends at most five such answers per run. Other agent requests are refused with the same note. |
| Live messages | Every second the driver claims waiting `.alba/inbox.md` entries and sends them as another `session/prompt`. While a turn runs, agy ends the current prompt and continues with the new one (`via: steer`). After a turn ends, the new prompt starts another turn (`via: turn`). The run ends 3 seconds after the last turn when no message is waiting. |
| End | `session/close` stops the session's subagents and background tasks. The driver then closes stdin and waits up to 8 seconds for agy to exit before it ends the process tree. A run still going after 8 hours is cancelled with an error. SIGTERM, SIGINT and SIGHUP cancel the prompt and end agy at once. |

Events the driver prints:

- `init` with the session id as `conversation_id`, `init.model`, `init.transport: "acp"`, `init.agy_version` and `init.resumed`.
- `step_update` with `step_type`:
  - `user_input`, with an extra `source`: `prompt`, `steer`, `turn` or `answer`.
  - `agent_response`, with `text_delta` while agy streams.
  - `thinking`.
  - `tool`, using agy's own tool names and parameters: `run_command`, `write_file`, `read_file` and so on.
- `result` with `status`, `response`, `error`, `num_turns` and `usage`. `response` is the agent's text after its last tool call, `num_turns` counts the prompts, and `usage` is the sum over all prompts. The result's `response` is also written to `last_file`.

A tool step ends as `DONE`, `ERROR`, or `CANCELLED` when it was still open at the end. Each answered `session/prompt` adds a finished `agent_response` step that carries the prompt's usage. ACP's `inputTokens` leave out the cached part, so the driver reports `input_tokens = inputTokens + cachedReadTokens` to match agy-cli, where the total is input plus output.

agy's context reports (`usage_update`) appear as `{"event":"context_usage","context_usage":{"used":..,"size":..}}`. Permission answers appear as `permission` events and refused agent requests as `client_request` events. The agy parsers skip all three.

`launch.args` accept agy-cli's own flags:

- `--model` and `--add-dir` are applied as described above.
- `--agent`, `--sandbox`, `--disable-telemetry` and `--include-default-customizations` are passed to `agy acp`.
- `-p`, `--output-format`, `--print-timeout`, `--conversation`, `--dangerously-skip-permissions` and `--disable-slash-commands` are ignored.

Any other flag is refused when the configuration loads. Role MCP servers are not mounted, as for `agy-cli`. Skills go to `.agents/skills`.

## Process environment

Detached launch removes every inherited `ALBA_*` variable and console/service/server/control token, case insensitively. Ordinary inheritance remains, including PATH, proxy settings and model credentials. The adapter and `launch.env` explicitly supply required worker settings; control-plane tokens and application-only selectors stay blocked even in explicit values. Finally `launch.env_unset` removes named variables using native OS case rules (case insensitive on Windows, exact case on POSIX). The script adapter explicitly supplies and protects `ALBA_PROMPT_FILE` and `ALBA_LAST_FILE`. One-shot verifiers and producer engine subprocesses use the same boundary. Use `${NAME}` references in configured values rather than storing credentials. A worktree is not a permissions sandbox: workers can read files available to their OS user. See [data and privacy](security-and-privacy.md).

Remote specifications include only filtered explicit environment values, never the controller's inherited environment. On the host, the same shared filter removes internal variables from the SSH login's environment before applying those values and `env_unset`. Remote Claude uses its host login's own configuration instead of a controller-local home. Credentials required on the host are configured there or referenced explicitly; remote run artifacts can contain explicit worker settings and must be protected like local prompt/log state.
