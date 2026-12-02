import { execFileSync } from 'node:child_process';

/**
 * The tip of every local branch of a repository, read with one `git for-each-ref` instead of one `git rev-parse` per order.
 * On a busy machine starting a git process can take seconds; a pass over a few hundred orders spent most of a tick there.
 * Keys are full ref names (`refs/heads/<branch>`), values commit ids.
 */
export type BranchTips = ReadonlyMap<string, string>;

export type BranchTipsReader = (root: string) => BranchTips;

export const readBranchTips: BranchTipsReader = root => {
  const out = execFileSync('git', ['--no-optional-locks', '-C', root, 'for-each-ref', '--format=%(objectname) %(refname)', 'refs/heads'], {
    encoding: 'utf8', windowsHide: true, timeout: 120_000, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
  });
  return parseBranchTips(out);
};

export function parseBranchTips(text: string): Map<string, string> {
  const tips = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const cut = line.indexOf(' ');
    if (cut <= 0) continue;
    tips.set(line.slice(cut + 1).trim(), line.slice(0, cut));
  }
  return tips;
}

export const branchRef = (branch: string): string => (branch.startsWith('refs/') ? branch : `refs/heads/${branch}`);

/**
 * Branch tips read at most once per repository for the life of the returned lookup (one pass, one tick, one request).
 * A failed read is retried on the next lookup; `tip` then throws like a missing branch would.
 */
export function branchTipsOnce(read: BranchTipsReader = readBranchTips): { tips(root: string): BranchTips; tip(root: string, branch: string): string | undefined } {
  const seen = new Map<string, BranchTips>();
  const tips = (root: string): BranchTips => {
    let hit = seen.get(root);
    if (!hit) { hit = read(root); seen.set(root, hit); }
    return hit;
  };
  return { tips, tip: (root, branch) => tips(root).get(branchRef(branch)) };
}
