/**
 * 核心业务类型定义
 * 前后端共享的实体类型、枚举与常量
 */

// ============ 枚举 / 常量 ============

/** 任务状态 */
export enum TaskStatus {
  TODO = 'TODO',
  IN_PROGRESS = 'IN_PROGRESS',
  IN_REVIEW = 'IN_REVIEW',
  DONE = 'DONE',
  CANCELLED = 'CANCELLED',
}

/** 任务优先级。保留 0 作为历史任务的普通优先级。 */
export enum TaskPriority {
  LOW = -1,
  NORMAL = 0,
  HIGH = 1,
  URGENT = 2,
}

/** 工作空间状态 */
export enum WorkspaceStatus {
  ACTIVE = 'ACTIVE',
  MERGED = 'MERGED',
  ABANDONED = 'ABANDONED',
  HIBERNATED = 'HIBERNATED',
}

/** 工作空间存储模式 */
export enum WorkspaceKind {
  WORKTREE = 'WORKTREE',
  MAIN_DIRECTORY = 'MAIN_DIRECTORY',
}

export type WorkspaceStorageMode = WorkspaceKind

/** AI 代理类型 */
export enum AgentType {
  CLAUDE_CODE = 'CLAUDE_CODE',
  GEMINI_CLI = 'GEMINI_CLI',
  CURSOR_AGENT = 'CURSOR_AGENT',
  CODEX = 'CODEX',
  QWEN_CODE = 'QWEN_CODE',
  KIRO_CLI = 'KIRO_CLI',
  OPENCODE = 'OPENCODE',
  PI_CODING_AGENT = 'PI_CODING_AGENT',
  GROK_BUILD = 'GROK_BUILD',
  MINION_CODE = 'MINION_CODE',
  DEEPSEEK_HERMES = 'DEEPSEEK_HERMES',
}

/** Agent 执行协议。AgentType 表示身份，RuntimeType 表示运行方式。 */
export enum RuntimeType {
  CLI = 'CLI',
  ACP = 'ACP',
}

export type RuntimeTurnState =
  | 'IDLE'
  | 'RUNNING'
  | 'AWAITING_PERMISSION'
  | 'CANCELLING'
  | 'DISPOSED'

export type RuntimePermissionMode = 'ASK' | 'UNRESTRICTED'

export type ExecutionPermissionMode = 'ASK' | 'AUTO_SANDBOX' | 'FULL_ACCESS'

export interface ExecutionPermissionOption {
  mode: ExecutionPermissionMode
  supported: boolean
  authorized: boolean
  selectable: boolean
  reasons: Array<{ code: string; message: string }>
  sandboxScope?: 'commands' | 'agent-process' | 'tools'
}

/** Normalize persisted ACP permission values. AUTO_APPROVE is the legacy unrestricted value. */
export function normalizeRuntimePermissionMode(value: unknown): RuntimePermissionMode {
  return value === 'UNRESTRICTED' || value === 'AUTO_APPROVE' ? 'UNRESTRICTED' : 'ASK'
}

export interface RuntimeCapabilities {
  loadSession: boolean
  terminalInput: boolean
  terminalResize: boolean
  permissions: boolean
}

export interface RuntimePermissionOption {
  optionId: string
  name: string
  kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always' | 'unknown'
}

export interface RuntimePermissionRequest {
  requestId: string
  sessionId: string
  turnId: string
  /** Launch generation owning this interaction; native IDs stay server-side. */
  runtimeInstanceId?: string
  /** Bounded, redacted action summary supplied by the adapter. */
  actionDetails?: string
  toolCallId?: string
  toolName?: string
  toolSummary?: string
  options: RuntimePermissionOption[]
  createdAt: string
}

/** Future user input uses stable IDs scoped to session/turn/runtime, never permission option IDs.
 * No question API/adapter is enabled yet; FULL_ACCESS cannot synthesize an answer. */
export interface RuntimeQuestionRequest {
  requestId: string
  sessionId: string
  turnId: string
  runtimeInstanceId: string
  questions: Array<{ questionId: string; text: string; options: Array<{ optionId: string; label: string }>; multiSelect: boolean }>
}
export interface RuntimeQuestionAnswer {
  requestId: string
  answers: Array<{ questionId: string; optionIds: string[] }>
}

export interface RuntimeErrorDto {
  code: string
  stage: string
  message: string
  retryable: boolean
}

/**
 * A wake-up: Agent Tower re-invokes the session with a system notification.
 * TIMER and SERVICE_EXIT are requested by the agent; USAGE_LIMIT is scheduled by
 * Agent Tower when a turn stopped at the account's usage limit, for after the reset.
 */
export type SessionWakeupKind = 'TIMER' | 'SERVICE_EXIT' | 'USAGE_LIMIT'
export type SessionWakeupState = 'PENDING' | 'READY' | 'FIRED' | 'CANCELLED'
export interface SessionWakeupDto {
  id: string
  sessionId: string
  kind: SessionWakeupKind
  reason: string
  serviceName: string | null
  fireAt: string | null
  state: SessionWakeupState
  lastError: string | null
  createdAt: string
  firedAt: string | null
}

/** Background work the agent process is still waiting for after its last result (Claude Code print mode). */
export interface RuntimeBackgroundTask {
  taskId: string
  description?: string
  taskType?: string
}

export interface RuntimeStateDto {
  sessionId: string
  runtimeType: RuntimeType
  /** Mode applied when this runtime/process started, never inferred from the live Provider. */
  executionPermission?: ExecutionPermissionMode
  turnState: RuntimeTurnState
  turnId?: string
  capabilities: RuntimeCapabilities
  pendingPermissions: RuntimePermissionRequest[]
  /** Present while the agent process stays alive to wait for background work it started. */
  backgroundTasks?: RuntimeBackgroundTask[]
  externalSessionId?: string | null
  agentInfo?: { name: string; version?: string }
  lastActivityAt?: string
  error?: RuntimeErrorDto
}

/** 会话状态 */
export enum SessionStatus {
  PENDING = 'PENDING',
  RUNNING = 'RUNNING',
  COMPLETED = 'COMPLETED',
  FAILED = 'FAILED',
  CANCELLED = 'CANCELLED',
}

