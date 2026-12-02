import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { tempOrders } from './helpers.ts';
import { testBackend, validateProject } from './state-helper.ts';
import {
  BACKGROUND_REASON, BACKGROUND_START_GRACE_MS, latestAcceptanceTrial, launchAcceptanceTrial, runAcceptanceTrials,
  runAcceptanceTrialsInBackground, runBackgroundTrial, sweepBackgroundTrials, type TrialSpawn,
} from '../src/review/acceptance.ts';
import { tryLock } from '../src/fs/lock.ts';
import { spawnDetachedProgram } from '../src/run/spawn.ts';

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const command = (source: string) => [process.execPath, '-e', source];

function fixture(t: TestContext, tags: string[] = ['DEMO']) {
  const { orders, dir } = tempOrders();
  const root = path.join(dir, 'repo'), workOrders = path.join(dir, 'orders');
  mkdirSync(root); mkdirSync(workOrders);
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.name', 'Test'); git(root, 'config', 'user.email', 'test@example.com');
  git(root, 'config', 'core.autocrlf', 'false');
  writeFileSync(path.join(root, 'base.txt'), 'base\n');
  git(root, 'add', '.'); git(root, 'commit', '-qm', 'initial');
  const raw = {
    id: 'sample', name: 'Sample', root, work_orders: workOrders, state_dir: path.join(dir, 'state'), dispatch: { base_ref: 'main' },
    state: { backend: testBackend() }, roles: { default: {} },
    accept: { steps: [{ name: 'build', command: command("require('node:fs').writeFileSync('built.txt','ok');console.log('fake build passed')"), timeout_minutes: 1 }] },
  };
  const file = path.join(dir, 'alba.yaml');
  writeFileSync(file, JSON.stringify(raw, null, 2));
  const project = validateProject(raw, file);
  const deliveries: string[] = [];
  for (const tag of tags) {
    const delivery = path.join(dir, `delivery-${tag}`);
    git(root, 'worktree', 'add', '-qb', `delivery-${tag}`, delivery, 'main');
    writeFileSync(path.join(delivery, `${tag}.txt`), 'feature\n');
    git(delivery, 'add', '.'); git(delivery, 'commit', '-qm', `feature ${tag}`);
    orders.add({ tag, title: `Feature ${tag}`, kind: 'code', worktree: delivery, branch: `delivery-${tag}` });
    writeFileSync(path.join(workOrders, `${tag}.md`), '# Sample\n\n## Acceptance\n- Works.\n');
    orders.runStart(tag, { worker: 'fake' });
    orders.runEnd(tag, 'completed');
    orders.report(tag, { status: 'ready', summary: 'Feature works', evidence: [], commits: [git(delivery, 'rev-parse', 'HEAD')] });
    deliveries.push(delivery);
  }
  t.after(() => {
    runAcceptanceTrialsInBackground(undefined);
    for (const delivery of deliveries) git(root, 'worktree', 'remove', '--force', delivery);
    rmSync(dir, { recursive: true, force: true });
  });
  const spawned: { program: string; args: string[] }[] = [];
  const fakeSpawn: TrialSpawn = (program, args) => { spawned.push({ program, args }); return 4242; };
  const background = path.join(project.state_dir, 'acceptance', 'background');
  const marker = (tag = 'DEMO') => path.join(background, `${tag}.json`);
  return { orders, dir, root, project, file, spawned, fakeSpawn, marker };
}

const trials = (orders: ReturnType<typeof tempOrders>['orders'], tag = 'DEMO') => orders.store.events({ tag }).filter(e => e.type === 'accept-trial').map(e => e.data as Record<string, unknown>);

