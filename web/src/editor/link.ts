import { Link as TipTapLink } from '@tiptap/extension-link'

// TipTap ties inclusivity to autolink. Override it so IME and autocomplete
// input at the end of a link stays outside the link.
export const Link = TipTapLink.extend({ inclusive: () => false })