/** 会话用途 */
export enum SessionPurpose {
  /** 正常用户交互会话 */
  CHAT = 'CHAT',
  /** 内部：生成 commit message */
  COMMIT_MSG = 'COMMIT_MSG',
}

/** 会话执行上下文 */
export enum SessionContext {
  /** 项目任务工作区 */
  WORKSPACE = 'WORKSPACE',
  /** 独立对话目录 */
  CONVERSATION = 'CONVERSATION',
}

/** 团队运行模式 */
export type TeamRunMode = 'CONFIRM' | 'AUTO'

/** TeamRun 进入评审的原因 */
export type TeamRunReviewReason =
  | 'READY'
  | 'TEAM_QUIESCENT'
  | 'PENDING_APPROVAL'
  | 'FAILED'
  | 'ENDED_WITHOUT_ROOM_REPLY'

/** 团队成员工作区策略 */
export type WorkspacePolicy = 'none' | 'shared' | 'dedicated'

/** 团队成员触发策略 */
export type TeamMemberTriggerPolicy = 'MENTION_ONLY' | 'USER_MESSAGES'

/** 团队成员 Session 策略 */
export type TeamMemberSessionPolicy = 'new_per_request' | 'resume_last'

/** 团队成员队列管理策略 */
export type TeamMemberQueueManagementPolicy = 'own_only' | 'team_pending'

/** TeamRun 成员生命周期状态 */
export type TeamMemberMembershipStatus = 'ACTIVE' | 'REMOVED'

/** 目标成员忙碌时的处理策略 */
export type IfBusyPolicy = 'queue' | 'cancel_current_and_start'

/** 团队成员状态 */
export type TeamMemberStatus =
  | 'IDLE'
  | 'PENDING_APPROVAL'
  | 'QUEUED'
  | 'RUNNING'
  | 'WAITING'
  | 'WAITING_ROOM_REPLY'
  | 'SESSION_ENDED'
  | 'READY_FOR_REVIEW'
  | 'FAILED'
  | 'CANCELLED'
  | 'REMOVED'
  | (string & {})

/** 房间消息发送者类型 */
export type RoomMessageSenderType = 'user' | 'agent' | 'system'

/** 房间消息类型 */
export type RoomMessageKind =
  | 'chat'
  | 'work_request'
  | 'work_started'
  | 'artifact'
  | 'review'
  | 'decision'
  | 'system'

/** 房间消息可见性 */
export type RoomMessageVisibility = 'PUBLIC' | 'PRIVATE'

/** RoomMessage.content 当前承载的是完整正文还是预览 */
export type RoomMessageContentMode = 'preview' | 'full'

/** 私聊消息参与者角色 */
export type RoomMessageParticipantRole = 'sender' | 'recipient'

/** 工作请求发起者类型 */
export type WorkRequestRequesterType = 'user' | 'agent' | 'system'

/** 工作请求状态 */
export type WorkRequestStatus =
  | 'PENDING_APPROVAL'
  | 'QUEUED'
  | 'STARTED'
  | 'REJECTED'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELLED'

/** Agent 调用状态 */
export type AgentInvocationStatus =
  | 'QUEUED'
  | 'RUNNING'
  | 'SESSION_ENDED'
  | 'WAITING_ROOM_REPLY'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELLED'

/** 工作区审查/测试记录类型 */
export type WorkspaceVerdictKind = 'REVIEW' | 'TEST'

/** 工作区审查/测试结论 */
export type WorkspaceVerdictValue =
  | 'APPROVED'
  | 'CHANGES_REQUESTED'
  | 'PASSED'
  | 'FAILED'

/** WorkRequest 绑定的目标类型 */
export type WorkRequestTargetKind = 'WORKSPACE_COMMIT'

/** WorkRequest 绑定目标的使用目的 */
export type WorkRequestTargetPurpose = 'REVIEW' | 'TEST'

/** AgentInvocation target workspace 同步状态 */
export type AgentInvocationTargetSyncStatus = 'PENDING' | 'SYNCED' | 'FAILED'

/** 团队成员能力开关 */
export interface TeamMemberCapabilities {
  readRoom: boolean
  postRoomMessage: boolean
  mentionMembers: boolean
  stopMemberWork: boolean
  markReadyForReview: boolean
  readFiles: boolean
  writeFiles: boolean
  runCommands: boolean
  readDiff: boolean
  mergeWorkspace: boolean
}

/** 指向一个 TeamRun workspace commit 的派活目标 */
export interface WorkspaceCommitTarget {
  kind: WorkRequestTargetKind
  purpose: WorkRequestTargetPurpose
  sourceWorkspaceId: string
  headSha: string
  branchName: string
  planItemId?: string | null
}

/** 房间消息中的结构化提及 */
export interface StructuredMention {
  memberId: string
  label?: string
  ifBusy?: IfBusyPolicy
  cancelQueued?: boolean
  target?: WorkspaceCommitTarget | null
}


// ============ Provider ============

/** Provider 配置 */
export interface Provider {
  id: string;
  name: string;
  agentType: AgentType | string;
  /** 缺失时按 CLI 解释，用于兼容旧 Provider backup。 */
  runtimeType?: RuntimeType;
  /** 缺失时视为启用；禁用后保留配置，但从新建会话的可选列表隐藏。 */
  enabled?: boolean;
  executionPermission?: ExecutionPermissionMode;
  /** Retained across reload/backup until an explicit mode selection resolves old semantics. */
  executionPermissionReviewRequired?: boolean;
  env: Record<string, string>;
  config: Record<string, unknown>;
  /** Agent 原生配置字符串（Claude Code: JSON, Codex: TOML），由所选 Runtime 投影。 */
  settings?: string;
  isDefault: boolean;
  builtIn?: boolean;
  createdAt?: string;
}

export type ProviderSecretWriteState =
  | { action: 'keep' }
  | { action: 'replace'; value: string }
  | { action: 'clear' }

export interface ProviderRedactedEnvValue {
  configured: boolean
  sensitive: boolean
}

