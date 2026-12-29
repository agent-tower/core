import path from 'path';
import fs from 'fs/promises';
import { ConflictOp } from '@agent-tower/shared';
import type { GitOperationStatus } from '@agent-tower/shared';
import { notifyWorkspaceGitOperation } from './git-operation-events.js';
import {
  advanceTaskBranch,
  commitMerge,
  execMergeGit,
  MergeTimeoutError,
  readMergeHeads,
  restoreMergeCheckout,
} from './merge-git.js';
import {
  execGit,
  type ExecGitOptions,
  isValidBranchName,
  GitError,
  BranchExistsError,
  BranchNotFoundError,
  InvalidBranchNameError,
  WorktreeDirtyError,
  MergeConflictError,
  BranchesDivergedError,
  RebaseInProgressError,
} from './git-cli.js';

// Re-export error types for consumers
export {
  GitError,
  BranchExistsError,
  BranchNotFoundError,
  InvalidBranchNameError,
  WorktreeDirtyError,
  MergeConflictError,
  BranchesDivergedError,
  RebaseInProgressError,
} from './git-cli.js';

// ─── Types ────────────────────────────────────────────────────────────────────

export interface WorktreeInfo {
  /** Absolute path to the worktree directory */
  path: string;
  /** HEAD commit hash */
  head: string;
  /** Branch name (empty for detached HEAD) */
  branch: string;
  /** Whether this is the bare/main worktree */
  bare: boolean;
}

export interface BranchStatus {
  ahead: number;
  behind: number;
}

export interface WorktreeStatus {
  /** Number of staged + unstaged modified files */
  changedFiles: number;
  /** Number of untracked files */
  untrackedFiles: number;
}

export interface DiffResult {
  /** Full diff output */
  diff: string;
  /** Summary stat output */
  stat: string;
}

export interface WorktreeRemoveResult {
  /** Outcome of the remove attempt. */
  status: 'removed' | 'missing' | 'stale_removed' | 'unregistered';
  /** Absolute path that was checked/removed. */
  path: string;
  /** Whether the path is under this project's managed .worktrees directory. */
  managed: boolean;
}

export interface BranchDeleteOptions {
  /** Branches that must never be deleted, such as the project main/base branch. */
  protectedBranches?: Array<string | null | undefined>;
}

export interface BranchDeleteResult {
  /** Outcome of the delete attempt. */
  status: 'deleted' | 'empty' | 'protected' | 'missing' | 'checked_out' | 'failed';
  /** Normalized branch name that was evaluated. */
  branchName: string;
  /** Optional detail for checked_out/failed outcomes. */
  reason?: string;
}

// ─── WorktreeManager ──────────────────────────────────────────────────────────

// `git worktree add` checks out the whole tree; large repositories exceed the
// default 30 s git timeout (observed: 343 MiB checkout aborted at 39 %).
const WORKTREE_CREATE_TIMEOUT_MS = 180_000;

export class WorktreeManager {
  private repoPath: string;
  private worktreeBaseDir: string;

  constructor(repoPath: string) {
    this.repoPath = repoPath;
    this.worktreeBaseDir = path.resolve(repoPath, '..', '.worktrees');
  }

  // ── Read-only Queries ───────────────────────────────────────────────────────

  /**
   * List all worktrees with parsed metadata.
   * Parses `git worktree list --porcelain` output.
   */
  async listWorktrees(): Promise<WorktreeInfo[]> {
    const result = await execGit(this.repoPath, ['worktree', 'list', '--porcelain']);
    return this.parseWorktreeListOutput(result);
  }

  /**
   * Get branch divergence status (ahead/behind) relative to a base branch.
   */
  async getBranchStatus(branchName: string, baseBranch: string, git = execGit): Promise<BranchStatus> {
    await this.ensureBranchExists(branchName, git);
    await this.ensureBranchExists(baseBranch, git);

    const output = await git(this.repoPath, [
      'rev-list',
      '--left-right',
      '--count',
      `${baseBranch}...${branchName}`,
    ]);

    const parts = output.trim().split(/\s+/);
    const behind = parseInt(parts[0] ?? '0', 10);
    const ahead = parseInt(parts[1] ?? '0', 10);

    return { ahead, behind };
  }

