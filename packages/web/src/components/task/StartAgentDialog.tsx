import { taskStartSubmission } from '@/hooks/task-start-submission'
import { useState, useEffect, useMemo } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useCreateWorkspace } from '@/hooks/use-workspaces'
import { useStartSession } from '@/hooks/use-sessions'
import { getProviderStartIssue } from '@/components/provider/provider-draft'
import { EXECUTION_PERMISSION_LABELS } from '@/components/provider/ExecutionPermissionSelector'
import { useProviders } from '@/hooks/use-providers'
import { isProviderEnabled, providerChoiceLabel } from '@/lib/provider-selection'
import { useRefreshProjectGitCapability } from '@/hooks/use-projects'
import { queryKeys } from '@/hooks/query-keys'
import { Modal } from '@/components/ui/modal'
import { Button } from '@/components/ui/button'
import { Select } from '@/components/ui/select'
import { Tooltip } from '@/components/ui/tooltip'
import { AgentLogo } from '@/components/agent'
import { useI18n } from '@/lib/i18n'
import { WorkspaceKind, type ProjectGitCapability } from '@agent-tower/shared'

interface StartAgentDialogProps {
  isOpen: boolean
  onClose: () => void
  onStarted?: () => void
  taskId: string
  projectId: string
  taskTitle: string
  taskDescription: string
  taskPrompt?: string
  projectIsGitRepo?: boolean
  projectWorktreeReady?: boolean
  projectGitReason?: string
}

type StartStep = 'idle' | 'creating-workspace' | 'creating-session' | 'starting-session'
type WorkspaceMode = WorkspaceKind.WORKTREE | WorkspaceKind.MAIN_DIRECTORY