export interface ProviderSimplifiedConfig {
  apiBaseUrl?: string
  apiKey?: {
    configured: boolean
    envKey: string
  }
  model?: string
  reasoningEffort?: string
}

export interface RedactedProvider extends Provider {
  executionPermissionOptions?: ExecutionPermissionOption[]
  /** Read APIs leave env empty and expose keys/status here without values. */
  redactedEnv?: Record<string, ProviderRedactedEnvValue>
  simplified?: ProviderSimplifiedConfig
  diagnostics?: ProviderConfigDiagnostic[]
  deletable?: boolean
}

export type ProviderConflictResolution = 'simple' | 'advanced'

export interface ProviderDraftInput {
  providerId?: string
  name: string
  agentType: AgentType
  runtimeType?: RuntimeType
  enabled?: boolean
  executionPermission?: ExecutionPermissionMode
  env?: Record<string, ProviderSecretWriteState>
  config?: Record<string, unknown>
  settings?: string
  simplified?: ProviderSimplifiedConfig
  conflictResolutions?: Partial<Record<'apiBaseUrl' | 'apiKey' | 'model' | 'reasoningEffort', ProviderConflictResolution>>
  isDefault?: boolean
}

export interface ProviderConfigDiagnostic {
  field: 'name' | 'apiBaseUrl' | 'apiKey' | 'model' | 'reasoningEffort' | 'executionPermission' | 'fastMode' | 'disableResponsesWebsocket' | 'env' | 'config' | 'settings'
  code: 'REQUIRED' | 'INVALID_URL' | 'INVALID_ENUM' | 'INVALID_TYPE' | 'INVALID_FORMAT' | 'CONFLICT' | 'LEGACY_PERMISSION_REVIEW_REQUIRED' | 'AGENT_MODE_UNSUPPORTED' | 'RUNTIME_MODE_UNSUPPORTED' | 'CAPABILITY_UNVERIFIED' | 'POLICY_MODE_DENIED' | 'POLICY_ENFORCEMENT_UNAVAILABLE'
  message: string
}

export type ProviderDraftTestStage = 'validation' | 'availability' | 'command' | 'connection'

export type ProviderDraftTestErrorKind =
  | 'unsupported'
  | 'network'
  | 'dns'
  | 'tls'
  | 'timeout'
  | 'authentication'
  | 'model'
  | 'rate-limit'
  | 'server'
  | 'unknown'

export interface ProviderDraftTestTarget {
  kind: 'api' | 'cli'
  /** Non-sensitive endpoint identity. Query strings and credentials are omitted. */
  endpoint?: string
  source?: string
}

export interface ProviderDraftTestResult {
  ok: boolean
  stage: ProviderDraftTestStage
  summary: string
  availability?: 'LOGIN_DETECTED' | 'INSTALLATION_FOUND' | 'NOT_FOUND'
  errorKind?: ProviderDraftTestErrorKind
  target?: ProviderDraftTestTarget
  testedAt?: string
  diagnostics?: ProviderConfigDiagnostic[]
}

export type ProviderBackupMode = 'full'

export interface ProviderBackupFile {
  version: 1 | 2
  kind: 'provider-backup'
  exportedAt: string
  mode: ProviderBackupMode
  providers: Provider[]
}

export interface ProviderImportSummary {
  create: number
  overwrite: number
  skip: number
}

export type ProviderImportAction = 'CREATE' | 'OVERWRITE' | 'SKIP'

export interface ProviderImportPreviewItem {
  action: ProviderImportAction
  incoming: Provider
  existing?: Provider | null
}

export interface ProviderImportPreview {
  summary: ProviderImportSummary
  items: ProviderImportPreviewItem[]
}

export interface ProviderImportResult {
  summary: ProviderImportSummary
  providers: Provider[]
}
// ============ 核心实体类型 ============

/** 终端快捷命令 */
export interface QuickCommand {
  name: string
  command: string
}

export type SlashCommandKind = 'builtin' | 'command' | 'skill'
export type SlashCommandScope = 'project' | 'user'

export interface SlashCommandOption {
  command: string
  description: string
  aliases?: string[]
  kind?: SlashCommandKind
  scope?: SlashCommandScope
}

export interface SlashCommandCatalogResponse {
  commands: SlashCommandOption[]
}

/** 项目 */
export interface Project {
  id: string
  name: string
  color: string
  description?: string
  /** 仓库路径 (对应 Prisma repoPath) */
  repoPath: string
  /** origin remote URL（如果可用） */
  repoRemoteUrl?: string | null
  /** 当前项目路径是否包含 Git 元数据。非 Git 项目首版仅支持本地 Solo。 */
  isGitRepo?: boolean
  /** 当前 Git 仓库是否已经具备创建 worktree 所需的 HEAD commit。 */
  worktreeReady?: boolean
  /** Git/worktree 能力检测原因。 */
  reason?: ProjectGitCapabilityReason
  /** Last time Git capability was verified with the Git CLI. */
  gitCapabilityCheckedAt?: string | null
  /** 新任务的默认基础分支，旧任务未记录时也用此值；任务和工作区保存的选择不随它变化。 */
  mainBranch: string
  /** 逗号分隔的 glob/路径列表，worktree 创建后自动复制 */
  copyFiles?: string | null
  /** 多行命令文本，worktree 创建后自动执行 */
  setupScript?: string | null
  /** JSON 字符串: QuickCommand[]，终端快捷命令 */
  quickCommands?: string | null
  archivedAt?: string | null
  repoDeletedAt?: string | null
  /** 最近一条未删除任务的创建时间；无任务时为项目创建时间。 */
  lastActivityAt?: string
  createdAt?: string
  updatedAt?: string
}

export type ProjectGitCapabilityReason =
  | 'NO_GIT'
  | 'NO_HEAD'
  | 'READY'
  | 'INVALID_REPOSITORY'

export interface ProjectGitCapability {
  isGitRepo: boolean
  worktreeReady: boolean
  reason: ProjectGitCapabilityReason
}

