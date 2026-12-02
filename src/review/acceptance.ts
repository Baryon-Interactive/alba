import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ProjectConfig } from '../config.ts';
import { acceptDesignChanges, DesignAcceptanceError, pinnedDesignChanges } from '../design/worker.ts';
import { lockHeld, lockOwner, tryLock, type LockProbes } from '../fs/lock.ts';
import { tableStartedAt } from '../monitor/process.ts';
import { stopProcessTreeVerified } from '../run/kill-tree.ts';
import type { DetachedOptions } from '../run/spawn.ts';
import { stateStore } from '../orders/backend.ts';
import { writeFileAtomic } from '../orders/store.ts';
import { checkIntake, intakeOutputDir } from '../design/docs.ts';
import { Orders } from '../orders/service.ts';
import type { OrderDoc } from '../orders/model.ts';
import { matchCaptureRecipe } from '../capture/config.ts';
import { formatCaptureRun, runCapture } from '../capture/run.ts';
import type { CaptureSummary } from '../capture/types.ts';
export type { CaptureSummary } from '../capture/types.ts';
import { orderBaseRef } from './readiness.ts';
import { baseRefOf } from '../run/worktree.ts';
import { withGitLockRetrySync } from '../sync/git.ts';
import { globToRegExp, type CheckItem } from '../check/general.ts';
import { deliveryChecks } from '../check/delivery.ts';
import { findOrderFile } from '../run/prompt.ts';
import { parseOrderSections } from '../verify/verify.ts';
import { runTargetStep, type TargetResult } from '../verify/target-step.ts';
import { applyTargetOutcome } from '../verify/target-rounds.ts';
export type { TargetResult, TargetRow, TargetTrend, TargetBlockTrend } from '../verify/target.ts';
import { acquireAcceptanceResources, releaseAcceptanceResources } from '../resources/leases.ts';
import { independentChecks, needsIndependentCheck, assertIndependentCheckPassed, type IndependentCheck } from './independent.ts';

/** Intake orders and orders matching a capture recipe always have a mechanical
 * acceptance step, even when the project has no general acceptance pipeline configured. */
function acceptConfigFor(project: ProjectConfig, doc: OrderDoc): NonNullable<ProjectConfig['accept']> | undefined {
  if (project.accept) return project.accept;
  if (doc.order.kind !== 'intake' && !matchCaptureRecipe(project, doc)) return undefined;
  return {
    git_timeout_minutes: 2,
    conflicts: { take_base: [], take_branch: [], drop: [] },
    steps: [],
    merge_message: 'Merge {tag}: {title}',
    post_merge: [],
    push: false,
    parallel: 1,
  };
}

export interface ArtifactReceipt { path: string; size: number; sha256: string; modified: string; status?: 'refused'; reason?: string }
export interface AcceptStepResult { name: string; status: 'passed' | 'failed' | 'skipped'; duration_ms: number; code?: number | null; tail: string; log?: string; issues?: string[]; classified?: number; blocks?: number; artifacts?: ArtifactReceipt[]; artifact_warnings?: string[]; truncated?: boolean; capture?: CaptureSummary; target?: TargetResult[] }
export interface AcceptanceTrial {
  id: string;
  fingerprint: string;
  report: number;
  base: string;
  branch: string;
  status: 'passed' | 'failed' | 'waiting';
  at: string;
  changed: string[];
  conflicts: string[];
  steps: AcceptStepResult[];
  reason?: string;
  retryable?: boolean;
  log_dir?: string;
  artifacts?: ArtifactReceipt[];
}
export interface AcceptanceCard {
  pipelineRequired?: boolean;
  independent?: IndependentCheck[];
  independentRequired?: boolean;
  tag: string;
  title: string;
  href: string;
  lint: CheckItem[];
  trial?: AcceptanceTrial;
  capture?: CaptureSummary;
  changed: string[];
  images: string[];
}

function git(cwd: string, ...args: string[]): string {
  return timedGit(2, cwd, ...args);
}
function timedGit(minutes: number, cwd: string, ...args: string[]): string {
  const output = execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true, timeout: Math.ceil(minutes * 60000), stdio: ['ignore', 'pipe', 'pipe'] });
  return args.includes('-z') ? output : output.trim();
}
const tail = (s: string) => s.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '').trim().slice(-4000);
const matches = (file: string, globs: string[]) => globs.some(g => globToRegExp(g).test(file));
type CommandError = { stderr?: string; message?: string; code?: string; signal?: string; killed?: boolean };
const interrupted = (e: unknown): boolean => { const err = e as CommandError; return err.code === 'ETIMEDOUT' || !!err.signal || err.killed === true; };
const errorText = (e: unknown): string => {
  const err = e as CommandError;
  const prefix = err.code === 'ETIMEDOUT' ? 'Command timed out (ETIMEDOUT): ' : err.signal || err.killed ? `Command terminated (${err.signal || 'killed'}): ` : '';
  return prefix + tail(String(err.stderr || err.message || e));
};
const fingerprint = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** Cross-process slots; a stopped host's slot can be recovered without touching its checkout. */
function lock(project: ProjectConfig, name: string, slots = 1): (() => void) | undefined {
  const dir = path.join(project.state_dir, 'acceptance');
  mkdirSync(dir, { recursive: true });
  for (let index = 0; index < slots; index++) {
    const release = tryLock(path.join(dir, `${name}-${index}.lock`));
    if (release) return release;
  }
  return undefined;
}

/** An acceptance merge holds the project's merge slot right now (its process is alive). */
export function acceptanceMergeRunning(project: ProjectConfig): boolean {
  return lockHeld(path.join(project.state_dir, 'acceptance', 'merge-0.lock'));
}

/** Approval never runs beside a worker: a run that is still open could change the branch or the worktree under the merge. */
export function assertNoOpenRun(orders: Orders, tag: string): void {
  const open = orders.get(tag).runs.find(run => run.ended === undefined);
  if (open) throw new Error(`Run ${open.id} of ${tag} is still open; wait for it to end (or stop it) before approving.`);
}

/**
 * What an acceptance merge has done so far, written down before each step that changes something outside the state: the base
 * branch's tip before the merge, the merge commit, the note, and what the push changed on the remote. A merge that fails is
 * rolled back to it; one whose process died is rolled back by the next merge (or `recoverAcceptanceMerge`).
 */
