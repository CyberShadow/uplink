import type { Ref, RefObject } from 'preact'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks'
import { useLocation } from 'preact-iso'
import type {
  CalendarEvent,
  Conversation,
  Entry,
  EntryId,
  ImageRule,
  Label,
  MessageContent,
  RemoteHost,
  Room,
  RoomId,
  TodoId,
} from '../generated/protocol'
import { useServices } from '../context'
import { keepFocus, lines, useKeymap } from '../keymap'
import {
  conversationKey,
  hasEntry,
  inScope,
  threadKey,
  threadOf,
  type ImageRuleState,
  type MailStore,
  type Targets,
  type Thread,
  type View,
} from '../stores/mail'
import { respond, type Response } from '../compose/reply'
import { allMailPath, homeMailPath, inboxPath, mailPath, searchPath } from './App'
import { HtmlBody, QuoteToggle } from './HtmlBody'
import { Pill, TONE_TITLES } from './Badge'
import { MenuButton } from './Menu'
import { forwards, splitText } from './quote'
import { linkify } from '../linkify'
import { caughtUp, storedHistory } from '../matrix'
import { LabelPicker, MovePicker } from './LabelPicker'
import { composePath } from './Outgoing'
import { messagePath } from './Todos'
import styles from './Mail.module.css'
import { fileSize } from './size'
import { brief, dateTime } from '../format'
import { OVERDUE, pathOf, senders, UnreadOf, useParts, type OtherItemRow } from './ItemRow'
import { Icon, type IconName } from './Icon'
import { inboxUnread, labelName } from './Nav'
import { useTitle } from '../title'
import { useSearchScope } from '../searchScope'
import { useLoadInView } from './loadInView'
import { useListPlace } from './listPlace'
import { List, rowId } from './List'
import { FAVOURITE } from '../roomTags'
import { isOwnEvent } from '../stores/calendar'
import { Confirm } from './Confirm'

// Route params; preact-iso's own `query` prop is the URL's query string.
interface Props {
  /** Every account's Inbox, rather than a label's or a search's list. */
  inbox?: boolean
  account?: string
  label?: string
  terms?: string
  entry?: string
  message?: string
}

/** A label's or a search's list, or one of its conversations; or a
 * message's conversation, as a to-do links to it. */
