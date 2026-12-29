import { useIsMutating, useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import type { Workspace, GitOperationStatus, WorkspaceKind, ProjectWorkspaceBranches, UpdateWorkspaceBaseBranchInput } from '@agent-tower/shared'
import { apiClient } from '../lib/api-client'
import { getWorkspaceGitSubscriptions, gitRestRefetchOptions } from '../lib/socket/workspace-git-subscriptions'
import { queryKeys } from './query-keys'

// ============ Queries ============

export function useProjectWorkspaceBranches(projectId: string) {
  return useQuery({
    queryKey: queryKeys.workspaces.projectBranches(projectId),
    queryFn: () => apiClient.get<ProjectWorkspaceBranches>(`/projects/${projectId}/workspace-branches`),
    enabled: !!projectId,
    staleTime: 0,
  })
}

export function useUpdateWorkspaceBaseBranch() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ id, ...input }: UpdateWorkspaceBaseBranchInput & { id: string }) =>
      apiClient.patch<{ id: string; baseBranch: string }>(`/workspaces/${id}/base-branch`, input),
    onSettled: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.workspaces.all }),
        queryClient.invalidateQueries({ queryKey: queryKeys.tasks.all }),
        queryClient.invalidateQueries({ queryKey: queryKeys.git.all }),
      ])
    },
  })
}

/** 获取某个 task 下的所有 workspaces */
export function useWorkspaces(taskId: string) {
  return useQuery({
    queryKey: queryKeys.workspaces.list(taskId),
    queryFn: () => apiClient.get<Workspace[]>(`/tasks/${taskId}/workspaces`),
    enabled: !!taskId,
  })
}

/** 获取单个 workspace 详情（含 sessions） */
export function useWorkspace(id: string) {
  return useQuery({
    queryKey: queryKeys.workspaces.detail(id),
    queryFn: () => apiClient.get<Workspace>(`/workspaces/${id}`),
    enabled: !!id,
  })
}

/** 获取 workspace 的 diff */
export function useWorkspaceDiff(id: string) {
  return useQuery({
    queryKey: queryKeys.workspaces.diff(id),
    queryFn: () => apiClient.get<{ diff: string }>(`/workspaces/${id}/diff`),
    enabled: !!id,
  })
}

// ============ Mutations ============

/** 创建 workspace */
export function useCreateWorkspace(taskId: string) {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: (data: { clientSubmissionId?: string; branchName?: string; workspaceKind?: WorkspaceKind }) =>
      apiClient.post<Workspace>(`/tasks/${taskId}/workspaces`, data),
    onSuccess: () => {
      // 创建 workspace 会同时影响 task 状态，所以两者都需要 invalidate
      queryClient.invalidateQueries({ queryKey: queryKeys.workspaces.list(taskId) })
      queryClient.invalidateQueries({ queryKey: queryKeys.tasks.all })
    },
  })
}

/** 合并 workspace */
export function useMergeWorkspace(workspaceId: string) {
  const queryClient = useQueryClient()
  const mutationKey = queryKeys.workspaces.merge(workspaceId)
  const isPending = useIsMutating({ mutationKey }) > 0

  const mutation = useMutation({
    mutationKey,
    retry: false,
    mutationFn: ({ commitMessage, stopActiveServices }: {
      commitMessage?: string
      stopActiveServices?: boolean
    }) => apiClient.post<{ success: boolean; sha: string }>(`/workspaces/${workspaceId}/merge`, {
      commitMessage,
      stopActiveServices,
    }),
    onSettled: () => {
      // A timed-out hook or a dropped response can still leave a commit on the target.
      queryClient.invalidateQueries({ queryKey: queryKeys.workspaces.all })
      queryClient.invalidateQueries({ queryKey: queryKeys.tasks.all })
      queryClient.invalidateQueries({ queryKey: queryKeys.git.all })
      queryClient.invalidateQueries({ queryKey: queryKeys.workspaceServices.all })
    },
  })

  // The summary and review panels may both be mounted. Check synchronously as
  // well as rendering the shared pending state to cover clicks before a render.
  const mutate: typeof mutation.mutate = (...args) => {
    if (!queryClient.isMutating({ mutationKey })) mutation.mutate(...args)
  }
  return { mutate, isPending }
}

/** 归档 workspace */
export function useArchiveWorkspace() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: (id: string) =>
      apiClient.post<void>(`/workspaces/${id}/archive`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.workspaces.all })
    },
  })
}

/** 删除 workspace */
export function useDeleteWorkspace() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: (id: string) =>
      apiClient.delete<void>(`/workspaces/${id}`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.workspaces.all })
      queryClient.invalidateQueries({ queryKey: queryKeys.tasks.all })
    },
  })
}

/** 唤醒休眠的 workspace */
export function useReactivateWorkspace() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: (id: string) =>
      apiClient.post<Workspace>(`/workspaces/${id}/reactivate`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.workspaces.all })
      queryClient.invalidateQueries({ queryKey: queryKeys.tasks.all })
    },
  })
}

/** 在 IDE 中打开 workspace */
export function useOpenInEditor() {
  return useMutation({
    mutationFn: ({ workspaceId, editorType }: { workspaceId: string; editorType?: string }) =>
      apiClient.post<{ success: boolean }>(`/workspaces/${workspaceId}/open-editor`, { editorType }),
  })
}

// ============ Git Operations ============

/**
 * The workspace's git operation status. Loads once over REST; while the workspace's git
 * subscription is live, pushes keep it current, otherwise it refetches on window focus and
 * reconnect. It never polls.
 */
export function useGitStatus(workspaceId: string, options: { enabled?: boolean } = {}) {
  const subscriptions = getWorkspaceGitSubscriptions(useQueryClient())

  return useQuery({
    queryKey: queryKeys.workspaces.gitStatus(workspaceId),
    queryFn: () => apiClient.get<GitOperationStatus>(`/workspaces/${workspaceId}/git-status`),
    enabled: !!workspaceId && (options.enabled ?? true),
    ...gitRestRefetchOptions(() => subscriptions.coversWorkspace(workspaceId)),
  })
}

/** Rebase workspace 分支到最新基础分支 */
export function useRebaseWorkspace() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: (id: string) =>
      apiClient.post<{ success: boolean }>(`/workspaces/${id}/rebase`),
    onSuccess: (_data, id) => {
      queryClient.invalidateQueries({ queryKey: queryKeys.workspaces.gitStatus(id) })
      queryClient.invalidateQueries({ queryKey: queryKeys.git.all })
    },
    onError: (_error, id) => {
      queryClient.invalidateQueries({ queryKey: queryKeys.workspaces.gitStatus(id) })
      queryClient.invalidateQueries({ queryKey: queryKeys.git.all })
    },
  })
}

/** 中止当前 Git 操作 */
export function useAbortOperation() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: (id: string) =>
      apiClient.post<{ success: boolean }>(`/workspaces/${id}/abort-operation`),
    onSuccess: (_data, id) => {
      queryClient.invalidateQueries({ queryKey: queryKeys.workspaces.gitStatus(id) })
      queryClient.invalidateQueries({ queryKey: queryKeys.git.all })
    },
  })
}
