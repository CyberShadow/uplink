import type { Editor, EditorEvents } from '@tiptap/core'
import type { Ref } from 'preact'
import { useCallback, useImperativeHandle, useLayoutEffect, useRef, useState } from 'preact/hooks'
import { KEYMAP, MOD, keepFocus, useKeymapHandler, type Action } from '../keymap'
import { Icon, type IconName } from '../views/Icon'
import * as commands from './commands'
import { linkTarget, normalizeLinkHref } from './link'
import styles from './Toolbar.module.css'

export type ToolbarHandle = { openLink: () => void }

const marks: [label: string, mark: string, icon: IconName, action: Action, command: (editor: Editor) => void][] = [
  ['Bold', 'bold', 'bold', 'bold', commands.toggleBold],
  ['Italic', 'italic', 'italic', 'italic', commands.toggleItalic],
  ['Underline', 'underline', 'underline', 'underline', commands.toggleUnderline],
  ['Strikethrough', 'strike', 'strikethrough', 'strike', commands.toggleStrike],
]
const lists: typeof marks = [
  ['Bulleted list', 'bulletList', 'list', 'bulletList', commands.toggleBulletList],
  ['Numbered list', 'orderedList', 'list-ordered', 'numberedList', commands.toggleOrderedList],
]

function shortcut(action: Action) {
  return KEYMAP.find((binding) => binding.action === action)!.label
}

export function Toolbar({ editor, disabled, controls }: {
  editor: Editor
  disabled: boolean
  controls?: Ref<ToolbarHandle>
}) {
  const [, setRevision] = useState(0)
  const [url, setUrl] = useState<string | null>(null)
  const [invalid, setInvalid] = useState(false)
  const urlInput = useRef<HTMLInputElement>(null)
  const dialog = useRef<HTMLDivElement>(null)
  const open = url !== null
  const target = linkTarget(editor)

  const closeLink = useCallback(() => {
    setUrl(null)
    if (dialog.current?.contains(document.activeElement)) {
      editor.view.focus()
      editor.commands.scrollIntoView()
    }
  }, [editor])

  useLayoutEffect(() => {
    const refresh = ({ transaction, appendedTransactions }: EditorEvents['transaction']) => {
      setRevision((n) => n + 1)
      if (transaction.docChanged || appendedTransactions.some((tr) => tr.docChanged)) closeLink()
    }
    editor.on('transaction', refresh)
    editor.on('selectionUpdate', closeLink)
    return () => {
      editor.off('transaction', refresh)
      editor.off('selectionUpdate', closeLink)
    }
  }, [editor, closeLink])

  const openLink = () => {
    if (urlInput.current) {
      urlInput.current.focus()
      return
    }
    setInvalid(false)
    setUrl(linkTarget(editor)?.href ?? '')
  }
  useImperativeHandle(controls ?? null, () => ({ openLink }))
  const linkKeys = useKeymapHandler({ link: openLink })

  useLayoutEffect(() => {
    if (disabled) closeLink()
    else if (open) {
      urlInput.current!.focus()
      urlInput.current!.select()
    }
  }, [open, disabled, closeLink])

  const apply = () => {
    const value = normalizeLinkHref(url!.trim())
    if (value === null || (value && !editor.can().setLink({ href: value }))) {
      setInvalid(true)
      return
    }
    commands.applyLink(editor, value)
    closeLink()
  }

  const toggle = ([label, mark, icon, action, command]: typeof marks[number]) => {
    const title = `${label} (${shortcut(action)})`
    return (
      <button key={mark} type="button" disabled={disabled} title={title} aria-label={title}
        aria-pressed={editor.isActive(mark)} onMouseDown={keepFocus} onClick={() => command(editor)}>
        <Icon name={icon} />
      </button>
    )
  }
  const linkTitle = `Link (${shortcut('link')})`
  const clearTitle = `Clear formatting (${shortcut('clearFormatting')})`
  const undoTitle = `Undo (${MOD}+Z)`
  const redoTitle = `Redo (${MOD}+Shift+Z or ${MOD}+Y)`

  const linkButton = (label: string, icon: IconName, onClick: () => void, disabled: boolean) => (
    <button type="button" disabled={disabled} title={label} aria-label={label} onMouseDown={keepFocus} onClick={onClick}>
      <Icon name={icon} />
    </button>
  )

  return (
    <div class={styles.formatting}>
      <div role="toolbar" aria-label="Message formatting" class={styles.toolbar}>
        <div class={styles.group}>
          <button type="button" title={undoTitle} aria-label={undoTitle} disabled={disabled || !editor.can().undo()}
            onMouseDown={keepFocus} onClick={() => commands.undo(editor)}><Icon name="undo-2" /></button>
          <button type="button" title={redoTitle} aria-label={redoTitle} disabled={disabled || !editor.can().redo()}
            onMouseDown={keepFocus} onClick={() => commands.redo(editor)}><Icon name="redo-2" /></button>
        </div>
        <div class={styles.group}>{marks.map(toggle)}</div>
        <div class={styles.group}>
          <button type="button" disabled={disabled} title={linkTitle} aria-label={linkTitle} aria-pressed={!!target}
            aria-haspopup="dialog" aria-expanded={open} onMouseDown={keepFocus} onClick={openLink}>
            <Icon name="link" />
          </button>
        </div>
        <span class={styles.rowBreak} />
        <div class={styles.group}>{lists.map(toggle)}</div>
        <div class={styles.group}>{toggle(['Quote', 'blockquote', 'text-quote', 'quote', commands.toggleBlockquote])}</div>
        <div class={styles.group}>
          <button type="button" disabled={disabled} title={clearTitle} aria-label={clearTitle}
            onMouseDown={keepFocus} onClick={() => commands.clearFormatting(editor)}>
            <Icon name="remove-formatting" />
          </button>
        </div>
        {open ? (
          // Delegate Escape from every control before the compose form handles it.
          // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
          <div ref={dialog} class={styles.link} role="dialog" aria-label="Edit link" onFocusOut={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setUrl(null)
          }} onKeyDown={(event) => {
            if (linkKeys(event)) return
            if (event.isComposing || (event.key !== 'Enter' && event.key !== 'Escape')) return
            event.stopPropagation()
            if (event.key === 'Escape') {
              event.preventDefault()
              closeLink()
            } else if (event.target === urlInput.current) {
              event.preventDefault()
              apply()
            }
          }}>
            <input ref={urlInput} value={url} aria-label="URL" placeholder="URL" aria-invalid={invalid} onInput={(event) => {
              setUrl(event.currentTarget.value)
              setInvalid(false)
            }} />
            {linkButton('Apply', 'check', apply, false)}
            {linkButton('Cancel', 'x', closeLink, false)}
            {invalid && <span role="alert">This URL is not allowed.</span>}
          </div>
        ) : target && (
          <div class={styles.link} role="group" aria-label="Link">
            <a href={target.href} title={target.href} target="_blank" rel="noopener noreferrer">{target.href}</a>
            {linkButton('Edit link', 'pencil', openLink, disabled)}
            {linkButton('Remove link', 'unlink', () => {
              commands.applyLink(editor, '')
              editor.view.focus()
              editor.commands.scrollIntoView()
            }, disabled)}
          </div>
        )}
      </div>
    </div>
  )
}