export function Mail(props: Props) {
  const { mail, matrix, todos, ops } = useServices()
  const { route, query } = useLocation()
  const [picking, setPicking] = useState<'label' | 'move' | null>(null)
  const bar = useRef<HTMLDivElement>(null)

  const { inbox, account, label, terms, message } = props
  const view: View = useMemo(
    () =>
      inbox
        ? { kind: 'inbox' }
        : message !== undefined
          ? { kind: 'message', message: Number(message) }
          : terms !== undefined
            ? { kind: 'search', query: terms }
            : label === undefined
              ? { kind: 'all', account: account! }
              : { kind: 'label', account: account!, label },
    [inbox, account, label, terms, message],
  )
  useEffect(() => mail.show(view), [mail, view])
  // A home bucket's conversation, opened from Home: its list is Home.
  const fromHome = view.kind === 'search' && query.from === 'home'

  const pathFor = (entry?: number) => {
    switch (view.kind) {
      case 'label':
        return mailPath(view.account, view.label, entry)
      case 'all':
        return allMailPath(view.account, entry)
      case 'inbox':
        return inboxPath(entry)
      case 'search':
        return fromHome && entry !== undefined ? homeMailPath(view.query, entry) : searchPath(view.query, entry)
      case 'message':
        return messagePath(view.message)
    }
  }

  const list = mail.list.value
  const conversations = list?.conversations ?? []
  // A message's conversation is open as soon as one of its entries is in.
  const openId =
    view.kind === 'message'
      ? (conversations[0]?.latest.id ?? null)
      : props.entry === undefined
        ? null
        : Number(props.entry)
  const opened = openId === null ? undefined : conversations.find((c) => hasEntry(c, openId))
  // Not in the list, as it was once (moved, or the list changed since its
  // path was), it shows still, with all its entries, saying so.
  const unlisted = openId !== null && list !== null && list.loaded && !opened
  useEffect(() => mail.showConversation(openId), [mail, openId])
  // A conversation held open keeps the scope it last had in the window.
  const scope = opened ? mail.conversationScope(opened) : null
  const entries = mail.open.value?.entries
  const shown = (entries && (unlisted ? entries : scope && entries.filter((e) => inScope(scope, e.labels)))) || null
  const openThread: Thread | null =
    shown && shown.length > 0
      ? { account: shown.at(-1)!.account, subject: shown.at(-1)!.subject, entries: shown }
      : null
  useSearchScope(view.kind === 'message' ? null : mail.windowQuery(view), view.kind === 'search')
  useTitle(...(openThread ? [openThread.subject ?? '(no subject)'] : listTitle(mail, view)))
  // Those shown, which toggles go by; and what actions are done to.
  const targets: Thread[] =
    openId === null ? mail.targets.value.map(threadOf) : openThread ? [openThread] : []
  const matching = openId === null && mail.matching.value
  const acting: Targets = matching ? 'matching' : targets

  useEffect(() => {
    if (opened) mail.focusOn(opened)
  }, [mail, opened])

  const open = (conversation: Conversation) => {
    mail.focusOn(conversation)
    route(pathFor(conversation.latest.id))
  }
  /** The conversation `by` from the open one, if listed. */
  const sibling = (by: number): Conversation | undefined =>
    opened && conversations[conversations.indexOf(opened) + by]
  /** In a conversation, j and k open the next or previous one. */
  const openSibling = (by: number) => {
    const to = sibling(by)
    if (to) open(to)
  }
  /** In a conversation, [ and ] archive it and open the newer or older one. */
  const archiveAndOpen = (by: number) => {
    if (!openThread) return
    const to = sibling(by)
    mail.archive([openThread])
    if (to) open(to)
    else backToList()
  }
  const ifTargets = (action: () => void) => () => {
    if (targets.length > 0) action()
  }
  // Actions on every match leave none selected.
  const done = () => {
    if (openId !== null) backToList()
    else if (matching) mail.selectNone()
  }
  // A message by itself has no list: back is where it was opened from.
  const backToList =
    view.kind === 'message' ? () => history.back() : fromHome ? () => route('/') : () => route(pathFor())

  const common: Actions = {
    archive: ifTargets(() => {
      mail.archive(acting)
      done()
    }),
    markRead: ifTargets(() => {
      mail.markRead(acting, true)
      if (matching) mail.selectNone()
    }),
    markUnread: ifTargets(() => {
      mail.markRead(acting, false)
      done()
    }),
    delete: ifTargets(() => {
      mail.trash(acting)
      done()
    }),
    spam: ifTargets(() => {
      mail.setSpam(acting, !mail.spam(targets))
      done()
    }),
    star: ifTargets(() => {
      mail.setStar(acting, !targets.every((t) => mail.having(t, 'STARRED')))
      if (matching) mail.selectNone()
    }),
    important: ifTargets(() => {
      mail.markImportant(acting, true)
      if (matching) mail.selectNone()
    }),
    notImportant: ifTargets(() => {
      mail.markImportant(acting, false)
      if (matching) mail.selectNone()
    }),
    label: ifTargets(() => setPicking('label')),
    move: ifTargets(() => setPicking('move')),
    // Unflags a conversation's flagged messages, or else flags its latest:
    // a to-do each, so of those shown, not every match.
    ...(!matching && {
      flag: ifTargets(() => {
        for (const thread of targets) {
          const flagged = thread.entries.filter((e) => todos.flagged.value.has(e.message))
          const messages = flagged.length > 0 ? flagged.map((e) => e.message) : [thread.entries.at(-1)!.message]
          for (const message of new Set(messages)) todos.toggleFlag(message, thread.subject ?? '(no subject)')
        }
      }),
    }),
  }
  // With other kinds among the targets, only what applies to every kind
  // among them: rooms are read up to their latest event, as home's `e`
  // does, and starred as Favourite, as home's `s`; to-dos and the user's
  // own events are deleted, events once asked (`deleting`), since a
  // meeting's attendees are told.
  const others = openId === null ? mail.otherTargets.value : []
  const rooms = others.flatMap((item) => (item.kind === 'room' ? [item.room] : []))
  const events = others.flatMap((item) => (item.kind === 'event' ? [item.event] : []))
  const [deleting, setDeleting] = useState<Deletion | null>(null)
  const deleteMixed = ({ threads, todoIds, events }: Deletion) => {
    if (threads.length > 0) mail.trash(threads)
    for (const todo of todoIds) void todos.delete(todo)
    for (const event of events) void ops.dispatch({ type: 'delete_event', event: event.id, series: false })
  }
  const mixed: MixedActions = {
    ...(others.every((item) => item.kind === 'room') && {
      markRead: () => {
        if (targets.length > 0) mail.markRead(targets, true)
        for (const room of rooms) {
          if (!caughtUp(room)) matrix.markRead(room.id, room.latest!, false, true)
        }
      },
      star: () => {
        const on = !(
          targets.every((t) => mail.having(t, 'STARRED')) && rooms.every((r) => r.tags.includes(FAVOURITE))
        )
        if (targets.length > 0) mail.setStar(targets, on)
        matrix.setTag(rooms, FAVOURITE, on)
      },
    }),
    ...(others.every((item) => item.kind === 'todo' || (item.kind === 'event' && isOwnEvent(item.event))) && {
      delete: () => {
        const deletion: Deletion = {
          threads: targets,
          todoIds: others.flatMap((item) => (item.kind === 'todo' ? [item.todo.id] : [])),
          events,
        }
        if (events.length > 0) setDeleting(deletion)
        else deleteMixed(deletion)
      },
    }),
  }
  useKeymap(
    openId === null
      ? {
          ...(others.length > 0 ? mixed : common),
          ...lines(
            () => mail.moveFocus(1),
            () => mail.moveFocus(-1),
          ),
          open: () => {
            const focused = mail.rows.value.find((row) => row.key === mail.focus.value)
            if (focused) {
              if (focused.kind === 'mail') open(focused.conversation)
              else route(pathOf(focused))
            }
          },
          select: () => {
            const focus = mail.focus.value
            if (focus !== null) mail.toggleSelected(focus)
          },
          selectAll: () => mail.selectAll(),
          selectNone: () => mail.selectNone(),
          selectRead: () => mail.selectHaving('UNREAD', false),
          selectUnread: () => mail.selectHaving('UNREAD', true),
          selectStarred: () => mail.selectHaving('STARRED', true),
          selectUnstarred: () => mail.selectHaving('STARRED', false),
          // Else, home (`Shell`).
          ...(mail.selected.value.size > 0 && { up: () => mail.selectNone() }),
        }
      : {
          ...common,
          next: () => openSibling(1),
          previous: () => openSibling(-1),
          archiveNewer: () => archiveAndOpen(-1),
          archiveOlder: () => archiveAndOpen(1),
          back: backToList,
          up: backToList,
        },
  )

  return (
    <>
      {openId === null ? (
        <>
          {mail.rows.value.length > 0 && <ListToolbar mail={mail} actions={common} mixed={mixed} />}
          {deleting && (
            <Confirm
              title={deleting.events.length === 1 ? 'Delete the event' : `Delete ${deleting.events.length} events`}
              text={`${deleting.events.map((e) => `${e.subject || '(no title)'}, ${dateTime(e.start)}`).join('; ')}. Of a series, only the occurrence is. A meeting's attendees are told it is cancelled; once they are, undoing it invites them anew.`}
              action="Delete"
              confirm={() => deleteMixed(deleting)}
              close={() => setDeleting(null)}
            />
          )}
          <MessageList mail={mail} open={open} openOther={(row) => route(pathOf(row))} />
        </>
      ) : openThread ? (
        <>
          <ConversationToolbar
            mail={mail}
            actions={common}
            thread={openThread}
            back={backToList}
            unlisted={unlisted}
            bar={bar}
            // A message by itself, or one not listed, is of no list to go
            // through.
            place={
              view.kind === 'message' || unlisted
                ? null
                : {
                    index: conversations.indexOf(opened!),
                    count: list!.more ? null : conversations.length,
                    newer: sibling(-1) ? () => openSibling(-1) : null,
                    older: sibling(1) ? () => openSibling(1) : null,
                  }
            }
          />
          <ConversationView
            key={threadKey(shown!.at(-1)!)}
            mail={mail}
            thread={openThread}
            entries={shown!}
            bar={bar}
            back={backToList}
            // The path names an entry of it, which may be the one leaving.
            reopen={(entry) => route(pathFor(entry), true)}
          />
        </>
      ) : (
        <p class={styles.placeholder}>Loading…</p>
      )}
      {picking === 'label' && (
        <LabelPicker targets={targets} acting={acting} close={() => setPicking(null)} done={done} />
      )}
      {picking === 'move' && (
        <MovePicker
          targets={targets}
          acting={acting}
          done={done}
          from={view.kind === 'label' ? view.label : null}
          close={() => setPicking(null)}
        />
      )}
    </>
  )
}

