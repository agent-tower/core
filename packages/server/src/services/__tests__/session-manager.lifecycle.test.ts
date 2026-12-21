import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { AgentType, SessionPurpose, SessionStatus, TaskStatus } from '../../types/index.js';
import { EventBus } from '../../core/event-bus.js';
import { onWorkspaceGitOperation, type WorkspaceGitOperation } from '../../git/git-operation-events.js';
import type { EarlyPtyEvent, SpawnedChild } from '../../executors/base.executor.js';
import { RuntimeType, type RuntimeCapabilities } from '@agent-tower/shared';
import type {
  DriverSession,
  RuntimeDriver,
  RuntimeRunTurnInput,
  StartRuntimeTurnInput,
  RuntimeTurnOutcome,
} from '../../runtime/contracts.js';
import { StaticRuntimeRegistry } from '../../runtime/runtime-registry.js';
import {
  AGENT_API_CREDENTIAL_ENV,
  clearAgentApiCredentials,
  validateAgentApiCredential,
} from '../../utils/agent-api-credential.js';

/**
 * Session 状态与真实进程状态一致性的集成测试（真实 SQLite + 真实 parser/MsgStore/Pipeline，
 * 仅 mock executor.spawn 返回的 PTY）。
 *
 * 覆盖用户报告的"卡住"关键面：
 * - PTY 退出后 session 必须离开 RUNNING（COMPLETED/FAILED），快照落库
 * - spawn→attach 窗口内就退出的进程（early exit 竞态）不得把 session 留在 RUNNING
 */

const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-tower-session-lifecycle-'));
const dbPath = path.join(testDir, 'test.db');
process.env.AGENT_TOWER_DATABASE_URL = `file:${dbPath}`;

const {
  spawnMock,
  getProviderByIdMock,
  getExecutorByProviderMock,
  createMockExecutor,
} = vi.hoisted(() => {
  const spawnMock = vi.fn();
  const createMockExecutor = () => ({
    agentType: 'CODEX',
    displayName: 'Mock Codex',
    getAvailabilityInfo: vi.fn(),
    getCapabilities: vi.fn(() => []),
    spawn: spawnMock,
    // No spawnFollowUp: sendMessage exercises the new-spawn path.
  });
  return {
    spawnMock,
    getProviderByIdMock: vi.fn(),
    getExecutorByProviderMock: vi.fn(),
    createMockExecutor,
  };
});

vi.mock('../../executors/profiles.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../executors/profiles.js')>();
  return { ...actual, getVariantConfig: (agent: string, variant: string) => ({ ...actual.getVariantConfig(agent, variant), executionPermission: 'FULL_ACCESS' }) };
});

vi.mock('../../executors/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../executors/index.js')>();
  getExecutorByProviderMock.mockImplementation(createMockExecutor);
  return {
    ...actual,
    getExecutor: vi.fn(createMockExecutor),
    getExecutorByProvider: getExecutorByProviderMock,
    createExecutorFromProvider: getExecutorByProviderMock,
    getProviderById: getProviderByIdMock,
  };
});

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const serverRoot = path.resolve(__dirname, '../../..');
const schemaPath = path.join(serverRoot, 'prisma/schema.prisma');

let prisma: PrismaClient;
let SessionManager: typeof import('../session-manager.js').SessionManager;
let sessionMsgStoreManager: typeof import('../../output/index.js').sessionMsgStoreManager;
let WorkspaceBackgroundService: typeof import('../workspace-background-service.service.js').WorkspaceBackgroundService;
let WorkspaceBackgroundProcessManager: typeof import('../workspace-background-process-manager.js').WorkspaceBackgroundProcessManager;
let markPreChildProcessFailure: typeof import('../../executors/start-error.js').markPreChildProcessFailure;

/** 可手动触发事件的 fake PTY，语义对齐 node-pty（不重放事件） */
class ControlledPty {
  pid = 4242;
  killed = false;
  private dataListeners: Array<(data: string) => void> = [];
  private exitListeners: Array<(e: { exitCode: number; signal?: number }) => void> = [];
  private exited = false;

  onData = (cb: (data: string) => void) => {
    this.dataListeners.push(cb);
    return { dispose: () => { this.dataListeners = this.dataListeners.filter((l) => l !== cb); } };
  };

  onExit = (cb: (e: { exitCode: number; signal?: number }) => void) => {
    this.exitListeners.push(cb);
    return { dispose: () => { this.exitListeners = this.exitListeners.filter((l) => l !== cb); } };
  };

  emitData(data: string) {
    for (const l of [...this.dataListeners]) l(data);
  }

  emitExit(exitCode: number) {
    if (this.exited) return;
    this.exited = true;
    for (const l of [...this.exitListeners]) l({ exitCode });
  }

  write() {}
  resize() {}
  kill() {
    this.killed = true;
    this.emitExit(0);
  }
}