interface MergeJournal {
  tag: string;
  at: string;
  original: string;
  branch: string;
  merge?: string;
  note?: string;
  push?: { remote: string; ref: string; before: string; done?: boolean };
}
const journalFile = (project: ProjectConfig) => path.join(project.state_dir, 'acceptance', 'merge-journal.json');
const writeJournal = (project: ProjectConfig, journal: MergeJournal) => writeFileAtomic(journalFile(project), JSON.stringify(journal, null, 2) + '\n');

/** Where `push` sends the base branch: its upstream, else origin with the same name. */
function pushTarget(project: ProjectConfig): { remote: string; ref: string } {
  const base = baseRefOf(project), name = base.replace(/^refs\/heads\//, '');
  const config = (key: string) => { try { return git(project.root, 'config', '--get', key); } catch { return ''; } };
  return { remote: config(`branch.${name}.remote`) || 'origin', ref: config(`branch.${name}.merge`) || base };
}

/** Puts everything a journal records back, newest first. Returns what could not be undone (empty when all of it was). */
function rollbackMerge(project: ProjectConfig, orders: Orders, journal: MergeJournal): string {
  const problems: string[] = [];
  const attempt = (what: string, undo: () => void) => { try { undo(); } catch (error) { problems.push(`${what}: ${errorText(error)}`); } };
  const timeout = project.accept?.git_timeout_minutes ?? 2;
  if (journal.push && journal.merge) {
    const push = journal.push;
    attempt('restore the remote branch', () => {
      // Only while the remote still has our merge: a newer push by someone else is never overwritten.
      const remote = timedGit(timeout, project.root, 'ls-remote', push.remote, push.ref).split(/\s+/)[0] ?? '';
      if (remote !== journal.merge) return;
      timedGit(timeout, project.root, 'push', `--force-with-lease=${push.ref}:${journal.merge}`, push.remote, push.before ? `${push.before}:${push.ref}` : `:${push.ref}`);
      orders.record(journal.tag, 'accept-push-reverted', { remote: push.remote, ref: push.ref, from: journal.merge, to: push.before || null });
    });
  }
  if (journal.note) attempt('remove the acceptance note', () => { if (existsSync(journal.note!)) unlinkSync(journal.note!); });
  attempt('restore the base branch', () => {
    const head = git(project.root, 'rev-parse', 'HEAD');
    const mergeHead = path.resolve(project.root, git(project.root, 'rev-parse', '--git-path', 'MERGE_HEAD'));
    if (journal.merge && head === journal.merge) {
      // Preserve any command output or concurrent edits before restoring the original branch tip.
      // Unlike a hard reset this keeps those files recoverable in Git's stash.
      if (git(project.root, 'status', '--porcelain=v1', '--untracked-files=all')) {
        git(project.root, 'stash', 'push', '--include-untracked', '-m', `Acceptance rollback ${journal.tag}`);
        orders.record(journal.tag, 'accept-rollback-saved', { stash: git(project.root, 'rev-parse', 'refs/stash') });
      }
      git(project.root, 'reset', '--merge', journal.original);
    } else if (!journal.merge && existsSync(mergeHead)) git(project.root, 'merge', '--abort');
    else if (head !== journal.original) throw new Error(`the base branch is at ${head.slice(0, 12)}, neither the merge nor ${journal.original.slice(0, 12)}; left as it is`);
  });
  return problems.join('; ');
}

/**
 * A merge whose process died midway left its journal: roll it back to the recorded state, unless the order was approved (then
 * only the journal is left to remove). Called under the merge lock.
 */
function recoverJournal(project: ProjectConfig, orders: Orders): void {
  const file = journalFile(project);
  if (!existsSync(file)) return;
  let journal: MergeJournal;
  try { journal = JSON.parse(readFileSync(file, 'utf8')) as MergeJournal; }
  catch { unlinkSync(file); return; }
  const approved = orders.stage(orders.get(journal.tag)).stage === 'merged';
  if (!approved) {
    const problems = rollbackMerge(project, orders, journal);
    orders.record(journal.tag, 'accept-merge-recovered', { original: journal.original, merge: journal.merge ?? null, ...(problems ? { rollback: problems } : {}) });
    if (problems) throw new Error(`An earlier acceptance merge of ${journal.tag} stopped midway and could not be rolled back: ${problems}. Fix it by hand, then delete ${file.replace(/\\/g, '/')}.`);
  }
  unlinkSync(file);
}

/** Rolls back an acceptance merge that stopped midway (its process died). Nothing happens while another merge is running. */
export function recoverAcceptanceMerge(project: ProjectConfig, orders: Orders): void {
  if (!existsSync(journalFile(project))) return;
  const release = lock(project, 'merge');
  if (!release) return;
  try { recoverJournal(project, orders); } finally { release(); }
}

function inputs(project: ProjectConfig, orders: Orders, tag: string, override = false) {
  const doc = orders.get(tag), report = doc.reports.at(-1);
  const accept = acceptConfigFor(project, doc);
  if (!accept) throw new Error('No acceptance pipeline configured.');
  const stage = orders.stage(doc).stage;
  if (!report || !((stage === 'awaiting-review' && report.status === 'ready') || (override && ['failed', 'awaiting-user'].includes(stage)))) throw new Error('Acceptance requires a ready delivery awaiting review, or an explicit override for a failed or awaiting-user delivery with a report.');
  if (!doc.order.branch) throw new Error('Acceptance requires a recorded branch.');
  const base = git(project.root, 'rev-parse', '--verify', (doc.order.parent ? orderBaseRef(project, doc.order) : baseRefOf(project)) + '^{commit}');
  const branch = git(project.root, 'rev-parse', '--verify', `refs/heads/${doc.order.branch}^{commit}`);
  const ancestor = git(project.root, 'merge-base', base, branch);
  const changed = git(project.root, 'diff', '--name-only', '--no-renames', '-z', ancestor, branch).split('\0').filter(Boolean);
  // Change sets that live only in the worktree are part of what was tried: an edit after the trial makes the inputs stale.
  const pins = report.design_changes?.length ? pinnedDesignChanges(project, orders, tag, branch) : {};
  const recipe = matchCaptureRecipe(project, doc);
  const key = fingerprint({
    base,
    branch,
    report: report.seq,
    accept,
    checks: project.checks,
    ...(Object.keys(pins).length ? { design: pins } : {}),
    ...(recipe ? { capture: { recipe, screenshots: project.verify.screenshots } } : {}),
  });
  return { doc, report, base, branch, changed, key, accept, pins, recipe };
}

export function latestAcceptanceTrial(orders: Orders, tag: string): AcceptanceTrial | undefined {
  return orders.store.events({ tag }).filter(e => e.type === 'accept-trial').at(-1)?.data as unknown as AcceptanceTrial | undefined;
}

/** Merge from the base side in both trial and real checkout, so conflict sides have identical meanings. */
export function mergeWithRules(project: ProjectConfig, cwd: string, branch: string, accept = project.accept): string[] {
  const runGit = (...args: string[]) => timedGit(accept?.git_timeout_minutes ?? 2, cwd, ...args);
  try { runGit('merge', '--no-ff', '--no-commit', '--', branch); return []; }
  catch (error) {
    if (interrupted(error)) throw error;
    const conflicts = runGit('diff', '--name-only', '--diff-filter=U', '-z').split('\0').filter(Boolean);
    if (!conflicts.length) throw error;
    const unknown: string[] = [];
    for (const file of conflicts) {
      const rules = accept?.conflicts ?? { take_base: [], take_branch: [], drop: [] };
      const choices = (['take_base', 'take_branch', 'drop'] as const).filter(key => matches(file, rules[key]));
      if (choices.length !== 1) { unknown.push(file); continue; }
      const choice = choices[0];
      const stages = runGit('ls-files', '--unmerged', '--', file);
      if (choice === 'drop') {
        // Drop only modify/delete conflicts. An add/add or content conflict needs a reviewer.
        if (/ 2\t/.test(stages) && / 3\t/.test(stages)) { unknown.push(file); continue; }
        runGit('rm', '-f', '--', file);
      } else {
        const stage = choice === 'take_base' ? 2 : 3;
        if (!new RegExp(` ${stage}\\t`).test(stages)) runGit('rm', '-f', '--', file);
        else { runGit('checkout', choice === 'take_base' ? '--ours' : '--theirs', '--', file); runGit('add', '--', file); }
      }
    }
    return unknown;
  }
}

function runCommand(command: string[], cwd: string, minutes: number, log: string, name: string): AcceptStepResult {
  const started = Date.now();
  const fd = openSync(log, 'w');
  try {
    const ran = spawnSync(command[0], command.slice(1), { cwd, shell: false, windowsHide: true, timeout: minutes * 60000, stdio: ['ignore', fd, fd] });
    const output = readFileSync(log, 'utf8');
    return { name, status: !ran.error && ran.status === 0 ? 'passed' : 'failed', code: ran.status, duration_ms: Date.now() - started, tail: tail(output + (ran.error ? `\n${ran.error.message}` : '')), log };
  } finally { closeSync(fd); }
}

export const ARTIFACT_CAPS = { maxFiles: 200, maxBytes: 2 * 1024 * 1024 * 1024 };
const artifactHash = (file: string): string => {
  const hash = createHash('sha256'), fd = openSync(file, 'r'), buffer = Buffer.allocUnsafe(1024 * 1024);
  try { let offset = 0; for (;;) { const n = readSync(fd, buffer, 0, buffer.length, offset); if (!n) break; hash.update(buffer.subarray(0, n)); offset += n; } }
  finally { closeSync(fd); }
  return hash.digest('hex');
};
function artifactMatches(root: string, glob: string): string[] {
  const normalized = glob.replace(/\\/g, '/'), wildcard = normalized.search(/[*?[]/), base = wildcard < 0 ? path.dirname(normalized) : normalized.slice(0, normalized.lastIndexOf('/', wildcard) + 1), start = path.resolve(root, base || '.');
  const out: string[] = [], walk = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name), rel = path.relative(root, file).replace(/\\/g, '/');
      if (entry.isDirectory() || entry.isSymbolicLink()) {
        try { if (statSync(file).isDirectory()) { walk(file); continue; } } catch { /* the receipt records an unresolved link below */ }
      }
      if (globToRegExp(normalized).test(rel)) out.push(file);
    }
  };
  if (wildcard < 0) { const file = path.resolve(root, normalized); if (existsSync(file) && statSync(file).isFile()) out.push(file); }
  else walk(start);
  return out;
}
export function collectArtifacts(step: { artifacts?: string[]; artifacts_required?: boolean }, cwd: string, projectRoot: string, caps: typeof ARTIFACT_CAPS = ARTIFACT_CAPS): { receipts: ArtifactReceipt[]; warnings: string[]; truncated: boolean; requiredFailure?: string } {
  const receipts: ArtifactReceipt[] = [], warnings: string[] = []; let bytes = 0, truncated = false;
  for (const glob of step.artifacts ?? []) {
    let root = cwd, matches = artifactMatches(root, glob);
    if (!matches.length && !path.isAbsolute(glob)) { root = projectRoot; matches = artifactMatches(root, glob); }
    if (!matches.length) { const warning = `Artifact glob matched no files: ${glob}`; warnings.push(warning); if (step.artifacts_required) return { receipts, warnings, truncated, requiredFailure: warning }; continue; }
    for (const file of [...new Set(matches)].sort()) {
      if (receipts.length >= caps.maxFiles || bytes >= caps.maxBytes) { truncated = true; break; }
      let real: string;
      try { real = realpathSync(file); } catch (error) { receipts.push({ path: path.relative(cwd, file).replace(/\\/g, '/'), size: 0, sha256: '', modified: '', status: 'refused', reason: `could not resolve path: ${(error as Error).message}` }); continue; }
      const allowed = path.resolve(root), relative = path.relative(allowed, real);
      if (relative.startsWith('..') || path.isAbsolute(relative)) { receipts.push({ path: path.relative(root, file).replace(/\\/g, '/'), size: 0, sha256: '', modified: '', status: 'refused', reason: 'real path is outside the allowed root' }); continue; }
      const info = statSync(real); if (bytes + info.size > caps.maxBytes) { truncated = true; break; }
      receipts.push({ path: relative.replace(/\\/g, '/'), size: info.size, sha256: artifactHash(real), modified: new Date(info.mtimeMs).toISOString() }); bytes += info.size;
    }
    if (truncated) break;
  }
  return { receipts, warnings, truncated, ...(step.artifacts_required && warnings.length ? { requiredFailure: warnings[0] } : {}) };
}