export function StartAgentDialog({
  isOpen,
  onClose,
  onStarted,
  taskId,
  projectId,
  taskTitle,
  taskDescription,
  taskPrompt,
  projectIsGitRepo = true,
  projectWorktreeReady = true,
  projectGitReason,
}: StartAgentDialogProps) {
  const { t } = useI18n()
  const [selectedProviderId, setSelectedProviderId] = useState<string>('')
  const [prompt, setPrompt] = useState('')
  const [workspaceMode, setWorkspaceMode] = useState<WorkspaceMode>(WorkspaceKind.WORKTREE)
  const [detectedCapability, setDetectedCapability] = useState<ProjectGitCapability | null>(null)
  const [step, setStep] = useState<StartStep>('idle')
  const [error, setError] = useState<string | null>(null)

  const queryClient = useQueryClient()
  const createWorkspace = useCreateWorkspace(taskId)
  const startSession = useStartSession()
  const refreshProjectGitCapability = useRefreshProjectGitCapability()
  const { data: allProviders, isLoading } = useProviders()
  const providersData = useMemo(() => allProviders?.filter(isProviderEnabled), [allProviders])
  const effectiveIsGitRepo = detectedCapability?.isGitRepo ?? projectIsGitRepo
  const effectiveWorktreeReady = detectedCapability?.worktreeReady ?? projectWorktreeReady
  const effectiveGitReason = detectedCapability?.reason ?? projectGitReason
  const projectSupportsWorktree = effectiveIsGitRepo !== false && effectiveWorktreeReady !== false

  // Preserve a selected Provider when a capability refresh makes it unavailable.
  useEffect(() => {
    if (!isOpen || !providersData) return
    const available = providersData.find(p => !getProviderStartIssue(p))
    setSelectedProviderId(current => current && providersData.some(p => p.provider.id === current)
      ? current
      : available?.provider.id ?? '')
  }, [isOpen, providersData])

  // 打开时用任务信息预填 prompt
  useEffect(() => {
    if (isOpen) {
      const parts = [taskTitle]
      if (taskDescription) parts.push(taskDescription)
      setPrompt(taskPrompt?.trim() || parts.join('\n\n'))
      setDetectedCapability(null)
      setWorkspaceMode(projectIsGitRepo !== false && projectWorktreeReady !== false ? WorkspaceKind.WORKTREE : WorkspaceKind.MAIN_DIRECTORY)
      setStep('idle')
      setError(null)
    }
  }, [isOpen, projectIsGitRepo, projectWorktreeReady, taskId, taskTitle, taskDescription, taskPrompt])

  useEffect(() => {
    if (!projectSupportsWorktree) {
      setWorkspaceMode(WorkspaceKind.MAIN_DIRECTORY)
    }
  }, [projectSupportsWorktree])

  const handleRefreshGitCapability = async () => {
    if (!projectId || refreshProjectGitCapability.isPending) return
    const capability = await refreshProjectGitCapability.mutateAsync({ id: projectId })
    setDetectedCapability(capability)
    if (capability.worktreeReady) {
      setWorkspaceMode(WorkspaceKind.WORKTREE)
    }
  }

  const isStarting = step !== 'idle'

  const handleStart = async () => {
    if (!selectedProviderId || !prompt.trim()) return
    const selected = providersData?.find(item => item.provider.id === selectedProviderId)
    if (!selected || getProviderStartIssue(selected)) return

    setError(null)

    try {
      await taskStartSubmission(taskId, { providerId: selectedProviderId, prompt: prompt.trim(), workspaceKind: projectSupportsWorktree ? workspaceMode : WorkspaceKind.MAIN_DIRECTORY }, {
        createWorkspace: clientSubmissionId => createWorkspace.mutateAsync({ clientSubmissionId, workspaceKind: projectSupportsWorktree ? workspaceMode : WorkspaceKind.MAIN_DIRECTORY }),
        startSession: id => startSession.mutateAsync(id),
        onStep: setStep,
      })

      // 成功，invalidate workspaces 使 TaskDetail 发现新 session
      await queryClient.invalidateQueries({ queryKey: queryKeys.workspaces.list(taskId) })

      // 关闭对话框
      setStep('idle')
      onStarted?.()
      onClose()
    } catch (err) {
      setStep('idle')
      setError(err instanceof Error ? err.message : t('启动失败，请重试'))
    }
  }

  const stepLabel: Record<StartStep, string> = {
    idle: t('启动'),
    'creating-workspace': t('创建工作空间...'),
    'creating-session': t('创建会话...'),
    'starting-session': t('启动 Agent...'),
  }
  const providerOptions = (providersData ?? []).map(item => {
    const provider = item.provider
    const issue = getProviderStartIssue(item)
    const isAvailable = !issue
    const permission = provider.executionPermission
      ? t('Required permission: {mode}', { mode: t(EXECUTION_PERMISSION_LABELS[provider.executionPermission]) })
      : undefined
    return {
      value: provider.id,
      label: providerChoiceLabel(provider) + (isAvailable ? '' : t(' (不可用)')),
      description: [permission, issue && t(issue)].filter(Boolean).join(' · '),
      icon: <AgentLogo agentType={provider.agentType} className="size-4" />,
      disabled: !isAvailable,
    }
  })
  const selectedProvider = providersData?.find(item => item.provider.id === selectedProviderId)
  const blockedPermission = selectedProvider ? getProviderStartIssue(selectedProvider) : undefined
  const allProvidersBlocked = !!providersData?.length && providersData.every(item => !!getProviderStartIssue(item))
  const noProviders = !isLoading && !providersData?.length
  const worktreeModeHint = t('工作树隔离改动，支持 TeamRun、Merge、Rebase 和冲突解决。')
  const mainDirectoryModeHint = t('本地模式会直接修改项目主目录，不会自动提交，也不能使用 Merge、Rebase 或冲突解决。')
  const nonGitProjectModeHint = effectiveGitReason === 'NO_HEAD'
    ? t('已检测到 Git，但需要先提交一次才能使用工作树模式。')
    : t('非 Git 项目只能使用本地模式。')
  const workspaceModeOptions = [
    { value: WorkspaceKind.WORKTREE, label: t('工作树模式'), description: worktreeModeHint, disabled: !projectSupportsWorktree },
    { value: WorkspaceKind.MAIN_DIRECTORY, label: t('本地模式'), description: mainDirectoryModeHint },
  ]

  return (
    <Modal
      isOpen={isOpen}
      onClose={isStarting ? () => {} : onClose}
      title={t('启动 Agent')}
      action={
        <>
          <Button variant="outline" onClick={onClose} disabled={isStarting}>
            {t('取消')}
          </Button>
          <Button
            onClick={handleStart}
            disabled={isStarting || !selectedProvider || !prompt.trim() || !!blockedPermission}
          >
            {stepLabel[step]}
          </Button>
        </>
      }
    >
      <div className="space-y-5">
        <div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label className="block text-sm font-medium text-foreground/80 mb-2">
                {t('Agent')}
              </label>
              <Select
                value={selectedProviderId}
                onChange={setSelectedProviderId}
                options={providerOptions}
                placeholder={isLoading ? t('加载中...') : t('选择 Agent')}
                disabled={isStarting || isLoading}
              />
              {blockedPermission ? <p role="alert" className="mt-2 break-words text-xs leading-snug text-destructive-ink">{t(blockedPermission)}</p> : null}
              {allProvidersBlocked && !selectedProvider ? (
                <div role="alert" className="mt-2 space-y-1 break-words text-xs leading-snug text-destructive-ink">
                  <p>{t('No available Provider for this session.')}</p>
                  <ul className="space-y-1">
                    {providersData.map(item => (
                      <li key={item.provider.id}>
                        {item.provider.name}: {t(getProviderStartIssue(item)!)}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
              {noProviders ? <p role="alert" className="mt-2 text-xs text-destructive-ink">{t('No available Provider for this session.')}</p> : null}
            </div>
            <div>
              <label className="block text-sm font-medium text-foreground/80 mb-2">
                {t('模式')}
              </label>
              {!projectSupportsWorktree ? (
                <Tooltip side="bottom" className="w-full" content={nonGitProjectModeHint}>
                  <div
                    tabIndex={0}
                    aria-label={nonGitProjectModeHint}
                    className="rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
                  >
                    <Select
                      value={workspaceMode}
                      onChange={(value) => setWorkspaceMode(value as WorkspaceMode)}
                      options={workspaceModeOptions}
                      disabled
                    />
                    <button
                      type="button"
                      onClick={handleRefreshGitCapability}
                      disabled={isStarting || refreshProjectGitCapability.isPending}
                      className="mt-2 text-xs text-muted-foreground transition-colors hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {refreshProjectGitCapability.isPending ? t('检测中...') : t('重新检测 Git 状态')}
                    </button>
                  </div>
                </Tooltip>
              ) : (
                <Select
                  value={workspaceMode}
                  onChange={(value) => setWorkspaceMode(value as WorkspaceMode)}
                  options={workspaceModeOptions}
                  disabled={isStarting}
                />
              )}
            </div>
          </div>
        </div>

        {/* Prompt 输入 */}
        <div>
          <label className="block text-sm font-medium text-foreground/80 mb-2">
            {t('任务描述')}
          </label>
          <textarea
            value={prompt}
            onChange={e => setPrompt(e.target.value)}
            rows={5}
            disabled={isStarting}
            placeholder={t('描述你想让 Agent 完成的任务...')}
            className="w-full px-3 py-2 border border-border rounded-lg text-sm text-foreground placeholder:text-muted-foreground/70 focus:outline-none focus:ring-1 focus:ring-ring/60 focus:border-ring resize-none disabled:opacity-50 disabled:bg-muted/50"
          />
        </div>

        {/* 错误提示 */}
        {error && (
          <div className="text-sm text-destructive-ink bg-destructive/10 border border-destructive/25 rounded-lg px-3 py-2">
            {error}
          </div>
        )}
      </div>
    </Modal>
  )
}
