import type { Editor } from '@tiptap/core'
import { linkTarget } from './link'

export function toggleBold(editor: Editor) {
  editor.chain().focus().toggleBold().run()
}

export function toggleItalic(editor: Editor) {
  editor.chain().focus().toggleItalic().run()
}

export function toggleUnderline(editor: Editor) {
  editor.chain().focus().toggleUnderline().run()
}

export function toggleStrike(editor: Editor) {
  editor.chain().focus().toggleStrike().run()
}

export function toggleBulletList(editor: Editor) {
  editor.chain().focus().toggleBulletList().run()
}

export function toggleOrderedList(editor: Editor) {
  editor.chain().focus().toggleOrderedList().run()
}

export function toggleBlockquote(editor: Editor) {
  editor.chain().focus().toggleBlockquote().run()
}

export function undo(editor: Editor) {
  editor.chain().focus().undo().run()
}

export function redo(editor: Editor) {
  editor.chain().focus().redo().run()
}

export function clearFormatting(editor: Editor) {
  editor.chain().focus().unsetBold().unsetItalic().unsetUnderline().unsetStrike().run()
}

export function applyLink(editor: Editor, href: string) {
  const target = linkTarget(editor)
  const chain = editor.chain()
  if (target) chain.setTextSelection(target)
  if (!href) {
    if (target) chain.unsetLink().run()
  } else if (editor.state.selection.empty && !target) {
    chain.insertContent({ type: 'text', text: href, marks: [{ type: 'link', attrs: { href } }] }).run()
  } else {
    chain.setLink({ href }).run()
  }
}
