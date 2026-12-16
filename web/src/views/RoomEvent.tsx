// An event of a room's timeline, on a line of its own (SPEC §12.11): its
// time, its sender, and what it says; messages with their reply, media,
// reactions and actions, state events summarized, and anything else as
// its JSON.

import { render } from 'preact'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks'
import { useLocation } from 'preact-iso'
import type {
  MemberReceipt,
  Room,
  RoomEvent,
  RepliedEvent,
  RoomEventId,
  ThreadSummary,
  UrlPreview,
} from '../generated/protocol'
import { useServices } from '../context'
import { isLocal, type MatrixStore, type Outgoing } from '../stores/matrix'
import type { TodoStore } from '../stores/todos'
import { ACTIVATE, keepFocus, useEscape } from '../keymap'
import { dateTime, fullDateTime, time } from '../format'
import {
  displayName,
  json,
  linkify,
  linkifyMessage,
  links,
  media,
  mediaPath,
  mxcPath,
  permalink,
  reactionName,
  senderColor,
  shown,
  stateSummary,
  TEXT,
  type Content,
  type Permalink,
  type Shown,
} from '../matrix'
import { Confirm } from './Confirm'
import { Icon } from './Icon'
import { useMediaQuery } from './mediaQuery'
import { MenuButton, type MenuItem } from './Menu'
import { ReactionPicker } from './ReactionPicker'
import { fileSize } from './size'
import { RoomPanelLink, roomMemberPath, roomPath, roomThreadPath } from './Room'
import styles from './Room.module.css'
import overlay from './Overlay.module.css'
import { Backdrop } from './Backdrop'

/** Of an event, the reactions and edits being sent. */
export type Overlay = readonly Outgoing[]

/** Media are shown at most this large, keeping their aspect ratio. */
const IMAGE_BOX = { width: 320, height: 240 }
const STICKER_BOX = { width: 128, height: 128 }

/** What a line's event is, and the account's to do to it. */
export interface Line {
  room: Room
  event: RoomEvent
  me: string
  overlay: Overlay
  /** Events, and reactions, being deleted. */
  pendingRedactions: ReadonlySet<string>
  reply: () => void
  edit: () => void
  /** Opens the thread the event is the root of, or would be; `null` in
   * a thread. */
  openThread: (() => void) | null
  /** Marks the room unread from the event on; `null` in a thread. */
  markUnread: (() => void) | null
  /** Opens a user's profile, by their user id. */
  openMember: (user: string) => void
}

/** What can be done to a line's event, by its buttons, or by keys while
 * it has the focus: each, but those that cannot. */
export interface LineActions {
  reply?: () => void
  edit?: () => void
  /** Opens its thread, if any. */
  thread?: () => void
  /** Opens the thread it would be the root of. */
  replyInThread?: () => void
  /** Reacts with the key (a custom reaction's image named by its
   * shortcode), unless the account has: then takes it back. */
  react?: (key: string, shortcode: string | null) => void
  delete?: () => void
  pin?: { pinned: boolean; toggle: () => void }
  /** Marks the room unread from it on. */
  markUnread?: () => void
  /** Flags it for follow-up, by a to-do of it; or, flagged, unflags it. */
  flag?: { flagged: boolean; toggle: () => void }
  /** Follows the thread it is (or would be) the root of, or unfollows it. */
  follow?: { followed: boolean; toggle: () => void }
}

/** How much of a message its to-do's title says. */
const TITLE_LENGTH = 80

export function lineActions(line: Line, services: { matrix: MatrixStore; todos: TodoStore }): LineActions {
  const { matrix, todos } = services
  const { room, event, me } = line
  const summary = stateSummary(event)
  const message = event.kind === 'm.room.message' || event.kind === 'm.sticker'
  const content = shown(event)
  const deleting = line.pendingRedactions.has(event.event_id)
  const own = event.sender === me
  const joined = room.membership === 'joined'
  const replyable = joined && message && !event.redacted
  // A message of a thread is no thread's root, even if its root is not
  // stored.
  const ofThread = event.thread_root !== null || content.content['m.relates_to']?.rel_type === 'm.thread'
  const threadable = replyable && line.openThread !== null && !ofThread
  const pinned = room.pinned.includes(event.event_id)
  const actions: LineActions = {}
  if (replyable) {
    actions.reply = line.reply
    actions.react = (key, shortcode) => {
      const mine = event.reactions
        .find((r) => r.key === key)
        ?.senders.find((s) => s.sender === me && !line.pendingRedactions.has(s.event_id))
      const pending = line.overlay.find((s) => s.content.type === 'reaction' && s.content.key === key)
      if (mine) matrix.send(room.id, { type: 'redaction', event: mine.event_id })
      else if (pending) {
        // Until the server has it, there is none of its to cancel.
        if (!isLocal(pending)) matrix.cancelSend(pending.id)
      } else matrix.send(room.id, { type: 'reaction', event: event.event_id, key, shortcode })
    }
  }
  if (replyable && own && TEXT.has(content.msgtype ?? '')) actions.edit = line.edit
  if (event.thread !== null && line.openThread !== null) actions.thread = line.openThread
  if (threadable) actions.replyInThread = line.openThread!
  if (own && !event.redacted && !deleting && event.encryption !== 'undecryptable' && summary === null) {
    actions.delete = () => matrix.send(room.id, { type: 'redaction', event: event.event_id })
  }
  if (line.markUnread !== null) actions.markUnread = line.markUnread
  if (event.kind === 'm.room.message' && !event.redacted) {
    actions.flag = {
      flagged: todos.flaggedEvents.value.has(event.id),
      // Titled by who said what: its first line.
      toggle: () => {
        const said = (content.body ?? '').split('\n')[0].slice(0, TITLE_LENGTH)
        void todos.toggleEventFlag(event.id, `${displayName(event.sender, event.sender_name)}: ${said}`)
      },
    }
  }
  if (joined && room.may_pin && message && !event.redacted && !deleting) {
    actions.pin = { pinned, toggle: () => matrix.setPinned(room.id, event.event_id, !pinned) }
  }
  // A deleted root is unfollowed, not followed.
  if (joined && message && (!event.redacted || event.followed) && !deleting && !ofThread && matrix.follows(room)) {
    const { followed } = event
    actions.follow = { followed, toggle: () => matrix.setFollowed(room.id, event.event_id, !followed) }
  }
  return actions
}

