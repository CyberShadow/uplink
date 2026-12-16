import { getMarkRange, type Editor } from '@tiptap/core'
import { find } from 'linkifyjs'
import { Link as TipTapLink } from '@tiptap/extension-link'

// TipTap ties inclusivity to autolink. Override it so IME and autocomplete
// input at the end of a link stays outside the link.
export const Link = TipTapLink.extend({ inclusive: () => false })

export const EMAIL_LINK_PROTOCOL = 'https'

// The protocols accepted by both TipTap Link and the outbound ammonia sanitizer.
const HOST_LINK_SCHEMES = new Set(['http:', 'https:', 'ftp:', 'ftps:'])
const ADDRESS_LINK_SCHEMES = new Set(['mailto:', 'tel:', 'sms:', 'xmpp:'])

export function normalizeLinkHref(value: string) {
  if (!value) return value
  const match = find(value, { defaultProtocol: EMAIL_LINK_PROTOCOL }).find(
    (link) => link.type === 'url' && link.value === value,
  )
  const href = match?.href ?? value
  try {
    const { protocol, hostname } = new URL(href)
    if (HOST_LINK_SCHEMES.has(protocol)) {
      // A host scheme without // can resolve relative to a page using that scheme.
      return hostname && href.slice(protocol.length).startsWith('//') ? href : null
    }
    return ADDRESS_LINK_SCHEMES.has(protocol) ? href : null
  } catch {
    return null
  }
}

export function linkTarget(editor: Editor) {
  const { selection } = editor.state
  const { $from, from, to } = selection
  const type = editor.schema.marks.link
  const after: string | undefined = type.isInSet($from.nodeAfter?.marks ?? [])?.attrs.href
  const before: string | undefined = selection.empty
    ? type.isInSet($from.nodeBefore?.marks ?? [])?.attrs.href
    : undefined
  if (before && after && before !== after) return
  const href = after || before
  if (!href) return
  const range = getMarkRange($from, type, { href })
  if (range && range.from <= from && range.to >= to) return { ...range, href }
}
