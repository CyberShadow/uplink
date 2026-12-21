// A row of an item, alike wherever items of every kind are listed (home's
// buckets, a search's, SPEC §12.13): its icon, its title, what it says
// (with its counts at the end), and when. The list makes the row (`ROW`,
// a grid of those, or a mail list's own) and what it does.

import type { ComponentChildren } from 'preact'
import type { CalendarEvent, Conversation, Identity, Room, RoomEvent, RoomHits, RoomPreview, Sender, Todo } from '../generated/protocol'
import { ROOM_UNREAD_COUNTED } from '../generated/protocol'
import { useServices } from '../context'
import { brief, date } from '../format'
import { isOwn } from '../identities'
import type { Row } from '../items'
import { gist, shown } from '../matrix'
import { Badge } from './Badge'
import { calendarPath } from './Calendar'
import { Icon } from './Icon'
import { roomPath, roomSearchPath, roomThreadPath } from './Room'
import { RoomAvatar } from './RoomAvatar'
import { flaggedPath } from './Todos'
import styles from './ItemRow.module.css'

/** The row's class: the cells' grid. */
export const ROW = styles.row
/** Of when a to-do is due, past. */
export const OVERDUE = styles.overdue

export type OtherItemRow = Exclude<Row, { kind: 'mail' }>

/** What a row of an item shows. `detail`'s text is cut short at its end,
 * before `counts`; the title, the subject, are bold of what is unread. */
export interface Parts {
  icon: ComponentChildren
  title: ComponentChildren
  detail: ComponentChildren
  counts?: ComponentChildren
  /** When it was, briefly. */
  when: string
  /** A to-do's due date, past. */
  overdue?: boolean
  unread?: boolean
}

/** The row's cells, of `ROW`'s grid. */
export function Cells(props: Parts) {
  return (
    <>
      {props.icon}
      <span class={props.unread ? `${styles.title} ${styles.bold}` : styles.title}>{props.title}</span>
      <span class={styles.detail}>
        <span class={styles.text}>{props.detail}</span>
        {props.counts}
      </span>
      <span class={props.overdue ? `${styles.when} ${styles.overdue}` : styles.when}>{props.when}</span>
    </>
  )
}

/** The icon of a kind, at a row's start. */
export function KindIcon(props: { name: 'list-todo' | 'calendar' | 'mail' }) {
  return <Icon name={props.name} class={styles.kind} />
}

/** An item's row's cells. */
export function ItemCells(props: { row: Row }) {
  const { row } = props
  if (row.kind === 'mail') return <ConversationCells conversation={row.conversation} />
  return <OtherCells row={row} />
}

function OtherCells(props: { row: OtherItemRow }) {
  return <Cells {...useParts(props.row)} />
}

/** What a row of an item other than mail shows. */
export function useParts(row: OtherItemRow): Parts {
  const { matrix } = useServices()
  switch (row.kind) {
    case 'todo':
      return todoParts(row.todo)
    case 'event':
      return eventParts(row.event)
    case 'room':
      return roomParts(row.room, row.hits, matrix.accounts.value!.find((a) => a.id === row.room.account)!.mxid)
  }
}

/** Where an item other than mail opens: a room found by its messages,
 * with its search for them; a room whose preview is a thread reply, that
 * thread at the reply. */
export function pathOf(row: OtherItemRow): string {
  switch (row.kind) {
    case 'room': {
      if (row.hits !== null) return roomSearchPath(row.room.id, row.query)
      const preview = row.room.preview
      return preview?.thread_root != null ? roomThreadPath(row.room.id, preview.thread_root, preview.event) : roomPath(row.room.id)
    }
    case 'todo':
      return flaggedPath(row.todo) ?? '/todos'
    case 'event':
      return calendarPath('agenda', date(new Date(row.event.start)), row.event.id)
  }
}

function todoParts(todo: Todo): Parts {
  return {
    icon: <KindIcon name="list-todo" />,
    title: todo.title,
    detail: todo.notes,
    when: todo.due ?? '',
    overdue: todo.due !== null && todo.due < date(new Date()),
  }
}

function eventParts(event: CalendarEvent): Parts {
  return { icon: <KindIcon name="calendar" />, title: event.subject, detail: event.location, when: brief(event.start) }
}

/** Its name, what calls for the user or what its latest message says,
 * then its mentions and unread count (SPEC §12.14). Found by its
 * messages, it shows how many matched and what the latest says. */
