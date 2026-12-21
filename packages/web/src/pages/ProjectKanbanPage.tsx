import { lazy, Suspense, useState, useCallback, useRef, useEffect, useMemo } from 'react'
import { taskStartSubmission } from '@/hooks/task-start-submission'
import { useQueryClient } from '@tanstack/react-query'
import { TaskPriority, WorkspaceKind, getTaskAncestorIds, isTaskInSubtree, canCreateSubtask, type Task, type TaskBoardItem } from '@agent-tower/shared'
import { TaskList } from '@/components/task/TaskList'
import type { TaskStartProgressState } from '@/components/task/TaskStartProgress'
import type { UITaskDetailData } from '@/components/task/types'
import { UITaskStatus } from '@/components/task/types'
import { toast } from 'sonner'
import { adaptProject, adaptTaskForList, adaptTaskBoardItemForDetail, adaptTaskBoardItemForList, adaptTaskDisplayState, mapUIStatusToTask } from '@/components/task/adapters'
import { useProjects } from '@/hooks/use-projects'
import { useTask, useTaskBoard, useDeleteTask, useUpdateTask, useUpdateTaskStatus } from '@/hooks/use-tasks'
import { useStartSession } from '@/hooks/use-sessions'
import { apiClient } from '@/lib/api-client'
import { queryKeys } from '@/hooks/query-keys'
import { Settings, ChevronDown, Check, Layers as LayersIcon, Plus as PlusIcon } from 'lucide-react'
import { useIsMobile } from '@/hooks/use-mobile'
import { useUIStore } from '@/stores/ui-store'
import { TunnelButton } from '@/components/TunnelButton'
import { useProviders } from '@/hooks/use-providers'
import { isProviderEnabled, providerChoiceLabel } from '@/lib/provider-selection'
import { useI18n } from '@/lib/i18n'
import type { TeamRunMode } from '@agent-tower/shared'
import { useCreateTaskTeamRun } from '@/hooks/use-team-run'
import { CreateProjectModal } from '@/components/project/CreateProjectModal'
import { BrandLockup } from '@/components/BrandLogo'
import { CreateTaskInput, type CreateTaskInputProps } from '@/components/task/CreateTaskInput'
import { getProviderStartIssue } from '@/components/provider/provider-draft'
import { cn } from '@/lib/utils'
import { useDesktopTitlebar } from '@/lib/desktop-titlebar'
import { sortProjectsByActivity } from '@/lib/project-activity'
import { persistProviderLastUsedAt, readProviderLastUsedAt } from '@/lib/provider-usage'

// Keep detail renderers (Markdown, terminals and workspace tools) out of the
// initial board load, especially on memory-constrained mobile browsers.
const TaskDetail = lazy(() => import('@/components/task/TaskDetail').then(m => ({ default: m.TaskDetail })))
const MobileTaskDetail = lazy(() => import('@/components/mobile/MobileTaskDetail').then(m => ({ default: m.MobileTaskDetail })))

function TaskDetailLoading() {
  const { t } = useI18n()
  return (
    <div role="status" className="flex flex-1 items-center justify-center bg-background p-4 text-sm text-muted-foreground">
      {t('Loading...')}
    </div>
  )
}

type CreateStep = 'idle' | 'creating-task' | 'creating-teamrun' | 'creating-workspace' | 'creating-session' | 'starting-session'
type CreateTaskMode = 'SOLO' | 'TEAM'
type WorkspaceMode = WorkspaceKind.WORKTREE | WorkspaceKind.MAIN_DIRECTORY
type BackgroundStartState = TaskStartProgressState

