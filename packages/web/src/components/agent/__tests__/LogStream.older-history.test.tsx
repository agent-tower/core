// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionMessageDelivery } from '@agent-tower/shared'
import { type LogEntry, LogType } from '@agent-tower/shared/log-adapter'
import type { OlderLogHistory } from '@/stores/conversation-window'
import { apiClient } from '@/lib/api-client'
import { LogStream } from '../LogStream'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('streamdown', () => ({
  defaultRehypePlugins: {},
  Streamdown: ({ children }: { children: React.ReactNode }) => <div data-markdown>{children}</div>,
}))
vi.mock('@streamdown/mermaid', () => ({ mermaid: () => null }))
vi.mock('@/lib/i18n', () => ({ useI18n: () => ({ t: (source: string) => source }) }))
vi.mock('@/hooks/use-session-translations', async original => ({
  ...await original<typeof import('@/hooks/use-session-translations')>(),
  useSessionTranslations: () => ({ overlays: [] }),
}))
vi.mock('@/hooks/use-translation-settings', async original => ({
  ...await original<typeof import('@/hooks/use-translation-settings')>(),
  useTranslationSettings: () => ({ data: { enabled: false }, isError: false }),
}))
vi.mock('@/lib/api-client', async original => ({
  ...await original<typeof import('@/lib/api-client')>(),
  apiClient: { post: vi.fn(), get: vi.fn() },
}))
vi.mock('@/lib/socket/manager', () => ({ socketManager: { connect: () => ({ on: vi.fn(), off: vi.fn() }) } }))

const ROW_HEIGHT = 40

function info(id: string, content = id, timestamp = 1_000): LogEntry {
  return { id, type: LogType.Info, content, timestamp }
}

function history(overrides: Partial<OlderLogHistory> = {}): OlderLogHistory {
  return { hasOlder: true, isLoading: false, error: false, load: vi.fn(), offset: 300, firstLoadedAt: 1_000, ...overrides }
}

function createScrollElement(viewportHeight = 800): HTMLDivElement {
  const element = document.createElement('div')
  Object.defineProperty(element, 'clientHeight', { value: viewportHeight, configurable: true })
  Object.defineProperty(element, 'offsetHeight', { value: viewportHeight, configurable: true })
  Object.defineProperty(element, 'scrollHeight', { value: viewportHeight, configurable: true })
  element.scrollTop = 0
  return element
}

/** happy-dom's `ResizeObserver` never reports; tests deliver resizes by hand. */
class ControllableResizeObserver {
  static instances: ControllableResizeObserver[] = []
  readonly targets = new Set<Element>()
  private readonly callback: ResizeObserverCallback

  constructor(callback: ResizeObserverCallback) {
    this.callback = callback
    ControllableResizeObserver.instances.push(this)
  }

  observe = (target: Element) => { this.targets.add(target) }
  unobserve = (target: Element) => { this.targets.delete(target) }
  disconnect = () => { this.targets.clear() }
  emit = () => {
    const entries = [...this.targets].map((target) => ({ target }) as ResizeObserverEntry)
    if (entries.length) this.callback(entries, this as unknown as ResizeObserver)
  }
}

describe('LogStream older history row', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
  })

  const render = async (olderHistory?: OlderLogHistory) => {
    await act(async () => {
      root.render(<LogStream logs={[{ id: 'a', type: LogType.Assistant, content: 'first loaded', timestamp: 1_000 }]} isOutputActive={false} olderHistory={olderHistory} />)
    })
  }
  const row = () => container.querySelector('[data-older-history]')
  const button = (label: string) => [...container.querySelectorAll('button')].find((item) => item.textContent === label)

  it('offers a button that loads earlier messages in the non-virtualized list', async () => {
    const older = history()
    await render(older)

    // happy-dom cannot measure a viewport, so the list is not virtualized here.
    expect(container.querySelector('[data-index]')).toBeNull()
    expect(container.firstElementChild?.querySelector('[data-at-row]')?.getAttribute('data-at-row')).toBe('older-history')
    expect(row()?.textContent).toBe('Load earlier messages')
    expect(older.load).not.toHaveBeenCalled()

    await act(async () => { button('Load earlier messages')?.click() })
    expect(older.load).toHaveBeenCalledTimes(1)
  })

  it('shows the loading state without a button', async () => {
    await render(history({ isLoading: true }))

    expect(row()?.querySelector('[role="status"]')?.textContent).toBe('Loading earlier messages…')
    expect(row()?.querySelector('button')).toBeNull()
  })

  it('shows a failure with a retry button', async () => {
    const older = history({ error: true })
    await render(older)

    expect(row()?.querySelector('[role="alert"]')?.textContent).toContain("Couldn't load earlier messages.")
    await act(async () => { button('Retry')?.click() })
    expect(older.load).toHaveBeenCalledTimes(1)
  })

  it('has no row once the beginning is loaded or without a window', async () => {
    await render(history({ hasOlder: false, offset: 0 }))
    expect(row()).toBeNull()

    await render(undefined)
    expect(row()).toBeNull()
    expect(container.textContent).toContain('first loaded')
  })
})