/** What the window's title names of a list, with its unread as Gmail's
 * says (`Inbox (3)`); nothing while what it is of is loading. */
function listTitle(mail: MailStore, view: View): string[] {
  switch (view.kind) {
    case 'inbox':
      return [counted('All inboxes', (mail.accounts.value ?? []).reduce((n, a) => n + inboxUnread(a), 0))]
    case 'search':
      return [view.query, 'Search']
    case 'message':
      return []
    case 'all': {
      const account = mail.accounts.value?.find((a) => a.id === view.account)
      return account ? ['All Mail', account.address] : []
    }
    case 'label': {
      const account = mail.accounts.value?.find((a) => a.id === view.account)
      const label = account?.labels.find((l) => l.external_id === view.label)
      return label ? [counted(labelName(account!, label), label.unread), account!.address] : []
    }
  }
}

function counted(name: string, unread: number): string {
  return unread > 0 ? `${name} (${unread})` : name
}

/** What the keys, and the toolbar, do to the targets. */
type Actions = Record<
  'archive' | 'markRead' | 'markUnread' | 'delete' | 'spam' | 'star' | 'important' | 'notImportant' | 'label' | 'move',
  () => void
> & {
  /** Not of every match: each flag is a to-do. */
  flag?: () => void
}

/** An icon button of a toolbar; `null` disables it. */
function ToolButton(props: { label: string; icon: IconName; action: (() => void) | null }) {
  return (
    <button
      type="button"
      class={styles.tool}
      aria-label={props.label}
      title={props.label}
      disabled={props.action === null}
      onMouseDown={keepFocus}
      onClick={props.action ?? undefined}
    >
      <Icon name={props.icon} />
    </button>
  )
}

/** What a toolbar does to the threads, Gmail's groups of buttons. */
function ThreadActions(props: { mail: MailStore; actions: Actions; threads: Thread[] }) {
  const { mail, actions, threads } = props
  const { todos } = useServices()
  const unread = threads.some((t) => mail.having(t, 'UNREAD'))
  const flagged = threads.every((t) => t.entries.some((e) => todos.flagged.value.has(e.message)))
  const starred = threads.every((t) => mail.having(t, 'STARRED'))
  const important = threads.every((t) => mail.having(t, 'IMPORTANT'))
  return (
    <>
      <span class={styles.group}>
        <ToolButton label="Archive" icon="archive" action={actions.archive} />
        <ToolButton label={mail.spam(threads) ? 'Not spam' : 'Report spam'} icon="octagon-x" action={actions.spam} />
        <ToolButton label="Delete" icon="trash" action={actions.delete} />
      </span>
      <span class={styles.group}>
        {unread ? (
          <ToolButton label="Mark as read" icon="mail-open" action={actions.markRead} />
        ) : (
          <ToolButton label="Mark as unread" icon="mail" action={actions.markUnread} />
        )}
        <ToolButton label={flagged ? 'Unflag' : 'Flag for follow-up'} icon="flag" action={actions.flag ?? null} />
      </span>
      <span class={styles.group}>
        <ToolButton label="Move to" icon="folder" action={actions.move} />
        <ToolButton label="Label" icon="tag" action={actions.label} />
        <MenuButton
          label="More"
          icon="ellipsis-vertical"
          groups={[
            [
              { label: starred ? 'Remove star' : 'Add star', action: actions.star },
              important
                ? { label: 'Mark as not important', action: actions.notImportant }
                : { label: 'Mark as important', action: actions.important },
            ],
          ]}
        />
      </span>
    </>
  )
}

/** What the keys, and the toolbar, do to targets with other kinds among
 * them: what applies to every kind among them. */
type MixedActions = Partial<Pick<Actions, 'markRead' | 'star' | 'delete'>>

/** What a deletion of targets with events among them deletes, once asked:
 * as they were when it was. */
interface Deletion {
  threads: Thread[]
  todoIds: TodoId[]
  events: CalendarEvent[]
}

/** What a toolbar does to targets with other kinds among them, and any
 * threads with them. */
function MixedToolActions(props: { mail: MailStore; actions: MixedActions; threads: Thread[]; rooms: Room[] }) {
  const { mail, actions, threads, rooms } = props
  const unread = threads.some((t) => mail.having(t, 'UNREAD')) || rooms.some((r) => !caughtUp(r))
  const starred =
    threads.every((t) => mail.having(t, 'STARRED')) && rooms.every((r) => r.tags.includes(FAVOURITE))
  return (
    <>
      {actions.delete && (
        <span class={styles.group}>
          <ToolButton label="Delete" icon="trash" action={actions.delete} />
        </span>
      )}
      {actions.markRead && actions.star && (
        <span class={styles.group}>
          <ToolButton label="Mark as read" icon="mail-open" action={unread ? actions.markRead : null} />
          <ToolButton label={starred ? 'Remove star' : 'Add star'} icon="star" action={actions.star} />
        </span>
      )}
    </>
  )
}

