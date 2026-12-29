/**
 * TanStack Query Key 集中管理
 * 所有 query key 统一在此定义，避免硬编码字符串
 */

export const queryKeys = {
  roomTranslations: {
    all: ['room-translations'] as const,
    scope: (id: string) => ['room-translations', id] as const,
    summaries: (id: string) => ['room-translations', id, 'summaries'] as const,
    details: (id: string) => ['room-translations', id, 'full'] as const,
    full: (id: string, messageId: string, sourceId: string, sourceRevision: number, revision: number) => ['room-translations', id, 'full', messageId, sourceId, sourceRevision, revision] as const,
  },
  translationSettings: {
    detail: ['translation-settings'] as const,
  },
  sessionTranslations: {
    session: (id: string) => ['session-translations', id] as const,
    blocks: (id: string, blockIds: string[]) => ['session-translations', id, blockIds] as const,
  },
  sessionLogEntries: {
    /** Full text of a tool output that the light log view left out. */
    content: (sessionId: string, entryId: string, length: number) => ['session-log-entries', sessionId, entryId, length] as const,
  },
  projects: {
    all: ['projects'] as const,
    list: (params?: Record<string, unknown>) =>
      ['projects', 'list', params] as const,
    detail: (id: string) => ['projects', 'detail', id] as const,
    gitCapability: (id: string) => ['projects', 'gitCapability', id] as const,
  },

  tasks: {
    all: ['tasks'] as const,
    boardAll: ['tasks', 'board'] as const,
    board: (params?: Record<string, unknown>) =>
      ['tasks', 'board', params] as const,
    list: (projectId: string, params?: Record<string, unknown>) =>
      ['tasks', 'list', projectId, params] as const,
    detail: (id: string) => ['tasks', 'detail', id] as const,
    body: (id: string) => ['tasks', 'body', id] as const,
    handoff: (id: string) => ['tasks', 'handoff', id] as const,
    subtasks: (id: string) => ['tasks', 'subtasks', id] as const,
    deletionScope: (id: string) => ['tasks', 'deletion-scope', id] as const,
    cleanup: (id: string) => ['task-cleanup', id] as const,
    stats: (projectId: string) => ['tasks', 'stats', projectId] as const,
  },

  workspaces: {
    all: ['workspaces'] as const,
    projectBranches: (projectId: string) => ['workspaces', 'project-branches', projectId] as const,
    list: (taskId: string) => ['workspaces', 'list', taskId] as const,
    setupProgress: (taskId: string) => ['workspaces', 'setup-progress', taskId] as const,
    detail: (id: string) => ['workspaces', 'detail', id] as const,
    diff: (id: string) => ['workspaces', 'diff', id] as const,
    gitStatus: (id: string) => ['workspaces', 'gitStatus', id] as const,
    merge: (id: string) => ['workspaces', 'merge', id] as const,
  },

  workspaceServices: {
    all: ['workspace-services'] as const,
    list: (workspaceId: string) => ['workspace-services', 'list', workspaceId] as const,
    logs: (workspaceId: string, name: string) =>
      ['workspace-services', 'logs', workspaceId, name] as const,
  },

  previews: {
    all: ['previews'] as const,
    status: (workspaceId: string) => ['previews', 'status', workspaceId] as const,
  },

  sessions: {
    all: ['sessions'] as const,
    detail: (id: string) => ['sessions', 'detail', id] as const,
    runtime: (id: string) => ['sessions', 'runtime', id] as const,
    wakeups: (id: string) => ['sessions', 'wakeups', id] as const,
  },

  conversations: {
    all: ['conversations'] as const,
    list: (params?: Record<string, unknown>) =>
      ['conversations', 'list', params] as const,
    detail: (id: string) => ['conversations', 'detail', id] as const,
  },

  files: {
    all: ['files'] as const,
    tree: (workingDir: string, dirPath: string) =>
      ['files', 'tree', workingDir, dirPath] as const,
    content: (workingDir: string, filePath: string) =>
      ['files', 'content', workingDir, filePath] as const,
  },

  git: {
    all: ['git'] as const,
    changes: (workingDir: string) => ['git', 'changes', workingDir] as const,
    log: (workingDir: string) => ['git', 'log', workingDir] as const,
    commitFiles: (workingDir: string, hash: string) =>
      ['git', 'commitFiles', workingDir, hash] as const,
  },

  /**
   * File diffs never change under their key: a working diff is keyed by its file's version token
   * (from the change list), a commit diff by its commit. They live outside `git.all`, so
   * invalidating git state never refetches them; a new token is a new query.
   */
  gitDiffs: {
    all: ['git-diffs'] as const,
    file: (workingDir: string, type: string, filePath: string, token: string, force: boolean) =>
      ['git-diffs', 'file', workingDir, type, filePath, token, force] as const,
    commit: (workingDir: string, hash: string, filePath: string) =>
      ['git-diffs', 'commit', workingDir, hash, filePath] as const,
  },

  profiles: {
    all: ['profiles'] as const,
    defaults: ['profiles', 'defaults'] as const,
    agent: (agentType: string) => ['profiles', 'agent', agentType] as const,
    variant: (agentType: string, variant: string) =>
      ['profiles', 'variant', agentType, variant] as const,
  },

  providers: {
    all: ['providers'] as const,
    capabilities: (agentType?: string, model?: string, providerId?: string, runtimeType?: string, config?: Record<string, unknown>, settings?: string) =>
      ['providers', 'capabilities', agentType ?? '', model ?? '', providerId ?? '', runtimeType ?? '', config ?? null, settings ?? null] as const,
    detail: (id: string) => ['providers', 'detail', id] as const,
  },

  tunnel: {
    status: ['tunnel', 'status'] as const,
  },

  notifications: {
    settings: ['notifications', 'settings'] as const,
  },

  appSettings: {
    detail: ['app-settings'] as const,
  },

  accessAuth: {
    identityChange: ['access-auth', 'identity-change'] as const,
    conflictRecoveryIdentity: ['conflict-recovery-identity'] as const,
    status: ['access-auth', 'status'] as const,
    settings: ['access-auth', 'settings'] as const,
  },

  agentCli: {
    manifest: ['agent-cli', 'manifest'] as const,
    status: ['agent-cli', 'status'] as const,
    preview: (id: string) => ['agent-cli', 'preview', id] as const,
    task: (id: string) => ['agent-cli', 'task', id] as const,
    logs: (taskId: string) => ['agent-cli', 'logs', taskId] as const,
  },

  system: {
    cursorAgentModels: ['system', 'cursor-agent-models'] as const,
    mcpConfig: ['system', 'mcp-config'] as const,
    slashCommandCatalog: (agentType?: string | null, workingDir?: string) =>
      ['system', 'slash-command-catalog', agentType ?? null, workingDir ?? null] as const,
    skillCatalog: (agentType?: string | null, workingDir?: string) =>
      ['system', 'skill-catalog', agentType ?? null, workingDir ?? null] as const,
  },
}
