import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { appendInbox, readDelivered } from '../src/run/inbox.ts';
import { applyFinish, findFinishes } from '../src/run/finish.ts';
import { descendantPids, processSnapshotAsync } from '../src/run/kill-tree.ts';
import { startRun } from '../src/run/launch.ts';
import { TranscriptFold } from '../src/run/transcript.ts';
import { mountsFor } from '../src/skills/mount.ts';
import { systemProbes } from '../src/tick/gather.ts';
import { agyAcp, parseAgyAcpFlags } from '../src/workers/adapters/agy-acp.ts';
import { NO_PERSON, createAcpTranslator, permissionChoice } from '../src/workers/adapters/agy-acp-run.mjs';
import { agyFailureKind, agyLine } from '../src/workers/adapters/agy-protocol.ts';
import { parseStreamLog } from '../src/workers/adapters/stream.ts';
import { sayDeliveryMode, validateWorkers } from '../src/workers/config.ts';
import { tempOrders } from './helpers.ts';
import { validateProject } from './state-helper.ts';

const fakeAcp = path.join(import.meta.dirname, 'fixtures', 'fake-agy-acp.mjs');
const runnerPath = path.resolve(import.meta.dirname, '..', 'src', 'workers', 'adapters', 'agy-acp-run.mjs');
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, '-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8', windowsHide: true, stdio: 'pipe' });
const lines = (text: string) => text.trim().split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l));

async function waitUntil(check: () => boolean, timeoutMs = 15000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise(r => setTimeout(r, 30));
  }
  assert.fail(`Timed out waiting for ${label}`);
}

function setup(mode: string, extraWorker: Record<string, unknown> = {}) {
  const { orders, dir } = tempOrders();
  const root = path.join(dir, 'repo');
  mkdirSync(root);
  git(root, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(root, 'README.md'), 'Demo repo\n');
  git(root, 'add', '.');
  git(root, 'commit', '-q', '-m', 'init');
  const workOrders = path.join(dir, 'orders');
  mkdirSync(workOrders);
  writeFileSync(path.join(workOrders, 'T1-demo.md'), '# T1\nBuild and test.\n');
  const rpcLog = path.join(dir, 'fake-acp.jsonl');
  const pidFile = path.join(dir, 'fake-acp.pid');
  const project = validateProject({
    id: 'demo', name: 'Demo', root, work_orders: workOrders, state_dir: path.join(dir, 'state'),
    dispatch: { base_ref: 'main', worktree_parent: path.join(dir, 'trees') },
  }, path.join(dir, 'alba.yaml'));
  const workers = validateWorkers({
    workers: [{
      id: 'agy-live', engine: 'agy-acp', model: 'gemini-fake-low', ...extraWorker,
      launch: { program: fakeAcp, args: ['--dangerously-skip-permissions', '--output-format', 'stream-json'], env: { FAKE_ACP_MODE: mode, FAKE_ACP_LOG: rpcLog, FAKE_ACP_PID: pidFile } },
    }],
  }, path.join(dir, 'workers.yaml'));
  orders.add({ tag: 'T1', title: 'Demo', kind: 'sim' });
  orders.act('T1', 'queue');
  return { orders, dir, project, workers, rpcLog, pidFile };
}