test('a background trial returns at once, is noticed while it runs, and its child records the usual events', t => {
  const f = fixture(t);
  const started = Date.now();
  const launched = launchAcceptanceTrial(f.project, f.orders, 'DEMO', f.fakeSpawn);
  assert.ok(Date.now() - started < 30_000);
  assert.equal(launched.status, 'waiting');
  assert.equal(launched.reason, BACKGROUND_REASON);
  assert.equal(f.spawned.length, 1);
  const args = f.spawned[0]!.args;
  assert.deepEqual(args.slice(1, 6), ['acceptance', 'trial-run', 'DEMO', '--id', launched.id]);
  assert.equal(args.at(-1), path.resolve(f.file));
  assert.ok(existsSync(f.marker()));
  assert.equal(f.orders.store.events().some(e => e.type === 'accept-step'), false, 'no step runs in the caller');

  // The next tick, before the child has taken its lock: still the same trial, nothing started again.
  assert.equal(launchAcceptanceTrial(f.project, f.orders, 'DEMO', f.fakeSpawn).id, launched.id);
  // While the child holds its lock: the same.
  const release = tryLock(path.join(path.dirname(f.marker()), 'DEMO.lock'))!;
  assert.equal(launchAcceptanceTrial(f.project, f.orders, 'DEMO', f.fakeSpawn).id, launched.id);
  release();
  assert.equal(f.spawned.length, 1);
  assert.equal(trials(f.orders).length, 1, 'the waiting trial is recorded once');

  // The child (run in-process here): the same synchronous trial under the launched id.
  const done = runBackgroundTrial(f.project, f.orders, 'DEMO', launched.id)!;
  assert.equal(done.status, 'passed');
  assert.equal(done.id, launched.id);
  assert.equal(existsSync(f.marker()), false);
  assert.equal(git(f.root, 'worktree', 'list', '--porcelain').includes('trial-'), false);
  const steps = f.orders.store.events({ tag: 'DEMO' }).filter(e => e.type === 'accept-step');
  assert.deepEqual(steps.map(e => [e.data?.trial, e.data?.name, e.data?.status]), [[launched.id, 'build', 'passed']]);
  assert.equal(latestAcceptanceTrial(f.orders, 'DEMO')!.status, 'passed');

  // A later tick reuses the finished trial for the same inputs.
  assert.equal(launchAcceptanceTrial(f.project, f.orders, 'DEMO', f.fakeSpawn).status, 'passed');
  assert.equal(f.spawned.length, 1);
  // A child whose marker names another trial does nothing.
  assert.equal(runBackgroundTrial(f.project, f.orders, 'DEMO', 'other-id'), undefined);
});

test('the tick launches instead of running a trial when background trials are on', t => {
  const f = fixture(t);
  runAcceptanceTrialsInBackground(f.fakeSpawn);
  runAcceptanceTrials(f.project, f.orders);
  assert.equal(f.spawned.length, 1);
  assert.equal(latestAcceptanceTrial(f.orders, 'DEMO')!.reason, BACKGROUND_REASON);
  assert.equal(f.orders.store.events().some(e => e.type === 'accept-step'), false);
  runAcceptanceTrials(f.project, f.orders);
  assert.equal(f.spawned.length, 1);
  runAcceptanceTrialsInBackground(undefined);
});

test('the project slot limits background trials like inline ones', t => {
  const f = fixture(t, ['DEMO', 'SECOND']);
  launchAcceptanceTrial(f.project, f.orders, 'DEMO', f.fakeSpawn);
  const second = launchAcceptanceTrial(f.project, f.orders, 'SECOND', f.fakeSpawn);
  assert.equal(second.status, 'waiting');
  assert.match(second.reason!, /project slot/);
  assert.equal(f.spawned.length, 1);
  assert.equal(existsSync(f.marker('SECOND')), false);
  // Recorded once per reason across ticks.
  launchAcceptanceTrial(f.project, f.orders, 'SECOND', f.fakeSpawn);
  assert.equal(trials(f.orders, 'SECOND').length, 1);
});

