import { Editor, Node, type EditorOptions } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import { EMAIL_LINK_PROTOCOL, Link } from './link'

const APP_SHORTCUT_EXTENSIONS = new Set(['bold', 'italic', 'underline', 'bulletList', 'orderedList'])

const EmailStarterKit = StarterKit.extend({
  addExtensions() {
    return this.parent!().map((extension) => {
      if (extension instanceof Node && extension.name === 'paragraph') {
        return extension.extend({
          // Preserve whitespace in pre while letting the parser turn newlines into hard breaks.
          parseHTML() {
            return [...this.parent!()!, { tag: 'pre', preserveWhitespace: true }]
          },
        })
      }
      if (extension.name === 'hardBreak') {
        return extension.extend({
          // The form uses Mod+Enter to send or save.
          addKeyboardShortcuts() {
            return { 'Shift-Enter': () => this.editor.commands.setHardBreak() }
          },
        })
      }
      return APP_SHORTCUT_EXTENSIONS.has(extension.name)
        ? extension.extend({ addKeyboardShortcuts: () => ({}) })
        : extension
    })
  },
})

export function emailExtensions() {
  return [
    EmailStarterKit.configure({
      heading: false,
      codeBlock: false,
      code: false,
      horizontalRule: false,
      link: false,
    }),
    Link.configure({ openOnClick: false, defaultProtocol: EMAIL_LINK_PROTOCOL }),
  ]
}

export function createEmailEditor(
  element: HTMLElement,
  content: string,
  onUpdate: EditorOptions['onUpdate'],
  editorProps: EditorOptions['editorProps'],
) {
  return new Editor({
    element,
    content,
    onUpdate,
    editorProps,
    extensions: emailExtensions(),
    enableInputRules: false,
    enablePasteRules: ['link'],
  })
}