/** Gmail's bar above the list: a box selecting all or none, with a menu
 * of which to select, and, while some are, what to do to them. */
function ListToolbar(props: { mail: MailStore; actions: Actions; mixed: MixedActions }) {
  const { mail, actions, mixed } = props
  const list = mail.list.value!
  const { conversations } = list
  const selected = mail.selected.value
  const chosen = conversations.filter((c) => selected.has(conversationKey(c))).map(threadOf)
  const others = selected.size > 0 ? mail.otherTargets.value : []
  const rooms = others.flatMap((item) => (item.kind === 'room' ? [item.room] : []))
  const rows = mail.rows.value.length
  const matching = mail.matching.value
  // With all those loaded selected, and more to load, Gmail's offer to
  // select every match (of mail alone); and once they are, a way back.
  const offer = !matching && others.length === 0 && chosen.length === conversations.length && list.more
  const count = useCount(mail, list.view, offer || matching)
  const all = count === null ? 'all' : `all ${count.toLocaleString()}`
  return (
    <div class={styles.toolbar} role="toolbar" aria-label="Selection">
      <span class={styles.select}>
        <input
          type="checkbox"
          aria-label="Select all"
          checked={selected.size === rows}
          indeterminate={selected.size > 0 && selected.size < rows}
          onMouseDown={keepFocus}
          onClick={() => (selected.size > 0 ? mail.selectNone() : mail.selectAll())}
        />
        <MenuButton
          label="Select"
          icon="chevron-down"
          start
          groups={[
            [
              { label: 'All', action: () => mail.selectAll() },
              { label: 'None', action: () => mail.selectNone() },
              { label: 'Read', action: () => mail.selectHaving('UNREAD', false) },
              { label: 'Unread', action: () => mail.selectHaving('UNREAD', true) },
              { label: 'Starred', action: () => mail.selectHaving('STARRED', true) },
              { label: 'Unstarred', action: () => mail.selectHaving('STARRED', false) },
            ],
          ]}
        />
      </span>
      {selected.size > 0 && (
        <>
          {others.length > 0 ? (
            <MixedToolActions mail={mail} actions={mixed} threads={chosen} rooms={rooms} />
          ) : (
            <ThreadActions mail={mail} actions={actions} threads={chosen} />
          )}
          <span class={styles.chosen}>
            {matching ? (count === null ? 'All' : count.toLocaleString()) : selected.size} selected
          </span>
        </>
      )}
      {offer && (
        <p class={styles.banner}>
          All {chosen.length} conversations shown are selected.{' '}
          <button type="button" onMouseDown={keepFocus} onClick={() => mail.selectMatching()}>
            Select {all} conversations in this list
          </button>
        </p>
      )}
      {matching && (
        <p class={styles.banner}>
          {all[0].toUpperCase() + all.slice(1)} conversations in this list are selected.{' '}
          <button type="button" onMouseDown={keepFocus} onClick={() => mail.selectNone()}>
            Clear selection
          </button>
        </p>
      )}
    </div>
  )
}

/** How many conversations the list of `view` lists, loaded or not, while
 * `wanted`; `null` until counted. Counted again each time it is wanted,
 * not as the list changes: a count may take a while. */
function useCount(mail: MailStore, view: View, wanted: boolean): number | null {
  const [counted, setCounted] = useState<{ view: View; count: number | null } | null>(null)
  useEffect(() => {
    if (!wanted) return
    let current = true
    mail.count().then((count) => current && setCounted({ view, count }))
    return () => {
      current = false
    }
  }, [mail, view, wanted])
  return counted?.view === view ? counted.count : null
}

/** Where the open conversation is in its list: `count` is `null` while
 * more are to load; `newer` and `older` open its neighbours, if listed. */
interface Place {
  index: number
  count: number | null
  newer: (() => void) | null
  older: (() => void) | null
}

/** Gmail's bar above a conversation: back to the list, what to do to it,
 * and where it is in the list, with the way to its neighbours. */
function ConversationToolbar(props: {
  mail: MailStore
  actions: Actions
  thread: Thread
  back: () => void
  /** Whether it is not in the list it was opened in. */
  unlisted: boolean
  place: Place | null
  bar: Ref<HTMLDivElement>
}) {
  const { place } = props
  return (
    <div ref={props.bar} class={styles.toolbar} role="toolbar" aria-label="Conversation actions">
      <span class={styles.group}>
        <ToolButton label="Back to the list" icon="arrow-left" action={props.back} />
      </span>
      <ThreadActions mail={props.mail} actions={props.actions} threads={[props.thread]} />
      {place && (
        <span class={styles.place}>
          {place.index + 1} of {place.count ?? 'many'}
          <ToolButton label="Newer" icon="chevron-left" action={place.newer} />
          <ToolButton label="Older" icon="chevron-right" action={place.older} />
        </span>
      )}
      {props.unlisted && <p class={styles.banner}>This conversation is not in this list.</p>}
    </div>
  )
}

/** A row of a search's item other than mail, in a mail list's columns:
 * its icon where a conversation's box and star are, its title where its
 * senders are, what it says where its subject is. */
