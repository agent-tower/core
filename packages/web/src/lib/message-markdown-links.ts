import type { Root } from 'hast'
import { resolveAgentImageSource } from '@agent-tower/shared'
import { defaultRehypePlugins, type StreamdownProps } from 'streamdown'
import { visit } from 'unist-util-visit'
import { agentImageIntentUrl, MESSAGE_INTENT_PATH_PREFIX } from './message-intent'
import { resolveMessageResource } from './message-resource'
import { isServerReachablePreviewUrl } from './preview-navigation'

// Streamdown's URL filter resolves relative URLs against a web origin: it
// blocks a relative image outright and sends `./x` to the site root. Rewrite
// workspace references before that step: links get an absolute workspace
// pathname that keeps the file location; images become agent image intents,
// which load through the session's managed copy (or the live file).
function qualifyMessageResources(workingDir?: string) {
  return (tree: Root) => {
    visit(tree, 'element', (node) => {
      if (node.tagName === 'img') {
        const src = node.properties.src
        if (typeof src !== 'string' || src.startsWith(MESSAGE_INTENT_PATH_PREFIX)) return
        const file = resolveAgentImageSource(src, workingDir)
        if (file) node.properties.src = agentImageIntentUrl(file)
        return
      }

      const href = node.properties.href
      if (!workingDir || node.tagName !== 'a' || typeof href !== 'string') return
      // A numeric payload in one of these URLs can resemble a file's :line suffix.
      if (/^(?:javascript|vbscript|data|file|blob):/i.test(href)) return
      if (!/^https?:\/\//i.test(href) && isServerReachablePreviewUrl(href)) {
        node.properties.href = 'http://' + href
        return
      }
      const file = resolveMessageResource(href, workingDir)
      if (file.type !== 'workspace-file') return

      const absolutePath = `${workingDir.replace(/\\/g, '/')}/${file.path}`
      const pathname = absolutePath.split('/').filter(Boolean).map(encodeURIComponent).join('/')
      const location = file.line ? `#L${file.line}${file.column ? `C${file.column}` : ''}` : ''
      node.properties.href = `/${pathname}${location}`
    })
  }
}

export function messageLinkPlugins(workingDir?: string): StreamdownProps['rehypePlugins'] {
  return [[qualifyMessageResources, workingDir], ...Object.values(defaultRehypePlugins)]
}
