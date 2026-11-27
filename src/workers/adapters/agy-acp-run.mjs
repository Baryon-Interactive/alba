import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { claimWaitingInbox, frameMessages, recordDelivered } from './codex-app-run.mjs';

/**
 * Drives the Antigravity CLI as an Agent Client Protocol server (`agy acp`, JSON-RPC 2.0 over stdio, agy 1.5.18) for one
 * Alba run and prints agy-cli's `--output-format stream-json` events on stdout, so Alba's agy parsers read the log unchanged.
 *
 * What agy's ACP server does (seen with 1.5.18):
 * - `initialize` advertises `loadSession` and `sessionCapabilities` `resume`, `load`, `close`, `list`, `additionalDirectories`.
 * - `session/new` returns the session id, `models` (`availableModels`, `currentModelId`), `modes` (default, accept-edits,
 *   auto, plan) and `configOptions`; `session/set_model` takes a model id such as `gemini-3.8-flash-low`.
 * - `session/update` notifications: `agent_message_chunk`, `agent_thought_chunk`, `tool_call` / `tool_call_update` (with agy's own
 *   `name` and `args` besides the ACP fields: the same tool names and parameters as agy-cli), `usage_update` (context window
 *   `used` / `size`), `plan`, `session_info_update`, `available_commands_update`, `config_option_update`.
 * - The `session/prompt` reply has `stopReason` and `usage` (`inputTokens` without the cached part, `cachedReadTokens`,
 *   `outputTokens`, `thoughtTokens`, `totalTokens`).
 * - A second `session/prompt` while one runs steers the turn: the first one is answered with `end_turn` at once and the
 *   second carries on with the rest of the work.
 * - A question of the agent or a subagent (`ask_question`) ends the turn with the tool call still pending; the next prompt
 *   is the answer.
 * - `session/resume` restores a saved session without replaying it; `session/load` replays the history as updates first.
 */

const PROMPT = file => `Read the UTF-8 file ${file} in full and follow it exactly.`;
export const NO_PERSON = 'No person is available to answer questions or approve anything in this run. Decide yourself with your best judgement (take the recommended option when there is one), carry on with the work, and note each question and what you decided in your final report.';
const MAX_ANSWERS = 5;
const EIGHT_HOURS = 8 * 60 * 60 * 1000;

const obj = v => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const num = v => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/** ACP prompt usage in agy-cli's terms: agy-cli's `input_tokens` include the cached part (its total is input + output). */
export function acpUsage(raw) {
  const u = obj(raw);
  if (!Object.keys(u).length) return undefined;
  const cached = num(u.cachedReadTokens);
  const input = num(u.inputTokens) + cached;
  const output = num(u.outputTokens);
  const out = {
    input_tokens: input,
    output_tokens: output,
    thinking_tokens: num(u.thoughtTokens),
    cache_read_tokens: cached,
    total_tokens: typeof u.totalTokens === 'number' ? u.totalTokens : input + output,
  };
  if (num(u.cachedWriteTokens)) out.cache_write_tokens = num(u.cachedWriteTokens);
  return out;
}

const addUsage = (a, b) => {
  if (!b) return a;
  if (!a) return { ...b };
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) out[k] = (out[k] ?? 0) + v;
  return out;
};

/** The text a tool call reported: agy's `rawOutput.output`, else the ACP content blocks. */
function toolOutput(u) {
  const raw = obj(u.rawOutput);
  if (typeof raw.output === 'string') return raw.output;
  const parts = [];
  for (const c of Array.isArray(u.content) ? u.content : []) {
    const block = obj(c);
    if (block.type === 'content' && obj(block.content).type === 'text' && typeof block.content.text === 'string') parts.push(block.content.text);
    else if (block.type === 'diff' && typeof block.path === 'string') parts.push(`Edited ${block.path}`);
    else if (block.type === 'terminal' && typeof block.terminalId === 'string') parts.push(`terminal ${block.terminalId}`);
  }
  if (!parts.length && typeof raw.error === 'string') parts.push(raw.error);
  return parts.length ? parts.join('\n') : undefined;
}