function runIntakeCheck(project: ProjectConfig, orders: Orders, scratch: string, log: string): AcceptStepResult {
  const started = Date.now();
  try {
    // The delivery checkout supplies only the worker outputs. Design documents
    // must be resolved from the real project records so this read-only check
    // cannot rewrite file-backed paths or versions in SQLite.
    const result = checkIntake({ ...project, root: scratch }, orders, path.join(scratch, '.alba'), project);
    writeFileSync(log, JSON.stringify(result, null, 2) + '\n', 'utf8');
    return { name: 'intake-check', status: result.ok ? 'passed' : 'failed', code: result.ok ? 0 : 1, duration_ms: Date.now() - started, tail: `${result.classified}/${result.blocks} blocks classified`, classified: result.classified, blocks: result.blocks, issues: result.issues.map(issue => issue.message), log };
  } catch (error) {
    const message = String((error as Error).message ?? error); writeFileSync(log, message + '\n', 'utf8');
    return { name: 'intake-check', status: 'failed', code: 1, duration_ms: Date.now() - started, tail: message, log };
  }
}

/** Check delivered intake output before a person reviews individual systems. */
export function runDeliveredIntakeCheck(project: ProjectConfig, orders: Orders, tag: string): AcceptStepResult | undefined {
  const doc = orders.get(tag), report = doc.reports.at(-1);
  if (doc.order.kind !== 'intake' || report?.status !== 'ready') return undefined;
  const prior = orders.store.events({ tag }).filter(event => event.type === 'accept-step' && event.data?.name === 'intake-check' && event.data?.report === report.seq).at(-1);
  if (prior?.data) return prior.data as unknown as AcceptStepResult;
  const started = Date.now(), output = intakeOutputDir(project, orders, tag);
  let result: AcceptStepResult;
  try {
    const checked = checkIntake({ ...project, root: output }, orders, path.join(output, '.alba'), project);
    result = { name: 'intake-check', status: checked.ok ? 'passed' : 'failed', code: checked.ok ? 0 : 1, duration_ms: Date.now() - started, tail: `${checked.classified}/${checked.blocks} blocks classified`, classified: checked.classified, blocks: checked.blocks, issues: checked.issues.map(issue => issue.message) };
  } catch (error) {
    const message = String((error as Error).message ?? error);
    result = { name: 'intake-check', status: 'failed', code: 1, duration_ms: Date.now() - started, tail: message, issues: [message] };
  }
  orders.record(tag, 'accept-step', { report: report.seq, ...result });
  return result;
}