/** Runs the driver directly with a spec, as Alba's launch does, and collects its output. */
async function runDriver(dir: string, spec: Record<string, unknown>, env: Record<string, string>) {
  const wt = path.join(dir, 'wt');
  mkdirSync(wt, { recursive: true });
  const promptFile = path.join(dir, 'T9.prompt.md');
  writeFileSync(promptFile, 'Do work.\n', 'utf8');
  const specFile = path.join(dir, 'spec.json');
  const lastFile = path.join(dir, 'last.txt');
  writeFileSync(specFile, JSON.stringify({ agyProgram: fakeAcp, cwd: wt, promptFile, lastFile, addDirs: [dir], idleGraceMs: 50, pollIntervalMs: 50, ...spec }), 'utf8');
  const result = await new Promise<{ code: number; stdout: string; stderr: string }>(resolve => {
    const child = spawn(process.execPath, [runnerPath, '--spec', specFile], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    child.on('close', code => resolve({ code: code ?? -1, stdout, stderr }));
  });
  return { ...result, wt, lastFile, promptFile };
}

test('agy-acp config: maps agy-cli template flags, refuses others, steers live messages and mounts skills like agy-cli', () => {
  const parsed = parseAgyAcpFlags(['-p', 'Read {prompt_file}', '--output-format', 'stream-json', '--dangerously-skip-permissions', '--print-timeout', '8h', '--model', 'gemini-x', '--add-dir', 'extra', '--agent=reviewer', '--sandbox', '--conversation', '{session_id}']);
  assert.deepEqual(parsed, { model: 'gemini-x', addDirs: ['extra'], acpArgs: ['--agent', 'reviewer', '--sandbox'] });
  assert.equal(parseAgyAcpFlags(['--model', '{model}']).model, undefined);
  assert.throws(() => validateWorkers({ workers: [{ id: 'bad', engine: 'agy-acp', launch: { program: 'agy', args: ['--effort', 'high'] } }] }, 'workers.yaml'), /cannot map flag "--effort"/);
  assert.throws(() => parseAgyAcpFlags(['--model']), /requires a value/);
  const { workers } = validateWorkers({ workers: [{ id: 'ok', engine: 'agy-acp', launch: { program: 'agy', args: [] } }] }, 'workers.yaml');
  assert.equal(workers[0].live_messages, true);
  assert.equal(sayDeliveryMode(workers[0]), 'steer');
  assert.equal(sayDeliveryMode(undefined, 'agy-acp'), 'steer');
  assert.deepEqual(mountsFor(workers[0]), ['.agents/skills']);
  assert.equal(agyAcp.verifierArgs, undefined, 'no read-only launch for agy-acp');
});

test('agy-acp translation: ACP updates become agy-cli stream-json that the agy parsers read unchanged', () => {
  let clock = 0;
  const tr = createAcpTranslator({ now: () => (clock += 500), conversationId: 's-1' });
  const out: Record<string, unknown>[] = [...tr.init('gemini-fake', '/w'), ...tr.userInput('prompt')];
  out.push(...tr.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Thinking.' } }));
  out.push(...tr.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Running it.' } }));
  const cmd = { toolCallId: 'c1', name: 'run_command', args: { CommandLine: 'git status' }, kind: 'execute', title: 'git status' };
  out.push(...tr.update({ sessionUpdate: 'tool_call', ...cmd, status: 'in_progress' }));
  out.push(...tr.update({ sessionUpdate: 'tool_call_update', ...cmd, status: 'completed', rawOutput: { output: 'clean\n', exit_code: 0 } }));
  const edit = { toolCallId: 'c2', name: 'write_file', args: { Path: 'a.txt', Content: 'x' }, kind: 'edit' };
  out.push(...tr.update({ sessionUpdate: 'tool_call', ...edit, status: 'in_progress' }));
  out.push(...tr.update({ sessionUpdate: 'tool_call_update', ...edit, status: 'failed', content: [{ type: 'content', content: { type: 'text', text: 'denied' } }] }));
  out.push(...tr.update({ sessionUpdate: 'usage_update', used: 1234, size: 1048576 }));
  const report = 'All done.\n--- alba-report ---\n{"status":"ready","summary":"ok","evidence":[],"commits":[]}\n--- end ---';
  out.push(...tr.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: report } }));
  out.push(...tr.promptDone({ inputTokens: 100, cachedReadTokens: 40, outputTokens: 10, thoughtTokens: 3, totalTokens: 150 }, 'end_turn'));
  out.push(...tr.result('SUCCESS'));
  const text = out.map(e => JSON.stringify(e)).join('\n') + '\n';

  // Every line is an agy event to the shared parser; the extra events are 'other'.
  assert.ok(out.every(e => agyLine(JSON.stringify(e))));
  const stream = parseStreamLog(text);
  assert.equal(stream.sessionId, 's-1');
  assert.equal(stream.ended, true);
  assert.equal(stream.finalText, report);
  assert.deepEqual(stream.usage, { input: 140, output: 10, cached: 40 });
  const usage = agyAcp.usage(text);
  assert.equal(usage?.source, 'agy-json');
  assert.equal(usage?.total_tokens, 150);
  assert.equal(usage?.input_tokens, 140);
  assert.equal(usage?.reasoning_tokens, 3);

  const fold = new TranscriptFold();
  fold.push(text, '2026-02-10T10:00:00.000Z');
  const kinds = fold.entries().map(e => `${e.kind}:${e.state ?? ''}`);
  assert.ok(kinds.includes('reasoning:done'), kinds.join(','));
  assert.ok(kinds.includes('command:done'), kinds.join(','));
  assert.ok(kinds.includes('edit:failed'), kinds.join(','));
  assert.ok(kinds.filter(k => k.startsWith('message')).length >= 2, kinds.join(','));

  assert.deepEqual(permissionChoice([{ optionId: 'deny', kind: 'reject_once' }, { optionId: 'allow', kind: 'allow_once' }, { optionId: 'always', kind: 'allow_always' }])?.optionId, 'always');
  assert.equal(permissionChoice([{ optionId: 'a', kind: 'reject_once' }])?.optionId, 'a');
});

