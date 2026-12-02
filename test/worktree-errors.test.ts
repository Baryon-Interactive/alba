import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { git, gitFailure } from '../src/run/worktree.ts';

test('a git failure keeps every line of stderr except progress, on one line', () => {
  const why = gitFailure({ status: 128, signal: null, stderr: "Preparing worktree (checking out 'perf-ue1')\nUpdating files:  45% (900/2000)\rUpdating files: 100% (2000/2000), done.\nerror: unable to create file Content/Big.uasset: No space left on device\nfatal: could not reset index file\n" });
  assert.equal(why, 'error: unable to create file Content/Big.uasset: No space left on device | fatal: could not reset index file');
  assert.doesNotMatch(why, /\n/);
});

test('a git command stopped by its timeout says so, with what it printed', () => {
  const why = gitFailure({ code: 'ETIMEDOUT', signal: 'SIGTERM', status: null, stderr: "Preparing worktree (new branch 'x')\n" }, 900_000);
  assert.equal(why, "Preparing worktree (new branch 'x') | stopped after 900 s without finishing");
  assert.equal(gitFailure({ signal: 'SIGTERM', status: null, stderr: '' }), 'stopped (SIGTERM)');
  assert.equal(gitFailure({ status: 1, signal: null, stderr: '' }), 'exit code 1');
});

test('a failed worktree add reports the real cause, not "Preparing worktree"', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'alba-wt-err-'));
  try {
    const root = path.join(dir, 'repo');
    mkdirSync(root);
    const run = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    run('init', '-q', '-b', 'main'); run('config', 'user.name', 'T'); run('config', 'user.email', 't@example.com');
    writeFileSync(path.join(root, 'a.txt'), 'a\n'); run('add', '.'); run('commit', '-qm', 'a');
    run('worktree', 'add', '-q', '-b', 'taken', path.join(dir, 'first'));
    // The branch is checked out in another worktree: git prints "Preparing worktree" and then the reason.
    assert.throws(() => git(root, ['worktree', 'add', path.join(dir, 'second'), 'taken']), (e: Error) => {
      assert.match(e.message, /already (checked out|used by worktree)/);
      assert.doesNotMatch(e.message, /Preparing worktree/);
      return true;
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