describe('LogStream loading older pages on scroll', () => {
  let container: HTMLDivElement
  let root: Root
  let scrollElement: HTMLDivElement
  /** Where the top of the log sits relative to the viewport top (negative when scrolled past it). */
  let logTop = 0
  const originalGetBoundingClientRect = Element.prototype.getBoundingClientRect

  beforeEach(() => {
    logTop = 0
    ControllableResizeObserver.instances.length = 0
    vi.stubGlobal('ResizeObserver', ControllableResizeObserver)
    scrollElement = createScrollElement()
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    Element.prototype.getBoundingClientRect = function (this: Element) {
      const top = this === container.firstElementChild ? logTop : 0
      return { x: 0, y: top, top, left: 0, right: 0, bottom: top + ROW_HEIGHT, width: 0, height: ROW_HEIGHT, toJSON: () => ({}) } as DOMRect
    }
  })

  afterEach(() => {
    act(() => root.unmount())
    Element.prototype.getBoundingClientRect = originalGetBoundingClientRect
    vi.unstubAllGlobals()
    container.remove()
  })

  const logs = Array.from({ length: 60 }, (_, index) => info(`info-${index}`))
  const render = async (olderHistory: OlderLogHistory) => {
    await act(async () => {
      root.render(<LogStream logs={logs} isOutputActive scrollElementRef={{ current: scrollElement }} olderHistory={olderHistory} />)
    })
  }
  const scroll = async () => {
    await act(async () => { scrollElement.dispatchEvent(new Event('scroll')) })
  }

  const readerInput = async (target: EventTarget, type: string) => {
    await act(async () => { target.dispatchEvent(new Event(type)) })
  }

  it('loads when the reader scrolls within a viewport of the top, never on its own', async () => {
    const older = history()
    await render(older)
    expect(container.querySelector('[data-index]')).not.toBeNull()
    expect(older.load).not.toHaveBeenCalled()

    // Landing at the bottom, measurements and prepends scroll too: no load
    // before the reader acts, even near the top of a short window.
    logTop = -100
    await scroll()
    expect(older.load).not.toHaveBeenCalled()

    await readerInput(scrollElement, 'wheel')
    logTop = -2_000
    await scroll()
    expect(older.load).not.toHaveBeenCalled()

    logTop = -700
    await scroll()
    expect(older.load).toHaveBeenCalledTimes(1)
  })

  it('counts touch, pointer and keyboard input as the reader acting', async () => {
    for (const [target, type] of [[scrollElement, 'touchstart'], [scrollElement, 'pointerdown'], [window, 'keydown']] as const) {
      const older = history()
      await act(async () => root.unmount())
      root = createRoot(container)
      await render(older)
      await readerInput(target, type)
      logTop = -100
      await scroll()
      expect(older.load).toHaveBeenCalledTimes(1)
    }
  })

  it('does not load while a page is loading, after a failure or without older history', async () => {
    await readerInput(scrollElement, 'wheel')
    for (const state of [{ isLoading: true }, { error: true }, { hasOlder: false }]) {
      const older = history(state)
      await render(older)
      await scroll()
      expect(older.load).not.toHaveBeenCalled()
    }
  })
})