  /**
   * Get the working tree status of a worktree (changed + untracked file counts).
   */
  async getWorktreeStatus(worktreePath: string, git = execGit): Promise<WorktreeStatus> {
    const output = await git(worktreePath, ['status', '--porcelain'], { optionalLocks: false });
    const lines = output.split('\n').filter((l) => l.length > 0);

    let changedFiles = 0;
    let untrackedFiles = 0;

    for (const line of lines) {
      if (line.startsWith('??')) {
        untrackedFiles++;
      } else {
        changedFiles++;
      }
    }

    return { changedFiles, untrackedFiles };
  }

  /**
   * Check whether a worktree has no uncommitted changes.
   */
  async isWorktreeClean(worktreePath: string, git = execGit): Promise<boolean> {
    const status = await this.getWorktreeStatus(worktreePath, git);
    return status.changedFiles === 0 && status.untrackedFiles === 0;
  }

  /**
   * Check whether a branch exists (local).
   */
  async checkBranchExists(branchName: string, git = execGit): Promise<boolean> {
    try {
      await git(this.repoPath, ['rev-parse', '--verify', `refs/heads/${branchName}`]);
      return true;
    } catch (error) {
      if (error instanceof MergeTimeoutError) throw error;
      return false;
    }
  }

  // ── Write Operations ────────────────────────────────────────────────────────