type TrialInputs = ReturnType<typeof inputs>;
interface TrialPlan { input: TrialInputs; result: AcceptanceTrial; record: () => AcceptanceTrial }

/**
 * What the inline trial and the background launch share: the inputs, the reuse of a finished trial for the same inputs (with
 * the retry rules) and the lint gate. Returns a finished trial when nothing needs to run.
 */
function planTrial(project: ProjectConfig, orders: Orders, tag: string, force: boolean, override: boolean, retryIntervalMs: number, id?: string): { done: AcceptanceTrial } | TrialPlan {
  const input = inputs(project, orders, tag, override);
  const previous = latestAcceptanceTrial(orders, tag);
  if (!force && previous?.fingerprint === input.key && previous.status !== 'waiting') {
    if (!previous.retryable || (retryIntervalMs > 0 && Date.now() - Date.parse(previous.at) < retryIntervalMs)) return { done: previous };
  }
  const result: AcceptanceTrial = { id: id ?? randomUUID(), fingerprint: input.key, report: input.report.seq, base: input.base, branch: input.branch, status: 'waiting', at: new Date().toISOString(), changed: input.changed, conflicts: [], steps: [], artifacts: [] };
  const record = () => { if (result.status !== 'waiting' || previous?.reason !== result.reason || previous?.fingerprint !== result.fingerprint) orders.record(tag, 'accept-trial', { ...result }); return result; };
  const lint = deliveryChecks(project, input.doc, input.doc.order.worktree ?? project.root);
  if (lint.some(i => !i.ok)) { result.reason = 'Delivery lint must pass before a trial.'; return { done: record() }; }
  return { input, result, record };
}

const SLOT_BUSY = 'Another acceptance trial holds the project slot.';

/**
 * Runs once for immutable delivery inputs; automatic callers delay interrupted Git retries. Synchronous: it returns when every
 * step has ended. `id` names the trial (and its scratch worktree) for a background child that was launched under that id.
 */