describe('LogStream keeps the reader in place when older entries are prepended', () => {
  let container: HTMLDivElement
  let root: Root
  let scrollElement: HTMLDivElement
  const originalGetBoundingClientRect = Element.prototype.getBoundingClientRect
  /** Content marker → rendered height. */
  const rowHeights = new Map<string, number>()

  beforeEach(() => {
    ControllableResizeObserver.instances.length = 0
    rowHeights.clear()
    vi.stubGlobal('ResizeObserver', ControllableResizeObserver)
    Element.prototype.getBoundingClientRect = function (this: Element) {
      const text = this.textContent ?? ''
      let height = ROW_HEIGHT
      for (const [marker, value] of rowHeights) {
        if (text.includes(marker)) {
          height = value
          break
        }
      }
      return { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: height, width: 0, height, toJSON: () => ({}) } as DOMRect
    }
    scrollElement = createScrollElement()
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    Element.prototype.getBoundingClientRect = originalGetBoundingClientRect
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    container.remove()
  })

  /** Info entries `[from, to)`; every one at least as tall as `ROW_HEIGHT`. */
  const range = (from: number, to: number) => Array.from({ length: to - from }, (_, index) => info(`info-${from + index}`, `line ${from + index}`))
  const render = async (logs: LogEntry[], olderHistory: OlderLogHistory) => {
    await act(async () => {
      root.render(<LogStream logs={logs} isOutputActive scrollElementRef={{ current: scrollElement }} olderHistory={olderHistory} />)
    })
  }
  const scrollTo = async (top: number) => {
    await act(async () => {
      scrollElement.scrollTop = top
      scrollElement.dispatchEvent(new Event('scroll'))
    })
  }
  const rowNode = (key: string) => container.querySelector<HTMLElement>(`[data-at-row="${key}"]`)
  /** Where the row sits in the viewport: what the reader sees. */
  const viewportOffset = (key: string) => Number.parseFloat(rowNode(key)?.style.top ?? 'NaN') - scrollElement.scrollTop
  /** The rendered row that holds the viewport's top edge. */
  const firstVisibleRow = () => {
    const top = scrollElement.scrollTop
    const rows = [...container.querySelectorAll<HTMLElement>('[data-index]')]
      .map((node) => ({ key: node.dataset.atRow ?? '', start: Number.parseFloat(node.style.top) }))
      .filter((row) => row.start <= top)
      .sort((a, b) => b.start - a.start)
    return rows[0]?.key ?? ''
  }
  const infoNumber = (key: string) => Number(key.replace('item:info-', ''))
  /**
   * Waits past the virtualizer's scroll-end callback (150 ms after the last
   * scroll event), which reports the last position a scroll event showed it.
   */
  const settle = async () => {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 200)) })
  }
  const resizeRow = async (key: string, marker: string, height: number) => {
    const node = rowNode(key)
    expect(node).not.toBeNull()
    rowHeights.set(marker, height)
    const observer = ControllableResizeObserver.instances.find((candidate) => candidate.targets.has(node as Element))
    expect(observer).toBeDefined()
    await act(async () => { observer?.emit() })
  }

  it('keeps the first visible row where it was, also while the new rows are measured', async () => {
    await render(range(100, 200), history({ offset: 100 }))
    // Rows: older-history, the turn summary, then info-100…
    await scrollTo(2_000)
    const anchor = firstVisibleRow()
    expect(anchor).toMatch(/^item:info-1\d\d$/)
    const anchorNode = rowNode(anchor)
    const before = viewportOffset(anchor)
    const scrolledBefore = scrollElement.scrollTop

    // A page of 100 entries arrives; the new rows start at their estimated height.
    await render(range(0, 200), history({ offset: 0, hasOlder: false }))
    await settle()

    expect(Math.abs(viewportOffset(anchor) - before)).toBeLessThanOrEqual(2)
    // Pushed down by about the new rows, never towards the bottom of the list.
    expect(scrollElement.scrollTop - scrolledBefore).toBeGreaterThan(90 * 32)
    // The row was not remounted and the list stayed windowed.
    expect(rowNode(anchor)).toBe(anchorNode)
    expect(container.querySelectorAll('[data-index]').length).toBeLessThan(60)
    expect(container.querySelector('[data-older-history]')).toBeNull()

    // Rows above the reader get measured later (here: taller than estimated).
    const above = infoNumber(anchor)
    await resizeRow(`item:info-${above - 3}`, `line ${above - 3}`, ROW_HEIGHT + 120)
    await resizeRow(`item:info-${above - 5}`, `line ${above - 5}`, ROW_HEIGHT + 60)
    expect(Math.abs(viewportOffset(anchor) - before)).toBeLessThanOrEqual(2)
  })

  it('keeps a row that is partly above the viewport where it was', async () => {
    await render(range(100, 200), history({ offset: 100 }))
    await scrollTo(2_010)
    const anchor = firstVisibleRow()
    const before = viewportOffset(anchor)
    expect(before).toBeLessThan(0)

    await render(range(50, 200), history({ offset: 50 }))

    expect(Math.abs(viewportOffset(anchor) - before)).toBeLessThanOrEqual(2)
  })

  /** Turns as the server pages them: a user message and the answer, at absolute indices. */
  const turns = (from: number, to: number) => {
    const logs: LogEntry[] = []
    for (let index = from; index < to; index += 2) {
      logs.push({ id: `u${index}`, type: LogType.User, content: `question ${index}`, timestamp: 1_000 + index })
      logs.push({ id: `a${index + 1}`, type: LogType.Assistant, content: `answer ${index + 1}`, timestamp: 1_001 + index })
    }
    return logs
  }
  const renderTurns = async (logs: LogEntry[], olderHistory: OlderLogHistory) => {
    await act(async () => {
      root.render(<LogStream logs={logs} isOutputActive={false} scrollElementRef={{ current: scrollElement }} olderHistory={olderHistory} />)
    })
  }

  it('keeps the first message in place when a page arrives while the reader is at the top', async () => {
    await renderTurns(turns(100, 200), history({ offset: 100 }))
    await scrollTo(0)
    // The "earlier messages" row (40px) sits above the first question.
    const before = viewportOffset('user:u100')
    expect(before).toBe(ROW_HEIGHT)

    // 25 older turns arrive; the rows right above the reader are partly
    // visible and measure differently from their estimates (72/44/32px).
    await renderTurns(turns(50, 200), history({ offset: 50 }))
    await settle()

    expect(viewportOffset('user:u100')).toBe(before)
    expect(scrollElement.scrollTop).toBeGreaterThan(20 * 3 * ROW_HEIGHT)
    expect(rowNode('item:a99')).not.toBeNull()

    // Content above the reader that changes size later moves nothing either.
    await resizeRow('user:u98', 'question 98', 200)
    await resizeRow('item:a99', 'answer 99', 90)
    expect(viewportOffset('user:u100')).toBe(before)
  })

  it('also keeps the reader in place for rows measured long after the page arrived', async () => {
    await renderTurns(turns(100, 200), history({ offset: 100 }))
    await scrollTo(0)
    await renderTurns(turns(50, 200), history({ offset: 50 }))
    await settle()
    const before = viewportOffset('user:u100')

    // Drawing long messages can block the main thread for seconds; the
    // measurements that follow must not move the reader either.
    const now = performance.now()
    vi.spyOn(performance, 'now').mockReturnValue(now + 60_000)
    await resizeRow('item:a99', 'answer 99', 400)
    await resizeRow('user:u98', 'question 98', 300)

    expect(viewportOffset('user:u100')).toBe(before)
  })

  it('lets the reader take over: a scroll gesture ends the compensation of rows above', async () => {
    await renderTurns(turns(100, 200), history({ offset: 100 }))
    await scrollTo(0)
    await renderTurns(turns(50, 200), history({ offset: 50 }))
    const before = viewportOffset('user:u100')

    await act(async () => { scrollElement.dispatchEvent(new Event('wheel')) })
    // A partly visible row above that grows now follows the usual policy:
    // it grows into the viewport instead of moving the reader's view.
    await resizeRow('item:a99', 'answer 99', 90)

    expect(viewportOffset('user:u100')).toBe(before + 50)
  })

  it('does not move the reader when the offset does not go down', async () => {
    const logs = range(100, 160)
    await render(logs, history({ offset: 100 }))
    await scrollTo(1_000)
    const before = viewportOffset('item:info-120')

    await render([...logs, info('info-160', 'appended')], history({ offset: 100 }))

    expect(scrollElement.scrollTop).toBe(1_000)
    expect(viewportOffset('item:info-120')).toBe(before)
  })
})

