// An in-memory stand-in for uplink's mail, draft and outbox requests, for
// the store and view tests. Like the real server, it delivers an op's log
// entry before the op's response (SPEC §5.4).

import { EMPTY } from '../compose/reply'
import type { Blobs } from '../blobs'
import type { Requester, Subscriber, Subscription, UnseenListener, WindowListener } from '../connection'
import { RequestError } from '../connection'
import type {
  Attachment,
  Badge,
  Unseen,
  Urgency,
  RoomPreview,
  Place,
  Account,
  CalendarEvent,
  TimeZone,
  EventDetails,
  EventResponse,
  PendingResponse,
  PendingEventChange,
  EventFields,
  ClientRequest,
  Conversation,
  Draft,
  OutboxItem,
  AccountOutbox,
  Failing,
  PendingChanges,
  DraftField,
  DraftFormat,
  RoomBox,
  RoomDraft,
  Splice,
  Entry,
  ImageRule,
  MessageContent,
  EntryId,
  Identity,
  Label,
  LabelKind,
  LabelId,
  LabelState,
  Item,
  ItemPosition,
  ListPosition,
  Listed,
  ListScope,
  ListingProgress,
  LogEntry,
  MatrixAccount,
  MatrixSecurity,
  MatrixContent,
  MatrixSend,
  MatrixVerification,
  ImagePack,
  MemberInfo,
  RoomPowers,
  GapId,
  ReadMarker,
  RoomEventId,
  VerificationPhase,
  Membership,
  PendingRoomTags,
  PendingPins,
  PendingFollows,
  FollowChange,
  PinChange,
  PendingSpaceOrders,
  Room,
  RoomEvent,
  MemberReceipt,
  RoomMember,
  RoomId,
  Sender,
  ServerEvent,
  WindowChange,
  RoomTagChange,
  SpaceOrderChange,
  TimelinePage,
  Todo,
  TodoEdit,
  ServerResponse,
  UploadedBlob,
  MessageId,
  UrlPreview,
  UnknownNames,
} from '../generated/protocol'
import type { Client } from '../stores/client'
import { ruleKey } from '../stores/mail'
import { apply } from '../compose/splice'
import { sendSummary } from '../matrix'
import { before, compare, keyOf, positionOf } from '../items'

/** A page of a list of every kind (SPEC §8.7): up to `limit` of `items`
 * after `after`, as listed. */
function page(items: Item[], after: ItemPosition | null, limit: number): { items: Item[]; next: ItemPosition | null } {
  const listed = [...items].sort(compare).filter((item) => after === null || before(after, positionOf(item)) < 0)
  const first = listed.slice(0, limit)
  return { items: first, next: listed.length > limit ? positionOf(first.at(-1)!) : null }
}

/** The Matrix account's user. */
export const ME = '@me:example.org'
/** The Matrix account's recovery key. */
export const RECOVERY_KEY = 'EsTc 1234 5678'

const SYSTEM = ['INBOX', 'UNREAD', 'STARRED', 'IMPORTANT', 'SENT', 'DRAFT', 'TRASH', 'SPAM']
/** Microsoft 365's well-known folders, by the ids uplink gives them. */
const M365_FOLDERS = ['INBOX', 'SENT', 'DRAFT', 'TRASH', 'SPAM', 'ARCHIVE']
const HIDING = ['TRASH', 'SPAM']

interface Undoable {
  /** Applies the inverse, recording it as an entry; returns the entry. */
  revert: () => number
  undone: boolean
}

const NO_POWERS: RoomPowers = { invite: false, name: false, topic: false }

/** A room's preview message, as last edited. */
function preview(event: RoomEvent | undefined): RoomPreview | null {
  if (!event) return null
  const edited = event.edit && (JSON.parse(event.edit.content) as { msgtype?: string; body?: string })
  return {
    event: event.id,
    thread_root: event.thread_root,
    sender: event.sender,
    sender_name: event.sender_name,
    kind: event.kind,
    msgtype: edited?.msgtype ?? event.msgtype,
    body: edited?.body ?? event.body,
  }
}

/** A subscription's window, as the client was last told of it. */
interface FakeWindow {
  query: string
  unknown: UnknownNames
  limit: number
  listener: WindowListener
  items: Map<string, Listed<Item>>
  more: boolean
  partialRooms: RoomId[]
  scope: ListScope | null
}

/** A window of the unseen, as the fake keeps it. */
interface FakeUnseenWindow {
  query: string
  listener: UnseenListener
  listed: Map<string, Listed<Unseen>>
}

/** What changed of a window that `had` what it lists now, `listed`, as
 * the server says it. */
function difference<T>(
  had: ReadonlyMap<string, Listed<T>>,
  listed: Listed<T>[],
  more: boolean,
  partial_rooms: RoomId[],
): WindowChange<T> {
  const now = new Set(listed.map((l) => l.key))
  return {
    removed: [...had.keys()].filter((key) => !now.has(key)),
    upserted: listed.filter((l) => JSON.stringify(had.get(l.key)) !== JSON.stringify(l)),
    more,
    partial_rooms,
  }
}

/** What notifies, of each urgency, as the fake's home has it. */
export const NOTIFYING = { interrupting: '(is:unread is:room OR is:todo)', quiet: '(in:inbox)' } as const

/** Its key in a window of the unseen, as the server has it. */
function unseenKey(unseen: Unseen): string {
  switch (unseen.kind) {
    case 'mail':
      return `mail:${unseen.entry.id}`
    case 'message':
      return `event:${unseen.event.id}`
    case 'invite':
      return `invite:${unseen.invitation.id}`
  }
}

/** Its position, as the server has it: by when it came. */
function unseenPosition(unseen: Unseen): ItemPosition {
  switch (unseen.kind) {
    case 'mail':
      return { at: unseen.entry.received_at, kind: 'mail', id: unseen.entry.id }
    case 'message':
      return { at: unseen.event.ts, kind: 'room', id: unseen.event.id }
    case 'invite':
      return { at: unseen.invitation.stored_at, kind: 'room', id: unseen.invitation.id }
  }
}

/** Whether it may change what a query lists, as the server says
 * (`Changed`, of what each event names). */
function mayChangeLists(event: ServerEvent): boolean {
  switch (event.type) {
    case 'entries_added':
    case 'entries_removed':
    case 'labels_changed':
    case 'label_list_changed':
    case 'rooms_changed':
    case 'timeline_added':
    case 'timeline_filled':
    case 'timeline_changed':
    case 'todos_changed':
    case 'calendar_changed':
    case 'seen_changed':
      return true
    case 'image_rule_changed':
    case 'account_changed':
    case 'draft_format_changed':
    case 'draft_edited':
    case 'drafts_changed':
    case 'outbox_changed':
    case 'matrix_sends_changed':
    case 'room_draft_edited':
    case 'room_drafts_changed':
      return false
  }
}

const boxKey = (at: RoomBox) => `${at.room} ${at.thread ?? ''}`

export class FakeServer implements Requester, Subscriber, Blobs {
  readonly requests: ClientRequest[] = []
  private client!: Client
  private accounts: Pick<Account, 'id' | 'address' | 'identities' | 'provider' | 'labels' | 'compose_format'>[] = []
  private entries: Entry[] = []
  private log: LogEntry[] = []
  private undoable = new Map<number, Undoable>()
  /** The entry being undone, while its inverse commits. */
  private undoing: number | null = null
  private nextLabel = 1
  private nextEntry = 1

  readonly drafts = new Map<string, Draft>()
  /** What is being written to the rooms, by box (`room thread`). */
  readonly roomDrafts = new Map<string, RoomDraft>()
  readonly outbox: OutboxItem[] = []
  private nextOutbox = 1
  /** Of the Matrix sends asked for, by key, the entry that queued each. */
  private matrixSendKeys = new Map<string, number>()
  /** Per account, what its sync task has not pushed yet, as set by
   * `pend`. */
  readonly pending = new Map<string, { failing: Failing | null; changes: PendingChanges[] }>()
  /** Uploaded blobs: their content's names, as the fake's ids. */
  readonly blobs = new Map<string, number>()
  private nextAttachment = 1

  readonly calendar: CalendarEvent[] = []
  /** The calendar's time zones, as configured. */
  timeZones: TimeZone[] = []
  /** Answers to meeting requests not yet given, newest last. */
  readonly responses: PendingResponse[] = []
  /** Of events answered, the answer the provider has. */
  private readonly given = new Map<number, EventResponse>()
  /** Of events, what else they have. */
  private readonly eventDetails = new Map<number, Partial<Omit<EventDetails, 'event' | 'raw'>>>()
  /** Events being created, changed or deleted, newest last; what the
   * sync has not given the provider yet. */
  readonly writes: { account: string; change: PendingEventChange }[] = []
  /** The requests to write events, as made. */
  readonly eventRequests: ClientRequest[] = []
  readonly todos: Todo[] = []
  private nextTodo = 1
  private matrixAccounts: MatrixAccount[] = []
  readonly rooms: Room[] = []
  /** The op that asked for each room's pending membership. */
  private readonly membershipBy = new Map<RoomId, number>()
  /** Spaces reordered, not yet at the homeserver. */
  private spaceOrders: PendingSpaceOrders[] = []
  private roomTags: PendingRoomTags[] = []
  private pins: PendingPins[] = []
  /** Threads' read markers (MSC3771), by room and root. */
  readonly threadRead = new Map<string, ReadMarker>()
  private follows: PendingFollows[] = []
  readonly events = new Map<RoomId, RoomEvent[]>()
  /** Of Matrix accounts, their security: unverified until recovered. */
  readonly security = new Map<string, MatrixSecurity>()
  /** Of rooms, their members, and what the account may do there. */
  readonly members = new Map<RoomId, { members: MemberInfo[]; powers: RoomPowers }>()
  /** The image packs each room offers. */
  readonly imagePacks = new Map<RoomId, ImagePack[]>()
  /** Of rooms, their gaps, with the events missing there. */
  private readonly gaps = new Map<RoomId, { id: GapId; before: RoomEventId; missing: RoomEvent[] }[]>()
  private nextGap = 1
  /** Of rooms, how far their members have read. */
  readonly receipts = new Map<RoomId, MemberReceipt[]>()
  /** Of events edited, their edits, oldest first. */
  readonly edits = new Map<number, RoomEvent[]>()
  /** Of the account's messages, the text an edit begins from, as the
   * server makes it: else their bodies. */
  readonly editTexts = new Map<number, string>()
  /** Messages being sent, sent and not yet synced back, or sent though
   * cancelled. */
  readonly matrixSends: MatrixSend[] = []
  private nextRoomEvent = 1

  attach(client: Client) {
    this.client = client
  }

  /** Edits a draft as another tab would. */
  /** What the box holds: empty, if never written to. */
  roomDraft(at: RoomBox): RoomDraft {
    return this.roomDrafts.get(boxKey(at)) ?? { at, revision: 0, text: '', reply_to: null, attachments: [] }
  }

  /** An edit of a room's box made in another tab. */
  editRoomDraftElsewhere(at: RoomBox, splice: Splice) {
    this.editRoomDraft(at, this.roomDraft(at).revision, splice)
  }

  editElsewhere(draft: string, field: DraftField, splice: Splice) {
    this.editDraft(draft, this.drafts.get(draft)!.revision, field, splice)
  }

  formatElsewhere(id: string, format: DraftFormat, body: string): number {
    const draft = this.drafts.get(id)!
    const revision = draft.revision + 1
    this.drafts.set(id, { ...draft, revision, format_revision: revision, content: { ...draft.content, format, body } })
    return this.commit({ type: 'user' }, 'Changed draft format', [
      { type: 'draft_format_changed', draft: id, revision, format, body },
    ])
  }

  /** A Gmail account, of address `<id>@example.com` and the `identities`
   * after it. */
  addAccount(id: string, userLabels: string[] = [], identities: Identity[] = [], compose_format: DraftFormat = 'html') {
    const labels = [
      ...SYSTEM.map((external) => this.label(external, external, true)),
      ...userLabels.map((name, i) => this.label(`Label_${i + 1}`, name, false)),
    ]
    const address = `${id}@example.com`
    this.accounts.push({ id, address, identities: [{ address, name: null }, ...identities], provider: 'gmail', labels, compose_format })
  }

