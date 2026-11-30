import type { Root } from 'hast'
import { defaultRehypePlugins, type StreamdownProps } from 'streamdown'
import { visit } from 'unist-util-visit'
import { resolveMessageResource } from './message-resource'
import { isServerReachablePreviewUrl } from './preview-navigation'

// Streamdown's URL filter resolves relative hrefs against a web origin. Give
// it an absolute workspace pathname before that step, retaining file locations.
function qualifyWorkspaceLinks(workingDir: string) {
  return (tree: Root) => {
    visit(tree, 'element', (node) => {
      const href = node.properties.href
      if (node.tagName !== 'a' || typeof href !== 'string') return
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
  if (!workingDir) return undefined
  return [[qualifyWorkspaceLinks, workingDir], ...Object.values(defaultRehypePlugins)]
}