function OtherRow(props: {
  mail: MailStore
  row: OtherItemRow
  id: string
  focused: Ref<HTMLLIElement> | null
  open: () => void
}) {
  const { mail, row } = props
  const parts = useParts(row)
  const isSelected = mail.selected.value.has(row.key)
  return (
    // A row of the list, which has the focus for it, and the keys (j/k,
    // Enter): the click is the pointer's way to them.
    // eslint-disable-next-line jsx-a11y/click-events-have-key-events
    <li
      ref={props.focused ?? undefined}
      id={props.id}
      role="option"
      class={[styles.row, props.focused && styles.focused, isSelected && styles.selected, parts.unread && styles.unread]
        .filter(Boolean)
        .join(' ')}
      aria-current={props.focused !== null || undefined}
      aria-selected={isSelected}
      onClick={props.open}
    >
      {/* Selected as mail is, with what applies to every kind selected. */}
      <input
        type="checkbox"
        aria-label="Select"
        checked={isSelected}
        onMouseDown={keepFocus}
        onClick={(event) => {
          event.stopPropagation()
          mail.toggleSelected(row.key)
        }}
      />
      <span class={styles.kind}>{parts.icon}</span>
      <span class={styles.from}>{parts.title}</span>
      <span class={styles.detail}>
        <span class={styles.text}>
          <span class={styles.subject}>{parts.detail}</span>
        </span>
        {parts.counts}
      </span>
      <span class={styles.clip} />
      <span class={parts.overdue ? `${styles.date} ${OVERDUE}` : styles.date}>{parts.when}</span>
    </li>
  )
}

function MessageList(props: {
  mail: MailStore
  open: (conversation: Conversation) => void
  openOther: (row: OtherItemRow) => void
}) {
  const { mail } = props
  const { home, todos, matrix } = useServices()
  const list = mail.list.value
  const focused = useRef<HTMLLIElement>(null)
  useEffect(() => {
    focused.current?.scrollIntoView({ block: 'nearest' })
  }, [mail.focus.value])

  const rows = mail.rows.value
  const listed = useRef<HTMLUListElement>(null)
  const cursor = rows.findIndex((row) => row.key === mail.focus.value)
  useListPlace(listed, rows.map((row) => row.key), list?.view, mail)
  // A search's rooms show their accounts'.
  if (!list?.loaded || !matrix.accounts.value) return <p class={styles.placeholder}>Loading…</p>
  if (rows.length === 0)
    return (
      <>
        <p class={styles.placeholder}>{list.view.kind === 'search' ? 'Nothing found.' : 'No messages.'}</p>
        <PartialRooms rooms={list.partialRooms} />
      </>
    )
  // With several accounts, each row says whose it is.
  const accounts = mail.accounts.value ?? []
  const address = (account: string) =>
    accounts.length > 1 ? accounts.find((a) => a.id === account)!.address : null
  const own = (account: string) => accounts.find((a) => a.id === account)?.identities ?? []
  return (
    <>
      <List
        tag="ul"
        list={listed}
        class={styles.list}
        label="Messages"
        cursor={cursor === -1 ? undefined : rowId(cursor)}
        multi
      >
        {rows.map((row, index) => {
          if (row.kind !== 'mail') {
            const isFocused = row.key === mail.focus.value
            return (
              <OtherRow
                key={row.key}
                mail={mail}
                row={row}
                id={rowId(index)}
                focused={isFocused ? focused : null}
                open={() => {
                  mail.focus.value = row.key
                  props.openOther(row)
                }}
              />
            )
          }
          const { conversation } = row
          const key = conversationKey(conversation)
          const held = home.heldBy.value.get(key)
          const thread = threadOf(conversation)
          const { latest } = conversation
          const isFocused = key === mail.focus.value
          const isFlagged = thread.entries.some((e) => todos.flagged.value.has(e.message))
          const isSelected = mail.selected.value.has(key)
          const count = thread.entries.length
          const unread = mail.countHaving(thread, 'UNREAD')
          return (
            // A row of the list, which has the focus for it, and the keys (j/k,
            // Enter): the click is the pointer's way to them.
            // eslint-disable-next-line jsx-a11y/click-events-have-key-events
            <li
              key={key}
              ref={isFocused ? focused : undefined}
              id={rowId(index)}
              role="option"
              class={[
                styles.row,
                isFocused && styles.focused,
                isSelected && styles.selected,
                unread > 0 && styles.unread,
              ]
                .filter(Boolean)
                .join(' ')}
              aria-current={isFocused || undefined}
              aria-selected={isSelected}
              onClick={() => props.open(conversation)}
            >
              <input
                type="checkbox"
                aria-label="Select"
                checked={isSelected}
                onMouseDown={keepFocus}
                onClick={(event) => {
                  event.stopPropagation()
                  mail.toggleSelected(key)
                }}
              />
              <Star mail={mail} thread={thread} />
              <span class={styles.from}>
                {senders(conversation.senders, own(latest.account))}
                {count > 1 && <span class={styles.count}> {count}</span>}
              </span>
              <span class={styles.summary}>
                <span class={styles.text}>
                  <span class={styles.tags}>
                    {isFlagged && <Flag />}
                    {address(latest.account) && <span class={styles.account}>{address(latest.account)}</span>}
                    <LabelChips mail={mail} thread={thread} />
                  </span>
                  <span class={styles.subject}>{latest.subject ?? '(no subject)'}</span>
                  <span class={styles.snippet}>{latest.snippet}</span>
                </span>
                <span class={styles.badge}>
                  {held && (
                    <Pill class={styles.bucketPill} tone={held.tone} title={`${held.bucket}: ${TONE_TITLES[held.tone]}`}>
                      {held.bucket}
                    </Pill>
                  )}
                  <UnreadOf unread={unread} one={count === 1} />
                </span>
              </span>
              <span class={styles.clip}>
                {conversation.has_attachments && (
                  <span title="Has attachments">
                    <Icon name="paperclip" />
                  </span>
                )}
              </span>
              <time class={styles.date} dateTime={new Date(latest.received_at).toISOString()}>
                {brief(latest.received_at)}
              </time>
            </li>
          )
        })}
        {list.more && <More mail={mail} loaded={rows.length} />}
      </List>
      {!list.more && <PartialRooms rooms={list.partialRooms} />}
    </>
  )
}

/** The end of a search that looked through rooms of which not the whole
 * history is stored (SPEC §9.2): what of each it may have missed. */
