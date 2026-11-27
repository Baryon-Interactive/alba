// Fake `agy acp` for test/agy-acp.test.ts: the Agent Client Protocol stdio server of the Antigravity CLI as seen with agy 1.5.18
// (agy's own `name`/`args` on tool calls, `usage_update` context reports, prompt usage with `cachedReadTokens`, a second
// `session/prompt` ending the running one with `end_turn`, questions ending the turn with a pending `ask_question` call).
import { appendFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
const mode = process.env.FAKE_ACP_MODE ?? 'ok';
const logFile = process.env.FAKE_ACP_LOG;
const pidFile = process.env.FAKE_ACP_PID;
const noResume = process.env.FAKE_ACP_NO_RESUME === '1';

if (pidFile) writeFileSync(pidFile, String(process.pid), 'utf8');
const record = entry => { if (logFile) appendFileSync(logFile, JSON.stringify(entry) + '\n', 'utf8'); };
const send = msg => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
const update = (sessionId, u) => send({ method: 'session/update', params: { sessionId, update: u } });
const sleep = ms => new Promise(r => setTimeout(r, ms));

record({ event: 'spawn', pid: process.pid, args, cwd: process.cwd() });

const SESSION = 'acp-session-1';
const models = { availableModels: [{ modelId: 'gemini-fake-low', name: 'Fake Low' }, { modelId: 'gemini-fake-high', name: 'Fake High' }], currentModelId: 'gemini-fake-high' };
const modes = { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }, { id: 'accept-edits', name: 'Accept edits' }] };
let model = models.currentModelId;
let reqSeq = 0;
const waitingClient = new Map();
const prompts = [];
let wake = () => {};

const reportBlock = summary => `${summary}\n\n--- alba-report ---\n${JSON.stringify({ status: 'ready', summary, evidence: [], commits: [] })}\n--- end ---`;
const usage = n => ({ inputTokens: 100 * n, outputTokens: 20 * n, cachedReadTokens: 50 * n, cachedWriteTokens: 0, thoughtTokens: 5 * n, totalTokens: 170 * n });

/** A request from the agent to the client; resolves with the client's answer. */
function ask(method, params) {
  const id = String(++reqSeq);
  return new Promise(resolve => { waitingClient.set(id, resolve); send({ id, method, params }); });
}

async function toolWrite(sid) {
  const id = 'call_write_1';
  const call = { toolCallId: id, name: 'write_file', args: { Path: 'out.txt', Content: 'hi' }, kind: 'edit', title: 'File out.txt', rawInput: { Path: 'out.txt', Content: 'hi' } };
  update(sid, { sessionUpdate: 'tool_call', ...call, status: 'in_progress' });
  update(sid, { sessionUpdate: 'tool_call_update', ...call, status: 'pending' });
  const answer = await ask('session/request_permission', { sessionId: sid, toolCall: { sessionUpdate: 'tool_call', ...call, status: 'pending' }, options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }] });
  record({ event: 'permission-answer', answer });
  const allowed = answer?.outcome?.optionId === 'allow';
  update(sid, { sessionUpdate: 'tool_call_update', ...call, status: allowed ? 'completed' : 'failed', rawOutput: {}, content: [{ type: 'diff', path: 'out.txt', newText: 'hi' }] });
}

function toolCommand(sid, id, command, finish = true) {
  const call = { toolCallId: id, name: 'run_command', args: { CommandLine: command }, kind: 'execute', title: command, rawInput: { CommandLine: command } };
  update(sid, { sessionUpdate: 'tool_call', ...call, status: 'in_progress' });
  if (finish) update(sid, { sessionUpdate: 'tool_call_update', ...call, status: 'completed', rawOutput: { output: 'Command output:\nok\n', exit_code: 0 } });
  return call;
}