/** 顶栏项目切换器：面包屑式「Agent Tower / 项目 ▾」，侧栏空间全部留给任务 */
function ProjectSwitcher({
  projects,
  filterProjectId,
  setFilterProjectId,
  onCreateProject,
  className,
}: {
  projects: ReturnType<typeof adaptProject>[]
  filterProjectId: string | null
  setFilterProjectId: (id: string | null) => void
  onCreateProject: () => void
  className?: string
}) {
  const { t } = useI18n()
  const [isOpen, setIsOpen] = useState(false)
  const activeProjects = projects.filter(p => !p.archivedAt)
  const current = filterProjectId ? projects.find(p => p.id === filterProjectId) ?? null : null

  return (
    <div className={cn('relative flex items-center min-w-0', className)}>
      <span className="mx-1.5 text-muted-foreground select-none">/</span>
      <button
        onClick={() => setIsOpen(prev => !prev)}
        className="flex items-center gap-1.5 px-2 py-1 rounded-md text-sm text-foreground/90 hover:bg-accent transition-colors min-w-0"
      >
        {current ? (
          <span className={`w-2 h-2 rounded-full shrink-0 ${current.color.replace('text-', 'bg-')}`} />
        ) : (
          <LayersIcon size={13} className="text-muted-foreground shrink-0" />
        )}
        <span className="truncate max-w-[200px] font-medium">{current ? current.name : t('All Projects')}</span>
        <ChevronDown size={13} className={`text-muted-foreground/70 shrink-0 transition-transform duration-200 ${isOpen ? 'rotate-180' : ''}`} />
      </button>

      {isOpen ? (
        <>
          <div className="fixed inset-0 z-30" onClick={() => setIsOpen(false)} />
          <div className="absolute left-4 top-full mt-1.5 w-60 bg-popover border border-border rounded-lg shadow-popover shadow-black/5 z-40 py-1 animate-in fade-in zoom-in-95 duration-100 origin-top-left">
            <button
              onClick={() => { setFilterProjectId(null); setIsOpen(false) }}
              className="w-full text-left px-3 py-1.5 text-[13px] flex items-center gap-2 hover:bg-accent/50 transition-colors"
            >
              <LayersIcon size={13} className="text-muted-foreground shrink-0" />
              <span className={`flex-1 truncate ${filterProjectId === null ? 'text-foreground font-medium' : 'text-muted-foreground'}`}>
                {t('All Projects')}
              </span>
              {filterProjectId === null ? <Check size={14} className="text-foreground shrink-0" /> : null}
            </button>

            <div className="h-px bg-border/60 my-1 mx-2" />

            <div className="max-h-[40vh] overflow-y-auto scrollbar-app-thin">
              {activeProjects.map(p => {
                const isActive = filterProjectId === p.id
                return (
                  <button
                    key={p.id}
                    onClick={() => { setFilterProjectId(p.id); setIsOpen(false) }}
                    className="w-full text-left px-3 py-1.5 text-[13px] flex items-center gap-2 hover:bg-accent/50 transition-colors"
                  >
                    <span className={`w-2 h-2 rounded-full shrink-0 ${p.color.replace('text-', 'bg-')}`} />
                    <span className={`flex-1 truncate ${isActive ? 'text-foreground font-medium' : 'text-muted-foreground'}`}>
                      {p.name}
                    </span>
                    {isActive ? <Check size={14} className="text-foreground shrink-0" /> : null}
                  </button>
                )
              })}
            </div>

            <div className="h-px bg-border/60 my-1 mx-2" />

            <button
              onClick={() => { setIsOpen(false); onCreateProject() }}
              className="w-full text-left px-3 py-1.5 text-[13px] flex items-center gap-2 text-muted-foreground hover:text-foreground hover:bg-accent/50 transition-colors"
            >
              <PlusIcon size={13} />
              <span>{t('Create New Project...')}</span>
            </button>
          </div>
        </>
      ) : null}
    </div>
  )
}

// === 拖拽 resize 的常量配置 ===
const MIN_SIDEBAR_WIDTH = 260
const MAX_SIDEBAR_WIDTH = 600
const DEFAULT_SIDEBAR_WIDTH = 400
const PROJECT_LIST_LIMIT = 100
const TASK_BOARD_LIMIT = 1000

function taskToBoardItem(task: Task): TaskBoardItem {
  const preferredWorkspace = task.workspaces?.find(workspace => workspace.status === 'ACTIVE')
    ?? task.workspaces?.[0]
  const latestSession = preferredWorkspace?.sessions?.at(-1)

  return {
    id: task.id,
    parentTaskId: task.parentTaskId,
    ancestorIds: task.ancestorIds,
    subtaskCount: task.subtaskCount,
    projectId: task.projectId,
    title: task.titlePreview ?? task.title,
    status: task.status,
    displayStatus: task.displayStatus,
    runningDescendantCount: task.runningDescendantCount,
    reviewDescendantCount: task.reviewDescendantCount,
    priority: task.priority,
    ...(preferredWorkspace ? {
      preferredWorkspace: {
        ...(preferredWorkspace.workspaceKind === WorkspaceKind.MAIN_DIRECTORY
          ? { workspaceKind: WorkspaceKind.MAIN_DIRECTORY }
          : {}),
        branchName: preferredWorkspace.branchName,
      },
    } : {}),
    ...(latestSession ? {
      latestAgentType: latestSession.agentType,
    } : {}),
    ...(task.workspaces?.some(workspace =>
      workspace.sessions?.some(session => session.status === 'RUNNING' || session.status === 'PENDING'),
    ) ? { hasRunningSession: true as const } : {}),
    updatedAt: task.updatedAt ? new Date(task.updatedAt).getTime() : Date.now(),
  }
}