/** 创建任务；省略基础分支时快照父任务工作分支或项目默认值，null 用于本地模式。 */
export interface CreateTaskInput {
  /** Same-project parent; at most three levels including the root task. */
  parentTaskId?: string
  title: string
  description?: string
  priority?: number
  baseBranch?: string | null
}

/** Read-only status summary of a task and its non-deleted descendants. */
export interface TaskDisplayState {
  /** IN_PROGRESS first, then IN_REVIEW, otherwise the task's own status. */
  displayStatus?: TaskStatus
  /** Counts exclude the task itself and include children and grandchildren. */
  runningDescendantCount?: number
  reviewDescendantCount?: number
}

/** 任务 */
export interface Task extends TaskDisplayState {
  parentTaskId?: string | null
  /** Root first, immediate parent last; at most two IDs. */
  ancestorIds?: string[]
  subtaskCount?: number
  id: string
  projectId: string
  title: string
  /** 创建时选定的本地基础分支，供新建根工作区使用；历史任务可为空。 */
  baseBranch?: string | null
  /** Short, display-safe title for list/header hot paths. */
  titlePreview?: string
  description?: string
  /** Short preview of long task body/content when the full field is omitted. */
  contentPreview?: string
  /** True when one or more large text fields were truncated in this payload. */
  isTruncated?: boolean
  /** Persisted own status; use displayStatus for the task and its descendants. */
  status: TaskStatus
  /** 优先级 (对应 Prisma priority) */
  priority?: number
  /** 排序位置 (对应 Prisma position) */
  position?: number
  /** 关联的工作空间列表（API include 时返回） */
  workspaces?: Workspace[]
  /** 关联的 TeamRun（存在时表示团队模式） */
  teamRun?: TeamRun | null
  /** 任务所属项目（API include 时返回） */
  project?: Project
  createdAt?: string
  updatedAt?: string
}

export type TaskBodySource = 'description' | 'historical_title' | 'none'

/** Full task body loaded only on explicit demand. */
export interface TaskBody {
  taskId: string
  title: string
  titlePreview: string
  body: string
  bodySource: TaskBodySource
  prompt: string
  isTruncated: boolean
}

/** Workspace fields required by the task board list. */
export interface TaskBoardWorkspaceSummary {
  /** Omitted for the default WORKTREE kind. */
  workspaceKind?: WorkspaceKind
  branchName: string
}

/** Compact task read model used by the board list hot path. */
export interface TaskBoardItem extends TaskDisplayState {
  parentTaskId?: string | null
  /** Root first, immediate parent last; at most two IDs. */
  ancestorIds?: string[]
  subtaskCount?: number
  runningSubtaskCount?: number
  id: string
  projectId: string
  title: string
  /** Persisted own status; displayStatus drives board grouping and filtering. */
  status: TaskStatus
  /** 待审查任务按优先级降序排列。 */
  priority?: number
  preferredWorkspace?: TaskBoardWorkspaceSummary
  latestAgentType?: AgentType
  hasRunningSession?: true
  updatedAt: number
}

export interface TaskBoardResponse {
  /** All ancestor context outside the current page/filter; excluded from total. */
  parents?: TaskBoardItem[]
  data: TaskBoardItem[]
  total: number
  page: number
  limit: number
  totalPages: number
}

export interface TaskCleanupStatus {
  taskId: string
  status: 'PENDING' | 'RUNNING' | 'COMPLETED' | 'FAILED'
  lastError: string | null
  nextRetryAt: string | null
}

/** 工作空间 */
export interface Workspace {
  id: string
  taskId: string
  /** Parent workspace for TeamRun dedicated child workspaces. Null for root/main workspaces. */
  parentWorkspaceId?: string | null
  /** TeamRun member that owns this dedicated child workspace. Null for root/shared workspaces. */
  ownerMemberId?: string | null
  /** 分支名称 (对应 Prisma branchName) */
  branchName: string
  /** 基础分支，创建时记录，可通过项目设置修改根工作区的值 */
  baseBranch?: string | null
  /** worktree 路径 (对应 Prisma worktreePath) */
  worktreePath: string
  /** Workspace 存储模式 */
  workspaceKind: WorkspaceKind
  /** Agent/Editor/Terminal 使用的实际工作目录 */
  workingDir: string
  status: WorkspaceStatus
  /** AI 生成的 commit message（合并时使用） */
  commitMessage?: string | null
  /** Preview 代理目标（Agent Tower 服务器可访问的 http/https 地址） */
  previewTarget?: string | null
  /** 自动休眠时间 */
  hibernatedAt?: string | null
  /** 运行资源已清理，工作空间及会话记录仍保留用于历史查询。 */
  cleanedAt?: string | null
  /** 关联的会话列表（API include 时返回） */
  sessions?: Session[]
  createdAt?: string
  updatedAt?: string
}

export interface WorkspaceBaseBranchOption {
  id: string
  taskId: string
  taskTitle: string
  branchName: string
  baseBranch: string | null
}

export interface ProjectWorkspaceBranches {
  mainBranch: string
  branches: string[]
  workspaces: WorkspaceBaseBranchOption[]
}

export interface UpdateWorkspaceBaseBranchInput {
  baseBranch: string
  /** Reject saves based on a stale selection, including the legacy null fallback. */
  expectedBaseBranch: string | null
}

/** Read-only revalidation of a previously observed live Git conflict. */
export interface RefreshConflictContextInput {
  resolutionContextToken: string
}

export interface RefreshConflictContextResponse {
  resolutionContextToken: string
}

/** Opaque current owner identity for local conflict evidence filtering; conveys no authority. */
export interface ConflictRecoveryIdentityResponse {
  actor: string
}

export type WorkspaceBackgroundServiceDesiredState = 'RUNNING' | 'STOPPED'

export type WorkspaceBackgroundServiceRuntimeState =
  | 'STOPPED'
  | 'STARTING'
  | 'RUNNING'
  | 'STOPPING'
  | 'EXITED'
  | 'FAILED'

