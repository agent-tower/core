import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorktreeManager } from './worktree.manager.js';
import { onWorkspaceGitOperation, type WorkspaceGitOperation } from './git-operation-events.js';
import * as commands from '../utils/owned-child-process.js';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function initRepo(repoPath: string) {
  fs.mkdirSync(repoPath, { recursive: true });
  git(repoPath, ['init']);
  git(repoPath, ['checkout', '-B', 'main']);
  git(repoPath, ['config', 'user.email', 'test@example.com']);
  git(repoPath, ['config', 'user.name', 'Test User']);
  fs.writeFileSync(path.join(repoPath, 'README.md'), '# test\n');
  git(repoPath, ['add', 'README.md']);
  git(repoPath, ['commit', '-m', 'initial commit']);
}

describe('WorktreeManager', () => {
  let tempDir: string;
  let repoPath: string;
  let manager: WorktreeManager;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-tower-worktree-manager-'));
    repoPath = path.join(tempDir, 'repo');
    initRepo(repoPath);
    manager = new WorktreeManager(repoPath);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  async function createMergeSource() {
    const source = await manager.create('at/source');
    fs.writeFileSync(path.join(source, 'README.md'), 'change\n');
    git(source, ['commit', '-am', 'source change']);
    return source;
  }

  it('limits each merge command to five minutes, including checkout restoration, without changing normal Git reads', async () => {
    const source = await createMergeSource();
    git(repoPath, ['branch', 'parent']);
    const spy = vi.spyOn(commands, 'runOwnedCommand');
    await manager.merge(source, 'parent', { restoreOriginalBranch: true });
    const calls = spy.mock.calls;
    expect(calls.map(([, args]) => args[0])).toEqual(expect.arrayContaining(['status', 'rev-list', 'merge', 'commit', 'update-ref']));
    expect(calls.filter(([, args]) => args[0] === 'checkout').map(([, args]) => args[1])).toEqual(['parent', 'main']);
    expect(calls.every(([, , options]) => options.timeout === 300_000)).toBe(true);
    expect(calls.find(([, args]) => args[0] === 'status')?.[2].env?.GIT_OPTIONAL_LOCKS).toBe('0');
    spy.mockClear();
    await manager.isWorktreeClean(source);
    await manager.getBranchStatus('at/source', 'main');
    expect(spy.mock.calls.every(([, , options]) => options.timeout === 30_000)).toBe(true);
  });

  it.each([false, true])('checks both parents and the source on a no-ff timeout (source advanced: %s)', async advanced => {
    const source = await createMergeSource();
    const original = git(repoPath, ['rev-parse', 'HEAD']).trim();
    const child = git(source, ['rev-parse', 'HEAD']).trim();
    const run = commands.runOwnedCommand;
    const spy = vi.spyOn(commands, 'runOwnedCommand').mockImplementation(async (command, args, options) => {
      const result = await run(command, args, options);
      if (args.includes('--no-ff')) {
        if (advanced) git(source, ['commit', '--allow-empty', '-m', 'new work']);
        throw Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' });
      }
      return result;
    });
    const result = manager.mergeIntoWorktree(source, repoPath);
    if (advanced) {
      await expect(result).rejects.toMatchObject({ code: 'ETIMEDOUT' });
      expect(git(source, ['log', '-1', '--format=%s']).trim()).toBe('new work');
    } else {
      const { sha } = await result;
      expect(sha).toBe(git(repoPath, ['rev-parse', 'HEAD']).trim());
    }
    expect(git(repoPath, ['log', '-1', '--format=%P']).trim()).toBe(`${original} ${child}`);
    const writes = spy.mock.calls.filter(([, args]) => args[0] === 'merge');
    expect(writes).toHaveLength(1);
    expect(writes[0][2].timeout).toBe(300_000);
  });

  it('does not overwrite a new task commit when the target finishes committing', async () => {
    const source = await createMergeSource();
    const run = commands.runOwnedCommand;
    vi.spyOn(commands, 'runOwnedCommand').mockImplementation(async (command, args, options) => {
      if (args[0] === 'update-ref') git(source, ['commit', '--allow-empty', '-m', 'new work']);
      return run(command, args, options);
    });
    await expect(manager.merge(source, 'main')).rejects.toThrow('update-ref');
    expect(git(source, ['log', '-1', '--format=%s']).trim()).toBe('new work');
  });

  it('preserves a branch check timeout instead of reporting a missing branch', async () => {
    const source = await createMergeSource();
    const run = commands.runOwnedCommand;
    vi.spyOn(commands, 'runOwnedCommand').mockImplementation(async (command, args, options) => {
      if (args.includes('--verify')) throw Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' });
      return run(command, args, options);
    });
    await expect(manager.merge(source, 'main')).rejects.toMatchObject({ code: 'ETIMEDOUT', details: { command: 'rev-parse' } });
    expect(git(repoPath, ['log', '-1', '--format=%s']).trim()).toBe('initial commit');
  });

  it.each(['before', 'after'])('checks the actual task branch when update-ref times out %s writing', async when => {
    const source = await createMergeSource();
    const previous = git(source, ['rev-parse', 'HEAD']).trim();
    const run = commands.runOwnedCommand;
    const spy = vi.spyOn(commands, 'runOwnedCommand').mockImplementation(async (command, args, options) => {
      if (args[0] !== 'update-ref') return run(command, args, options);
      if (when === 'after') await run(command, args, options);
      throw Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' });
    });
    const result = manager.merge(source, 'main');
    if (when === 'after') {
      await expect(result).resolves.toMatchObject({ taskBranch: 'at/source' });
      expect(git(source, ['rev-parse', 'HEAD'])).toBe(git(repoPath, ['rev-parse', 'HEAD']));
    } else {
      await expect(result).rejects.toMatchObject({ code: 'ETIMEDOUT', details: { command: 'update-ref', committedSha: expect.any(String) } });
      expect(git(source, ['rev-parse', 'HEAD']).trim()).toBe(previous);
    }
    expect(spy.mock.calls.filter(([, args]) => args[0] === 'update-ref')).toHaveLength(1);
  });

  it.each(['before', 'after'])('checks a timed-out checkout %s restoring a detached HEAD without repeating the write', async when => {
    const source = await createMergeSource();
    git(repoPath, ['checkout', '--detach', 'main']);
    const original = git(repoPath, ['rev-parse', 'HEAD']).trim();
    const run = commands.runOwnedCommand;
    const spy = vi.spyOn(commands, 'runOwnedCommand').mockImplementation(async (command, args, options) => {
      if (args[0] !== 'checkout' || !args.includes('--detach')) return run(command, args, options);
      if (when === 'after') await run(command, args, options);
      throw Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' });
    });
    const result = manager.merge(source, 'main', { restoreOriginalBranch: true });
    if (when === 'after') {
      await expect(result).resolves.toMatchObject({ taskBranch: 'at/source' });
      expect(git(repoPath, ['rev-parse', 'HEAD']).trim()).toBe(original);
    } else {
      await expect(result).rejects.toMatchObject({ code: 'ETIMEDOUT', details: { command: 'checkout', committedSha: expect.any(String) } });
      expect(git(repoPath, ['branch', '--show-current']).trim()).toBe('main');
    }
    expect(git(repoPath, ['rev-parse', 'main'])).toBe(git(source, ['rev-parse', 'HEAD']));
    expect(spy.mock.calls.filter(([, args]) => args.includes('--detach'))).toHaveLength(1);
  });

  it('squash-merges a subtask into its checked-out parent branch', async () => {
    const parentPath = await manager.create('at/parent');
    fs.writeFileSync(path.join(parentPath, 'parent.txt'), 'parent code');
    git(parentPath, ['add', '.']); git(parentPath, ['commit', '-m', 'parent change']);
    const childPath = await manager.create('at/child', 'at/parent');
    expect(fs.readFileSync(path.join(childPath, 'parent.txt'), 'utf8')).toBe('parent code');
    fs.writeFileSync(path.join(childPath, 'child.txt'), 'child code');
    git(childPath, ['add', '.']); git(childPath, ['commit', '-m', 'child change']);
    const signals: WorkspaceGitOperation[] = [];
    const stopObserving = onWorkspaceGitOperation((event) => signals.push(event));
    try {
      await manager.merge(childPath, 'at/parent', { targetWorktreePath: parentPath });
      expect(signals).toEqual([{ worktreePaths: [childPath, parentPath], recreated: false }]);
    } finally { stopObserving(); }
    expect(fs.readFileSync(path.join(parentPath, 'child.txt'), 'utf8')).toBe('child code');
    expect(git(repoPath, ['branch', '--show-current']).trim()).toBe('main');
    expect(git(parentPath, ['status', '--porcelain']).trim()).toBe('');
    expect(git(repoPath, ['log', '-1', '--format=%s'])).toContain('initial commit');
  });

  it.each([false, true])('restores the project checkout after merging into a reclaimed parent branch (detached: %s)', async (detached) => {
    const parentPath = await manager.create('at/parent');
    const childPath = await manager.create('at/child', 'at/parent');
    fs.writeFileSync(path.join(childPath, 'child.txt'), 'child code');
    git(childPath, ['add', '.']); git(childPath, ['commit', '-m', 'child change']);
    await manager.remove(parentPath);
    if (detached) git(repoPath, ['checkout', '--detach', 'main']);
    await manager.merge(childPath, 'at/parent', { restoreOriginalBranch: true });
    expect(git(repoPath, ['branch', '--show-current']).trim()).toBe(detached ? '' : 'main');
    expect(git(repoPath, ['show', 'at/parent:child.txt'])).toBe('child code');
    expect(fs.existsSync(path.join(repoPath, 'child.txt'))).toBe(false);
  });

  it('rejects merging into a dirty or changed parent worktree', async () => {
    const parentPath = await manager.create('at/parent');
    const childPath = await manager.create('at/child', 'at/parent');
    fs.writeFileSync(path.join(parentPath, 'README.md'), 'uncommitted parent edits');
    await expect(manager.merge(childPath, 'at/parent', { targetWorktreePath: parentPath })).rejects.toThrow();
    expect(fs.readFileSync(path.join(parentPath, 'README.md'), 'utf8')).toBe('uncommitted parent edits');
    await expect(manager.merge(childPath, 'main', { targetWorktreePath: parentPath })).rejects.toThrow('branch changed');
  });

  it('removes a registered worktree using git worktree registry state', async () => {
    const worktreePath = await manager.create('at/12345678');

    const result = await manager.remove(worktreePath);

    expect(result).toMatchObject({
      status: 'removed',
      path: path.resolve(worktreePath),
      managed: true,
    });
    expect(fs.existsSync(worktreePath)).toBe(false);
    await expect(manager.list()).resolves.not.toContain(path.resolve(worktreePath));
  });

  it('signals a restored worktree after its git directory exists', async () => {
    const worktreePath = await manager.create('at/restore-signal');
    await manager.remove(worktreePath);
    const signals: WorkspaceGitOperation[] = [];
    const stopObserving = onWorkspaceGitOperation((event) => {
      expect(fs.existsSync(path.join(worktreePath, '.git'))).toBe(true);
      signals.push(event);
    });
    try {
      expect(await manager.ensureWorktreeExists('at/restore-signal')).toBe(worktreePath);
      expect(signals).toEqual([{ worktreePaths: [worktreePath], recreated: true }]);
      await manager.ensureWorktreeExists('at/restore-signal');
      expect(signals).toHaveLength(1);
    } finally { stopObserving(); }
  });

  it('removes a registered TeamRun nested worktree using git worktree registry state', async () => {
    const worktreePath = await manager.create('at/team/b40b01bb/main/71b4ffc6');

    const result = await manager.remove(worktreePath);

    expect(result).toMatchObject({
      status: 'removed',
      path: path.resolve(worktreePath),
      managed: true,
    });
    expect(fs.existsSync(worktreePath)).toBe(false);
  });

  it('removes an unregistered stale directory under managed .worktrees for a normal workspace path', async () => {
    const stalePath = path.join(tempDir, '.worktrees', 'at', 'deadbeef');
    fs.mkdirSync(stalePath, { recursive: true });
    fs.writeFileSync(path.join(stalePath, 'leftover.txt'), 'stale');

    const result = await manager.remove(stalePath);

    expect(result).toMatchObject({
      status: 'stale_removed',
      path: path.resolve(stalePath),
      managed: true,
    });
    expect(fs.existsSync(stalePath)).toBe(false);
  });

  it('removes an unregistered stale directory under managed .worktrees for a TeamRun nested path', async () => {
    const stalePath = path.join(
      tempDir,
      '.worktrees',
      'at',
      'team',
      'b40b01bb',
      'main',
      '71b4ffc6',
    );
    fs.mkdirSync(stalePath, { recursive: true });
    fs.writeFileSync(path.join(stalePath, 'leftover.txt'), 'stale');

    const result = await manager.remove(stalePath);

    expect(result).toMatchObject({
      status: 'stale_removed',
      path: path.resolve(stalePath),
      managed: true,
    });
    expect(fs.existsSync(stalePath)).toBe(false);
  });

  it('does not remove an unregistered managed ancestor that contains a registered TeamRun worktree', async () => {
    const childWorktreePath = await manager.create('at/team/b40b01bb/main/71b4ffc6');
    const ancestorPath = path.join(tempDir, '.worktrees', 'at', 'team', 'b40b01bb');

    const result = await manager.remove(ancestorPath);

    expect(result).toMatchObject({
      status: 'unregistered',
      path: path.resolve(ancestorPath),
      managed: true,
    });
    expect(fs.existsSync(childWorktreePath)).toBe(true);
    const registeredPaths = await manager.list();
    expect(registeredPaths.map((registeredPath) => fs.realpathSync(registeredPath))).toContain(
      fs.realpathSync(childWorktreePath),
    );
  });

  it('does not physically delete an unregistered path outside managed .worktrees', async () => {
    const unmanagedPath = path.join(tempDir, 'outside-worktree');
    fs.mkdirSync(unmanagedPath, { recursive: true });
    fs.writeFileSync(path.join(unmanagedPath, 'keep.txt'), 'keep');

    const result = await manager.remove(unmanagedPath);

    expect(result).toMatchObject({
      status: 'unregistered',
      path: path.resolve(unmanagedPath),
      managed: false,
    });
    expect(fs.existsSync(path.join(unmanagedPath, 'keep.txt'))).toBe(true);
  });
});