  /**
   * Delete a local branch when it is safe to discard.
   *
   * This intentionally skips protected base branches, missing branches, and
   * branches currently checked out in the main repo or any registered worktree.
   */
  async deleteBranchIfSafe(
    branchName: string | null | undefined,
    options: BranchDeleteOptions = {},
  ): Promise<BranchDeleteResult> {
    const normalizedBranch = branchName?.trim() ?? '';
    if (!normalizedBranch) {
      return { status: 'empty', branchName: normalizedBranch };
    }

    const protectedBranches = new Set(
      ['main', 'master', ...(options.protectedBranches ?? [])]
        .map((branch) => branch?.trim())
        .filter((branch): branch is string => Boolean(branch))
    );
    if (protectedBranches.has(normalizedBranch)) {
      return { status: 'protected', branchName: normalizedBranch };
    }

    const exists = await this.checkBranchExists(normalizedBranch);
    if (!exists) {
      return { status: 'missing', branchName: normalizedBranch };
    }

    const currentBranch = await this.getCurrentBranch();
    if (currentBranch === normalizedBranch) {
      return {
        status: 'checked_out',
        branchName: normalizedBranch,
        reason: 'branch is checked out in the main repository',
      };
    }

    const checkedOutWorktree = await this.findWorktreeForBranch(normalizedBranch);
    if (checkedOutWorktree) {
      return {
        status: 'checked_out',
        branchName: normalizedBranch,
        reason: `branch is checked out at ${checkedOutWorktree.path}`,
      };
    }

    try {
      await execGit(this.repoPath, ['branch', '-D', normalizedBranch]);
      return { status: 'deleted', branchName: normalizedBranch };
    } catch (err) {
      return {
        status: 'failed',
        branchName: normalizedBranch,
        reason: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * Create a new worktree with a new branch.
   *
   * - Validates branch name
   * - Checks branch does not already exist
   * - Creates the worktree base directory if needed
   */
  async create(branchName: string, startPoint?: string): Promise<string> {
    // Validate branch name
    const validation = isValidBranchName(branchName);
    if (!validation.valid) {
      throw new InvalidBranchNameError(branchName, validation.reason);
    }

    // Check branch does not already exist
    const exists = await this.checkBranchExists(branchName);
    if (exists) {
      throw new BranchExistsError(branchName);
    }

    const worktreePath = path.join(this.worktreeBaseDir, branchName);
    await fs.mkdir(this.worktreeBaseDir, { recursive: true });

    try {
      const args = ['worktree', 'add', '-b', branchName, worktreePath];
      if (startPoint) {
        args.push(startPoint);
      }
      await execGit(this.repoPath, args, { timeout: WORKTREE_CREATE_TIMEOUT_MS });
    } catch (err) {
      // Wrap with more context
      if (err instanceof GitError) {
        throw new GitError(
          `Failed to create worktree for branch '${branchName}': ${err.message}`,
          'WORKTREE_CREATE_FAILED'
        );
      }
      throw err;
    }

    notifyWorkspaceGitOperation([worktreePath], true);
    return worktreePath;
  }

  /**
   * Remove a worktree. If the worktree does not exist, this is a no-op.
   */
  async remove(worktreePath: string): Promise<WorktreeRemoveResult> {
    const targetPath = path.resolve(worktreePath);
    const managed = await this.isManagedWorktreePath(targetPath);
    const pathExists = await this.pathExists(targetPath);

    if (!pathExists) {
      // Worktree directory doesn't exist — run prune to clean up stale refs, then return
      await this.prune();
      return { status: 'missing', path: targetPath, managed };
    }

    const worktrees = await this.listWorktrees();
    const registered = await this.isRegisteredWorktreePath(targetPath, worktrees);
    if (!registered) {
      return this.removeUnregisteredPath(targetPath, managed, worktrees);
    }

    try {
      await execGit(this.repoPath, ['worktree', 'remove', targetPath, '--force']);
      return { status: 'removed', path: targetPath, managed };
    } catch (err) {
      // Re-check Git's registry instead of matching localized stderr text.
      let stillRegistered = true;
      try {
        stillRegistered = await this.isRegisteredWorktreePath(targetPath);
      } catch {
        throw err;
      }

      if (stillRegistered) {
        throw err;
      }
    }

    const stillExists = await this.pathExists(targetPath);
    if (!stillExists) {
      await this.prune();
      return { status: 'missing', path: targetPath, managed };
    }

    return this.removeUnregisteredPath(targetPath, managed, await this.listWorktrees());
  }

  /**
   * Ensure a worktree exists for an existing branch. If the worktree directory
   * is already valid, return its path. Otherwise, recreate it.
   *
   * Used when reactivating a MERGED workspace — the branch was preserved via
   * update-ref but the worktree directory was removed.
   *
   * 参考: vibe-kanban crates/services/src/services/worktree_manager.rs:93-123
   */
  async ensureWorktreeExists(branchName: string): Promise<string> {
    await this.ensureBranchExists(branchName);

    const worktreePath = path.join(this.worktreeBaseDir, branchName);

    // Check if worktree already exists and is valid
    const pathExists = await fs.access(worktreePath).then(() => true).catch(() => false);
    if (pathExists) {
      const gitFileExists = await fs.access(path.join(worktreePath, '.git')).then(() => true).catch(() => false);
      if (gitFileExists) {
        return worktreePath;
      }
      // Invalid directory — clean up first
      await this.remove(worktreePath);
    }

    // Prune stale worktree references
    await this.prune();

    // Create worktree from existing branch (no -b flag)
    await fs.mkdir(this.worktreeBaseDir, { recursive: true });
    try {
      await execGit(this.repoPath, ['worktree', 'add', worktreePath, branchName], { timeout: WORKTREE_CREATE_TIMEOUT_MS });
    } catch (err) {
      if (err instanceof GitError) {
        throw new GitError(
          `Failed to recreate worktree for branch '${branchName}': ${err.message}`,
          'WORKTREE_RECREATE_FAILED'
        );
      }
      throw err;
    }

    notifyWorkspaceGitOperation([worktreePath], true);
    return worktreePath;
  }

  /**
   * Get the diff of a worktree branch against a base branch.
   * Returns both the full diff and a stat summary.
   */
  async getDiff(worktreePath: string, baseBranch: string): Promise<string>;
  async getDiff(worktreePath: string, baseBranch: string, options: { withStat: true }): Promise<DiffResult>;
  async getDiff(
    worktreePath: string,
    baseBranch: string,
    options?: { withStat: boolean }
  ): Promise<string | DiffResult> {
    const diff = await execGit(worktreePath, ['diff', baseBranch]);

    if (options?.withStat) {
      const stat = await execGit(worktreePath, ['diff', '--stat', baseBranch]);
      return { diff, stat };
    }

    return diff;
  }

  /**
   * Squash-merge a worktree branch into the target branch.
   *
   * Performs the following steps:
   * 1. Verify the worktree is clean
   * 2. Check branch divergence — fail if base branch has advanced
   * 3. Checkout target branch in the main repo
   * 4. Execute `git merge --squash --no-commit <task_branch>`
   * 5. Commit the squash merge
   * 6. Advance the task branch and restore the original checkout if requested
   */
  async merge(
    worktreePath: string,
    targetBranch: string,
    options?: { commitMessage?: string; targetWorktreePath?: string; restoreOriginalBranch?: boolean }
  ): Promise<{ sha: string; taskBranch: string }> {
    try {
      return await this.performMerge(worktreePath, targetBranch, options);
    } finally {
      notifyWorkspaceGitOperation([worktreePath, options?.targetWorktreePath ?? this.repoPath]);
    }
  }

  private async performMerge(
    worktreePath: string,
    targetBranch: string,
    options?: { commitMessage?: string; targetWorktreePath?: string; restoreOriginalBranch?: boolean }
  ): Promise<{ sha: string; taskBranch: string }> {
    const mergeStart = performance.now();
    const step = (label: string, start: number) =>
      console.log(`[WorktreeManager.merge] ${label}: ${(performance.now() - start).toFixed(0)}ms`);

    // Determine the current branch of the worktree
    let t = performance.now();
    const currentBranchRaw = await execMergeGit(worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD']);
    const taskBranch = currentBranchRaw.trim();
    step('rev-parse branch', t);

    // 1. Check worktree is clean
    t = performance.now();
    const clean = await this.isWorktreeClean(worktreePath, execMergeGit);
    step('isWorktreeClean', t);
    if (!clean) {
      throw new WorktreeDirtyError(worktreePath);
    }

    // 2. Check branch divergence
    t = performance.now();
    const status = await this.getBranchStatus(taskBranch, targetBranch, execMergeGit);
    step('getBranchStatus', t);
    if (status.behind > 0) {
      throw new BranchesDivergedError(taskBranch, targetBranch, status.ahead, status.behind);
    }

    const targetPath = options?.targetWorktreePath ?? this.repoPath;
    const originalBranch = options?.restoreOriginalBranch && !options.targetWorktreePath
      ? (await execMergeGit(this.repoPath, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim() : null;
    const originalHead = originalBranch === 'HEAD'
      ? (await execMergeGit(this.repoPath, ['rev-parse', 'HEAD'])).trim() : null;
    if (originalBranch && !(await this.isWorktreeClean(this.repoPath, execMergeGit))) throw new WorktreeDirtyError(this.repoPath);
    if (options?.targetWorktreePath) {
      const actualBranch = (await execMergeGit(targetPath, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
      if (actualBranch !== targetBranch) throw new Error('Merge target workspace branch changed. Refresh before merging.');
      if (!(await this.isWorktreeClean(targetPath, execMergeGit))) throw new WorktreeDirtyError(targetPath);
    }

    // 3. Use the existing target worktree when its branch is already checked out.
    t = performance.now();
    if (!options?.targetWorktreePath) await execMergeGit(this.repoPath, ['checkout', targetBranch]);
    step('checkout target', t);

    // 4. Squash merge (no commit yet)
    t = performance.now();
    const before = await readMergeHeads(targetPath, taskBranch);
    try {
      await execMergeGit(targetPath, [
        'merge',
        '--squash',
        '--no-commit',
        taskBranch,
      ]);
    } catch (err) {
      if (err instanceof GitError && !(err instanceof MergeTimeoutError)) {
        // Check for merge conflicts
        const conflictedFiles = await this.getConflictedFilesIn(targetPath, execMergeGit);
        if (conflictedFiles.length > 0) {
          // Abort the merge to leave the repo clean
          const mergeAborted = await execMergeGit(targetPath, ['merge', '--abort']).then(() => true).catch(() => {
            // merge --abort may fail if no merge in progress, ignore
            return false;
          });
          throw new MergeConflictError(conflictedFiles, ConflictOp.MERGE, {
            mergeAborted,
            mergeStrategy: 'squash',
            sourceBranch: taskBranch,
            targetBranch,
            sourceWorktreePath: worktreePath,
            targetWorktreePath: targetPath,
          });
        }
      }
      throw err;
    }
    step('squash merge', t);

    // 5. Commit the squash
    t = performance.now();
    const message =
      options?.commitMessage ?? `squash merge branch '${taskBranch}'`;
    const sha = await commitMerge(targetPath, targetBranch, before, message, 'squash');
    step('commit', t);

    // 6. Update task branch ref to point to the merge commit.
    //    This allows future work to continue from the merged state without conflicts.
    //    参考: vibe-kanban crates/git/src/lib.rs:873-879
    t = performance.now();
    await advanceTaskBranch(this.repoPath, before, sha);
    step('update-ref', t);
    if (originalBranch && originalBranch !== targetBranch) {
      await restoreMergeCheckout(this.repoPath, originalBranch, originalHead, sha);
    }

    // Worktree 目录不在此处删除，由 WorkspaceService.cleanup() 统一清理。
    // 避免 merge 同步等待大量文件删除（node_modules 等）。

    console.log(`[WorktreeManager.merge] TOTAL: ${(performance.now() - mergeStart).toFixed(0)}ms`);
    return { sha, taskBranch };
  }

  /**
   * Merge a child workspace branch into its parent workspace branch.
   *
   * This keeps the parent workspace branch as the integration branch for a
   * TeamRun. The merge commit is created in the parent worktree with --no-ff.
   */
  async mergeIntoWorktree(
    sourceWorktreePath: string,
    targetWorktreePath: string,
    options?: { commitMessage?: string }
  ): Promise<{ sha: string; sourceBranch: string; targetBranch: string }> {
    try {
      return await this.performMergeIntoWorktree(sourceWorktreePath, targetWorktreePath, options);
    } finally {
      notifyWorkspaceGitOperation([sourceWorktreePath, targetWorktreePath]);
    }
  }

  private async performMergeIntoWorktree(
    sourceWorktreePath: string,
    targetWorktreePath: string,
    options?: { commitMessage?: string }
  ): Promise<{ sha: string; sourceBranch: string; targetBranch: string }> {
    const sourceBranch = (await execMergeGit(sourceWorktreePath, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
    const targetBranch = (await execMergeGit(targetWorktreePath, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();

    if (!(await this.isWorktreeClean(sourceWorktreePath, execMergeGit))) {
      throw new WorktreeDirtyError(sourceWorktreePath);
    }

    if (!(await this.isWorktreeClean(targetWorktreePath, execMergeGit))) {
      throw new WorktreeDirtyError(targetWorktreePath);
    }

    const before = await readMergeHeads(targetWorktreePath, sourceBranch);
    let sha: string;
    try {
      const message = options?.commitMessage ?? `merge branch '${sourceBranch}' into '${targetBranch}'`;
      sha = await commitMerge(targetWorktreePath, targetBranch, before, message, 'no_ff');
    } catch (err) {
      if (err instanceof GitError && !(err instanceof MergeTimeoutError)) {
        const conflictedFiles = await this.getConflictedFilesIn(targetWorktreePath, execMergeGit);
        if (conflictedFiles.length > 0) {
          const mergeAborted = await execMergeGit(targetWorktreePath, ['merge', '--abort']).then(() => true).catch(() => {
            // merge --abort may fail if no merge in progress, ignore
            return false;
          });
          throw new MergeConflictError(conflictedFiles, ConflictOp.MERGE, {
            mergeAborted,
            mergeStrategy: 'no_ff',
            sourceBranch,
            targetBranch,
            sourceWorktreePath,
            targetWorktreePath,
          });
        }
      }
      throw err;
    }

    return { sha, sourceBranch, targetBranch };
  }

  /**
   * Prune stale worktree references.
   */
  async prune(): Promise<void> {
    await execGit(this.repoPath, ['worktree', 'prune']);
  }

  // ── Rebase & Git Operation Status ──────────────────────────────────────────

  /**
   * Rebase the current branch in the worktree onto the latest base branch.
   * Uses `git rebase --onto <baseBranch> <mergeBase> <taskBranch>`.
   *
   * - If a rebase is already in progress, throws RebaseInProgressError
   * - On conflict, throws MergeConflictError with ConflictOp.REBASE (preserves rebase state)
   * - On non-conflict failure, auto-aborts to keep repo clean
   */
  async rebase(worktreePath: string, baseBranch: string): Promise<void> {
    try {
      await this.performRebase(worktreePath, baseBranch);
    } finally {
      notifyWorkspaceGitOperation([worktreePath]);
    }
  }

  private async performRebase(worktreePath: string, baseBranch: string): Promise<void> {
    // Pre-check 1: worktree must be clean (no uncommitted tracked changes)
    if (!(await this.isWorktreeClean(worktreePath))) {
      throw new WorktreeDirtyError(worktreePath);
    }

    // Pre-check 2: no rebase already in progress
    if (await this.isRebaseInProgress(worktreePath)) {
      throw new RebaseInProgressError();
    }

    // Get current branch name
    const currentBranchRaw = await execGit(worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD']);
    const taskBranch = currentBranchRaw.trim();

    // Calculate merge-base
    const mergeBaseRaw = await execGit(worktreePath, ['merge-base', baseBranch, taskBranch]);
    const mergeBase = mergeBaseRaw.trim();

    try {
      await execGit(worktreePath, ['rebase', '--onto', baseBranch, mergeBase, taskBranch]);
    } catch (err) {
      // Check if it's a conflict
      if (await this.isRebaseInProgress(worktreePath)) {
        const conflictedFiles = await this.getConflictedFilesIn(worktreePath);
        if (conflictedFiles.length > 0) {
          throw new MergeConflictError(conflictedFiles, ConflictOp.REBASE);
        }
      }

      // Non-conflict failure: auto-abort to keep repo clean
      try {
        await execGit(worktreePath, ['rebase', '--abort']);
      } catch {
        // ignore abort failure
      }
      throw err;
    }
  }

  /**
   * Get the current Git operation status of a worktree.
   */
  async getGitOperationStatus(worktreePath: string, baseBranch: string, conflictRead?: () => ExecGitOptions): Promise<GitOperationStatus> {
    const rebaseInProgress = await this.isRebaseInProgress(worktreePath, conflictRead);
    const mergeInProgress = await this.isMergeInProgress(worktreePath, conflictRead);

    let operation: GitOperationStatus['operation'] = 'idle';
    let conflictOp: ConflictOp | null = null;

    if (rebaseInProgress) {
      operation = 'rebase';
      conflictOp = ConflictOp.REBASE;
    } else if (mergeInProgress) {
      operation = 'merge';
      conflictOp = ConflictOp.MERGE;
    }

    let conflictedFiles: string[] = [];
    if (operation !== 'idle') {
      conflictedFiles = await this.getConflictedFilesIn(worktreePath, execGit, conflictRead);
    }

    if (conflictRead) return { operation, conflictedFiles, conflictOp, ahead: 0, behind: 0, hasUncommittedChanges: false, uncommittedCount: 0, untrackedCount: 0 };

    // Get branch divergence info
    let ahead = 0;
    let behind = 0;
    try {
      const currentBranchRaw = await execGit(worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD']);
      const currentBranch = currentBranchRaw.trim();
      const status = await this.getBranchStatus(currentBranch, baseBranch);
      ahead = status.ahead;
      behind = status.behind;
    } catch {
      // If branch status fails (e.g. during rebase with detached HEAD), use defaults
    }

    // Get uncommitted changes info
    let uncommittedCount = 0;
    let untrackedCount = 0;
    try {
      const wtStatus = await this.getWorktreeStatus(worktreePath);
      uncommittedCount = wtStatus.changedFiles;
      untrackedCount = wtStatus.untrackedFiles;
    } catch {
      // ignore
    }

    return {
      operation,
      conflictedFiles,
      conflictOp,
      ahead,
      behind,
      hasUncommittedChanges: uncommittedCount > 0,
      uncommittedCount,
      untrackedCount,
    };
  }

  /**
   * Abort the current in-progress Git operation (rebase or merge).
   * If no operation is in progress, this is a no-op.
   */
  async abortOperation(worktreePath: string): Promise<void> {
    try {
      await this.performAbortOperation(worktreePath);
    } finally {
      notifyWorkspaceGitOperation([worktreePath]);
    }
  }

  private async performAbortOperation(worktreePath: string): Promise<void> {
    if (await this.isRebaseInProgress(worktreePath)) {
      await execGit(worktreePath, ['rebase', '--abort']);
      return;
    }

    if (await this.isMergeInProgress(worktreePath)) {
      await execGit(worktreePath, ['merge', '--abort']);
      return;
    }

    // No operation in progress — no-op
  }

  // ── Backward-compatible aliases ─────────────────────────────────────────────

  /**
   * Alias for `listWorktrees()`, returns just the paths.
   * Kept for backward compatibility with existing callers.
   */
  async list(): Promise<string[]> {
    const worktrees = await this.listWorktrees();
    return worktrees.map((w) => w.path);
  }

  // ── Private Helpers ─────────────────────────────────────────────────────────

  /**
   * Assert that a branch exists; throw BranchNotFoundError if not.
   */
  private async ensureBranchExists(branchName: string, git = execGit): Promise<void> {
    const exists = await this.checkBranchExists(branchName, git);
    if (!exists) {
      throw new BranchNotFoundError(branchName);
    }
  }

  private async getCurrentBranch(): Promise<string | null> {
    try {
      const output = await execGit(this.repoPath, ['rev-parse', '--abbrev-ref', 'HEAD']);
      const current = output.trim();
      return current && current !== 'HEAD' ? current : null;
    } catch {
      return null;
    }
  }

  private async findWorktreeForBranch(branchName: string): Promise<WorktreeInfo | null> {
    try {
      const worktrees = await this.listWorktrees();
      return worktrees.find((worktree) => worktree.branch === branchName) ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Parse the porcelain output of `git worktree list --porcelain`.
   *
   * Format:
   * ```
   * worktree /path/to/main
   * HEAD abc123
   * branch refs/heads/main
   *
   * worktree /path/to/wt
   * HEAD def456
   * branch refs/heads/feature
   * ```
   */
  private parseWorktreeListOutput(output: string): WorktreeInfo[] {
    const worktrees: WorktreeInfo[] = [];
    const blocks = output.split('\n\n').filter((b) => b.trim().length > 0);

    for (const block of blocks) {
      const lines = block.split('\n');
      let wtPath = '';
      let head = '';
      let branch = '';
      let bare = false;

      for (const line of lines) {
        if (line.startsWith('worktree ')) {
          wtPath = line.slice('worktree '.length);
        } else if (line.startsWith('HEAD ')) {
          head = line.slice('HEAD '.length);
        } else if (line.startsWith('branch ')) {
          // Strip refs/heads/ prefix
          branch = line.slice('branch '.length).replace('refs/heads/', '');
        } else if (line === 'bare') {
          bare = true;
        }
      }

      if (wtPath) {
        worktrees.push({ path: wtPath, head, branch, bare });
      }
    }

    return worktrees;
  }

  private async pathExists(targetPath: string): Promise<boolean> {
    return fs.access(targetPath).then(() => true).catch(() => false);
  }

  private async isManagedWorktreePath(targetPath: string): Promise<boolean> {
    const [basePath, normalizedTargetPath] = await Promise.all([
      this.normalizeExistingPath(this.worktreeBaseDir),
      this.normalizeExistingPath(targetPath),
    ]);
    const relative = path.relative(basePath, normalizedTargetPath);
    return relative !== ''
      && relative !== '..'
      && !relative.startsWith(`..${path.sep}`)
      && !path.isAbsolute(relative);
  }

  private async isRegisteredWorktreePath(
    targetPath: string,
    worktrees?: WorktreeInfo[],
  ): Promise<boolean> {
    const normalizedTarget = await this.normalizeExistingPath(targetPath);
    const candidates = worktrees ?? await this.listWorktrees();
    for (const worktree of candidates) {
      if (await this.normalizeExistingPath(worktree.path) === normalizedTarget) {
        return true;
      }
    }
    return false;
  }

  private async hasRegisteredDescendantWorktree(
    targetPath: string,
    worktrees: WorktreeInfo[],
  ): Promise<boolean> {
    const normalizedTarget = await this.normalizeExistingPath(targetPath);
    for (const worktree of worktrees) {
      const relative = path.relative(normalizedTarget, await this.normalizeExistingPath(worktree.path));
      if (relative !== ''
        && relative !== '..'
        && !relative.startsWith(`..${path.sep}`)
        && !path.isAbsolute(relative)) {
        return true;
      }
    }
    return false;
  }

  private async normalizeExistingPath(targetPath: string): Promise<string> {
    return fs.realpath(targetPath).catch(() => path.resolve(targetPath));
  }

  private async removeUnregisteredPath(
    targetPath: string,
    managed: boolean,
    worktrees: WorktreeInfo[],
  ): Promise<WorktreeRemoveResult> {
    if (!managed) {
      return { status: 'unregistered', path: targetPath, managed };
    }

    if (await this.hasRegisteredDescendantWorktree(targetPath, worktrees)) {
      return { status: 'unregistered', path: targetPath, managed };
    }

    await fs.rm(targetPath, { recursive: true, force: true });
    await this.prune();
    return { status: 'stale_removed', path: targetPath, managed };
  }

  /**
   * Get the list of conflicted files from a failed merge.
   */
  private async getConflictedFiles(): Promise<string[]> {
    return this.getConflictedFilesIn(this.repoPath);
  }

  /**
   * Get the list of conflicted files in a specific worktree path.
   */
  private async getConflictedFilesIn(worktreePath: string, git = execGit, options?: () => ExecGitOptions): Promise<string[]> {
    try {
      const output = await git(worktreePath, ['diff', '--name-only', '--diff-filter=U'], options?.());
      return output
        .split('\n')
        .map((f) => f.trim())
        .filter((f) => f.length > 0);
    } catch (error) {
      if (options || error instanceof MergeTimeoutError) throw error;
      return [];
    }
  }

  /**
   * Check if a rebase is in progress in the given worktree.
   * Detects by checking for rebase-merge or rebase-apply directories.
   */
  private async isRebaseInProgress(worktreePath: string, options?: () => ExecGitOptions): Promise<boolean> {
    try {
      const rebaseMergePath = (await execGit(worktreePath, ['rev-parse', '--git-path', 'rebase-merge'], options?.())).trim();
      const rebaseApplyPath = (await execGit(worktreePath, ['rev-parse', '--git-path', 'rebase-apply'], options?.())).trim();

      const [mergeExists, applyExists] = await Promise.all([
        fs.access(path.resolve(worktreePath, rebaseMergePath)).then(() => true).catch(() => false),
        fs.access(path.resolve(worktreePath, rebaseApplyPath)).then(() => true).catch(() => false),
      ]);

      return mergeExists || applyExists;
    } catch {
      options?.();
      return false;
    }
  }

  /**
   * Check if a merge is in progress in the given worktree.
   * Detects by verifying MERGE_HEAD exists.
   */
  private async isMergeInProgress(worktreePath: string, options?: () => ExecGitOptions): Promise<boolean> {
    try {
      await execGit(worktreePath, ['rev-parse', '--verify', 'MERGE_HEAD'], options?.());
      return true;
    } catch {
      options?.();
      return false;
    }
  }
}