/** Workspace-owned long-running process definition and current runtime state. */
export interface WorkspaceBackgroundServiceDto {
  id: string
  workspaceId: string
  name: string
  command: string
  args: string[]
  relativeCwd: string
  desiredState: WorkspaceBackgroundServiceDesiredState
  runtimeState: WorkspaceBackgroundServiceRuntimeState
  runtimeInstanceId: string | null
  pid: number | null
  exitCode: number | null
  lastError: string | null
  startedAt: string | null
  stoppedAt: string | null
  createdAt: string
  updatedAt: string
}

export interface WorkspaceBackgroundServicesResponse {
  services: WorkspaceBackgroundServiceDto[]
}

export interface StartWorkspaceBackgroundServiceInput {
  command: string
  args?: string[]
  relativeCwd?: string
}

export interface WorkspaceBackgroundServiceLogEntry {
  seq: number
  timestamp: string
  data: string
}

export interface WorkspaceBackgroundServiceLogsResponse {
  serviceName: string
  runtimeState: WorkspaceBackgroundServiceRuntimeState
  /** Runtime generation that owns these log sequence numbers. */
  runtimeInstanceId: string | null
  entries: WorkspaceBackgroundServiceLogEntry[]
  oldestSeq: number
  nextSeq: number
  /** True when the requested generation or cursor no longer matches the current log buffer. */
  reset: boolean
  /** True when older entries were discarded or omitted and cannot be recovered with forward pagination. */
  truncated: boolean
  /** True when another forward page is immediately available. */
  hasMore: boolean
}

export interface WorkspaceBackgroundServiceInputResponse {
  serviceName: string
  accepted: true
  byteLength: number
}

/**
 * 客户端请求的预览入口偏好：
 * - `local`：浏览器可以直接连接 Agent Tower 主机上的独立网关端口
 * - `remote`：浏览器只能访问 Agent Tower 自身的地址（tunnel / HTTPS / 反向代理 / Docker）
 */
export type PreviewSessionMode = 'local' | 'remote'

/**
 * 实际使用的预览入口类型：
 * - `gateway`：独立端口上的根路径网关，预览页拥有独立 origin
 * - `same-origin`：与 Agent Tower 同源的 `/view/:workspaceId/` 路径代理，
 *   浏览器能打开 Agent Tower 就能打开预览
 */
export type PreviewEntryKind = 'gateway' | 'same-origin'

export interface PreviewStatus {
  configured: boolean
  ready: boolean
  target: string | null
  /** 同源路径代理入口（`/view/:workspaceId/`） */
  viewUrl: string | null
  error: string | null
}

export interface PreviewSession {
  id: string
  target: string
  mode: PreviewSessionMode
  kind: PreviewEntryKind
  viewUrl: string
  expiresAt: string
}

export interface OpenPreviewSessionInput {
  mode: PreviewSessionMode
  localHostname: string
}

/** 工作区审查/测试记录 */
export interface WorkspaceVerdict {
  id: string
  workspaceId: string
  teamRunId: string
  kind: WorkspaceVerdictKind
  verdict: WorkspaceVerdictValue
  reviewedSha: string
  reviewerMemberId?: string | null
  reason?: string | null
  sequence: number
  createdAt?: string
}

export type MergeReadinessBlockerSeverity = 'BLOCKING' | 'WARNING'

export type MergeReadinessBlockerCode =
  | 'WORKSPACE_NOT_ACTIVE'
  | 'WORKSPACE_ALREADY_MERGED'
  | 'WORKSPACE_ABANDONED'
  | 'WORKSPACE_HIBERNATED'
  | 'INVALID_WORKSPACE_STATE'
  | 'INVALID_PARENT_WORKSPACE'
  | 'INVALID_PARENT_WORKSPACE_STATE'
  | 'WORKSPACE_GIT_UNAVAILABLE'
  | 'MISSING_HEAD_SHA'
  | 'REVIEW_REQUIRED'
  | 'REVIEW_STALE'
  | 'SELF_REVIEW_FORBIDDEN'
  | 'OWNER_HAS_ACTIVE_INVOCATION'
  | 'WORKSPACE_HAS_ACTIVE_SERVICE'
  | 'PARENT_WORKSPACE_HAS_ACTIVE_SESSION'
  | 'WORKTREE_DIRTY'
  | 'REBASE_IN_PROGRESS'
  | 'MERGE_CONFLICT'
  | 'BRANCHES_DIVERGED'
  | 'BEHIND_MAIN'
  | 'GIT_STATUS_UNAVAILABLE'
  | 'PROJECT_MERGE_LOCKED'
  | 'TEAM_RUN_MERGE_INVOCATION_REQUIRED'
  | 'TEAM_RUN_MEMBER_CAPABILITY_REQUIRED'
  | 'FORBIDDEN'
  | 'UNKNOWN'
  | (string & {})

export interface MergeReadinessBlocker {
  code: MergeReadinessBlockerCode
  severity: MergeReadinessBlockerSeverity
  message: string
  details?: Record<string, unknown>
}

export interface MergeableWorkspaceMainWorkspace {
  id: string | null
  branchName: string | null
  status: WorkspaceStatus | string | null
  headSha?: string | null
  hasActiveWriteSession: boolean
}

export interface MergeableWorkspaceOwner {
  memberId: string
  name: string
  membershipStatus?: TeamMemberMembershipStatus | string
}

export interface MergeableWorkspaceGitInfo {
  clean: boolean | null
  aheadOfMain: number | null
  behindMain: number | null
  operation: GitOperationStatus['operation'] | null
  conflictedFiles: string[]
  hasUncommittedChanges: boolean | null
  uncommittedCount: number | null
  untrackedCount: number | null
  statusAvailable: boolean
}

export interface MergeableWorkspaceActivityInfo {
  ownerHasActiveInvocation: boolean
  parentHasActiveWriteSession: boolean
}

export interface MergeableWorkspaceVerdictSnapshot {
  id: string
  verdict: WorkspaceVerdictValue
  reviewedSha: string
  reviewerMemberId?: string | null
  reason?: string | null
  sequence: number
  createdAt?: string
  matchesHead: boolean
  isSelfReview: boolean
}