export function EventRow(
  props: Line & {
    /** Members who have read up to this event. */
    readers: readonly MemberReceipt[]
    /** Whether its reaction picker is open, and if by a key, which gives
     * it the focus; and to open or close it. */
    reacting: Reacting
    setReacting: (reacting: Reacting) => void
    /** Whether it is the event replied to or edited, which it shows. */
    target: boolean
    /** Whether deleting it is being asked about; and to ask, or stop. */
    confirming: boolean
    setConfirming: (confirming: boolean) => void
  },
) {
  const { room, event, me } = props
  const [source, setSource] = useState(false)
  const summary = stateSummary(event)
  const message = event.kind === 'm.room.message' || event.kind === 'm.sticker'
  const content = shown(event)
  const deleting = props.pendingRedactions.has(event.event_id)
  const own = event.sender === me
  const classes = [
    styles.row,
    summary !== null && styles.state,
    message && !own && !event.redacted && event.highlight && styles.mention,
    deleting && styles.pending,
    props.target && styles.target,
  ]
  const services = useServices()
  const can = lineActions(props, services)
  // Of the main timeline, a root whose thread's box is written in.
  const drafted = props.openThread !== null && services.matrix.drafts.written({ room: room.id, thread: event.id })
  const row = useRef<HTMLLIElement>(null)
  // Replied to or edited (by Up too), it shows, and is in view.
  useEffect(() => {
    if (props.target) row.current!.scrollIntoView({ block: 'nearest' })
  }, [props.target])
  const menu: MenuItem[] = []
  if (can.delete) menu.push({ label: 'Delete', icon: 'trash', action: () => props.setConfirming(true) })
  if (can.pin) menu.push({ label: can.pin.pinned ? 'Unpin' : 'Pin', icon: 'pin', action: can.pin.toggle })
  if (can.markUnread) menu.push({ label: 'Mark unread from here', icon: 'mail', action: can.markUnread })
  if (can.flag) menu.push({ label: can.flag.flagged ? 'Unflag' : 'Flag for follow-up', icon: 'flag', action: can.flag.toggle })
  if (can.follow) {
    const { followed, toggle } = can.follow
    menu.push({ label: followed ? 'Unfollow thread' : 'Follow thread', icon: 'bell', action: toggle })
  }
  menu.push({ label: source ? 'Hide source' : 'View source', icon: 'code', action: () => setSource(!source) })
  const joined = room.membership === 'joined'

  return (
    // Focusable, as the line the keys act on (`Events`).
    <li ref={row} class={classes.filter(Boolean).join(' ')} id={`${props.openThread ? '' : 'thread-'}event-${event.id}`} tabIndex={-1} data-event={event.id}>
      <time class={styles.time} dateTime={new Date(event.ts).toISOString()} title={fullDateTime(event.ts)}>
        {time(event.ts)}
      </time>
      {summary !== null ? (
        <span class={`${styles.sender} ${styles.muted}`} aria-hidden="true">
          {stateArrow(event)}
        </span>
      ) : (
        <Sender
          room={room}
          user={event.sender}
          name={event.sender_name}
          emote={content.msgtype === 'm.emote'}
          open={() => props.openMember(event.sender)}
        />
      )}
      <div class={styles.content}>
        {can.flag?.flagged && (
          <a href="/todos" class={styles.flag} title="Flagged: a to-do follows it up (Shift+T unflags)" aria-label="Flagged">
            ⚑
          </a>
        )}
        {event.replied && !event.redacted && <ReplyPreview replied={event.replied} />}
        {deleting ? (
          <span class={styles.muted}>Deleting…</span>
        ) : summary !== null ? (
          <span class={styles.muted}>
            {displayName(event.sender, event.sender_name)} {summary}
          </span>
        ) : (
          <Body room={room} event={event} content={content} overlay={props.overlay} openMember={props.openMember} />
        )}
        {!event.redacted && (
          <Reactions
            room={room}
            event={event}
            me={me}
            overlay={props.overlay}
            pendingRedactions={props.pendingRedactions}
            joined={joined}
            toggle={(key, shortcode) => can.react?.(key, shortcode)}
          />
        )}
        {(event.thread !== null || drafted) && props.openThread !== null && (
          <ThreadSummaryLink room={room} root={event.id} summary={event.thread} drafted={drafted} open={props.openThread} />
        )}
        {source && <pre class={styles.raw}>{pretty(event.raw)}</pre>}
      </div>
      <Readers room={room} readers={props.readers} />
      <div class={styles.actions}>
        {can.react && <ReactButton room={room} react={can.react} open={props.reacting} setOpen={props.setReacting} />}
        {can.reply && (
          <button type="button" aria-label="Reply" title="Reply (r)" onMouseDown={keepFocus} onClick={can.reply}>
            <Icon name="reply" />
          </button>
        )}
        {can.replyInThread && (
          <button
            type="button"
            aria-label="Reply in thread"
            title="Reply in thread (t)"
            onMouseDown={keepFocus}
            onClick={can.replyInThread}
          >
            <Icon name="messages-square" />
          </button>
        )}
        {can.edit && (
          <button type="button" aria-label="Edit" title="Edit (e)" onMouseDown={keepFocus} onClick={can.edit}>
            <Icon name="pencil" />
          </button>
        )}
        <MenuButton label="Options" icon="ellipsis-vertical" groups={[menu]} />
      </div>
      {props.confirming && can.delete && (
        <Confirm
          title="Delete message"
          text="It is deleted for everyone in the room; once the homeserver has it, that cannot be undone."
          action="Delete"
          confirm={can.delete}
          close={() => props.setConfirming(false)}
        />
      )}
    </li>
  )
}