const isQuestion = (name, params) => name === 'ask_question' || Array.isArray(obj(params).questions);

/**
 * Turns ACP `session/update` payloads into agy-cli stream-json events. Stateful: step indexes, open messages and thoughts,
 * tool calls by id, the questions still waiting, the text since the last tool call, and the usage of the run.
 */
export function createAcpTranslator(options = {}) {
  const now = options.now ?? (() => Date.now());
  let conversationId = options.conversationId ?? '';
  let index = -1;
  let message = null;
  let thought = null;
  const tools = new Map();
  const questions = new Map();
  let response = '';
  let usage;
  let prompts = 0;

  const step = fields => ({ event: 'step_update', step_update: { conversation_id: conversationId, ...fields } });
  const closeText = () => {
    const out = [];
    if (message) { out.push(step({ step_index: message.index, state: 'DONE', step_type: 'agent_response', duration_seconds: (now() - message.at) / 1000 })); message = null; }
    if (thought) { out.push(step({ step_index: thought.index, state: 'DONE', step_type: 'thinking', duration_seconds: (now() - thought.at) / 1000 })); thought = null; }
    return out;
  };
  const toolInfo = (t, extra = {}) => ({ name: t.name, ...(Object.keys(t.params).length ? { parameters: t.params } : {}), ...extra });
  const startTool = u => {
    const name = typeof u.name === 'string' && u.name ? u.name : typeof u.title === 'string' && u.title ? u.title : typeof u.kind === 'string' ? u.kind : 'tool';
    const params = obj(u.args ?? u.rawInput);
    const t = { index: ++index, name, params, at: now(), done: false };
    tools.set(u.toolCallId, t);
    response = '';
    return [step({ step_index: t.index, state: 'ACTIVE', step_type: 'tool', tool_name: t.name, tool_info: toolInfo(t), tool_call_id: u.toolCallId, ...(typeof u.kind === 'string' ? { tool_kind: u.kind } : {}) })];
  };
  const endTool = (id, t, state, u) => {
    t.done = true;
    questions.delete(id);
    const output = u ? toolOutput(u) : undefined;
    const exit = num(obj(u?.rawOutput).exit_code);
    const extra = { ...(output !== undefined ? { output } : {}), ...(u && typeof obj(u.rawOutput).exit_code === 'number' ? { exit_code: exit } : {}) };
    return [step({ step_index: t.index, state, step_type: 'tool', tool_name: t.name, tool_info: toolInfo(t, extra), tool_call_id: id, duration_seconds: (now() - t.at) / 1000 })];
  };
  const toolUpdate = u => {
    const id = typeof u.toolCallId === 'string' ? u.toolCallId : '';
    if (!id) return [];
    const out = [];
    let t = tools.get(id);
    if (!t) { out.push(...closeText(), ...startTool(u)); t = tools.get(id); }
    if (t.done) return out;
    if (u.args || u.rawInput) t.params = { ...t.params, ...obj(u.args ?? u.rawInput) };
    if (isQuestion(t.name, t.params) && u.status !== 'completed' && u.status !== 'failed') questions.set(id, t.params.questions);
    // A finished tool ends the message before it, like a started one: agy-cli's final text is what follows the last tool step.
    if (u.status === 'completed' || u.status === 'failed') {
      out.push(...closeText(), ...endTool(id, t, u.status === 'completed' ? 'DONE' : 'ERROR', u));
      response = '';
    }
    return out;
  };

  return {
    get conversationId() { return conversationId; },
    set conversationId(id) { conversationId = id; },
    /** The text of the agent since the last tool call (or prompt): its final message once the turn ends. */
    get response() { return response; },
    get usage() { return usage; },
    get prompts() { return prompts; },
    /** Questions of the agent or a subagent still waiting for an answer. */
    get questions() { return [...questions.values()]; },
    clearQuestions() { questions.clear(); },
    init(model, cwd, extra = {}) {
      return [{ event: 'init', conversation_id: conversationId, init: { model: model ?? '', cwd, transport: 'acp', ...extra } }];
    },
    userInput(source) {
      const out = closeText();
      response = '';
      out.push(step({ step_index: ++index, state: 'DONE', step_type: 'user_input', source }));
      return out;
    },
    update(raw) {
      const u = obj(raw);
      switch (u.sessionUpdate) {
        case 'agent_message_chunk': {
          const text = obj(u.content).type === 'text' && typeof u.content.text === 'string' ? u.content.text : '';
          if (!text) return [];
          const out = [];
          if (thought) out.push(...closeText());
          if (!message) message = { index: ++index, at: now() };
          response += text;
          out.push(step({ step_index: message.index, state: 'ACTIVE', step_type: 'agent_response', text_delta: text }));
          return out;
        }
        case 'agent_thought_chunk': {
          const text = obj(u.content).type === 'text' && typeof u.content.text === 'string' ? u.content.text : '';
          if (!text) return [];
          const out = [];
          if (message) out.push(...closeText());
          if (!thought) thought = { index: ++index, at: now() };
          out.push(step({ step_index: thought.index, state: 'ACTIVE', step_type: 'thinking', text_delta: text }));
          return out;
        }
        case 'tool_call': {
          const id = typeof u.toolCallId === 'string' ? u.toolCallId : '';
          if (!id) return [];
          if (tools.has(id)) return toolUpdate(u);
          const out = [...closeText(), ...startTool(u)];
          out.push(...toolUpdate({ ...u, args: undefined, rawInput: undefined }));
          return out;
        }
        case 'tool_call_update':
          return toolUpdate(u);
        case 'usage_update':
          return [{ event: 'context_usage', context_usage: { conversation_id: conversationId, used: num(u.used), size: num(u.size) } }];
        case 'plan':
          return [{ event: 'plan', plan: { conversation_id: conversationId, entries: Array.isArray(u.entries) ? u.entries : [] } }];
        default:
          return [];
      }
    },
    /** One `session/prompt` was answered: its usage goes on a finished agent_response step, as agy-cli reports usage per step. */
    promptDone(rawUsage, stopReason) {
      prompts++;
      const u = acpUsage(rawUsage);
      usage = addUsage(usage, u);
      const open = message;
      const out = [];
      if (thought) { out.push(step({ step_index: thought.index, state: 'DONE', step_type: 'thinking', duration_seconds: (now() - thought.at) / 1000 })); thought = null; }
      if (open) message = null;
      out.push(step({ step_index: open ? open.index : ++index, state: 'DONE', step_type: 'agent_response', ...(open ? { duration_seconds: (now() - open.at) / 1000 } : {}), ...(u ? { usage: u } : {}), ...(stopReason ? { stop_reason: stopReason } : {}) }));
      return out;
    },
    /** The end of the run: tool calls still open are closed as cancelled, then agy-cli's result event. */
    result(status, error) {
      const out = closeText();
      for (const [id, t] of tools) if (!t.done) out.push(...endTool(id, t, 'CANCELLED'));
      out.push({ event: 'result', result: { conversation_id: conversationId, status, response, ...(error ? { error } : {}), num_turns: prompts, ...(usage ? { usage } : {}) } });
      return out;
    },
  };
}

