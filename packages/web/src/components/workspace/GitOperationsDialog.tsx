import { useState, useEffect } from 'react'
import { GitBranch, GitMerge, AlertTriangle, CheckCircle, FileWarning } from 'lucide-react'
import {
  type GitOperationStatus,
  type WorkspaceBackgroundServiceDto,
} from '@agent-tower/shared'
import { Modal } from '@/components/ui/modal'
import { Badge, Button, Field, Notice, Spinner, Textarea } from '@/design-system'
import { useRebaseWorkspace, useMergeWorkspace, useGitStatus } from '@/hooks/use-workspaces'
import { useWorkspaceBackgroundServices } from '@/hooks/use-workspace-services'
import { useI18n } from '@/lib/i18n'
import {
  type ConflictDetails,
  getGitOperationError,
  isMergeBlockingWorkspaceService,
} from '@/lib/workspace-merge'
import { BranchFlow } from './BranchFlow'
import { MergeActiveServicesNotice } from './MergeActiveServicesNotice'

interface GitOperationsDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  workspaceId: string
  branchName: string
  targetBranch: string
  /** AI 生成的 commit message（缓存在 workspace 上） */
  commitMessage?: string | null
  /** 打开弹窗时补拉一次 workspace，兜底隐藏 session 造成的缓存延迟 */
  onRefreshCommitMessage?: () => void | Promise<unknown>
  onConflict: (details?: ConflictDetails) => void
}

type MergeStep = 'select' | 'confirm'

export type { ConflictDetails } from '@/lib/workspace-merge'

/** 操作选项：整张卡片可点，图标放在浅灰方块里（颜色只留给状态） */
const OPTION_BUTTON = 'w-full flex items-center gap-3 px-4 py-3 rounded-lg border border-border enabled:hover:bg-accent transition-colors text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/60 disabled:opacity-40 disabled:cursor-not-allowed'
const OPTION_ICON = 'w-8 h-8 rounded-md bg-foreground/[0.05] text-foreground/80 flex items-center justify-center shrink-0'


function BranchStatusInfo({ gitStatus, branchName, targetBranch }: {
  gitStatus: GitOperationStatus
  branchName: string
  targetBranch: string
}) {
  const { t } = useI18n()
  return (
    <div className="space-y-4">
      <BranchFlow from={branchName} to={targetBranch} />

      <div className="flex flex-wrap gap-2">
        {gitStatus.hasUncommittedChanges && (
          <Badge tone="danger">
            <FileWarning size={12} />
            {t('{count} 个未提交变更', { count: gitStatus.uncommittedCount })}
          </Badge>
        )}
        {gitStatus.conflictedFiles.length > 0 && (
          <Badge tone="warning">
            <AlertTriangle size={12} />
            {t('{count} 个冲突文件', { count: gitStatus.conflictedFiles.length })}
          </Badge>
        )}
        {gitStatus.operation === 'rebase' && gitStatus.conflictedFiles.length === 0 && (
          <Badge tone="warning">
            <Spinner size="xs" />
            {t('变基进行中')}
          </Badge>
        )}
        {gitStatus.operation === 'merge' && gitStatus.conflictedFiles.length === 0 && (
          <Badge tone="warning">
            <Spinner size="xs" />
            {t('合并进行中')}
          </Badge>
        )}
        {gitStatus.ahead > 0 && (
          <Badge tone="success">
            <CheckCircle size={12} />
            {t('领先 {count} 个提交', { count: gitStatus.ahead })}
          </Badge>
        )}
        {gitStatus.behind > 0 && (
          <Badge tone="warning">
            {t('落后 {count} 个提交', { count: gitStatus.behind })}
          </Badge>
        )}
        {gitStatus.operation === 'idle' && gitStatus.ahead === 0 && gitStatus.behind === 0 && !gitStatus.hasUncommittedChanges && (
          <Badge tone="neutral">
            <CheckCircle size={12} />
            {t('已是最新')}
          </Badge>
        )}
      </div>

      {gitStatus.hasUncommittedChanges && (
        <Notice tone="warning">
          {t('工作区有未提交的变更，请先让 Agent 提交或手动处理后再执行 Rebase / Merge 操作。')}
        </Notice>
      )}
    </div>
  )
}