/** Members' read receipts, at the line's end, in a column as wide on
 * every line (`--readers-width`): as many avatars as fit, or one fewer
 * and how many more. */
const READERS_SHOWN = 3

function Readers(props: { room: Room; readers: readonly MemberReceipt[] }) {
  const { readers } = props
  if (readers.length === 0) return <span />
  const names = readers.map((r) => displayName(r.member.user, r.member.name))
  const shown = readers.length > READERS_SHOWN ? READERS_SHOWN - 1 : READERS_SHOWN
  return (
    <span class={styles.readers} title={`Read by ${names.join(', ')}`} aria-label={`Read by ${names.join(', ')}`}>
      {readers.slice(0, shown).map((r, i) => (
        <MemberAvatar key={r.member.user} room={props.room} user={r.member.user} name={names[i]} />
      ))}
      {readers.length > shown && <span class={styles.muted}>+{readers.length - shown}</span>}
    </span>
  )
}

/** Before a state event, in the sender's place: what kind of change. */
function stateArrow(event: RoomEvent): string {
  if (event.kind !== 'm.room.member') return '•'
  const membership = json(event).content?.membership
  return membership === 'join' || membership === 'invite' ? '→' : membership === 'leave' || membership === 'ban' ? '←' : '•'
}

/** The sender, whose profile a click opens. */
function Sender(props: { room: Room; user: string; name: string | null; emote: boolean; open: () => void }) {
  const name = displayName(props.user, props.name)
  return (
    <RoomPanelLink href={roomMemberPath(props.room.id, props.user)} class={styles.sender} title={props.user} go={props.open}>
      <MemberAvatar room={props.room} user={props.user} name={name} />
      {/* An emote is `* Name does`, as IRC shows it. */}
      <span class={styles.name} style={{ color: senderColor(props.user) }}>
        {props.emote ? '*' : name}
      </span>
    </RoomPanelLink>
  )
}

/** Members whose avatars the server had none of (No Content, which an
 * image fails to load), so that their other lines do not ask again. */
const noAvatar = new Set<string>()

/** The member's avatar in the room, or their initial; `class` sizes it. */
export function MemberAvatar(props: { room: Room; user: string; name: string; class?: string }) {
  const cls = props.class ? `${styles.memberAvatar} ${props.class}` : styles.memberAvatar
  const key = `${props.room.id} ${props.user}`
  const [failed, setFailed] = useState(noAvatar.has(key))
  if (failed) {
    return (
      <span class={cls} style={{ background: senderColor(props.user) }} aria-hidden="true">
        {(props.name.match(/\p{L}|\p{N}/u)?.[0] ?? '?').toUpperCase()}
      </span>
    )
  }
  return (
    <img
      class={cls}
      src={`/api/rooms/${props.room.id}/members/${encodeURIComponent(props.user)}/avatar`}
      alt=""
      loading="lazy"
      onError={() => {
        noAvatar.add(key)
        setFailed(true)
      }}
    />
  )
}