  /** A Microsoft 365 account: folders, of which an entry is in one, and
   * categories. */
  addM365Account(id: string, folders: string[], categories: string[] = []) {
    const labels = [
      ...M365_FOLDERS.map((external) => this.label(external, external, true, 'folder')),
      ...['UNREAD', 'STARRED', 'IMPORTANT'].map((external) => this.label(external, external, true)),
      ...folders.map((name, i) => this.label(`Folder_${i + 1}`, name, false, 'folder')),
      ...categories.map((name) => this.label(`cat:${name}`, name, false)),
    ]
    const address = `${id}@example.com`
    this.accounts.push({ id, address, identities: [{ address, name: null }], provider: 'm365', labels, compose_format: 'html' })
  }

  private label(external_id: string, name: string, system: boolean, kind: LabelKind = 'tag'): Label {
    return { id: this.nextLabel++, external_id, name, system, kind, total: 0, unread: 0 }
  }

  labelId(account: string, externalOrName: string): LabelId {
    const label = this.accounts
      .find((a) => a.id === account)!
      .labels.find((l) => l.external_id === externalOrName || l.name === externalOrName)
    if (!label) throw new Error(`no label ${externalOrName} in ${account}`)
    return label.id
  }

  /** Adds a message, as syncing would, in `thread` if given; returns its
   * entry. */
  deliver(account: string, subject: string, labels: string[] = ['INBOX', 'UNREAD'], thread?: string): Entry {
    const id = this.nextEntry++
    const entry: Entry = {
      id,
      account,
      message: id,
      thread_id: thread ?? null,
      received_at: 1_700_000_000_000 + id * 60_000,
      subject,
      from_addr: 'bob@example.org',
      from_name: 'Bob',
      snippet: `About ${subject.toLowerCase()}`,
      has_attachments: false,
      labels: labels.map((l) => this.labelId(account, l)),
    }
    this.entries.push(entry)
    return entry
  }

  /** Records a sync observation and delivers its entry to the store. */
  observe(account: string, events: ServerEvent[]) {
    this.commit({ type: 'account', id: account }, 'Synced', events)
  }

  /** The account's watch is failing, for `error`, or is not (`null`),
   * as its sync task records it (SPEC §8.14). */
  watchFailing(account: string, error: string | null) {
    if (error === null) this.unwatched.delete(account)
    else this.unwatched.set(account, { error, since: Date.parse('2026-11-14T09:30:00') })
    this.observe(account, [{ type: 'account_changed', account }])
  }

  /** The entry is gone from its account, as syncing finds. */
  remove(entry: Entry) {
    this.entries.splice(this.entries.indexOf(this.entries.find((e) => e.id === entry.id)!), 1)
    const threaded = entry.thread_id !== null
    const conversation = threaded ? `${entry.account}/${entry.thread_id}` : `#${entry.id}`
    const remaining = this.entries.find((e) => threaded && e.account === entry.account && e.thread_id === entry.thread_id)
    this.observe(entry.account, [
      { type: 'entries_removed', entries: [entry.id], conversations: [conversation], remaining: remaining ? [remaining.id] : [] },
    ])
  }

  /** Adds an event to `account`'s calendar, as syncing would, without
   * saying so; {@link calendarSynced} does. Times are ISO strings. */
  addEvent(
    account: string,
    subject: string,
    start: string,
    end: string,
    more: Partial<CalendarEvent> = {},
    details: Partial<Omit<EventDetails, 'event' | 'raw'>> = {},
  ): CalendarEvent {
    const event: CalendarEvent = {
      id: this.calendar.length + 1,
      account,
      subject,
      location: '',
      preview: '',
      start: Date.parse(start),
      end: Date.parse(end),
      all_day: false,
      recurring: false,
      exception: false,
      cancelled: false,
      show_as: 'busy',
      response: 'organizer',
      join_url: null,
      reminder: null,
      modified: Date.now(),
      ...more,
    }
    this.calendar.push(event)
    this.eventDetails.set(event.id, details)
    return event
  }

  /** The calendar is configured with `zones`, as the config file says. */
  configureTimeZones(zones: TimeZone[]) {
    this.timeZones = zones
    this.client.notice({ type: 'calendar_configured' })
  }

  /** Says that `account`'s calendar changed. */
  calendarSynced(account: string) {
    this.observe(account, [{ type: 'calendar_changed', account }])
  }

  /** The events of `account` written, as its sync would have it. */
  eventsWritten(account: string) {
    for (let i = this.writes.length - 1; i >= 0; i--) if (this.writes[i].account === account) this.writes.splice(i, 1)
    this.observe(account, [
      { type: 'calendar_changed', account },
      { type: 'outbox_changed', accounts: [account] },
    ])
  }

  /** Writes an event as the server's ops do: at once, pending until the
   * sync gives it; undone, as before. */
  private writeEvent(
    account: string,
    description: string,
    write: Omit<PendingEventChange, 'op' | 'refused'>,
    apply: () => () => void,
  ): number {
    const revert = apply()
    const tx = this.commit({ type: 'user' }, description, [
      { type: 'calendar_changed', account },
      { type: 'outbox_changed', accounts: [account] },
    ])
    const pending = { account, change: { ...write, op: { id: tx, description, ts: Date.now() }, refused: null } }
    this.writes.push(pending)
    this.undoable.set(tx, {
      revert: () => {
        revert()
        this.writes.splice(this.writes.indexOf(pending), 1)
        return this.commit({ type: 'user' }, `Undid: ${description}`, [
          { type: 'calendar_changed', account },
          { type: 'outbox_changed', accounts: [account] },
        ])
      },
      undone: false,
    })
    return tx
  }

  /** What the edit form starts from, of an event of the user's own. */
  private editable(event: CalendarEvent): EventFields | null {
    if ((event.response !== 'organizer' && event.response !== 'none') || event.cancelled) return null
    return {
      subject: event.subject,
      location: event.location,
      body: '',
      start: event.start,
      end: event.end,
      all_day: event.all_day,
      required: '',
      optional: '',
      online_meeting: event.join_url !== null,
      reminder: event.reminder,
      show_as: event.show_as,
      recurrence: null,
    }
  }

  /** Answers the meeting request as the server applies `Respond`: shown
   * at once, pending until given; undone, back to the answer before. */
  private respond(id: number, response: EventResponse): number {
    const event = this.calendar.find((e) => e.id === id)!
    const before = event.response
    if (!this.given.has(id)) this.given.set(id, before)
    event.response = response
    const at = this.responses.findIndex((r) => r.event === id)
    if (at >= 0) this.responses.splice(at, 1)
    const verbs: Partial<Record<EventResponse, string>> = {
      accepted: 'Accepted',
      tentativelyAccepted: 'Tentatively accepted',
      declined: 'Declined',
    }
    const description = `${verbs[response] ?? 'Took back the answer to'} '${event.subject}'`
    const tx = this.commit({ type: 'user' }, description, [
      { type: 'calendar_changed', account: event.account },
      { type: 'outbox_changed', accounts: [event.account] },
    ])
    if (response !== this.given.get(id)) {
      this.responses.push({ event: id, subject: event.subject, response, op: { id: tx, description, ts: Date.now() }, refused: null })
    }
    this.undoable.set(tx, { revert: () => this.respond(id, before), undone: false })
    return tx
  }

  /** Changes labels as the provider would, then observes it. */
  relabel(entry: EntryId, label: LabelId, desired: boolean) {
    const change = this.setLabel(entry, label, desired)!
    const account = this.entries.find((e) => e.id === entry)!.account
    this.observe(account, [{ type: 'labels_changed', changes: [change] }])
  }

  /** Configures the Matrix account `mx`, of user {@link ME}: of a
   * homeserver that keeps thread follows, unless `follows` is false. */
  addMatrixAccount(follows = true) {
    this.matrixAccounts.push({ id: 'mx', mxid: ME, synced: true, follows })
    this.security.set('mx', {
      account: 'mx',
      device_id: 'UPLINK',
      verified: false,
      cross_signing: false,
      backup: 'unknown',
      recovery: 'incomplete',
      devices: [
        {
          device_id: 'UPLINK',
          name: 'uplink (mx)',
          last_seen_ts: Date.UTC(2026, 10, 10, 12),
          last_seen_ip: '10.0.0.1',
          verified: false,
          current: true,
        },
        {
          device_id: 'PHONE',
          name: 'Element Android',
          last_seen_ts: Date.UTC(2026, 10, 9, 8),
          last_seen_ip: null,
          verified: true,
          current: false,
        },
      ],
      verifications: [],
    })
  }

  /** A verification of the account went on, as the other device says. */
  verificationChanged(account: string, flow_id: string, change: Partial<MatrixVerification>) {
    this.setVerification(account, flow_id, change)
    this.client.notice({ type: 'security_changed', account })
  }

  /** Another device of the account asks to verify. */
  verificationAsked(account: string, flow_id: string, other_device: string) {
    const security = this.security.get(account)!
    this.securityChanged(account, {
      ...security,
      verifications: [
        ...security.verifications,
        { flow_id, other_device, we_started: false, phase: { type: 'requested' } },
      ],
    })
  }

  private setVerification(account: string, flow_id: string, change: Partial<MatrixVerification>) {
    const security = this.security.get(account)!
    this.security.set(account, {
      ...security,
      verifications: security.verifications.map((v) => (v.flow_id === flow_id ? { ...v, ...change } : v)),
    })
  }

  /** What the account's client has changed, as its streams say. */
  securityChanged(account: string, security: MatrixSecurity) {
    this.security.set(account, security)
    this.client.notice({ type: 'security_changed', account })
  }

  /** Adds a joined room of the Matrix account, as syncing would. */
  addRoom(name: string, encrypted = false, membership: Membership = 'joined'): Room {
    const room: Room = {
      id: this.rooms.length + 1,
      account: 'mx',
      room_id: `!${name.toLowerCase()}:example.org`,
      name,
      encrypted,
      membership,
      unread: 0,
      last_event_ts: null,
      read_up_to: null,
      fully_read: null,
      mentions: 0,
      preview: null,
      pending: null,
      membership_error: null,
      space: false,
      direct: false,
      latest: null,
      avatar: null,
      sound: null,
      bridge: null,
      children: [],
      topic: null,
      alias: null,
      joined_members: 2,
      notifying: 0,
      pinned: [],
      may_pin: true,
      space_order: null,
      tags: [],
      history: { type: 'whole' },
    }
    this.rooms.push(room)
    this.events.set(room.id, [])
    this.observe('mx', [{ type: 'rooms_changed', rooms: [room.id] }])
    return room
  }

  /** An event arrives in the room, as syncing would deliver it. */
  private event(id: RoomEventId, event: Partial<RoomEvent>): RoomEvent {
    return {
      id,
      pos: id * 1024,
      event_id: `$${id}`,
      sender: '@bob:example.org',
      sender_name: 'Bob',
      ts: 1_700_000_000_000 + id * 60_000,
      kind: 'm.room.message',
      msgtype: 'm.text',
      body: null,
      raw: '{}',
      encryption: 'none',
      redacted: false,
      edit: null,
      reactions: [],
      replied: null,
      html: null,
      thread: null,
      thread_root: null,
      followed: false,
      // As push rules would have it: a message that names the account.
      highlight: event.body?.includes(ME) ?? false,
      ...event,
    }
  }

  /** The room's pinned events are `events`, as a sync says. */
  pin(room: RoomId, events: readonly string[]) {
    this.rooms.find((r) => r.id === room)!.pinned = [...events]
    // The pins asked for, as they are now.
    this.pins = []
    this.observe('mx', [
      { type: 'rooms_changed', rooms: [room] },
      { type: 'outbox_changed', accounts: ['mx'] },
    ])
  }

