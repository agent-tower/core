// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AgentType, type MemberPreset } from '@agent-tower/shared'
import { toast } from 'sonner'
import { apiClient } from '@/lib/api-client'
import { DEFAULT_MEMBER_PRESET_CAPABILITIES } from '@/components/team/member-preset-file'
import { queryKeys } from '@/hooks/query-keys'
import { teamRunQueryKeys, type CreateMemberPresetInput } from '@/hooks/use-team-run'
import { TeamSettingsPage } from '../TeamSettingsPage'

vi.mock('@/lib/i18n', () => ({
  translate: (source: string) => source,
  useI18n: () => ({ t: (source: string) => source }),
}))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn() } }))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const config: CreateMemberPresetInput = {
  name: '审查员',
  aliases: ['review', 'review, code'],
  providerId: 'source-provider',
  rolePrompt: '  Review the changes.\n\nReport findings.\n',
  capabilities: { ...DEFAULT_MEMBER_PRESET_CAPABILITIES, readDiff: true, readFiles: true },
  workspacePolicy: 'dedicated',
  triggerPolicy: 'USER_MESSAGES',
  sessionPolicy: 'resume_last',
  queueManagementPolicy: 'team_pending',
  avatar: '/api/attachments/source-avatar/file',
}
const preset: MemberPreset = { ...config, id: 'source-preset-id', createdAt: '2026-11-01T00:00:00.000Z' }
const providers = [{
  provider: { id: 'local-provider', name: 'Local Provider', agentType: AgentType.CODEX, enabled: true },
  availability: { type: 'INSTALLATION_FOUND' },
}]

let container: HTMLDivElement
let root: Root
let queryClient: QueryClient

function button(label: string) {
  const element = [...container.querySelectorAll('button')].find(item => item.textContent?.trim() === label)
  if (!element) throw new Error(`Missing button ${label}`)
  return element
}

async function click(element: HTMLElement) {
  await act(async () => element.click())
}

async function selectFile(contents: string) {
  const input = container.querySelector<HTMLInputElement>('input[type="file"][accept*="json"]')!
  Object.defineProperty(input, 'files', { configurable: true, value: [new File([contents], 'member.json')] })
  await act(async () => input.dispatchEvent(new Event('change', { bubbles: true })))
}

beforeEach(() => {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } } })
  queryClient.setQueryData(teamRunQueryKeys.memberPresets, [preset])
  queryClient.setQueryData(teamRunQueryKeys.teamTemplates, [])
  queryClient.setQueryData(queryKeys.providers.all, providers)
  vi.spyOn(apiClient, 'get').mockImplementation(async path => {
    if (path === '/member-presets') return [preset] as never
    return [] as never
  })
  vi.spyOn(apiClient, 'post').mockImplementation(async (_path, body) => ({ ...body as object, id: 'imported-preset-id' }) as never)
  vi.spyOn(apiClient, 'patch')
  vi.clearAllMocks()
})

afterEach(() => {
  act(() => root.unmount())
  queryClient.clear()
  container.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function renderPage() {
  await act(async () => root.render(<QueryClientProvider client={queryClient}><TeamSettingsPage /></QueryClientProvider>))
}

describe('Member preset files', () => {
  it('exports a saved preset, then creates a separate preset with a local Provider and avatar', async () => {
    await renderPage()
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'image/png' } }))
      .mockResolvedValueOnce(Response.json({ url: '/attachments/imported-avatar/file' }))
    vi.stubGlobal('fetch', fetchMock)
    const createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:member-preset')
    const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      expect(this.download).toBe('agent-tower-member-审查员.json')
    })

    await click([...container.querySelectorAll('button')].find(item => item.textContent?.includes(preset.name))!)
    await act(async () => {
      button('导出').click()
      await vi.waitFor(() => expect(download).toHaveBeenCalledOnce())
    })
    const exportedFile = await (createUrl.mock.calls[0][0] as Blob).text()
    expect(JSON.parse(exportedFile)).toEqual({
      kind: 'member-preset', version: 1, preset: { ...config, avatar: 'data:image/png;base64,AQID' },
    })

    await click(button('返回'))
    await selectFile(exportedFile)
    expect(container.textContent).toContain('导入成员预设')
    expect(container.textContent).toContain('请选择此设备上可用的 Provider 后再创建。')
    expect(button('创建').disabled).toBe(true)
    expect(apiClient.post).not.toHaveBeenCalled()
    expect(fetchMock).toHaveBeenCalledOnce()

    const provider = [...container.querySelectorAll('[role="combobox"]')].find(item => item.textContent?.includes(preset.providerId))!
    await act(async () => provider.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })))
    const localOption = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(item => item.textContent === 'Local Provider')!
    await click(localOption)
    expect(button('创建').disabled).toBe(false)
    await act(async () => {
      button('创建').click()
      await vi.waitFor(() => expect(apiClient.post).toHaveBeenCalledOnce())
    })

    expect(fetchMock.mock.calls[1][0]).toBe('/api/attachments/upload')
    const uploaded = (fetchMock.mock.calls[1][1].body as FormData).get('file') as File
    expect(uploaded.type).toBe('image/png')
    expect(new Uint8Array(await uploaded.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]))
    expect(apiClient.post).toHaveBeenCalledExactlyOnceWith('/member-presets', {
      ...config, providerId: 'local-provider', avatar: '/api/attachments/imported-avatar/file',
    })
    expect(apiClient.patch).not.toHaveBeenCalled()
  })

  it('rejects unreadable and unsupported files before opening a draft', async () => {
    await renderPage()
    await selectFile('{')
    expect(toast.error).toHaveBeenCalledWith('无法读取成员预设 JSON 文件。')
    await selectFile(JSON.stringify({ kind: 'member-preset', version: 2, preset }))
    expect(toast.error).toHaveBeenCalledWith('成员预设文件无效或版本不受支持。')
    await selectFile(JSON.stringify({ kind: 'member-preset', version: 1, preset: { ...preset, capabilities: { readDiff: 'true' } } }))
    expect(toast.error).toHaveBeenCalledTimes(3)
    expect(button('导入')).toBeDefined()
    expect(apiClient.post).not.toHaveBeenCalled()
  })
})
