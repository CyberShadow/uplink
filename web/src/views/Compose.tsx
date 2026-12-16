// The compose window (SPEC §8.5): address fields, subject, and an HTML or
// plain-text editor for the body. TipTap's core is framework-agnostic, so
// it is used directly with the email extension set and a Preact toolbar
// (SPEC §15.1). TipTap loads lazily.

import type { Editor } from '@tiptap/core'
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks'
import { useLocation } from 'preact-iso'
import type { Draft, DraftField } from '../generated/protocol'
import { diff, movePosition } from '../compose/splice'
import { useServices } from '../context'
import contentStyles from '../editor/content.module.css'
import * as commands from '../editor/commands'
import { createEmailEditor } from '../editor/extensions'
import { Toolbar, type ToolbarHandle } from '../editor/Toolbar'
import { currentHistoryEntry } from '../historyFocus'
import type { ComposeSession } from '../stores/drafts'
import { defaultAddress, identityOf } from '../identities'
import { keepFocus, useKeymap, useKeymapHandler } from '../keymap'
import styles from './Compose.module.css'
import { fileSize } from './size'
import { useTitle } from '../title'

export default function Compose(props: { draft?: string }) {
  const { drafts } = useServices()
  const { route } = useLocation()
  const routeOwner = useRef<object>()
  useLayoutEffect(() => {
    routeOwner.current = {}
    return () => { routeOwner.current = undefined }
  }, [props.draft])

  const leaveCurrentEntry = () => {
    const owner = routeOwner.current
    const href = location.href
    const entry = currentHistoryEntry()
    return () => {
      if (routeOwner.current !== owner || location.href !== href || currentHistoryEntry() !== entry) return
      if (history.length > 1) history.back()
      else route('/')
    }
  }

  const loaded = drafts.drafts.value
  const draft = loaded?.get(props.draft!)
  const session = draft && drafts.session(draft.id)
  useTitle(...(session ? [session.content.value.subject || '(no subject)', 'Draft'] : []))
  if (!loaded) return <p class={styles.placeholder}>Loading…</p>
  if (!draft) return <p class={styles.placeholder}>This draft was sent or discarded.</p>
  return <ComposeForm key={draft.id} session={session!} draft={draft} leaveCurrentEntry={leaveCurrentEntry} />
}

const ADDRESS_FIELDS: [DraftField, string][] = [
  ['to', 'To'],
  ['cc', 'Cc'],
  ['bcc', 'Bcc'],
]