export interface MergeableWorkspaceItem {
  workspaceId: string
  owner: MergeableWorkspaceOwner
  status: WorkspaceStatus | string
  branchName: string
  baseBranch?: string | null
  parentWorkspaceId: string
  headSha: string | null
  git: MergeableWorkspaceGitInfo
  activity: MergeableWorkspaceActivityInfo
  latestReview?: MergeableWorkspaceVerdictSnapshot | null
  latestTest?: MergeableWorkspaceVerdictSnapshot | null
  mergeReady: boolean
  blockers: MergeReadinessBlocker[]
}

export interface MergeableWorkspacesResponse {
  teamRunId: string
  taskId: string
  projectId: string
  mainWorkspace: MergeableWorkspaceMainWorkspace
  generatedAt: string
  workspaces: MergeableWorkspaceItem[]
}

export interface MergeTeamRunMembersInput {
  workspaceIds?: string[]
  dryRun?: boolean
  stopOnConflict?: boolean
}

export type MergeTeamRunMemberResultStatus =
  | 'MERGED'
  | 'ALREADY_MERGED'
  | 'WOULD_MERGE'
  | 'SKIPPED'
  | 'CONFLICT'
  | 'FAILED'

export interface MergeTeamRunMemberResult {
  workspaceId: string
  ownerMemberId?: string | null
  status: MergeTeamRunMemberResultStatus
  code?: string
  message?: string
  sha?: string
  blockers?: MergeReadinessBlocker[]
  conflictedFiles?: string[]
  sourceBranch?: string
  targetBranch?: string
  sourceWorkspaceId?: string
  targetWorkspaceId?: string
}

export interface MergeTeamRunMembersSummary {
  requested: number
  considered: number
  merged: number
  alreadyMerged: number
  wouldMerge: number
  skipped: number
  conflicts: number
  failed: number
}

export interface MergeTeamRunMembersResponse {
  teamRunId: string
  taskId: string
  projectId: string
  mainWorkspaceId: string | null
  dryRun: boolean
  stopOnConflict: boolean
  requestedWorkspaceIds?: string[]
  summary: MergeTeamRunMembersSummary
  results: MergeTeamRunMemberResult[]
}

/** 会话 */
export interface Session {
  id: string
  workspaceId?: string | null
  conversationId?: string | null
  context?: SessionContext | string
  agentType: AgentType
  runtimeType?: RuntimeType
  externalSessionId?: string | null
  status: SessionStatus
  /** 会话用途 */
  purpose?: SessionPurpose
  /** 使用的 Provider ID */
  providerId?: string | null
  tokenUsage?: { totalTokens: number; modelContextWindow?: number } | null
  startedAt?: string
  endedAt?: string
}

/** 独立对话 */
export interface Conversation {
  id: string
  title: string
  directoryName: string
  workingDir: string
  sessionId: string
  agentType: AgentType
  runtimeType?: RuntimeType
  status: SessionStatus
  providerId?: string | null
  variant?: string | null
  tokenUsage?: { totalTokens: number; modelContextWindow?: number } | null
  deletedAt?: string | null
  lastActiveAt?: string
  createdAt?: string
  updatedAt?: string
}

export interface ConversationCreateInput {
  clientSubmissionId?: string;
  prompt: string
  providerId: string
  variant?: string
  attachmentIds?: string[]
}

export interface ConversationMessageInput {
  clientSubmissionId?: string;
  message: string
  providerId?: string
  attachmentIds?: string[]
}

/** 团队成员预设 */
export interface MemberPreset {
  id: string
  name: string
  aliases: string[]
  providerId: string
  rolePrompt: string
  capabilities: TeamMemberCapabilities
  workspacePolicy: WorkspacePolicy
  triggerPolicy: TeamMemberTriggerPolicy
  sessionPolicy: TeamMemberSessionPolicy
  queueManagementPolicy: TeamMemberQueueManagementPolicy
  avatar?: string | null
  createdAt?: string
  updatedAt?: string
}

/** 团队模板 */
export interface TeamTemplate {
  id: string
  name: string
  heartbeatTimeoutMinutes: number
  members?: TeamTemplateMember[]
  createdAt?: string
  updatedAt?: string
}

/** 团队模板成员 */
export interface TeamTemplateMember {
  id: string
  teamTemplateId: string
  memberPresetId: string
  position: number
  memberPreset?: MemberPreset
}

/** Task 关联的一次团队协作运行 */
export interface TeamRun {
  id: string
  taskId: string
  heartbeatTimeoutMinutes: number
  /** Root workspace used as TeamRun main workspace for shared/none members and child workspace parent. */
  mainWorkspaceId?: string | null
  mode: TeamRunMode
  reviewReason?: TeamRunReviewReason | null
  task?: Task
  members?: TeamMember[]
  messages?: RoomMessage[]
  workRequests?: WorkRequest[]
  invocations?: AgentInvocation[]
  createdAt?: string
  updatedAt?: string
}

/** TeamRun 内的团队成员实例 */
export interface TeamMember {
  id: string
  teamRunId: string
  presetId?: string | null
  name: string
  aliases: string[]
  providerId: string
  rolePrompt: string
  capabilities: TeamMemberCapabilities
  workspacePolicy: WorkspacePolicy
  triggerPolicy: TeamMemberTriggerPolicy
  sessionPolicy: TeamMemberSessionPolicy
  queueManagementPolicy: TeamMemberQueueManagementPolicy
  membershipStatus: TeamMemberMembershipStatus
  avatar?: string | null
  status: TeamMemberStatus
  createdAt?: string
  updatedAt?: string
}

/** TeamRun 房间消息 */
export interface RoomMessage {
  userDelivery?: { operationId: string; clientSubmissionId: string; revision: number; sentMode: 'ORIGINAL' | 'TRANSLATED'; actualSentText: string | null; isTruncated: boolean };
  id: string
  teamRunId: string
  senderType: RoomMessageSenderType
  senderId?: string | null
  senderInvocationId?: string | null
  kind: RoomMessageKind
  visibility: RoomMessageVisibility
  content: string
  contentPreview?: string
  contentMode?: RoomMessageContentMode
  /** 当前响应未包含全文时，是否可通过详情接口获取完整 content */
  fullContentAvailable?: boolean
  isTruncated?: boolean
  mentions: StructuredMention[]
  recipientMemberIds?: string[] | null
  participantMemberIds?: string[] | null
  participants?: RoomMessageParticipant[]
  workRequestIds?: string[] | null
  artifactRefs?: string[] | null
  attachmentIds?: string[] | null
  createdAt?: string
}