/** What a message says, as last edited, or being edited. */
function Body(props: {
  room: Room
  event: RoomEvent
  content: Shown
  overlay: Overlay
  openMember: (user: string) => void
}) {
  const { room, event, content, openMember } = props
  if (event.redacted) {
    const reason = json(event).unsigned?.redacted_because?.content?.reason
    return <span class={styles.muted}>Message deleted{reason ? `: ${reason}` : ''}</span>
  }
  if (event.encryption === 'undecryptable') {
    return <span class={styles.muted}>Unable to decrypt this message.</span>
  }
  const editing = props.overlay.findLast((s) => s.content.type === 'text')
  if (editing?.content.type === 'text') {
    return (
      <span class={`${styles.body} ${styles.saving}`}>
        <Text room={room} text={editing.content.body} openMember={openMember} /> <span class={styles.muted}>(saving…)</span>
      </span>
    )
  }
  const edited = event.edit !== null && <Edited room={room} event={event} />
  // Of a thread whose root is not stored, which shows it.
  const orphan =
    event.kind === 'm.room.message' && event.thread_root === null && content.content['m.relates_to']?.rel_type === 'm.thread'
  const tag = orphan && <span class={styles.tag}>in a thread</span>
  if (event.kind === 'm.sticker') {
    return <Media room={room} event={event} content={content} box={STICKER_BOX} openMember={openMember} />
  }
  if (event.kind !== 'm.room.message') return <Raw event={event} />
  switch (content.msgtype) {
    case 'm.image':
    case 'm.video':
    case 'm.audio':
    case 'm.file':
      return (
        <>
          {tag}
          <Media room={room} event={event} content={content} box={IMAGE_BOX} openMember={openMember} />
          {edited}
        </>
      )
    case 'm.location':
      return (
        <span class={styles.body}>
          {tag}
          <Location content={content.content} />
          {edited}
        </span>
      )
  }
  // Others, whatever their type, as their text: clients should show it.
  if (content.body === null) return <Raw event={event} />
  const notice = content.msgtype === 'm.notice'
  const emote = content.msgtype === 'm.emote'
  return (
    <>
      <div class={[styles.body, notice && styles.notice].filter(Boolean).join(' ')}>
        {tag}
        {emote && <span style={{ color: senderColor(event.sender) }}>{displayName(event.sender, event.sender_name)} </span>}
        {content.html !== null ? (
          <Html room={room} html={content.html} openMember={openMember} />
        ) : (
          <Text room={room} text={content.body} openMember={openMember} />
        )}
        {edited}
      </div>
      {!notice && !room.encrypted && <LinkPreviews room={room} event={event} body={content.body} html={content.html} />}
    </>
  )
}

/** Links previewed under a message, at most. */
const PREVIEWS = 2

/** Previews of the pages the message links where it shows, as Element
 * shows them: not of links to Matrix users or rooms, nor in encrypted
 * rooms (the homeserver would learn of the links), nor of notices, which
 * bots send. */
function LinkPreviews(props: { room: Room; event: RoomEvent; body: string; html: string | null }) {
  const urls = [...new Set(links(props.body, props.html).filter((url) => !url.startsWith('https://matrix.to/')))].slice(
    0,
    PREVIEWS,
  )
  return (
    <>
      {urls.map((url) => (
        <LinkPreview key={url} room={props.room} event={props.event} url={url} />
      ))}
    </>
  )
}

function LinkPreview(props: { room: Room; event: RoomEvent; url: string }) {
  const { room, event, url } = props
  const { matrix } = useServices()
  const [preview, setPreview] = useState<UrlPreview | null>(null)
  useEffect(() => {
    let current = true
    matrix.preview(room.id, event.id, url).then((p) => current && setPreview(p))
    return () => {
      current = false
    }
  }, [matrix, room.id, event.id, url])
  if (preview === null) return null
  const image = preview.image === null ? null : mxcPath(preview.image)
  return (
    <a class={styles.preview} href={url} target="_blank" rel="noopener noreferrer">
      {image && (
        <img
          class={styles.previewImage}
          src={`/api/rooms/${room.id}/events/${event.id}/preview/${image}?url=${encodeURIComponent(url)}`}
          alt=""
          loading="lazy"
        />
      )}
      <span class={styles.previewText}>
        {preview.site_name !== null && preview.site_name !== preview.title && (
          <span class={styles.muted}>{preview.site_name}</span>
        )}
        {preview.title !== null && <strong>{preview.title}</strong>}
        {preview.description !== null && <span class={styles.previewDescription}>{preview.description}</span>}
      </span>
    </a>
  )
}

/** Plain text, its URLs linked; those to `matrix.to`, as pills. */
function Text(props: { room: Room; text: string; openMember: (user: string) => void }) {
  const follow = useFollow(props.room, props.openMember)
  return (
    <>
      {linkify(props.text).map((part, i) => {
        if (part.href === null) return part.text
        const link = permalink(part.href)
        return (
          <a
            key={i}
            class={link ? styles.pill : undefined}
            href={part.href}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(event) => link && follow(link) && event.preventDefault()}
          >
            {link ? <PillName room={props.room} link={link} /> : part.text}
          </a>
        )
      })}
    </>
  )
}