function spawnResultFor(pty: ControlledPty, earlyEvents: EarlyPtyEvent[] = []) {
  let taken = false;
  return {
    pid: pty.pid,
    processGroupId: String(pty.pid),
    birthMarker: `test-birth:${pty.pid}`,
    ownershipToken: `test-owner:${pty.pid}`,
    pty,
    takeEarlyEvents: () => {
      if (taken) return [];
      taken = true;
      return earlyEvents;
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function createSessionFixture(options: { providerId?: string; agentType?: AgentType } = {}) {
  const project = await prisma.project.create({
    data: { name: 'lifecycle project', repoPath: testDir },
  });
  const task = await prisma.task.create({
    data: { title: 'lifecycle task', projectId: project.id },
  });
  const workspace = await prisma.workspace.create({
    data: {
      taskId: task.id,
      branchName: 'lifecycle',
      worktreePath: testDir,
      status: 'ACTIVE',
    },
  });
  const session = await prisma.session.create({
    data: {
      workspaceId: workspace.id,
      agentType: options.agentType ?? AgentType.CODEX,
      variant: 'DEFAULT',
      providerId: options.providerId ?? null,
      prompt: 'do something',
      status: SessionStatus.PENDING,
    },
  });
  return { project, task, workspace, session };
}

function waitForEvent(eventBus: EventBus, event: 'session:completed', timeoutMs = 5000): Promise<{ sessionId: string; status: string }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout waiting for ${event}`)), timeoutMs);
    eventBus.on(event, (payload) => {
      clearTimeout(timer);
      resolve(payload as { sessionId: string; status: string });
    });
  });
}

async function createCommitMessageAcpFixture() {
  const provider = {
    id: 'commit-message-acp-provider', name: 'Commit Message ACP',
    agentType: AgentType.CODEX, runtimeType: RuntimeType.ACP,
    executionPermission: 'FULL_ACCESS' as const, env: {}, config: {}, isDefault: false,
  };
  getProviderByIdMock.mockReturnValue(provider);
  const { workspace, session } = await createSessionFixture({ providerId: provider.id });
  await prisma.session.update({
    where: { id: session.id },
    data: { purpose: SessionPurpose.COMMIT_MSG, runtimeType: RuntimeType.ACP },
  });
  const turns: Array<ReturnType<typeof deferred<RuntimeTurnOutcome>>> = [];
  let credential = '';
  const driverSession: DriverSession = {
    runtimeInstanceId: 'commit-message-runtime',
    externalSessionId: 'commit-message-external',
    capabilities: { loadSession: true, terminalInput: false, terminalResize: false, permissions: true },
    runTurn: vi.fn(async (turn, sink) => {
      sink.stream({ type: 'external_session_id', externalSessionId: 'commit-message-external' });
      turn.msgStore.pushPatch([{
        op: 'add', path: '/entries/-',
        value: { id: `reply-${turn.turnId}`, entryType: 'assistant_message', content: 'fix: release commit message runtime' },
      }]);
      const completion = deferred<RuntimeTurnOutcome>();
      turns.push(completion);
      return { completion: completion.promise };
    }),
    cancelTurn: vi.fn(async () => { turns.at(-1)?.resolve({ stopReason: 'cancelled' }); }),
    close: vi.fn(async () => { turns.at(-1)?.resolve({ stopReason: 'cancelled' }); }),
  };
  const driver: RuntimeDriver = {
    type: RuntimeType.ACP,
    open: vi.fn(async (input, sink) => {
      credential = input.env.get(AGENT_API_CREDENTIAL_ENV) ?? '';
      await sink.process({
        type: 'started', runtimeInstanceId: driverSession.runtimeInstanceId,
        launchClaimNumber: input.launchClaimNumber!, pid: 4501, processGroupId: '4501',
        birthMarker: 'test-birth:4501', ownershipToken: 'test-owner:4501',
      });
      return driverSession;
    }),
  };
  const eventBus = new EventBus();
  const manager = new SessionManager(eventBus, undefined, new StaticRuntimeRegistry([driver]));
  await manager.start(session.id);
  return { manager, eventBus, driverSession, turns, credential, session, workspace };
}

async function createRetryableAcpStopFixture(closeFailureMessages: string[]) {
  const provider = {
    id: 'cleanup-retry-acp-provider',
    name: 'Cleanup Retry ACP Provider',
    agentType: AgentType.CODEX,
    runtimeType: RuntimeType.ACP,
    executionPermission: 'FULL_ACCESS' as const,
    env: {},
    config: {},
    isDefault: false,
  };
  getProviderByIdMock.mockReturnValue(provider);
  const { workspace, session } = await createSessionFixture({ providerId: provider.id });
  await prisma.session.update({
    where: { id: session.id },
    data: { runtimeType: RuntimeType.ACP },
  });

  const service = new WorkspaceBackgroundService();
  const turns: Array<ReturnType<typeof deferred<RuntimeTurnOutcome>>> = [];
  const observedCredentials: string[] = [];
  const driverSessions: DriverSession[] = [];
  const remainingCloseFailures = [...closeFailureMessages];
  const capabilities: RuntimeCapabilities = {
    loadSession: true,
    terminalInput: false,
    terminalResize: false,
    permissions: true,
  };
  const driver: RuntimeDriver = {
    type: RuntimeType.ACP,
    open: vi.fn(async (input, openingSink) => {
      const generation = driverSessions.length + 1;
      const generationTurns: Array<ReturnType<typeof deferred<RuntimeTurnOutcome>>> = [];
      const driverSession: DriverSession = {
        runtimeInstanceId: `cleanup-retry-runtime-${generation}`,
        capabilities,
        externalSessionId: 'cleanup-retry-external',
        runTurn: vi.fn(async (_turn: RuntimeRunTurnInput, sink) => {
          const credential = input.env.get(AGENT_API_CREDENTIAL_ENV) ?? '';
          observedCredentials.push(credential);
          const identity = validateAgentApiCredential(credential);
          if (!identity) throw new Error('ACP workspace-service credential is invalid');
          await service.authorizeCaller(workspace.id, { kind: 'agent', ...identity });
          sink.stream({
            type: 'external_session_id',
            externalSessionId: 'cleanup-retry-external',
          });
          const completion = deferred<RuntimeTurnOutcome>();
          turns.push(completion);
          generationTurns.push(completion);
          return { completion: completion.promise };
        }),
        cancelTurn: vi.fn(async () => {
          generationTurns.at(-1)?.resolve({ stopReason: 'cancelled' });
        }),
        close: vi.fn(async () => {
          generationTurns.at(-1)?.resolve({ stopReason: 'cancelled' });
          if (generation === 1) {
            const failure = remainingCloseFailures.shift();
            if (failure) throw new Error(failure);
          }
        }),
      };
      await openingSink.process({
        type: 'started',
        runtimeInstanceId: driverSession.runtimeInstanceId,
        launchClaimNumber: input.launchClaimNumber!,
        pid: 4400 + generation,
        processGroupId: String(4400 + generation),
        birthMarker: `test-birth:${4400 + generation}`,
        ownershipToken: `test-owner:${4400 + generation}`,
      });
      driverSessions.push(driverSession);
      return driverSession;
    }),
  };
  const eventBus = new EventBus();
  const manager = new SessionManager(
    eventBus,
    undefined,
    new StaticRuntimeRegistry([driver]),
  );
  const completed = waitForEvent(eventBus, 'session:completed');

  await manager.start(session.id);
  turns[0]!.resolve({ stopReason: 'end_turn' });
  await completed;
  await vi.waitFor(() => expect(sessionMsgStoreManager.has(session.id)).toBe(false));
  await manager.sendMessage(session.id, 'use workspace service again');

  return {
    driver,
    driverSessions,
    manager,
    observedCredentials,
    session,
    turns,
  };
}

async function getPersistedCleanupInput(sessionId: string, runtimeInstanceId: string) {
  const process = await prisma.executionProcess.findFirstOrThrow({
    where: { sessionId, runtimeInstanceId },
  });
  if (
    process.launchClaimNumber == null
    || process.pid == null
    || process.processGroupId == null
    || process.birthMarker == null
    || process.ownershipToken == null
  ) {
    throw new Error('Test runtime process identity is incomplete');
  }
  return {
    sessionId,
    runtimeInstanceId,
    launchClaimNumber: process.launchClaimNumber,
    pid: process.pid,
    processGroupId: process.processGroupId,
    birthMarker: process.birthMarker,
    ownershipToken: process.ownershipToken,
  };
}

describe('SessionManager session status vs real process state', () => {
  it('signals one completed auto-commit and no operation when the worktree is clean', async () => {
    const { workspace, session } = await createSessionFixture();
    const worktreePath = fs.mkdtempSync(path.join(testDir, 'auto-commit-'));
    const git = (args: string[]) => execFileSync('git', args, { cwd: worktreePath, encoding: 'utf8', stdio: 'pipe' });
    git(['init', '-b', 'main']);
    git(['config', 'user.name', 'Git state test']);
    git(['config', 'user.email', 'git-state@example.test']);
    fs.writeFileSync(path.join(worktreePath, 'changed.txt'), 'agent change\n');
    await prisma.workspace.update({ where: { id: workspace.id }, data: { worktreePath, workingDir: worktreePath } });
    const manager = new SessionManager(new EventBus());
    const signals: WorkspaceGitOperation[] = [];
    const stopObserving = onWorkspaceGitOperation((event) => signals.push(event));
    try {
      await (manager as any).autoCommitChanges(session.id);
      expect(git(['status', '--porcelain'])).toBe('');
      expect(git(['log', '-1', '--format=%s'])).toContain('auto-commit: uncommitted changes');
      expect(signals).toEqual([{ worktreePaths: [worktreePath], recreated: false }]);
      await (manager as any).autoCommitChanges(session.id);
      expect(signals).toHaveLength(1);
    } finally {
      stopObserving();
      await manager.destroyAll();
    }
  });

  it('notifies shared-directory metadata after caching a main-directory commit message', async () => {
    const { workspace, session } = await createSessionFixture();
    await prisma.workspace.update({ where: { id: workspace.id }, data: { workspaceKind: 'MAIN_DIRECTORY', worktreePath: '', workingDir: testDir } });
    await prisma.session.update({ where: { id: session.id }, data: {
      purpose: SessionPurpose.COMMIT_MSG,
      logSnapshot: JSON.stringify({ entries: [{ entryType: 'assistant_message', content: 'fix: shared directory metadata' }] }),
    } });
    const { getCommitMessageService } = await import('../../core/container.js');
    const notifications: WorkspaceGitOperation[] = [];
    const stop = onWorkspaceGitOperation((event) => notifications.push(event));
    try {
      await getCommitMessageService().extractAndCache(session.id);
      expect((await prisma.workspace.findUniqueOrThrow({ where: { id: workspace.id } })).commitMessage).toBe('fix: shared directory metadata');
      expect(notifications).toEqual([{ worktreePaths: [testDir], metadataChanged: true }]);
    } finally { stop(); }
  });

  it('rechecks Persistent on the actual CLI at launch even when provider discovery is cached', async () => {
    const { getCodexReasoningEffortOptions, resetCodexModelCatalogForTests } = await import('../codex-model-capabilities.service.js');
    const provider = {
      id: 'persistent-cli', name: 'Persistent CLI', agentType: AgentType.CODEX, runtimeType: RuntimeType.CLI,
      executionPermission: 'FULL_ACCESS', config: { model: 'test-astra' }, settings: 'model_reasoning_effort = "persistent"',
      env: {}, isDefault: false,
    };
    const { session } = await createSessionFixture({ providerId: provider.id });
    getProviderByIdMock.mockReturnValue(provider);
    const manager = new SessionManager(new EventBus());
    const bin = fs.mkdtempSync(path.join(testDir, 'persistent-bin-'));
    const executable = path.join(bin, 'codex');
    const install = (effort: string) => {
      const models = [{ slug: provider.config.model, supported_reasoning_levels: [{ effort }] }];
      fs.writeFileSync(executable, `#!/bin/sh\necho '${JSON.stringify({ models })}'\n`, { mode: 0o755 });
    };
    vi.stubEnv('PATH', `${bin}${path.delimiter}${process.env.PATH}`);
    vi.stubEnv('CODEX_PATH', undefined);
    resetCodexModelCatalogForTests();
    try {
      install('persistent');
      expect((await getCodexReasoningEffortOptions(provider.config.model)).options).toContain('persistent');
      install('low');
      await expect(manager.start(session.id)).rejects.toThrow(/does not advertise Persistent/);
      expect(spawnMock).not.toHaveBeenCalled();
      expect(await prisma.executionProcess.count({ where: { sessionId: session.id } })).toBe(0);

      install('persistent');
      const next = await createSessionFixture({ providerId: provider.id });
      spawnMock.mockResolvedValueOnce(spawnResultFor(new ControlledPty()));
      await manager.start(next.session.id);
      expect(getExecutorByProviderMock).toHaveBeenCalledWith(expect.objectContaining({ settings: provider.settings }));
    } finally {
      vi.unstubAllEnvs();
      resetCodexModelCatalogForTests();
      await manager.destroyAll();
    }
  });

  it('keeps commit helpers at ordinary effort without rewriting the inherited Persistent provider', async () => {
    const provider = {
      id: 'persistent-helper', name: 'Persistent', agentType: AgentType.CODEX, runtimeType: RuntimeType.CLI,
      executionPermission: 'FULL_ACCESS', config: { model: 'test-astra' }, env: {}, isDefault: false,
      settings: '"model_reasoning_effort" = "persistent"\n[features]\nfast_mode = true',
    };
    getProviderByIdMock.mockReturnValue(provider);
    const { session } = await createSessionFixture({ providerId: provider.id });
    await prisma.session.update({ where: { id: session.id }, data: { purpose: SessionPurpose.COMMIT_MSG } });
    const manager = new SessionManager(new EventBus());
    spawnMock.mockResolvedValueOnce(spawnResultFor(new ControlledPty()));
    try {
      await manager.start(session.id);
      const { parse } = await import('smol-toml');
      expect(parse(getExecutorByProviderMock.mock.calls[0]![0].settings)).toEqual({
        model_reasoning_effort: 'medium', features: { fast_mode: true },
      });
      expect(parse(provider.settings).model_reasoning_effort).toBe('persistent');
    } finally {
      await manager.destroyAll();
    }
  });

  it('rejects direct FULL_ACCESS startup under an injected restricted policy before opening a driver', async () => {
    const { ExecutionPermissionService } = await import('../execution-permission.service.js');
    const provider = { id: 'restricted-provider', name: 'Restricted', agentType: AgentType.CODEX, runtimeType: RuntimeType.ACP,
      executionPermission: 'FULL_ACCESS' as const, env: {}, config: {}, isDefault: false };
    getProviderByIdMock.mockReturnValue(provider);
    const { session } = await createSessionFixture({ providerId: provider.id });
    await prisma.session.update({ where: { id: session.id }, data: { runtimeType: RuntimeType.ACP } });
    const driver: RuntimeDriver = { type: RuntimeType.ACP, open: vi.fn() };
    const manager = new SessionManager(new EventBus(), undefined, new StaticRuntimeRegistry([driver]),
      new ExecutionPermissionService({ getAllowedModes: () => ['ASK', 'AUTO_SANDBOX'] }));
    await expect(manager.start(session.id)).rejects.toMatchObject({ code: 'POLICY_MODE_DENIED', statusCode: 403 });
    expect(driver.open).not.toHaveBeenCalled();
    expect(await prisma.executionProcess.count({ where: { sessionId: session.id } })).toBe(0);
    await manager.destroyAll();
  });
  it('checks approval against the launch snapshot after Provider edits and rejects deployment revocation', async () => {
    const { ExecutionPermissionService } = await import('../execution-permission.service.js');
    const provider = { id: 'approval-provider', name: 'Approval', agentType: AgentType.CODEX, runtimeType: RuntimeType.ACP,
      executionPermission: 'FULL_ACCESS' as const, env: {}, config: {}, isDefault: false };
    getProviderByIdMock.mockReturnValue(provider);
    const { session } = await createSessionFixture({ providerId: provider.id });
    await prisma.session.update({ where: { id: session.id }, data: { runtimeType: RuntimeType.ACP } });
    let allowed = true;
    const manager = new SessionManager(new EventBus(), undefined, new StaticRuntimeRegistry([]),
      new ExecutionPermissionService({ getAllowedModes: () => allowed ? ['FULL_ACCESS'] : ['ASK'] }));
    const coordinator = (manager as unknown as { runtimeCoordinator: { getState(): unknown; resolvePermission(...args: unknown[]): Promise<void> } }).runtimeCoordinator;
    vi.spyOn(coordinator, 'getState').mockReturnValue({ executionPermission: 'FULL_ACCESS', runtimeType: RuntimeType.ACP });
    const resolve = vi.spyOn(coordinator, 'resolvePermission').mockResolvedValue(undefined);
    getProviderByIdMock.mockReturnValue({ ...provider, executionPermission: 'ASK' });
    await manager.resolveRuntimePermission(session.id, 'request', 'allow_once');
    expect(resolve).toHaveBeenCalledWith(session.id, 'request', 'allow_once', expect.any(Function));
    const recheck = resolve.mock.calls[0]![3] as () => void;
    allowed = false;
    expect(recheck).toThrow(expect.objectContaining({ code: 'POLICY_MODE_DENIED', statusCode: 403 }));
    await expect(manager.resolveRuntimePermission(session.id, 'request', 'allow_once')).rejects.toMatchObject({ code: 'POLICY_MODE_DENIED', statusCode: 403 });
    expect(resolve).toHaveBeenCalledTimes(1);
    await manager.destroyAll();
  });
  beforeAll(async () => {
    fs.closeSync(fs.openSync(dbPath, 'a'));
    execFileSync(
      'pnpm',
      ['exec', 'prisma', 'db', 'push', '--skip-generate', `--schema=${schemaPath}`],
      {
        cwd: serverRoot,
        env: { ...process.env, AGENT_TOWER_DATABASE_URL: `file:${dbPath}` },
        stdio: 'pipe',
      }
    );

    const utilsModule = await import('../../utils/index.js');
    const sessionManagerModule = await import('../session-manager.js');
    const outputModule = await import('../../output/index.js');
    const backgroundServiceModule = await import('../workspace-background-service.service.js');
    const backgroundManagerModule = await import('../workspace-background-process-manager.js');
    const startErrorModule = await import('../../executors/start-error.js');
    prisma = utilsModule.prisma;
    SessionManager = sessionManagerModule.SessionManager;
    sessionMsgStoreManager = outputModule.sessionMsgStoreManager;
    WorkspaceBackgroundService = backgroundServiceModule.WorkspaceBackgroundService;
    WorkspaceBackgroundProcessManager = backgroundManagerModule.WorkspaceBackgroundProcessManager;
    markPreChildProcessFailure = startErrorModule.markPreChildProcessFailure;
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    getProviderByIdMock.mockReturnValue(null);
    getExecutorByProviderMock.mockReset();
    getExecutorByProviderMock.mockImplementation(createMockExecutor);
    clearAgentApiCredentials();
    await prisma.executionProcess.deleteMany();
    await prisma.conversation.deleteMany();
    await prisma.session.deleteMany();
    await prisma.workspace.deleteMany();
    await prisma.task.deleteMany();
    await prisma.project.deleteMany();
  });

  describe('COMMIT_MSG runtime cleanup', () => {
    it.each(['completed', 'failed', 'extraction-error'] as const)(
      'closes the ACP runtime after a %s job while retaining its result and status',
      async (outcome) => {
        const { getCommitMessageService } = await import('../../core/container.js');
        const service = getCommitMessageService();
        const extract = vi.spyOn(service, 'extractAndCache');
        if (outcome === 'extraction-error') extract.mockRejectedValueOnce(new Error('cache unavailable'));
        const { manager, driverSession, turns, credential, session, workspace } = await createCommitMessageAcpFixture();
        try {
          if (outcome === 'failed') turns[0]!.reject(new Error('model request failed'));
          else turns[0]!.resolve({ stopReason: 'end_turn' });

          await vi.waitFor(async () => {
            expect(await prisma.executionProcess.findFirst({ where: { sessionId: session.id } }))
              .toMatchObject({ cleanupState: 'CONFIRMED' });
            expect(manager.hasRuntimeProcessOwner(driverSession.runtimeInstanceId, session.id, 1)).toBe(false);
          });
          expect(driverSession.close).toHaveBeenCalledOnce();
          expect(validateAgentApiCredential(credential)).toBeNull();
          const persisted = await prisma.session.findUniqueOrThrow({ where: { id: session.id } });
          expect(persisted.status).toBe(outcome === 'failed' ? SessionStatus.FAILED : SessionStatus.COMPLETED);
          expect(persisted.logSnapshot).toContain('fix: release commit message runtime');
          expect(sessionMsgStoreManager.has(session.id)).toBe(false);
          expect(extract).toHaveBeenCalledTimes(outcome === 'failed' ? 0 : 1);
          const savedWorkspace = await prisma.workspace.findUniqueOrThrow({ where: { id: workspace.id } });
          expect(savedWorkspace.commitMessage).toBe(outcome === 'completed' ? 'fix: release commit message runtime' : null);
        } finally {
          extract.mockRestore();
          await manager.destroyAll();
        }
      },
    );

    it('waits for result extraction before closing, and retries a failed process cleanup', async () => {
      const { getCommitMessageService } = await import('../../core/container.js');
      const service = getCommitMessageService();
      const originalExtract = service.extractAndCache.bind(service);
      const extracting = deferred<void>();
      const releaseExtraction = deferred<void>();
      const extract = vi.spyOn(service, 'extractAndCache').mockImplementation(async (id) => {
        extracting.resolve();
        await releaseExtraction.promise;
        await originalExtract(id);
      });
      const { manager, driverSession, turns, session, workspace } = await createCommitMessageAcpFixture();
      vi.mocked(driverSession.close).mockRejectedValueOnce(new Error('owned process tree still alive'));
      try {
        turns[0]!.resolve({ stopReason: 'end_turn' });
        await extracting.promise;
        expect(driverSession.close).not.toHaveBeenCalled();
        releaseExtraction.resolve();
        await vi.waitFor(async () => {
          expect(await prisma.executionProcess.findFirst({ where: { sessionId: session.id } }))
            .toMatchObject({ cleanupState: 'FAILED', cleanupAttemptCount: 1 });
        });
        expect(manager.hasRuntimeProcessOwner(driverSession.runtimeInstanceId, session.id, 1)).toBe(true);
        await manager.retryFailedRuntimeDisposals();
        expect(driverSession.close).toHaveBeenCalledTimes(2);
        expect(await prisma.executionProcess.findFirst({ where: { sessionId: session.id } }))
          .toMatchObject({ cleanupState: 'CONFIRMED', cleanupError: null });
        expect(await prisma.session.findUnique({ where: { id: session.id } }))
          .toMatchObject({ status: SessionStatus.COMPLETED });
        expect(await prisma.workspace.findUnique({ where: { id: workspace.id } }))
          .toMatchObject({ commitMessage: 'fix: release commit message runtime' });
      } finally {
        releaseExtraction.resolve();
        extract.mockRestore();
        await manager.destroyAll();
      }
    });

    it('closes the runtime even when final snapshot persistence fails', async () => {
      const { manager, driverSession, turns, session } = await createCommitMessageAcpFixture();
      const flush = vi.spyOn(manager as any, 'flushSnapshotPersist')
        .mockRejectedValueOnce(new Error('snapshot write failed'));
      try {
        turns[0]!.resolve({ stopReason: 'end_turn' });
        await vi.waitFor(async () => {
          expect(await prisma.executionProcess.findFirst({ where: { sessionId: session.id } }))
            .toMatchObject({ cleanupState: 'CONFIRMED' });
        });
        expect(driverSession.close).toHaveBeenCalledOnce();
      } finally {
        flush.mockRestore();
        await (manager as any).flushSnapshotPersist(session.id, SessionStatus.COMPLETED);
        sessionMsgStoreManager.delete(session.id);
        await manager.destroyAll();
      }
    });

    it('does not close a newer turn when an older commit-message finalizer finishes late', async () => {
      const { getCommitMessageService } = await import('../../core/container.js');
      const extracting = deferred<void>();
      const releaseExtraction = deferred<void>();
      const extract = vi.spyOn(getCommitMessageService(), 'extractAndCache').mockImplementationOnce(async () => {
        extracting.resolve();
        await releaseExtraction.promise;
      });
      const { manager, driverSession, turns, session } = await createCommitMessageAcpFixture();
      try {
        turns[0]!.resolve({ stopReason: 'end_turn' });
        await extracting.promise;
        const oldFinalization = (manager as any).sessionFinalizations.get(session.id) as Promise<void>;
        await manager.sendMessage(session.id, 'generate an updated commit message');
        releaseExtraction.resolve();
        await oldFinalization;
        expect(driverSession.close).not.toHaveBeenCalled();
        expect(manager.hasActiveTurn(session.id)).toBe(true);
        turns[1]!.resolve({ stopReason: 'end_turn' });
        await vi.waitFor(async () => {
          expect(await prisma.executionProcess.findFirst({ where: { sessionId: session.id } }))
            .toMatchObject({ cleanupState: 'CONFIRMED' });
        });
        expect(driverSession.close).toHaveBeenCalledOnce();
      } finally {
        releaseExtraction.resolve();
        extract.mockRestore();
        await manager.destroyAll();
      }
    });
  });

  it('requires a Provider runtime supported by the selected Agent before persisting a session', async () => {
    const { workspace } = await createSessionFixture();
    const manager = new SessionManager(new EventBus());

    await expect(manager.create(
      workspace.id,
      AgentType.QWEN_CODE,
      'run qwen without an ACP provider',
    )).rejects.toThrow("Agent 'QWEN_CODE' does not support the 'CLI' runtime");

    getProviderByIdMock.mockReturnValue({
      id: 'qwen-acp-provider',
      name: 'Qwen Code ACP',
      agentType: AgentType.QWEN_CODE,
      runtimeType: 'ACP',
      executionPermission: 'FULL_ACCESS' as const,
      env: {},
      config: {},
      isDefault: false,
    });
    const created = await manager.create(
      workspace.id,
      AgentType.QWEN_CODE,
      'run qwen through ACP',
      'DEFAULT',
      'qwen-acp-provider',
    );

    expect(created).toMatchObject({
      agentType: AgentType.QWEN_CODE,
      runtimeType: 'ACP',
      providerId: 'qwen-acp-provider',
    });
  });

  it.each([
    ['start', 'ASK'], ['start', 'AUTO_SANDBOX'],
    ['startFollowUp', 'ASK'], ['startFollowUp', 'AUTO_SANDBOX'],
  ] as const)('rejects %s of an old CLI Session after a real same-ID import to ACP %s', async (method, executionPermission) => {
    const providers = await import('../../executors/providers.js');
    const originalDataDir = process.env.AGENT_TOWER_DATA_DIR;
    const importDir = fs.mkdtempSync(path.join(testDir, 'provider-import-'));
    const driver: RuntimeDriver = { type: RuntimeType.CLI, open: vi.fn() };
    const manager = new SessionManager(new EventBus(), undefined, new StaticRuntimeRegistry([driver]));
    try {
      process.env.AGENT_TOWER_DATA_DIR = importDir;
      providers.reloadProviders();
      const provider = providers.createProvider({
        name: 'Original CLI', agentType: AgentType.CODEX, runtimeType: RuntimeType.CLI,
        executionPermission: 'FULL_ACCESS', env: {}, config: {}, isDefault: false,
      });
      getProviderByIdMock.mockImplementation(providers.getProviderById);
      const { workspace, session } = await createSessionFixture({ providerId: provider.id });
      const resumeSource = await prisma.session.create({ data: {
        workspaceId: workspace.id, agentType: AgentType.CODEX, runtimeType: RuntimeType.CLI,
        prompt: 'previous turn', status: SessionStatus.COMPLETED, externalSessionId: 'previous-native-session',
      } });
      const backup = providers.createProviderBackup();
      backup.providers = [{ ...backup.providers.find(item => item.id === provider.id)!, runtimeType: RuntimeType.ACP, executionPermission }];
      expect(providers.importProvidersFromBackup(backup).summary.overwrite).toBe(1);
      providers.reloadProviders();
      expect(providers.getProviderById(provider.id)).toMatchObject({ runtimeType: RuntimeType.ACP, executionPermission });
      const starting = method === 'start' ? manager.start(session.id) : manager.startFollowUp(session.id, resumeSource.id);
      await expect(starting).rejects.toMatchObject({ code: 'PROVIDER_EXECUTION_MISMATCH', statusCode: 400 });
      expect(driver.open).not.toHaveBeenCalled();
      expect(getExecutorByProviderMock).not.toHaveBeenCalled();
      expect(await prisma.executionProcess.count({ where: { sessionId: session.id } })).toBe(0);
      expect(await prisma.session.findUniqueOrThrow({ where: { id: session.id } })).toMatchObject({ runtimeType: RuntimeType.CLI });
    } finally {
      await manager.destroyAll();
      if (originalDataDir === undefined) delete process.env.AGENT_TOWER_DATA_DIR;
      else process.env.AGENT_TOWER_DATA_DIR = originalDataDir;
      providers.reloadProviders();
      fs.rmSync(importDir, { recursive: true, force: true });
    }
  });

  it.each(['resource-cleanup', 'task-soft-deleted'] as const)(
    'records an already spawned process owner during %s', async (boundary) => {
      const { withSessionResourceCleanup } = await import('../session-resource-cleanup.js');
      const { workspace, session } = await createSessionFixture();
      await prisma.session.update({ where: { id: session.id }, data: {
        status: 'RUNNING', runtimeLaunchState: 'CLAIMED', runtimeLaunchClaimCount: 1,
      } });
      if (boundary === 'task-soft-deleted') {
        await prisma.task.update({ where: { id: workspace.taskId }, data: { deletedAt: new Date() } });
      }
      const manager = new SessionManager(new EventBus());
      try {
        await withSessionResourceCleanup({ workspaceId: workspace.id }, async () => {
          await (manager as any).handleRuntimeProcessEvent({
            type: 'started', towerSessionId: session.id, runtimeInstanceId: 'late-start-owner',
            launchClaimNumber: 1, pid: 999999, processGroupId: '999999',
            birthMarker: 'late-start-birth', ownershipToken: 'late-start-token',
          });
          expect(await prisma.executionProcess.findFirst({ where: { sessionId: session.id } }))
            .toMatchObject({ cleanupState: 'ACTIVE', runtimeInstanceId: 'late-start-owner' });
          await (manager as any).handleRuntimeProcessEvent({
            type: 'tree_cleanup_completed', towerSessionId: session.id,
            runtimeInstanceId: 'late-start-owner', launchClaimNumber: 1,
          });
          expect(await manager.isRuntimeCleanupConfirmed(session.id)).toBe(true);
        });
      } finally {
        await manager.destroyAll();
      }
    },
  );

  it('resolves the latest Provider transport snapshot for every new or retried spawn', async () => {
    const first = await createSessionFixture({ providerId: 'provider-snapshot' });
    const second = await createSessionFixture({ providerId: 'provider-snapshot' });
    const provider = {
      id: 'provider-snapshot',
      name: 'Provider Snapshot',
      agentType: AgentType.CODEX,
      executionPermission: 'FULL_ACCESS' as const,
      env: {},
      config: { disableResponsesWebsocket: false },
      isDefault: false,
    };
    const executorSnapshots: boolean[] = [];
    getProviderByIdMock.mockImplementation(() => provider);
    getExecutorByProviderMock.mockImplementation(() => {
      const snapshot = provider.config.disableResponsesWebsocket;
      executorSnapshots.push(snapshot);
      return createMockExecutor();
    });
    spawnMock
      .mockResolvedValueOnce(spawnResultFor(new ControlledPty()))
      .mockResolvedValueOnce(spawnResultFor(new ControlledPty()));

    const manager = new SessionManager(new EventBus());
    await manager.start(first.session.id);
    provider.config.disableResponsesWebsocket = true;
    await manager.start(second.session.id);

    expect(getExecutorByProviderMock).toHaveBeenNthCalledWith(1, expect.objectContaining({ id: 'provider-snapshot', executionPermission: 'FULL_ACCESS' }));
    expect(getExecutorByProviderMock).toHaveBeenNthCalledWith(2, expect.objectContaining({ id: 'provider-snapshot', executionPermission: 'FULL_ACCESS' }));
    expect(executorSnapshots).toEqual([false, true]);
    await manager.destroyAll();
  });

  it('uses one latest Provider snapshot for follow-up resume and its new-session fallback', async () => {
    const provider = {
      id: 'provider-follow-up-snapshot',
      name: 'Provider Follow-up Snapshot',
      agentType: AgentType.CODEX,
      executionPermission: 'FULL_ACCESS' as const,
      env: {},
      config: { disableResponsesWebsocket: true },
      isDefault: false,
    };
    const observed: Array<{ path: 'resume' | 'fallback'; disabled: boolean }> = [];
    getProviderByIdMock.mockImplementation(() => provider);
    getExecutorByProviderMock.mockImplementation(() => {
      const disabled = provider.config.disableResponsesWebsocket;
      return {
        agentType: AgentType.CODEX,
        displayName: 'Mock Codex',
        getAvailabilityInfo: vi.fn(),
        getCapabilities: vi.fn(() => []),
        spawnFollowUp: vi.fn(async () => {
          observed.push({ path: 'resume', disabled });
          provider.config.disableResponsesWebsocket = false;
          throw markPreChildProcessFailure(new Error('synthetic resume failure'));
        }),
        spawn: vi.fn(async () => {
          observed.push({ path: 'fallback', disabled });
          return spawnResultFor(new ControlledPty());
        }),
      };
    });
    const { session } = await createSessionFixture({ providerId: provider.id });
    await prisma.session.update({
      where: { id: session.id },
      data: { logSnapshot: JSON.stringify({ sessionId: 'codex-thread-1', entries: [] }) },
    });

    const manager = new SessionManager(new EventBus());
    await manager.sendMessage(session.id, 'continue with the current provider');

    expect(getExecutorByProviderMock).toHaveBeenCalledTimes(1);
    expect(observed).toEqual([
      { path: 'resume', disabled: true },
      { path: 'fallback', disabled: true },
    ]);
    await expect(prisma.session.findUnique({ where: { id: session.id } })).resolves.toMatchObject({
      runtimeLaunchState: 'PROCESS_RECORDED',
      runtimeLaunchClaimCount: 1,
      runtimeLaunchResolvedCount: 1,
      runtimeLaunchProcessCount: 1,
    });
    await manager.destroyAll();
  });

  it('keeps terminal conversation follow-ups compatible without a TeamRun invocation identity', async () => {
    const conversation = await prisma.conversation.create({
      data: {
        title: 'Lifecycle conversation',
        directoryName: `lifecycle-conversation-${Date.now()}`,
        workingDir: testDir,
        session: {
          create: {
            context: 'CONVERSATION',
            agentType: AgentType.CODEX,
            variant: 'DEFAULT',
            prompt: 'initial question',
            status: SessionStatus.COMPLETED,
          },
        },
      },
      include: { session: true },
    });
    spawnMock.mockResolvedValueOnce(spawnResultFor(new ControlledPty()));
    const manager = new SessionManager(new EventBus());

    await expect(manager.sendMessage(conversation.session!.id, 'follow-up question'))
      .resolves.toMatchObject({ id: conversation.session!.id });

    expect(spawnMock).toHaveBeenCalledTimes(1);
    await expect(prisma.session.findUnique({ where: { id: conversation.session!.id } }))
      .resolves.toMatchObject({ status: SessionStatus.RUNNING });
    await manager.destroyAll();
  });

  it('serializes ACP stop and resend, then reconnects with the persisted external session id', async () => {
    const provider = {
      id: 'reused-acp-provider',
      name: 'Reused ACP Provider',
      agentType: AgentType.CODEX,
      runtimeType: 'ACP',
      executionPermission: 'FULL_ACCESS' as const,
      env: {},
      config: {},
      isDefault: false,
    };
    getProviderByIdMock.mockReturnValue(provider);
    const { session } = await createSessionFixture({ providerId: provider.id });
    await prisma.session.update({
      where: { id: session.id },
      data: {
        runtimeType: 'ACP',
        status: SessionStatus.COMPLETED,
        runtimeLaunchState: 'PROCESS_RECORDED',
        runtimeLaunchClaimCount: 1,
        runtimeLaunchResolvedCount: 1,
        runtimeLaunchProcessCount: 1,
        externalSessionId: 'external-acp-session',
        logSnapshot: JSON.stringify({
          sessionId: 'external-acp-session',
          entries: [],
          seq: 3,
        }),
      },
    });
    await prisma.executionProcess.create({
      data: {
        sessionId: session.id,
        launchClaimNumber: 1,
        runtimeInstanceId: 'reused-acp-runtime',
        pid: 4301,
        processGroupId: '4301',
        birthMarker: 'test-birth:4301',
        ownershipToken: 'test-owner:4301',
        cleanupState: 'ACTIVE',
      },
    });

    const completion = new Promise<never>(() => undefined);
    const hasActiveTurn = vi.fn()
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(true)
      .mockReturnValue(false);
    const stopCleanup = deferred<void>();
    const withStartAdmission = async <T>(towerSessionId: string, operation: (admission: {
      towerSessionId: string;
      signal: AbortSignal;
      throwIfCancelled(): void;
    }) => Promise<T>) => operation({
      towerSessionId,
      signal: new AbortController().signal,
      throwIfCancelled: () => undefined,
    });
    const runtimeCoordinator = {
      hasActiveTurn,
      getState: vi.fn(() => ({ runtimeType: RuntimeType.ACP, turnState: 'IDLE' })),
      withStartAdmission: vi.fn(withStartAdmission),
      retryDisposedSessionCleanup: vi.fn(async () => undefined),
      startTurn: vi.fn(async (_input: StartRuntimeTurnInput) => ({ turnId: 'turn-2', completion })),
      abandonTurn: vi.fn(async () => true),
      cancelTurn: vi.fn(async () => undefined),
      cancelAndDisposeSession: vi.fn(async () => {
        await stopCleanup.promise;
        await prisma.executionProcess.updateMany({
          where: { sessionId: session.id },
          data: { cleanupState: 'CONFIRMED' },
        });
      }),
      disposeSession: vi.fn(async () => {
        await prisma.executionProcess.updateMany({
          where: { sessionId: session.id },
          data: { cleanupState: 'CONFIRMED' },
        });
      }),
      hasRuntimeProcessOwner: vi.fn(() => false),
      destroyAll: vi.fn(async () => undefined),
    };
    const manager = new SessionManager(new EventBus());
    (manager as any).runtimeCoordinator = runtimeCoordinator;

    await manager.sendMessage(session.id, 'continue on the reused ACP connection');

    expect(runtimeCoordinator.startTurn).toHaveBeenCalledWith(expect.objectContaining({
      towerSessionId: session.id,
      runtimeType: 'ACP',
      resumeExternalSessionId: 'external-acp-session',
      resumeMode: 'resume',
      historyBoundaryEntryId: expect.any(String),
      prompt: expect.stringContaining('::agent-download{file="output/report.pdf"}'),
    }));
    const startInput = runtimeCoordinator.startTurn.mock.calls[0]?.[0];
    expect(startInput?.msgStore.getSnapshot().entries.at(-1)?.id)
      .toBe(startInput?.historyBoundaryEntryId);
    expect((await prisma.session.findUnique({ where: { id: session.id } }))?.status)
      .toBe(SessionStatus.RUNNING);
    await expect(prisma.session.findUnique({ where: { id: session.id } })).resolves.toMatchObject({
      runtimeLaunchState: 'REUSED',
      runtimeLaunchClaimCount: 2,
      runtimeLaunchResolvedCount: 2,
      runtimeLaunchProcessCount: 1,
    });
    expect(await prisma.executionProcess.count({ where: { sessionId: session.id } })).toBe(1);

    // Even if a stale terminal value is observed, an active Runtime turn wins.
    await prisma.session.update({
      where: { id: session.id },
      data: { status: SessionStatus.COMPLETED },
    });
    const stopping = manager.stop(session.id);
    await vi.waitFor(() => {
      expect(runtimeCoordinator.cancelAndDisposeSession).toHaveBeenCalledWith(session.id);
    });
    const resending = manager.sendMessage(session.id, 'resend after explicit stop');
    await Promise.resolve();

    expect(runtimeCoordinator.startTurn).toHaveBeenCalledTimes(1);
    stopCleanup.resolve();
    await stopping;
    await resending;

    expect(runtimeCoordinator.abandonTurn).not.toHaveBeenCalled();
    expect(runtimeCoordinator.cancelTurn).not.toHaveBeenCalled();
    expect(runtimeCoordinator.disposeSession).not.toHaveBeenCalled();
    expect(runtimeCoordinator.startTurn).toHaveBeenCalledTimes(2);
    expect(runtimeCoordinator.startTurn.mock.calls[1]?.[0]).toEqual(expect.objectContaining({
      towerSessionId: session.id,
      externalSessionId: 'external-acp-session',
      resumeExternalSessionId: 'external-acp-session',
      resumeMode: 'resume',
      prompt: expect.stringContaining('resend after explicit stop'),
    }));
    expect((await prisma.session.findUnique({ where: { id: session.id } }))?.status)
      .toBe(SessionStatus.RUNNING);
    await manager.destroyAll();
  });

  it('loads ACP history for an incomplete session even when a snapshot exists', async () => {
    const provider = {
      id: 'interrupted-acp-provider',
      name: 'Interrupted ACP Provider',
      agentType: AgentType.CODEX,
      runtimeType: RuntimeType.ACP,
      executionPermission: 'FULL_ACCESS' as const,
      env: {},
      config: {},
      isDefault: false,
    };
    getProviderByIdMock.mockReturnValue(provider);
    const { session } = await createSessionFixture({ providerId: provider.id });
    await prisma.session.update({
      where: { id: session.id },
      data: {
        runtimeType: RuntimeType.ACP,
        status: SessionStatus.RUNNING,
        externalSessionId: 'interrupted-acp-session',
        logSnapshot: JSON.stringify({
          sessionId: 'interrupted-acp-session',
          entries: [],
          seq: 2,
        }),
      },
    });

    const completion = new Promise<never>(() => undefined);
    const withStartAdmission = async <T>(towerSessionId: string, operation: (admission: {
      towerSessionId: string;
      signal: AbortSignal;
      throwIfCancelled(): void;
    }) => Promise<T>) => operation({
      towerSessionId,
      signal: new AbortController().signal,
      throwIfCancelled: () => undefined,
    });
    const runtimeCoordinator = {
      hasActiveTurn: vi.fn(() => false),
      getState: vi.fn(() => ({ runtimeType: RuntimeType.ACP, turnState: 'IDLE' })),
      withStartAdmission: vi.fn(withStartAdmission),
      retryDisposedSessionCleanup: vi.fn(async () => undefined),
      startTurn: vi.fn(async (_input: StartRuntimeTurnInput) => ({ turnId: 'turn-2', completion })),
      abandonTurn: vi.fn(async () => true),
      cancelTurn: vi.fn(async () => undefined),
      disposeSession: vi.fn(async () => undefined),
      destroyAll: vi.fn(async () => undefined),
    };
    const manager = new SessionManager(new EventBus());
    (manager as any).runtimeCoordinator = runtimeCoordinator;

    await manager.sendMessage(session.id, 'continue after interruption');

    expect(runtimeCoordinator.startTurn).toHaveBeenCalledWith(expect.objectContaining({
      towerSessionId: session.id,
      runtimeType: RuntimeType.ACP,
      resumeExternalSessionId: 'interrupted-acp-session',
      resumeMode: 'load',
      historyBoundaryEntryId: expect.any(String),
    }));
    const startInput = runtimeCoordinator.startTurn.mock.calls[0]?.[0];
    expect(startInput?.msgStore.getSnapshot().entries.at(-1)?.id)
      .toBe(startInput?.historyBoundaryEntryId);
    await manager.destroyAll();
  });

  it('retries a retained DISPOSED owner before an immediate ACP resend starts a new generation', async () => {
    const {
      driver,
      driverSessions,
      manager,
      observedCredentials,
      session,
    } = await createRetryableAcpStopFixture(['owned tree still alive']);
    const firstDriverSession = driverSessions[0]!;

    expect(observedCredentials).toHaveLength(2);
    expect(observedCredentials[1]).toBe(observedCredentials[0]);
    await expect(manager.stop(session.id)).rejects.toThrow('owned tree still alive');
    expect(firstDriverSession.close).toHaveBeenCalledOnce();
    expect(validateAgentApiCredential(observedCredentials[1]!)).toBeNull();

    await expect(manager.sendMessage(session.id, 'resend immediately after failed stop'))
      .resolves.toMatchObject({ id: session.id });

    expect(firstDriverSession.close).toHaveBeenCalledTimes(2);
    expect(driver.open).toHaveBeenCalledTimes(2);
    expect(vi.mocked(driver.open).mock.calls[1]?.[0]).toEqual(expect.objectContaining({
      externalSessionId: 'cleanup-retry-external',
    }));
    expect(observedCredentials).toHaveLength(3);
    expect(observedCredentials[2]).not.toBe(observedCredentials[1]);
    expect(validateAgentApiCredential(observedCredentials[2]!)).toMatchObject({ sessionId: session.id });
    expect(manager.hasRuntimeProcessOwner('cleanup-retry-runtime-1', session.id, 1)).toBe(false);
    await expect(prisma.executionProcess.findFirstOrThrow({
      where: { sessionId: session.id, runtimeInstanceId: 'cleanup-retry-runtime-1' },
    })).resolves.toMatchObject({
      launchClaimNumber: 1,
      cleanupState: 'CONFIRMED',
      cleanupError: null,
      cleanupAttemptCount: 1,
    });
    await expect(prisma.session.findUnique({ where: { id: session.id } })).resolves.toMatchObject({
      status: SessionStatus.RUNNING,
      runtimeLaunchState: 'PROCESS_RECORDED',
      runtimeLaunchClaimCount: 3,
      runtimeLaunchResolvedCount: 3,
      runtimeLaunchProcessCount: 2,
      runtimeLaunchDiagnostic: null,
    });
    expect(await prisma.executionProcess.count({
      where: { sessionId: session.id, cleanupState: 'QUARANTINED' },
    })).toBe(0);
    await manager.destroyAll();
  });

  it('rejects an immediate ACP resend without advancing launch state when retained cleanup fails again', async () => {
    const {
      driver,
      driverSessions,
      manager,
      observedCredentials,
      session,
    } = await createRetryableAcpStopFixture([
      'owned tree still alive',
      'owned tree still alive on resend',
    ]);
    const firstDriverSession = driverSessions[0]!;

    await expect(manager.stop(session.id)).rejects.toThrow('owned tree still alive');
    const launchStateBeforeResend = await prisma.session.findUniqueOrThrow({
      where: { id: session.id },
      select: {
        status: true,
        runtimeLaunchState: true,
        runtimeLaunchClaimCount: true,
        runtimeLaunchResolvedCount: true,
        runtimeLaunchProcessCount: true,
        runtimeLaunchDiagnostic: true,
      },
    });
    expect((manager as any).terminalSessions.get(session.id)).toBe(SessionStatus.CANCELLED);

    await expect(manager.sendMessage(session.id, 'resend while cleanup still fails'))
      .rejects.toThrow('owned tree still alive on resend');

    expect(firstDriverSession.close).toHaveBeenCalledTimes(2);
    expect(driver.open).toHaveBeenCalledOnce();
    expect(observedCredentials).toHaveLength(2);
    expect(validateAgentApiCredential(observedCredentials[1]!)).toBeNull();
    expect((manager as any).terminalSessions.get(session.id)).toBe(SessionStatus.CANCELLED);
    await expect(prisma.session.findUniqueOrThrow({
      where: { id: session.id },
      select: {
        status: true,
        runtimeLaunchState: true,
        runtimeLaunchClaimCount: true,
        runtimeLaunchResolvedCount: true,
        runtimeLaunchProcessCount: true,
        runtimeLaunchDiagnostic: true,
      },
    })).resolves.toEqual(launchStateBeforeResend);
    expect(manager.hasRuntimeProcessOwner('cleanup-retry-runtime-1', session.id, 1)).toBe(true);
    await expect(prisma.executionProcess.findFirstOrThrow({
      where: { sessionId: session.id, runtimeInstanceId: 'cleanup-retry-runtime-1' },
    })).resolves.toMatchObject({
      launchClaimNumber: 1,
      pid: 4401,
      processGroupId: '4401',
      birthMarker: 'test-birth:4401',
      ownershipToken: 'test-owner:4401',
      cleanupState: 'FAILED',
      cleanupError: 'owned tree still alive on resend',
      cleanupAttemptCount: 2,
    });
    expect(await prisma.executionProcess.count({
      where: { sessionId: session.id, cleanupState: 'QUARANTINED' },
    })).toBe(0);

    await expect(manager.stop(session.id)).resolves.toMatchObject({ id: session.id });
    expect(firstDriverSession.close).toHaveBeenCalledTimes(3);
    await expect(manager.sendMessage(session.id, 'send after cleanup recovery'))
      .resolves.toMatchObject({ id: session.id });
    expect(driver.open).toHaveBeenCalledTimes(2);
    expect(observedCredentials).toHaveLength(3);
    expect(validateAgentApiCredential(observedCredentials[2]!)).toMatchObject({ sessionId: session.id });
    await expect(prisma.session.findUnique({ where: { id: session.id } })).resolves.toMatchObject({
      status: SessionStatus.RUNNING,
      runtimeLaunchState: 'PROCESS_RECORDED',
      runtimeLaunchClaimCount: 3,
      runtimeLaunchResolvedCount: 3,
      runtimeLaunchProcessCount: 2,
      runtimeLaunchDiagnostic: null,
    });
    expect(await prisma.executionProcess.count({
      where: { sessionId: session.id, cleanupState: 'QUARANTINED' },
    })).toBe(0);
    await manager.destroyAll();
  });

  it('holds background cleanup retry and resend behind the same disposal evidence boundary', async () => {
    const {
      driver,
      driverSessions,
      manager,
      observedCredentials,
      session,
    } = await createRetryableAcpStopFixture([]);
    const firstDriverSession = driverSessions[0]!;
    const evidenceStarted = deferred<void>();
    const evidenceRelease = deferred<void>();
    const originalMarkCleanup = (manager as any).markRuntimeProcessCleanupState.bind(manager);
    const markCleanupSpy = vi.spyOn(manager as any, 'markRuntimeProcessCleanupState')
      .mockImplementation(async (...args: unknown[]) => {
        if (args[1] === 'cleanup-retry-runtime-1' && args[2] === 'CONFIRMED') {
          evidenceStarted.resolve();
          await evidenceRelease.promise;
        }
        return originalMarkCleanup(...args);
      });
    const coordinator = (manager as any).runtimeCoordinator;
    const retryDisposedSpy = vi.spyOn(coordinator, 'retryDisposedSessionCleanup');

    const disposal = manager.disposeRuntimeSession(session.id, 'cleanup-retry-runtime-1');
    await evidenceStarted.promise;
    const cleanupInput = await getPersistedCleanupInput(session.id, 'cleanup-retry-runtime-1');
    const launchStateBeforeAdmission = await prisma.session.findUniqueOrThrow({
      where: { id: session.id },
      select: {
        status: true,
        runtimeLaunchState: true,
        runtimeLaunchClaimCount: true,
        runtimeLaunchResolvedCount: true,
        runtimeLaunchProcessCount: true,
        runtimeLaunchDiagnostic: true,
      },
    });

    const backgroundCleanup = manager.retryRuntimeProcessCleanup(cleanupInput);
    const resend = manager.sendMessage(session.id, 'resend during cleanup evidence persistence');
    await vi.waitFor(() => expect(retryDisposedSpy).toHaveBeenCalledTimes(2));

    expect(firstDriverSession.close).toHaveBeenCalledOnce();
    expect(driver.open).toHaveBeenCalledOnce();
    expect(observedCredentials).toHaveLength(2);
    await expect(prisma.session.findUniqueOrThrow({
      where: { id: session.id },
      select: {
        status: true,
        runtimeLaunchState: true,
        runtimeLaunchClaimCount: true,
        runtimeLaunchResolvedCount: true,
        runtimeLaunchProcessCount: true,
        runtimeLaunchDiagnostic: true,
      },
    })).resolves.toEqual(launchStateBeforeAdmission);
    expect(await prisma.executionProcess.count({ where: { sessionId: session.id } })).toBe(1);
    expect(await prisma.executionProcess.count({
      where: { sessionId: session.id, cleanupState: 'QUARANTINED' },
    })).toBe(0);

    evidenceRelease.resolve();
    await Promise.all([disposal, backgroundCleanup, resend]);

    expect(firstDriverSession.close).toHaveBeenCalledOnce();
    expect(driver.open).toHaveBeenCalledTimes(2);
    expect(observedCredentials).toHaveLength(3);
    await expect(prisma.executionProcess.findFirstOrThrow({
      where: { sessionId: session.id, runtimeInstanceId: 'cleanup-retry-runtime-1' },
    })).resolves.toMatchObject({ cleanupState: 'CONFIRMED' });
    expect(await prisma.executionProcess.count({
      where: { sessionId: session.id, cleanupState: 'QUARANTINED' },
    })).toBe(0);

    retryDisposedSpy.mockRestore();
    markCleanupSpy.mockRestore();
    await manager.destroyAll();
  });

  it('rejects concurrent cleanup and resend without a phantom claim when disposal evidence remains unconfirmed', async () => {
    const {
      driver,
      driverSessions,
      manager,
      observedCredentials,
      session,
    } = await createRetryableAcpStopFixture([]);
    const firstDriverSession = driverSessions[0]!;
    const evidenceStarted = deferred<void>();
    const evidenceRelease = deferred<void>();
    let skipEvidencePersistence = true;
    const originalMarkCleanup = (manager as any).markRuntimeProcessCleanupState.bind(manager);
    const markCleanupSpy = vi.spyOn(manager as any, 'markRuntimeProcessCleanupState')
      .mockImplementation(async (...args: unknown[]) => {
        if (
          args[1] === 'cleanup-retry-runtime-1'
          && args[2] === 'CONFIRMED'
          && skipEvidencePersistence
        ) {
          evidenceStarted.resolve();
          await evidenceRelease.promise;
          skipEvidencePersistence = false;
          return undefined;
        }
        return originalMarkCleanup(...args);
      });
    const coordinator = (manager as any).runtimeCoordinator;
    const retryDisposedSpy = vi.spyOn(coordinator, 'retryDisposedSessionCleanup');

    const disposal = manager.disposeRuntimeSession(session.id, 'cleanup-retry-runtime-1');
    await evidenceStarted.promise;
    const cleanupInput = await getPersistedCleanupInput(session.id, 'cleanup-retry-runtime-1');
    const launchStateBeforeAdmission = await prisma.session.findUniqueOrThrow({
      where: { id: session.id },
      select: {
        status: true,
        runtimeLaunchState: true,
        runtimeLaunchClaimCount: true,
        runtimeLaunchResolvedCount: true,
        runtimeLaunchProcessCount: true,
        runtimeLaunchDiagnostic: true,
      },
    });
    const backgroundCleanup = manager.retryRuntimeProcessCleanup(cleanupInput);
    const resend = manager.sendMessage(session.id, 'resend while evidence persistence fails');
    await vi.waitFor(() => expect(retryDisposedSpy).toHaveBeenCalledTimes(2));
    const disposalResult = expect(disposal).rejects.toThrow('is not durably confirmed');
    const backgroundResult = expect(backgroundCleanup).rejects.toMatchObject({
      code: 'runtime_cleanup_pending',
      retryable: true,
    });
    const resendResult = expect(resend).rejects.toMatchObject({
      code: 'runtime_cleanup_pending',
      retryable: true,
    });

    evidenceRelease.resolve();
    await Promise.all([disposalResult, backgroundResult, resendResult]);

    expect(firstDriverSession.close).toHaveBeenCalledOnce();
    expect(driver.open).toHaveBeenCalledOnce();
    expect(observedCredentials).toHaveLength(2);
    await expect(prisma.session.findUniqueOrThrow({
      where: { id: session.id },
      select: {
        status: true,
        runtimeLaunchState: true,
        runtimeLaunchClaimCount: true,
        runtimeLaunchResolvedCount: true,
        runtimeLaunchProcessCount: true,
        runtimeLaunchDiagnostic: true,
      },
    })).resolves.toEqual(launchStateBeforeAdmission);
    expect(manager.hasRuntimeProcessOwner('cleanup-retry-runtime-1', session.id, 1)).toBe(true);
    await expect(prisma.executionProcess.findFirstOrThrow({
      where: { sessionId: session.id, runtimeInstanceId: 'cleanup-retry-runtime-1' },
    })).resolves.toMatchObject({ cleanupState: 'FAILED' });
    expect(await prisma.executionProcess.count({
      where: { sessionId: session.id, cleanupState: 'QUARANTINED' },
    })).toBe(0);

    await expect(manager.retryRuntimeProcessCleanup(cleanupInput)).resolves.toBeUndefined();
    expect(firstDriverSession.close).toHaveBeenCalledOnce();
    expect(manager.hasRuntimeProcessOwner('cleanup-retry-runtime-1', session.id, 1)).toBe(false);
    await expect(manager.sendMessage(session.id, 'resend after evidence recovery'))
      .resolves.toMatchObject({ id: session.id });
    expect(driver.open).toHaveBeenCalledTimes(2);
    expect(observedCredentials).toHaveLength(3);
    expect(await prisma.executionProcess.count({
      where: { sessionId: session.id, cleanupState: 'QUARANTINED' },
    })).toBe(0);

    retryDisposedSpy.mockRestore();
    markCleanupSpy.mockRestore();
    await manager.destroyAll();
  });

  it('cancels an admission-first resend before background cleanup can close its DriverSession', async () => {
    const {
      driver,
      driverSessions,
      manager,
      observedCredentials,
      session,
      turns,
    } = await createRetryableAcpStopFixture([]);
    const driverSession = driverSessions[0]!;
    turns.at(-1)!.resolve({ stopReason: 'end_turn' });
    await vi.waitFor(async () => {
      const current = await prisma.session.findUniqueOrThrow({ where: { id: session.id } });
      expect(current.status).toBe(SessionStatus.COMPLETED);
    });

    const runTurnEntered = deferred<void>();
    const runTurnRelease = deferred<void>();
    vi.mocked(driverSession.runTurn).mockImplementationOnce(async (turn) => {
      runTurnEntered.resolve();
      await runTurnRelease.promise;
      turn.admissionSignal?.throwIfAborted();
      return { completion: new Promise<RuntimeTurnOutcome>(() => undefined) };
    });
    const cleanupInput = await getPersistedCleanupInput(session.id, 'cleanup-retry-runtime-1');

    const resend = manager.sendMessage(session.id, 'resend interrupted during driver handoff');
    await runTurnEntered.promise;
    const backgroundCleanup = manager.retryRuntimeProcessCleanup(cleanupInput);
    await Promise.resolve();

    expect(driverSession.close).not.toHaveBeenCalled();
    runTurnRelease.resolve();
    await expect(resend).rejects.toMatchObject({ code: 'runtime_admission_cancelled', retryable: true });
    await expect(backgroundCleanup).resolves.toBeUndefined();

    expect(driver.open).toHaveBeenCalledOnce();
    expect(driverSession.close).toHaveBeenCalledOnce();
    expect(new Set(observedCredentials).size).toBe(1);
    expect(validateAgentApiCredential(observedCredentials[0]!)).toBeNull();
    await expect(prisma.session.findUniqueOrThrow({ where: { id: session.id } })).resolves.toMatchObject({
      runtimeLaunchState: 'SAFE_PRE_CHILD_FAILURE',
      runtimeLaunchClaimCount: 3,
      runtimeLaunchResolvedCount: 3,
      runtimeLaunchProcessCount: 1,
    });
    await expect(prisma.executionProcess.findFirstOrThrow({
      where: { sessionId: session.id, runtimeInstanceId: 'cleanup-retry-runtime-1' },
    })).resolves.toMatchObject({ cleanupState: 'CONFIRMED' });
    expect(await prisma.executionProcess.count({
      where: { sessionId: session.id, cleanupState: 'QUARANTINED' },
    })).toBe(0);
    await manager.destroyAll();
  });

  it.each([
    ['start', 'entry'], ['startFollowUp', 'entry'],
    ['start', 'backend'], ['startFollowUp', 'backend'],
  ] as const)('resolves a Claude MCP %s failure with missing %s and permits cleanup and retry', async (method, missing) => {
    const { ClaudeCodeExecutor } = await import('../../executors/claude-code.executor.js');
    // Exercise the real configuration builder and CLI Driver; only substitute
    // the PTY transport after configuration succeeds.
    class TestClaudeExecutor extends ClaudeCodeExecutor {
      protected override async spawnWithStdin(): Promise<SpawnedChild> { return spawnMock(); }
    }
    const executor = new TestClaudeExecutor({ executionPermission: 'FULL_ACCESS' });
    const provider = {
      id: 'claude-mcp-recovery', name: 'Claude MCP recovery', agentType: AgentType.CLAUDE_CODE,
      runtimeType: RuntimeType.CLI, executionPermission: 'FULL_ACCESS' as const,
      config: {}, env: {}, isDefault: false,
    };
    getProviderByIdMock.mockReturnValue(provider);
    getExecutorByProviderMock.mockReturnValue(executor);
    const { workspace, session } = await createSessionFixture({ providerId: provider.id, agentType: AgentType.CLAUDE_CODE });
    const resumeSource = await prisma.session.create({ data: {
      workspaceId: workspace.id, agentType: AgentType.CLAUDE_CODE, prompt: 'previous turn',
      status: SessionStatus.COMPLETED, externalSessionId: 'previous-claude-session',
    } });
    const entry = path.join(serverRoot, 'src', 'mcp', 'index.ts');
    const manager = new SessionManager(new EventBus());
    const pty = new ControlledPty();
    spawnMock.mockReset();
    spawnMock.mockResolvedValueOnce(spawnResultFor(pty));
    vi.stubEnv('AGENT_TOWER_DESKTOP_RUNTIME_MODE', undefined);
    vi.stubEnv('AGENT_TOWER_MCP_ENTRY', missing === 'entry' ? path.join(testDir, 'missing-mcp.js') : entry);
    vi.stubEnv('AGENT_TOWER_URL', missing === 'backend' ? undefined : 'http://127.0.0.1:12580');
    vi.stubEnv('AGENT_TOWER_PORT', undefined);
    try {
      const starting = method === 'start' ? manager.start(session.id) : manager.startFollowUp(session.id, resumeSource.id);
      await expect(starting).rejects.toThrow(missing === 'entry'
        ? 'Agent Tower MCP entry not found'
        : 'AGENT_TOWER_URL or AGENT_TOWER_PORT is required');
      expect(spawnMock).not.toHaveBeenCalled();
      expect(await prisma.executionProcess.count({ where: { sessionId: session.id } })).toBe(0);
      await expect(prisma.session.findUniqueOrThrow({ where: { id: session.id } })).resolves.toMatchObject({
        status: SessionStatus.CANCELLED, runtimeLaunchState: 'SAFE_PRE_CHILD_FAILURE',
        runtimeLaunchClaimCount: 1, runtimeLaunchResolvedCount: 1, runtimeLaunchProcessCount: 0,
      });
      expect(await manager.isRuntimeCleanupConfirmed(session.id)).toBe(true);
      await expect(manager.stop(session.id)).resolves.toMatchObject({ id: session.id });

      vi.stubEnv('AGENT_TOWER_MCP_ENTRY', entry);
      vi.stubEnv('AGENT_TOWER_URL', 'http://127.0.0.1:12580');
      await expect(manager.sendMessage(session.id, 'retry after correcting MCP configuration')).resolves.toMatchObject({ id: session.id });
      expect(spawnMock).toHaveBeenCalledOnce();
      await expect(prisma.session.findUniqueOrThrow({ where: { id: session.id } })).resolves.toMatchObject({
        status: SessionStatus.RUNNING, runtimeLaunchState: 'PROCESS_RECORDED',
        runtimeLaunchClaimCount: 2, runtimeLaunchResolvedCount: 2, runtimeLaunchProcessCount: 1,
      });
      await manager.stop(session.id);
      expect(pty.killed).toBe(true);
      expect(await manager.isRuntimeCleanupConfirmed(session.id)).toBe(true);
      expect(await prisma.executionProcess.findMany({ where: { sessionId: session.id } }))
        .toMatchObject([{ launchClaimNumber: 2, cleanupState: 'CONFIRMED' }]);
    } finally {
      vi.unstubAllEnvs();
      await manager.destroyAll();
    }
  });

  it.each(['start', 'startFollowUp'] as const)(
    'revokes a public %s before runtime admission when stop wins during preparation',
    async (method) => {
      const { workspace, session } = await createSessionFixture();
      const resumeSource = await prisma.session.create({
        data: {
          workspaceId: workspace.id,
          agentType: AgentType.CODEX,
          prompt: 'previous turn',
          status: SessionStatus.COMPLETED,
          externalSessionId: 'previous-external-session',
        },
      });
      const manager = new SessionManager(new EventBus());
      const coordinator = (manager as any).runtimeCoordinator;
      const withStartAdmission = vi.spyOn(coordinator, 'withStartAdmission');
      const sessionRead = deferred<void>();
      const originalFindSession = (manager as any).findSessionExecutionRecord.bind(manager);
      vi.spyOn(manager as any, 'findSessionExecutionRecord').mockImplementation(async (sessionId: unknown) => {
        const record = await originalFindSession(String(sessionId));
        sessionRead.resolve();
        return record;
      });
      const preparationGate = deferred<void>();
      (manager as any).pendingAutoCommits.set(session.id, preparationGate.promise);

      const starting = method === 'start'
        ? manager.start(session.id)
        : manager.startFollowUp(session.id, resumeSource.id);
      const startingResult = expect(starting).rejects.toMatchObject({ code: 'SESSION_NOT_ADMITTED' });
      await sessionRead.promise;
      expect(withStartAdmission).not.toHaveBeenCalled();

      await expect(manager.stop(session.id)).resolves.toMatchObject({ id: session.id });
      await startingResult;
      expect(withStartAdmission).not.toHaveBeenCalled();
      expect(spawnMock).not.toHaveBeenCalled();
      await expect(prisma.session.findUniqueOrThrow({ where: { id: session.id } })).resolves.toMatchObject({
        status: SessionStatus.CANCELLED,
        runtimeLaunchState: 'NOT_STARTED',
        runtimeLaunchClaimCount: 0,
      });

      preparationGate.resolve();
      expect(withStartAdmission).not.toHaveBeenCalled();
      expect(spawnMock).not.toHaveBeenCalled();

      const recoveryPty = new ControlledPty();
      spawnMock.mockResolvedValueOnce(spawnResultFor(recoveryPty));
      await expect(manager.sendMessage(session.id, 'recover after the completed stop'))
        .resolves.toMatchObject({ id: session.id });
      expect(spawnMock).toHaveBeenCalledOnce();
      await manager.stop(session.id);
      await manager.destroyAll();
    },
  );

  it.each(['start', 'startFollowUp'] as const)(
    'does not start public %s preparation while stop intent is already in flight',
    async (method) => {
      const { workspace, session } = await createSessionFixture();
      const resumeSource = await prisma.session.create({
        data: {
          workspaceId: workspace.id,
          agentType: AgentType.CODEX,
          prompt: 'previous turn',
          status: SessionStatus.COMPLETED,
        },
      });
      const manager = new SessionManager(new EventBus());
      const findSession = vi.spyOn(manager as any, 'findSessionExecutionRecord');
      const waitForAutoCommit = vi.spyOn(manager as any, 'waitForPendingAutoCommit');
      const stopBlocker = (manager as any).reserveSessionAction(session.id);
      const stopping = manager.stop(session.id);

      try {
        const starting = method === 'start'
          ? manager.start(session.id)
          : manager.startFollowUp(session.id, resumeSource.id);

        await expect(starting).rejects.toMatchObject({ code: 'SESSION_NOT_ADMITTED' });
        expect(findSession).not.toHaveBeenCalled();
        expect(waitForAutoCommit).not.toHaveBeenCalled();
        expect(spawnMock).not.toHaveBeenCalled();
      } finally {
        stopBlocker.release();
        await stopping;
        await manager.destroyAll();
      }
    },
  );

  it.each(['start', 'startFollowUp'] as const)(
    'observes a late public %s preparation rejection after stop',
    async (method) => {
      const { workspace, session } = await createSessionFixture();
      const resumeSource = await prisma.session.create({
        data: {
          workspaceId: workspace.id,
          agentType: AgentType.CODEX,
          prompt: 'previous turn',
          status: SessionStatus.COMPLETED,
        },
      });
      const manager = new SessionManager(new EventBus());
      const queryStarted = deferred<void>();
      const query = deferred<never>();
      vi.spyOn(manager as any, 'findSessionExecutionRecord').mockImplementation(() => {
        queryStarted.resolve();
        return query.promise;
      });
      const unhandledRejections: unknown[] = [];
      const recordUnhandledRejection = (reason: unknown) => {
        unhandledRejections.push(reason);
      };
      process.on('unhandledRejection', recordUnhandledRejection);

      try {
        const starting = method === 'start'
          ? manager.start(session.id)
          : manager.startFollowUp(session.id, resumeSource.id);
        const startingResult = expect(starting).rejects.toMatchObject({ code: 'SESSION_NOT_ADMITTED' });
        await queryStarted.promise;

        await expect(manager.stop(session.id)).resolves.toMatchObject({ id: session.id });
        await startingResult;
        query.reject(new Error('late session lookup failure'));
        await new Promise<void>((resolve) => setImmediate(resolve));

        expect(unhandledRejections).toEqual([]);
        expect(spawnMock).not.toHaveBeenCalled();
      } finally {
        process.off('unhandledRejection', recordUnhandledRejection);
        await manager.destroyAll();
      }
    },
  );

  afterAll(async () => {
    await prisma.$disconnect();
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  it('saves a sealed text block and its translation sync marker before turn end', async () => {
    const { getTranslationService } = await import('../../core/container.js');
    const translations = getTranslationService();
    const admission = vi.spyOn(translations, 'getAdmissionEpoch').mockReturnValue(7);
    const { session } = await createSessionFixture({ agentType: AgentType.CLAUDE_CODE });
    const pty = new ControlledPty(); spawnMock.mockResolvedValueOnce(spawnResultFor(pty));
    const eventBus = new EventBus(); const manager = new SessionManager(eventBus);
    const seqs: number[] = []; eventBus.on('session:patch', event => seqs.push(event.seq));
    const completed = waitForEvent(eventBus, 'session:completed');
    const feed = (event: object) => pty.emitData(JSON.stringify(event) + '\n');
    let firstToken: string | null = null;
    try {
      await manager.start(session.id);
      feed({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'A before tool' } } });
      feed({ type: 'stream_event', event: { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'tool', name: 'bash', input: {} } } });
      await vi.waitFor(async () => {
        const row = await prisma.session.findUniqueOrThrow({ where: { id: session.id }, include: { translationCheckpoint: true } });
        expect(row.status).toBe('RUNNING');
        expect(JSON.parse(row.logSnapshot!).entries[0]).toMatchObject({ content: 'A before tool', metadata: { textBlock: { state: 'SEALED', sealedReason: 'TYPE_SWITCH', translationEpoch: 7 } } });
        expect(row.translationCheckpoint?.token).toBeTruthy();
        firstToken = row.translationCheckpoint?.token ?? null;
      });
      feed({ type: 'stream_event', event: { type: 'content_block_start', index: 2, content_block: { type: 'text', text: 'B after tool' } } });
      feed({ type: 'result', subtype: 'success', num_turns: 1 });
      // A Claude run ends when its process exits, not at the result.
      pty.emitExit(0);
      await completed;
      const row = await prisma.session.findUniqueOrThrow({ where: { id: session.id }, include: { translationCheckpoint: true } });
      expect(JSON.parse(row.logSnapshot!).entries.at(-1)).toMatchObject({ content: 'B after tool', metadata: { textBlock: { state: 'SEALED', sealedReason: 'TURN_END' } } });
      expect(row.translationCheckpoint?.token).toBeTruthy();
      expect(row.translationCheckpoint?.token).not.toBe(firstToken);
      expect(new Set(seqs).size).toBe(seqs.length);
    } finally { await manager.destroyAll(); admission.mockRestore(); }
  });

  it('moves the session to COMPLETED with a persisted snapshot when the PTY exits normally', async () => {
    const { session } = await createSessionFixture();
    const pty = new ControlledPty();
    spawnMock.mockResolvedValueOnce(spawnResultFor(pty));

    const eventBus = new EventBus();
    const manager = new SessionManager(eventBus);
    const completed = waitForEvent(eventBus, 'session:completed');

    await manager.start(session.id);
    expect(manager.hasActivePipeline(session.id)).toBe(true);
    expect((await prisma.session.findUnique({ where: { id: session.id } }))?.status).toBe(SessionStatus.RUNNING);

    pty.emitData(JSON.stringify({ type: 'thread.started', thread_id: 'thread-1' }) + '\n');
    pty.emitData(JSON.stringify({
      type: 'item.completed',
      item: { id: 'm1', type: 'agent_message', text: 'all done' },
    }) + '\n');
    pty.emitExit(0);

    const payload = await completed;
    expect(payload.status).toBe(SessionStatus.COMPLETED);
    expect(manager.hasActivePipeline(session.id)).toBe(false);

    const persisted = await prisma.session.findUnique({ where: { id: session.id } });
    expect(persisted?.status).toBe(SessionStatus.COMPLETED);
    const snapshot = JSON.parse(persisted?.logSnapshot ?? '{}');
    expect(snapshot.sessionId).toBe('thread-1');
    expect(snapshot.entries.map((e: { content: string }) => e.content)).toContain('all done');
    // MsgStore 最终释放（handleSessionExit 的收尾步骤在 session:completed 事件之后）
    await vi.waitFor(() => {
      expect(sessionMsgStoreManager.has(session.id)).toBe(false);
    });
  });

  it('keeps a CLI DriverSession credential valid across completed follow-up and revokes it on stop', async () => {
    const { workspace, session } = await createSessionFixture();
    const firstPty = new ControlledPty();
    const secondPty = new ControlledPty();
    spawnMock
      .mockResolvedValueOnce(spawnResultFor(firstPty))
      .mockResolvedValueOnce(spawnResultFor(secondPty));
    const service = new WorkspaceBackgroundService();
    const eventBus = new EventBus();
    const manager = new SessionManager(eventBus);
    const completed = waitForEvent(eventBus, 'session:completed');

    await manager.start(session.id);
    const firstCredential = spawnMock.mock.calls[0]?.[0].env.get(AGENT_API_CREDENTIAL_ENV) as string;
    const firstIdentity = validateAgentApiCredential(firstCredential);
    expect(firstIdentity).toMatchObject({ sessionId: session.id, invocationId: null });
    await service.authorizeCaller(workspace.id, { kind: 'agent', ...firstIdentity! });

    firstPty.emitData(JSON.stringify({ type: 'turn.completed' }) + '\n');
    await completed;
    await vi.waitFor(() => expect(sessionMsgStoreManager.has(session.id)).toBe(false));
    expect(validateAgentApiCredential(firstCredential)).toEqual(firstIdentity);

    await manager.sendMessage(session.id, 'use workspace service again');
    const secondCredential = spawnMock.mock.calls[1]?.[0].env.get(AGENT_API_CREDENTIAL_ENV) as string;
    const secondIdentity = validateAgentApiCredential(secondCredential);
    expect(secondCredential).toBe(firstCredential);
    await service.authorizeCaller(workspace.id, { kind: 'agent', ...secondIdentity! });

    await manager.stop(session.id);
    expect(validateAgentApiCredential(secondCredential)).toBeNull();
    await manager.destroyAll();
  });

  it('coalesces burst patches into a low-frequency checkpoint and still force-flushes the final snapshot', async () => {
    const { session } = await createSessionFixture();
    const pty = new ControlledPty();
    spawnMock.mockResolvedValueOnce(spawnResultFor(pty));

    const eventBus = new EventBus();
    const manager = new SessionManager(eventBus);
    const completed = waitForEvent(eventBus, 'session:completed');
    await manager.start(session.id);

    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    pty.emitData(JSON.stringify({ type: 'thread.started', thread_id: 'thread-checkpoint' }) + '\n');
    pty.emitData(JSON.stringify({
      type: 'item.completed',
      item: { id: 'm1', type: 'agent_message', text: 'checkpoint one' },
    }) + '\n');
    pty.emitData(JSON.stringify({
      type: 'item.completed',
      item: { id: 'm2', type: 'agent_message', text: 'checkpoint two' },
    }) + '\n');

    const checkpointTimers = setTimeoutSpy.mock.calls.filter(([, delay]) => delay === 15_000);
    expect(checkpointTimers).toHaveLength(1);
    expect((await prisma.session.findUnique({ where: { id: session.id } }))?.logSnapshot).toBeNull();

    const flushSnapshot = (
      manager as unknown as { flushSnapshotPersist(sessionId: string): Promise<void> }
    ).flushSnapshotPersist.bind(manager);
    await flushSnapshot(session.id);
    setTimeoutSpy.mockRestore();

    const checkpointed = await prisma.session.findUnique({ where: { id: session.id } });
    const checkpointedSnapshot = JSON.parse(checkpointed?.logSnapshot ?? '{}');
    expect(checkpointedSnapshot.entries.map((entry: { content: string }) => entry.content)).toEqual(
      expect.arrayContaining(['checkpoint one', 'checkpoint two']),
    );

    await new Promise((resolve) => setTimeout(resolve, 5));
    await flushSnapshot(session.id);
    const unchanged = await prisma.session.findUnique({ where: { id: session.id } });
    expect(unchanged?.updatedAt.getTime()).toBe(checkpointed?.updatedAt.getTime());

    pty.emitData(JSON.stringify({
      type: 'item.completed',
      item: { id: 'm3', type: 'agent_message', text: 'final only' },
    }) + '\n');
    pty.emitExit(0);
    await completed;

    const persisted = await prisma.session.findUnique({ where: { id: session.id } });
    expect(persisted?.status).toBe(SessionStatus.COMPLETED);
    const finalSnapshot = JSON.parse(persisted?.logSnapshot ?? '{}');
    expect(finalSnapshot.entries.map((entry: { content: string }) => entry.content)).toContain('final only');
  });

  it('completes on turn.completed before a slow PTY exit and cleans it in the background', async () => {
    const { session } = await createSessionFixture();
    const pty = new ControlledPty();
    spawnMock.mockResolvedValueOnce(spawnResultFor(pty));

    const eventBus = new EventBus();
    const manager = new SessionManager(eventBus);
    const completed = waitForEvent(eventBus, 'session:completed');

    await manager.start(session.id);
    pty.emitData(JSON.stringify({
      type: 'item.completed',
      item: { id: 'm1', type: 'agent_message', text: 'fast logical completion' },
    }) + '\n');
    pty.emitData(JSON.stringify({
      type: 'turn.completed',
      usage: { input_tokens: 2, output_tokens: 3 },
    }) + '\n');

    const payload = await completed;
    expect(payload.status).toBe(SessionStatus.COMPLETED);
    expect((await prisma.session.findUnique({ where: { id: session.id } }))?.status)
      .toBe(SessionStatus.COMPLETED);
    expect(manager.hasActiveTurn(session.id)).toBe(false);

    await vi.waitFor(() => {
      expect(pty.killed).toBe(true);
      expect(manager.hasActiveTurn(session.id)).toBe(false);
    }, { timeout: 2000 });

    const persisted = await prisma.session.findUnique({ where: { id: session.id } });
    const snapshot = JSON.parse(persisted?.logSnapshot ?? '{}');
    expect(snapshot.entries.map((entry: { content: string }) => entry.content))
      .toContain('fast logical completion');
  });

  it('keeps a Claude Code session running after its result while background work is pending and completes on exit', async () => {
    const { session } = await createSessionFixture({ agentType: AgentType.CLAUDE_CODE });
    const pty = new ControlledPty();
    spawnMock.mockResolvedValueOnce(spawnResultFor(pty));

    const eventBus = new EventBus();
    const manager = new SessionManager(eventBus);
    const completed = waitForEvent(eventBus, 'session:completed');
    const states: Array<{ backgroundTasks?: Array<{ taskId: string }> }> = [];
    eventBus.on('session:runtime_state_changed', ({ state }) => states.push(state));
    try {
    await manager.start(session.id);
    const line = (message: Record<string, unknown>) => pty.emitData(JSON.stringify(message) + '\n');
    line({ type: 'system', subtype: 'init', session_id: 'claude-native' });
    line({ type: 'assistant', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'WAITING for the router' }] } });
    line({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'bg-1', task_type: 'local_bash', description: 'router watch' }] });
    line({ type: 'result', subtype: 'success', result: 'WAITING for the router', num_turns: 1, result_index: 0, uuid: 'r0', origin: null });

    await vi.waitFor(() => {
      expect(states.some((state) => state.backgroundTasks?.some((task) => task.taskId === 'bg-1'))).toBe(true);
    }, { timeout: 2000 });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(manager.hasActiveTurn(session.id)).toBe(true);
    expect(pty.killed).toBe(false);
    expect((await prisma.session.findUnique({ where: { id: session.id } }))?.status).toBe(SessionStatus.RUNNING);

    line({ type: 'system', subtype: 'task_notification', task_id: 'bg-1', status: 'completed', summary: 'Background command "router watch" completed (exit code 0)' });
    line({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
    line({ type: 'system', subtype: 'init', session_id: 'claude-native' });
    line({ type: 'assistant', message: { id: 'm2', role: 'assistant', content: [{ type: 'text', text: 'FINISHED routing' }] } });
    line({ type: 'result', subtype: 'success', result: 'FINISHED routing', num_turns: 1, result_index: 1, uuid: 'r1', origin: { kind: 'task-notification' } });
    pty.emitExit(0);

    const payload = await completed;
    expect(payload.status).toBe(SessionStatus.COMPLETED);
    await vi.waitFor(() => expect(manager.hasActiveTurn(session.id)).toBe(false), { timeout: 2000 });
    const persisted = await prisma.session.findUnique({ where: { id: session.id } });
    expect(persisted?.status).toBe(SessionStatus.COMPLETED);
    const contents = (JSON.parse(persisted?.logSnapshot ?? '{}').entries as Array<{ content: string }>).map((entry) => entry.content);
    expect(contents).toContain('FINISHED routing');
    expect(contents).toContain('Background command "router watch" completed (exit code 0)');
    } finally {
      await manager.destroyAll();
    }
  });

  it('reports a Claude Code usage-limit stop on the event bus with its reset time', async () => {
    const { session } = await createSessionFixture({ agentType: AgentType.CLAUDE_CODE });
    const pty = new ControlledPty();
    spawnMock.mockResolvedValueOnce(spawnResultFor(pty));

    const eventBus = new EventBus();
    const manager = new SessionManager(eventBus);
    const completed = waitForEvent(eventBus, 'session:completed');
    const causes: unknown[] = [];
    eventBus.on('session:turn-failure-cause', (payload) => causes.push(payload));
    const limitText = "You've hit your 5-hour limit · resets 1:20am (America/Los_Angeles)";
    const rateLimitInfo = { status: 'rejected', resetsAt: 1794993600, rateLimitType: 'five_hour' };
    try {
      await manager.start(session.id);
      const line = (message: Record<string, unknown>) => pty.emitData(JSON.stringify(message) + '\n');
      line({ type: 'system', subtype: 'init', session_id: 'claude-native' });
      line({ type: 'rate_limit_event', rate_limit_info: rateLimitInfo, uuid: 'rl-1', session_id: 'claude-native' });
      line({
        type: 'assistant',
        message: { id: 'synthetic-1', role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: limitText }] },
        error: 'rate_limit',
        api_error: 'usage_limit_reached',
        api_error_status: 429,
        api_error_params: { rate_limit_info: rateLimitInfo },
      });
      line({ type: 'result', subtype: 'success', is_error: true, result: limitText, num_turns: 1, result_index: 0, uuid: 'r0', origin: null, api_error_status: 429 });
      pty.emitExit(0);

      const payload = await completed;
      expect(payload.status).toBe(SessionStatus.FAILED);
      expect(causes).toEqual([{
        sessionId: session.id,
        cause: { kind: 'usage_limit', resetsAt: '2026-11-18T09:20:00.000Z', limitType: 'five_hour', code: 'usage_limit_reached', message: limitText },
      }]);
    } finally {
      await manager.destroyAll();
    }
  });

  it('stops a waiting Claude Code run when a follow-up arrives and tags wake-up messages as system events', async () => {
    const { session } = await createSessionFixture({ agentType: AgentType.CLAUDE_CODE });
    const first = new ControlledPty();
    const second = new ControlledPty();
    second.pid = 4343;
    spawnMock.mockResolvedValueOnce(spawnResultFor(first)).mockResolvedValueOnce(spawnResultFor(second));

    const eventBus = new EventBus();
    const manager = new SessionManager(eventBus);
    try {
    await manager.start(session.id);
    const line = (pty: ControlledPty, message: Record<string, unknown>) => pty.emitData(JSON.stringify(message) + '\n');
    line(first, { type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'bg-1', description: 'watch' }] });
    line(first, { type: 'result', subtype: 'success', result: 'WAITING', num_turns: 1, result_index: 0, uuid: 'r0', origin: null });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(first.killed).toBe(false);

    await manager.sendMessage(session.id, 'wake-up text', undefined, undefined, { origin: 'SYSTEM_EVENT' });
    expect(first.killed).toBe(true);
    const completed = waitForEvent(eventBus, 'session:completed');
    line(second, { type: 'result', subtype: 'success', result: 'done', result_index: 0, uuid: 'r0', origin: null });
    second.emitExit(0);
    await completed;
    const persisted = await prisma.session.findUnique({ where: { id: session.id } });
    const entries = JSON.parse(persisted?.logSnapshot ?? '{}').entries as Array<{ entryType: string; content: string; metadata?: { origin?: string } }>;
    const wakeup = entries.find((entry) => entry.content === 'wake-up text');
    expect(wakeup).toMatchObject({ entryType: 'user_message', metadata: { origin: 'SYSTEM_EVENT' } });
    } finally {
      await manager.destroyAll();
    }
  });

  it('waits for the completed generation auto-commit before starting an immediate follow-up', async () => {
    const { session } = await createSessionFixture();
    const firstPty = new ControlledPty();
    const secondPty = new ControlledPty();
    spawnMock.mockResolvedValueOnce(spawnResultFor(firstPty)).mockResolvedValueOnce(spawnResultFor(secondPty));

    const eventBus = new EventBus();
    const manager = new SessionManager(eventBus);
    const completed = waitForEvent(eventBus, 'session:completed');
    let releaseAutoCommit!: () => void;
    const autoCommit = new Promise<void>((resolve) => { releaseAutoCommit = resolve; });
    const autoCommitSpy = vi.spyOn(manager as any, 'autoCommitChanges').mockReturnValue(autoCommit);
    const waitForAutoCommitSpy = vi.spyOn(manager as any, 'waitForPendingAutoCommit');

    await manager.start(session.id);
    waitForAutoCommitSpy.mockClear();
    firstPty.emitData(JSON.stringify({
      type: 'item.completed',
      item: { id: 'm1', type: 'agent_message', text: 'first turn' },
    }) + '\n');
    firstPty.emitData(JSON.stringify({ type: 'turn.completed' }) + '\n');
    await completed;
    await vi.waitFor(() => expect(autoCommitSpy).toHaveBeenCalledTimes(1));

    const followUp = manager.sendMessage(session.id, 'follow-up');
    await vi.waitFor(() => expect(waitForAutoCommitSpy).toHaveBeenCalledWith(session.id));
    expect(spawnMock).toHaveBeenCalledTimes(1);

    releaseAutoCommit();
    await followUp;
    expect(spawnMock).toHaveBeenCalledTimes(2);
    expect(autoCommitSpy.mock.calls[0]?.[0]).toBe(session.id);
    expect(autoCommitSpy.mock.calls[0]?.[1]).toBe(1);
  });

  it('writes a delayed follow-up into the new MsgStore after the completed store was released', async () => {
    const { session } = await createSessionFixture();
    const firstPty = new ControlledPty();
    const secondPty = new ControlledPty();
    spawnMock
      .mockResolvedValueOnce(spawnResultFor(firstPty))
      .mockResolvedValueOnce(spawnResultFor(secondPty));

    const eventBus = new EventBus();
    const manager = new SessionManager(eventBus);
    const firstCompleted = waitForEvent(eventBus, 'session:completed');
    await manager.start(session.id);
    firstPty.emitData(JSON.stringify({ type: 'thread.started', thread_id: 'thread-delayed' }) + '\n');
    firstPty.emitData(JSON.stringify({
      type: 'item.completed',
      item: { id: 'm1', type: 'agent_message', text: 'first response' },
    }) + '\n');
    firstPty.emitExit(0);
    await firstCompleted;
    await vi.waitFor(() => expect(sessionMsgStoreManager.has(session.id)).toBe(false));

    await manager.sendMessage(session.id, 'delayed follow-up');
    const secondCompleted = waitForEvent(eventBus, 'session:completed');
    secondPty.emitData(JSON.stringify({
      type: 'item.completed',
      item: { id: 'm2', type: 'agent_message', text: 'second response' },
    }) + '\n');
    secondPty.emitExit(0);
    await secondCompleted;

    const persisted = await prisma.session.findUnique({ where: { id: session.id } });
    const snapshot = JSON.parse(persisted?.logSnapshot ?? '{}');
    expect(snapshot.entries.map((entry: { content: string }) => entry.content)).toEqual(
      expect.arrayContaining(['first response', 'delayed follow-up', 'second response']),
    );
  });

  it('accepts a follow-up that explicitly reuses the session provider', async () => {
    const provider = {
      id: 'same-provider',
      name: 'Same provider',
      agentType: AgentType.CODEX,
      executionPermission: 'FULL_ACCESS' as const,
      env: {},
      config: {},
      isDefault: false,
    };
    const executor = {
      agentType: AgentType.CODEX,
      displayName: 'Mock Codex',
      getAvailabilityInfo: vi.fn(),
      getCapabilities: vi.fn(() => []),
      spawn: spawnMock,
    };
    getProviderByIdMock.mockReturnValue(provider);
    getExecutorByProviderMock.mockReturnValue(executor);

    const { session } = await createSessionFixture({ providerId: provider.id });
    const pty = new ControlledPty();
    spawnMock.mockResolvedValueOnce(spawnResultFor(pty));

    const manager = new SessionManager(new EventBus());
    await manager.sendMessage(session.id, 'reuse provider', provider.id);

    expect(spawnMock).toHaveBeenCalledTimes(1);
    await expect(prisma.session.findUnique({ where: { id: session.id } })).resolves.toMatchObject({
      providerId: provider.id,
      status: SessionStatus.RUNNING,
    });
    await manager.destroyAll();
  });

  it('keeps completed-turn post-processing alive when a follow-up provider was deleted', async () => {
    const { task, workspace, session } = await createSessionFixture();
    const pty = new ControlledPty();
    spawnMock.mockResolvedValueOnce(spawnResultFor(pty));

    const eventBus = new EventBus();
    const manager = new SessionManager(eventBus);
    const completed = waitForEvent(eventBus, 'session:completed');
    let releaseAutoCommit!: () => void;
    const autoCommit = new Promise<void>((resolve) => { releaseAutoCommit = resolve; });
    const autoCommitSpy = vi.spyOn(manager as any, 'autoCommitChanges').mockReturnValue(autoCommit);
    const reconcileSpy = vi
      .spyOn((manager as any).teamReconciler, 'handleSessionExit')
      .mockResolvedValue(false);
    const commitMessageSpy = vi
      .spyOn(manager as any, 'triggerCommitMessageGeneration')
      .mockImplementation(() => {});

    await manager.start(session.id);
    pty.emitData(JSON.stringify({ type: 'turn.completed' }) + '\n');
    await completed;

    await expect(manager.sendMessage(session.id, 'follow-up', 'deleted-provider'))
      .rejects.toThrow('Provider not found: deleted-provider');
    await vi.waitFor(() => expect(autoCommitSpy).toHaveBeenCalledTimes(1));
    expect(spawnMock).toHaveBeenCalledTimes(1);

    releaseAutoCommit();
    await vi.waitFor(async () => {
      expect(reconcileSpy).toHaveBeenCalledWith(session.id, expect.any(String));
      expect((await prisma.task.findUnique({ where: { id: task.id } }))?.status)
        .toBe(TaskStatus.IN_REVIEW);
      expect(commitMessageSpy).toHaveBeenCalledWith(workspace.id);
    });
  });

  it('keeps completed-turn post-processing alive when the session provider was deleted and omitted', async () => {
    getProviderByIdMock.mockReturnValue({
      id: 'deleted-provider', name: 'Deleted provider', agentType: AgentType.CODEX,
      executionPermission: 'FULL_ACCESS', env: {}, config: {}, isDefault: false,
    });
    const { task, workspace, session } = await createSessionFixture({ providerId: 'deleted-provider' });
    const pty = new ControlledPty();
    const executor = {
      agentType: AgentType.CODEX,
      displayName: 'Mock Codex',
      getAvailabilityInfo: vi.fn(),
      getCapabilities: vi.fn(() => []),
      spawn: spawnMock,
    };
    getExecutorByProviderMock.mockReturnValue(executor);
    spawnMock.mockResolvedValueOnce(spawnResultFor(pty));

    const eventBus = new EventBus();
    const manager = new SessionManager(eventBus);
    const completed = waitForEvent(eventBus, 'session:completed');
    let releaseAutoCommit!: () => void;
    const autoCommit = new Promise<void>((resolve) => { releaseAutoCommit = resolve; });
    const autoCommitSpy = vi.spyOn(manager as any, 'autoCommitChanges').mockReturnValue(autoCommit);
    const reconcileSpy = vi
      .spyOn((manager as any).teamReconciler, 'handleSessionExit')
      .mockResolvedValue(false);
    const commitMessageSpy = vi
      .spyOn(manager as any, 'triggerCommitMessageGeneration')
      .mockImplementation(() => {});

    await manager.start(session.id);
    pty.emitData(JSON.stringify({ type: 'turn.completed' }) + '\n');
    await completed;

    getProviderByIdMock.mockReturnValue(null);
    await expect(manager.sendMessage(session.id, 'follow-up')).rejects
      .toThrow('Provider not found: deleted-provider');
    await vi.waitFor(() => expect(autoCommitSpy).toHaveBeenCalledTimes(1));
    expect(spawnMock).toHaveBeenCalledTimes(1);

    releaseAutoCommit();
    await vi.waitFor(async () => {
      expect(reconcileSpy).toHaveBeenCalledWith(session.id, expect.any(String));
      expect((await prisma.task.findUnique({ where: { id: task.id } }))?.status)
        .toBe(TaskStatus.IN_REVIEW);
      expect(commitMessageSpy).toHaveBeenCalledWith(workspace.id);
    });
  });

  it('keeps the task in progress while a wake-up or a queued message will resume the session', async () => {
    const { task, session } = await createSessionFixture();
    const pty = new ControlledPty();
    spawnMock.mockResolvedValueOnce(spawnResultFor(pty));

    const eventBus = new EventBus();
    const manager = new SessionManager(eventBus);
    vi.spyOn(manager as any, 'autoCommitChanges').mockResolvedValue(undefined);
    vi.spyOn((manager as any).teamReconciler, 'handleSessionExit').mockResolvedValue(false);
    vi.spyOn(manager as any, 'triggerCommitMessageGeneration').mockImplementation(() => {});
    const taskStatuses: string[] = [];
    eventBus.on('task:updated', ({ status }) => taskStatuses.push(status));
    const taskStatus = async () => (await prisma.task.findUniqueOrThrow({ where: { id: task.id } })).status;
    const finalized = () => vi.waitFor(() => expect((manager as any).sessionFinalizations.has(session.id)).toBe(false));

    await manager.start(session.id);
    expect(await taskStatus()).toBe(TaskStatus.IN_PROGRESS);
    // During its run the agent asked Agent Tower to wake it later, then ended the run.
    const wakeup = await prisma.sessionWakeup.create({
      data: { sessionId: session.id, kind: 'TIMER', reason: 'check the build', fireAt: new Date(Date.now() + 3_600_000), state: 'PENDING' },
    });
    const completed = waitForEvent(eventBus, 'session:completed');
    pty.emitData(JSON.stringify({ type: 'turn.completed' }) + '\n');
    await completed;
    await finalized();
    expect(await taskStatus()).toBe(TaskStatus.IN_PROGRESS);

    // The wake-up is gone but a follow-up message is queued: still not ready for review.
    await prisma.sessionWakeup.update({ where: { id: wakeup.id }, data: { state: 'CANCELLED' } });
    const delivery = await prisma.messageDelivery.create({
      data: {
        clientSubmissionId: 'queued-follow-up', requestFingerprint: 'fp', sessionId: session.id,
        channelKey: `session:${session.id}`, sequence: 1, origin: 'TASK_FOLLOWUP', originalText: 'one more thing',
        sourceHash: 'hash', enableEpoch: 0, requiresTranslation: false, state: 'READY',
      },
    });
    eventBus.emit('session:wakeups_changed', { sessionId: session.id });
    await manager.reconcileTaskReview(session.id);
    expect(await taskStatus()).toBe(TaskStatus.IN_PROGRESS);

    // The queued message failed and now waits for the person: nothing will resume
    // the session on its own, so the task moves to review exactly once.
    await prisma.messageDelivery.update({ where: { id: delivery.id }, data: { state: 'DELIVERY_FAILED' } });
    eventBus.emit('message-delivery:invalidated', { sessionId: session.id, operationId: delivery.id, deliveryRevision: 2 });
    eventBus.emit('session:wakeups_changed', { sessionId: session.id });
    await vi.waitFor(async () => expect(await taskStatus()).toBe(TaskStatus.IN_REVIEW));
    await manager.reconcileTaskReview(session.id);
    expect(taskStatuses.filter((status) => status === TaskStatus.IN_REVIEW)).toHaveLength(1);
    await manager.destroyAll();
  });

  it('holds reconciliation while valid follow-up provider validation is delayed', async () => {
    const provider = {
      id: 'delayed-provider',
      name: 'Delayed provider',
      agentType: AgentType.CODEX,
      executionPermission: 'FULL_ACCESS' as const,
      env: {},
      config: {},
      isDefault: false,
    };
    const executor = {
      agentType: AgentType.CODEX,
      displayName: 'Mock Codex',
      getAvailabilityInfo: vi.fn(),
      getCapabilities: vi.fn(() => []),
      spawn: spawnMock,
    };
    getProviderByIdMock.mockReturnValue(provider);
    getExecutorByProviderMock.mockReturnValue(executor);

    const { session } = await createSessionFixture({ providerId: provider.id });
    const firstPty = new ControlledPty();
    const secondPty = new ControlledPty();
    spawnMock.mockResolvedValueOnce(spawnResultFor(firstPty)).mockResolvedValueOnce(spawnResultFor(secondPty));

    const eventBus = new EventBus();
    const manager = new SessionManager(eventBus);
    const completed = waitForEvent(eventBus, 'session:completed');
    const autoCommitSpy = vi.spyOn(manager as any, 'autoCommitChanges').mockResolvedValue(undefined);
    const reconcileSpy = vi
      .spyOn((manager as any).teamReconciler, 'handleSessionExit')
      .mockResolvedValue(false);

    await manager.start(session.id);
    firstPty.emitData(JSON.stringify({ type: 'turn.completed' }) + '\n');
    await completed;

    const originalFind = (manager as any).findSessionExecutionRecord.bind(manager);
    let releaseValidation!: () => void;
    let markValidationStarted!: () => void;
    const validationStarted = new Promise<void>((resolve) => { markValidationStarted = resolve; });
    const validationGate = new Promise<void>((resolve) => { releaseValidation = resolve; });
    vi.spyOn(manager as any, 'findSessionExecutionRecord').mockImplementation(async (...args: unknown[]) => {
      const sessionId = args[0] as string;
      if (sessionId === session.id) {
        markValidationStarted();
        await validationGate;
      }
      return originalFind(sessionId);
    });

    const followUp = manager.sendMessage(session.id, 'delayed follow-up', provider.id);
    await validationStarted;
    await vi.waitFor(() => expect(autoCommitSpy).toHaveBeenCalledTimes(1));
    expect(reconcileSpy).not.toHaveBeenCalled();

    releaseValidation();
    await followUp;
    expect(reconcileSpy).not.toHaveBeenCalled();
    expect(spawnMock).toHaveBeenCalledTimes(2);
    await manager.destroyAll();
  });

  it.each(['success', 'error_during_execution'])('persists Claude final %s and reclaims a CLI process that lingers after its result', async (subtype) => {
    const { task, session } = await createSessionFixture({ agentType: AgentType.CLAUDE_CODE });
    const pty = new ControlledPty();
    spawnMock.mockResolvedValueOnce(spawnResultFor(pty));
    const eventBus = new EventBus();
    const manager = new SessionManager(eventBus);
    const completed = waitForEvent(eventBus, 'session:completed');
    const expectedStatus = subtype === 'success' ? SessionStatus.COMPLETED : SessionStatus.FAILED;
    // The process reports no background work and never exits: Tower treats it as hung after the idle grace.
    const previousGrace = process.env.AGENT_TOWER_CLAUDE_IDLE_EXIT_GRACE_MS;
    process.env.AGENT_TOWER_CLAUDE_IDLE_EXIT_GRACE_MS = '200';
    try {
      await manager.start(session.id);
      pty.emitData(JSON.stringify({
        type: 'assistant', message: {
          role: 'assistant', content: [{ type: 'text', text: 'Claude final reply' }],
        },
      }) + '\n');
      pty.emitData(JSON.stringify({
        type: 'result', subtype, is_error: subtype !== 'success', errors: ['Request failed'],
        usage: { input_tokens: 2, cache_creation_input_tokens: 9780, cache_read_input_tokens: 8493 },
      }) + '\n');
      await expect(completed).resolves.toMatchObject({ status: expectedStatus });
      expect(manager.hasActivePipeline(session.id)).toBe(false);
      await vi.waitFor(() => expect(pty.killed).toBe(true));
      await manager.stop(session.id);

      const persisted = await prisma.session.findUniqueOrThrow({ where: { id: session.id } });
      expect(persisted.status).toBe(expectedStatus);
      const snapshot = JSON.parse(persisted.logSnapshot ?? '{}');
      expect(snapshot.entries).toContainEqual(expect.objectContaining({
        entryType: 'assistant_message', content: 'Claude final reply',
      }));
      if (subtype === 'success') {
        expect(snapshot.entries).toContainEqual(expect.objectContaining({
          entryType: 'token_usage_info', metadata: expect.objectContaining({
            tokenUsage: expect.objectContaining({ totalTokens: 18275 }),
          }),
        }));
        expect((await prisma.task.findUniqueOrThrow({ where: { id: task.id } })).status).toBe('IN_REVIEW');
      } else {
        expect(snapshot.entries).toContainEqual(expect.objectContaining({
          entryType: 'error_message', content: 'Request failed',
        }));
        expect((await prisma.task.findUniqueOrThrow({ where: { id: task.id } })).status).not.toBe('IN_REVIEW');
      }
      expect(snapshot.entries).toContainEqual(expect.objectContaining({ entryType: 'warning_message' }));
    } finally {
      if (previousGrace === undefined) delete process.env.AGENT_TOWER_CLAUDE_IDLE_EXIT_GRACE_MS;
      else process.env.AGENT_TOWER_CLAUDE_IDLE_EXIT_GRACE_MS = previousGrace;
      await manager.destroyAll();
    }
  });

  it('keeps turn.failed terminal when the wrapper exits with code 0', async () => {
    const { task, session } = await createSessionFixture();
    const pty = new ControlledPty();
    spawnMock.mockResolvedValueOnce(spawnResultFor(pty));

    const eventBus = new EventBus();
    const manager = new SessionManager(eventBus);
    const completed = waitForEvent(eventBus, 'session:completed');

    await manager.start(session.id);
    pty.emitData(JSON.stringify({
      type: 'turn.failed',
      error: { message: 'rate limited' },
    }) + '\n');

    const payload = await completed;
    expect(payload.status).toBe(SessionStatus.FAILED);
    pty.emitExit(0);

    await vi.waitFor(async () => {
      expect((await prisma.session.findUnique({ where: { id: session.id } }))?.status)
        .toBe(SessionStatus.FAILED);
    });
    // The session's task remains in progress; a failed turn must not trigger
    // the success-only Task -> IN_REVIEW transition.
    expect((await prisma.task.findUnique({ where: { id: task.id } }))?.status).not.toBe('IN_REVIEW');
    expect(manager.hasActivePipeline(session.id)).toBe(false);
  });

  it('stops the residual PTY without regressing a logically completed session', async () => {
    const { session } = await createSessionFixture();
    const pty = new ControlledPty();
    spawnMock.mockResolvedValueOnce(spawnResultFor(pty));

    const eventBus = new EventBus();
    const manager = new SessionManager(eventBus);
    const completed = waitForEvent(eventBus, 'session:completed');

    await manager.start(session.id);
    pty.emitData(JSON.stringify({
      type: 'item.completed',
      item: { id: 'm1', type: 'agent_message', text: 'done before stop' },
    }) + '\n');
    pty.emitData(JSON.stringify({ type: 'turn.completed' }) + '\n');
    await completed;

    await manager.stop(session.id);

    expect(pty.killed).toBe(true);
    expect(manager.hasActivePipeline(session.id)).toBe(false);
    expect((await prisma.session.findUnique({ where: { id: session.id } }))?.status)
      .toBe(SessionStatus.COMPLETED);
  });

  it('marks the session FAILED when the PTY exits non-zero with only stderr noise', async () => {
    const { session } = await createSessionFixture();
    const pty = new ControlledPty();
    spawnMock.mockResolvedValueOnce(spawnResultFor(pty));

    const eventBus = new EventBus();
    const manager = new SessionManager(eventBus);
    const completed = waitForEvent(eventBus, 'session:completed');

    await manager.start(session.id);
    pty.emitData('ERROR: unauthorized\n');
    pty.emitExit(1);

    const payload = await completed;
    expect(payload.status).toBe(SessionStatus.FAILED);

    const persisted = await prisma.session.findUnique({ where: { id: session.id } });
    expect(persisted?.status).toBe(SessionStatus.FAILED);
    const snapshot = JSON.parse(persisted?.logSnapshot ?? '{}');
    const errorEntries = snapshot.entries.filter((e: { entryType: string }) => e.entryType === 'error_message');
    expect(errorEntries).toHaveLength(1);
    expect(errorEntries[0].content).toContain('unauthorized');
  });

  it('does not leave the session RUNNING when the process exits before the pipeline attaches (early-exit race)', async () => {
    const { session } = await createSessionFixture();
    const pty = new ControlledPty();
    // 进程在 spawn 返回后立刻输出错误并退出 —— 事件发生于 attachPipeline 之前，
    // 由 executor 缓存、pipeline 构造时重放
    spawnMock.mockResolvedValueOnce(
      spawnResultFor(pty, [
        { type: 'data', data: 'codex: fatal startup error\n' },
        { type: 'exit', exitCode: 2 },
      ])
    );

    const eventBus = new EventBus();
    const manager = new SessionManager(eventBus);
    const completed = waitForEvent(eventBus, 'session:completed');

    await manager.start(session.id);
    const payload = await completed;

    expect(payload.status).toBe(SessionStatus.FAILED);
    expect(manager.hasActivePipeline(session.id)).toBe(false);
    const persisted = await prisma.session.findUnique({ where: { id: session.id } });
    expect(persisted?.status).toBe(SessionStatus.FAILED);
    const snapshot = JSON.parse(persisted?.logSnapshot ?? '{}');
    const errorEntries = snapshot.entries.filter((e: { entryType: string }) => e.entryType === 'error_message');
    expect(errorEntries.length).toBeGreaterThan(0);
    expect(errorEntries[0].content).toContain('fatal startup error');
  });

  it('stop() cancels the session, persists the snapshot and releases the MsgStore', async () => {
    const { session } = await createSessionFixture();
    const pty = new ControlledPty();
    spawnMock.mockResolvedValueOnce(spawnResultFor(pty));

    const eventBus = new EventBus();
    const manager = new SessionManager(eventBus);

    await manager.start(session.id);
    pty.emitData(JSON.stringify({
      type: 'item.completed',
      item: { id: 'm1', type: 'agent_message', text: 'partial work' },
    }) + '\n');

    await manager.stop(session.id);

    const persisted = await prisma.session.findUnique({ where: { id: session.id } });
    expect(persisted?.status).toBe(SessionStatus.CANCELLED);
    expect(manager.hasActivePipeline(session.id)).toBe(false);
    expect(pty.killed).toBe(true);
    const snapshot = JSON.parse(persisted?.logSnapshot ?? '{}');
    expect(snapshot.entries.map((e: { content: string }) => e.content)).toContain('partial work');
    expect(sessionMsgStoreManager.has(session.id)).toBe(false);
  });

  it('keeps a real workspace service alive through SessionManager and CLI disposal', async () => {
    const { workspace, session } = await createSessionFixture();
    const backgroundManager = new WorkspaceBackgroundProcessManager({
      resolveCommand: async () => process.execPath,
    });
    const backgroundService = new WorkspaceBackgroundService(backgroundManager);
    const pty = new ControlledPty();
    spawnMock.mockResolvedValueOnce(spawnResultFor(pty));
    const eventBus = new EventBus();
    const manager = new SessionManager(eventBus);
    let started: Awaited<ReturnType<InstanceType<typeof WorkspaceBackgroundService>['start']>> | null = null;

    try {
      started = await backgroundService.start(workspace.id, 'web', {
        command: process.execPath,
        args: ['-e', 'setInterval(() => {}, 1000)'],
      });
      const completed = waitForEvent(eventBus, 'session:completed');
      await manager.start(session.id);
      pty.emitExit(0);
      await completed;

      expect(backgroundManager.has(started.id, started.runtimeInstanceId)).toBe(true);
      await manager.stop(session.id);

      expect(backgroundManager.has(started.id, started.runtimeInstanceId)).toBe(true);
      await expect(backgroundService.list(workspace.id)).resolves.toEqual([
        expect.objectContaining({ runtimeState: 'RUNNING' }),
      ]);
    } finally {
      await manager.destroyAll();
      if (started) await backgroundService.stop(workspace.id, 'web').catch(() => undefined);
      await backgroundManager.stopAll().catch(() => undefined);
    }
  }, 15_000);

  it('recovers a rolled-back CLI started transaction and persists tree cleanup before stop succeeds', async () => {
    const { session } = await createSessionFixture();
    const pty = new ControlledPty();
    spawnMock.mockResolvedValueOnce(spawnResultFor(pty));
    let rejectStartedWrite = true;
    // Fail after ExecutionProcess.create inside the real SQLite transaction,
    // matching the timeout that rolled back the owner's row in production.
    prisma.$use(async (params, next) => {
      if (rejectStartedWrite && params.model === 'Session' && params.action === 'updateMany'
        && params.args.where?.id === session.id
        && params.args.data?.runtimeLaunchState === 'PROCESS_RECORDED') {
        throw new Error('P2028: started transaction expired');
      }
      return next(params);
    });
    const manager = new SessionManager(new EventBus());
    try {
      await expect(manager.start(session.id)).rejects.toThrow('P2028: started transaction expired');
      expect(pty.killed).toBe(true);
      expect(await prisma.executionProcess.count({ where: { sessionId: session.id } })).toBe(0);
      await expect(prisma.session.findUniqueOrThrow({ where: { id: session.id } })).resolves.toMatchObject({
        status: 'RUNNING', runtimeLaunchState: 'QUARANTINED', runtimeLaunchClaimCount: 1,
        runtimeLaunchResolvedCount: 0, runtimeLaunchProcessCount: 0,
      });
      await expect(manager.stop(session.id)).rejects.toMatchObject({ code: 'runtime_cleanup_pending' });

      rejectStartedWrite = false;
      await manager.retryFailedRuntimeDisposals();
      expect(await manager.isRuntimeCleanupConfirmed(session.id)).toBe(true);
      await expect(prisma.executionProcess.findMany({ where: { sessionId: session.id } })).resolves.toMatchObject([
        { launchClaimNumber: 1, pid: pty.pid, exitCode: 0, cleanupState: 'CONFIRMED' },
      ]);
      await expect(prisma.session.findUniqueOrThrow({ where: { id: session.id } })).resolves.toMatchObject({
        runtimeLaunchState: 'PROCESS_RECORDED', runtimeLaunchClaimCount: 1,
        runtimeLaunchResolvedCount: 1, runtimeLaunchProcessCount: 1,
      });
      await manager.stop(session.id);
      await expect(prisma.session.findUniqueOrThrow({ where: { id: session.id } }))
        .resolves.toMatchObject({ status: 'CANCELLED' });
      await manager.retryFailedRuntimeDisposals();
      expect(await prisma.executionProcess.count({ where: { sessionId: session.id } })).toBe(1);
    } finally {
      rejectStartedWrite = false;
      await manager.retryFailedRuntimeDisposals();
      await manager.destroyAll();
    }
  });

  it.each([SessionStatus.RUNNING, SessionStatus.COMPLETED])(
    'does not report stop success for an unresolved %s launch after a server restart', async (status) => {
      const { session } = await createSessionFixture();
      await prisma.session.update({ where: { id: session.id }, data: {
        status, runtimeLaunchState: 'QUARANTINED', runtimeLaunchClaimCount: 1,
        runtimeLaunchResolvedCount: 0, runtimeLaunchProcessCount: 0,
      } });
      const eventBus = new EventBus();
      const stopped = vi.fn();
      eventBus.on('session:stopped', stopped);
      const manager = new SessionManager(eventBus);
      try {
        await expect(manager.stop(session.id)).rejects.toMatchObject({
          code: 'RUNTIME_CLEANUP_PENDING', statusCode: 409,
        });
        expect(stopped).not.toHaveBeenCalled();
        await expect(prisma.session.findUniqueOrThrow({ where: { id: session.id } }))
          .resolves.toMatchObject({ status, runtimeLaunchResolvedCount: 0 });
      } finally {
        await manager.destroyAll();
      }
    },
  );

  it('recovers a failed CLI launch after late parent-owned cleanup without an ExecutionProcess row', async () => {
    const { attachSpawnCleanupOwner } = await import('../../executors/start-error.js');
    const { session } = await createSessionFixture();
    const cleanup = deferred<void>();
    const owner = {
      processExit: cleanup.promise, requestStop: vi.fn(), cleanup: vi.fn(async () => undefined),
      dispose: vi.fn(), disposeTreeCleanupChannel: vi.fn(),
    };
    spawnMock.mockRejectedValueOnce(attachSpawnCleanupOwner(new Error('identity capture failed'), owner));
    const manager = new SessionManager(new EventBus());
    try {
      await expect(manager.start(session.id)).rejects.toThrow('identity capture failed');
      await expect(prisma.session.findUniqueOrThrow({ where: { id: session.id } })).resolves.toMatchObject({
        status: 'RUNNING', runtimeLaunchState: 'QUARANTINED', runtimeLaunchClaimCount: 1,
        runtimeLaunchResolvedCount: 0, runtimeLaunchProcessCount: 0,
      });
      expect(await manager.isRuntimeCleanupConfirmed(session.id)).toBe(false);
      expect(await prisma.executionProcess.count({ where: { sessionId: session.id } })).toBe(0);
      cleanup.resolve();
      // The heartbeat recovery must retry the in-memory failed owner even
      // though the persisted process scan has no candidates.
      await manager.retryFailedRuntimeDisposals();
      expect(await manager.isRuntimeCleanupConfirmed(session.id)).toBe(true);
      await expect(prisma.session.findUniqueOrThrow({ where: { id: session.id } })).resolves.toMatchObject({
        runtimeLaunchState: 'CLEANED_START_FAILURE', runtimeLaunchClaimCount: 1,
        runtimeLaunchResolvedCount: 1, runtimeLaunchProcessCount: 0,
      });
      await manager.stop(session.id);
      await expect(prisma.session.findUniqueOrThrow({ where: { id: session.id } }))
        .resolves.toMatchObject({ status: 'CANCELLED' });
      expect(owner.dispose).toHaveBeenCalledTimes(1);
    } finally {
      cleanup.resolve();
      await manager.destroyAll();
    }
  }, 20_000);

  it('binds failed-launch cleanup to the unresolved claim and cannot bypass recorded process cleanup', async () => {
    const { session } = await createSessionFixture();
    const manager = new SessionManager(new EventBus());
    const handle = (manager as unknown as {
      handleRuntimeProcessEvent(event: Record<string, unknown>): Promise<void>;
    }).handleRuntimeProcessEvent.bind(manager);
    const event = { type: 'launch_cleanup_completed', towerSessionId: session.id, runtimeInstanceId: 'failed-runtime', launchClaimNumber: 2 };
    try {
      await prisma.session.update({ where: { id: session.id }, data: {
        runtimeLaunchState: 'QUARANTINED', runtimeLaunchClaimCount: 2, runtimeLaunchResolvedCount: 1,
      } });
      await handle({ ...event, launchClaimNumber: 1 });
      expect(await manager.isRuntimeCleanupConfirmed(session.id)).toBe(false);
      await handle(event);
      await handle(event);
      expect(await manager.isRuntimeCleanupConfirmed(session.id)).toBe(true);
      await expect(prisma.session.findUniqueOrThrow({ where: { id: session.id } }))
        .resolves.toMatchObject({ runtimeLaunchResolvedCount: 2 });
      await prisma.session.update({ where: { id: session.id }, data: {
        runtimeLaunchState: 'CLAIMED', runtimeLaunchClaimCount: 3,
      } });
      await handle(event);
      expect(await manager.isRuntimeCleanupConfirmed(session.id)).toBe(false);
      await handle({ ...event, type: 'started', launchClaimNumber: 3, runtimeInstanceId: 'recorded-runtime',
        pid: 123, processGroupId: '123', birthMarker: 'birth', ownershipToken: 'token' });
      await expect(handle({ ...event, launchClaimNumber: 3 })).rejects.toMatchObject({ code: 'RUNTIME_LAUNCH_CLAIM_MISMATCH' });
      expect(await manager.isRuntimeCleanupConfirmed(session.id)).toBe(false);
    } finally {
      await manager.destroyAll();
    }
  });

  it('does not confirm ACP tree cleanup on root exit or let a late old cleanup overwrite a new runtime', async () => {
    const { session } = await createSessionFixture();
    const manager = new SessionManager(new EventBus());
    const handleProcessEvent = (manager as unknown as {
      handleRuntimeProcessEvent(event: Record<string, unknown>): Promise<void>;
    }).handleRuntimeProcessEvent.bind(manager);

    await prisma.session.update({
      where: { id: session.id },
      data: {
        status: SessionStatus.RUNNING,
        runtimeLaunchState: 'CLAIMED',
        runtimeLaunchClaimCount: 1,
      },
    });

    await handleProcessEvent({
      type: 'started',
      towerSessionId: session.id,
      runtimeInstanceId: 'runtime-old',
      launchClaimNumber: 1,
      pid: 4101,
      processGroupId: '4101',
      birthMarker: 'darwin:old:token-old',
      ownershipToken: 'token-old',
    });
    await handleProcessEvent({
      type: 'exited',
      towerSessionId: session.id,
      runtimeInstanceId: 'runtime-old',
      exitCode: 0,
      launchClaimNumber: 1,
    });
    await expect(prisma.executionProcess.findFirst({
      where: { sessionId: session.id, runtimeInstanceId: 'runtime-old' },
    })).resolves.toMatchObject({ exitCode: 0, cleanupState: 'PENDING' });

    await prisma.session.update({
      where: { id: session.id },
      data: {
        runtimeLaunchState: 'CLAIMED',
        runtimeLaunchClaimCount: 2,
      },
    });

    await handleProcessEvent({
      type: 'started',
      towerSessionId: session.id,
      runtimeInstanceId: 'runtime-new',
      launchClaimNumber: 2,
      pid: 4102,
      processGroupId: '4102',
      birthMarker: 'darwin:new:token-new',
      ownershipToken: 'token-new',
    });
    await handleProcessEvent({
      type: 'exited',
      towerSessionId: session.id,
      runtimeInstanceId: 'runtime-shared',
      launchClaimNumber: 1,
      exitCode: 0,
      signal: null,
    });
    await expect(prisma.executionProcess.findFirstOrThrow({
      where: { sessionId: session.id, launchClaimNumber: 1 },
    })).resolves.toMatchObject({ cleanupState: 'PENDING' });
    await expect(prisma.executionProcess.findFirstOrThrow({
      where: { sessionId: session.id, launchClaimNumber: 2 },
    })).resolves.toMatchObject({ cleanupState: 'ACTIVE' });

    await handleProcessEvent({
      type: 'tree_cleanup_completed',
      towerSessionId: session.id,
      runtimeInstanceId: 'runtime-old',
      launchClaimNumber: 1,
    });
    await handleProcessEvent({
      type: 'exited',
      towerSessionId: session.id,
      runtimeInstanceId: 'runtime-old',
      exitCode: 0,
      launchClaimNumber: 1,
    });

    await expect(prisma.executionProcess.findFirst({
      where: { sessionId: session.id, runtimeInstanceId: 'runtime-old' },
    })).resolves.toMatchObject({ cleanupState: 'CONFIRMED' });
    await expect(prisma.executionProcess.findFirst({
      where: { sessionId: session.id, runtimeInstanceId: 'runtime-new' },
    })).resolves.toMatchObject({ cleanupState: 'ACTIVE' });
    await manager.destroyAll();
  });

  it('requires the launch claim when cleanup events share a runtime instance id', async () => {
    const { session } = await createSessionFixture();
    const manager = new SessionManager(new EventBus());
    const handleProcessEvent = (manager as unknown as {
      handleRuntimeProcessEvent(event: Record<string, unknown>): Promise<void>;
    }).handleRuntimeProcessEvent.bind(manager);

    await prisma.session.update({
      where: { id: session.id },
      data: {
        status: SessionStatus.RUNNING,
        runtimeLaunchState: 'CLAIMED',
        runtimeLaunchClaimCount: 1,
      },
    });
    await handleProcessEvent({
      type: 'started',
      towerSessionId: session.id,
      runtimeInstanceId: 'runtime-shared',
      launchClaimNumber: 1,
      pid: 4111,
      processGroupId: '4111',
      birthMarker: 'darwin:shared:one',
      ownershipToken: 'token-shared-one',
    });

    await prisma.session.update({
      where: { id: session.id },
      data: {
        runtimeLaunchState: 'CLAIMED',
        runtimeLaunchClaimCount: 2,
      },
    });
    await handleProcessEvent({
      type: 'started',
      towerSessionId: session.id,
      runtimeInstanceId: 'runtime-shared',
      launchClaimNumber: 2,
      pid: 4112,
      processGroupId: '4112',
      birthMarker: 'darwin:shared:two',
      ownershipToken: 'token-shared-two',
    });

    // A late event without the generation claim cannot be assigned to either
    // owner, even when runtimeInstanceId is shared across reconnects.
    await handleProcessEvent({
      type: 'tree_cleanup_completed',
      towerSessionId: session.id,
      runtimeInstanceId: 'runtime-shared',
    });
    await expect(prisma.executionProcess.findMany({
      where: { sessionId: session.id, runtimeInstanceId: 'runtime-shared' },
      orderBy: { launchClaimNumber: 'asc' },
    })).resolves.toMatchObject([
      { launchClaimNumber: 1, cleanupState: 'ACTIVE' },
      { launchClaimNumber: 2, cleanupState: 'ACTIVE' },
    ]);

    await handleProcessEvent({
      type: 'tree_cleanup_completed',
      towerSessionId: session.id,
      runtimeInstanceId: 'runtime-shared',
      launchClaimNumber: 1,
    });
    await expect(prisma.executionProcess.findFirstOrThrow({
      where: { sessionId: session.id, launchClaimNumber: 1 },
    })).resolves.toMatchObject({ cleanupState: 'CONFIRMED' });
    await expect(prisma.executionProcess.findFirstOrThrow({
      where: { sessionId: session.id, launchClaimNumber: 2 },
    })).resolves.toMatchObject({ cleanupState: 'ACTIVE' });

    await handleProcessEvent({
      type: 'tree_cleanup_completed',
      towerSessionId: session.id,
      runtimeInstanceId: 'runtime-shared',
      launchClaimNumber: 2,
    });
    await expect(prisma.executionProcess.findMany({
      where: { sessionId: session.id, runtimeInstanceId: 'runtime-shared' },
      orderBy: { launchClaimNumber: 'asc' },
    })).resolves.toMatchObject([
      { launchClaimNumber: 1, cleanupState: 'CONFIRMED' },
      { launchClaimNumber: 2, cleanupState: 'CONFIRMED' },
    ]);
    await manager.destroyAll();
  });

  it('replays early process events after deferred started persistence', async () => {
    const { session } = await createSessionFixture();
    const manager = new SessionManager(new EventBus());
    const handleProcessEvent = (manager as unknown as {
      handleRuntimeProcessEvent(event: Record<string, unknown>): Promise<void>;
    }).handleRuntimeProcessEvent.bind(manager);

    // Simulate the raw wrapper exit arriving before the started transaction.
    await handleProcessEvent({
      type: 'exited',
      towerSessionId: session.id,
      runtimeInstanceId: 'runtime-deferred',
      exitCode: 0,
      launchClaimNumber: 1,
    });
    await handleProcessEvent({
      type: 'tree_cleanup_completed',
      towerSessionId: session.id,
      runtimeInstanceId: 'runtime-deferred',
      launchClaimNumber: 1,
    });
    await expect(prisma.session.findUnique({ where: { id: session.id } }))
      .resolves.toMatchObject({
        runtimeLaunchState: 'QUARANTINED',
        runtimeLaunchDiagnostic: expect.stringContaining('before started persistence'),
      });

    await prisma.session.update({
      where: { id: session.id },
      data: {
        status: SessionStatus.RUNNING,
        runtimeLaunchState: 'CLAIMED',
        runtimeLaunchClaimCount: 1,
      },
    });
    await handleProcessEvent({
      type: 'started',
      towerSessionId: session.id,
      runtimeInstanceId: 'runtime-deferred',
      launchClaimNumber: 1,
      pid: 4301,
      processGroupId: '4301',
      birthMarker: 'linux:deferred',
      ownershipToken: 'owner-deferred',
    });

    await expect(prisma.executionProcess.findFirstOrThrow({
      where: { sessionId: session.id, runtimeInstanceId: 'runtime-deferred' },
    })).resolves.toMatchObject({ exitCode: 0, cleanupState: 'CONFIRMED' });
    expect(manager.hasRuntimeProcessOwner('runtime-deferred')).toBe(false);
    await manager.destroyAll();
  });

  it('does not let late runtime events downgrade incomplete ownership quarantine', async () => {
    const { session } = await createSessionFixture();
    const manager = new SessionManager(new EventBus());
    const handleProcessEvent = (manager as unknown as {
      handleRuntimeProcessEvent(event: Record<string, unknown>): Promise<void>;
    }).handleRuntimeProcessEvent.bind(manager);
    await prisma.session.update({
      where: { id: session.id },
      data: {
        status: SessionStatus.RUNNING,
        runtimeLaunchState: 'CLAIMED',
        runtimeLaunchClaimCount: 1,
      },
    });

    await handleProcessEvent({
      type: 'started',
      towerSessionId: session.id,
      runtimeInstanceId: 'runtime-incomplete',
      launchClaimNumber: 1,
      pid: 4151,
      processGroupId: '4151',
      birthMarker: '',
      ownershipToken: 'token-incomplete',
    });
    await handleProcessEvent({
      type: 'exited',
      towerSessionId: session.id,
      runtimeInstanceId: 'runtime-incomplete',
      exitCode: 0,
      launchClaimNumber: 1,
    });
    await handleProcessEvent({
      type: 'tree_cleanup_completed',
      towerSessionId: session.id,
      runtimeInstanceId: 'runtime-incomplete',
      launchClaimNumber: 1,
    });

    await expect(prisma.executionProcess.findFirstOrThrow({
      where: { sessionId: session.id, runtimeInstanceId: 'runtime-incomplete' },
    })).resolves.toMatchObject({
      cleanupState: 'QUARANTINED',
      cleanupError: expect.stringContaining('complete process ownership identity'),
    });
    await manager.destroyAll();
  });

  it('bounds pending process events per generation and expires them', async () => {
    vi.useFakeTimers();
    try {
      const { session } = await createSessionFixture();
      const manager = new SessionManager(new EventBus());
      const handleProcessEvent = (manager as unknown as {
        handleRuntimeProcessEvent(event: Record<string, unknown>): Promise<void>;
        pendingRuntimeProcessEvents: Map<string, unknown[]>;
      });
      for (let index = 0; index < 9; index += 1) {
        await handleProcessEvent.handleRuntimeProcessEvent({
          type: 'exited',
          towerSessionId: session.id,
          runtimeInstanceId: 'runtime-overflow',
          launchClaimNumber: 1,
          exitCode: 1,
        });
      }
      expect(handleProcessEvent.pendingRuntimeProcessEvents.size).toBe(0);

      await handleProcessEvent.handleRuntimeProcessEvent({
        type: 'exited',
        towerSessionId: session.id,
        runtimeInstanceId: 'runtime-expiry',
        launchClaimNumber: 2,
        exitCode: 1,
      });
      expect(handleProcessEvent.pendingRuntimeProcessEvents.size).toBe(1);
      await vi.advanceTimersByTimeAsync(60_001);
      expect(handleProcessEvent.pendingRuntimeProcessEvents.size).toBe(0);
      await manager.destroyAll();
    } finally {
      vi.useRealTimers();
    }
  });

  it('persists bounded cleanup retry attempts for recovery scans', async () => {
    const { session } = await createSessionFixture();
    const manager = new SessionManager(new EventBus());
    const processRecord = await prisma.executionProcess.create({
      data: {
        sessionId: session.id,
        launchClaimNumber: 1,
        runtimeInstanceId: 'runtime-retry',
        pid: 4201,
        processGroupId: '4201',
        birthMarker: 'linux:200:owner-retry',
        ownershipToken: 'owner-retry',
        cleanupState: 'PENDING',
      },
    });
    const markCleanup = (manager as unknown as {
      markRuntimeProcessCleanupState(
        sessionId: string,
        runtimeInstanceId: string,
        state: 'CONFIRMED' | 'FAILED',
        error?: string,
        launchClaimNumber?: number | null,
      ): Promise<void>;
    }).markRuntimeProcessCleanupState.bind(manager);

    await markCleanup(session.id, 'runtime-retry', 'FAILED', 'first failure', 1);
    const first = await prisma.executionProcess.findUniqueOrThrow({ where: { id: processRecord.id } });
    await markCleanup(session.id, 'runtime-retry', 'FAILED', 'second failure', 1);
    const second = await prisma.executionProcess.findUniqueOrThrow({ where: { id: processRecord.id } });

    expect(first).toMatchObject({ cleanupState: 'FAILED', cleanupAttemptCount: 1, cleanupError: 'first failure' });
    expect(second).toMatchObject({ cleanupState: 'FAILED', cleanupAttemptCount: 2, cleanupError: 'second failure' });
    expect(first.nextCleanupRetryAt).not.toBeNull();
    expect(second.nextCleanupRetryAt!.getTime()).toBeGreaterThan(first.nextCleanupRetryAt!.getTime());
    await manager.destroyAll();
  });
});