async function onPrompt(req) {
  const sid = req.params.sessionId;
  const text = (req.params.prompt ?? []).map(p => p.text ?? '').join('\n');
  prompts.push({ id: req.id, text });
  wake();
  const n = prompts.length;
  if (mode === 'error') {
    update(sid, { sessionUpdate: 'usage_update', used: 1000, size: 1048576 });
    send({ id: req.id, error: { code: -32603, message: 'You have exhausted your capacity on this model. Your quota will reset after 5h.' } });
    return;
  }
  if (mode === 'hang') {
    toolCommand(sid, 'call_hang', 'sleep forever', false);
    return;
  }
  if (mode === 'steer') {
    if (n === 1) {
      const call = toolCommand(sid, 'call_long', 'long build', false);
      // Wait for the steering prompt: agy then ends this prompt at once and goes on under the new one.
      await new Promise(resolve => { wake = () => { if (prompts.length > 1) resolve(); }; setTimeout(resolve, 15000); });
      send({ id: req.id, result: { stopReason: 'end_turn', usage: usage(1) } });
      const steer = prompts[1];
      if (!steer) return;
      update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Understood, noted.' } });
      update(sid, { sessionUpdate: 'tool_call_update', ...call, status: 'completed', rawOutput: { output: 'built\n', exit_code: 0 } });
      const said = /\] *\n([^\n]+)/.exec(steer.text)?.[1] ?? '';
      update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reportBlock(`Steered turn done: ${said}`) } });
      update(sid, { sessionUpdate: 'usage_update', used: 3000, size: 1048576 });
      send({ id: steer.id, result: { stopReason: 'end_turn', usage: usage(2) } });
    }
    return;
  }
  if (mode === 'question') {
    if (n === 1) {
      const q = { questions: [{ is_multi_select: false, options: ['(Recommended) red', 'blue'], question: 'Which color?' }] };
      update(sid, { sessionUpdate: 'tool_call', toolCallId: 'sub-1:call_q', name: 'ask_question', args: q, kind: 'other', title: 'Run ask_question', rawInput: q, status: 'pending' });
      update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\nWhich color?\n- [1] (Recommended) red\n- [2] blue\n' } });
      send({ id: req.id, result: { stopReason: 'end_turn', usage: usage(1) } });
      return;
    }
    update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 'sub-1:call_q', name: 'ask_question', status: 'completed', rawOutput: { output: text.slice(0, 40) } });
    update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reportBlock(/No person is available/.test(text) ? 'Chose red myself.' : 'No answer.') } });
    send({ id: req.id, result: { stopReason: 'end_turn', usage: usage(1) } });
    return;
  }
  // ok / resume: a thought, a file write that asks for permission, a command, then the report.
  update(sid, { sessionUpdate: 'usage_update', used: 0, size: 1048576 });
  update(sid, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Planning the change.' } });
  update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Writing the file.' } });
  await toolWrite(sid);
  toolCommand(sid, 'call_cmd_1', 'git status');
  update(sid, { sessionUpdate: 'usage_update', used: 2000, size: 1048576 });
  const report = reportBlock(`Done with model ${model}, prompt ${n}.`);
  update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: report.slice(0, 20) } });
  update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: report.slice(20) } });
  await sleep(10);
  send({ id: req.id, result: { stopReason: 'end_turn', usage: usage(1) } });
}

// agy exits when the client closes its stdin.
createInterface({ input: process.stdin }).on('close', () => process.exit(0)).on('line', line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  record(msg);
  if (msg.id !== undefined && !msg.method) {
    const resolve = waitingClient.get(String(msg.id));
    waitingClient.delete(String(msg.id));
    resolve?.(msg.result ?? { error: msg.error });
    return;
  }
  const sessionCapabilities = { close: {}, load: {}, ...(noResume ? {} : { resume: {} }) };
  switch (msg.method) {
    case 'initialize':
      send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities }, agentInfo: { name: 'Fake ACP', version: '1.5.18' }, authMethods: [] } });
      return;
    case 'session/new':
      send({ id: msg.id, result: { sessionId: SESSION, models, modes } });
      update(SESSION, { sessionUpdate: 'usage_update', used: 0, size: 1048576 });
      return;
    case 'session/resume':
      if (msg.params.sessionId !== SESSION) { send({ id: msg.id, error: { code: -32603, message: `Failed to read session ${msg.params.sessionId}; retry, or load it with session/load` } }); return; }
      send({ id: msg.id, result: { sessionId: SESSION, models, modes } });
      return;
    case 'session/load':
      if (msg.params.sessionId !== SESSION) { send({ id: msg.id, error: { code: -32002, message: `Session not found: ${msg.params.sessionId}` } }); return; }
      // History replay before the reply: the client must not take it for new work.
      update(SESSION, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'old prompt' } });
      update(SESSION, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'REPLAYED old answer' } });
      send({ id: msg.id, result: { models, modes } });
      return;
    case 'session/set_model':
      if (!models.availableModels.some(m => m.modelId === msg.params.modelId)) { send({ id: msg.id, error: { code: -32602, message: `Unknown model ID: ${msg.params.modelId}` } }); return; }
      model = msg.params.modelId;
      send({ id: msg.id, result: {} });
      return;
    case 'session/prompt':
      void onPrompt(msg);
      return;
    case 'session/cancel':
      for (const p of prompts) send({ id: p.id, result: { stopReason: 'cancelled' } });
      return;
    case 'session/close':
      send({ id: msg.id, result: {} });
      return;
    default:
      if (msg.id !== undefined) send({ id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } });
  }
});