/** 私聊消息参与者 */
export interface RoomMessageParticipant {
  id: string
  teamRunId: string
  roomMessageId: string
  memberId: string
  role: RoomMessageParticipantRole
  createdAt?: string
}

/** 指向团队成员的一次工作请求 */
export interface WorkRequest {
  id: string
  teamRunId: string
  requesterMemberId?: string | null
  requesterType: WorkRequestRequesterType
  targetMemberId: string
  targetKind?: WorkRequestTargetKind | null
  targetPurpose?: WorkRequestTargetPurpose | null
  targetSourceWorkspaceId?: string | null
  targetSourceMemberId?: string | null
  targetHeadSha?: string | null
  targetBranchName?: string | null
  targetPlanItemId?: string | null
  triggerMessageId: string
  instruction: string
  instructionPreview?: string
  isTruncated?: boolean
  ifBusy: IfBusyPolicy
  cancelQueued: boolean
  status: WorkRequestStatus
  startAttemptCount: number
  lastStartError?: string | null
  nextStartRetryAt?: string | null
  createdAt?: string
  updatedAt?: string
}

/** 工作请求触发的一次 Agent 调用 */
export interface AgentInvocation {
  id: string
  teamRunId: string
  workRequestId: string
  memberId: string
  workspaceId?: string | null
  sessionId?: string | null
  targetKind?: WorkRequestTargetKind | null
  targetPurpose?: WorkRequestTargetPurpose | null
  targetSourceWorkspaceId?: string | null
  targetSourceMemberId?: string | null
  targetHeadSha?: string | null
  targetBranchName?: string | null
  targetPlanItemId?: string | null
  targetSyncStatus?: AgentInvocationTargetSyncStatus | null
  targetSyncError?: string | null
  targetExecutionBranch?: string | null
  targetPort?: number | null
  targetVitePort?: number | null
  targetE2EPort?: number | null
  status: AgentInvocationStatus
  roomReplyReminderCount: number
  nextRoomReplyReminderAt?: string | null
  lastHeartbeatAt?: string | null
  firstNudgeAt?: string | null
  dispatchRevokedAt?: string | null
  createdAt?: string
  updatedAt?: string
}

// ============ Agent Todo 类型 ============

/** Agent 生成的 Todo 项 */
export interface TodoItem {
  content: string
  status: string
  priority?: string | null
}

// ============ Git 操作类型 ============

/** 冲突操作类型 */
export enum ConflictOp {
  REBASE = 'REBASE',
  MERGE = 'MERGE',
}

/** Details accompanying ETIMEDOUT on a workspace merge. Never include command arguments or commit messages. */
export interface WorkspaceMergeTimeout {
  command: string
  timeoutMs: number
  /** The commit is known to exist, but a later step could not be confirmed. */
  committedSha?: string
}

/** Git 操作状态 */
export interface GitOperationStatus {
  /** Server-issued capability for rebuilding system conflict instructions; never translate it. */
  resolutionContextToken?: string
  /** 当前操作类型 */
  operation: 'idle' | 'rebase' | 'merge'
  /** 冲突文件列表 */
  conflictedFiles: string[]
  /** 冲突操作类型（仅在有冲突时有值） */
  conflictOp: ConflictOp | null
  /** 领先基础分支的提交数 */
  ahead: number
  /** 落后基础分支的提交数 */
  behind: number
  /** 是否有未提交的变更（tracked 文件） */
  hasUncommittedChanges: boolean
  /** 未提交变更的文件数 */
  uncommittedCount: number
  /** 未跟踪文件数 */
  untrackedCount: number
}

/**
 * `GET /git/diff`: one file's diff, exactly one of a text diff, a binary
 * file, or a file above the size limit. `token` is the version of the file
 * the answer belongs to (the same token as in the change list when the file
 * did not change since). Sizes are in bytes; null for a side that does not
 * exist.
 */
export type GitFileDiffResponse =
  | { kind: 'text'; token: string; diff: string }
  | { kind: 'binary'; token: string; oldSize: number | null; newSize: number | null }
  | {
    kind: 'too_large'
    token: string
    oldSize: number | null
    newSize: number | null
    /** The per-side limit this answer applied. */
    limit: number
    /** True when `force=1` ("load anyway") can show the file. */
    canForce: boolean
  }

// ============ 辅助类型 ============

/** 代理可用性检查结果 */
export interface AgentAvailability {
  available: boolean
  version?: string
  error?: string
}

/** 执行器配置 */
export interface ExecutorConfig {
  workingDir: string
  prompt: string
  env?: Record<string, string>
}

// ============ Agent CLI 环境引导 ============

export type AgentCliToolId = 'codex' | 'claude-code' | 'cursor-agent' | 'gemini-cli'

export type AgentCliPlatform = 'darwin' | 'linux' | 'win32'

export type AgentCliInstallKind = 'downloaded-script' | 'detect-only'

export interface AgentCliOfficialSource {
  label: string
  url: string
}

export interface AgentCliCommandSpec {
  command: string
  args: string[]
  timeoutMs: number
  versionPattern?: string
}

export interface AgentCliInterpreterSpec {
  command: string
  args: string[]
}

export interface AgentCliDownloadedScriptInstallSpec {
  downloadUrl: string
  allowedRedirectHosts: string[]
  allowedExactPaths: string[]
  allowedPathPrefixes: string[]
  scriptExtension: string
  interpreter: AgentCliInterpreterSpec
  fixedArgs: string[]
  env?: Record<string, string>
  maxBytes: number
  riskNotes: string[]
  verifyCommand: AgentCliCommandSpec
}

export interface AgentCliDownloadedScriptInstall {
  kind: 'downloaded-script'
  platforms: Partial<Record<AgentCliPlatform, AgentCliDownloadedScriptInstallSpec>>
}