export function ProjectKanbanPage() {
  const { t, locale } = useI18n()
  // === 状态 ===
  const [subtaskParent, setSubtaskParent] = useState<CreateTaskInputProps['parentTask']>(undefined)
  const subtaskRequest = useRef(0)
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null)
  const [filterProjectId, setFilterProjectId] = useState<string | null>(null)
  const [sidebarWidth, setSidebarWidth] = useState(DEFAULT_SIDEBAR_WIDTH)

  // Modal 状态
  const [isCreateProjectOpen, setIsCreateProjectOpen] = useState(false)
  const [createStep, setCreateStep] = useState<CreateStep>('idle')
  const [backgroundStarts, setBackgroundStarts] = useState<Record<string, BackgroundStartState>>({})

  // === rerender-use-ref-transient-values: resize 过程中的 mouse position 使用 ref ===
  const isDraggingRef = useRef(false)
  const startXRef = useRef(0)
  const startWidthRef = useRef(DEFAULT_SIDEBAR_WIDTH)
  const containerRef = useRef<HTMLDivElement>(null)

  const queryClient = useQueryClient()
  const { data: providersData, isLoading: isProvidersLoading } = useProviders()
  const [providerLastUsedAt, setProviderLastUsedAt] = useState(readProviderLastUsedAt)

  // === API 数据 ===
  const { data: projectsData, isLoading: isProjectsLoading } = useProjects({ limit: PROJECT_LIST_LIMIT })
  const projects = useMemo(() => projectsData?.data ?? [], [projectsData?.data])
  const effectiveFilterProjectId = filterProjectId && projects.some(project => project.id === filterProjectId)
    ? filterProjectId
    : null

  const { data: taskBoardData, isLoading: isTaskBoardLoading } = useTaskBoard({
    ...(effectiveFilterProjectId ? { projectId: effectiveFilterProjectId } : {}),
    limit: TASK_BOARD_LIMIT,
  })
  const fetchedTasks = useMemo(() => [...(taskBoardData?.data ?? []), ...(taskBoardData?.parents ?? [])], [taskBoardData])
  const [optimisticCreatedTasks, setOptimisticCreatedTasks] = useState<TaskBoardItem[]>([])
  const rawTasks = useMemo<TaskBoardItem[]>(() => {
    if (optimisticCreatedTasks.length === 0) return fetchedTasks

    const fetchedIds = new Set(fetchedTasks.map(task => task.id))
    return [
      ...optimisticCreatedTasks.filter(task => !fetchedIds.has(task.id)),
      ...fetchedTasks,
    ]
  }, [fetchedTasks, optimisticCreatedTasks])
  const [pendingCreatedTaskId, setPendingCreatedTaskId] = useState<string | null>(null)
  const taskOutsideBoard = useTask(selectedTaskId && !rawTasks.some(task => task.id === selectedTaskId) ? selectedTaskId : '')
  const selectedRow = rawTasks.find(task => task.id === selectedTaskId) ?? taskOutsideBoard.data
  const selectedAncestorIds = useMemo(() => selectedRow ? getTaskAncestorIds(selectedRow) : [], [selectedRow])
  const missingAncestorId = (index: number) => {
    const id = selectedAncestorIds[index]
    return id && !rawTasks.some(task => task.id === id) ? id : ''
  }
  // At most two ancestors; fetch only missing rows for a selection outside the board page.
  const firstAncestor = useTask(missingAncestorId(0))
  const secondAncestor = useTask(missingAncestorId(1))
  const effectiveSelectedTaskId = useMemo(() => {
    if (selectedTaskId && rawTasks.some(task => task.id === selectedTaskId)) return selectedTaskId
    if (pendingCreatedTaskId && selectedTaskId === pendingCreatedTaskId) return pendingCreatedTaskId
    if (selectedTaskId && (taskOutsideBoard.isLoading || (taskOutsideBoard.data
      && (!effectiveFilterProjectId || taskOutsideBoard.data.projectId === effectiveFilterProjectId)))) return selectedTaskId
    return null
  }, [selectedTaskId, rawTasks, pendingCreatedTaskId, taskOutsideBoard.data, taskOutsideBoard.isLoading, effectiveFilterProjectId])

  useEffect(() => {
    if (pendingCreatedTaskId && rawTasks.some(task => task.id === pendingCreatedTaskId)) {
      setPendingCreatedTaskId(null)
    }
  }, [pendingCreatedTaskId, rawTasks])

  useEffect(() => {
    if (optimisticCreatedTasks.length === 0) return
    const fetchedIds = new Set(fetchedTasks.map(task => task.id))
    if (optimisticCreatedTasks.some(task => fetchedIds.has(task.id))) {
      setOptimisticCreatedTasks(current => current.filter(task => !fetchedIds.has(task.id)))
    }
  }, [fetchedTasks, optimisticCreatedTasks])

  // 按活跃度排序 projects：根据最近创建的任务时间
  const sortedProjects = useMemo(() => {
    return sortProjectsByActivity(projects)
  }, [projects])
  const uiProjects = useMemo(() => sortedProjects.map(adaptProject), [sortedProjects])
  const activeProjects = useMemo(
    () => sortedProjects.filter(project => !project.archivedAt),
    [sortedProjects],
  )

  // 最近使用的 Provider 优先；响应式历史保证创建任务后立即更新排序。
  const sortedProviders = useMemo(() => {
    if (!providersData) return []

    // 不可用的 Provider 排在最后；无历史或时间相同时保留 API 顺序。
    return providersData.filter(isProviderEnabled).sort((a, b) => {
      const aAvailable = !getProviderStartIssue(a)
      const bAvailable = !getProviderStartIssue(b)

      if (aAvailable !== bAvailable) {
        return aAvailable ? -1 : 1
      }

      return (providerLastUsedAt[b.provider.id] ?? 0) - (providerLastUsedAt[a.provider.id] ?? 0)
    })
  }, [providersData, providerLastUsedAt])

  const uiTasks = useMemo(() => {
    const rows = rawTasks.map(task => adaptTaskBoardItemForList(task, projects.find(project => project.id === task.projectId)))
    if (taskOutsideBoard.data && effectiveSelectedTaskId === taskOutsideBoard.data.id
      && !rows.some(task => task.id === taskOutsideBoard.data!.id)) {
      rows.push(adaptTaskForList(taskOutsideBoard.data))
    }
    for (const ancestor of [firstAncestor.data, secondAncestor.data]) {
      if (ancestor && selectedAncestorIds.includes(ancestor.id) && !rows.some(task => task.id === ancestor.id)) {
        rows.push(adaptTaskForList(ancestor))
      }
    }
    return rows
  }, [projects, rawTasks, taskOutsideBoard.data, effectiveSelectedTaskId, firstAncestor.data, secondAncestor.data, selectedAncestorIds])

  // === 选中的任务详情 ===
  const taskDetailData = useMemo<UITaskDetailData | null>(() => {
    if (!effectiveSelectedTaskId) return null
    const task = rawTasks.find(t => t.id === effectiveSelectedTaskId)
      ?? (taskOutsideBoard.data ? taskToBoardItem(taskOutsideBoard.data) : undefined)
    if (!task) return null

    const project = projects.find(p => p.id === task.projectId)
    if (!project) {
      const branch = task.preferredWorkspace
        ? task.preferredWorkspace.workspaceKind === WorkspaceKind.MAIN_DIRECTORY
          ? 'Project directory'
          : task.preferredWorkspace.branchName
        : '—'

      return {
        id: task.id,
        parentTaskId: task.parentTaskId,
        ancestorIds: task.ancestorIds,
        subtaskCount: task.subtaskCount,
        projectId: task.projectId,
        projectName: 'Unknown',
        projectColor: 'text-muted-foreground',
        title: task.title,
        ...adaptTaskDisplayState(task),
        priority: task.priority,
        branch,
        mainBranch: 'main',
        description: '',
        isGitRepo: false,
        worktreeReady: false,
        reason: 'NO_GIT',
        projectArchivedAt: null,
        projectRepoDeletedAt: null,
      }
    }

    return adaptTaskBoardItemForDetail(task, project)
  }, [effectiveSelectedTaskId, rawTasks, projects, taskOutsideBoard.data])

  // === Mutations ===
  const createTaskTeamRun = useCreateTaskTeamRun()
  const deleteTask = useDeleteTask()
  const updateTaskStatus = useUpdateTaskStatus()
  const updateTask = useUpdateTask()
  const startSession = useStartSession()

  const revealCreatedTask = useCallback((task: Task) => {
    const boardItem = taskToBoardItem(task)
    setOptimisticCreatedTasks(current => {
      if (current.some(item => item.id === task.id)) {
        return current.map(item => item.id === task.id ? boardItem : item)
      }
      return [boardItem, ...current]
    })
    queryClient.setQueryData(queryKeys.tasks.detail(task.id), task)
    setPendingCreatedTaskId(task.id)
    setSelectedTaskId(task.id)
  }, [queryClient])

  const startTaskInBackground = useCallback((task: Task, providerId: string, workspaceMode: WorkspaceMode) => {
    const taskId = task.id
    const prompt = [task.title, task.description].filter(Boolean).join('\n\n')
    const setupScript = workspaceMode === WorkspaceKind.WORKTREE
      ? activeProjects.find(project => project.id === task.projectId)?.setupScript ?? null
      : null

    setBackgroundStarts(current => ({
      ...current,
      [taskId]: { status: 'creating-workspace', setupScript },
    }))

    void (async () => {
      try {
        await taskStartSubmission(taskId, { providerId, prompt, workspaceKind: workspaceMode }, {
          createWorkspace: clientSubmissionId => apiClient.post<{ id: string }>(`/tasks/${taskId}/workspaces`, { clientSubmissionId, workspaceKind: workspaceMode }),
          startSession: id => startSession.mutateAsync(id),
          onStep: status => setBackgroundStarts(current => ({ ...current, [taskId]: { status, setupScript } })),
        })
        await queryClient.invalidateQueries({ queryKey: queryKeys.workspaces.list(taskId) })
        await queryClient.invalidateQueries({ queryKey: queryKeys.workspaces.setupProgress(taskId) })
        await queryClient.invalidateQueries({ queryKey: queryKeys.tasks.all })

        setBackgroundStarts(current => {
          const rest = { ...current }
          delete rest[taskId]
          return rest
        })
      } catch (error) {
        const message = error instanceof Error ? error.message : t('启动 Agent 失败')
        setBackgroundStarts(current => ({
          ...current,
          [taskId]: { status: 'failed', error: message, setupScript },
        }))
        toast.error(t('任务已创建，但启动 Agent 失败，可在详情中重试'))
        queryClient.invalidateQueries({ queryKey: queryKeys.workspaces.list(taskId) })
        queryClient.invalidateQueries({ queryKey: queryKeys.tasks.all })
      }
    })()
  }, [activeProjects, queryClient, startSession, t])

  const handleAutoStartRecovered = useCallback((taskId: string) => {
    setBackgroundStarts(current => {
      const rest = { ...current }
      delete rest[taskId]
      return rest
    })
    queryClient.invalidateQueries({ queryKey: queryKeys.workspaces.list(taskId) })
    queryClient.invalidateQueries({ queryKey: queryKeys.tasks.all })
  }, [queryClient])

  const handleDeleteTask = useCallback((taskId: string, expectedSubtaskCount?: number) => {
    const deletedIds = new Set([taskId, ...rawTasks.filter(task => isTaskInSubtree(task, taskId)).map(task => task.id)])
    deleteTask.mutate({ id: taskId, expectedSubtaskCount }, {
      onSuccess: () => {
        // 删除后清除选中状态
        if (effectiveSelectedTaskId === taskId || (taskDetailData && isTaskInSubtree(taskDetailData, taskId))) {
          setSelectedTaskId(null)
        }
        setBackgroundStarts(current => {
          const rest = { ...current }
          for (const id of deletedIds) delete rest[id]
          return rest
        })
        setOptimisticCreatedTasks(current => current.filter(task => !isTaskInSubtree(task, taskId)))
        // 刷新所有任务列表
        queryClient.invalidateQueries({ queryKey: queryKeys.tasks.all })
      },
      onError: (error) => {
        toast.error(error instanceof Error ? t(error.message) : t('删除任务失败'))
      },
    })
  }, [deleteTask, effectiveSelectedTaskId, taskDetailData, rawTasks, queryClient, t])

  const handleTaskStatusChange = useCallback((taskId: string, newStatus: UITaskStatus) => {
    updateTaskStatus.mutate(
      { id: taskId, status: mapUIStatusToTask(newStatus) },
      {
        onError: () => {
          toast.error(t('状态变更失败，该操作不被允许'))
        },
      },
    )
  }, [updateTaskStatus, t])

  const handleTaskPriorityChange = useCallback((taskId: string, priority: TaskPriority) => {
    updateTask.mutate(
      { id: taskId, priority },
      {
        onError: () => {
          toast.error(t('优先级变更失败'))
        },
      },
    )
  }, [updateTask, t])

  // === rerender-defer-reads: 侧边栏宽度只在 resize handler 中读取 ===
  const handleMouseDown = useCallback((e: React.MouseEvent) => {
    e.preventDefault()
    isDraggingRef.current = true
    startXRef.current = e.clientX
    startWidthRef.current = sidebarWidth
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'
  }, [sidebarWidth])

  useEffect(() => {
    const handleMouseMove = (e: MouseEvent) => {
      if (!isDraggingRef.current) return
      const delta = e.clientX - startXRef.current
      const newWidth = Math.max(
        MIN_SIDEBAR_WIDTH,
        Math.min(MAX_SIDEBAR_WIDTH, startWidthRef.current + delta)
      )
      setSidebarWidth(newWidth)
    }

    const handleMouseUp = () => {
      if (!isDraggingRef.current) return
      isDraggingRef.current = false
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
    }

    document.addEventListener('mousemove', handleMouseMove)
    document.addEventListener('mouseup', handleMouseUp)

    return () => {
      document.removeEventListener('mousemove', handleMouseMove)
      document.removeEventListener('mouseup', handleMouseUp)
    }
  }, [])

  // === Modal 回调 ===
  const handleCreateProject = useCallback(() => {
    setIsCreateProjectOpen(true)
  }, [])

  const handleCreateTask = useCallback(() => {
    subtaskRequest.current++
    setSubtaskParent(undefined)
    if (activeProjects.length === 0) {
      toast.error(t('没有可用项目，请先创建或恢复项目'))
      return
    }
    setSelectedTaskId(null)
  }, [activeProjects, t])

  const handleCloseProjectModal = useCallback(() => {
    setIsCreateProjectOpen(false)
  }, [])

  const handleSubmitTask = useCallback(async (data: {
    title: string
    description: string
    projectId: string
    providerId: string
    mode: CreateTaskMode
    workspaceMode: WorkspaceMode
    teamRunMode: TeamRunMode
    teamTemplateId: string | null
    memberPresetIds: string[]
    attachmentLinks: string
    attachmentIds: string[]
    priority: number
    baseBranch?: string | null
    parentTaskId?: string
  }) => {
    const { title, description, projectId, providerId, mode, workspaceMode, teamRunMode, teamTemplateId, memberPresetIds, attachmentLinks, priority, baseBranch } = data
    const fullDescription = [description, attachmentLinks].filter(Boolean).join('\n\n')
    let createdTask: Task | null = null

    try {
      setCreateStep('creating-task')
      const created = await apiClient.post<Task>(`/projects/${projectId}/tasks`, {
        title,
        description: fullDescription || undefined,
        priority,
        baseBranch,
        parentTaskId: data.parentTaskId,
      })
      createdTask = created

      localStorage.setItem('lastSelectedProjectId', projectId)
      if (mode === 'SOLO' && providerId) {
        localStorage.setItem('lastSelectedProviderId', providerId)
        const lastUsedAt = { ...providerLastUsedAt, [providerId]: Date.now() }
        persistProviderLastUsedAt(lastUsedAt)
        setProviderLastUsedAt(lastUsedAt)
      }

      if (mode === 'TEAM') {
        setCreateStep('creating-teamrun')
        await createTaskTeamRun.mutateAsync({
          taskId: createdTask.id,
          mode: teamRunMode,
          ...(teamTemplateId ? { teamTemplateId } : {}),
          ...(memberPresetIds.length > 0 ? { memberPresetIds } : {}),
        })
      } else if (providerId) {
        startTaskInBackground(createdTask, providerId, workspaceMode)
      }

      if (effectiveFilterProjectId && projectId !== effectiveFilterProjectId) {
        setFilterProjectId(null)
      }
      revealCreatedTask(createdTask)
      setSubtaskParent(undefined)
      setCreateStep('idle')

      queryClient.invalidateQueries({ queryKey: queryKeys.tasks.all })
      queryClient.invalidateQueries({ queryKey: queryKeys.projects.all })
    } catch (error) {
      setCreateStep('idle')
      if (createdTask && mode === 'TEAM') {
        // The creation may already be durably accepted. Preserve its Task recovery scope.
        revealCreatedTask(createdTask)
        void queryClient.invalidateQueries({ queryKey: queryKeys.tasks.all })
        toast.error(error instanceof Error ? error.message : t('TeamRun 创建失败，请检查团队配置后重试'))
      } else if (createdTask) {
        if (effectiveFilterProjectId && projectId !== effectiveFilterProjectId) {
          setFilterProjectId(null)
        }
        revealCreatedTask(createdTask)
        queryClient.invalidateQueries({ queryKey: queryKeys.tasks.all })
        queryClient.invalidateQueries({ queryKey: queryKeys.projects.all })
      } else {
        toast.error(error instanceof Error ? error.message : t('Failed to create task'))
        throw error
      }
    }
  }, [createTaskTeamRun, startTaskInBackground, queryClient, t, effectiveFilterProjectId, revealCreatedTask, providerLastUsedAt])


  const isLoading = isProjectsLoading || isTaskBoardLoading

  const createTaskProjectOptions = useMemo(() =>
    activeProjects.filter(p => !subtaskParent || p.id === subtaskParent.projectId).map(p => ({
      id: p.id,
      name: p.name,
      color: uiProjects.find(u => u.id === p.id)?.color,
      repoPath: p.repoPath,
      mainBranch: p.mainBranch,
      isGitRepo: p.isGitRepo,
      worktreeReady: p.worktreeReady,
      reason: p.reason,
    })),
    [activeProjects, uiProjects, subtaskParent],
  )

  const createTaskProviderOptions = useMemo(() =>
    sortedProviders.map(item => {
      const reason = getProviderStartIssue(item)
      return {
        id: item.provider.id,
        name: providerChoiceLabel(item.provider),
        agentType: item.provider.agentType,
        available: !reason,
        permissionMode: item.provider.executionPermission,
        reason,
      }
    }),
    [sortedProviders],
  )

  const defaultProjectId = useMemo(() => {
    if (subtaskParent) return subtaskParent.projectId
    if (effectiveFilterProjectId && activeProjects.find(p => p.id === effectiveFilterProjectId)) return effectiveFilterProjectId
    const lastProjectId = localStorage.getItem('lastSelectedProjectId')
    if (lastProjectId && activeProjects.find(p => p.id === lastProjectId)) return lastProjectId
    return activeProjects[0]?.id ?? ''
  }, [activeProjects, effectiveFilterProjectId, subtaskParent])

  const [createTaskProjectId, setCreateTaskProjectId] = useState(defaultProjectId)

  useEffect(() => {
    setCreateTaskProjectId(defaultProjectId)
  }, [defaultProjectId])

  const createTaskProjectName = useMemo(() => {
    return activeProjects.find(p => p.id === createTaskProjectId)?.name
      ?? activeProjects.find(p => p.id === defaultProjectId)?.name
      ?? t('Project')
  }, [activeProjects, createTaskProjectId, defaultProjectId, t])

  const createTaskTitle = subtaskParent ? t('Create subtask') : locale === 'zh-CN'
    ? `你需要在 ${createTaskProjectName} 中做点什么？`
    : `What do you need to do in ${createTaskProjectName}?`

  const defaultProviderId = useMemo(() => {
    const lastProviderId = localStorage.getItem('lastSelectedProviderId')
    if (lastProviderId && sortedProviders.find(p => p.provider.id === lastProviderId && !getProviderStartIssue(p))) return lastProviderId
    const available = sortedProviders.find(p => !getProviderStartIssue(p))
    return available?.provider.id ?? ''
  }, [sortedProviders])

  const isMobile = useIsMobile()
  const [mobileCreateOpen, setMobileCreateOpen] = useState(false)
  const { usesIntegratedTitlebar, desktopPlatform, hasMacTrafficLights } = useDesktopTitlebar()
  const hasWindowsWindowControls = usesIntegratedTitlebar && desktopPlatform === 'win32'

  const handleMobileCreateTask = useCallback(() => {
    subtaskRequest.current++
    setSubtaskParent(undefined)
    if (activeProjects.length === 0) {
      toast.error(t('没有可用项目，请先创建或恢复项目'))
      return
    }
    setMobileCreateOpen(true)
  }, [activeProjects, t])

  const handleSelectTask = useCallback((id: string) => {
    subtaskRequest.current++
    setSubtaskParent(undefined)
    setSelectedTaskId(id)
  }, [])

  const handleCreateSubtask = useCallback(async (id: string) => {
    const request = ++subtaskRequest.current
    try {
      const parent = await apiClient.get<Task>(`/tasks/${id}`)
      if (request !== subtaskRequest.current) return
      if (!canCreateSubtask(parent)) throw new Error(t('Tasks support at most three levels'))
      const roots = (parent.workspaces?.filter(workspace => !workspace.parentWorkspaceId && !workspace.cleanedAt && workspace.status !== 'ABANDONED') ?? [])
        .sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''))
      const workspace = roots.find(workspace => workspace.status === 'ACTIVE')
        ?? roots.find(workspace => workspace.status === 'HIBERNATED') ?? roots[0]
      setSubtaskParent({ id, title: parent.titlePreview ?? parent.title, projectId: parent.projectId,
        baseBranch: workspace?.branchName || parent.baseBranch })
      setSelectedTaskId(null)
      if (isMobile) setMobileCreateOpen(true)
    } catch (error) {
      if (request === subtaskRequest.current) toast.error(error instanceof Error ? error.message : t('Failed to create task'))
    }
  }, [isMobile, t])

  const handleMobileSubmitTask = useCallback(async (data: Parameters<typeof handleSubmitTask>[0]) => {
    await handleSubmitTask(data)
    setMobileCreateOpen(false)
  }, [handleSubmitTask])

  // === Mobile: 任务列表 → 点击任务 → 全屏详情页 ===
  if (isMobile) {
    // Mobile create view — fullscreen create input
    if (mobileCreateOpen) {
      return (
        <div className="flex flex-col h-dvh bg-background overflow-hidden text-sm">
          <header className="h-12 border-b border-border/60 flex items-center px-4 shrink-0">
            <button
              onClick={() => {
                subtaskRequest.current++
                if (subtaskParent) setSelectedTaskId(subtaskParent.id)
                setSubtaskParent(undefined)
                setMobileCreateOpen(false)
              }}
              className="text-sm text-muted-foreground active:text-foreground"
            >
              {t('Cancel')}
            </button>
          </header>
          <div className="flex-1 flex flex-col items-center justify-center px-4 pb-[8vh]">
            <h1 className="max-w-full text-center text-[22px] font-medium tracking-tight leading-snug text-foreground mb-5 break-words">{createTaskTitle}</h1>
            <CreateTaskInput
              key={subtaskParent?.id ?? "root"}
              parentTask={subtaskParent}
              projects={createTaskProjectOptions}
              providers={createTaskProviderOptions}
              isProvidersLoading={isProvidersLoading}
              onSubmit={handleMobileSubmitTask}
              defaultProjectId={defaultProjectId}
              defaultProviderId={defaultProviderId}
              onProjectChange={setCreateTaskProjectId}
              createStep={createStep}
            />
          </div>
        </div>
      )
    }

    // Mobile task detail — 选中任务时全屏展示
    if (effectiveSelectedTaskId && taskDetailData) {
      return (
        <>
          <Suspense fallback={<div className="flex h-dvh"><TaskDetailLoading /></div>}>
            <MobileTaskDetail
              task={taskDetailData}
              onSelectTask={handleSelectTask}
              onCreateSubtask={handleCreateSubtask}
              onBack={() => setSelectedTaskId(null)}
              onDeleteTask={taskDetailData.projectArchivedAt ? undefined : handleDeleteTask}
              onTaskPriorityChange={taskDetailData.projectArchivedAt ? undefined : handleTaskPriorityChange}
              isDeleting={deleteTask.isPending}
              autoStartState={backgroundStarts[taskDetailData.id] ?? null}
              onAutoStartRecovered={handleAutoStartRecovered}
            />
          </Suspense>
          {/* Modals 在移动端也需要 */}
          <CreateProjectModal
            isOpen={isCreateProjectOpen}
            onClose={handleCloseProjectModal}
          />
        </>
      )
    }

    // Mobile task list — 复用桌面端 TaskList，全宽 + 隐藏右侧边框
    return (
      <>
        <div className="flex flex-col h-dvh bg-sidebar overflow-hidden text-sm">
          {/* 顶部栏 */}
          <header className="h-12 bg-sidebar flex items-center px-4 justify-between shrink-0 z-20">
            <div className="flex items-center gap-2 min-w-0">
              <BrandLockup />
              <ProjectSwitcher
                projects={uiProjects}
                filterProjectId={effectiveFilterProjectId}
                setFilterProjectId={setFilterProjectId}
                onCreateProject={handleCreateProject}
              />
            </div>
            <div className="flex items-center gap-1">
              <TunnelButton />
              <button onClick={() => useUIStore.getState().openSettings()} className="p-1.5 text-muted-foreground active:text-foreground rounded-md">
                <Settings size={16} />
              </button>
            </div>
          </header>

          <TaskList
            tasks={uiTasks}
            projects={uiProjects}
            selectedTaskId={null}
            onSelectTask={handleSelectTask}
          onCreateSubtask={handleCreateSubtask}
          selectedParentTaskId={taskDetailData?.parentTaskId}
            filterProjectId={effectiveFilterProjectId}
            setFilterProjectId={setFilterProjectId}
            width="100%"
            onDeleteTask={handleDeleteTask}
            onCreateTask={handleMobileCreateTask}
            onCreateProject={handleCreateProject}
            onTaskStatusChange={handleTaskStatusChange}
            onTaskPriorityChange={handleTaskPriorityChange}
            isLoading={isLoading && uiTasks.length === 0}
          />
        </div>
        <CreateProjectModal
          isOpen={isCreateProjectOpen}
          onClose={handleCloseProjectModal}
        />
      </>
    )
  }

  // === Desktop: 原有三栏布局 ===
  return (
    <div ref={containerRef} className="flex flex-col h-screen bg-sidebar overflow-hidden text-sm">
      {/* === 顶部栏 === */}
      <header
        className={cn(
          'h-12 bg-sidebar flex items-center px-4 justify-between flex-shrink-0 z-20 relative',
          usesIntegratedTitlebar && 'app-region-drag',
          hasWindowsWindowControls && 'pr-[150px]',
        )}
      >
        <div className={cn(
          'flex items-center gap-2 min-w-0',
          hasMacTrafficLights && 'pl-[72px]',
        )}>
          <BrandLockup />
          <ProjectSwitcher
            projects={uiProjects}
            filterProjectId={effectiveFilterProjectId}
            setFilterProjectId={setFilterProjectId}
            onCreateProject={handleCreateProject}
            className={usesIntegratedTitlebar ? 'app-region-no-drag' : undefined}
          />
        </div>
        <div className={cn(
          'flex items-center gap-1',
          usesIntegratedTitlebar && 'app-region-no-drag',
        )}>
          <div className={usesIntegratedTitlebar ? 'app-region-no-drag' : undefined}>
            <TunnelButton />
          </div>
          <button
            onClick={() => useUIStore.getState().openSettings()}
            className={cn(
              'p-1.5 text-muted-foreground hover:text-foreground hover:bg-accent rounded-md transition-colors',
              usesIntegratedTitlebar && 'app-region-no-drag',
            )}
          >
            <Settings size={16} />
          </button>
        </div>
      </header>

      {/* === 主体双栏区域 === */}
      <div className="flex-1 flex overflow-hidden">
        {/* 左侧: TaskList */}
        <TaskList
          tasks={uiTasks}
          projects={uiProjects}
          selectedTaskId={effectiveSelectedTaskId}
          onSelectTask={handleSelectTask}
          onCreateSubtask={handleCreateSubtask}
          selectedParentTaskId={taskDetailData?.parentTaskId}
          filterProjectId={effectiveFilterProjectId}
          setFilterProjectId={setFilterProjectId}
          width={sidebarWidth}
          onCreateTask={handleCreateTask}
          onCreateProject={handleCreateProject}
          isCreateActive={!effectiveSelectedTaskId}
          onTaskStatusChange={handleTaskStatusChange}
          onDeleteTask={handleDeleteTask}
          onTaskPriorityChange={handleTaskPriorityChange}
          isLoading={isLoading && uiTasks.length === 0}
        />

        {/* 拖拽分隔线 */}
        <div
          onMouseDown={handleMouseDown}
          className="w-1 cursor-col-resize hover:bg-border active:bg-ring/40 transition-colors z-50 -ml-[2px] flex-shrink-0 h-full"
          title={t('Drag to resize')}
        />

        {/* 右侧: 内容岛屿（圆角面板，四周边框一致） */}
        <div className="flex-1 flex min-w-0 mb-2 mr-2 rounded-xl border border-border/50 bg-background overflow-hidden">
          {effectiveSelectedTaskId && taskDetailData ? (
            <Suspense fallback={<TaskDetailLoading />}>
              <TaskDetail
                task={taskDetailData}
                onSelectTask={handleSelectTask}
                onCreateSubtask={handleCreateSubtask}
                onDeleteTask={taskDetailData.projectArchivedAt ? undefined : handleDeleteTask}
                isDeleting={deleteTask.isPending}
                onTaskStatusChange={taskDetailData.projectArchivedAt ? undefined : handleTaskStatusChange}
                onTaskPriorityChange={taskDetailData.projectArchivedAt ? undefined : handleTaskPriorityChange}
                autoStartState={backgroundStarts[taskDetailData.id] ?? null}
                onAutoStartRecovered={handleAutoStartRecovered}
              />
            </Suspense>
          ) : effectiveSelectedTaskId && !taskDetailData ? (
            <div className="flex-1 flex items-center justify-center bg-background min-w-0">
              <span className="text-sm text-muted-foreground">{t('Loading...')}</span>
            </div>
          ) : (
            <div className="flex-1 flex flex-col items-center justify-center bg-background min-w-0 px-8 pb-[10vh]">
              <div className="w-full max-w-2xl flex flex-col items-center animate-[fadeInUp_0.5s_cubic-bezier(0.16,1,0.3,1)]">
                <h1 className="max-w-full text-center text-[26px] font-medium tracking-tight leading-snug text-foreground mb-6 break-words">{createTaskTitle}</h1>
                <CreateTaskInput
                  key={subtaskParent?.id ?? "root"}
                  parentTask={subtaskParent}
                  projects={createTaskProjectOptions}
                  providers={createTaskProviderOptions}
                  isProvidersLoading={isProvidersLoading}
                  onSubmit={handleSubmitTask}
                  defaultProjectId={defaultProjectId}
                  defaultProviderId={defaultProviderId}
                  onProjectChange={setCreateTaskProjectId}
                  createStep={createStep}
                />
              </div>
            </div>
          )}
        </div>
      </div>

      {/* === Modals === */}
      <CreateProjectModal
        isOpen={isCreateProjectOpen}
        onClose={handleCloseProjectModal}
      />
    </div>
  )
}