  /** A message of the thread whose root is `root` arrives: the root sums
   * the thread up anew, as the server does. */
  receiveInThread(room: RoomId, root: RoomEvent, event: Partial<RoomEvent>): RoomEvent {
    const id = this.nextRoomEvent++
    const full = this.event(id, { ...event, thread_root: root.id })
    const events = this.events.get(room)!
    events.push(full)
    const replies = events.filter((e) => e.thread_root === root.id).length
    const { event_id, sender, sender_name, kind, redacted, msgtype, body } = full
    const latest = { id, event_id, sender, sender_name, kind, redacted, msgtype, body }
    const at = events.findIndex((e) => e.id === root.id)
    events[at] = { ...events[at], thread: { replies, latest } }
    this.observe('mx', [
      { type: 'timeline_added', room, events: [id] },
      { type: 'timeline_changed', room, events: [root.id] },
    ])
    return full
  }

  receive(room: RoomId, event: Partial<RoomEvent>): RoomEvent {
    const id = this.nextRoomEvent++
    const full = this.event(id, event)
    this.events.get(room)!.push(full)
    this.observe('mx', [
      { type: 'timeline_added', room, events: [id] },
      { type: 'rooms_changed', rooms: [room] },
    ])
    return full
  }

  /** Events before `before` are missing, as a limited sync leaves them:
   * `missing`, oldest first, which filling the gap fetches. */
  gap(room: RoomId, before: RoomEvent, missing: Partial<RoomEvent>[]): GapId {
    const id = this.nextGap++
    const events = missing.map((event, i) => {
      const eventId = this.nextRoomEvent++
      return {
        ...this.event(eventId, event),
        pos: before.pos - missing.length + i,
      }
    })
    this.gaps.set(room, [...(this.gaps.get(room) ?? []), { id, before: before.id, missing: events }])
    return id
  }

  /** The read marker at the room's event. */
  marker(room: RoomId, event: RoomEventId): ReadMarker {
    return { event, pos: this.events.get(room)!.find((e) => e.id === event)!.pos }
  }

  /** Sync changes what an event of the room shows (an edit, a reaction). */
  change(room: RoomId, event: RoomEvent, change: Partial<RoomEvent>) {
    Object.assign(event, change)
    this.observe('mx', [{ type: 'timeline_changed', room, events: [event.id] }])
  }

  /** An event decrypted late turned out a relation (a reaction, an
   * edit): it is no longer listed, and what it is of changed. */
  relation(room: RoomId, event: RoomEvent, of: RoomEvent, change: Partial<RoomEvent>) {
    const events = this.events.get(room)!
    events.splice(events.indexOf(event), 1)
    Object.assign(of, change)
    this.observe('mx', [{ type: 'timeline_changed', room, events: [event.id, of.id] }])
  }

  /** The account's sync task reports what it has not pushed yet. */
  pend(account: string, failing: Failing | null, changes: PendingChanges[]) {
    this.pending.set(account, { failing, changes })
    this.observe(account, [{ type: 'outbox_changed', accounts: [account] }])
  }

  /** Mail the provider sent though cancelled meanwhile (SPEC §6.7). */
  sentThoughCancelled(account: string, subject: string) {
    const content = { ...EMPTY, to: 'bob@example.org', subject }
    const draft = { id: `sent-${this.nextOutbox}`, account, content, attachments: [], in_reply_to: null, revision: 0, format_revision: 0, updated_at: 0 }
    this.outbox.push({ id: this.nextOutbox++, account, draft, state: 'sent', wanted: false, error: null, not_before: 0 })
    this.observe(account, [{ type: 'outbox_changed', accounts: [account] }])
  }

  /** The homeserver sends a message, and sync echoes it: it is reconciled. */
  echo(item: number) {
    const index = this.matrixSends.findIndex((i) => i.id === item)
    const [sent] = this.matrixSends.splice(index, 1)
    this.receive(sent.room, { sender: ME, sender_name: 'Me', body: sendSummary(sent.content) })
    this.observe('mx', this.matrixSendsChanged(sent.room))
  }

  /** What is unseen of `urgency`'s buckets is `unseen` now, as the
   * server tells its windows of the unseen (SPEC §12.16). */
  unseen(urgency: Urgency, unseen: Unseen[]) {
    this.unseenOf.set(urgency, unseen)
    for (const [id, window] of this.unseenWindows) {
      if (window.query !== NOTIFYING[urgency]) continue
      const change = this.unseenChange(window)
      this.tell(() => this.unseenWindows.has(id) && window.listener.change(change))
    }
  }

  /** The place seen, as the server sees it as attention begins (SPEC
   * §12.15): logged as done by showing. */
  see(place: Place): Promise<void> {
    this.seen.push(place)
    return this.inTurn(() => {
      this.showing = true
      try {
        this.commit({ type: 'user' }, 'Seen', [{ type: 'seen_changed' }])
      } finally {
        this.showing = false
      }
    })
  }

  /** Members are typing in the room, as sync says. */
  typing(room: RoomId, users: RoomMember[]) {
    this.client.notice({ type: 'typing', room, users })
  }

  /** Members read the room, as their receipts say. */
  read(room: RoomId, receipts: MemberReceipt[]) {
    this.receipts.set(room, receipts)
    this.client.notice({ type: 'receipts_changed', room })
  }

  /** The room's sends went out, and sync brought back what they did. */
  settleSends(room: RoomId) {
    this.matrixSends.splice(0, this.matrixSends.length, ...this.matrixSends.filter((s) => s.room !== room))
    this.observe('mx', this.matrixSendsChanged(room))
  }

  /** The homeserver took a message that was cancelled meanwhile. */
  sentThoughCancelledToRoom(room: RoomId, content: MatrixContent) {
    this.matrixSends.push({
      id: this.nextOutbox++,
      room,
      content,
      state: 'sent',
      wanted: false,
      retractable: retractable(content),
      error: null,
      queued_at: 0,
    })
    this.observe('mx', this.matrixSendsChanged(room))
  }

  /** The homeserver refuses the room's pending change. */
  refuseMembership(room: RoomId, reason: string) {
    this.rooms.find((r) => r.id === room)!.membership_error = reason
    this.observe('mx', [
      { type: 'rooms_changed', rooms: [room] },
      { type: 'outbox_changed', accounts: ['mx'] },
    ])
  }

  /** The sync task does as asked: the room's pending change takes effect. */
  settleMembership(room: RoomId) {
    const row = this.rooms.find((r) => r.id === room)!
    row.membership = row.pending === 'join' ? 'joined' : 'left'
    row.pending = null
    this.observe('mx', [{ type: 'rooms_changed', rooms: [room] }])
  }

  private matrixRooms(): Room[] {
    const listed = this.rooms.filter((room) => room.membership !== 'left' || room.pending === 'join')
    return listed.map((room) => {
      const events = this.events.get(room.id)!
      const unread = events.filter(
        (e) => e.pos > (room.read_up_to?.pos ?? -Infinity) && e.kind === 'm.room.message' && e.sender !== ME,
      )
      const followedRoots = new Set(events.filter((e) => e.followed).map((e) => e.id))
      const quiet = this.quiet.has(room.id)
      // Only highlights notify in quiet rooms or in unfollowed threads.
      const notifying = unread.filter(
        (e) => e.highlight || (!quiet && (e.thread_root === null || followedRoots.has(e.thread_root))),
      )
      const mentions = events.filter(
        (e) => e.pos > (room.fully_read?.pos ?? -Infinity) && e.kind === 'm.room.message' && e.sender !== ME && e.highlight,
      )
      const notification = notifying.findLast((e) => !e.redacted)
      const mention = mentions.findLast((e) => !e.redacted)
      const attention = mention && mention.pos > (notification?.pos ?? -Infinity) ? mention : notification
      return {
        ...room,
        mentions: mentions.length,
        unread: unread.filter((e) => e.thread_root === null).length,
        notifying: notifying.length,
        last_event_ts: events.at(-1)?.ts ?? null,
        latest: events.filter((e) => e.thread_root === null).at(-1)?.id ?? null,
        preview: preview(
          attention ?? events.findLast((e) =>
            e.kind === 'm.room.message' && !e.redacted &&
            (e.thread_root === null || followedRoots.has(e.thread_root)),
          ),
        ),
      }
    })
  }