test('an orphaned trial (its child gone after a restart) is cleaned up and recorded retryable', t => {
  const f = fixture(t);
  const launched = launchAcceptanceTrial(f.project, f.orders, 'DEMO', f.fakeSpawn);
  // The child had created its scratch worktree, then its process died.
  const scratch = path.join(f.project.state_dir, 'acceptance', `trial-${launched.id}`);
  git(f.root, 'worktree', 'add', '--detach', scratch, 'main');
  const marker = JSON.parse(readFileSync(f.marker(), 'utf8'));
  writeFileSync(f.marker(), JSON.stringify({ ...marker, launched: new Date(Date.now() - BACKGROUND_START_GRACE_MS - 1000).toISOString() }));
  sweepBackgroundTrials(f.project, f.orders);
  const trial = latestAcceptanceTrial(f.orders, 'DEMO')!;
  assert.equal(trial.status, 'failed');
  assert.equal(trial.retryable, true);
  assert.equal(trial.id, launched.id);
  assert.equal(trial.fingerprint, launched.fingerprint);
  assert.match(trial.reason!, /ended without a result/);
  assert.equal(existsSync(scratch), false);
  assert.equal(git(f.root, 'worktree', 'list', '--porcelain').includes('trial-'), false);
  assert.equal(existsSync(f.marker()), false);
  // The usual retry rule: an automatic caller waits 30 minutes before trying unchanged inputs again.
  assert.equal(launchAcceptanceTrial(f.project, f.orders, 'DEMO', f.fakeSpawn).id, launched.id);
  assert.equal(f.spawned.length, 1);
});

test('a child past its deadline is stopped and recorded retryable', async t => {
  const f = fixture(t);
  const launched = launchAcceptanceTrial(f.project, f.orders, 'DEMO', f.fakeSpawn);
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', windowsHide: true });
  t.after(() => { try { child.kill(); } catch { /* gone */ } });
  await new Promise(resolve => child.once('spawn', resolve));
  const now = new Date().toISOString();
  writeFileSync(path.join(path.dirname(f.marker()), 'DEMO.lock'), JSON.stringify({ pid: child.pid, host: hostname(), started: now, token: 'x', at: now }));
  const marker = JSON.parse(readFileSync(f.marker(), 'utf8'));
  writeFileSync(f.marker(), JSON.stringify({ ...marker, deadline: new Date(Date.now() - 1000).toISOString() }));
  const stopped: number[] = [];
  const next = launchAcceptanceTrial(f.project, f.orders, 'DEMO', f.fakeSpawn, { stop: pid => { stopped.push(pid); child.kill(); } });
  assert.deepEqual(stopped, [child.pid]);
  assert.equal(next.status, 'failed');
  assert.equal(next.retryable, true);
  assert.match(next.reason!, /past its deadline/);
  assert.equal(existsSync(f.marker()), false);
  assert.equal(f.spawned.length, 1);
  assert.equal(launched.id, next.id);
});

test('a child that cannot be started leaves a retryable failure and no marker', t => {
  const f = fixture(t);
  const trial = launchAcceptanceTrial(f.project, f.orders, 'DEMO', () => { throw new Error('no node'); });
  assert.equal(trial.status, 'failed');
  assert.equal(trial.retryable, true);
  assert.match(trial.reason!, /Could not start the background acceptance trial: no node/);
  assert.equal(existsSync(f.marker()), false);
});

test('the real detached child runs the trial through the CLI and records its result', async t => {
  const f = fixture(t);
  const launched = launchAcceptanceTrial(f.project, f.orders, 'DEMO', spawnDetachedProgram);
  assert.equal(launched.status, 'waiting');
  const until = Date.now() + 120_000;
  while (existsSync(f.marker()) && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 250));
  const log = path.join(f.project.state_dir, 'acceptance', `logs-${launched.id}`, 'background.log');
  assert.equal(existsSync(f.marker()), false, existsSync(log) ? readFileSync(log, 'utf8') : 'no child log');
  const trial = latestAcceptanceTrial(f.orders, 'DEMO')!;
  assert.equal(trial.status, 'passed', trial.reason);
  assert.equal(trial.id, launched.id);
  assert.match(readFileSync(log, 'utf8'), /acceptance trial .* passed/);
  assert.equal(git(f.root, 'worktree', 'list', '--porcelain').includes('trial-'), false);
});