/** What a pill of text says: the user's name in the room, or the room's,
 * if the account has it; else the id or alias. */
function PillName(props: { room: Room; link: Permalink }) {
  const { room, link } = props
  const { matrix } = useServices()
  if (link.type === 'user') {
    const member = matrix.members(room.id).state.value?.members.find((m) => m.user === link.id)
    return <>{displayName(link.id, member?.name ?? null)}</>
  }
  return <>{linkedRoom(matrix, room, link.id)?.name ?? link.id}</>
}

/** Of the account's rooms, that of the room id, or of the address, once
 * the homeserver has resolved it. */
function linkedRoom(matrix: MatrixStore, room: Room, id: string): Room | undefined {
  const roomId = id[0] === '#' ? matrix.roomOfAlias(room.account, id) : id
  return matrix.rooms.value!.find((r) => r.account === room.account && r.room_id === roomId)
}

/** Follows a `matrix.to` link where it can: a user's to their profile, a
 * room's to the room, if the account has it (by an address, once
 * resolved). Whether it did; else the link opens matrix.to. */
function useFollow(room: Room, openMember: (user: string) => void): (link: Permalink) => boolean {
  const { matrix } = useServices()
  const { route } = useLocation()
  return (link) => {
    if (link.type === 'user') {
      openMember(link.id)
      return true
    }
    const linked = linkedRoom(matrix, room, link.id)
    if (linked) route(roomPath(linked.id))
    return linked !== undefined
  }
}

/** A link to a user with nothing in it. */
const EMPTY_USER_PILL = /<a\b[^>]*\bhref="https:\/\/matrix\.to\/#\/(?:@|%40)[^"]*"[^>]*>\s*<\/a>/i

/** A message's HTML, as the server sanitized it (SPEC §9.2). Its colours
 * are applied, as the Matrix spec has them (`data-mx-color`), its
 * spoilers revealed on click, and its links to `matrix.to` are pills,
 * followed as `Text`'s. */
function Html(props: { room: Room; html: string; openMember: (user: string) => void }) {
  const root = useRef<HTMLSpanElement>(null)
  const { matrix } = useServices()
  const follow = useFollow(props.room, props.openMember)
  const html = useMemo(() => linkifyMessage(props.html), [props.html])
  // A pill of a user with no text (as a bridge writes one for a user it
  // has not named yet) shows their name, as Element's pills do, or else
  // their address; the members are loaded only for such a pill.
  const unnamed = useMemo(() => EMPTY_USER_PILL.test(props.html), [props.html])
  const members = unnamed ? matrix.members(props.room.id).state.value?.members : undefined
  useLayoutEffect(() => {
    for (const anchor of root.current!.querySelectorAll('a[href]')) {
      const link = permalink(anchor.getAttribute('href')!)
      if (!link) continue
      if (link.type === 'user' && anchor.textContent!.trim() === '') {
        anchor.textContent = members?.find((m) => m.user === link.id)?.name ?? link.id
      }
      anchor.classList.add(styles.pill)
      // Its address resolved, for a click to follow.
      if (link.type === 'room') linkedRoom(matrix, props.room, link.id)
    }
    for (const element of root.current!.querySelectorAll<HTMLElement>('[data-mx-color], [data-mx-bg-color]')) {
      const color = element.dataset.mxColor
      const background = element.dataset.mxBgColor
      if (color && COLOR.test(color)) element.style.color = color
      if (background && COLOR.test(background)) element.style.backgroundColor = background
    }
    // A spoiler is shown by the keys too: Tab reaches it.
    for (const spoiler of root.current!.querySelectorAll<HTMLElement>('[data-mx-spoiler]')) {
      spoiler.tabIndex = 0
      spoiler.setAttribute('role', 'button')
    }
  }, [html, matrix, props.room, members])
  // Each code block with a button copying it, as Element's, beside it
  // rather than in it, so that it stays as the block scrolls. Of the HTML
  // only: moving a block resets its scrolling.
  useLayoutEffect(() => {
    const blocks = [...root.current!.querySelectorAll('pre')].map((pre) => {
      const block = document.createElement('div')
      block.className = styles.codeBlock
      pre.replaceWith(block)
      const button = document.createElement('span')
      button.className = styles.copyCode
      block.append(pre, button)
      render(<CopyCode code={pre} />, button)
      return { block, pre, button }
    })
    return () => {
      for (const { block, pre, button } of blocks) {
        render(null, button)
        block.replaceWith(pre)
      }
    }
  }, [html])
  return (
    // Of the links and spoilers in it, which are the controls.
    // eslint-disable-next-line jsx-a11y/no-static-element-interactions
    <span
      ref={root}
      class={styles.html}
      onClick={(event) => {
        const target = event.target as Element
        target.closest('[data-mx-spoiler]')?.classList.add(styles.revealed)
        const link = permalink(target.closest('a[href]')?.getAttribute('href') ?? '')
        if (link && follow(link)) event.preventDefault()
      }}
      onKeyDown={(event) => {
        const spoiler = (event.target as Element).closest('[data-mx-spoiler]')
        if (!spoiler || !ACTIVATE.includes(event.key)) return
        event.preventDefault()
        spoiler.classList.add(styles.revealed)
      }}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  )
}

