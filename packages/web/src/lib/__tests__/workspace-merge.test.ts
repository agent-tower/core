import { describe, expect, it } from 'vitest'
import type { WorkspaceBackgroundServiceDto } from '@agent-tower/shared'
import { ApiError } from '@/lib/api-client'
import { translateForLocale } from '@/lib/i18n'
import {
  getWorkspaceMergeErrorMessage,
  isMergeBlockingWorkspaceService,
  isWorkspaceServiceMergeError,
} from '@/lib/workspace-merge'

function service(
  runtimeState: WorkspaceBackgroundServiceDto['runtimeState'],
  runtimeInstanceId: string | null = null,
): WorkspaceBackgroundServiceDto {
  return {
    id: 'service-1',
    workspaceId: 'workspace-1',
    name: 'web',
    command: 'pnpm',
    args: ['dev'],
    relativeCwd: '.',
    desiredState: 'RUNNING',
    runtimeState,
    runtimeInstanceId,
    pid: null,
    exitCode: null,
    lastError: null,
    startedAt: null,
    stoppedAt: null,
    createdAt: '2026-08-07T00:00:00.000Z',
    updatedAt: '2026-08-07T00:00:00.000Z',
  }
}

describe('workspace merge background service state', () => {
  it.each(['STARTING', 'RUNNING', 'STOPPING'] as const)(
    'treats %s services as merge blocking',
    (runtimeState) => {
      expect(isMergeBlockingWorkspaceService(service(runtimeState))).toBe(true)
    },
  )

  it('treats a retained runtime identity as merge blocking', () => {
    expect(isMergeBlockingWorkspaceService(service('FAILED', 'runtime-still-owned'))).toBe(true)
    expect(isMergeBlockingWorkspaceService(service('FAILED'))).toBe(false)
  })

  it('recognizes only the structured active-service merge error', () => {
    expect(isWorkspaceServiceMergeError(new ApiError(409, 'blocked', {
      code: 'WORKSPACE_HAS_ACTIVE_SERVICE',
    }))).toBe(true)
    expect(isWorkspaceServiceMergeError(new ApiError(409, 'conflict', {
      code: 'MERGE_CONFLICT',
    }))).toBe(false)
  })

  it('distinguishes a known commit from a timeout with an unknown outcome', () => {
    const error = new ApiError(400, 'timed out', {
      code: 'ETIMEDOUT',
      mergeTimeout: { command: 'update-ref', timeoutMs: 300_000, committedSha: 'ab12cd34ef569876' },
    })
    const zh = getWorkspaceMergeErrorMessage(error, (key, values) => translateForLocale('zh-CN', key, values))
    const en = getWorkspaceMergeErrorMessage(error, (key, values) => translateForLocale('en', key, values))
    expect(zh).toContain('提交 ab12cd34ef56 已创建')
    expect(en).toContain('git update-ref timed out after 300 seconds')
    expect(getWorkspaceMergeErrorMessage(new ApiError(400, 'timed out', { code: 'ETIMEDOUT' }), () => 'wrong')).toBeNull()
  })
})