describe.each(['main', 'linked'])('WorktreeManager rebase in a %s worktree', (kind) => {
  let tempDir: string;
  let worktreePath: string;
  let manager: WorktreeManager;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-tower-worktree-manager-'));
    const repoPath = path.join(tempDir, 'repo');
    initRepo(repoPath);
    manager = new WorktreeManager(repoPath);
    git(repoPath, ['branch', 'topic']);
    fs.writeFileSync(path.join(repoPath, 'README.md'), 'main change\n');
    git(repoPath, ['commit', '-am', 'main change']);

    if (kind === 'main') {
      worktreePath = repoPath;
      git(repoPath, ['checkout', 'topic']);
    } else {
      worktreePath = path.join(tempDir, 'linked');
      git(repoPath, ['worktree', 'add', worktreePath, 'topic']);
    }
    fs.writeFileSync(path.join(worktreePath, 'README.md'), 'topic change\n');
    git(worktreePath, ['commit', '-am', 'topic change']);
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it.each(['--merge', '--apply'])('detects and aborts a conflict with %s', async (backend) => {
    expect(process.cwd()).not.toBe(worktreePath);
    const originalHead = git(worktreePath, ['rev-parse', 'HEAD']);
    const idle = { operation: 'idle', conflictOp: null, conflictedFiles: [] };
    await expect(manager.getGitOperationStatus(worktreePath, 'main')).resolves.toMatchObject(idle);

    expect(() => git(worktreePath, ['rebase', backend, 'main'])).toThrow();
    await expect(manager.getGitOperationStatus(worktreePath, 'main')).resolves.toMatchObject({
      operation: 'rebase', conflictOp: 'REBASE', conflictedFiles: ['README.md'],
    });

    await manager.abortOperation(worktreePath);
    await expect(manager.getGitOperationStatus(worktreePath, 'main')).resolves.toMatchObject(idle);
    expect(git(worktreePath, ['rev-parse', 'HEAD'])).toBe(originalHead);
    expect(git(worktreePath, ['status', '--porcelain'])).toBe('');
  });
});