/** Copies the code block's text. */
function CopyCode(props: { code: HTMLElement }) {
  const [copied, setCopied] = useState(false)
  return (
    <button
      type="button"
      aria-label={copied ? 'Copied' : 'Copy code'}
      title={copied ? 'Copied' : 'Copy code'}
      onMouseDown={keepFocus}
      onClick={async () => {
        await navigator.clipboard.writeText(props.code.textContent!)
        setCopied(true)
      }}
      onMouseLeave={() => setCopied(false)}
    >
      <Icon name={copied ? 'check' : 'copy'} />
    </button>
  )
}

/** The colours the Matrix spec lets messages set. */
const COLOR = /^#[0-9a-fA-F]{6}$/

function Raw(props: { event: RoomEvent }) {
  const { event } = props
  return (
    <details>
      <summary>
        <code>{event.msgtype ? `${event.kind} (${event.msgtype})` : event.kind}</code>
      </summary>
      <pre class={styles.raw}>{pretty(event.raw)}</pre>
    </details>
  )
}

export function pretty(raw: string): string {
  return JSON.stringify(JSON.parse(raw), null, 2)
}

/** Show a still frame under reduced motion until the link is hovered or focused. */
function TimelineImage(props: {
  src: string
  alt: string
  size: { width?: number; height?: number }
  href: string
  title: string
}) {
  const { src, alt, size, href, title } = props
  const still = useMediaQuery('(prefers-reduced-motion: reduce)')
  const [loaded, setLoaded] = useState(false)
  const image = useRef<HTMLImageElement>(null)
  const frame = useRef<HTMLCanvasElement>(null)
  useLayoutEffect(() => {
    if (!still || !loaded) return
    const img = image.current!
    const canvas = frame.current!
    canvas.width = img.width * devicePixelRatio
    canvas.height = img.height * devicePixelRatio
    // drawImage uses the animation's default image or first frame.
    canvas.getContext('2d')!.drawImage(img, 0, 0, canvas.width, canvas.height)
  }, [still, loaded])

  return (
    <a href={href} target="_blank" rel="noopener noreferrer" class={still ? `${styles.media} ${styles.still}` : styles.media} title={title}>
      <img ref={image} onLoad={() => setLoaded(true)} src={src} alt={alt} loading="lazy" {...size} />
      {still && <canvas ref={frame} />}
    </a>
  )
}

/** An image, video, audio or file the message sends. */
function Media(props: {
  room: Room
  event: RoomEvent
  content: Shown
  box: { width: number; height: number }
  openMember: (user: string) => void
}) {
  const { room, event, content } = props
  const found = media(room.id, event, content.content)
  const info: Content = content.content.info ?? {}
  const name: string = content.content.filename ?? content.body ?? 'file'
  // A body other than the file's name is a caption.
  const caption = content.content.filename !== undefined && content.body !== null && content.body !== name
  if (found === null) return <Raw event={event} />
  const size = fitted(info, props.box)
  let shownMedia
  if (event.kind === 'm.sticker' || content.msgtype === 'm.image') {
    const src = found.thumbnail ?? found.full
    shownMedia = <TimelineImage key={src} src={src} href={found.full} alt={content.body ?? name} title={name} size={size} />
  } else if (content.msgtype === 'm.video') {
    shownMedia = (
      <video
        class={styles.media}
        controls
        preload="none"
        src={found.full}
        poster={found.thumbnail ?? undefined}
        aria-label={name}
        {...size}
      />
    )
  } else if (content.msgtype === 'm.audio') {
    shownMedia = <audio class={styles.media} controls preload="none" src={found.full} aria-label={name} />
  } else {
    shownMedia = (
      <a href={found.full} download={name} class={styles.file}>
        <Icon name="download" />
        {name}
        {typeof info.size === 'number' && <span class={styles.muted}> ({fileSize(info.size)})</span>}
      </a>
    )
  }
  return (
    <span class={styles.mediaBlock}>
      {shownMedia}
      {caption &&
        (content.html !== null ? (
          <Html room={room} html={content.html} openMember={props.openMember} />
        ) : (
          <span class={styles.body}>
            <Text room={room} text={content.body!} openMember={props.openMember} />
          </span>
        ))}
    </span>
  )
}

/** The size media are shown at, within `box`, as the event says they are. */
function fitted(info: Content, box: { width: number; height: number }): { width?: number; height?: number } {
  const { w, h } = info
  if (typeof w !== 'number' || typeof h !== 'number' || w <= 0 || h <= 0) return {}
  const scale = Math.min(1, box.width / w, box.height / h)
  return { width: Math.round(w * scale), height: Math.round(h * scale) }
}