describe('LogStream delivery bubbles while older pages are not loaded', () => {
  let container: HTMLDivElement
  let root: Root
  let client: QueryClient

  function delivery(id: string, createdAt: number): SessionMessageDelivery {
    return {
      origin: 'TASK_FOLLOWUP', sessionId: 'session-1', conversationId: null, destination: { kind: 'SESSION', sessionId: 'session-1' },
      id, clientSubmissionId: `submission-${id}`, channelKey: 'channel', sequence: 1, originalText: `Message ${id}`, attachmentIds: [],
      state: 'SENT', sentMode: 'ORIGINAL', acceptedText: `Message ${id}`, actualSentText: `Message ${id}`, sentAt: null,
      acceptedDestinationId: null, lastError: null, revision: 1, createdAt: new Date(createdAt).toISOString(),
    }
  }

  beforeEach(() => {
    vi.mocked(apiClient.get).mockReset()
    vi.mocked(apiClient.get).mockImplementation(async (url, options) => {
      if (url === '/message-deliveries' && options?.params?.filter === 'sent') {
        return { items: [delivery('early', 1_000), delivery('late', 9_000)], nextCursor: null }
      }
      return { items: [], nextCursor: null }
    })
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
    client.clear()
  })

  const render = async (olderHistory: OlderLogHistory) => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <LogStream logs={[info('first', 'first loaded entry', 5_000)]} sessionId="session-1" olderHistory={olderHistory} />
        </QueryClientProvider>,
      )
    })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })
  }

  it('leaves out deliveries older than the first loaded entry until the beginning is loaded', async () => {
    await render(history({ firstLoadedAt: 5_000 }))

    expect(container.textContent).toContain('Message late')
    expect(container.textContent).not.toContain('Message early')

    await render(history({ hasOlder: false, offset: 0, firstLoadedAt: 5_000 }))

    expect(container.textContent).toContain('Message early')
    expect(container.textContent).toContain('Message late')
  })
})