export function GitOperationsDialog(props: GitOperationsDialogProps) {
  return props.open ? <GitOperationsForm key={props.workspaceId} {...props} /> : null
}

function GitOperationsForm({
  open,
  onOpenChange,
  workspaceId,
  branchName,
  targetBranch,
  commitMessage,
  onRefreshCommitMessage,
  onConflict,
}: GitOperationsDialogProps) {
  const { t } = useI18n()
  const { data: gitStatus, isLoading } = useGitStatus(workspaceId)
  const rebaseWorkspace = useRebaseWorkspace()
  const mergeWorkspace = useMergeWorkspace(workspaceId)
  const [error, setError] = useState<string | null>(null)
  const [mergeStep, setMergeStep] = useState<MergeStep>('select')
  const [messageDraft, setMessageDraft] = useState<string | null>(null)
  const editableMessage = messageDraft ?? commitMessage ?? ''
  const servicesQuery = useWorkspaceBackgroundServices(
    workspaceId,
    open && mergeStep === 'confirm',
  )
  const activeServices = (servicesQuery.data ?? []).filter(isMergeBlockingWorkspaceService)

  const hasConflicts = gitStatus ? gitStatus.conflictedFiles.length > 0 : false
  const isOperationInProgress = gitStatus ? gitStatus.operation !== 'idle' : false
  const isDirty = gitStatus?.hasUncommittedChanges ?? false

  useEffect(() => {
    void onRefreshCommitMessage?.()
  }, [onRefreshCommitMessage])

  const handleRebase = () => {
    setError(null)
    rebaseWorkspace.mutate(workspaceId, {
      onSuccess: () => onOpenChange(false),
      onError: (err: unknown) => {
        const result = getGitOperationError(err, t, t('变基失败'))
        if (typeof result === 'string') return setError(result)
        onOpenChange(false)
        onConflict(result)
      },
    })
  }

  const handleMergeClick = () => {
    setError(null)
    setMergeStep('confirm')
  }

  const handleMergeConfirm = () => {
    setError(null)
    const finalMessage = editableMessage.trim() || undefined
    mergeWorkspace.mutate({
      commitMessage: finalMessage,
      stopActiveServices: activeServices.length > 0,
    }, {
      onSuccess: () => onOpenChange(false),
      onError: (err: unknown) => {
        const result = getGitOperationError(err, t, t('合并失败'))
        if (typeof result === 'string') return setError(result)
        onOpenChange(false)
        onConflict(result)
      },
    })
  }

  const title = mergeStep === 'confirm' ? t('确认合并') : t('Git 操作')

  return (
    <Modal
      isOpen={open}
      onClose={() => { if (!mergeWorkspace.isPending) onOpenChange(false) }}
      title={title}
    >
      {isLoading || !gitStatus ? (
        <div className="flex items-center justify-center py-8 gap-2 text-muted-foreground">
          <Spinner size="md" />
          <span className="text-sm">{t('加载分支状态...')}</span>
        </div>
      ) : mergeStep === 'confirm' ? (
        <MergeConfirmView
          editableMessage={editableMessage}
          setEditableMessage={setMessageDraft}
          error={error}
          isPending={mergeWorkspace.isPending}
          activeServices={activeServices}
          isCheckingServices={servicesQuery.isLoading}
          serviceCheckFailed={servicesQuery.isError}
          onConfirm={handleMergeConfirm}
          onBack={() => setMergeStep('select')}
          branchName={branchName}
          targetBranch={targetBranch}
        />
      ) : (
        <SelectOperationView
          gitStatus={gitStatus}
          branchName={branchName}
          targetBranch={targetBranch}
          error={error}
          isDirty={isDirty}
          hasConflicts={hasConflicts}
          isOperationInProgress={isOperationInProgress}
          rebasePending={rebaseWorkspace.isPending}
          mergePending={mergeWorkspace.isPending}
          onRebase={handleRebase}
          onMerge={handleMergeClick}
        />
      )}
    </Modal>
  )
}