test('agy-acp: new session, model, permission auto-approved, tool steps and the report through Alba', async () => {
  const ctx = setup('ok');
  startRun({ ...ctx, probes: systemProbes }, 'T1', 'agy-live');
  const run = ctx.orders.get('T1').runs[0];
  await waitUntil(() => !systemProbes.isAlive(run.pid!), 20000, 'agy-acp exit');

  const calls = lines(readFileSync(ctx.rpcLog, 'utf8'));
  const spawned = calls.find(c => c.event === 'spawn');
  assert.equal(spawned.args[0], 'acp');
  assert.ok(spawned.args.includes('--dangerously-skip-permissions'));
  const promptDir = path.dirname(run.prompt_file!).replace(/\\/g, '/');
  assert.equal(spawned.args[spawned.args.indexOf('--add-dir') + 1], promptDir);
  assert.equal(path.resolve(spawned.cwd), path.resolve(ctx.orders.get('T1').order.worktree!));
  assert.equal(calls.find(c => c.method === 'session/new').params.cwd, ctx.orders.get('T1').order.worktree);
  assert.deepEqual(calls.find(c => c.method === 'session/set_model').params, { sessionId: 'acp-session-1', modelId: 'gemini-fake-low' });
  assert.match(calls.find(c => c.method === 'session/prompt').params.prompt[0].text, /^Read the UTF-8 file .*\.prompt\.md in full and follow it exactly\.$/);
  assert.equal(calls.find(c => c.event === 'permission-answer').answer.outcome.optionId, 'allow');
  assert.ok(calls.some(c => c.method === 'session/close'), 'closed the session at the end');

  const events = lines(readFileSync(run.events_file!, 'utf8'));
  assert.equal(events[0].event, 'init');
  assert.equal(events[0].init.model, 'gemini-fake-low');
  const write = events.filter(e => e.step_update?.tool_name === 'write_file').map(e => e.step_update.state);
  assert.deepEqual(write, ['ACTIVE', 'DONE']);
  assert.ok(events.some(e => e.event === 'permission' && e.permission.option === 'allow'));
  assert.ok(events.some(e => e.event === 'context_usage' && e.context_usage.used === 2000));
  const result = events.at(-1);
  assert.equal(result.event, 'result');
  assert.equal(result.result.status, 'SUCCESS');
  assert.match(result.result.response, /--- alba-report ---/);
  assert.deepEqual(result.result.usage, { input_tokens: 150, output_tokens: 20, thinking_tokens: 5, cache_read_tokens: 50, total_tokens: 170 });

  const [fin] = findFinishes(ctx.project, ctx.orders, systemProbes, ctx.workers);
  assert.equal(fin.outcome, 'completed');
  assert.equal(fin.session, 'acp-session-1');
  assert.equal(fin.report?.summary, 'Done with model gemini-fake-low, prompt 1.');
  assert.equal(fin.usage?.source, 'agy-json');
  assert.equal(fin.usage?.total_tokens, 170);
  assert.match(readFileSync(run.last_file!, 'utf8'), /Done with model gemini-fake-low/);

  // Resume: the next run continues the saved session with session/resume (no history replay).
  applyFinish(ctx.orders, fin, ctx.project);
  ctx.orders.report('T1', { status: 'waiting', summary: 'Need confirmation', question: 'Proceed?', evidence: [], commits: [] });
  ctx.orders.act('T1', 'answer', { note: 'Yes, proceed.' });
  startRun({ ...ctx, probes: systemProbes }, 'T1', 'agy-live');
  const r2 = ctx.orders.get('T1').runs[1];
  await waitUntil(() => !systemProbes.isAlive(r2.pid!), 20000, 'second run exit');
  const calls2 = lines(readFileSync(ctx.rpcLog, 'utf8'));
  const resumed = calls2.filter(c => c.method === 'session/resume');
  assert.equal(resumed.length, 1);
  assert.equal(resumed[0].params.sessionId, 'acp-session-1');
  assert.equal(calls2.filter(c => c.method === 'session/new').length, 1, 'no new session on resume');
  const events2 = lines(readFileSync(r2.events_file!, 'utf8'));
  assert.equal(events2[0].init.resumed, true);
  assert.equal(events2.at(-1).result.status, 'SUCCESS');
});