export function trialAcceptance(project: ProjectConfig, orders: Orders, tag: string, force = false, override = false, retryIntervalMs = 0, id?: string): AcceptanceTrial {
  const planned = planTrial(project, orders, tag, force, override, retryIntervalMs, id);
  if ('done' in planned) return planned.done;
  const { input, result, record } = planned;
  const release = lock(project, 'trial', input.accept.parallel);
  if (!release) { result.reason = SLOT_BUSY; return record(); }
  let resources = false, creationAttempted = false;
  const scratch = path.resolve(project.state_dir, 'acceptance', `trial-${result.id}`);
  const trialGit = (...args: string[]) => withGitLockRetrySync(() => timedGit(input.accept.git_timeout_minutes ?? 2, project.root, ...args));
  const logs = path.join(project.state_dir, 'acceptance', `logs-${result.id}`);
  result.log_dir = logs;
  try {
    mkdirSync(logs, { recursive: true });
    const needed = [...new Set(input.accept.steps.filter(s => !s.when_changed || input.changed.some(f => matches(f, s.when_changed!))).flatMap(s => s.resource ? [s.resource] : []))];
    const blocked = acquireAcceptanceResources(project, orders, tag, needed);
    if (blocked) { result.reason = blocked; return record(); }
    resources = true;
    creationAttempted = true;
    trialGit('worktree', 'add', '--detach', scratch, input.base);
    result.conflicts = mergeWithRules(project, scratch, input.branch, input.accept);
    if (result.conflicts.length) { result.status = 'failed'; result.reason = `Unknown conflicts: ${result.conflicts.join(', ')}`; }
    else {
      const steps = input.doc.order.kind === 'intake' ? [{ name: 'intake-check', command: [], timeout_minutes: 1 }, ...input.accept.steps] : input.accept.steps;
      for (const [index, step] of steps.entries()) {
        let stepResult: AcceptStepResult = step.when_changed && !input.changed.some(f => matches(f, step.when_changed!))
          ? { name: step.name, status: 'skipped', duration_ms: 0, tail: 'No matching changed paths.' }
          : step.name === 'intake-check' ? runIntakeCheck(project, orders, scratch, path.join(logs, `step-${index + 1}.log`)) : runCommand(step.command, scratch, step.timeout_minutes, path.join(logs, `step-${index + 1}.log`), step.name);
        if (stepResult.status === 'passed' && step.artifacts?.length) {
          const collected = collectArtifacts(step, scratch, project.root);
          stepResult = { ...stepResult, ...(collected.receipts.length ? { artifacts: collected.receipts } : {}), ...(collected.warnings.length ? { artifact_warnings: collected.warnings } : {}), ...(collected.truncated ? { truncated: true } : {}) };
          result.artifacts!.push(...collected.receipts);
          if (collected.requiredFailure) { stepResult = { ...stepResult, status: 'failed', tail: `${stepResult.tail}\n${collected.requiredFailure}` }; }
        }
        result.steps.push(stepResult);
        orders.record(tag, 'accept-step', { trial: result.id, ...stepResult });
        if (stepResult.status === 'failed') { result.status = 'failed'; result.reason = `Step ${step.name} failed: ${stepResult.tail}`; break; }
      }
      if (result.status !== 'failed' && input.recipe) {
        const cap = runCapture(project, orders, tag, {
          recipe: input.recipe.name,
          trial: result.id,
          outDir: path.join(logs, 'capture'),
          expectedRevision: input.branch,
        });
        const stepResult: AcceptStepResult = {
          name: 'capture',
          status: cap.summary.status === 'passed' ? 'passed' : 'failed',
          duration_ms: cap.duration_ms,
          code: cap.busy ? 75 : cap.summary.status === 'passed' ? 0 : 1,
          tail: cap.busy ? `capture lock "${input.recipe.lock}" busy` : tail(formatCaptureRun(input.doc.order.tag, cap)),
          log: cap.summary.manifest,
          capture: cap.summary,
        };
        result.steps.push(stepResult);
        orders.record(tag, 'accept-step', { trial: result.id, ...stepResult });
        if (stepResult.status === 'failed') {
          result.status = 'failed';
          result.reason = `Step capture failed: ${cap.busy ? stepResult.tail : (cap.summary.reason || stepResult.tail)}`;
          if (cap.busy) result.retryable = true;
        }
      }
      runTargetStep(project, orders, tag, result);
      if (result.status !== 'failed') result.status = 'passed';
    }
  } catch (e) { result.status = 'failed'; result.reason = errorText(e); if (interrupted(e)) result.retryable = true; }
  finally {
    try {
      // Double force is restricted to this generated state_dir/acceptance/trial-* path.
      if (creationAttempted) for (const args of [...(existsSync(scratch) ? [['worktree', 'remove', '-f', '-f', scratch]] : []), ['worktree', 'prune']]) {
        try { trialGit(...args); }
        catch (e) {
          result.status = 'failed';
          result.reason = [result.reason, `Scratch cleanup failed: ${errorText(e)}`].filter(Boolean).join('\n');
          if (interrupted(e)) result.retryable = true;
        }
      }
    }
    finally { try { if (resources) releaseAcceptanceResources(project, orders, tag); } finally { release(); } }
  }
  writeFileSync(path.join(logs, 'trial.json'), JSON.stringify(result, null, 2) + '\n', 'utf8');
  return record();
}

/** Read-only view shared by the order, producer and session. Evidence globs expand in the delivery checkout. */
export function acceptanceCard(project: ProjectConfig, orders: Orders, tag: string): AcceptanceCard | undefined {
  const doc = orders.get(tag), root = doc.order.worktree ?? project.root;
  const independent = independentChecks(orders, doc.order.tag);
  const independentRequired = needsIndependentCheck(project, doc);
  const events = orders.store.events({ tag: doc.order.tag });
  const reportSeq = doc.reports.at(-1)?.seq ?? null;
  const trial = latestAcceptanceTrial(orders, doc.order.tag);
  const trialCapture = (trial && (reportSeq === null || trial.report === reportSeq))
    ? trial.steps.find(s => s.name === 'capture')?.capture
    : undefined;
  const runEventCapture = events
    .filter(e => e.type === 'capture-run' && (e.data?.report ?? null) === reportSeq)
    .at(-1)?.data?.summary as CaptureSummary | undefined;
  const capture = trialCapture ?? runEventCapture;
  const pipeline = !!acceptConfigFor(project, doc);
  if (!pipeline && !independentRequired && !independent.length && !capture) return undefined;
  const lint = events.filter(e => e.type === 'check' && e.data?.delivery === true && e.data?.report === doc.reports.at(-1)?.seq).at(-1)?.data?.lint as CheckItem[] | undefined;
  let patterns: string[] = [];
  try { patterns = parseOrderSections(readFileSync(findOrderFile(project.work_orders, tag), 'utf8')).evidence.map(e => e.path.replace(/^`|`$/g, '').replace(/\{tag\}/g, tag).replace(/\{tag_lower\}/g, tag.toLowerCase())); } catch { /* absent body */ }
  const images = new Set<string>();
  const add = (file: string) => { if (/\.(png|jpe?g|webp|gif|avif|bmp)$/i.test(file)) images.add(path.resolve(root, file)); };
  for (const pattern of patterns) {
    if (!/[*?]/.test(pattern)) { if (existsSync(path.resolve(root, pattern))) add(pattern); continue; }
    const normalized = pattern.replace(/\\/g, '/'), prefix = normalized.slice(0, normalized.search(/[*?]/));
    const start = prefix.slice(0, prefix.lastIndexOf('/') + 1);
    const walk = (relative: string) => {
      const dir = path.resolve(root, relative);
      if (!existsSync(dir) || !statSync(dir).isDirectory()) return;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const file = path.posix.join(relative, entry.name);
        if (entry.isFile() && matches(file, [normalized])) add(file);
        if (entry.isDirectory() && !['.git', 'node_modules', 'Intermediate', 'DerivedDataCache'].includes(entry.name)) walk(file);
      }
    };
    walk(start);
  }
  return { tag: doc.order.tag, title: doc.order.title, href: `/p/${encodeURIComponent(project.id)}/orders/${encodeURIComponent(tag)}#acceptance`, pipelineRequired: pipeline, lint: lint ?? [], ...(trial ? { trial } : {}), ...(capture ? { capture } : {}), independent, independentRequired, changed: trial?.changed ?? [], images: [...images] };
}

/** Automatic callers (delivery lint, ticks, producer intake) retry an interrupted trial with unchanged inputs at most this often. */
const AUTOMATIC_RETRY_MS = 30 * 60 * 1000;

/**
 * Delivery entry points must keep a mechanical failure reviewable, even with missing Git metadata. Where background trials are
 * on (`runAcceptanceTrialsInBackground`, the serve), the trial runs in a detached child and this returns at once.
 */
export function attemptAcceptance(project: ProjectConfig, orders: Orders, tag: string): AcceptanceTrial | undefined {
  return attemptWith(project, orders, tag, () => backgroundSpawn
    ? launchAcceptanceTrial(project, orders, tag, backgroundSpawn)
    : trialAcceptance(project, orders, tag, false, false, AUTOMATIC_RETRY_MS));
}

