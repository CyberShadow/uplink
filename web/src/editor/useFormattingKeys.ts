import type { Editor } from '@tiptap/core'
import type { RefObject } from 'preact'
import { useRef } from 'preact/hooks'
import { useKeymapHandler } from '../keymap'
import * as commands from './commands'
import type { ToolbarHandle } from './Toolbar'

export function useFormattingKeys(editor: RefObject<Editor>, disabled: boolean) {
  const toolbar = useRef<ToolbarHandle>(null)
  const richCommand = (command: (instance: Editor) => void) => () => {
    if (!disabled) command(editor.current!)
  }
  const richKeys = useKeymapHandler({
    bold: richCommand(commands.toggleBold),
    italic: richCommand(commands.toggleItalic),
    underline: richCommand(commands.toggleUnderline),
    strike: richCommand(commands.toggleStrike),
    link: richCommand(() => toolbar.current!.openLink()),
    numberedList: richCommand(commands.toggleOrderedList),
    bulletList: richCommand(commands.toggleBulletList),
    quote: richCommand(commands.toggleBlockquote),
    clearFormatting: richCommand(commands.clearFormatting),
  })

  return { richKeys, toolbar }
}