function PartialRooms(props: { rooms: RoomId[] }) {
  const { matrix } = useServices()
  const rooms = matrix.rooms.value ?? []
  const listed = props.rooms.flatMap((id) => rooms.filter((room) => room.id === id))
  if (listed.length === 0) return null
  const count = listed.length === 1 ? '1 room' : `${listed.length} rooms`
  return (
    <details class={styles.partial}>
      <summary>Only stored history is searched, and not all of {count} is.</summary>
      <ul aria-label="Rooms searched in part">
        {listed.map((room) => (
          <li key={room.id}>
            {room.name}: {storedHistory(room)}
          </li>
        ))}
      </ul>
    </details>
  )
}

/** The end of the rows loaded, with more to load: those load as
 * it comes into view, and again as more are listed while it is. */
function More(props: { mail: MailStore; loaded: number }) {
  const element = useRef<HTMLLIElement>(null)
  useLoadInView(element, props.loaded, () => props.mail.loadMore())
  return (
    <li ref={element} class={styles.more} role="presentation">
      Loading more…
    </li>
  )
}

/** The conversation open: its messages oldest first, the unread ones and
 * the latest expanded. */
function ConversationView(props: {
  mail: MailStore
  thread: Thread
  entries: Entry[]
  /** The toolbar that stays above it as it scrolls. */
  bar: RefObject<HTMLDivElement>
  back: () => void
  reopen: (entry: EntryId) => void
}) {
  const { mail, thread, entries, back, reopen } = props
  const { drafts, todos } = useServices()
  const { route } = useLocation()
  const latest = entries.at(-1)!

  const responder = (kind: Response, entry: Entry) => async () => {
    const content = await mail.loadMessage(entry.message)
    if (!content) return
    const own = mail.accounts.value!.find((a) => a.id === entry.account)!.identities
    const draft = respond(kind, content, own)
    const id = await drafts.create(entry.account, draft.content, draft.inReplyTo)
    if (!id) return
    route(composePath(id))
    if (kind === 'forward') await drafts.attachForwarded(id, content)
  }
  // Its messages are moved among by n/p, as Gmail's: the focus goes to
  // the one's header, which Enter folds; from none, to the one it opened at.
  const headers = () => [...article.current!.querySelectorAll<HTMLElement>('[data-entry] > section > header > button[aria-expanded]')]
  const moveMessage = (by: 1 | -1) => () => {
    const all = headers()
    const at = all.findIndex((h) => h.closest('[data-entry]')!.contains(document.activeElement))
    const to = at === -1 ? entries.findIndex((e) => e.id === opening) : Math.max(0, Math.min(at + by, all.length - 1))
    all[to].focus()
  }
  /** The message the focus is in, or else the latest: what is answered. */
  const answered = () => {
    const id = (document.activeElement as Element).closest<HTMLElement>('[data-entry]')?.dataset.entry
    return entries.find((e) => String(e.id) === id) ?? latest
  }
  const all = (open: boolean) => () => setExpanded(new Map(entries.map((e) => [e.id, open])))
  useKeymap({
    reply: () => responder('reply', answered())(),
    replyAll: () => responder('replyAll', answered())(),
    forward: () => responder('forward', answered())(),
    nextMessage: moveMessage(1),
    previousMessage: moveMessage(-1),
    expandAll: all(true),
    collapseAll: all(false),
  })

  // A message's own actions, from its menu. Those that take it out of the
  // view leave the conversation if it was all the view had, and else
  // reopen it by a message that stays.
  const actions = (entry: Entry): MessageActions => {
    const alone: Thread = { account: entry.account, subject: entry.subject, entries: [entry] }
    const leaving = (action: () => void) => () => {
      action()
      const staying = entries.filter((e) => e !== entry)
      if (staying.length === 0) back()
      else reopen(staying.at(-1)!.id)
    }
    return {
      reply: responder('reply', entry),
      replyAll: responder('replyAll', entry),
      forward: responder('forward', entry),
      trash: leaving(() => mail.trash([alone])),
      // Opening reads it: unread, the conversation is left, as Gmail does.
      markUnreadFrom: () => {
        mail.markUnreadFrom(thread, entry.id)
        back()
      },
      spam: mail.having(alone, 'SPAM') ? null : leaving(() => mail.setSpam([alone], true)),
      showOriginal: () => window.open(rawPath(entry.id), '_blank', 'noopener'),
      download: () => {
        const link = document.createElement('a')
        link.href = rawPath(entry.id)
        link.download = `${entry.subject ?? 'message'}.eml`
        link.click()
      },
    }
  }

  // Opening a conversation reads it, and so does mail arriving in it. The
  // thread is made anew each render; whether it is unread is the change.
  const unread = mail.having(thread, 'UNREAD')
  const current = useRef(thread)
  current.current = thread
  useEffect(() => {
    if (unread) mail.markRead([current.current], true, true)
  }, [mail, unread])

  // Which are expanded, by entry; as opened, until toggled.
  const [expanded, setExpanded] = useState<ReadonlyMap<EntryId, boolean>>(new Map())
  const [initially] = useState(() => {
    const label = mail.systemLabel(thread.account, 'UNREAD').id
    return new Set(entries.filter((e) => e.labels.includes(label)).map((e) => e.id))
  })
  const isExpanded = (entry: Entry) =>
    expanded.get(entry.id) ?? (entry === latest || initially.has(entry.id))

  // It opens at its first unread, or else at its latest, as Gmail's does;
  // at its subject, if that is its first message.
  const [opening] = useState(() => (entries.find((e) => initially.has(e.id)) ?? latest).id)
  const [atSubject] = useState(opening === entries[0].id)
  const article = useRef<HTMLElement>(null)
  const openingAt = useRef<HTMLLIElement>(null)
  useOpenAt(atSubject ? article : openingAt, article, props.bar)

  return (
    <article ref={article} class={styles.message}>
      <h1 class={styles.messageSubject}>
        {latest.subject ?? '(no subject)'}{' '}
        {thread.entries.some((e) => todos.flagged.value.has(e.message)) && <Flag />}
        <LabelChips mail={mail} thread={thread} />
      </h1>
      <ol class={styles.conversation} aria-label="Conversation">
        {entries.map((entry) => (
          <li key={entry.id} ref={entry.id === opening ? openingAt : undefined} data-entry={entry.id}>
            <ConversationMessage
              mail={mail}
              entry={entry}
              expanded={isExpanded(entry)}
              toggle={() => setExpanded(new Map(expanded).set(entry.id, !isExpanded(entry)))}
              actions={actions(entry)}
            />
          </li>
        ))}
      </ol>
      <div class={styles.responses}>
        <button type="button" onMouseDown={keepFocus} onClick={responder('replyAll', latest)}>
          <Icon name="reply-all" />
          Reply to all
        </button>
        <button type="button" onMouseDown={keepFocus} onClick={responder('reply', latest)}>
          <Icon name="reply" />
          Reply
        </button>
        <button type="button" onMouseDown={keepFocus} onClick={responder('forward', latest)}>
          <Icon name="forward" />
          Forward
        </button>
      </div>
    </article>
  )
}