function attemptWith(project: ProjectConfig, orders: Orders, tag: string, run: () => AcceptanceTrial): AcceptanceTrial | undefined {
  const doc = orders.get(tag);
  if (!acceptConfigFor(project, doc)) return undefined;
  try {
    const trial = run();
    applyTargetOutcome(project, orders, tag, trial);
    return trial;
  }
  catch (e) {
    const doc = orders.get(tag), reason = errorText(e), previous = latestAcceptanceTrial(orders, tag);
    if (previous?.reason === reason && previous.report === doc.reports.at(-1)?.seq) return previous;
    const result: AcceptanceTrial = { id: randomUUID(), fingerprint: '', report: doc.reports.at(-1)?.seq ?? 0, base: '', branch: '', status: 'failed', at: new Date().toISOString(), changed: [], conflicts: [], steps: [], reason };
    orders.record(tag, 'accept-trial', { ...result });
    return result;
  }
}

export function runAcceptanceTrials(project: ProjectConfig, orders: Orders): void {
  sweepBackgroundTrials(project, orders);
  for (const doc of orders.all()) if (acceptConfigFor(project, doc) && orders.stage(doc).stage === 'awaiting-review' && doc.reports.at(-1)?.status === 'ready') attemptAcceptance(project, orders, doc.order.tag);
}

/*
 * Background trials. A trial can take an hour (a full test suite on a loaded host); run inline it would hold the serve's tick
 * (and so all dispatch) for that long. With background trials on, an automatic trial is started as a detached child
 * (`alba acceptance trial-run <TAG> --id <ID>`), which runs the same synchronous `trialAcceptance` and records the same
 * `accept-step` / `accept-trial` events. The child survives a serve restart.
 *
 * Bookkeeping, under `state_dir/acceptance/background/`:
 * - `<TAG>.json` (the marker): written by the launcher before the child starts, removed by the child when it is done.
 * - `<TAG>.lock`: held by the child for its whole life (a pid lock, see fs/lock.ts).
 * A marker whose lock is not held after the start grace, or whose child runs past its deadline (the sum of the step timeouts
 * plus a margin), is an orphan: the child is stopped, its scratch worktree removed, and the trial recorded failed and
 * `retryable`, so the usual retry rules start it again. A trial is never left running forever.
 */

/** Recorded on the `waiting` trial while the child runs (first-pass review and cards wait on it, as they did on an inline trial). */
export const BACKGROUND_REASON = 'Acceptance trial is running in the background.';
/** How long a launched child may take to start and take its lock before its marker counts as an orphan. */
export const BACKGROUND_START_GRACE_MS = 10 * 60_000;

export type TrialSpawn = (program: string, args: string[], options: DetachedOptions) => number;
let backgroundSpawn: TrialSpawn | undefined;

/** Automatic trials in this thread run in a detached child from now on (the serve turns this on); `undefined` runs them inline. */
export function runAcceptanceTrialsInBackground(spawn: TrialSpawn | undefined): void { backgroundSpawn = spawn; }

interface BackgroundMarker { id: string; tag: string; report: number; fingerprint: string; launched: string; deadline: string; actor: string }

const backgroundDir = (project: ProjectConfig) => path.join(project.state_dir, 'acceptance', 'background');
const backgroundName = (tag: string) => tag.replace(/[^A-Za-z0-9._-]/g, '_');
const markerFile = (project: ProjectConfig, tag: string) => path.join(backgroundDir(project), `${backgroundName(tag)}.json`);
const markerLock = (project: ProjectConfig, tag: string) => path.join(backgroundDir(project), `${backgroundName(tag)}.lock`);
function readMarker(file: string): BackgroundMarker | undefined {
  try { const marker = JSON.parse(readFileSync(file, 'utf8')) as BackgroundMarker; return marker && typeof marker.id === 'string' && typeof marker.tag === 'string' ? marker : undefined; }
  catch { return undefined; }
}
/** A pid lock check that never blocks the tick on a process start-time lookup (the cached process table answers, or "alive"). */
const markerProbes: LockProbes = {
  alive: pid => { try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; } },
  startedAt: tableStartedAt,
  host: hostname(),
  now: () => Date.now(),
};

/** The longest a trial may run: every step at its timeout, the Git commands at theirs, plus an hour for capture, target and slack. */
function trialBudgetMs(accept: NonNullable<ProjectConfig['accept']>, intake: boolean): number {
  const minutes = accept.steps.reduce((sum, step) => sum + step.timeout_minutes, intake ? 1 : 0) + (accept.git_timeout_minutes ?? 2) * 8 + 60;
  return minutes * 60_000;
}

export interface BackgroundDeps {
  /** Stops a child that ran past its deadline, with everything it started. */
  stop(pid: number, launchedAt: string): void;
}
const defaultBackgroundDeps: BackgroundDeps = { stop: (pid, launchedAt) => { stopProcessTreeVerified(pid, undefined, { launchedAt }); } };

/**
 * Looks at the background trial of one order. Returns the trial (still `waiting`) while its child runs; otherwise clears the
 * marker, first recovering an orphan (stopping a child past its deadline, removing its scratch worktree, recording a
 * retryable failure), and returns undefined.
 */
