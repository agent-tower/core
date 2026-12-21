import { useCallback, useEffect, useRef, useState } from 'react'
import { useStickToBottom } from 'use-stick-to-bottom'
import { ArrowDown, ArrowUp, Loader2, Paperclip, Square } from 'lucide-react'
import { SessionStatus, type RuntimeType } from '@agent-tower/shared'
import { LogStream } from './LogStream'
import { TodoPanel } from './TodoPanel'
import { TokenUsageIndicator } from './TokenUsageBar'
import { RuntimePermissionPrompt } from './RuntimePermissionPrompt'
import { LogViewBoundary } from '@/components/errors'
import { ProviderSelector } from '@/components/task/ProviderSelector'
import { getSelectedProviderStartIssue } from '@/components/provider/provider-draft'
import { AttachmentPreview } from '@/components/ui/AttachmentPreview'
import { useAttachments } from '@/hooks/use-attachments'
import type { ProviderWithAvailability } from '@/hooks/use-providers'
import { useTodos } from '@/hooks/use-todos'
import { useTokenUsage, type TokenUsageInfo } from '@/hooks/useTokenUsage'
import { useNormalizedLogs } from '@/lib/socket/hooks/useNormalizedLogs'
import { useSessionActivity } from '@/hooks/use-sessions'
import { useI18n } from '@/lib/i18n'
import { cn } from '@/lib/utils'

export interface AgentSessionSendInput {
  message: string
  providerId?: string
  attachmentIds?: string[]
}

interface AgentSessionPanelProps {
  sessionId: string
  sessionStatus?: SessionStatus | string
  sessionStartedAt?: string | number | null
  sessionEndedAt?: string | number | null
  agentType: string
  runtimeType?: RuntimeType | string
  providerId?: string | null
  providers: ProviderWithAvailability[]
  initialTokenUsage?: TokenUsageInfo | null
  onProviderChange?: (providerId: string) => void
  onSend: (input: AgentSessionSendInput) => Promise<void>
  onStop: () => Promise<void>
  onExit?: (exitCode: number) => void
  isSending?: boolean
  isStopping?: boolean
  canStop?: boolean
  className?: string
}

