// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { LogType, type LogEntry, type NormalizedEntry } from '@agent-tower/shared/log-adapter'
import { useTodos, type TodoItem } from '../use-todos'
import { useTokenUsage, type TokenUsageInfo } from '../useTokenUsage'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/** Renders a hook and returns its latest value. */
function renderHook<T>(root: Root, hook: () => T): { current: T } {
  const result = {} as { current: T }
  function Probe() {
    result.current = hook()
    return null
  }
  act(() => root.render(<Probe />))
  return result
}

function todoEntry(timestamp: number, todos: TodoItem[]): NormalizedEntry {
  return {
    id: `todo-${timestamp}`,
    timestamp,
    entryType: 'tool_use',
    content: '',
    metadata: { action: 'todo_management', todos },
  }
}

function textEntry(id: string): NormalizedEntry {
  return { id, timestamp: 1, entryType: 'assistant_message', content: id }
}

describe('log window fallbacks', () => {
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

  const summaryTodos: TodoItem[] = [
    { content: 'Write the tests', status: 'in_progress' },
    { content: 'Ship it', status: 'pending' },
  ]

  it('shows the summary todos when the window holds no todo list', () => {
    const result = renderHook(root, () => useTodos([textEntry('a'), textEntry('b')], summaryTodos))
    expect(result.current.todos).toBe(summaryTodos)
    expect(result.current.inProgressTodo).toEqual(summaryTodos[0])
  })

  it('prefers a todo list inside the window over the summary', () => {
    const windowTodos: TodoItem[] = [{ content: 'Newer list', status: 'completed' }]
    const result = renderHook(root, () => useTodos([textEntry('a'), todoEntry(5, windowTodos)], summaryTodos))
    expect(result.current.todos).toBe(windowTodos)
    expect(result.current.inProgressTodo).toBeNull()
  })

  it('has no todos without a list in the window or a summary', () => {
    expect(renderHook(root, () => useTodos([textEntry('a')], null)).current.todos).toEqual([])
    expect(renderHook(root, () => useTodos([textEntry('a')])).current.todos).toEqual([])
  })

  const initialUsage: TokenUsageInfo = { totalTokens: 100, modelContextWindow: 200_000 }
  const summaryUsage: TokenUsageInfo = { totalTokens: 900, modelContextWindow: 200_000 }
  const plainLog: LogEntry = { id: 'p', type: LogType.Assistant, content: 'hello' }

  it('uses the token usage in the window first', () => {
    const logs: LogEntry[] = [plainLog, { id: 'u', type: LogType.Info, content: '', tokenUsage: { totalTokens: 1_500 } }]
    const result = renderHook(root, () => useTokenUsage(logs, initialUsage, summaryUsage))
    expect(result.current).toEqual({ totalTokens: 1_500, modelContextWindow: undefined })
  })

  it('falls back to the summary, then to the persisted usage', () => {
    expect(renderHook(root, () => useTokenUsage([plainLog], initialUsage, summaryUsage)).current).toBe(summaryUsage)
    expect(renderHook(root, () => useTokenUsage([plainLog], initialUsage, null)).current).toBe(initialUsage)
    expect(renderHook(root, () => useTokenUsage([plainLog], null, null)).current).toBeNull()
  })
})