test('agy-acp: resume falls back to session/load and drops the replayed history; an unknown session is a lost session', async () => {
  const { dir } = tempOrders();
  const log = path.join(dir, 'acp.jsonl');
  const loaded = await runDriver(dir, { resume: 'acp-session-1', model: 'gemini-fake-low' }, { FAKE_ACP_MODE: 'ok', FAKE_ACP_LOG: log, FAKE_ACP_NO_RESUME: '1' });
  assert.equal(loaded.code, 0, loaded.stderr);
  const calls = lines(readFileSync(log, 'utf8'));
  assert.equal(calls.filter(c => c.method === 'session/resume').length, 0, 'resume is not offered');
  assert.equal(calls.find(c => c.method === 'session/load').params.sessionId, 'acp-session-1');
  assert.doesNotMatch(loaded.stdout, /REPLAYED/);
  assert.equal(parseStreamLog(loaded.stdout).sessionId, 'acp-session-1');
  assert.match(parseStreamLog(loaded.stdout).finalText, /Done with model gemini-fake-low, prompt 1\./);

  const lost = await runDriver(dir, { resume: 'gone-session' }, { FAKE_ACP_MODE: 'ok' });
  assert.notEqual(lost.code, 0);
  const result = lines(lost.stdout).at(-1);
  assert.equal(result.result.status, 'ERROR');
  assert.match(result.result.error, /could not resume conversation gone-session: Session not found/);
});

test('agy-acp: a live message reaches the running turn as another session/prompt (steer)', async () => {
  const ctx = setup('steer');
  startRun({ ...ctx, probes: systemProbes }, 'T1', 'agy-live');
  const run = ctx.orders.get('T1').runs[0];
  const wt = ctx.orders.get('T1').order.worktree!;
  await waitUntil(() => existsSync(ctx.rpcLog) && readFileSync(ctx.rpcLog, 'utf8').includes('"session/prompt"'), 15000, 'first prompt');
  appendInbox(wt, { id: 'm-steer-1', at: '2026-01-02T00:00:05Z', author: 'lead', text: 'Use layout B.' });
  await waitUntil(() => !systemProbes.isAlive(run.pid!), 20000, 'agy-acp exit');

  const prompts = lines(readFileSync(ctx.rpcLog, 'utf8')).filter(c => c.method === 'session/prompt');
  assert.equal(prompts.length, 2);
  assert.match(prompts[1].params.prompt[0].text, /\[alba message id=m-steer-1 from=lead.*\]\nUse layout B\./s);
  assert.equal(readDelivered(wt).get('m-steer-1')?.via, 'steer');
  const events = lines(readFileSync(run.events_file!, 'utf8'));
  assert.deepEqual(events.filter(e => e.step_update?.step_type === 'user_input').map(e => e.step_update.source), ['prompt', 'steer']);
  assert.equal(events.at(-1).result.num_turns, 2);
  const [fin] = findFinishes(ctx.project, ctx.orders, systemProbes, ctx.workers);
  assert.equal(fin.outcome, 'completed');
  assert.equal(fin.report?.summary, 'Steered turn done: Use layout B.');
  assert.equal(fin.usage?.total_tokens, 510);
});

