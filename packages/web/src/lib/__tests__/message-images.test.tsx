// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { Streamdown } from 'streamdown'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { prepareMessageMarkdown } from '@/lib/message-intent'
import { messageLinkPlugins } from '@/lib/message-markdown-links'
import { createMessageStreamdownComponents } from '@/lib/streamdown-components'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('@/lib/i18n', () => ({ useI18n: () => ({ t: (value: string) => value }) }))

const WORKING_DIR = '/home/user/project'
let root: Root
let host: HTMLDivElement

// Renders a message the way LogStream and RoomTimeline do, with the real
// Streamdown pipeline (including its URL filter).
async function renderMessage(content: string, options: { sessionId?: string; messageId?: string; workingDir?: string } = {}) {
  const { sessionId = 'session-1', messageId = 'entry-1', workingDir = WORKING_DIR } = options
  const markdown = sessionId ? prepareMessageMarkdown(content) : content
  await act(async () => {
    root.render(
      <Streamdown
        rehypePlugins={messageLinkPlugins(workingDir)}
        components={createMessageStreamdownComponents({
          workingDir,
          downloadSessionId: sessionId || undefined,
          artifactMessageId: messageId,
        })}
      >
        {markdown}
      </Streamdown>,
    )
  })
}

function images() {
  return [...host.querySelectorAll('img')]
}

beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  document.body.innerHTML = ''
})

describe('images in agent messages', () => {
  it('shows an image download directive as a picture with a versioned download', async () => {
    await renderMessage('Here is the chart:\n::agent-download{file="output/chart (v1).png"}')

    const [image] = images()
    expect(image?.getAttribute('src')).toBe(
      '/api/sessions/session-1/artifacts/view?path=output%2Fchart+%28v1%29.png&message=entry-1',
    )
    expect(image?.getAttribute('alt')).toBe('chart (v1).png')
    expect(image?.getAttribute('loading')).toBe('lazy')
    const download = host.querySelector('a[download]')
    expect(download?.getAttribute('href')).toBe(
      '/api/sessions/session-1/artifacts/download?path=output%2Fchart+%28v1%29.png&message=entry-1',
    )
    expect(download?.getAttribute('download')).toBe('chart (v1).png')
    expect(host.textContent).toContain('Here is the chart:')
  })

  it('leaves no stray emphasis markers after a trailing directive', async () => {
    await renderMessage('Logo:\n\n::agent-download{file="output/logo.png"}')
    expect(host.textContent).not.toContain('_')

    await renderMessage('Report:\n\n::agent-download{file="output/report__final*.pdf"}')
    expect(host.textContent?.trim().endsWith('report__final*.pdf')).toBe(true)
    expect(host.querySelector('a[download]')?.getAttribute('href')).toBe(
      '/api/sessions/session-1/artifacts/download?path=output%2Freport__final*.pdf&message=entry-1',
    )
  })

  it('keeps other files as download links', async () => {
    await renderMessage('::agent-download{file="output/report.pdf"}')

    expect(images()).toHaveLength(0)
    const download = host.querySelector('a[download]')
    expect(download?.getAttribute('href')).toBe(
      '/api/sessions/session-1/artifacts/download?path=output%2Freport.pdf&message=entry-1',
    )
  })

  it('lays out neighbouring image directives in one paragraph', async () => {
    await renderMessage([
      'Renders:',
      '',
      '::agent-download{file="output/top.png"}',
      '',
      '::agent-download{file="output/bottom.png"}',
      '::agent-download{file="output/side.webp"}',
      'Done.',
    ].join('\n'))

    const paragraphs = images().map((image) => image.closest('p'))
    expect(paragraphs).toHaveLength(3)
    expect(new Set(paragraphs).size).toBe(1)
    expect(paragraphs[0]?.textContent).not.toContain('Done.')
    expect(host.textContent).toContain('Done.')
  })

  it('shows markdown images with workspace paths instead of blocking them', async () => {
    await renderMessage([
      '![relative](output/a.png)',
      '![dot](./output/b.png)',
      `![absolute](${WORKING_DIR}/output/c.png)`,
    ].join('\n\n'))

    expect(host.textContent).not.toContain('Image blocked')
    expect(images().map((image) => image.getAttribute('src'))).toEqual([
      '/api/sessions/session-1/artifacts/view?path=output%2Fa.png&message=entry-1',
      '/api/sessions/session-1/artifacts/view?path=output%2Fb.png&message=entry-1',
      '/api/sessions/session-1/artifacts/view?path=output%2Fc.png&message=entry-1',
    ])
  })

  it('reads the live workspace file when no session can serve a managed copy', async () => {
    await renderMessage('![shot](output/shot.png)', { sessionId: '' })

    const [image] = images()
    expect(image?.getAttribute('src')).toBe(
      '/api/files/image?workingDir=%2Fhome%2Fuser%2Fproject&path=output%2Fshot.png',
    )
    expect(host.querySelector('a[download]')).toBeNull()
  })

  it('leaves images outside the workspace and web images as they were', async () => {
    await renderMessage('![outside](/home/user/elsewhere/x.png)\n\n![web](https://example.com/y.png)')

    expect(images().map((image) => image.getAttribute('src'))).toEqual([
      '/api/files/image?path=%2Fhome%2Fuser%2Felsewhere%2Fx.png',
      'https://example.com/y.png',
    ])
  })

  it('falls back to a download link when the image cannot be shown', async () => {
    await renderMessage('::agent-download{file="output/missing.png"}')

    await act(async () => {
      images()[0]?.dispatchEvent(new Event('error'))
    })

    expect(images()).toHaveLength(0)
    const fallback = host.querySelector('a[download]')
    expect(fallback?.getAttribute('title')).toBe('Image preview unavailable')
    expect(fallback?.textContent).toContain('missing.png')
  })

  it('opens the full-size viewer from the preview and closes it again', async () => {
    await renderMessage('::agent-download{file="output/chart.png"}')

    const trigger = host.querySelector('button[aria-label="View image: chart.png"]') as HTMLButtonElement | null
    expect(trigger).not.toBeNull()
    await act(async () => trigger?.click())

    const dialog = document.body.querySelector('[role="dialog"]')
    expect(dialog).not.toBeNull()
    expect(dialog?.querySelector('img')?.getAttribute('src')).toBe(
      '/api/sessions/session-1/artifacts/view?path=output%2Fchart.png&message=entry-1',
    )
    const close = dialog?.querySelector('button[aria-label="Close"]') as HTMLButtonElement | null
    await act(async () => close?.click())
    expect(document.body.querySelector('[role="dialog"]')).toBeNull()
  })
})