function roomParts(room: Room, hits: RoomHits | null, me: string): Parts {
  const at = hits ? hits.latest.ts : room.last_event_ts
  return {
    icon: <RoomAvatar room={room} class={styles.kind} />,
    unread: room.unread > 0,
    title: (
      <>
        {room.name}
        {hits && <span class={styles.count}> {hits.count}</span>}
      </>
    ),
    detail: hits ? (
      said(hits.latest, me)
    ) : room.membership === 'invited' ? (
      <span class={styles.subject}>Invited</span>
    ) : (
      room.preview && <Preview preview={room.preview} me={me} />
    ),
    counts: (
      <>
        <Badge count={room.mentions} tone="alert" prefix="@" title="Mentioning you" />
        <span class={styles.badge}>
          <UnreadOf unread={room.unread} one={false} counted={ROOM_UNREAD_COUNTED} />
        </span>
      </>
    ),
    when: at === null ? '' : brief(at),
  }
}

function Preview({ preview, me }: { preview: RoomPreview; me: string }) {
  return (
    <>
      {preview.thread_root !== null && (
        <span role="img" aria-label="In a thread" title="In a thread">
          <Icon name="messages-square" class={styles.thread} />
        </span>
      )}
      {gist(preview, me)}
    </>
  )
}

/** What a matched message says. */
function said(event: RoomEvent, me: string): string {
  const { msgtype, body } = shown(event)
  return gist(
    { event: event.id, thread_root: event.thread_root, sender: event.sender, sender_name: event.sender_name, kind: event.kind, msgtype, body },
    me,
  )
}

/** Its senders and how many messages it has, its latest's subject and
 * snippet, and how many are unread at the end. Home alone uses these
 * cells, under the bucket heading, so they omit the bucket pill that
 * appears in other lists (SPEC §12.14). */
export function ConversationCells(props: { conversation: Conversation }) {
  const { mail } = useServices()
  const { conversation } = props
  const { latest } = conversation
  const own = mail.accounts.value?.find((a) => a.id === latest.account)?.identities ?? []
  const unreadLabel = mail.systemLabel(latest.account, 'UNREAD').id
  const members = [latest, ...conversation.earlier]
  const unread = members.filter((m) => m.labels.includes(unreadLabel)).length
  return (
    <>
      <KindIcon name="mail" />
      <span class={unread > 0 ? `${styles.title} ${styles.bold}` : styles.title}>
        {senders(conversation.senders, own)}
        {members.length > 1 && <span class={styles.count}> {members.length}</span>}
      </span>
      <span class={styles.detail}>
        <span class={styles.text}>
          <span class={unread > 0 ? `${styles.subject} ${styles.bold}` : styles.subject}>
            {latest.subject ?? '(no subject)'}
          </span>{' '}
          — {latest.snippet}
        </span>
        <span class={styles.badge}>
          <UnreadOf unread={unread} one={members.length === 1} />
        </span>
      </span>
      <time class={styles.when} dateTime={new Date(latest.received_at).toISOString()}>
        {brief(latest.received_at)}
      </time>
    </>
  )
}

/** The pill for how many messages of a conversation (or room) are unread,
 * at its row's end, apart from the count after its senders: unless it
 * has `one` message, whose being unread the row's bold says; counted
 * only so far, if `counted` (a room's). */
export function UnreadOf(props: { unread: number; one: boolean; counted?: number }) {
  if (props.unread === 0 || props.one) return null
  const title =
    props.unread === props.counted
      ? `More than ${(props.unread - 1).toLocaleString()} unread`
      : props.unread === 1
        ? '1 unread'
        : `${props.unread} unread`
  return <Badge count={props.unread} tone="unread" title={title} counted={props.counted} />
}

/** A conversation's senders, as Gmail's rows name them: the one by name;
 * several by first names, `me` for the account's identities, the first
 * and the last two if there are many. */
export function senders(list: Sender[], own: readonly Identity[]): string {
  const name = (s: Sender, brief: boolean) => {
    if (s.addr && isOwn(own, s.addr)) return 'me'
    const full = s.name ?? s.addr ?? '(unknown sender)'
    return brief && s.name ? s.name.split(/\s+/)[0] : full
  }
  if (list.length === 1) return name(list[0], false)
  const names = list.map((s) => name(s, true))
  return (names.length > 3 ? [names[0], '…', ...names.slice(-2)] : names).join(', ')
}