export interface AgentCliDetectOnlyInstall {
  kind: 'detect-only'
  reason: string
}

export type AgentCliInstallPlan =
  | AgentCliDownloadedScriptInstall
  | AgentCliDetectOnlyInstall

export interface AgentCliInstallManifestItem {
  id: AgentCliToolId
  displayName: string
  description?: string
  legacy: boolean
  officialSources: AgentCliOfficialSource[]
  supportedPlatforms: AgentCliPlatform[]
  install: AgentCliInstallPlan
  detectionCommands: AgentCliCommandSpec[]
  versionCommand?: AgentCliCommandSpec
  authCommand?: AgentCliCommandSpec
  lastVerifiedAt: string
}

export type AgentCliPublicDownloadedScriptInstall =
  Omit<AgentCliDownloadedScriptInstall, 'platforms'> & {
    platforms: Partial<Record<AgentCliPlatform, Omit<AgentCliDownloadedScriptInstallSpec, 'verifyCommand'>>>
  }

export type AgentCliPublicInstallPlan =
  | AgentCliPublicDownloadedScriptInstall
  | AgentCliDetectOnlyInstall

export interface AgentCliPublicInstallManifestItem
  extends Omit<AgentCliInstallManifestItem, 'install'> {
  install: AgentCliPublicInstallPlan
}

export type AgentCliInstallStatus =
  | 'unknown'
  | 'installed'
  | 'missing'
  | 'unsupported'
  | 'legacy_detected'
  | 'error'

export type AgentCliVersionStatus = 'unknown' | 'detected' | 'unavailable' | 'error'

export type AgentCliAuthStatus =
  | 'unknown'
  | 'detected'
  | 'not_detected'
  | 'needs_interactive_login'
  | 'error'

export interface AgentCliToolStatus {
  toolId: AgentCliToolId
  installStatus: AgentCliInstallStatus
  versionStatus: AgentCliVersionStatus
  version: string | null
  authStatus: AgentCliAuthStatus
  checkedAt: string | null
  stale: boolean
  errorCode?: string
}

export interface AgentCliEnvironmentStatus {
  tools: AgentCliToolStatus[]
  checkedAt: string | null
  stale: boolean
}

export type AgentCliInstallPreviewStatus = 'ready' | 'expired' | 'consumed'

export interface AgentCliRedirectStep {
  url: string
  host: string
  path: string
  statusCode: number
}

export interface AgentCliInstallPreview {
  id: string
  toolId: AgentCliToolId
  platform: AgentCliPlatform
  status: AgentCliInstallPreviewStatus
  finalUrl: string
  redirectChain: AgentCliRedirectStep[]
  sizeBytes: number
  sha256: string
  interpreter: AgentCliInterpreterSpec
  fixedArgs: string[]
  env?: Record<string, string>
  riskNotes: string[]
  createdAt: string
  expiresAt: string
}

export type AgentCliInstallTaskStatus =
  | 'running'
  | 'verifying'
  | 'succeeded'
  | 'failed'
  | 'cancelling'
  | 'cancelled'

export interface AgentCliInstallTask {
  id: string
  toolId: AgentCliToolId
  previewId: string
  status: AgentCliInstallTaskStatus
  createdAt: string
  startedAt: string | null
  finishedAt: string | null
  exitCode: number | null
  signal: string | null
  errorCode?: string
  errorMessage?: string
}

export interface AgentCliCreateInstallTaskResponse {
  reused: boolean
  task: AgentCliInstallTask
}

export type AgentCliInstallLogSource = 'stdout' | 'stderr' | 'system'

export interface AgentCliInstallLogEntry {
  seq: number
  timestamp: string
  source: AgentCliInstallLogSource
  data: string
}

export interface AgentCliInstallLogResponse {
  taskId: string
  entries: AgentCliInstallLogEntry[]
  nextSeq: number
  truncated: boolean
}

// ============ 附件类型 ============

/** 附件 */
export interface Attachment {
  id: string
  originalName: string
  mimeType: string
  sizeBytes: number
  /** HTTP 访问路径: /attachments/:id/file */
  url: string
  /** 磁盘绝对路径，用于传给 agent */
  storagePath: string
  createdAt?: string
}

// ============ 通知类型 ============

/** 应用支持的语言 */
export type AppLocale = 'zh-CN' | 'en'

/** 全局应用设置 */
export interface AppSettings {
  id: string
  locale: AppLocale | null
  commitMessageProviderId: string | null
  commitMessagePrompt: string | null
  /** Wake a session automatically once the usage limit that stopped its turn has reset (default on). */
  autoResumeAfterUsageLimit: boolean
}

/** 访问密码公开状态 */
export interface AccessAuthPublicStatus {
  enabled: boolean
  authenticated: boolean
}

/** 访问密码设置（不包含密码 hash） */
export interface AccessAuthSafeSettings {
  enabled: boolean
  passwordConfigured: boolean
  passwordUpdatedAt: string | null
}

/** 更新访问密码设置 */
export interface UpdateAccessAuthSettingsInput {
  enabled?: boolean
  currentPassword?: string
  newPassword?: string
}

/** 第三方通知渠道 */
export type ThirdPartyChannel = 'none' | 'feishu'

/** 通知事件类型 */
export type NotificationEventType = 'task_in_review' | 'task_failed'

/** 通知配置 */
export interface NotificationSettings {
  id: string
  osNotificationEnabled: boolean
  thirdPartyChannel: ThirdPartyChannel
  feishuWebhookUrl: string | null
  thirdPartyBaseUrl: string | null
  taskInReviewTitleTemplate: string
  taskInReviewBodyTemplate: string
}

// ============ MCP 配置 ============

export type McpConfigRuntimeMode = 'desktop-packaged' | 'workspace'

export interface McpConfigResponse {
  serverName: string
  runtimeMode: McpConfigRuntimeMode
  command: string
  args: string[]
  env: Record<string, string>
  config: {
    mcpServers: Record<string, {
      command: string
      args: string[]
      env?: Record<string, string>
    }>
  }
  configJson: string
}
