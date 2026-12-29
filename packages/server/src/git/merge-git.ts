import type { WorkspaceMergeTimeout } from '@agent-tower/shared';
import { execGit, GitError } from './git-cli.js';

// Large checkouts and project hooks may run for minutes. Only merge operations
// opt in, and every command still runs under the normal process-tree owner.
const MERGE_COMMAND_TIMEOUT_MS = 5 * 60_000;

export class MergeTimeoutError extends GitError {
  readonly details: WorkspaceMergeTimeout;

  constructor(command: string, committedSha?: string) {
    const advice = committedSha
      ? `Commit ${committedSha} was created. Check the branches and working tree before continuing.`
      : 'Check the target branch and staged changes before retrying.';
    super(`git ${command} timed out after ${MERGE_COMMAND_TIMEOUT_MS / 1000} seconds. ${advice}`, 'ETIMEDOUT');
    this.details = { command, timeoutMs: MERGE_COMMAND_TIMEOUT_MS, committedSha };
  }
}

export const execMergeGit: typeof execGit = async (cwd, args, options) => {
  try {
    return await execGit(cwd, args, { ...options, timeout: MERGE_COMMAND_TIMEOUT_MS });
  } catch (error) {
    if (error instanceof GitError && error.code === 'ETIMEDOUT') {
      throw new MergeTimeoutError(args[0]);
    }
    throw error;
  }
};

export async function readMergeHeads(cwd: string, sourceBranch: string) {
  const sourceRef = `refs/heads/${sourceBranch}`;
  const output = await execMergeGit(cwd, ['rev-parse', 'HEAD', sourceRef, `${sourceRef}^{tree}`]);
  const [target, source, sourceTree] = output.trim().split('\n');
  return { sourceBranch, sourceRef, target, source, sourceTree };
}

type MergeHeads = Awaited<ReturnType<typeof readMergeHeads>>;

/**
 * Git may already have written the commit when a post-commit or post-merge hook
 * times out. Never replay the write. Accept only the intended commit on the
 * expected branch. A squash here is only allowed when the target is an ancestor,
 * so the result should have the source tree and a single parent.
 */
export async function commitMerge(
  cwd: string,
  targetBranch: string,
  before: MergeHeads,
  message: string,
  strategy: 'squash' | 'no_ff',
): Promise<string> {
  const squash = strategy === 'squash';
  try {
    await execMergeGit(cwd, squash
      ? ['commit', '-m', message]
      : ['merge', '--no-ff', before.sourceBranch, '-m', message]);
    return (await execMergeGit(cwd, ['rev-parse', 'HEAD'])).trim();
  } catch (error) {
    if (!(error instanceof MergeTimeoutError)) throw error;

    // Keep recovery probes read-only and bounded by the normal short timeout.
    const ref = `refs/heads/${targetBranch}`;
    const branch = await execGit(cwd, ['symbolic-ref', '-q', 'HEAD']).catch(() => null);
    if (branch?.trim() !== ref) throw error;
    const log = await execGit(cwd, ['log', '-1', '--no-show-signature', '--format=%H%n%P%n%T%n%B', ref, '--']).catch(() => null);
    if (!log) throw error;
    const [sha, parents, tree, ...body] = log.split('\n');
    const expectedParents = squash ? before.target : `${before.target} ${before.source}`;
    if (!sha || parents !== expectedParents || (squash && tree !== before.sourceTree)
      || body.join('\n').trim() !== message.trim()) throw error;
    // A different writer can advance either branch while a hook is running.
    const heads = await execGit(cwd, ['rev-parse', 'HEAD', before.sourceRef]).catch(() => null);
    if (heads?.trim() !== `${sha}\n${before.source}`) throw error;
    return sha;
  }
}

export async function advanceTaskBranch(cwd: string, before: MergeHeads, sha: string) {
  try {
    // Never overwrite a new task commit made during a long-running merge.
    await execMergeGit(cwd, ['update-ref', before.sourceRef, sha, before.source]);
  } catch (error) {
    if (!(error instanceof MergeTimeoutError)) throw error;
    const current = await execGit(cwd, ['rev-parse', '--verify', before.sourceRef]).catch(() => null);
    if (current?.trim() !== sha) throw new MergeTimeoutError('update-ref', sha);
  }
}

export async function restoreMergeCheckout(cwd: string, branch: string, detachedHead: string | null, sha: string) {
  try {
    await execMergeGit(cwd, detachedHead ? ['checkout', '--detach', detachedHead] : ['checkout', branch]);
  } catch (error) {
    if (!(error instanceof MergeTimeoutError)) throw error;
    const current = await execGit(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => null);
    const head = detachedHead ? await execGit(cwd, ['rev-parse', 'HEAD']).catch(() => null) : null;
    if (current?.trim() !== branch || (detachedHead && head?.trim() !== detachedHead)) {
      throw new MergeTimeoutError('checkout', sha);
    }
  }
}
