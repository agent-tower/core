const AGENT_DOWNLOAD_DIRECTIVE = /^[ \t]{0,3}::agent-download\{file="([^"\r\n]+)"\}[ \t]*$/
const WINDOWS_ABSOLUTE_PATH = /^[a-zA-Z]:[\\/]/
const FENCE_START = /^[ \t]{0,3}(`{3,}|~{3,})/

export const AGENT_DOWNLOAD_DIRECTIVE_EXAMPLE = '::agent-download{file="output/report.pdf"}'
export const MAX_AGENT_DOWNLOAD_PATH_LENGTH = 1024

/** File types the chat shows as pictures when an agent shares them. */
export const AGENT_IMAGE_EXTENSIONS: readonly string[] = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.bmp', '.svg']

const MARKDOWN_IMAGE = /!\[[^\]\n]*\]\(\s*(<[^>\n]+>|[^\s)]+)(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)/g
const INLINE_CODE = /(`+)[^`\n]*?\1/g
const URL_SCHEME = /^[a-z][a-z0-9+.-]*:/i

function isFenceClose(line: string, marker: string): boolean {
  const escaped = marker[0] === '`' ? '`' : '~'
  return new RegExp(`^[ \\t]{0,3}${escaped}{${marker.length},}[ \\t]*$`).test(line)
}

export function normalizeAgentDownloadPath(value: string): string | null {
  if (!value || value.length > MAX_AGENT_DOWNLOAD_PATH_LENGTH) return null
  if (value !== value.trim() || value.includes('\\') || /[\0-\x1f\x7f]/.test(value)) return null
  if (value.startsWith('/') || WINDOWS_ABSOLUTE_PATH.test(value)) return null

  const segments = value.split('/')
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) return null
  return segments.join('/')
}

export function parseAgentDownloadDirective(line: string): string | null {
  const match = line.match(AGENT_DOWNLOAD_DIRECTIVE)
  return match ? normalizeAgentDownloadPath(match[1]) : null
}

/** Lines outside fenced code blocks, where directives and markdown are live. */
function liveMarkdownLines(content: string): string[] {
  const lines: string[] = []
  let fenceMarker: string | null = null

  for (const line of content.split(/\r?\n/)) {
    if (fenceMarker) {
      if (isFenceClose(line, fenceMarker)) fenceMarker = null
      continue
    }

    const fence = line.match(FENCE_START)
    if (fence) {
      fenceMarker = fence[1]
      continue
    }

    lines.push(line)
  }

  return lines
}

export function extractAgentDownloadPaths(content: string): string[] {
  const paths = new Set<string>()
  for (const line of liveMarkdownLines(content)) {
    const file = parseAgentDownloadDirective(line)
    if (file) paths.add(file)
  }
  return [...paths]
}

export function isAgentImagePath(filePath: string): boolean {
  const name = filePath.slice(filePath.lastIndexOf('/') + 1)
  const dot = name.lastIndexOf('.')
  return dot > 0 && AGENT_IMAGE_EXTENSIONS.includes(name.slice(dot).toLowerCase())
}

function normalizeSlashes(value: string): string {
  return value.replace(/\\/g, '/').replace(/\/{2,}/g, '/')
}

/**
 * Maps the source of a markdown image to a file path relative to the session
 * working directory, the form `::agent-download` uses. Accepts relative paths,
 * with or without `./`, and absolute paths inside `workingDir`. Returns null for
 * URLs, other absolute paths and files that are not images.
 */
export function resolveAgentImageSource(source: string, workingDir?: string): string | null {
  if (!source || source.startsWith('#') || source.startsWith('?') || source.startsWith('//')) return null
  let value: string
  try {
    // A query or fragment never names part of a local file.
    value = decodeURIComponent(source.replace(/[?#].*$/, ''))
  } catch {
    return null
  }
  // A drive path written as a browser pathname starts with /C:/.
  value = value.replace(/^\/(?=[a-zA-Z]:[\\/])/, '')
  if (URL_SCHEME.test(value) && !WINDOWS_ABSOLUTE_PATH.test(value)) return null

  let relative: string
  if (value.startsWith('/') || WINDOWS_ABSOLUTE_PATH.test(value)) {
    if (!workingDir) return null
    const base = normalizeSlashes(workingDir).replace(/\/$/, '')
    const target = normalizeSlashes(value)
    const caseInsensitive = WINDOWS_ABSOLUTE_PATH.test(base)
    const inside = caseInsensitive
      ? target.toLowerCase().startsWith(`${base.toLowerCase()}/`)
      : target.startsWith(`${base}/`)
    if (!inside) return null
    relative = target.slice(base.length + 1)
  } else {
    relative = value.replace(/^(?:\.\/)+/, '')
  }

  const normalized = normalizeAgentDownloadPath(relative)
  return normalized && isAgentImagePath(normalized) ? normalized : null
}

/** Workspace images that markdown image syntax in `content` shows, as relative paths. */
export function extractAgentMarkdownImagePaths(content: string, workingDir?: string): string[] {
  const paths = new Set<string>()
  for (const line of liveMarkdownLines(content)) {
    for (const match of line.replace(INLINE_CODE, '').matchAll(MARKDOWN_IMAGE)) {
      const source = match[1].startsWith('<') ? match[1].slice(1, -1) : match[1]
      const file = resolveAgentImageSource(source, workingDir)
      if (file) paths.add(file)
    }
  }
  return [...paths]
}
