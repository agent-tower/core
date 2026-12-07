import { useState, type MouseEvent } from 'react'
import { Dialog as DialogPrimitive } from 'radix-ui'
import { Download, ImageOff, X } from 'lucide-react'
import { textLinkClassName } from '@/design-system'
import { useI18n } from '@/lib/i18n'
import { agentArtifactDownloadUrl, agentArtifactViewUrl } from '@/lib/message-intent'
import { workspaceImageUrl } from '@/lib/message-resource'
import { cn } from '@/lib/utils'

export interface AgentImageProps {
  /** Path relative to the session working directory. */
  file: string
  alt?: string
  /** Session that shared the image; its managed copy outlives the workspace. */
  sessionId?: string
  /** Message that shows the image; it keeps the version it first showed. */
  messageId?: string
  /** Fallback without a session: read the live workspace file. */
  workingDir?: string
}

/**
 * An image an agent shared in a message: a preview that opens a full-size
 * viewer, plus a download button. Renders only inline elements because
 * markdown places it inside a paragraph.
 */
export function AgentImage({ file, alt, sessionId, messageId, workingDir }: AgentImageProps) {
  const { t } = useI18n()
  const [status, setStatus] = useState<'loading' | 'loaded' | 'failed'>('loading')
  const [open, setOpen] = useState(false)
  const name = file.split('/').at(-1) ?? file
  const label = alt || name
  const src = sessionId
    ? agentArtifactViewUrl(sessionId, file, messageId)
    : workingDir
      ? workspaceImageUrl(workingDir, file)
      : null
  const downloadHref = sessionId ? agentArtifactDownloadUrl(sessionId, file, messageId) : undefined

  if (!src) return <code title={file}>{file}</code>

  if (status === 'failed') {
    const content = (
      <>
        <ImageOff className="size-4 shrink-0" aria-hidden />
        <span className="truncate">{name}</span>
      </>
    )
    const className = textLinkClassName('inline-flex max-w-full items-center gap-1.5 align-middle font-medium')
    return downloadHref
      ? <a href={downloadHref} download={name} title={t('Image preview unavailable')} className={className}>{content}</a>
      : <span title={t('Image preview unavailable')} className={className}>{content}</span>
  }

  return (
    <span className="my-1 mr-2 inline-flex max-w-full flex-col align-top" data-agent-image={file}>
      <button
        type="button"
        onClick={(event) => {
          event.stopPropagation()
          setOpen(true)
        }}
        title={t('View image')}
        aria-label={`${t('View image')}: ${name}`}
        className="block max-w-full cursor-zoom-in overflow-hidden rounded-lg border border-border bg-muted/40 transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
      >
        <img
          src={src}
          alt={label}
          loading="lazy"
          decoding="async"
          onLoad={() => setStatus('loaded')}
          onError={() => setStatus('failed')}
          className={cn('block max-h-64 max-w-full object-contain', status === 'loading' && 'h-40 w-56')}
        />
      </button>
      <span className="mt-1 flex max-w-full items-center gap-1 text-xs leading-5 text-muted-foreground">
        <span className="min-w-0 truncate" title={file}>{name}</span>
        {downloadHref && (
          <a
            href={downloadHref}
            download={name}
            title={t('Download file')}
            aria-label={`${t('Download file')}: ${name}`}
            className="shrink-0 rounded p-0.5 transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
          >
            <Download className="size-3.5" aria-hidden />
          </a>
        )}
      </span>
      <AgentImageViewer
        open={open}
        onOpenChange={setOpen}
        src={src}
        name={name}
        alt={label}
        downloadHref={downloadHref}
      />
    </span>
  )
}

function AgentImageViewer({
  open,
  onOpenChange,
  src,
  name,
  alt,
  downloadHref,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  src: string
  name: string
  alt: string
  downloadHref?: string
}) {
  const { t } = useI18n()
  // The viewer is portaled, but React still bubbles its events to the message.
  const handleContentClick = (event: MouseEvent<HTMLDivElement>) => {
    event.stopPropagation()
    if (event.target === event.currentTarget) onOpenChange(false)
  }

  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-[60] bg-inverse/90 duration-200 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=closed]:animate-out data-[state=closed]:fade-out-0" />
        <DialogPrimitive.Content
          aria-describedby={undefined}
          onClick={handleContentClick}
          className="fixed inset-0 z-[60] flex flex-col items-center justify-center gap-3 p-4 outline-none"
        >
          <DialogPrimitive.Title className="sr-only">{name}</DialogPrimitive.Title>
          <img src={src} alt={alt} className="max-h-[82vh] max-w-[92vw] rounded-lg object-contain" />
          <span className="flex max-w-full items-center gap-3 text-sm text-inverse-foreground">
            <span className="max-w-[70vw] truncate">{name}</span>
            {downloadHref && (
              <a
                href={downloadHref}
                download={name}
                className="inline-flex shrink-0 items-center gap-1 rounded-md bg-inverse-foreground/10 px-2 py-1 text-xs hover:bg-inverse-foreground/20"
              >
                <Download size={13} aria-hidden />
                {t('Download file')}
              </a>
            )}
          </span>
          <DialogPrimitive.Close
            aria-label={t('Close')}
            className="absolute right-4 top-4 rounded-full bg-inverse-foreground/10 p-2 text-inverse-foreground transition-colors hover:bg-inverse-foreground/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
          >
            <X size={20} aria-hidden />
          </DialogPrimitive.Close>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  )
}