/** A location, as a link to it on OpenStreetMap. */
function Location(props: { content: Content }) {
  const { content } = props
  const at = /^geo:(-?[\d.]+),(-?[\d.]+)/.exec(content.geo_uri ?? '')
  if (!at) return <>{content.body}</>
  const [, lat, lon] = at
  return (
    <a href={`https://www.openstreetmap.org/?mlat=${lat}&mlon=${lon}#map=16/${lat}/${lon}`} target="_blank" rel="noopener noreferrer">
      📍 {content.body ?? `${lat}, ${lon}`}
    </a>
  )
}

/** What a reply answers, above it; a click shows it, if loaded. */
function ReplyPreview(props: { replied: RepliedEvent }) {
  const { replied } = props
  const body = replied.redacted ? 'Message deleted' : (replied.body ?? replied.kind)
  return (
    <button
      type="button"
      class={styles.reply}
      onMouseDown={keepFocus}
      onClick={() => reveal(replied.id)}
    >
      <Icon name="reply" />
      <span style={{ color: senderColor(replied.sender) }}>{displayName(replied.sender, replied.sender_name)}</span>{' '}
      <span class={styles.quoted}>{body}</span>
    </button>
  )
}

/** Under a thread's root, as Element's: how many replies, and the
 * latest (`summary`, if it has any); and whether its box is written in. */
function ThreadSummaryLink(props: {
  room: Room
  root: RoomEventId
  summary: ThreadSummary | null
  drafted: boolean
  open: () => void
}) {
  const { summary } = props
  const latest = summary?.latest
  const name = latest && displayName(latest.sender, latest.sender_name)
  return (
    <RoomPanelLink href={roomThreadPath(props.room.id, props.root)} class={styles.threadSummary} onMouseDown={keepFocus} go={props.open}>
      <Icon name="messages-square" />
      {summary && <span class={styles.threadCount}>{summary.replies === 1 ? '1 reply' : `${summary.replies} replies`}</span>}
      {props.drafted && (
        <span class={styles.threadDraft}>
          <Icon name="pencil" />
          Draft
        </span>
      )}
      {latest && (
        <>
          <MemberAvatar room={props.room} user={latest.sender} name={name!} />
          <span style={{ color: senderColor(latest.sender) }}>{name}</span>
          <span class={styles.quoted}>{latest.redacted ? 'Message deleted' : (latest.body ?? latest.kind)}</span>
        </>
      )}
    </RoomPanelLink>
  )
}

/** Scrolls to the event's line in the timeline, if on show, and
 * highlights it a while. */
export function reveal(event: RoomEventId) {
  const target = document.getElementById(`event-${event}`)
  if (target) revealLine(target)
}

/** Scrolls to the line, and highlights it a while. */
export function revealLine(line: HTMLElement) {
  line.scrollIntoView({ block: 'center' })
  line.classList.add(styles.highlight)
  setTimeout(() => line.classList.remove(styles.highlight), 2000)
}

/** The reactions to the event: a click on one adds the account's own, or
 * takes it back. Those being sent count, and those being taken back do
 * not. */
function Reactions(props: {
  room: Room
  event: RoomEvent
  me: string
  overlay: Overlay
  pendingRedactions: ReadonlySet<string>
  joined: boolean
  toggle: (key: string, shortcode: string | null) => void
}) {
  const { event, me } = props
  const sending = props.overlay.filter((s) => s.content.type === 'reaction')
  const keys = [...event.reactions.map((r) => r.key)]
  for (const item of sending) {
    if (item.content.type === 'reaction' && !keys.includes(item.content.key)) keys.push(item.content.key)
  }
  if (keys.length === 0) return null
  return (
    <ul class={styles.reactions} aria-label="Reactions">
      {keys.map((key) => {
        const senders = (event.reactions.find((r) => r.key === key)?.senders ?? []).filter(
          (s) => !props.pendingRedactions.has(s.event_id),
        )
        const mine = senders.find((s) => s.sender === me)
        const pending = sending.find((s) => s.content.type === 'reaction' && s.content.key === key)
        const count = senders.length + (pending && !mine ? 1 : 0)
        if (count === 0) return null
        const names = senders.map((s) => displayName(s.sender, s.sender_name))
        if (pending && !mine) names.push('you')
        const shortcode =
          event.reactions.find((r) => r.key === key)?.shortcode ??
          (pending?.content.type === 'reaction' ? pending.content.shortcode : null)
        return (
          <li key={key}>
            <button
              type="button"
              class={[styles.reaction, (mine || pending) && styles.own, pending && styles.saving].filter(Boolean).join(' ')}
              aria-pressed={mine !== undefined || pending !== undefined}
              title={`${names.join(', ')} reacted with ${reactionName(key, shortcode)}`}
              disabled={!props.joined}
              onMouseDown={keepFocus}
              onClick={() => props.toggle(key, shortcode)}
            >
              <ReactionKey room={props.room} event={event} reactionKey={key} shortcode={shortcode} /> {count}
            </button>
          </li>
        )
      })}
    </ul>
  )
}

/** What a reaction reacts with: its emoji (or text), or a custom one's
 * image, served as media the event names. */