  /** The remote images of the entry's message, as its HTML body (as the
   * server rewrites it) has them, and the user's rules for them. */
  private remoteImages(entry: Entry): Pick<MessageContent, 'remote_images' | 'tracking_pixels' | 'image_rules'> {
    const html = this.html.get(entry.message) ?? ''
    const hosts = new Map<string, number>()
    for (const [, host] of html.matchAll(/\/api\/remote-image\/([^?]+)\?/g)) hosts.set(host, (hosts.get(host) ?? 0) + 1)
    const sender = entry.from_addr?.toLowerCase()
    const candidates: ImageRule[] = [
      ...(sender ? [{ type: 'sender' as const, address: sender }, { type: 'domain' as const, domain: sender.split('@')[1] }] : []),
      ...[...hosts.keys()].map((host) => ({ type: 'host' as const, host })),
    ]
    return {
      remote_images: [...hosts].sort().map(([host, images]) => ({ host, images })),
      tracking_pixels: html.match(/\/api\/remote-pixel\//g)?.length ?? 0,
      image_rules: candidates.filter((rule) => this.imageRules.has(ruleKey(rule))),
    }
  }

  /** HTML bodies by message, for messages that have one. */
  readonly html = new Map<number, string>()
  /** The user's rules that show remote images unasked, by `ruleKey`. */
  readonly imageRules = new Map<string, ImageRule>()
  readonly text = new Map<number, string>()
  /** Attachments by message, for messages that have some. */
  readonly attachments = new Map<number, Attachment[]>()
  /** Recipients by message, for messages not to their account's address
   * alone. */
  readonly recipients = new Map<
    number,
    Partial<Pick<MessageContent, 'to_addrs' | 'cc_addrs' | 'original_to' | 'delivered_to'>>
  >()

  labelsOf(entry: EntryId): LabelId[] {
    return this.entries.find((e) => e.id === entry)!.labels
  }

  async upload(file: Blob): Promise<UploadedBlob> {
    return this.storeBlob(`blob:${await file.text()}`, file.size)
  }

  async copyAttachment(message: MessageId, index: number): Promise<UploadedBlob> {
    const attachment = this.attachments.get(message)![index]
    return this.storeBlob(`attachment:${message}:${index}`, attachment.size)
  }

  async exportRoomKeys(account: string, passphrase: string): Promise<Blob> {
    return new Blob([`-----BEGIN MEGOLM SESSION DATA-----\n${account}:${passphrase}\n`])
  }

  private storeBlob(blob: string, size: number): UploadedBlob {
    this.blobs.set(blob, size)
    return { blob, size }
  }

  /** Accounts whose first sync is under way, with its progress if known. */
  readonly syncing = new Map<string, ListingProgress | null>()
  /** Accounts whose watch is failing. */
  private readonly unwatched = new Map<string, Failing>()

  /** Rooms whose messages notify only if they mention the account, as
   * push rules may have it. */
  readonly quiet = new Set<RoomId>()
  /** The places seen, in order (SPEC §12.15). */
  readonly seen: Place[] = []
  /** How long without input the user is idle, as home configures it. */
  idleMinutes = 5
  /** What the client said it attends, in order (SPEC §12.15). */
  readonly attended: (Place | null)[] = []

  /** What pages say of themselves, by URL, as the homeserver previews
   * them. */
  readonly previews = new Map<string, UrlPreview>()

  /** Runs before the next request is handled, as if it happened while
   * the request was on its way. */
  meanwhile: (() => void) | null = null

  private readonly windows = new Map<number, FakeWindow>()
  private readonly unseenWindows = new Map<number, FakeUnseenWindow>()
  /** Of each urgency, what is unseen, newest first. */
  private readonly unseenOf = new Map<Urgency, Unseen[]>()
  private nextSubscription = 1

  /** Whether the client ended its connection. */
  disconnected = false

  dispose() {
    this.disconnected = true
  }

  attend(place: Place | null) {
    this.requests.push({ type: 'attend', place })
    this.attended.push(place)
  }

  subscribeUnseen(query: string, limit: number, listener: UnseenListener): Subscription {
    const id = this.nextSubscription++
    this.requests.push({ type: 'subscribe', subscription: id, query, unknown: 'false', limit, of: 'unseen' })
    const window: FakeUnseenWindow = { query, listener, listed: new Map() }
    let closed = false
    this.inTurn(() => {
      const first = this.unseenChange(window)
      if (!closed) this.unseenWindows.set(id, window)
      return first
    }).then(
      (change) => this.unseenWindows.has(id) && listener.reset(change),
      (error: Error) => !closed && listener.failed(error),
    )
    return {
      extend: () => {
        throw new Error('a window of the unseen is not widened')
      },
      close: () => {
        closed = true
        this.requests.push({ type: 'unsubscribe', subscription: id })
        this.unseenWindows.delete(id)
      },
    }
  }

  /** What changed of the window of the unseen, which it then has. */
  private unseenChange(window: FakeUnseenWindow): WindowChange<Unseen> {
    const urgency = (Object.keys(NOTIFYING) as Urgency[]).find((u) => NOTIFYING[u] === window.query)!
    const listed = (this.unseenOf.get(urgency) ?? []).map(
      (item): Listed<Unseen> => ({ key: unseenKey(item), position: unseenPosition(item), item }),
    )
    const change = difference(window.listed, listed, false, [])
    window.listed = new Map(listed.map((l) => [l.key, l]))
    return change
  }

  subscribe(query: string, unknown: UnknownNames, limit: number, listener: WindowListener): Subscription {
    const id = this.nextSubscription++
    this.requests.push({ type: 'subscribe', subscription: id, query, unknown, limit, of: 'items' })
    const window: FakeWindow = { query, unknown, limit, listener, items: new Map(), more: false, partialRooms: [], scope: null }
    let closed = false
    this.inTurn(() => {
      const first = this.windowChange(window)
      if (!closed) this.windows.set(id, window)
      return first
    }).then(
      ({ change, scope }) => this.windows.has(id) && listener.reset(change, scope),
      (error: Error) => !closed && listener.failed(error),
    )
    return {
      extend: (more) => {
        this.requests.push({ type: 'extend', subscription: id, limit: more })
        void this.inTurn(() => {
          window.limit += more
          return this.windowChange(window)
        }).then(({ change, scope }) => this.windows.has(id) && listener.change(change, scope))
      },
      close: () => {
        closed = true
        this.requests.push({ type: 'unsubscribe', subscription: id })
        this.windows.delete(id)
      },
    }
  }

  /** What changed of the window, as the server says it, which it then
   * has. */
  private windowChange(window: FakeWindow): { change: WindowChange<Item>; scope: ListScope } {
    const response =
      window.unknown === 'false' ? this.listBucket(window.query, window.limit) : this.listItems(window.query, null, window.limit)
    if (response.type !== 'items') throw new Error('items are listed as items')
    const listed = response.items.map((item): Listed<Item> => ({ key: keyOf(item), position: positionOf(item), item }))
    const change = difference(window.items, listed, response.next !== null, response.partial_rooms)
    window.items = new Map(listed.map((l) => [l.key, l]))
    window.more = change.more
    window.partialRooms = change.partial_rooms
    window.scope = response.scope
    return { change, scope: response.scope }
  }

  /** Tells each window what changed of it, after the entries before. */
  private changeWindows() {
    for (const [id, window] of this.windows) {
      const { more, partialRooms, scope: previousScope } = window
      const { change, scope } = this.windowChange(window)
      if (
        change.upserted.length > 0 ||
        change.removed.length > 0 ||
        change.more !== more ||
        JSON.stringify(change.partial_rooms) !== JSON.stringify(partialRooms) ||
        JSON.stringify(scope) !== JSON.stringify(previousScope)
      ) {
        this.tell(() => this.windows.has(id) && window.listener.change(change, scope))
      }
    }
  }

  /** Delivers what `message` says in its turn on the way to the client,
   * as responses are. */
  private tell(message: () => void) {
    this.channel.push(message)
    this.flush()
  }

  async request(body: ClientRequest): Promise<ServerResponse> {
    this.requests.push(body)
    return this.inTurn(() => {
      // What a view did by being shown (SPEC §12.15) is logged as such.
      this.showing = body.type === 'mark_room_fully_read' || ('shown' in body && body.shown)
      try {
        return this.answer(body)
      } finally {
        this.showing = false
      }
    })
  }

  /** Answers a request, as `answer` does, once its turn comes. */
  private async inTurn<T>(answer: () => T): Promise<T> {
    await Promise.resolve()
    const meanwhile = this.meanwhile
    this.meanwhile = null
    meanwhile?.()
    // Entries it commits are sent before it, as the server sends them
    // (`ServerResponse::position`).
    let answered: () => T
    try {
      const response = answer()
      answered = () => response
    } catch (error) {
      answered = () => {
        throw error
      }
    }
    return new Promise((resolve, reject) => {
      this.channel.push(() => {
        try {
          resolve(answered())
        } catch (error) {
          reject(error as Error)
        }
      })
      this.flush()
    })
  }

  /** What is on its way to the client, in order: log entries, and
   * responses. An entry after a response waits for the client to take
   * it, in the next task, as it would on the socket: so that a response
   * reflects every entry delivered before it, and no later one. */
  private readonly channel: (LogEntry | (() => void))[] = []
  /** Whether a response was delivered in this task. */
  private taking = false
  /** Whether nothing reaches the client: see `hold`. */
  private holding = false

  /** Until the function it returns is called, nothing reaches the client:
   * the server is slow to answer, or unreachable. */
  hold(): () => void {
    this.holding = true
    return () => {
      this.holding = false
      this.flush()
    }
  }

  private flush() {
    for (;;) {
      if (this.holding) return
      const next = this.channel[0]
      if (next === undefined || (typeof next !== 'function' && this.taking)) return
      this.channel.shift()
      if (typeof next !== 'function') {
        this.client.apply(next)
        continue
      }
      next()
      if (this.taking) continue
      this.taking = true
      // Not a timer, which a test may have faked.
      const { port1, port2 } = new MessageChannel()
      port1.onmessage = () => {
        port1.close()
        this.taking = false
        this.flush()
      }
      port2.postMessage(null)
    }
  }

  /** Whether the request being answered was done by showing. */
  private showing = false

  private answer(body: ClientRequest): ServerResponse {
    switch (body.type) {
      case 'list_accounts':
        return { type: 'accounts', as_of: this.head(), accounts: this.listAccounts() }
      case 'list_items':
        return this.listItems(body.query, body.after, body.limit)
      case 'subscribe':
      case 'extend':
      case 'unsubscribe':
        throw new Error(`${body.type} is the connection's own (\`subscribe\`)`)
      case 'list_home':
        return {
          type: 'home',
          buckets: this.homeBuckets().map(({ name, query, badge }) => ({ name, query, badge: badge ?? null })),
          limit: 20,
          notifications: { limit: 100, idle_minutes: this.idleMinutes },
          notifying: (Object.keys(NOTIFYING) as Urgency[]).map((urgency) => ({ urgency, query: NOTIFYING[urgency] })),
        }
      case 'list_entries':
        return this.listEntries(body.query, body.after, body.limit)
      case 'list_conversation': {
        const entry = this.entries.find((e) => e.id === body.entry)!
        const entries = this.sorted()
          .reverse()
          .filter((e) => e.id === entry.id || (entry.thread_id !== null && e.account === entry.account && e.thread_id === entry.thread_id))
        return { type: 'entries', as_of: this.head(), entries: entries.map((e) => ({ ...e })) }
      }
      case 'load_message': {
        const entry = this.entries.find((e) => e.message === body.message)!
        return {
          type: 'message',
          message: {
            id: entry.message,
            message_id: `${entry.message}@example.org`,
            subject: entry.subject,
            from_addr: entry.from_addr,
            from_name: entry.from_name,
            to_addrs: [`${entry.account}@example.com`],
            cc_addrs: [],
            original_to: [],
            delivered_to: [],
            ...this.recipients.get(entry.message),
            date_sent: entry.received_at / 1000,
            body_text: this.text.get(entry.message) ?? `Body of ${entry.subject}`,
            body_html: this.html.get(entry.message) ?? null,
            ...this.remoteImages(entry),
            attachments: this.attachments.get(entry.message) ?? [],
          },
        }
      }
      case 'modify_labels': {
        const changes: LabelState[] = []
        for (const entry of body.entries) {
          for (const label of body.add) changes.push(...this.maybe(this.setLabel(entry, label, true)))
          for (const label of body.remove) changes.push(...this.maybe(this.setLabel(entry, label, false)))
        }
        const id = this.commit({ type: 'user' }, `Changed ${body.entries.length} messages`, [
          { type: 'labels_changed', changes },
        ])
        this.undoableLabels(id, changes)
        return { type: 'dispatched', tx_log_id: id }
      }
      case 'act_on_conversations': {
        // As the server's actions.rs does them (SPEC §12.8).
        const { conversations, action } = body
        const listed =
          conversations.type === 'listed'
            ? conversations.conversations
            : this.matching(conversations.query).map((c) => [...c.earlier.map((m) => m.id), c.latest.id])
        if (listed.length === 0) throw new RequestError({ code: 'conflict', message: 'no conversation to act on' })
        const changes: LabelState[] = []
        for (const ids of listed) {
          const entries = ids
            .map((id) => this.entries.find((e) => e.id === id)!)
            .sort((a, b) => a.received_at - b.received_at || a.id - b.id)
          const system = (externalId: string) => this.labelId(entries[0].account, externalId)
          const each = (label: LabelId, desired: boolean) => {
            for (const e of entries) changes.push(...this.maybe(this.setLabel(e.id, label, desired)))
          }
          const latest = (label: LabelId, desired: boolean) =>
            changes.push(...this.maybe(this.setLabel(entries.at(-1)!.id, label, desired)))
          switch (action.type) {
            case 'archive':
              each(system('INBOX'), false)
              break
            case 'trash':
              each(system('TRASH'), true)
              break
            case 'spam':
              each(system('SPAM'), action.spam)
              if (!action.spam) each(system('INBOX'), true)
              break
            case 'read':
              if (action.read) each(system('UNREAD'), false)
              else latest(system('UNREAD'), true)
              break
            case 'star':
              if (!action.star) each(system('STARRED'), false)
              else if (!entries.some((e) => e.labels.includes(system('STARRED')))) latest(system('STARRED'), true)
              break
            case 'important':
              each(system('IMPORTANT'), action.important)
              break
            case 'label':
              each(action.label, action.add)
              break
            case 'move':
              each(action.to, true)
              each(action.from, false)
              break
          }
        }
        const count = listed.reduce((n, ids) => n + ids.length, 0)
        const id = this.commit({ type: 'user' }, `Changed ${count} messages`, [{ type: 'labels_changed', changes }])
        this.undoableLabels(id, changes)
        return { type: 'dispatched', tx_log_id: id }
      }
      case 'count_conversations':
        return { type: 'conversation_count', count: this.matching(body.query).length }
      case 'always_show_images': {
        if (body.always) this.imageRules.set(ruleKey(body.rule), body.rule)
        else this.imageRules.delete(ruleKey(body.rule))
        const id = this.commit({ type: 'user' }, `${body.always ? 'Always' : 'No longer always'} showing images`, [
          { type: 'image_rule_changed', rule: body.rule, always: body.always },
        ])
        return { type: 'dispatched', tx_log_id: id }
      }
      case 'undo': {
        const op = this.undoable.get(body.tx_log_id)
        if (!op) throw new RequestError({ code: 'not_undoable', message: 'not undoable' })
        if (op.undone) throw new RequestError({ code: 'already_undone', message: 'already undone' })
        op.undone = true
        this.undoing = body.tx_log_id
        try {
          return { type: 'undone', tx_log_id: op.revert() }
        } finally {
          this.undoing = null
        }
      }
      case 'list_history': {
        const user = this.log.filter((e) => e.source.type === 'user' && e.id < (body.before ?? Infinity))
        const page = user.reverse().slice(0, body.limit)
        return {
          type: 'history',
          as_of: this.head(),
          entries: page.map((entry) => ({
            entry,
            undone_by: this.log.find((e) => e.undoes === entry.id)?.id ?? null,
          })),
          more: user.length > body.limit,
        }
      }
      case 'list_drafts':
        return { type: 'drafts', as_of: this.head(), drafts: [...this.drafts.values()] }
      case 'list_outbox': {
        const ids = new Set([...this.pending.keys(), ...this.outbox.map((i) => i.account)])
        const accounts: AccountOutbox[] = [...ids].map((account) => ({
          account,
          failing: this.pending.get(account)?.failing ?? null,
          pending: {
            kind: 'mail',
            changes: this.pending.get(account)?.changes ?? [],
            sends: this.outbox.filter((i) => i.account === account),
          },
        }))
        const memberships = this.rooms
          .filter((r) => r.pending !== null)
          .map((r) => ({
            room: r.id,
            change: r.pending!,
            op: { id: this.membershipBy.get(r.id)!, description: `${r.pending === 'join' ? 'Joined' : 'Left'} '${r.name}'`, ts: 0 },
            refused: r.membership_error,
          }))
        const matrixPending = [this.matrixSends, memberships, this.spaceOrders, this.roomTags, this.pins, this.follows]
        if (matrixPending.some((pending) => pending.length > 0)) {
          accounts.push({
            account: 'mx',
            failing: null,
            pending: {
              kind: 'matrix',
              sends: [...this.matrixSends],
              memberships,
              space_orders: [...this.spaceOrders].reverse(),
              room_tags: [...this.roomTags].reverse(),
              pins: [...this.pins].reverse(),
              follows: [...this.follows].reverse(),
              receipts: [],
            },
          })
        }
        const answering = this.responses.map((r) => this.calendar.find((e) => e.id === r.event)!.account)
        for (const account of new Set([...answering, ...this.writes.map((w) => w.account)])) {
          accounts.push({
            account,
            failing: null,
            pending: {
              kind: 'calendar',
              responses: this.responses.filter((r) => this.calendar.find((e) => e.id === r.event)!.account === account).reverse(),
              changes: this.writes
                .filter((w) => w.account === account)
                .map((w) => w.change)
                .reverse(),
            },
          })
        }
        accounts.sort((a, b) => a.account.localeCompare(b.account))
        return { type: 'outbox', as_of: this.head(), accounts }
      }
      case 'keep_observed': {
        const pending = this.pending.get(body.account)!
        const change = pending.changes.find((c) => (c.op?.id ?? null) === body.op)!
        const kept = change.refused.reduce((n, r) => n + r.entries, 0)
        change.refused = []
        change.entries -= kept
        pending.changes = pending.changes.filter((c) => c.entries > 0)
        return this.dispatched('Kept what the provider has', [{ type: 'outbox_changed', accounts: [body.account] }])
      }
      case 'create_draft': {
        if (this.drafts.has(body.id)) throw new RequestError({ code: 'conflict', message: 'exists' })
        const { id, account, content, in_reply_to } = body
        this.drafts.set(id, { id, account, content, attachments: [], in_reply_to, revision: 0, format_revision: 0, updated_at: Date.now() })
        return this.dispatched('Saved draft', [{ type: 'drafts_changed', drafts: [id] }])
      }
      case 'edit_draft':
        return { type: 'dispatched', tx_log_id: this.editDraft(body.draft, body.revision, body.field, body.splice) }
      case 'set_draft_format':
        throw new Error('format conversion requires the real server')
      case 'attach_to_draft': {
        const draft = this.drafts.get(body.draft)!
        const attachment = {
          id: this.nextAttachment++,
          blob: body.blob,
          name: body.name,
          mime: body.mime,
          size: this.blobs.get(body.blob)!,
        }
        this.drafts.set(draft.id, { ...draft, attachments: [...draft.attachments, attachment] })
        const response = this.dispatched(`Attached '${body.name}'`, [{ type: 'drafts_changed', drafts: [draft.id] }])
        this.undoable.set(this.head(), {
          revert: () => {
            const current = this.drafts.get(draft.id)!
            this.drafts.set(draft.id, {
              ...current,
              attachments: current.attachments.filter((a) => a.id !== attachment.id),
            })
            return this.commit({ type: 'user' }, 'Undid it', [{ type: 'drafts_changed', drafts: [draft.id] }])
          },
          undone: false,
        })
        return response
      }
      case 'detach_from_draft': {
        const draft = this.drafts.get(body.draft)!
        const attachments = draft.attachments.filter((a) => a.id !== body.attachment)
        this.drafts.set(draft.id, { ...draft, attachments })
        return this.dispatched('Removed attachment', [{ type: 'drafts_changed', drafts: [draft.id] }])
      }
      case 'delete_draft':
        this.drafts.delete(body.draft)
        return this.dispatched('Discarded draft', [{ type: 'drafts_changed', drafts: [body.draft] }])
      case 'send_draft': {
        const draft = this.drafts.get(body.draft)!
        this.drafts.delete(body.draft)
        const id = this.nextOutbox++
        this.outbox.push({ id, account: draft.account, draft, state: 'queued', wanted: true, error: null, not_before: Date.now() + 10_000 })
        const response = this.dispatched(`Sent '${draft.content.subject}'`, [
          { type: 'drafts_changed', drafts: [draft.id] },
          { type: 'outbox_changed', accounts: [draft.account] },
        ])
        this.undoable.set(this.head(), { revert: () => this.cancelSend(id, 'Undid it'), undone: false })
        return response
      }
      case 'cancel_send':
        return { type: 'dispatched', tx_log_id: this.cancelSend(body.item, 'Cancelled sending') }
      case 'keep_sent': {
        // Sent and synced, it leaves the outbox once wanted again.
        const index = this.outbox.findIndex((i) => i.id === body.item && i.state === 'sent' && !i.wanted)
        const [kept] = this.outbox.splice(index, 1)
        return this.dispatched('Kept it sent', [{ type: 'outbox_changed', accounts: [kept.account] }])
      }
      case 'list_rooms':
        return {
          type: 'rooms',
          as_of: this.head(),
          accounts: [...this.matrixAccounts],
          rooms: this.matrixRooms(),
        }
      case 'list_timeline':
        return { type: 'timeline', as_of: this.head(), room: body.room, ...this.timeline(body.room, body.page, body.limit) }
      case 'list_room_events':
        return {
          type: 'room_events',
          as_of: this.head(),
          room: body.room,
          events: this.events.get(body.room)!.filter((e) => body.events.includes(e.id)),
        }
      case 'list_edits':
        return { type: 'edits', as_of: this.head(), room: body.room, event: body.event, edits: this.edits.get(body.event) ?? [] }
      case 'edit_text': {
        const event = this.events.get(body.room)!.find((e) => e.id === body.event)!
        const text = this.editTexts.get(body.event) ?? event.body!
        return { type: 'edit_text', as_of: this.head(), room: body.room, event: body.event, text }
      }
      case 'search_room': {
        // By words, each the start of one of the message's.
        const words = body.query.toLowerCase().split(/\s+/).filter((w) => w !== '')
        const wordsOf = (text: string) => text.toLowerCase().split(/[^\p{L}\p{N}]+/u)
        const events = this.events.get(body.room)!
        const before = body.before === null ? Infinity : events.find((e) => e.id === body.before)!.pos
        const found = events
          .filter((e) => e.kind === 'm.room.message' && !e.redacted && e.pos < before)
          .filter((e) => words.every((w) => wordsOf(e.body ?? '').some((word) => word.startsWith(w))))
          .reverse()
        return {
          type: 'room_search',
          as_of: this.head(),
          room: body.room,
          events: found.slice(0, body.limit),
          more: found.length > body.limit,
        }
      }
      case 'preview_url': {
        const event = this.events.get(body.room)!.find((e) => e.id === body.event)!
        if (!event.body?.includes(body.url)) throw new RequestError({ code: 'not_found', message: `no ${body.url}` })
        return { type: 'url_preview', preview: this.previews.get(body.url) ?? null }
      }
      case 'list_pinned': {
        const room = this.rooms.find((r) => r.id === body.room)!
        const events = this.events.get(body.room)!
        return {
          type: 'pinned',
          as_of: this.head(),
          room: body.room,
          events: room.pinned.flatMap((id) => events.filter((e) => e.event_id === id)),
        }
      }
      case 'list_thread': {
        const events = this.events.get(body.room)!
        const root = events.find((e) => e.id === body.root && e.thread_root === null)
        if (!root) throw new RequestError({ code: 'not_found', message: `no event ${body.root}` })
        const replies = events.filter((e) => e.thread_root === root.id)
        const read_up_to = this.threadRead.get(`${body.room}/${root.id}`) ?? null
        return { type: 'thread', as_of: this.head(), room: body.room, root, replies, read_up_to }
      }
      case 'fill_gap': {
        const gaps = this.gaps.get(body.room) ?? []
        const gap = gaps.find((g) => g.id === body.gap)
        if (!gap) throw new RequestError({ code: 'not_found', message: `no gap ${body.gap}` })
        gaps.splice(gaps.indexOf(gap), 1)
        const events = this.events.get(body.room)!
        events.push(...gap.missing)
        events.sort((a, b) => a.pos - b.pos)
        this.observe('mx', [
          { type: 'timeline_filled', room: body.room, gap: gap.id, events: gap.missing.map((e) => e.id), left: null },
        ])
        return { type: 'done' }
      }
      case 'list_receipts':
        return { type: 'receipts', room: body.room, receipts: this.receipts.get(body.room) ?? [] }
      case 'create_matrix_room': {
        const room = this.addRoom(body.room.name, body.room.encrypted)
        room.topic = body.room.topic
        return { type: 'matrix_room_joined', room_id: room.room_id }
      }
      case 'start_direct_chat': {
        const name = /^@([^:]+)/.exec(body.user)?.[1]
        if (!name) throw new RequestError({ code: 'invalid', message: `not a Matrix user id: "${body.user}"` })
        const room = this.rooms.find((r) => r.name === name) ?? this.addRoom(name, true)
        return { type: 'matrix_room_joined', room_id: room.room_id }
      }
      case 'join_matrix_room': {
        const room = this.rooms.find((r) => r.room_id === body.room || `#${r.name.toLowerCase()}:example.org` === body.room)
        if (!room) throw new RequestError({ code: 'invalid', message: 'the homeserver refused: no such room' })
        room.membership = 'joined'
        this.observe('mx', [{ type: 'rooms_changed', rooms: [room.id] }])
        return { type: 'matrix_room_joined', room_id: room.room_id }
      }
      case 'resolve_room_alias': {
        const room = this.rooms.find((r) => `#${r.name.toLowerCase()}:example.org` === body.alias)
        if (!room) throw new RequestError({ code: 'invalid', message: 'the homeserver refused: no such room' })
        return { type: 'room_alias_resolved', room_id: room.room_id }
      }
      case 'list_members': {
        const { members, powers } = this.members.get(body.room) ?? { members: [], powers: NO_POWERS }
        return { type: 'members', room: body.room, members, powers }
      }
      case 'list_image_packs':
        return { type: 'image_packs', room: body.room, packs: this.imagePacks.get(body.room) ?? [] }
      case 'set_typing':
        return { type: 'done' }
      case 'get_matrix_security':
        return { type: 'matrix_security', security: this.security.get(body.account)! }
      case 'recover_matrix': {
        if (body.recovery !== RECOVERY_KEY) {
          throw new RequestError({ code: 'invalid', message: 'could not unlock Secret Storage: wrong key' })
        }
        const security = this.security.get(body.account)!
        const recovered: MatrixSecurity = {
          ...security,
          verified: true,
          cross_signing: true,
          backup: 'enabled',
          recovery: 'enabled',
          devices: security.devices.map((d) => (d.current ? { ...d, verified: true } : d)),
        }
        this.security.set(body.account, recovered)
        return { type: 'matrix_security', security: recovered }
      }
      case 'verify_matrix_device': {
        const security = this.security.get(body.account)!
        const verification: MatrixVerification = {
          flow_id: `flow${security.verifications.length + 1}`,
          other_device: body.device,
          we_started: true,
          phase: { type: 'requested' },
        }
        this.security.set(body.account, { ...security, verifications: [...security.verifications, verification] })
        return { type: 'matrix_security', security: this.security.get(body.account)! }
      }
      case 'answer_verification': {
        const phase: VerificationPhase = {
          accept: { type: 'ready' } as const,
          confirm: { type: 'confirmed' } as const,
          mismatch: { type: 'cancelled', reason: 'The short auth string did not match.', by_us: true } as const,
          cancel: { type: 'cancelled', reason: 'The user cancelled the verification.', by_us: true } as const,
        }[body.answer]
        this.setVerification(body.account, body.flow_id, { phase })
        return { type: 'matrix_security', security: this.security.get(body.account)! }
      }
      case 'import_room_keys':
        if (!this.blobs.has(body.blob)) throw new Error(`no blob ${body.blob}`)
        if (body.passphrase !== 'export passphrase') {
          throw new RequestError({ code: 'invalid', message: 'importing the room keys: wrong passphrase' })
        }
        return { type: 'room_keys_imported', imported: 3, total: 5 }
      case 'send_matrix_message': {
        const queuedBy = this.matrixSendKeys.get(body.key)
        if (queuedBy !== undefined) return { type: 'dispatched', tx_log_id: queuedBy }
        if (this.rooms.find((r) => r.id === body.room)?.membership !== 'joined') {
          throw new RequestError({ code: 'invalid', message: `room ${body.room} is not a joined room of a configured account` })
        }
        const id = this.nextOutbox++
        this.matrixSends.push({
          id,
          room: body.room,
          content: body.content,
          state: 'queued',
          wanted: true,
          retractable: retractable(body.content),
          error: null,
          queued_at: Date.now(),
        })
        const response = this.dispatched(`Sent '${sendSummary(body.content)}'`, this.matrixSendsChanged(body.room))
        this.matrixSendKeys.set(body.key, this.head())
        this.undoable.set(this.head(), { revert: () => this.cancelMatrixSend(id, 'Undid it'), undone: false })
        return response
      }
      case 'list_room_drafts':
        return { type: 'room_drafts', as_of: this.head(), drafts: [...this.roomDrafts.values()] }
      case 'edit_room_draft':
        return { type: 'dispatched', tx_log_id: this.editRoomDraft(body.at, body.revision, body.splice) }
      case 'set_room_draft_reply': {
        const reply_to = this.events.get(body.at.room)!.find((e) => e.id === body.reply_to) ?? null
        this.roomDrafts.set(boxKey(body.at), { ...this.roomDraft(body.at), reply_to })
        return this.dispatched(reply_to ? 'Began a reply' : 'Left off replying', [
          { type: 'room_drafts_changed', rooms: [body.at.room] },
        ])
      }
      case 'attach_to_room_draft': {
        const { at } = body
        const draft = this.roomDraft(at)
        const attachment = {
          id: this.nextAttachment++,
          blob: body.blob,
          name: body.name,
          mime: body.mime,
          size: this.blobs.get(body.blob)!,
        }
        this.roomDrafts.set(boxKey(at), { ...draft, attachments: [...draft.attachments, attachment] })
        return this.dispatched(`Attached '${body.name}'`, [{ type: 'room_drafts_changed', rooms: [at.room] }])
      }
      case 'detach_from_room_draft': {
        const { at } = body
        const draft = this.roomDraft(at)
        if (!draft.attachments.some((a) => a.id === body.attachment)) {
          throw new RequestError({ code: 'conflict', message: 'the file is no longer attached' })
        }
        const attachments = draft.attachments.filter((a) => a.id !== body.attachment)
        this.roomDrafts.set(boxKey(at), { ...draft, attachments })
        return this.dispatched('Removed a file', [{ type: 'room_drafts_changed', rooms: [at.room] }])
      }
      case 'cancel_matrix_send':
        return { type: 'dispatched', tx_log_id: this.cancelMatrixSend(body.item, 'Cancelled sending') }
      case 'keep_matrix_sent': {
        // Its event synced back, it is reconciled once wanted again.
        const index = this.matrixSends.findIndex((s) => s.id === body.item && s.state === 'sent' && !s.wanted)
        const [kept] = this.matrixSends.splice(index, 1)
        return this.dispatched('Kept it sent', this.matrixSendsChanged(kept.room))
      }
      case 'list_message_entries':
        return {
          type: 'entries',
          as_of: this.head(),
          entries: this.sorted().filter((e) => e.message === body.message).map((e) => ({ ...e })),
        }
      case 'get_event': {
        const event = this.calendar.find((e) => e.id === body.event)
        if (!event) throw new RequestError({ code: 'not_found', message: `no event ${body.event}` })
        return {
          type: 'event',
          as_of: this.head(),
          details: {
            event,
            organizer: null,
            attendees: [],
            body_html: null,
            body_text: null,
            remote_images: [],
            web_link: null,
            editable: this.editable(event),
            series: null,
            raw: JSON.stringify({ subject: event.subject }, null, 2),
            ...this.eventDetails.get(event.id),
          },
        }
      }
      case 'create_event': {
        this.eventRequests.push(body)
        const { fields } = body
        let created: CalendarEvent
        return {
          type: 'dispatched',
          tx_log_id: this.writeEvent(
            body.account,
            `Created '${fields.subject}'`,
            { event: this.calendar.length + 1, subject: fields.subject, change: 'create', series: fields.recurrence !== null },
            () => {
              created = this.addEvent(body.account, fields.subject, new Date(fields.start).toISOString(), new Date(fields.end).toISOString(), {
                location: fields.location,
                all_day: fields.all_day,
                recurring: fields.recurrence !== null,
                show_as: fields.show_as,
                reminder: fields.reminder,
              }, { editable: fields, body_html: fields.body })
              return () => this.calendar.splice(this.calendar.indexOf(created), 1)
            },
          ),
        }
      }
      case 'update_event': {
        this.eventRequests.push(body)
        const event = this.calendar.find((e) => e.id === body.event)!
        const before = { ...event }
        const fields = body.fields
        return {
          type: 'dispatched',
          tx_log_id: this.writeEvent(
            event.account,
            `Changed '${body.edited.includes('subject') ? fields.subject : event.subject}'`,
            { event: event.id, subject: event.subject, change: 'update', series: body.series },
            () => {
              if (body.edited.includes('subject')) event.subject = fields.subject
              if (body.edited.includes('location')) event.location = fields.location
              if (body.edited.includes('time')) Object.assign(event, { start: fields.start, end: fields.end, all_day: fields.all_day })
              if (body.edited.includes('show_as')) event.show_as = fields.show_as
              if (body.edited.includes('reminder')) event.reminder = fields.reminder
              return () => Object.assign(event, before)
            },
          ),
        }
      }
      case 'delete_event': {
        this.eventRequests.push(body)
        const event = this.calendar.find((e) => e.id === body.event)!
        return {
          type: 'dispatched',
          tx_log_id: this.writeEvent(
            event.account,
            `Deleted '${event.subject}'`,
            { event: null, subject: event.subject, change: 'delete', series: body.series },
            () => {
              const at = this.calendar.indexOf(event)
              this.calendar.splice(at, 1)
              return () => this.calendar.splice(at, 0, event)
            },
          ),
        }
      }
      case 'respond_to_event':
        return { type: 'dispatched', tx_log_id: this.respond(body.event, body.response) }
      case 'list_events':
        return {
          type: 'events',
          as_of: this.head(),
          events: this.calendar
            .filter((e) => e.start < body.to && (e.end > body.from || e.start >= body.from))
            .filter((e) => e.response !== 'declined')
            .sort((a, b) => a.start - b.start),
          time_zones: this.timeZones,
        }
      case 'list_todos':
        return { type: 'todos', as_of: this.head(), todos: this.sortedTodos() }
      case 'create_todo': {
        const todo: Todo = {
          id: this.nextTodo++,
          title: body.title,
          notes: body.notes,
          due: body.due,
          done_at: null,
          message: body.message,
          room_event:
            body.room_event === null
              ? null
              : {
                  room: [...this.events].find(([, events]) => events.some((e) => e.id === body.room_event))![0],
                  event: body.room_event,
                },
          created_at: Date.now(),
          updated_at: Date.now(),
        }
        return this.putTodo(todo, body.message === null && body.room_event === null ? `Added '${todo.title}'` : `Flagged '${todo.title}'`)
      }
      case 'edit_todo':
        return { type: 'dispatched', tx_log_id: this.editTodo(body.todo, body.edit, `Edited '${body.todo}'`) }
      case 'delete_todo':
        return { type: 'dispatched', tx_log_id: this.deleteTodo(body.todo) }
      case 'attend':
        throw new Error("attend is the connection's own (`attend`)")
      case 'mark_room_read': {
        const room = this.rooms.find((r) => r.id === body.room)!
        room.read_up_to = this.marker(body.room, body.event)
        if (body.fully) room.fully_read = room.read_up_to
        return this.dispatched('Read', [{ type: 'rooms_changed', rooms: [body.room] }])
      }
      case 'mark_thread_read': {
        const key = `${body.room}/${body.root}`
        const before = this.threadRead.get(key)
        this.threadRead.set(key, this.marker(body.room, body.event))
        const changed: ServerEvent[] = [
          { type: 'rooms_changed', rooms: [body.room] },
          { type: 'timeline_changed', room: body.room, events: [body.root] },
        ]
        const response = this.dispatched('Read a thread', changed)
        this.undoable.set(this.head(), {
          revert: () => {
            if (before) this.threadRead.set(key, before)
            else this.threadRead.delete(key)
            return this.commit({ type: 'user' }, 'Undid it', changed)
          },
          undone: false,
        })
        return response
      }
      case 'mark_room_fully_read':
        this.rooms.find((r) => r.id === body.room)!.fully_read = this.marker(body.room, body.event)
        return this.dispatched('Caught up', [{ type: 'rooms_changed', rooms: [body.room] }])
      case 'catch_up_room': {
        const target = this.events.get(body.room)?.find((event) => event.id === body.event)
        if (!target) {
          throw new RequestError({ code: 'not_found', message: `no event ${body.event} in room ${body.room}` })
        }
        const room = this.rooms.find((r) => r.id === body.room)!
        const fully = room.fully_read
        if ((fully?.event ?? null) !== body.from) {
          throw new RequestError({ code: 'conflict', message: `'${room.name}' was caught up on since` })
        }
        if (fully !== null && target.pos <= fully.pos) {
          throw new RequestError({ code: 'internal', message: 'catch-up must move forward' })
        }
        const read = room.read_up_to
        const marker = { event: target.id, pos: target.pos }
        const moveRead = read === null || read.pos < target.pos
        room.fully_read = marker
        if (moveRead) room.read_up_to = marker
        const changed: ServerEvent[] = [{ type: 'rooms_changed', rooms: [room.id] }]
        const response = this.dispatched('Caught up', changed)
        this.undoable.set(this.head(), {
          revert: () => {
            room.fully_read = fully
            if (moveRead) room.read_up_to = read
            return this.commit({ type: 'user' }, 'Undid it', changed)
          },
          undone: false,
        })
        return response
      }
      case 'change_membership': {
        const room = this.rooms.find((r) => r.id === body.room)!
        room.pending = body.change
        const changed: ServerEvent[] = [
          { type: 'rooms_changed', rooms: [room.id] },
          { type: 'outbox_changed', accounts: ['mx'] },
        ]
        const response = this.dispatched(body.change === 'join' ? 'Joined' : 'Left', changed)
        this.membershipBy.set(room.id, this.head())
        this.undoable.set(this.head(), {
          revert: () => {
            room.pending = null
            room.membership_error = null
            return this.commit({ type: 'user' }, 'Undid it', changed)
          },
          undone: false,
        })
        return response
      }
      case 'order_spaces':
        return { type: 'dispatched', tx_log_id: this.orderSpaces(body.changes) }
      case 'set_pinned':
        return { type: 'dispatched', tx_log_id: this.setPins([{ room: body.room, event: body.event, pinned: body.pinned }]) }
      case 'set_followed':
        return {
          type: 'dispatched',
          tx_log_id: this.setFollows([{ room: body.room, root: body.root, followed: body.followed }]),
        }
      case 'modify_room_tags':
        return {
          type: 'dispatched',
          tx_log_id: this.setRoomTags(
            body.rooms.flatMap((room) => [
              ...body.add.map((tag) => ({ room, tag, desired: true })),
              ...body.remove.map((tag) => ({ room, tag, desired: false })),
            ]),
          ),
        }
    }
  }

  /** Reorders spaces, as the server applies `OrderSpaces`. */
  private orderSpaces(changes: SpaceOrderChange[]): number {
    const spaces = changes.map((change) => {
      const space = this.rooms.find((r) => r.id === change.space)!
      if (space.space_order !== change.from) {
        throw new RequestError({ code: 'conflict', message: `'${space.name}' moved since` })
      }
      return space
    })
    changes.forEach((change, i) => (spaces[i]!.space_order = change.to))
    const description = spaces.length === 1 ? `Moved '${spaces[0]!.name}'` : `Reordered ${spaces.length} spaces`
    const id = this.commit({ type: 'user' }, description, [
      { type: 'rooms_changed', rooms: spaces.map((s) => s.id) },
      { type: 'outbox_changed', accounts: ['mx'] },
    ])
    this.spaceOrders = this.spaceOrders.filter((p) => !p.spaces.some((s) => spaces.some((m) => m.id === s)))
    this.spaceOrders.push({ op: { id, description, ts: 0 }, spaces: spaces.map((s) => s.id), refused: null })
    this.undoable.set(id, {
      revert: () => this.orderSpaces(changes.map((c) => ({ space: c.space, from: c.to, to: c.from }))),
      undone: false,
    })
    return id
  }

  /** Tags rooms, as the server applies `SetRoomTags`: a favourite is not
   * of low priority, and the other way. */
  private setRoomTags(changes: RoomTagChange[]): number {
    const exclusive: Record<string, string> = { 'm.favourite': 'm.lowpriority', 'm.lowpriority': 'm.favourite' }
    const implied = changes.flatMap((c) =>
      c.desired && exclusive[c.tag] ? [{ room: c.room, tag: exclusive[c.tag]!, desired: false }] : [],
    )
    const done: RoomTagChange[] = []
    for (const change of [...changes, ...implied]) {
      const room = this.rooms.find((r) => r.id === change.room)!
      if (room.tags.includes(change.tag) === change.desired) continue
      room.tags = change.desired ? [...room.tags, change.tag].sort() : room.tags.filter((t) => t !== change.tag)
      done.push(change)
    }
    const described = done.filter((c) => changes.includes(c))
    const description = described
      .map((c) => `${c.desired ? 'Tagged' : 'Untagged'} '${this.rooms.find((r) => r.id === c.room)!.name}' ${c.tag}`)
      .join(', ')
    const id = this.commit({ type: 'user' }, description || 'Changed nothing', [
      { type: 'rooms_changed', rooms: [...new Set(done.map((c) => c.room))] },
      { type: 'outbox_changed', accounts: ['mx'] },
    ])
    this.roomTags.push({ op: { id, description, ts: 0 }, changes: done, refused: null })
    this.undoable.set(id, {
      revert: () => this.setRoomTags(done.map((c) => ({ ...c, desired: !c.desired }))),
      undone: false,
    })
    return id
  }

  /** Pins events, as the server applies `SetPins`: shown at once, as
   * asked for. */
  private setPins(changes: PinChange[]): number {
    const done: PinChange[] = []
    for (const change of changes) {
      const room = this.rooms.find((r) => r.id === change.room)!
      if (room.pinned.includes(change.event) === change.pinned) continue
      room.pinned = change.pinned ? [...room.pinned, change.event] : room.pinned.filter((e) => e !== change.event)
      done.push(change)
    }
    const pinned = done.filter((c) => c.pinned).length
    const description =
      done.length === 0 ? 'Changed nothing' : pinned > 0 ? 'Pinned a message' : 'Unpinned a message'
    const id = this.commit({ type: 'user' }, description, [
      { type: 'rooms_changed', rooms: [...new Set(done.map((c) => c.room))] },
      { type: 'outbox_changed', accounts: ['mx'] },
    ])
    this.pins.push({ op: { id, description, ts: 0 }, changes: done, refused: null })
    this.undoable.set(id, {
      revert: () => this.setPins(done.map((c) => ({ ...c, pinned: !c.pinned }))),
      undone: false,
    })
    return id
  }

  /** Follows threads, as the server applies `SetFollows`: shown at once,
   * as asked for. */
  private setFollows(changes: FollowChange[]): number {
    const done: FollowChange[] = []
    const changed: { room: RoomId; events: RoomEventId[] }[] = []
    for (const change of changes) {
      const events = this.events.get(change.room)!
      const at = events.findIndex((e) => e.event_id === change.root)
      const root = events[at]
      if (root.followed === change.followed) continue
      events[at] = { ...root, followed: change.followed }
      done.push(change)
      changed.push({ room: change.room, events: [root.id] })
    }
    const followed = done.filter((c) => c.followed).length
    const description =
      done.length === 0 ? 'Changed nothing' : followed > 0 ? 'Followed a thread' : 'Unfollowed a thread'
    const id = this.commit({ type: 'user' }, description, [
      ...changed.map((c) => ({ type: 'timeline_changed' as const, ...c })),
      { type: 'outbox_changed', accounts: ['mx'] },
    ])
    this.follows.push({ op: { id, description, ts: 0 }, changes: done, refused: null })
    this.undoable.set(id, {
      revert: () => this.setFollows(done.map((c) => ({ ...c, followed: !c.followed }))),
      undone: false,
    })
    return id
  }

  /** The homeserver has the tags asked for. */
  roomTagsSet() {
    this.roomTags = []
    this.observe('mx', [{ type: 'outbox_changed', accounts: ['mx'] }])
  }

  /** The homeserver has the orders asked for. */
  spaceOrdersSet() {
    this.spaceOrders = []
    this.observe('mx', [{ type: 'outbox_changed', accounts: ['mx'] }])
  }

  private undoableLabels(id: number, changes: LabelState[]) {
    this.undoable.set(id, {
      revert: () => {
        const inverse = changes.map((c) => this.setLabel(c.entry, c.label, !c.desired)!)
        const undo = this.commit({ type: 'user' }, 'Undid it', [{ type: 'labels_changed', changes: inverse }])
        this.undoableLabels(undo, inverse)
        return undo
      },
      undone: false,
    })
  }

  private listEntries(query: string, after: ListPosition | null, limit: number): Extract<ServerResponse, { type: 'conversations' }> {
    // The query language as the client writes it: terms that must all
    // match, of account:, label: and in:, and words of the subject or
    // snippet.
    // The simple word alternatives used by the search scope tests.
    const alternatives = /^(?:\((\w+ OR \w+)\)(?: (.*))?|(\w+ OR \w+))$/.exec(query)
    const either = alternatives && (alternatives[1] ?? alternatives[3]).toLowerCase().split(' or ')
    const conjunction = alternatives ? (alternatives[2] ?? '') : query
    const terms = [...conjunction.matchAll(/(?:(\w+):)?(?:"((?:[^"\\]|\\.)*)"|(\S+))/g)].map(
      ([, name, quoted, word]) => ({ name, value: quoted?.replace(/\\(.)/g, '$1') ?? word }),
    )
    const labels = this.accounts.flatMap((a) => a.labels)
    const named = (name: string) => labels.filter((l) => l.name.toLowerCase() === name.toLowerCase())
    const matchers = terms.map(({ name, value }): ((e: Entry) => boolean) => {
      switch (name) {
        case 'account':
          return (e) => e.account === value
        case 'is':
          if (value !== 'mail') throw new Error(`the test server knows no is:${value}`)
          return () => true
        case 'label':
        case 'in': {
          const ids = named(value).map((l) => l.id)
          return (e) => e.labels.some((l) => ids.includes(l))
        }
        case undefined:
          return (e) => `${e.subject} ${e.snippet}`.toLowerCase().includes(value.toLowerCase())
        default:
          throw new Error(`the test server knows no ${name}:`)
      }
    })
    const hiding = labels.filter((l) => HIDING.includes(l.external_id))
    const within = terms
      .filter(({ name }) => name === 'label' || name === 'in')
      .flatMap(({ value }) => named(value))
      .filter((l) => HIDING.includes(l.external_id))
      .map((l) => l.id)
    const scope: ListScope =
      within.length > 0 ? { type: 'within', labels: within } : { type: 'except', labels: hiding.map((l) => l.id) }
    const all = this.conversations(
      (e) => e.labels.some((l) => scope.labels.includes(l)) === (scope.type === 'within'),
      (e) => matchers.every((m) => m(e)) &&
        (either === null || either.some((word) => `${e.subject} ${e.snippet}`.toLowerCase().includes(word))),
    )
    const start = after ? all.findIndex((c) => c.latest.id === after!.entry) + 1 : 0
    const page = all.slice(start, start + limit)
    const last = page.at(-1)?.latest
    const more = start + limit < all.length
    return {
      type: 'conversations',
      as_of: this.head(),
      conversations: page,
      next: more && last ? { received_at: last.received_at, entry: last.id } : null,
      scope,
    }
  }