/** Scrolls `target` to the top, below `bar`, and keeps it there as
 * `content` grows (its messages load, as they show, after it: those
 * before it are collapsed), until the user scrolls, clicks or types.
 * Not while a message's frame loads (or loads anew, its document
 * changed): laying out the page would lay the frame out before its
 * styles are in, as Firefox warns; loaded, it is fitted, and scrolled to
 * again. A frame has loaded the document it has once its load came
 * with it: not by its `readyState`, as before it begins to load it has
 * the browser's blank document, complete. What grows it is told by its
 * changes, not by a `ResizeObserver`, whose watching alone lays out
 * the frame inside, each frame, as it loads. */
function useOpenAt(target: RefObject<HTMLElement>, content: RefObject<HTMLElement>, bar: RefObject<HTMLElement>) {
  useLayoutEffect(() => {
    const element = target.current!
    const within = content.current!
    const loaded = new WeakMap<HTMLIFrameElement, string>()
    const pin = () => {
      const frames = [...within.querySelectorAll('iframe')]
      if (frames.some((frame) => loaded.get(frame) !== frame.srcdoc)) return
      element.style.scrollMarginTop = `${bar.current!.offsetHeight}px`
      element.scrollIntoView({ block: 'start' })
    }
    pin()
    // Once a frame, at most, once laid out: a body shown, a frame fitted.
    let frame = 0
    const later = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(pin)
    }
    const observer = new MutationObserver(later)
    observer.observe(within, { childList: true, subtree: true, attributes: true, characterData: true })
    // Before the frame's own handler fits it.
    const load = (event: Event) => {
      if (event.target instanceof HTMLIFrameElement) loaded.set(event.target, event.target.srcdoc)
      later()
    }
    within.addEventListener('load', load, true)
    const events = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const
    const stop = () => {
      observer.disconnect()
      within.removeEventListener('load', load, true)
      cancelAnimationFrame(frame)
      for (const type of events) window.removeEventListener(type, stop, true)
    }
    for (const type of events) window.addEventListener(type, stop, true)
    return stop
  }, [target, content, bar])
}

/** What can be done to one message of a conversation; `spam` is `null`
 * if it is spam already. */
interface MessageActions {
  reply: () => void
  replyAll: () => void
  forward: () => void
  trash: () => void
  markUnreadFrom: () => void
  spam: (() => void) | null
  showOriginal: () => void
  download: () => void
}

/** The entry's message as its account has it, raw (SPEC §8.9). */
function rawPath(entry: EntryId): string {
  return `/api/entries/${entry}/raw`
}

/** One message of a conversation: collapsed, its sender, snippet and
 * date; expanded, all of it, with its actions. */
function ConversationMessage(props: {
  mail: MailStore
  entry: Entry
  expanded: boolean
  toggle: () => void
  actions: MessageActions
}) {
  const { mail, entry, expanded, actions } = props
  // `null` if it failed to load.
  const [content, setContent] = useState<MessageContent | null | undefined>(undefined)
  const message = entry.message
  useEffect(() => {
    if (!expanded) return
    let current = true
    mail.loadMessage(message).then((loaded) => current && setContent(loaded))
    return () => {
      current = false
    }
  }, [mail, message, expanded])
  const date = content?.date_sent ? content.date_sent * 1000 : entry.received_at
  // The rules that would show its remote images: none, without any.
  const rules: ImageRuleState[] = content && content.remote_images.length > 0 ? mail.imageRules(content) : []
  const rulesHad = rules.filter((r) => r.always)
  return (
    <section class={expanded ? styles.expanded : undefined}>
      <header class={styles.messageHeader}>
        {/* Folds the message, or unfolds it: by Enter too, as n/p focus it. */}
        <button type="button" class={styles.messageToggle} aria-expanded={expanded} onMouseDown={keepFocus} onClick={props.toggle}>
          <span class={styles.from}>{address(entry.from_name, entry.from_addr)}</span>
          {!expanded && <span class={styles.snippet}>{entry.snippet}</span>}
          <time class={styles.date}>{dateTime(date)}</time>
        </button>
        <Star mail={mail} thread={{ account: entry.account, subject: entry.subject, entries: [entry] }} />
        {expanded && (
          <span class={styles.messageTools}>
            <button type="button" aria-label="Reply" title="Reply" onMouseDown={keepFocus} onClick={actions.reply}>
              <Icon name="reply" />
            </button>
            <MenuButton
              label="More"
              icon="ellipsis-vertical"
              groups={[
                [
                  { label: 'Reply', icon: 'reply', action: actions.reply },
                  { label: 'Reply to all', icon: 'reply-all', action: actions.replyAll },
                  { label: 'Forward', icon: 'forward', action: actions.forward },
                ],
                [
                  { label: 'Delete this message', icon: 'trash', action: actions.trash },
                  { label: 'Mark unread from here', icon: 'mail', action: actions.markUnreadFrom },
                ],
                ...(actions.spam ? [[{ label: 'Report spam', icon: 'octagon-x' as const, action: actions.spam }]] : []),
                ...(rulesHad.length > 0
                  ? [
                      rulesHad.map(({ rule }) => ({
                        label: `Don't always show ${ruleImages(rule)}`,
                        icon: 'image-off' as const,
                        action: () => void mail.alwaysShowImages(rule, false),
                      })),
                    ]
                  : []),
                [
                  { label: 'Download message', icon: 'download', action: actions.download },
                  { label: 'Show original', icon: 'code', action: actions.showOriginal },
                ],
              ]}
            />
          </span>
        )}
      </header>
      {expanded &&
        (content === undefined ? (
          <p class={styles.placeholder}>Loading…</p>
        ) : content === null ? (
          <p class={styles.placeholder}>The message could not be loaded.</p>
        ) : (
          <>
            <dl class={styles.headers}>
              {content.to_addrs.length > 0 && (
                <>
                  <dt>To</dt>
                  <dd>{content.to_addrs.join(', ')}</dd>
                </>
              )}
              {content.cc_addrs.length > 0 && (
                <>
                  <dt>Cc</dt>
                  <dd>{content.cc_addrs.join(', ')}</dd>
                </>
              )}
            </dl>
            <Attachments message={content} />
            {content.body_html === null ? (
              <TextBody text={content.body_text} fold={!forwards(content.subject)} />
            ) : (
              <HtmlBody
                html={content.body_html}
                fold={!forwards(content.subject)}
                hosts={content.remote_images}
                shown={mail.shownHosts(content)}
                rules={rules
                  .filter((r) => !r.always)
                  .map(({ rule }) => ({
                    label: ruleChoice(rule, content.remote_images),
                    action: () => void mail.alwaysShowImages(rule, true),
                  }))}
                pixels={content.tracking_pixels}
              />
            )}
          </>
        ))}
    </section>
  )
}