describe('WorktreeManager.getWorktreeStatus', () => {
  let tempDir: string;
  let repoPath: string;
  let manager: WorktreeManager;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-tower-worktree-manager-'));
    repoPath = path.join(tempDir, 'repo');
    fs.mkdirSync(repoPath, { recursive: true });
    manager = new WorktreeManager(repoPath);
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('runs read-only status queries without optional locks', async () => {
    const fakeBin = path.join(tempDir, 'bin');
    const capturePath = path.join(tempDir, 'git-capture.json');
    fs.mkdirSync(fakeBin, { recursive: true });
    const fakeGitPath = path.join(fakeBin, 'git');
    fs.writeFileSync(
      fakeGitPath,
      `#!/usr/bin/env node
const fs = require('fs');
const capturePath = process.env.AGENT_TOWER_GIT_CAPTURE_PATH;
if (capturePath) {
  fs.writeFileSync(capturePath, JSON.stringify({
    optionalLocks: process.env.GIT_OPTIONAL_LOCKS ?? null,
    args: process.argv.slice(2),
  }));
}
process.stdout.write(' M changed.txt\\n?? untracked.txt\\n');
`
    );
    fs.chmodSync(fakeGitPath, 0o755);

    const originalPath = process.env.PATH;
    const originalCapturePath = process.env.AGENT_TOWER_GIT_CAPTURE_PATH;
    const originalOptionalLocks = process.env.GIT_OPTIONAL_LOCKS;
    process.env.PATH = `${fakeBin}${path.delimiter}${originalPath ?? ''}`;
    process.env.AGENT_TOWER_GIT_CAPTURE_PATH = capturePath;
    process.env.GIT_OPTIONAL_LOCKS = '1';

    try {
      await expect(manager.getWorktreeStatus(repoPath)).resolves.toEqual({
        changedFiles: 1,
        untrackedFiles: 1,
      });
      const capture = JSON.parse(fs.readFileSync(capturePath, 'utf-8')) as {
        optionalLocks: string | null;
        args: string[];
      };
      expect(capture).toEqual({
        optionalLocks: '0',
        args: ['status', '--porcelain'],
      });
    } finally {
      if (originalPath === undefined) {
        delete process.env.PATH;
      } else {
        process.env.PATH = originalPath;
      }
      if (originalCapturePath === undefined) {
        delete process.env.AGENT_TOWER_GIT_CAPTURE_PATH;
      } else {
        process.env.AGENT_TOWER_GIT_CAPTURE_PATH = originalCapturePath;
      }
      if (originalOptionalLocks === undefined) {
        delete process.env.GIT_OPTIONAL_LOCKS;
      } else {
        process.env.GIT_OPTIONAL_LOCKS = originalOptionalLocks;
      }
    }
  });
});