  /** Every conversation `query` lists, loaded or not. */
  private matching(query: string): Conversation[] {
    return this.listEntries(query, null, Infinity).conversations
  }

  /** Mail as `listEntries` lists it; of other kinds, those whose text has
   * the query's words: a room by its name, else by its messages. */
  /** Its own buckets, not the language: rooms with unread messages and
   * open to-dos, then the Inboxes' mail. */
  private homeBuckets(): { name: string; query: string; badge?: Badge; items: () => Item[] }[] {
    return [
      {
        name: 'Now',
        query: 'is:unread is:room OR is:todo',
        items: () => [
          ...this.matrixRooms()
            .filter((r) => !r.space && r.unread > 0)
            .map((room): Item => ({ kind: 'room', room, hits: null })),
          ...this.todos.filter((t) => t.done_at === null).map((todo): Item => ({ kind: 'todo', todo })),
        ],
      },
      {
        name: 'Inbox',
        query: 'in:inbox',
        items: () => {
          const inboxes = this.accounts.map((a) => this.labelId(a.id, 'INBOX'))
          const hiding = this.accounts.flatMap((a) => a.labels).filter((l) => HIDING.includes(l.external_id))
          return this.conversations(
            (e) => !e.labels.some((l) => hiding.some((h) => h.id === l)),
            (e) => e.labels.some((l) => inboxes.includes(l)),
          ).map((conversation): Item => ({ kind: 'mail', conversation }))
        },
      },
      { name: 'Later', query: 'is:starred', items: () => [] },
    ]
  }