export function AgentSessionPanel({
  sessionId,
  sessionStatus,
  sessionStartedAt,
  sessionEndedAt,
  agentType,
  runtimeType,
  providerId,
  providers,
  initialTokenUsage,
  onProviderChange,
  onSend,
  onStop,
  onExit,
  isSending = false,
  isStopping = false,
  canStop,
  className,
}: AgentSessionPanelProps) {
  const { t } = useI18n()
  const [input, setInput] = useState('')
  const [selectedProviderId, setSelectedProviderId] = useState(providerId ?? '')
  const selectedProviderIssue = getSelectedProviderStartIssue(providers, selectedProviderId || providerId)
  const [isDragOver, setIsDragOver] = useState(false)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const inputContainerRef = useRef<HTMLDivElement>(null)
  const sendingRef = useRef(false)
  const { scrollRef, contentRef, isAtBottom, scrollToBottom, stopScroll } = useStickToBottom({
    initial: 'instant',
    resize: 'smooth',
  })

  const {
    isConnected,
    isLoadingSnapshot,
    isOutputActive,
    lastExitAt,
    logs,
    entries,
    attach,
    summary: logSummary,
    olderHistory,
  } = useNormalizedLogs({
    sessionId,
    // LogStream below gets the same session and loads omitted tool outputs.
    logView: 'light',
    sessionStatus,
    sessionStartedAt,
    sessionEndedAt,
    onExit,
  })

  // A log window falls back to the conversation's latest todos and token usage.
  const { todos } = useTodos(entries, logSummary?.todos)
  const tokenUsage = useTokenUsage(logs, initialTokenUsage, logSummary?.tokenUsage)
  const {
    files: attachmentFiles,
    addFiles,
    removeFile,
    clear: clearAttachments,
    getDoneAttachments,
    hasFiles: hasAttachments,
    isUploading,
  } = useAttachments()

  const { isActive: isSessionActive, isCancelling: isSessionCancelling } = useSessionActivity(sessionId, sessionStatus)
  const canStopSession = canStop ?? isSessionActive

  useEffect(() => {
    setSelectedProviderId(providerId ?? '')
  }, [providerId])

  useEffect(() => {
    if (sessionId && isConnected) {
      attach()
    }
  }, [sessionId, isConnected, attach])

  const handleProviderSelect = useCallback((nextProviderId: string) => {
    setSelectedProviderId(nextProviderId)
    onProviderChange?.(nextProviderId)
  }, [onProviderChange])

  const resetTextareaHeight = useCallback(() => {
    if (textareaRef.current) {
      textareaRef.current.style.height = '60px'
    }
  }, [])

  const handleInput = useCallback((event: React.ChangeEvent<HTMLTextAreaElement>) => {
    setInput(event.target.value)
    const el = event.target
    el.style.height = 'auto'
    el.style.height = `${Math.max(60, Math.min(el.scrollHeight, 300))}px`
  }, [])

  const handleSend = useCallback(async () => {
    if (
      (!input.trim() && !hasAttachments)
      || sendingRef.current
      || isSending
      || isStopping
      || isSessionCancelling
      || isUploading
      || selectedProviderIssue
    ) return
    sendingRef.current = true

    const attachmentIds = getDoneAttachments().map((attachment) => attachment.id)
    const message = input.trim() || (attachmentIds.length ? ' ' : '')

    setInput('')
    clearAttachments()
    resetTextareaHeight()

    try {
      await onSend({
        message,
        providerId: selectedProviderId || undefined,
        attachmentIds,
      })
      await attach()
      requestAnimationFrame(() => scrollToBottom('smooth'))
    } catch {
      // The immutable submission and its retry action remain in the message list.
    } finally {
      sendingRef.current = false
    }
  }, [
    input,
    hasAttachments,
    isSending,
    isStopping,
    isSessionCancelling,
    isUploading,
    getDoneAttachments,
    clearAttachments,
    resetTextareaHeight,
    onSend,
    selectedProviderId,
    selectedProviderIssue,
    attach,
    scrollToBottom,
  ])

  const handleStop = useCallback(async () => {
    if (!canStopSession || isStopping || isSessionCancelling) return
    await onStop()
  }, [canStopSession, isStopping, isSessionCancelling, onStop])

  const handleFileInputChange = useCallback((event: React.ChangeEvent<HTMLInputElement>) => {
    const fileList = event.target.files
    if (fileList && fileList.length > 0) {
      addFiles(Array.from(fileList))
    }
    event.target.value = ''
  }, [addFiles])

  const handlePaste = useCallback((event: React.ClipboardEvent) => {
    const items = event.clipboardData.items
    const files: File[] = []
    for (const item of items) {
      if (item.kind === 'file') {
        const file = item.getAsFile()
        if (file) files.push(file)
      }
    }
    if (files.length > 0) {
      event.preventDefault()
      addFiles(files)
    }
  }, [addFiles])

  const handleDragOver = useCallback((event: React.DragEvent) => {
    event.preventDefault()
    setIsDragOver(true)
  }, [])

  const handleDragLeave = useCallback((event: React.DragEvent) => {
    event.preventDefault()
    setIsDragOver(false)
  }, [])

  const handleDrop = useCallback((event: React.DragEvent) => {
    event.preventDefault()
    setIsDragOver(false)
    const fileList = event.dataTransfer.files
    if (fileList.length > 0) {
      addFiles(Array.from(fileList))
    }
  }, [addFiles])

  return (
    <div className={cn('relative flex min-h-0 flex-1 flex-col bg-background', className)}>
      <div className="relative min-h-0 flex-1">
        <div ref={scrollRef} className="h-full overflow-y-auto scrollbar-app-thin px-6 pb-4 pt-6">
          <div ref={contentRef} className="mx-auto w-full min-w-0 max-w-4xl">
            {isLoadingSnapshot ? (
              <div className="flex items-center justify-center gap-3 py-12 text-muted-foreground">
                <svg className="h-5 w-5 animate-spin motion-reduce:[animation-duration:2.4s]" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
                  <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                  <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
                </svg>
                <span className="text-sm">{t('Loading logs...')}</span>
              </div>
            ) : logs.length === 0 && !sessionId ? (
              <div className="py-8 text-center text-muted-foreground">
                {isSessionActive ? t('Waiting for agent output...') : t('No logs recorded for this session.')}
              </div>
            ) : (
              <LogViewBoundary>
                <LogStream
                  logs={logs}
                  sessionId={sessionId}
                  downloadSessionId={sessionId}
                  isOutputActive={isOutputActive}
                  lastExitAt={lastExitAt}
                  onUserToggleDetails={stopScroll}
                  scrollElementRef={scrollRef}
                  olderHistory={olderHistory}
                />
              </LogViewBoundary>
            )}
          </div>
        </div>

        {!isAtBottom && (
          <button
            type="button"
            onClick={() => scrollToBottom()}
            className="absolute bottom-3 left-1/2 z-10 flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-border bg-background/90 px-3 py-1.5 text-xs text-muted-foreground shadow-raised backdrop-blur-sm transition-all hover:bg-background hover:text-foreground"
            aria-label={t('Scroll to bottom')}
          >
            <ArrowDown size={14} />
            <span>{t('Back to bottom')}</span>
          </button>
        )}
      </div>

      {todos.length > 0 && (
        <div className="shrink-0 border-t border-border/60 bg-background px-6 pb-1 pt-2">
          <div className="mx-auto max-w-4xl">
            <TodoPanel todos={todos} />
          </div>
        </div>
      )}

      <div
        className="z-10 w-full shrink-0 border-t border-transparent bg-background p-6 pb-6 pt-2"
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        <div className="mx-auto max-w-4xl">
          <RuntimePermissionPrompt sessionId={sessionId} />
          <div
            ref={inputContainerRef}
            className={cn(
              'relative rounded-xl border bg-background transition-colors duration-200 hover:border-ring/40 focus-within:border-ring/60',
              isDragOver ? 'border-foreground/40 bg-foreground/[0.02]' : 'border-border',
            )}
          >
            <AttachmentPreview files={attachmentFiles} onRemove={removeFile} />

            <textarea
              ref={textareaRef}
              value={input}
              onChange={handleInput}
              onPaste={handlePaste}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.shiftKey && !event.repeat && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
                  event.preventDefault()
                  handleSend()
                }
              }}
              rows={1}
              placeholder={isDragOver ? t('Drop files here...') : sessionId && !isSessionActive ? t('Continue conversation...') : t('Message Agent...')}
              className="w-full resize-none border-none bg-transparent px-4 pb-2 pt-4 text-sm leading-relaxed text-foreground placeholder-muted-foreground/70 focus:outline-none"
              style={{ minHeight: '60px', maxHeight: '300px' }}
            />

            <input
              ref={fileInputRef}
              type="file"
              multiple
              className="hidden"
              onChange={handleFileInputChange}
            />

            <div className="flex items-center justify-between px-2 pb-2 pt-1">
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  disabled={isUploading}
                  className="rounded-lg p-2 text-muted-foreground transition-colors hover:bg-muted hover:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-50"
                  title={t('Upload file')}
                >
                  <Paperclip size={18} />
                </button>
              </div>

              <div className="flex items-center gap-2">
                <ProviderSelector
                  providers={providers}
                  currentProviderId={selectedProviderId}
                  agentType={agentType}
                  runtimeType={runtimeType}
                  onSelect={handleProviderSelect}
                />
                <TokenUsageIndicator usage={tokenUsage} />
                {canStopSession && isSessionActive && !isSending && !input.trim() && !hasAttachments ? (
                  <button
                    type="button"
                    onClick={handleStop}
                    disabled={isStopping || isSessionCancelling}
                    className="rounded-lg bg-destructive-ink p-2 text-white transition-all duration-200 hover:bg-destructive-ink/90 disabled:opacity-50"
                    title={t('Stop')}
                    aria-label={t('Stop')}
                  >
                    <Square size={14} />
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={handleSend}
                    disabled={
                      (!input.trim() && !hasAttachments)
                      || isUploading
                      || isSending
                      || isStopping
                      || isSessionCancelling
                      || !!selectedProviderIssue
                    }
                    className={cn(
                      'rounded-lg p-2 transition-all duration-200',
                      (input.trim() || hasAttachments)
                        && !isUploading
                        && !isSending
                        && !isStopping
                        && !isSessionCancelling
                        && !selectedProviderIssue
                        ? 'bg-primary text-primary-foreground hover:bg-primary/90'
                        : 'cursor-not-allowed bg-transparent text-muted-foreground',
                    )}
                    title={t(isSending ? '发送中...' : 'Send')}
                    aria-label={t(isSending ? '发送中...' : 'Send')}
                    aria-busy={isSending}
                  >
                    {isSending ? <Loader2 size={18} className="animate-spin" /> : <ArrowUp size={18} />}
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