test('agy-acp: a question of a subagent is answered with the no-person reply instead of hanging', async () => {
  const { dir } = tempOrders();
  const log = path.join(dir, 'acp.jsonl');
  const r = await runDriver(dir, {}, { FAKE_ACP_MODE: 'question', FAKE_ACP_LOG: log });
  assert.equal(r.code, 0, r.stderr);
  const prompts = lines(readFileSync(log, 'utf8')).filter(c => c.method === 'session/prompt');
  assert.equal(prompts.length, 2);
  assert.ok(prompts[1].params.prompt[0].text.startsWith(NO_PERSON));
  assert.match(prompts[1].params.prompt[0].text, /Which color\?/);
  const stream = parseStreamLog(r.stdout);
  assert.match(stream.finalText, /Chose red myself\./);
  assert.match(readFileSync(r.lastFile, 'utf8'), /Chose red myself\./);
});

test('agy-acp: a failed prompt ends with an agy ERROR result that the agy failure classifier reads', async () => {
  const { dir } = tempOrders();
  const r = await runDriver(dir, {}, { FAKE_ACP_MODE: 'error' });
  assert.notEqual(r.code, 0);
  const result = lines(r.stdout).at(-1);
  assert.equal(result.event, 'result');
  assert.equal(result.result.status, 'ERROR');
  assert.match(result.result.error, /exhausted your capacity/);
  assert.match(r.stderr, /exhausted your capacity/);
  assert.equal(agyFailureKind(result.result.error), 'quota');
  assert.equal(agyAcp.failure?.(r.stderr)?.kind, 'quota');
  assert.equal(existsSync(r.lastFile), false, 'no final message for a failed run');

  const model = await runDriver(dir, { model: 'no-such-model' }, { FAKE_ACP_MODE: 'ok' });
  assert.notEqual(model.code, 0);
  assert.equal(agyFailureKind(lines(model.stdout).at(-1).result.error), 'model');
});

test('agy-acp: stopping the run from Alba leaves no agy process behind', async () => {
  const ctx = setup('hang');
  startRun({ ...ctx, probes: systemProbes }, 'T1', 'agy-live');
  const run = ctx.orders.get('T1').runs[0];
  let acpPid = 0;
  try {
    await waitUntil(() => existsSync(ctx.pidFile), 15000, 'fake agy pid');
    acpPid = Number(readFileSync(ctx.pidFile, 'utf8').trim());
    assert.equal(systemProbes.isAlive(acpPid), true);
    systemProbes.kill!(run.pid!, run.process_started_at, run.started);
    await waitUntil(() => !systemProbes.isAlive(run.pid!) && !systemProbes.isAlive(acpPid), 30000, 'driver and agy exited');
  } finally {
    const pids = new Set<number>();
    if (run.pid && systemProbes.isAlive(run.pid)) {
      try { for (const pid of descendantPids(await processSnapshotAsync(), run.pid)) pids.add(pid); } catch { /* best effort */ }
      pids.add(run.pid);
    }
    if (acpPid > 0) pids.add(acpPid);
    for (const pid of pids) if (systemProbes.isAlive(pid)) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
  }
});