  /** What a bucket's window lists, by its query. */
  private listBucket(query: string, limit: number): ServerResponse {
    const bucket = this.homeBuckets().find((b) => b.query === query)!
    return {
      type: 'items',
      as_of: this.head(),
      ...page(bucket.items(), null, limit),
      scope: {
        type: 'except',
        labels: this.accounts.flatMap((a) => a.labels).filter((l) => HIDING.includes(l.external_id)).map((l) => l.id),
      },
      partial_rooms: [],
    }
  }

  private listItems(query: string, after: ItemPosition | null, limit: number): ServerResponse {
    const alias = /^bucket:(?:"((?:[^"\\]|\\.)*)"|([^\p{White_Space}"()]+))$/iu.exec(query)
    if (alias) {
      const name = alias[1] === undefined ? alias[2] : alias[1].replace(/\\(["\\])/g, '$1')
      const bucket = this.homeBuckets().find((b) => b.name.toLowerCase() === name.toLowerCase())
      if (!bucket) throw new RequestError({ code: 'invalid', message: `no bucket ${name}` })
      return this.listBucket(bucket.query, limit)
    }
    const todos = /^\(is:todo OR is:done\)(?: (.*))?$/.exec(query)
    if (todos) {
      const words = (todos[1] ?? '').toLowerCase().split(/\s+/)
      const items = this.todos
        .filter((todo) => words.every((word) => `${todo.title} ${todo.notes}`.toLowerCase().includes(word)))
        .map((todo): Item => ({ kind: 'todo', todo }))
      return {
        type: 'items',
        as_of: this.head(),
        ...page(items, after, limit),
        scope: { type: 'except', labels: [] },
        partial_rooms: [],
      }
    }
    const { conversations, scope } = this.listEntries(query, null, Infinity)
    const words = query.split(/\s+/).filter((w) => w !== '' && !w.includes(':')).map((w) => w.toLowerCase())
    // Of mail alone, no other kind's text has them.
    const mail = query.split(/\s+/).includes('is:mail')
    const has = (text: string | null) =>
      !mail && words.length > 0 && words.every((w) => (text ?? '').toLowerCase().includes(w))
    const listed = this.matrixRooms().filter((r) => !r.space)
    // Those whose messages are looked through.
    const searched = listed.filter((room) => !mail && words.length > 0 && !has(room.name))
    const rooms = listed
      .flatMap((room): Item[] => {
        if (has(room.name)) return [{ kind: 'room', room, hits: null }]
        const hits = this.events.get(room.id)!.filter((e) => e.kind === 'm.room.message' && has(e.body))
        if (hits.length === 0) return []
        const latest = hits.reduce((a, b) => (b.pos > a.pos ? b : a))
        return [{ kind: 'room', room, hits: { count: hits.length, latest } }]
      })
    const items: Item[] = [
      ...conversations.map((conversation): Item => ({ kind: 'mail', conversation })),
      ...rooms,
      ...this.todos.filter((t) => t.done_at === null && has(`${t.title} ${t.notes}`)).map((todo): Item => ({ kind: 'todo', todo })),
      ...this.calendar.filter((e) => has(e.subject)).map((event): Item => ({ kind: 'event', event })),
    ]
    return {
      type: 'items',
      as_of: this.head(),
      ...page(items, after, limit),
      scope,
      partial_rooms: searched.filter((room) => room.history.type !== 'whole').map((room) => room.id),
    }
  }

  private sortedTodos(): Todo[] {
    const key = (t: Todo) => [t.done_at === null ? 0 : 1, t.due ?? '9999', t.id] as const
    return [...this.todos].sort((a, b) => {
      const [ka, kb] = [key(a), key(b)]
      return ka[0] - kb[0] || ka[1].localeCompare(kb[1]) || ka[2] - kb[2]
    })
  }

  private putTodo(todo: Todo, description: string): ServerResponse {
    this.todos.push(todo)
    const response = this.dispatched(description, [{ type: 'todos_changed', todos: [todo.id] }])
    this.undoable.set(this.head(), { revert: () => this.deleteTodo(todo.id, 'Undid it'), undone: false })
    return response
  }

  private deleteTodo(id: number, description = 'Deleted'): number {
    const [todo] = this.todos.splice(this.todos.findIndex((t) => t.id === id), 1)
    const entry = this.commit({ type: 'user' }, description, [{ type: 'todos_changed', todos: [id] }])
    this.undoable.set(entry, {
      revert: () => {
        this.todos.push(todo)
        return this.commit({ type: 'user' }, 'Undid it', [{ type: 'todos_changed', todos: [id] }])
      },
      undone: false,
    })
    return entry
  }

  private editTodo(id: number, edit: TodoEdit, description: string): number {
    const todo = this.todos.find((t) => t.id === id)!
    const before = { ...todo }
    switch (edit.field) {
      case 'title':
        todo.title = edit.title
        break
      case 'notes':
        todo.notes = edit.notes
        break
      case 'due':
        todo.due = edit.due
        break
      case 'done':
        todo.done_at = edit.done ? Date.now() : null
        break
    }
    todo.updated_at = Date.now()
    const entry = this.commit({ type: 'user' }, description, [{ type: 'todos_changed', todos: [id] }])
    this.undoable.set(entry, {
      revert: () => {
        Object.assign(todo, before)
        return this.commit({ type: 'user' }, 'Undid it', [{ type: 'todos_changed', todos: [id] }])
      },
      undone: false,
    })
    return entry
  }

  private timeline(room: RoomId, page: TimelinePage, limit: number) {
    // The main timeline's: those of threads are the threads'.
    const all = this.events.get(room)!.filter((e) => e.thread_root === null)
    const pos = (id: RoomEventId) => all.find((e) => e.id === id)!.pos
    let events: RoomEvent[]
    let atEnd: boolean
    switch (page.type) {
      case 'latest':
        events = all.slice(-limit)
        atEnd = true
        break
      case 'before':
        events = all.filter((e) => e.pos < pos(page.event)).slice(-limit)
        atEnd = false
        break
      case 'after':
        events = all.filter((e) => e.pos > pos(page.event)).slice(0, limit)
        atEnd = events.length < limit
        break
    }
    const first = events[0]
    const ids = new Set(events.map((e) => e.id))
    const gaps = (this.gaps.get(room) ?? [])
      .filter((g) => ids.has(g.before))
      .map((g) => ({ id: g.id, before: g.before }))
    return {
      events,
      more_before: first !== undefined && all[0].pos < first.pos,
      gaps,
      sends: atEnd ? this.matrixSends.filter((s) => s.room === room) : null,
    }
  }

  private cancelMatrixSend(item: number, description: string): number {
    const [cancelled] = this.matrixSends.splice(
      this.matrixSends.findIndex((i) => i.id === item),
      1,
    )
    return this.commit({ type: 'user' }, description, this.matrixSendsChanged(cancelled.room))
  }

  private matrixSendsChanged(room: RoomId): ServerEvent[] {
    return [
      { type: 'matrix_sends_changed', rooms: [room] },
      { type: 'outbox_changed', accounts: ['mx'] },
    ]
  }

  private cancelSend(item: number, description: string): number {
    const index = this.outbox.findIndex((i) => i.id === item)
    const [cancelled] = this.outbox.splice(index, 1)
    this.drafts.set(cancelled.draft.id, cancelled.draft)
    return this.commit({ type: 'user' }, description, [
      { type: 'drafts_changed', drafts: [cancelled.draft.id] },
      { type: 'outbox_changed', accounts: [cancelled.account] },
    ])
  }

  private dispatched(description: string, events: ServerEvent[]): ServerResponse {
    return { type: 'dispatched', tx_log_id: this.commit({ type: 'user' }, description, events) }
  }

  private editDraft(id: string, revision: number, field: DraftField, splice: Splice): number {
    const draft = this.drafts.get(id)
    if (!draft) throw new RequestError({ code: 'conflict', message: 'the draft no longer exists' })
    if (draft.revision !== revision) {
      throw new RequestError({ code: 'conflict', message: `the draft is at revision ${draft.revision}` })
    }
    const content = { ...draft.content, [field]: apply(draft.content[field], splice) }
    this.drafts.set(id, { ...draft, content, revision: revision + 1 })
    return this.commit({ type: 'user' }, 'Edited draft', [
      { type: 'draft_edited', draft: id, revision: revision + 1, field, splice },
    ])
  }

  /** Undone by the inverse splice, of whatever revision it is at then. */
  private editRoomDraft(at: RoomBox, revision: number, splice: Splice): number {
    const entry = this.spliceRoomDraft(at, revision, splice)
    const inverse = { offset: splice.offset, delete: splice.insert, insert: splice.delete }
    this.undoable.set(entry, {
      revert: () => this.spliceRoomDraft(at, this.roomDraft(at).revision, inverse),
      undone: false,
    })
    return entry
  }

  private spliceRoomDraft(at: RoomBox, revision: number, splice: Splice): number {
    const draft = this.roomDraft(at)
    if (draft.revision !== revision) {
      throw new RequestError({ code: 'conflict', message: `the draft is at revision ${draft.revision}` })
    }
    this.roomDrafts.set(boxKey(at), { ...draft, text: apply(draft.text, splice), revision: revision + 1 })
    return this.commit({ type: 'user' }, 'Edited the draft', [
      { type: 'room_draft_edited', at, revision: revision + 1, splice },
    ])
  }

  private maybe(change: LabelState | null): LabelState[] {
    return change ? [change] : []
  }

  /** `null` if the entry already is as desired. */
  private setLabel(entry: EntryId, label: LabelId, desired: boolean): LabelState | null {
    const row = this.entries.find((e) => e.id === entry)!
    if (row.labels.includes(label) === desired) return null
    row.labels = desired ? [...row.labels, label] : row.labels.filter((l) => l !== label)
    return { entry, label, desired, observed: false }
  }

  private commit(source: LogEntry['source'], description: string, events: ServerEvent[]): number {
    const entry: LogEntry = {
      id: this.head() + 1,
      ts: Date.now(),
      source,
      description,
      op_type: 'test',
      undoes: this.undoing,
      events,
      shown: source.type === 'user' && this.showing,
    }
    this.log.push(entry)
    this.channel.push(entry)
    this.flush()
    if (events.some(mayChangeLists)) this.changeWindows()
    return entry.id
  }

  lastDescription(): string {
    return this.log.at(-1)!.description
  }

  private head(): number {
    return this.log.at(-1)?.id ?? 0
  }

  private sorted(): Entry[] {
    return [...this.entries].sort((a, b) => b.received_at - a.received_at || b.id - a.id)
  }

  /** The conversations of the entries in scope, of which one matches;
   * newest first, as the server lists them. */
  private conversations(scope: (e: Entry) => boolean, matches: (e: Entry) => boolean): Conversation[] {
    const byKey = new Map<string, Entry[]>()
    for (const entry of this.sorted().reverse().filter(scope)) {
      const key = entry.thread_id === null ? `#${entry.id}` : `${entry.account}/${entry.thread_id}`
      byKey.set(key, [...(byKey.get(key) ?? []), entry])
    }
    return [...byKey.values()]
      .filter((entries) => entries.some(matches))
      .map((entries) => {
        const latest = entries.at(-1)!
        const senders: Sender[] = []
        for (const e of entries) {
          if (!senders.some((s) => s.addr === e.from_addr)) senders.push({ name: e.from_name, addr: e.from_addr })
        }
        return {
          latest: { ...latest },
          earlier: entries.slice(0, -1).map((e) => ({ id: e.id, message: e.message, labels: [...e.labels] })),
          senders,
          has_attachments: entries.some((e) => e.has_attachments),
        }
      })
      .sort((a, b) => b.latest.received_at - a.latest.received_at || b.latest.id - a.latest.id)
  }

  private labelById(id: LabelId): Label {
    return this.accounts.flatMap((a) => a.labels).find((l) => l.id === id)!
  }

  /** In Trash or Spam: listed only there, and not found by search. */
  private hidden(entry: Entry): boolean {
    return entry.labels.some((id) => HIDING.includes(this.labelById(id).external_id))
  }

  private listAccounts(): Account[] {
    return this.accounts.map((account) => {
      const unread = this.labelId(account.id, 'UNREAD')
      return {
        id: account.id,
        address: account.address,
        identities: account.identities,
        compose_format: account.compose_format,
        provider: account.provider,
        synced: !this.syncing.has(account.id),
        listing: this.syncing.get(account.id) ?? null,
        watch_failing: this.unwatched.get(account.id) ?? null,
        labels: account.labels.map((label) => {
          const showsHidden = HIDING.includes(label.external_id)
          const having = this.entries.filter((e) => e.labels.includes(label.id) && (showsHidden || !this.hidden(e)))
          // Conversations, as the server counts.
          const count = (entries: Entry[]) =>
            new Set(entries.map((e) => (e.thread_id === null ? `#${e.id}` : e.thread_id))).size
          return {
            ...label,
            total: count(having),
            unread: count(having.filter((e) => e.labels.includes(unread))),
          }
        }),
      }
    })
  }
}

/** As `MatrixContent::retractable` has it. */
function retractable(content: MatrixContent): boolean {
  return !['redaction', 'name', 'topic', 'member'].includes(content.type)
}