export function ReactionKey(props: { room: Room; event: RoomEvent; reactionKey: string; shortcode: string | null }) {
  const { reactionKey: key } = props
  const src = mediaPath(props.room.id, props.event, key)
  if (src === null) return <>{key}</>
  return <img class={styles.customReaction} src={src} alt={reactionName(key, props.shortcode)} />
}

/** Whether a line's reaction picker is open: by the pointer, or by a
 * key (`+`); which of its controls takes the focus (`ReactionPicker`). */
export type Reacting = null | 'pointer' | 'key'

/** The button offering reactions, in its picker. */
function ReactButton(props: {
  room: Room
  react: (key: string, shortcode: string | null) => void
  open: Reacting
  setOpen: (open: Reacting) => void
}) {
  const { open, setOpen } = props
  const root = useRef<HTMLSpanElement>(null)
  const close = () => setOpen(null)
  useEscape(open !== null ? close : null)
  useEffect(() => {
    if (open === null) return
    const outside = (event: PointerEvent) => {
      if (!root.current!.contains(event.target as Node)) setOpen(null)
    }
    document.addEventListener('pointerdown', outside)
    return () => document.removeEventListener('pointerdown', outside)
  }, [open, setOpen])
  return (
    <span class={styles.reactRoot} ref={root}>
      <button
        type="button"
        aria-label="React"
        title="React (+)"
        aria-expanded={open !== null}
        onMouseDown={keepFocus}
        onClick={() => setOpen(open === null ? 'pointer' : null)}
      >
        <Icon name="smile-plus" />
      </button>
      {open !== null && (
        <ReactionPicker
          room={props.room}
          by={open}
          choose={(key, shortcode) => {
            close()
            props.react(key, shortcode)
          }}
          leave={close}
        />
      )}
    </span>
  )
}

/** That the message was edited; a click shows how. */
function Edited(props: { room: Room; event: RoomEvent }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button
        type="button"
        class={styles.edited}
        title={`Edited ${fullDateTime(props.event.edit!.ts)}`}
        onMouseDown={keepFocus}
        onClick={() => setOpen(true)}
      >
        (edited)
      </button>
      {open && <EditHistory room={props.room} event={props.event} close={() => setOpen(false)} />}
    </>
  )
}

/** The message as first sent, then as each edit made it. */
function EditHistory(props: { room: Room; event: RoomEvent; close: () => void }) {
  const { close } = props
  useEscape(close)
  return (
    <Backdrop class={overlay.backdrop} close={close}>
      <div class={overlay.dialog} role="dialog" aria-label="Edit history">
        <h2>Edit history</h2>
        <Versions room={props.room} event={props.event} />
      </div>
    </Backdrop>
  )
}

/** The message as first sent, then as each edit made it. */
export function Versions(props: { room: Room; event: RoomEvent }) {
  const { room, event } = props
  const { matrix } = useServices()
  const [edits, setEdits] = useState<RoomEvent[] | null>(null)
  useEffect(() => {
    let current = true
    matrix.edits(room.id, event.id).then((edits) => {
      if (current && edits) setEdits(edits)
    })
    return () => {
      current = false
    }
  }, [matrix, room.id, event.id])
  const versions: Array<{ ts: number; body: string }> = [{ ts: event.ts, body: event.body ?? '' }]
  for (const edit of edits ?? []) {
    const body = json(edit).content?.['m.new_content']?.body
    versions.push({ ts: edit.ts, body: typeof body === 'string' ? body : '' })
  }
  return edits === null ? (
    <p class={styles.muted}>Loading…</p>
  ) : (
    <ol class={styles.history} aria-label="Versions">
      {versions.map((version, i) => (
        <li key={i}>
          <time class={styles.muted}>{dateTime(version.ts)}</time>
          <div class={styles.body}>{version.body}</div>
        </li>
      ))}
    </ol>
  )
}

/** Membership changes in a row, folded into a line, as Element folds
 * them; unfolded on click. */
export function MembershipRun(props: { room: Room; events: readonly RoomEvent[] }) {
  const { events } = props
  const said = events.map((e) => `${displayName(e.sender, e.sender_name)} ${stateSummary(e) ?? 'changed membership'}`)
  const first = events[0]
  return (
    <li class={`${styles.row} ${styles.state}`}>
      <time class={styles.time} dateTime={new Date(first.ts).toISOString()} title={fullDateTime(first.ts)}>
        {time(first.ts)}
      </time>
      <span class={`${styles.sender} ${styles.muted}`} aria-hidden="true">
        •
      </span>
      <details class={styles.content}>
        <summary class={styles.muted}>
          {events.length} membership changes: {said.slice(0, 2).join(', ')}…
        </summary>
        <ul class={styles.run}>
          {events.map((e, i) => (
            <li key={e.id}>
              <time class={styles.muted} title={fullDateTime(e.ts)}>
                {time(e.ts)}
              </time>{' '}
              <span class={styles.muted}>{said[i]}</span>
            </li>
          ))}
        </ul>
      </details>
    </li>
  )
}