describe('WorktreeManager.deleteBranchIfSafe', () => {
  let tempDir: string;
  let repoPath: string;
  let manager: WorktreeManager;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-tower-worktree-manager-'));
    repoPath = path.join(tempDir, 'repo');
    initRepo(repoPath);
    manager = new WorktreeManager(repoPath);
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('deletes an existing local task branch', async () => {
    git(repoPath, ['branch', 'at/delete-me']);

    const result = await manager.deleteBranchIfSafe('at/delete-me');

    expect(result).toMatchObject({
      status: 'deleted',
      branchName: 'at/delete-me',
    });
    await expect(manager.checkBranchExists('at/delete-me')).resolves.toBe(false);
  });

  it('skips empty, protected, and missing branches', async () => {
    await expect(manager.deleteBranchIfSafe('')).resolves.toMatchObject({
      status: 'empty',
      branchName: '',
    });
    await expect(manager.deleteBranchIfSafe('main')).resolves.toMatchObject({
      status: 'protected',
      branchName: 'main',
    });
    await expect(manager.deleteBranchIfSafe('develop', { protectedBranches: ['develop'] })).resolves.toMatchObject({
      status: 'protected',
      branchName: 'develop',
    });
    await expect(manager.deleteBranchIfSafe('at/missing')).resolves.toMatchObject({
      status: 'missing',
      branchName: 'at/missing',
    });
  });

  it('skips branches that are currently checked out in a worktree', async () => {
    const worktreePath = await manager.create('at/checked-out');

    const result = await manager.deleteBranchIfSafe('at/checked-out');

    expect(result).toMatchObject({
      status: 'checked_out',
      branchName: 'at/checked-out',
    });
    expect(result.reason).toContain(worktreePath);
    await expect(manager.checkBranchExists('at/checked-out')).resolves.toBe(true);
  });
});