function agyCommand(program) {
  return /\.(?:mjs|cjs|js)$/i.test(program) ? { program: process.execPath, prefix: [program] } : { program, prefix: [] };
}

function killTree(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32' && child.pid) {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  } else {
    try { child.kill('SIGKILL'); } catch { /* already gone */ }
  }
}

function writeLastMessage(lastFile, text) {
  if (!lastFile || !text) return;
  try {
    mkdirSync(path.dirname(lastFile), { recursive: true });
    writeFileSync(lastFile, text, 'utf8');
  } catch { /* non-fatal */ }
}

function parseCliArgs(argv) {
  const i = argv.indexOf('--spec');
  if (i < 0 || !argv[i + 1]) throw new Error('Usage: node agy-acp-run.mjs --spec <file>');
  return JSON.parse(readFileSync(argv[i + 1], 'utf8'));
}

/** The answer option of a permission request: always allow, else allow once, else the first option. */
export function permissionChoice(options) {
  const list = Array.isArray(options) ? options.map(obj) : [];
  return list.find(o => o.kind === 'allow_always') ?? list.find(o => o.kind === 'allow_once') ?? list.find(o => typeof o.kind === 'string' && o.kind.startsWith('allow')) ?? list[0];
}

export async function runAgyAcp(spec) {
  const cwd = spec.cwd ?? process.cwd();
  const pollMs = typeof spec.pollIntervalMs === 'number' && spec.pollIntervalMs > 0 ? spec.pollIntervalMs : 1000;
  const idleGraceMs = typeof spec.idleGraceMs === 'number' && spec.idleGraceMs >= 0 ? spec.idleGraceMs : 3000;
  const timeoutMs = typeof spec.timeoutMs === 'number' && spec.timeoutMs > 0 ? spec.timeoutMs : EIGHT_HOURS;
  const liveMessages = spec.liveMessages !== false;
  const cmd = agyCommand(spec.agyProgram || 'agy');
  const acpArgs = ['acp', '--dangerously-skip-permissions', ...(spec.addDirs ?? []).flatMap(d => ['--add-dir', d]), ...(spec.acpArgs ?? [])];

  const emit = event => { process.stdout.write(JSON.stringify(event) + '\n'); };
  const emitAll = events => { for (const e of events) emit(e); };
  const tr = createAcpTranslator();

  let child;
  let finished = false;
  let stopping = false;
  let seq = 0;
  const pending = new Map();
  let sessionId = null;
  let canClose = false;
  let replaying = false;
  let early = [];
  let outstanding = 0;
  let answers = 0;
  let graceTimer = null;
  let pollTimer = null;
  let limitTimer = null;
  let stderrTail = '';
  let finishResolve;
  const done = new Promise(resolve => { finishResolve = resolve; });

  const clearTimers = () => {
    if (graceTimer) { clearTimeout(graceTimer); graceTimer = null; }
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    if (limitTimer) { clearTimeout(limitTimer); limitTimer = null; }
  };
  const write = msg => {
    if (!child || !child.stdin.writable) throw new Error('agy acp is not writable.');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
  };
  const rpc = (method, params, ms = 120000) => {
    const id = ++seq;
    return new Promise((resolve, reject) => {
      const timer = ms > 0 ? setTimeout(() => { pending.delete(id); reject(new Error(`agy acp ${method} timed out.`)); }, ms) : null;
      pending.set(id, { resolve, reject, timer });
      try { write({ id, method, params }); } catch (err) { if (timer) clearTimeout(timer); pending.delete(id); reject(err); }
    });
  };
  const rejectAll = error => {
    for (const entry of pending.values()) { if (entry.timer) clearTimeout(entry.timer); entry.reject(error); }
    pending.clear();
  };

  /** Ends the session and agy: `session/close` stops its subagents and background tasks, then stdin closes and agy exits. */
  const stopChild = async () => {
    const c = child;
    if (!c || c.exitCode !== null) return;
    const closed = new Promise(resolve => c.once('close', resolve));
    if (sessionId && canClose) { try { await rpc('session/close', { sessionId }, 5000); } catch { /* best effort */ } }
    try { c.stdin.end(); } catch { /* ignore */ }
    await Promise.race([closed, new Promise(resolve => setTimeout(resolve, 8000))]);
    killTree(c);
  };

  const finalize = async (status, error) => {
    if (finished) return;
    finished = true;
    stopping = true;
    clearTimers();
    if (outstanding && sessionId) { try { write({ method: 'session/cancel', params: { sessionId } }); } catch { /* ignore */ } }
    emitAll(tr.result(status, error));
    if (error) process.stderr.write(error.endsWith('\n') ? error : `${error}\n`);
    if (status === 'SUCCESS') writeLastMessage(spec.lastFile, tr.response.trim());
    await stopChild();
    rejectAll(new Error(error || 'agy-acp-run finished'));
    finishResolve(status === 'SUCCESS' ? 0 : 1);
  };

  const sendPrompt = (text, source, messages) => {
    if (finished || !sessionId) return;
    if (graceTimer) { clearTimeout(graceTimer); graceTimer = null; }
    emitAll(tr.userInput(source));
    outstanding++;
    const sent = rpc('session/prompt', { sessionId, prompt: [{ type: 'text', text }] }, 0);
    if (messages?.length) recordDelivered(cwd, messages, source === 'steer' ? 'steer' : 'turn');
    sent.then(res => onPromptDone(res), err => {
      outstanding--;
      if (!finished) void finalize('ERROR', err instanceof Error ? err.message : String(err));
    });
  };

  const claim = () => (liveMessages ? claimWaitingInbox(cwd) : []);

  const onPromptDone = res => {
    outstanding--;
    if (finished) return;
    const r = obj(res);
    emitAll(tr.promptDone(r.usage, r.stopReason));
    if (r.stopReason === 'refusal') { void finalize('ERROR', 'agy refused the prompt (stop reason: refusal).'); return; }
    if (r.stopReason === 'cancelled' && !outstanding) { void finalize('ERROR', 'agy cancelled the turn.'); return; }
    if (outstanding) return;
    afterTurn();
  };

  const afterTurn = () => {
    if (finished || outstanding) return;
    const asked = tr.questions;
    if (asked.length && answers < MAX_ANSWERS) {
      answers++;
      tr.clearQuestions();
      sendPrompt(`${NO_PERSON}\n\nThe question(s) waiting: ${JSON.stringify(asked)}`, 'answer');
      return;
    }
    const late = claim();
    if (late.length) { sendPrompt(frameMessages(late), 'turn', late); return; }
    if (graceTimer) clearTimeout(graceTimer);
    graceTimer = setTimeout(() => {
      graceTimer = null;
      if (finished || outstanding) return;
      const last = claim();
      if (last.length) { sendPrompt(frameMessages(last), 'turn', last); return; }
      void finalize('SUCCESS');
    }, idleGraceMs);
  };

  const pollInbox = () => {
    if (finished || !sessionId) return;
    if (!outstanding && !graceTimer) return;
    const claimed = claim();
    if (!claimed.length) return;
    sendPrompt(frameMessages(claimed), outstanding ? 'steer' : 'turn', claimed);
  };

  const onRequest = msg => {
    const p = obj(msg.params);
    if (msg.method === 'session/request_permission') {
      const choice = permissionChoice(p.options);
      const tool = obj(p.toolCall);
      if (!finished) emit({ event: 'permission', permission: { conversation_id: tr.conversationId, tool_call_id: tool.toolCallId, tool_name: tool.name ?? tool.title, option: choice?.optionId ?? null } });
      try { write({ id: msg.id, result: choice ? { outcome: { outcome: 'selected', optionId: choice.optionId } } : { outcome: { outcome: 'cancelled' } } }); } catch { /* ignore */ }
      return;
    }
    if (!finished) emit({ event: 'client_request', client_request: { conversation_id: tr.conversationId, method: msg.method } });
    try { write({ id: msg.id, error: { code: -32601, message: `${msg.method} is not supported by this client. ${NO_PERSON}` } }); } catch { /* ignore */ }
  };

  const handle = msg => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.id !== undefined && msg.id !== null && !msg.method) {
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      if (entry.timer) clearTimeout(entry.timer);
      if (msg.error) {
        const e = obj(msg.error);
        const data = e.data === undefined ? '' : ` ${typeof e.data === 'string' ? e.data : JSON.stringify(e.data)}`;
        const err = new Error(`${e.message ?? 'agy acp error'}${data}`);
        err.code = e.code;
        entry.reject(err);
      } else entry.resolve(msg.result);
      return;
    }
    if (msg.id !== undefined && msg.id !== null && typeof msg.method === 'string') { onRequest(msg); return; }
    if (msg.method === 'session/update') {
      const p = obj(msg.params);
      if (finished || replaying || (sessionId && p.sessionId && p.sessionId !== sessionId)) return;
      // Updates before the init event (the context report after session/new) wait for it: the log starts with init.
      if (early) early.push(p.update); else emitAll(tr.update(p.update));
    }
  };

  const onSignal = sig => {
    stopping = true;
    clearTimers();
    if (child && sessionId) { try { write({ method: 'session/cancel', params: { sessionId } }); } catch { /* ignore */ } }
    killTree(child);
    process.exit(sig === 'SIGINT' ? 130 : 143);
  };
  process.on('SIGINT', () => onSignal('SIGINT'));
  process.on('SIGTERM', () => onSignal('SIGTERM'));
  process.on('SIGHUP', () => onSignal('SIGHUP'));
  process.on('exit', () => killTree(child));

  child = spawn(cmd.program, [...cmd.prefix, ...acpArgs], { cwd, env: process.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let buf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { stderrTail = `${stderrTail}\n${line}`.slice(-4000); continue; }
      handle(msg);
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderrTail = (stderrTail + chunk).slice(-4000); process.stderr.write(chunk); });
  child.stdin.on('error', () => { /* agy went away; the close handler reports it */ });
  child.on('error', err => { if (!stopping) void finalize('ERROR', `Failed to start agy acp: ${err.message}`); });
  child.on('close', code => {
    if (buf.trim()) { try { handle(JSON.parse(buf.trim())); } catch { /* ignore */ } buf = ''; }
    if (!stopping && !finished) {
      const last = stderrTail.trim().split('\n').at(-1);
      void finalize('ERROR', `agy acp exited unexpectedly (code ${code ?? 'unknown'})${last ? `: ${last}` : ''}`);
    }
  });

  try {
    const init = obj(await rpc('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'alba', version: '1' },
    }));
    const caps = obj(init.agentCapabilities);
    const sessionCaps = obj(caps.sessionCapabilities);
    canClose = !!sessionCaps.close;
    let session;
    if (spec.resume) {
      const params = { sessionId: spec.resume, cwd, mcpServers: [] };
      if (sessionCaps.resume) { try { session = obj(await rpc('session/resume', params)); } catch { session = undefined; } }
      if (!session) {
        if (!caps.loadSession && !sessionCaps.load) throw new Error(`agy acp cannot resume conversation ${spec.resume}: the server offers neither session/resume nor session/load.`);
        replaying = true;
        try { session = obj(await rpc('session/load', params, 600000)); } catch (err) {
          throw new Error(`agy acp could not resume conversation ${spec.resume}: ${err instanceof Error ? err.message : String(err)}`);
        } finally { replaying = false; }
      }
      sessionId = spec.resume;
    } else {
      session = obj(await rpc('session/new', { cwd, mcpServers: [] }));
      sessionId = typeof session.sessionId === 'string' ? session.sessionId : null;
      if (!sessionId) throw new Error('agy acp returned no session id.');
    }
    tr.conversationId = sessionId;
    const models = obj(session.models);
    let model = typeof models.currentModelId === 'string' ? models.currentModelId : undefined;
    if (spec.model && spec.model !== model) {
      try { await rpc('session/set_model', { sessionId, modelId: spec.model }); } catch (err) {
        throw new Error(`invalid model selection (agy acp session/set_model "${spec.model}"): ${err instanceof Error ? err.message : String(err)}`);
      }
      model = spec.model;
    }
    const agent = obj(init.agentInfo);
    emitAll(tr.init(model, cwd, { ...(typeof agent.version === 'string' ? { agy_version: agent.version } : {}), ...(spec.resume ? { resumed: true } : {}) }));
    const held = early;
    early = null;
    for (const u of held) emitAll(tr.update(u));
    limitTimer = setTimeout(() => { void finalize('ERROR', `agy-acp: the run went past its time limit of ${Math.round(timeoutMs / 60000)} minutes.`); }, timeoutMs);
    if (liveMessages) pollTimer = setInterval(pollInbox, pollMs);
    sendPrompt(PROMPT(spec.promptFile), 'prompt');
  } catch (err) {
    await finalize('ERROR', err instanceof Error ? err.message : String(err));
  }

  const code = await done;
  await new Promise(resolve => process.stdout.write('', () => resolve()));
  return code;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const code = await runAgyAcp(parseCliArgs(process.argv.slice(2)));
    process.exit(code);
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
}