/** The images an image rule shows, as its descriptions say. */
function ruleImages(rule: ImageRule): string {
  switch (rule.type) {
    case 'sender':
      return `images from ${rule.address}`
    case 'domain':
      return `images from anyone at ${rule.domain}`
    case 'host':
      return `images hosted at ${rule.host}`
  }
}

/** A rule, as "Always show" offers it for a message of `hosts`. */
function ruleChoice(rule: ImageRule, hosts: RemoteHost[]): string {
  switch (rule.type) {
    case 'sender':
      return `From ${rule.address}`
    case 'domain':
      return `From anyone at ${rule.domain}`
    case 'host': {
      const images = hosts.find((h) => h.host === rule.host)!.images
      return `Hosted at ${rule.host} (${images === 1 ? '1 image' : `${images} images`}), from anyone`
    }
  }
}

/** A plain-text body; `fold`: as `HtmlBody`'s. */
function TextBody(props: { text: string; fold: boolean }) {
  const [shown, setShown] = useState(false)
  const [written, quote] = props.fold ? splitText(props.text) : [props.text, null]
  return (
    <>
      <pre class={styles.body}>
        <Linked text={written} />
      </pre>
      {quote !== null && <QuoteToggle shown={shown} toggle={() => setShown(!shown)} />}
      {quote !== null && shown && (
        <pre class={styles.body}>
          <Linked text={quote} />
        </pre>
      )}
    </>
  )
}

/** Plain text, its web and email addresses linked. */
function Linked(props: { text: string }) {
  return (
    <>
      {linkify(props.text).map((part, i) =>
        part.href === null ? (
          part.text
        ) : (
          <a key={i} href={part.href} target="_blank" rel="noopener noreferrer">
            {part.text}
          </a>
        ),
      )}
    </>
  )
}

/** The files attached, to download; not the images the body shows. */
function Attachments(props: { message: MessageContent }) {
  const files = props.message.attachments.filter((a) => !a.inline)
  if (files.length === 0) return null
  return (
    <ul class={styles.attachments} aria-label="Attachments">
      {files.map((a) => (
        <li key={a.index}>
          <a href={`/api/messages/${props.message.id}/attachments/${a.index}`} download={a.name ?? ''}>
            {a.name ?? `Attachment ${a.index + 1}`}
          </a>{' '}
          <span class={styles.size}>{fileSize(a.size)}</span>
        </li>
      ))}
    </ul>
  )
}

/** The labels worth showing beside a conversation: the user's own, of
 * any of its entries. */
function LabelChips(props: { mail: MailStore; thread: Thread }) {
  const ids = new Set(props.thread.entries.flatMap((e) => e.labels))
  const labels = [...ids]
    .map((id) => props.mail.labels.value.get(id))
    .filter((l): l is Label => l !== undefined && !l.system)
  return (
    <>
      {labels.map((label) => (
        <span key={label.id} class={styles.chip}>
          {label.name}
        </span>
      ))}
    </>
  )
}

/** Whether the thread has a star, and a button to toggle it. */
function Star(props: { mail: MailStore; thread: Thread }) {
  const { mail, thread } = props
  const starred = mail.having(thread, 'STARRED')
  return (
    <button
      type="button"
      class={[styles.star, starred && styles.starred].filter(Boolean).join(' ')}
      aria-label="Star"
      aria-pressed={starred}
      title={starred ? 'Starred' : 'Not starred'}
      onMouseDown={keepFocus}
      onClick={(event) => {
        event.stopPropagation()
        mail.setStar([thread], !starred)
      }}
    >
      <Icon name="star" filled={starred} />
    </button>
  )
}

function Flag() {
  return (
    <a href="/todos" class={styles.flag} title="Flagged: a to-do follows it up" onClick={(e) => e.stopPropagation()}>
      ⚑
    </a>
  )
}

function address(name: string | null, addr: string | null): string {
  if (name && addr) return `${name} <${addr}>`
  return name ?? addr ?? '(unknown)'
}

