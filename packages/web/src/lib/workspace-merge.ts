import { ConflictOp, type WorkspaceBackgroundServiceDto, type WorkspaceMergeTimeout } from '@agent-tower/shared'
import { ApiError } from './api-client'
import type { useI18n } from './i18n'

const MERGE_BLOCKING_SERVICE_STATES = new Set(['STARTING', 'RUNNING', 'STOPPING'])

export function isMergeBlockingWorkspaceService(service: WorkspaceBackgroundServiceDto) {
  return MERGE_BLOCKING_SERVICE_STATES.has(service.runtimeState)
    || service.runtimeInstanceId !== null
}

export function isWorkspaceServiceMergeError(error: unknown) {
  return error instanceof ApiError
    && error.status === 409
    && error.details.code === 'WORKSPACE_HAS_ACTIVE_SERVICE'
}

export function getWorkspaceMergeErrorMessage(error: unknown, t: ReturnType<typeof useI18n>['t']) {
  if (isWorkspaceServiceMergeError(error)) return t('后台服务仍在运行，请确认停止服务后再提交。')
  if (!(error instanceof ApiError) || error.details.code !== 'ETIMEDOUT') return null
  const timeout = error.details.mergeTimeout as Partial<WorkspaceMergeTimeout> | undefined
  if (typeof timeout?.command !== 'string' || typeof timeout.timeoutMs !== 'number') return null
  const values = { command: timeout.command, seconds: timeout.timeoutMs / 1000 }
  return typeof timeout.committedSha === 'string'
    ? t('提交 {sha} 已创建，但 git {command} 在 {seconds} 秒后超时。请检查分支和工作区状态，避免重复合并。', {
        ...values, sha: timeout.committedSha.slice(0, 12),
      })
    : t('git {command} 在 {seconds} 秒后超时。请先检查目标分支的提交记录和暂存区，再决定是否重试。', values)
}

export interface ConflictDetails {
  resolutionContextToken?: string
  conflictOp: ConflictOp
  conflictedFiles: string[]
  mergeAborted?: boolean
  mergeStrategy?: 'squash' | 'no_ff'
  sourceBranch?: string
  targetBranch?: string
  sourceWorktreePath?: string
  targetWorktreePath?: string
  sourceWorkspaceId?: string
  targetWorkspaceId?: string
}

function getOptionalString(details: Record<string, unknown>, key: string): string | undefined {
  const value = details[key]
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

export function getConflictDetails(error: unknown): ConflictDetails | undefined {
  if (!(error instanceof ApiError) || error.status !== 409) return undefined

  const details = error.details
  if (details.code !== 'MERGE_CONFLICT') return undefined
  if (details.conflictOp !== ConflictOp.REBASE && details.conflictOp !== ConflictOp.MERGE) return undefined
  if (!Array.isArray(details.conflictedFiles)) return undefined
  if (!details.conflictedFiles.every((file): file is string => typeof file === 'string')) return undefined

  const mergeStrategy = details.mergeStrategy === 'squash' || details.mergeStrategy === 'no_ff'
    ? details.mergeStrategy
    : undefined

  return {
    conflictOp: details.conflictOp,
    conflictedFiles: details.conflictedFiles,
    mergeAborted: typeof details.mergeAborted === 'boolean' ? details.mergeAborted : undefined,
    mergeStrategy,
    sourceBranch: getOptionalString(details, 'sourceBranch'),
    targetBranch: getOptionalString(details, 'targetBranch'),
    sourceWorktreePath: getOptionalString(details, 'sourceWorktreePath'),
    targetWorktreePath: getOptionalString(details, 'targetWorktreePath'),
    sourceWorkspaceId: getOptionalString(details, 'sourceWorkspaceId'),
    targetWorkspaceId: getOptionalString(details, 'targetWorkspaceId'),
    resolutionContextToken: getOptionalString(details, 'resolutionContextToken'),
  }
}

export function getGitOperationError(
  error: unknown,
  t: ReturnType<typeof useI18n>['t'],
  fallback: string,
): ConflictDetails | string {
  return getConflictDetails(error)
    ?? getWorkspaceMergeErrorMessage(error, t)
    ?? (error instanceof Error ? error.message : fallback)
}