function ComposeForm(props: { session: ComposeSession; draft: Draft; leaveCurrentEntry: () => () => void }) {
  const { session, draft, leaveCurrentEntry } = props
  const { drafts, mail } = useServices()
  const form = useRef<HTMLFormElement>(null)
  const inputs = useRef(new Map<DraftField, HTMLInputElement>())
  const editor = useRef<Editor | null>(null)
  const [toolbarEditor, setToolbarEditor] = useState<Editor | null>(null)
  const toolbar = useRef<ToolbarHandle>(null)
  const bodyComposite = useRef<HTMLDivElement>(null)
  const htmlBody = useRef<HTMLDivElement>(null)
  const plainBody = useRef<HTMLTextAreaElement>(null)
  const opened = useRef(false)
  const closing = useRef(false)
  const plain = draft.content.format === 'plain'
  const content = session.content.value
  const gone = session.state.value === 'gone'
  const picker = useRef<HTMLInputElement>(null)
  const [uploading, setUploading] = useState(0)
  const [switching, setSwitching] = useState(false)
  const attach = async (files: readonly File[]) => {
    setUploading((n) => n + files.length)
    try {
      await drafts.attach(draft.id, files)
    } finally {
      setUploading((n) => n - files.length)
    }
  }

  const close = async () => {
    if (closing.current) return
    closing.current = true
    const leave = leaveCurrentEntry()
    const focusedBody = editor.current?.view.hasFocus()
    if (focusedBody) form.current!.focus()
    try {
      if (await session.flush() || session.state.value === 'gone') {
        leave()
      }
    } finally {
      closing.current = false
    }
  }
  const send = async () => {
    if (uploading > 0 || switching) return
    const leave = leaveCurrentEntry()
    if (!(await session.flush()) || session.state.value === 'gone') return
    if (await drafts.send(draft.id)) leave()
  }
  const discard = async () => {
    const leave = leaveCurrentEntry()
    if (await drafts.discard(draft.id)) leave()
  }
  const toggleDraftFormat = async () => {
    if (gone || switching) return
    setSwitching(true)
    try {
      if (await session.flush() && session.state.value !== 'gone') {
        await drafts.setFormat(draft.id, plain ? 'html' : 'plain')
      }
    } finally {
      setSwitching(false)
    }
  }
  useKeymap({ send, close }, { within: form })
  useKeymap({ toggleDraftFormat }, { within: form, capture: true })

  const richCommand = (command: (instance: Editor) => void) => () => {
    if (!gone && !switching) command(editor.current!)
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

  // Keep the body controls mounted until replacement can carry their focus forward.
  useLayoutEffect(() => {
    const html = htmlBody.current!
    const textarea = plainBody.current!
    const focusBody = bodyComposite.current!.contains(document.activeElement)
    const first = !opened.current
    opened.current = true
    editor.current?.destroy()
    editor.current = null
    html.hidden = plain
    textarea.hidden = !plain
    if (plain) {
      textarea.setSelectionRange(0, 0)
    } else {
      editor.current = createEmailEditor(html, session.content.peek().body,
        ({ editor, transaction }) => {
          // A selection or focus change can trigger appended document normalization.
          if (transaction.docChanged) session.set('body', editor.getHTML())
        },
        { handleKeyDown: (_view, event) => richKeys(event) })
    }
    setToolbarEditor(editor.current)
    if (first && session.content.peek().to === '') {
      inputs.current.get('to')!.focus()
    } else if (first || focusBody) {
      if (plain) textarea.focus()
      else editor.current!.view.focus()
    }
  }, [session, plain, draft.format_revision, richKeys])

  useLayoutEffect(() => () => editor.current?.destroy(), [])

  useLayoutEffect(() => {
    // Suppress updates when locking the editor while the conversion is pending.
    editor.current?.setEditable(!(gone || switching), false)
  }, [gone, switching, plain, draft.format_revision])

  // Edits from elsewhere, rebased into what is typed here.
  useEffect(() => {
    session.onRebase = (field, from, to) => {
      const instance = editor.current
      if (field === 'body' && instance) {
        const { from: start, to: end } = instance.state.selection
        instance.commands.setContent(to, { emitUpdate: false })
        const size = instance.state.doc.content.size
        instance.commands.setTextSelection({ from: Math.min(start, size), to: Math.min(end, size) })
        return
      }
      const input = field === 'body' ? plainBody.current! : inputs.current.get(field)!
      const edit = diff(from, to)!
      const [start, end] = [input.selectionStart ?? 0, input.selectionEnd ?? 0]
      input.value = to
      if (document.activeElement === input) {
        input.setSelectionRange(movePosition(start, edit), movePosition(end, edit))
      }
    }
    return () => {
      session.onRebase = null
    }
  }, [session])

  const identities = mail.accounts.value?.find((a) => a.id === draft.account)?.identities ?? []
  const listId = `identities-${draft.id}`
  const field = (name: DraftField, label: string, extra: { placeholder?: string; list?: string } = {}) => (
    <label key={name} class={styles.field}>
      <span>{label}</span>
      <input
        ref={(el) => {
          if (el) inputs.current.set(name, el)
        }}
        type="text"
        value={content[name]}
        disabled={gone}
        onInput={(event) => session.set(name, event.currentTarget.value)}
        {...extra}
      />
    </label>
  )
  // Whom it is from: an identity's address, or empty for the account's
  // own (SPEC §3.2); the name it goes under is the identity's.
  const from = content.from.trim()
  const fromIdentity = identities.length > 0 ? identityOf(identities, from || defaultAddress(identities)) : undefined

  return (
    <form
      ref={form}
      class={styles.compose}
      aria-label="Compose"
      tabIndex={-1}
      onSubmit={(event) => {
        event.preventDefault()
        send()
      }}
      onDragOver={(event) => {
        if (!gone && event.dataTransfer?.types.includes('Files')) event.preventDefault()
      }}
      onDrop={(event) => {
        const files = event.dataTransfer?.files
        if (gone || !files?.length) return
        event.preventDefault()
        attach([...files])
      }}
    >
      {field('from', 'From', { placeholder: identities.length > 0 ? defaultAddress(identities) : '', list: listId })}
      <datalist id={listId}>
        {identities.flatMap((i) => ('address' in i ? [<option key={i.address} value={i.address} label={i.name ?? undefined} />] : []))}
      </datalist>
      {identities.length > 0 && (
        <div class={fromIdentity ? styles.from : `${styles.from} ${styles.error}`} aria-live="polite">
          {fromIdentity
            ? fromIdentity.name && `As ${fromIdentity.name}`
            : 'Not one of the account’s addresses'}
        </div>
      )}
      {ADDRESS_FIELDS.map(([name, label]) => field(name, label))}
      {field('subject', 'Subject')}
      <div class={styles.bodyComposite} ref={bodyComposite}>
        {toolbarEditor && <Toolbar key={toolbarEditor.instanceId} editor={toolbarEditor} disabled={gone || switching} controls={toolbar} />}
        <textarea
          class={`${styles.body} ${styles.plain}`}
          ref={plainBody}
          aria-label={plain ? 'Body' : undefined}
          value={content.body}
          disabled={gone}
          readOnly={switching}
          onInput={(event) => session.set('body', event.currentTarget.value)}
        />
        <div class={`${styles.body} ${contentStyles.content}`} ref={htmlBody} aria-label={plain ? undefined : 'Body'} />
      </div>
      {draft.attachments.length > 0 && (
        <ul class={styles.attachments} aria-label="Attachments">
          {draft.attachments.map((a) => (
            <li key={a.id}>
              {a.name} <span class={styles.size}>{fileSize(a.size)}</span>
              <button
                type="button"
                aria-label={`Remove ${a.name}`}
                title="Remove"
                onMouseDown={keepFocus}
                onClick={() => drafts.detach(draft.id, a.id)}
                disabled={gone}
              >
                ×
              </button>
            </li>
          ))}
        </ul>
      )}
      <div class={styles.actions}>
        <button type="submit" disabled={gone || uploading > 0 || switching}>
          Send
        </button>
        <button type="button" onMouseDown={keepFocus} onClick={() => picker.current!.click()} disabled={gone}>
          Attach
        </button>
        <input
          ref={picker}
          type="file"
          multiple
          hidden
          aria-label="Files to attach"
          onChange={(event) => {
            const input = event.currentTarget
            const files = [...(input.files ?? [])]
            input.value = ''
            if (files.length) attach(files)
          }}
        />
        <button type="button" onMouseDown={keepFocus} onClick={discard} disabled={gone}>
          Discard
        </button>
        <button type="button" onMouseDown={keepFocus} onClick={toggleDraftFormat} disabled={gone || switching}>
          {plain ? 'Switch to HTML' : 'Switch to plain text'}
        </button>
        <span class={styles.state} aria-live="polite">
          {gone
            ? 'Sent or discarded elsewhere'
            : uploading > 0
              ? 'Attaching…'
              : session.state.value === 'saved'
                ? 'Saved'
                : 'Saving…'}
        </span>
        {session.notice.value && (
          <>
            <span class={styles.error} role="alert">{session.notice.value}</span>
            <button type="button" onMouseDown={keepFocus} onClick={() => { session.notice.value = null }}>
              Dismiss notice
            </button>
          </>
        )}
        {session.error.value && <span class={styles.error} role="alert">{session.error.value}</span>}
      </div>
    </form>
  )
}
