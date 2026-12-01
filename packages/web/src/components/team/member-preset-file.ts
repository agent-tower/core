import type { TeamMemberCapabilities } from '@agent-tower/shared'
import type { CreateMemberPresetInput } from '@/hooks/use-team-run'

export const MAX_AVATAR_UPLOAD_BYTES = 2 * 1024 * 1024

export const DEFAULT_MEMBER_PRESET_CAPABILITIES: TeamMemberCapabilities = {
  readRoom: false,
  postRoomMessage: false,
  mentionMembers: false,
  stopMemberWork: false,
  markReadyForReview: false,
  readFiles: false,
  writeFiles: false,
  runCommands: false,
  readDiff: false,
  mergeWorkspace: false,
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonBlankString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function isOneOf<T extends string>(value: unknown, options: readonly T[]): value is T {
  return options.some(option => option === value)
}

function isCapabilities(value: unknown): value is TeamMemberCapabilities {
  return isRecord(value) && Object.keys(DEFAULT_MEMBER_PRESET_CAPABILITIES).every(key => typeof value[key] === 'boolean')
}

function presetConfig(input: CreateMemberPresetInput): CreateMemberPresetInput {
  const capabilities = { ...DEFAULT_MEMBER_PRESET_CAPABILITIES }
  for (const key of Object.keys(capabilities) as Array<keyof TeamMemberCapabilities>) {
    capabilities[key] = input.capabilities[key] === true
  }

  return {
    name: input.name,
    aliases: input.aliases,
    providerId: input.providerId,
    rolePrompt: input.rolePrompt,
    capabilities,
    workspacePolicy: input.workspacePolicy,
    triggerPolicy: input.triggerPolicy,
    sessionPolicy: input.sessionPolicy,
    queueManagementPolicy: input.queueManagementPolicy,
    avatar: input.avatar ?? null,
  }
}

export function createMemberPresetFile(preset: CreateMemberPresetInput) {
  return { kind: 'member-preset', version: 1, preset: presetConfig(preset) }
}

export function parseMemberPresetFile(value: unknown): CreateMemberPresetInput | null {
  if (!isRecord(value) || value.kind !== 'member-preset' || value.version !== 1 || !isRecord(value.preset)) return null

  const { name, aliases, providerId, rolePrompt, capabilities, workspacePolicy, triggerPolicy, sessionPolicy, queueManagementPolicy, avatar } = value.preset
  if (
    !isNonBlankString(name)
    || !Array.isArray(aliases) || !aliases.every(alias => typeof alias === 'string')
    || !isNonBlankString(providerId)
    || !isNonBlankString(rolePrompt)
    || !isCapabilities(capabilities)
    || !isOneOf(workspacePolicy, ['none', 'shared', 'dedicated'])
    || !isOneOf(triggerPolicy, ['MENTION_ONLY', 'USER_MESSAGES'])
    || !isOneOf(sessionPolicy, ['new_per_request', 'resume_last'])
    || !isOneOf(queueManagementPolicy, ['own_only', 'team_pending'])
    || (avatar != null && typeof avatar !== 'string')
  ) return null

  return presetConfig({ name, aliases, providerId, rolePrompt, capabilities, workspacePolicy, triggerPolicy, sessionPolicy, queueManagementPolicy, avatar })
}

export function isSupportedAvatarFile(file: Blob) {
  return ['image/png', 'image/jpeg', 'image/webp'].includes(file.type)
}

export async function embedPresetAvatar(avatar: string | null | undefined, apiBaseUrl: string): Promise<string | null> {
  if (!avatar) return null
  if (!/^(\/|https?:\/\/)/i.test(avatar)) return avatar

  const api = new URL(`${apiBaseUrl}/`, window.location.href)
  const url = new URL(avatar, window.location.href)
  if (url.origin !== api.origin || !url.pathname.startsWith(api.pathname)) return avatar
  if (!/^attachments\/[\w-]+\/file$/.test(url.pathname.slice(api.pathname.length))) return avatar

  const response = await fetch(url)
  if (!response.ok) throw new Error('Member avatar download failed')
  const blob = await response.blob()
  if (!isSupportedAvatarFile(blob) || blob.size === 0 || blob.size > MAX_AVATAR_UPLOAD_BYTES) throw new Error('Invalid member avatar')

  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => typeof reader.result === 'string' ? resolve(reader.result) : reject(new Error('Invalid member avatar'))
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(blob)
  })
}

export function getEmbeddedAvatarFile(avatar: string): File | null {
  const match = /^data:(image\/(png|jpeg|webp));base64,(.*)$/i.exec(avatar)
  if (!match) return null
  const [, mimeType, extension, encoded] = match
  if (encoded.length > 4 * Math.ceil(MAX_AVATAR_UPLOAD_BYTES / 3)) throw new Error('Member avatar is too large')
  const bytes = Uint8Array.from(atob(encoded), character => character.charCodeAt(0))
  if (bytes.length === 0 || bytes.length > MAX_AVATAR_UPLOAD_BYTES) throw new Error('Invalid member avatar size')
  return new File([bytes], `member-avatar.${extension}`, { type: mimeType })
}