// ── Sub-components ──────────────────────────────────────────────────────────

function SelectOperationView({
  gitStatus, branchName, targetBranch, error, isDirty, hasConflicts,
  isOperationInProgress, rebasePending, mergePending, onRebase, onMerge,
}: {
  gitStatus: GitOperationStatus
  branchName: string
  targetBranch: string
  error: string | null
  isDirty: boolean
  hasConflicts: boolean
  isOperationInProgress: boolean
  rebasePending: boolean
  mergePending: boolean
  onRebase: () => void
  onMerge: () => void
}) {
  const { t } = useI18n()
  return (
    <div className="space-y-5">
      <BranchStatusInfo gitStatus={gitStatus} branchName={branchName} targetBranch={targetBranch} />

      {error && (
        <Notice tone="danger">{error}</Notice>
      )}

      <div className="space-y-2">
        <button
          type="button"
          onClick={onRebase}
          disabled={rebasePending || mergePending || hasConflicts || isOperationInProgress || isDirty}
          className={OPTION_BUTTON}
        >
          <div className={OPTION_ICON}>
            <GitBranch size={16} />
          </div>
          <div className="flex-1 min-w-0">
            <div className="text-sm font-medium text-foreground">
              {rebasePending ? t('变基中...') : t('变基 (Rebase)')}
            </div>
            <div className="text-xs text-muted-foreground">{t('将当前分支变基到最新的 {targetBranch}', { targetBranch })}</div>
          </div>
        </button>

        <button
          type="button"
          onClick={onMerge}
          disabled={mergePending || hasConflicts || isOperationInProgress || isDirty || gitStatus.ahead === 0}
          className={OPTION_BUTTON}
        >
          <div className={OPTION_ICON}>
            <GitMerge size={16} />
          </div>
          <div className="flex-1 min-w-0">
            <div className="text-sm font-medium text-foreground">
              {mergePending ? t('正在合并...') : t('合并 (Merge)')}
            </div>
            <div className="text-xs text-muted-foreground">{t('合并到 {targetBranch}', { targetBranch })}</div>
          </div>
        </button>
      </div>
    </div>
  )
}

function MergeConfirmView({
  editableMessage, setEditableMessage,
  error, isPending, activeServices, isCheckingServices, serviceCheckFailed,
  onConfirm, onBack, branchName, targetBranch,
}: {
  editableMessage: string
  setEditableMessage: (v: string) => void
  error: string | null
  isPending: boolean
  activeServices: WorkspaceBackgroundServiceDto[]
  isCheckingServices: boolean
  serviceCheckFailed: boolean
  onConfirm: () => void
  onBack: () => void
  branchName: string
  targetBranch: string
}) {
  const { t } = useI18n()
  return (
    <div className="space-y-4">
      {/* Branch info */}
      <BranchFlow from={branchName} to={targetBranch} />

      {/* Commit message editor */}
      <Field label={t('提交消息')} description={!editableMessage.trim() ? t('留空将使用默认消息') : undefined}>
        <Textarea
          value={editableMessage}
          disabled={isPending}
          onChange={(e) => setEditableMessage(e.target.value)}
          placeholder={t('输入提交消息...')}
          minRows={4}
          className="font-mono"
        />
      </Field>

      <MergeActiveServicesNotice
        services={activeServices}
        isLoading={isCheckingServices}
        isError={serviceCheckFailed}
      />

      {error && (
        <Notice tone="danger">{error}</Notice>
      )}

      {/* Actions */}
      <div className="flex gap-2 justify-end">
        <Button variant="ghost" onClick={onBack} disabled={isPending}>
          {t('返回')}
        </Button>
        <Button variant="primary" onClick={onConfirm} loading={isPending || isCheckingServices}>
          {isPending || isCheckingServices ? (
            isPending ? t('正在合并...') : t('正在检查后台服务...')
          ) : (
            <>
              <GitMerge />
              {activeServices.length > 0 ? t('停止服务并提交') : t('确认合并')}
            </>
          )}
        </Button>
      </div>
    </div>
  )
}