function checkBackgroundTrial(project: ProjectConfig, orders: Orders, file: string, deps: BackgroundDeps): AcceptanceTrial | undefined {
  const marker = readMarker(file);
  if (!marker) { rmSync(file, { force: true }); return undefined; }
  const lockFile = file.replace(/\.json$/, '.lock');
  const held = lockHeld(lockFile, markerProbes), now = Date.now();
  const latest = orders.resolveTag(marker.tag) ? latestAcceptanceTrial(orders, marker.tag) : undefined;
  const placeholder = latest?.id === marker.id && latest.reason === BACKGROUND_REASON;
  const running = (): AcceptanceTrial => latest ?? { id: marker.id, fingerprint: marker.fingerprint, report: marker.report, base: '', branch: '', status: 'waiting', at: marker.launched, changed: [], conflicts: [], steps: [], reason: BACKGROUND_REASON };
  if (held && now < Date.parse(marker.deadline)) return running();
  if (!held && now - Date.parse(marker.launched) < BACKGROUND_START_GRACE_MS) return running();
  let why: string;
  if (held) {
    const owner = lockOwner(readFileSync(lockFile, 'utf8'));
    if (owner?.pid && (!owner.host || owner.host === markerProbes.host)) { try { deps.stop(owner.pid, marker.launched); } catch { /* reported below as an orphan either way */ } }
    rmSync(lockFile, { force: true });
    why = `The background acceptance trial ran past its deadline (${marker.deadline}) and was stopped${owner?.pid ? ` (pid ${owner.pid})` : ''}.`;
  } else why = 'The background acceptance trial ended without a result (its process is gone, for instance after a restart).';
  // A child that recorded its result and died before removing its marker needs nothing more.
  if (placeholder || !latest) {
    const problems: string[] = [];
    const scratch = path.resolve(project.state_dir, 'acceptance', `trial-${marker.id}`);
    const timeout = project.accept?.git_timeout_minutes ?? 2;
    for (const args of [...(existsSync(scratch) ? [['worktree', 'remove', '-f', '-f', scratch]] : []), ['worktree', 'prune']]) {
      try { withGitLockRetrySync(() => timedGit(timeout, project.root, ...args)); } catch (e) { problems.push(errorText(e)); }
    }
    if (orders.resolveTag(marker.tag)) {
      const trial: AcceptanceTrial = { ...(latest ?? { fingerprint: marker.fingerprint, report: marker.report, base: '', branch: '', changed: [], conflicts: [], steps: [] }), id: marker.id, status: 'failed', at: new Date().toISOString(), reason: [why, problems.length ? `Scratch cleanup failed: ${problems.join(' | ')}` : ''].filter(Boolean).join('\n'), retryable: true };
      orders.record(marker.tag, 'accept-trial', { ...trial });
    }
  }
  rmSync(file, { force: true });
  return undefined;
}

/** Checks every background trial of the project: orphans of orders no longer awaiting review are recovered too. */
export function sweepBackgroundTrials(project: ProjectConfig, orders: Orders, deps: BackgroundDeps = defaultBackgroundDeps): void {
  const dir = backgroundDir(project);
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) if (name.endsWith('.json')) checkBackgroundTrial(project, orders, path.join(dir, name), deps);
}

/** Background trials of the project whose child runs or is starting. */
function liveBackgroundTrials(project: ProjectConfig): number {
  const dir = backgroundDir(project);
  if (!existsSync(dir)) return 0;
  return readdirSync(dir).filter(name => {
    if (!name.endsWith('.json')) return false;
    const marker = readMarker(path.join(dir, name));
    return !!marker && (lockHeld(path.join(dir, name.replace(/\.json$/, '.lock')), markerProbes) || Date.now() - Date.parse(marker.launched) < BACKGROUND_START_GRACE_MS);
  }).length;
}

/**
 * The non-blocking trial: notices a child that still runs, reuses a finished trial for the same inputs (same retry rules as
 * `trialAcceptance`), or launches a detached child and records a `waiting` trial for it. Never waits for a step.
 */
export function launchAcceptanceTrial(project: ProjectConfig, orders: Orders, tag: string, spawn: TrialSpawn, deps: BackgroundDeps = defaultBackgroundDeps): AcceptanceTrial {
  const canonical = orders.get(tag).order.tag, file = markerFile(project, canonical);
  if (existsSync(file)) {
    const running = checkBackgroundTrial(project, orders, file, deps);
    if (running) return running;
  }
  const planned = planTrial(project, orders, canonical, false, false, AUTOMATIC_RETRY_MS);
  if ('done' in planned) return planned.done;
  const { input, result, record } = planned;
  const slots = input.accept.parallel;
  const held = Array.from({ length: slots }, (_, index) => lockHeld(path.join(project.state_dir, 'acceptance', `trial-${index}.lock`), markerProbes)).filter(Boolean).length;
  if (held >= slots || liveBackgroundTrials(project) >= slots) { result.reason = SLOT_BUSY; return record(); }
  const launched = new Date();
  const marker: BackgroundMarker = { id: result.id, tag: canonical, report: result.report, fingerprint: result.fingerprint, launched: launched.toISOString(), deadline: new Date(launched.getTime() + trialBudgetMs(input.accept, input.doc.order.kind === 'intake')).toISOString(), actor: orders.actor };
  mkdirSync(backgroundDir(project), { recursive: true });
  writeFileAtomic(file, JSON.stringify(marker, null, 2) + '\n');
  // Recorded before the child starts, so its own result is always the newer event.
  result.reason = BACKGROUND_REASON;
  orders.record(canonical, 'accept-trial', { ...result });
  try {
    const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../bin/alba.mjs');
    spawn(process.execPath, [cli, 'acceptance', 'trial-run', canonical, '--id', result.id, '--project', path.resolve(project.file)], {
      cwd: project.root, env: {}, envUnset: [], logFile: path.join(project.state_dir, 'acceptance', `logs-${result.id}`, 'background.log'),
    });
  } catch (e) {
    rmSync(file, { force: true });
    const failed: AcceptanceTrial = { ...result, status: 'failed', at: new Date().toISOString(), reason: `Could not start the background acceptance trial: ${errorText(e)}`, retryable: true };
    orders.record(canonical, 'accept-trial', { ...failed });
    return failed;
  }
  return result;
}

/**
 * The child's side (`alba acceptance trial-run`): runs the trial the marker names, inline, then removes the marker. Returns
 * undefined when the marker names another trial (the launcher gave up on this one, or a newer trial was launched).
 */
export function runBackgroundTrial(project: ProjectConfig, orders: Orders, tag: string, id: string): AcceptanceTrial | undefined {
  const canonical = orders.get(tag).order.tag, file = markerFile(project, canonical);
  const marker = readMarker(file);
  if (marker?.id !== id) return undefined;
  const release = tryLock(markerLock(project, canonical));
  if (!release) return undefined;
  try {
    if (readMarker(file)?.id !== id) return undefined;
    const as = marker.actor && marker.actor !== orders.actor ? new Orders(orders.store, undefined, marker.actor) : orders;
    return attemptWith(project, as, canonical, () => trialAcceptance(project, as, canonical, false, false, AUTOMATIC_RETRY_MS, id));
  } finally {
    try { if (readMarker(file)?.id === id) rmSync(file, { force: true }); } finally { release(); }
  }
}

function requireCleanBase(project: ProjectConfig): string {
  if (git(project.root, 'symbolic-ref', '-q', 'HEAD') !== baseRefOf(project)) throw new Error('Acceptance requires the base checkout on the base branch.');
  if (git(project.root, 'status', '--porcelain=v1', '--untracked-files=all')) throw new Error('Acceptance refuses a dirty base checkout.');
  return git(project.root, 'rev-parse', 'HEAD');
}

