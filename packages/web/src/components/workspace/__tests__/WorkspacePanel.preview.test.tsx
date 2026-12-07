// @vitest-environment happy-dom
import { act, createRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LogType } from '@agent-tower/shared/log-adapter'
import { LogStream } from '../../agent/LogStream'
import { WorkspacePanel, type WorkspacePanelHandle } from '../WorkspacePanel'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../PreviewPanel', async () => {
  const ReactModule = await import('react')
  return {
    PreviewPanel: ({ navigationRequest }: { navigationRequest?: { id: number; source: { kind: string; url?: string; file?: string } } }) => ReactModule.createElement(
      'div',
      {
        'data-preview-request-id': navigationRequest?.id,
        'data-preview-url': navigationRequest?.source.url,
        'data-preview-file': navigationRequest?.source.file,
      },
      'Preview content',
    ),
  }
})

const { openFile } = vi.hoisted(() => ({ openFile: vi.fn() }))

vi.mock('../EditorView', async () => {
  const ReactModule = await import('react')
  return {
    EditorView: ReactModule.forwardRef((_props, ref) => {
      ReactModule.useImperativeHandle(ref, () => ({ openFile }))
      return ReactModule.createElement('div', null, 'Editor content')
    }),
  }
})

vi.mock('../TerminalTabs', () => ({ TerminalTabs: () => null }))
vi.mock('../ReviewView', () => ({ ReviewView: () => null }))
vi.mock('../HistoryView', () => ({ HistoryView: () => null }))
vi.mock('@/hooks/use-projects', () => ({ useProject: () => ({ data: null }) }))
vi.mock('@/lib/i18n', () => ({ useI18n: () => ({ t: (value: string) => value }) }))

describe('WorkspacePanel tab navigation', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    openFile.mockClear()
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
  })

  it('opens files from rendered session Markdown in the collapsed desktop editor', async () => {
    const tabRef = createRef<WorkspacePanelHandle>()
    const onOpenPreviewUrl = vi.fn()
    const workingDir = '/home/example/My Project'
    const content = [
      '[Absolute](</home/example/My Project/docs/handoff.md:12:3>)',
      '[Relative](docs/交接%20说明.md#L7)',
      '[Dot relative](./docs/report.md)',
      '[Filename](project-handoff.md)',
      '[Service](http://api:4000/health)',
      '[Local](localhost:5173)',
      '[Public](https://example.com/docs)',
      '[Application](/api/files/read)',
      '[Outside](/home/elsewhere/file.md)',
      '[Unsafe](javascript:alert%281%29)',
      '[Unsafe numeric](javascript:1)',
      '::agent-download{file="docs/handoff.md"}',
    ].join('\n\n')
    await act(async () => {
      root.render(<>
        <LogStream logs={[{ id: 'answer', type: LogType.Assistant, content }]}
          workingDir={workingDir} downloadSessionId="session-1" onOpenPreviewUrl={onOpenPreviewUrl}
          onOpenWorkspaceFile={(...args) => tabRef.current?.openFile(...args)} />
        <WorkspacePanel workingDir={workingDir} variant="rail" tabRef={tabRef} />
      </>)
    })
    expect(container.textContent).not.toContain('Editor content')
    function link(label: string) {
      const element = [...container.querySelectorAll('a')].find(anchor => anchor.textContent === label)
      if (!element) throw new Error('Missing rendered link ' + label)
      return element
    }
    for (const [label, path, line, column] of [
      ['Absolute', 'docs/handoff.md', 12, 3],
      ['Relative', 'docs/交接 说明.md', 7, undefined],
      ['Dot relative', 'docs/report.md', undefined, undefined],
      ['Filename', 'project-handoff.md', undefined, undefined],
    ] as const) {
      await act(async () => link(label).click())
      await vi.waitFor(() => expect(openFile).toHaveBeenLastCalledWith(path, line, column))
    }
    expect(container.textContent).toContain('Editor content')
    expect(onOpenPreviewUrl).not.toHaveBeenCalled()

    await act(async () => link('Service').click())
    await act(async () => link('Local').click())
    expect(onOpenPreviewUrl.mock.calls).toEqual([['http://api:4000/health'], ['http://localhost:5173/']])
    expect(link('Public').getAttribute('href')).toBe('https://example.com/docs')
    expect(link('Application').getAttribute('href')).toBe('/api/files/read')
    expect(container.querySelector('a[download="handoff.md"]')?.getAttribute('href'))
      .toBe('/api/sessions/session-1/artifacts/download?path=docs%2Fhandoff.md&message=answer')
    expect(container.querySelector('code[title="/home/elsewhere/file.md"]')).not.toBeNull()
    expect([...container.querySelectorAll('a')].some(anchor => anchor.textContent?.startsWith('Unsafe'))).toBe(false)
  })

  it.each(['rail', 'tabs'] as const)('opens Subtasks only on demand without a workspace (%s)', async (variant) => {
    const onCreate = vi.fn()
    await act(async () => {
      root.render(<WorkspacePanel variant={variant} gitAvailable={false} hideChanges={variant === 'tabs'}
        subtasks={<button onClick={onCreate}>Create child in panel</button>} />)
    })
    expect(container.textContent).not.toContain('Create child in panel')
    const subtaskTab = [...container.querySelectorAll('button')].find(button =>
      button.getAttribute('aria-label') === 'Subtasks' || button.textContent === 'Subtasks')!
    await act(async () => subtaskTab.click())
    const createButton = [...container.querySelectorAll('button')].find(button => button.textContent === 'Create child in panel')!
    expect(createButton).toBeTruthy()
    await act(async () => createButton.click())
    expect(onCreate).toHaveBeenCalledOnce()
    const previewTab = [...container.querySelectorAll('button')].find(button =>
      button.getAttribute('aria-label') === 'Preview' || button.textContent === 'Preview')!
    await act(async () => previewTab.click())
    expect(container.textContent).not.toContain('Create child in panel')
    expect(container.textContent).toContain('Preview content')
  })

  it('expands the desktop rail and forwards an imperative URL to Preview', async () => {
    const tabRef = createRef<WorkspacePanelHandle>()
    const onExpandedChange = vi.fn()
    let expanded = false
    const render = async () => {
      await act(async () => {
        root.render(
          <WorkspacePanel
            workspaceId="workspace-1"
            workingDir="/tmp/workspace-1"
            projectId="project-1"
            gitAvailable={false}
            variant="rail"
            expanded={expanded}
            onExpandedChange={onExpandedChange}
            tabRef={tabRef}
          />,
        )
      })
    }

    await render()
    await act(async () => {
      tabRef.current?.openPreview({ kind: 'web', url: 'http://localhost:4173/dashboard' })
    })

    expect(onExpandedChange).toHaveBeenCalledWith(true)
    expanded = true
    await render()

    const preview = container.querySelector('[data-preview-url]')
    expect(preview?.getAttribute('data-preview-url')).toBe('http://localhost:4173/dashboard')
  })

  it('opens Preview from a declarative mobile request', async () => {
    await act(async () => {
      root.render(
        <WorkspacePanel
          workspaceId="workspace-1"
          workingDir="/tmp/workspace-1"
          projectId="project-1"
          gitAvailable={false}
          hideChanges
          previewRequest={{
            id: 7,
            source: { kind: 'web', url: 'http://127.0.0.1:3000/login' },
          }}
        />,
      )
    })

    const preview = container.querySelector('[data-preview-url]')
    expect(preview?.getAttribute('data-preview-request-id')).toBe('7')
    expect(preview?.getAttribute('data-preview-url')).toBe('http://127.0.0.1:3000/login')
  })
})