/** The approval boundary: retry stale inputs, then merge only the exact commits that passed. */
export function mergeAcceptance(project: ProjectConfig, orders: Orders, tag: string, findings = '', reviewer = orders.actor, override = false): { acceptFile: string; merge: string; accept: string } {
  const target = orders.get(tag);
  if (target.order.parent || target.actions.some(a => a.kind === 'accept-split')) throw new Error('Split orders use parent integration and manual base merging.');
  if (override && findings.trim().length < 10) throw new Error('An override approval needs a note of at least 10 characters.');
  const release = lock(project, 'merge');
  if (!release) throw new Error('Another acceptance merge is running.');
  let journal: MergeJournal | undefined;
  const acceptFile = path.join(project.work_orders, `${tag}.accept.md`);
  const record = (next: MergeJournal) => { journal = next; writeJournal(project, next); };
  try {
    recoverJournal(project, orders);
    if (reviewer === 'producer') assertIndependentCheckPassed(project, orders, tag);
    assertNoOpenRun(orders, tag);
    const original = requireCleanBase(project);
    const trial = trialAcceptance(project, orders, tag, false, override);
    if (trial.status !== 'passed') throw new Error(`Acceptance trial ${trial.status}: ${trial.reason ?? ''}`);
    const current = inputs(project, orders, tag, override);
    if (requireCleanBase(project) !== trial.base || current.key !== trial.fingerprint) throw new Error('Acceptance inputs changed during the trial; retry approval.');
    if (reviewer === 'producer') assertIndependentCheckPassed(project, orders, tag);
    assertNoOpenRun(orders, tag);
    const config = current.accept;
    // Load the template before touching Git, so a missing template cannot leave a merge behind.
    const template = config.note_template ? readFileSync(config.note_template, 'utf8') : '# Acceptance: {tag} — {title}\n\nMerge: {merge_commit}\nReviewer: {reviewer}\n\n{step_results}\n\n{findings}\n';
    if (existsSync(acceptFile)) throw new Error('An acceptance note already exists; review it before merging.');
    const fill: Record<string, string> = { tag, title: current.doc.order.title, merge_commit: '', reviewer, findings, step_results: trial.steps.map(s => `- ${s.name}: ${s.status} (${s.duration_ms} ms)`).join('\n') };
    const expand = (text: string) => text.replace(/\{(\w+)\}/g, (_, key: string) => fill[key] ?? '');
    // From here every step is written down first, so a failure (or a process that dies) rolls back to `original`.
    record({ tag, at: new Date().toISOString(), original, branch: trial.branch });
    orders.record(tag, 'accept-merge-started', { original, branch: trial.branch, trial: trial.id });
    const conflicts = mergeWithRules(project, project.root, trial.branch, config);
    if (conflicts.length) throw new Error(`Unknown conflicts: ${conflicts.join(', ')}`);
    git(project.root, 'commit', '-m', expand(config.merge_message));
    const merge = git(project.root, 'rev-parse', 'HEAD'); fill.merge_commit = merge;
    record({ ...journal!, merge, note: acceptFile });
    writeFileSync(acceptFile, expand(template), { encoding: 'utf8', flag: 'wx' });
    for (const [index, command] of config.post_merge.entries()) {
      const result = runCommand(command.map(expand), project.root, 60, path.join(trial.log_dir!, `post-${index + 1}.log`), `post_merge ${index + 1}`);
      orders.record(tag, 'accept-post-merge', { merge, ...result });
      if (result.status === 'failed') throw new Error(`${result.name} failed: ${result.tail}`);
    }
    if (config.push) {
      const target = pushTarget(project), timeout = config.git_timeout_minutes ?? 2;
      const before = timedGit(timeout, project.root, 'ls-remote', target.remote, target.ref).split(/\s+/)[0] ?? '';
      record({ ...journal!, push: { ...target, before } });
      timedGit(timeout, project.root, 'push', target.remote, `${merge}:${target.ref}`);
      record({ ...journal!, push: { ...target, before, done: true } });
    }
    // The approval itself: library changes read from the merge, the merged record and the approve action, in one transaction.
    assertNoOpenRun(orders, tag);
    approveInTransaction(project, orders, () => {
      acceptDesignChanges(project, orders, tag, override, findings, { commit: merge, pinned: current.pins });
      orders.record(tag, 'accept-merged', { merge, trial: trial.id, acceptFile, reviewer, changed: trial.changed });
      orders.act(tag, 'approve', { note: findings, ...(override ? { override: true } : {}) });
    });
    unlinkSync(journalFile(project));
    return { acceptFile, merge, accept: 'Acceptance pipeline passed' };
  } catch (e) {
    const reason = e instanceof DesignAcceptanceError ? e.message : errorText(e);
    // The design step's own record was rolled back with the transaction: keep why it refused.
    if (e instanceof DesignAcceptanceError) orders.record(tag, 'accept-step', { name: 'design-changesets', status: 'failed', duration_ms: 0, reason });
    if (!journal) {
      // A trial that is only waiting (lint not yet passed, another trial holds the slot) is not a failed merge. It is recorded
      // once per reason, so a caller that retries approval in a loop does not bury the real failures.
      if (/^Acceptance trial waiting:/.test(reason)) {
        const last = orders.store.events({ tag }).filter(x => x.type === 'accept-merge-waiting' || x.type === 'accept-merge-failed' || x.type === 'accept-merged').at(-1);
        if (last?.type !== 'accept-merge-waiting' || last.data?.reason !== reason) orders.record(tag, 'accept-merge-waiting', { reason });
      } else orders.record(tag, 'accept-merge-failed', { reason, rollback: '' });
      throw e instanceof DesignAcceptanceError ? e : new Error(reason);
    }
    const problems = rollbackMerge(project, orders, journal);
    if (!problems) unlinkSync(journalFile(project));
    const rollback = problems ? `; rollback needs attention: ${problems}` : '';
    orders.record(tag, 'accept-merge-failed', { reason, rollback, original: journal.original, ...(journal.merge ? { merge: journal.merge } : {}) });
    if (e instanceof DesignAcceptanceError && !problems) throw e;
    throw new Error(reason + rollback);
  } finally { release(); }
}

/**
 * Runs the approval's state changes (library changes, records, the approve action) in one store transaction, so a failure
 * leaves none of them. The design library shares the project's state store; an Orders on another store runs them in order.
 */
export function approveInTransaction(project: ProjectConfig, orders: Orders, change: () => void): void {
  if (project.design?.enabled && orders.store !== stateStore(project)) { change(); return; }
  orders.store.transaction(change);
}
