// Generated from crates/uplink-protocol by its `typescript` example; do not edit.

/**
 * Id of a log entry. Entries are numbered from 1 in commit order, so an
 * id also serves as a position in the event stream; 0 is the position
 * before the first entry.
 */
export type TxLogId = number;

export type WsClientMsg = { "type": "ping", seq: number, } | { "type": "hello", 
/**
 * The version of the protocol the client speaks
 * ([`typescript::version`]); a server speaking another closes the
 * connection, and the client loads anew.
 */
version: string, 
/**
 * The last entry the client received on a previous connection, if
 * it wants to resume rather than load afresh.
 */
since: TxLogId | null, } | { "type": "request", request_id: number, body: ClientRequest, };

export type WsServerMsg = { "type": "pong", seq: number, } | { "type": "welcome", 
/**
 * The most recent entry at the time of `Hello`.
 */
cursor: TxLogId, resumed: boolean, } | { "type": "response", request_id: number, body: ServerResponse, } | { "type": "request_failed", request_id: number, error: ServerError, } | { "type": "entry", entry: LogEntry, } | { "type": "badges", badges: Badges, } | { "type": "notice", notice: Notice, } | { "type": "window_changed", subscription: SubscriptionId, change: WindowChange<Item>, scope: ListScope, } | { "type": "unseen_changed", subscription: SubscriptionId, change: WindowChange<Unseen>, };

/**
 * A notice of the moment (SPEC §5.5).
 */
export type Notice = { "type": "home_changed" } | { "type": "calendar_configured" } | { "type": "typing" } & Typing | { "type": "receipts_changed" } & ReceiptsChanged | { "type": "security_changed" } & SecurityChanged;

/**
 * Who is typing in the room, but the account: all of them, each time.
 */
export type Typing = { room: RoomId, users: Array<RoomMember>, };

export type RoomMember = { user: string, 
/**
 * Their display name in the room, if they have one.
 */
name: string | null, };

/**
 * Members of the room sent read receipts.
 */
export type ReceiptsChanged = { room: RoomId, };

/**
 * How far a member of the room (not the account) has read.
 */
export type MemberReceipt = { member: RoomMember, 
/**
 * The stored event their receipt is for, and where it is.
 */
event: RoomEventId, pos: number, 
/**
 * When they read it, ms since the Unix epoch, if the receipt says.
 */
ts: number | null, };

/**
 * A member of the room: joined, invited, left or banned.
 */
export type MemberInfo = { user: string, 
/**
 * Their display name in the room, if they have one.
 */
name: string | null, membership: MemberState, 
/**
 * Their power level in the room; `None` for a creator of a room of
 * version 12 or later, whose power is above any.
 */
power: number | null, 
/**
 * Whether the account may kick them, and ban them (unbanning needs
 * both), as its power is above theirs and the room's levels say.
 */
kickable: boolean, bannable: boolean, };

/**
 * A room to create (SPEC §9.7).
 */
export type NewRoom = { 
/**
 * Empty: none.
 */
name: string, topic: string | null, 
/**
 * Matrix user ids to invite.
 */
invite: Array<string>, encrypted: boolean, 
/**
 * The localpart of the address it is published under, as a public
 * room anyone may join; else it is private, by invitation.
 */
alias: string | null, };

export type MemberState = "joined" | "invited" | "knocking" | "left" | "banned";

/**
 * What the account may do in the room, as its power levels say.
 */
export type RoomPowers = { invite: boolean, name: boolean, topic: boolean, };

/**
 * What a send does to a member of the room.
 */
export type MemberAction = "invite" | "kick" | "ban" | "unban";

/**
 * What a message's text is written in (SPEC §9.3).
 */
export type TextFormat = "markdown" | "plain" | "html";

/**
 * The account's devices, their trust or its key backup changed.
 */
export type SecurityChanged = { account: string, };

/**
 * The account's device and its encryption, as its client has them
 * (SPEC §9.4).
 */
export type MatrixSecurity = { account: string, 
/**
 * uplink's device.
 */
device_id: string, 
/**
 * Whether the account's cross-signing has signed uplink's device:
 * others then trust it.
 */
verified: boolean, 
/**
 * Whether the device has the account's cross-signing keys (all
 * three), and so can verify others.
 */
cross_signing: boolean, backup: KeyBackup, recovery: Recovery, 
/**
 * The account's devices, uplink's among them, most recently seen
 * first.
 */
devices: Array<MatrixDevice>, 
/**
 * Verifications of the account's devices with uplink's, going on or
 * ended since the last began, oldest first.
 */
verifications: Array<MatrixVerification>, };

/**
 * The state of the key backup, which keeps room keys on the homeserver
 * for the account's devices (as the SDK's `BackupState`).
 */
export type KeyBackup = "unknown" | "creating" | "enabling" | "resuming" | "enabled" | "downloading" | "disabling";

/**
 * Whether the account's secrets are kept in Secret Storage, for devices
 * to recover them (as the SDK's `RecoveryState`).
 */
export type Recovery = "unknown" | "enabled" | "disabled" | "incomplete";

/**
 * A device of the account.
 */
export type MatrixDevice = { device_id: string, name: string | null, 
/**
 * When it was last seen, ms since the Unix epoch, and where from.
 */
last_seen_ts: number | null, last_seen_ip: string | null, 
/**
 * Whether uplink's device trusts it: the account's cross-signing
 * signed it.
 */
verified: boolean, 
/**
 * Whether it is uplink's.
 */
current: boolean, };

/**
 * The room's read marker: the event read up to, and where it is.
 */
export type ReadMarker = { event: RoomEventId, pos: number, };

/**
 * The message a room's row shows, as last edited, including the account's own.
 */
export type RoomPreview = { event: RoomEventId, 
/**
 * The stored thread root, as in RoomEvent.thread_root. When present,
 * the message appears in that thread.
 */
thread_root: RoomEventId | null, sender: string, sender_name: string | null, 
/**
 * `m.room.message`, or `m.room.encrypted` if undecryptable.
 */
kind: string, msgtype: string | null, 
/**
 * `None` if undecryptable.
 */
body: string | null, };

/**
 * A bridged room's network, by the bridge's state (`m.bridge`).
 */
export type Bridge = { 
/**
 * The protocol's display name, else its id.
 */
name: string, 
/**
 * `mxc://server/media`: the protocol's icon. Served, as the room's
 * avatar is, at `/api/rooms/{id}/avatar/{server}/{media}`.
 */
icon: string, };

/**
 * How much of a room's history is stored.
 */
export type RoomHistory = { "type": "whole" } | { "type": "fetching", since: number, created: number | null, } | { "type": "partial", since: number, };

export type GapId = number;

/**
 * Events missing from a room's timeline (SPEC §9.2), which `FillGap`
 * fetches from the homeserver.
 */
export type TimelineGap = { id: GapId, 
/**
 * The listed event the gap is just before; `None` if it is after
 * every listed event (of a sync that brought only edits, say).
 */
before: RoomEventId | null, };

/**
 * Events missing from a room's timeline were fetched: they fill `gap`,
 * which `left` replaces if they did not all come.
 */
export type TimelineFilled = { room: RoomId, gap: GapId, 
/**
 * Those listed, of the events fetched.
 */
events: Array<RoomEventId>, left: TimelineGap | null, };

/**
 * A verification of uplink's device with another of the account's, by
 * comparing emoji (SAS), as clients do (SPEC §9.4).
 */
export type MatrixVerification = { flow_id: string, 
/**
 * The other device, once known: a request uplink makes goes to every
 * device of the account, and one answers.
 */
other_device: string | null, 
/**
 * Whether uplink asked.
 */
we_started: boolean, phase: VerificationPhase, };

export type VerificationPhase = { "type": "requested" } | { "type": "ready" } | { "type": "started" } | { "type": "compare", emoji: Array<SasEmoji>, decimals: Array<number>, } | { "type": "confirmed" } | { "type": "done" } | { "type": "cancelled", reason: string, by_us: boolean, };

export type SasEmoji = { symbol: string, description: string, };

/**
 * What the user says of a verification.
 */
export type VerificationAnswer = "accept" | "confirm" | "mismatch" | "cancel";

export type ClientRequest = { "type": "undo", tx_log_id: TxLogId, } | { "type": "list_history", before: TxLogId | null, limit: number, } | { "type": "list_accounts" } | { "type": "list_entries", query: string, after: ListPosition | null, limit: number, } | { "type": "list_items", query: string, after: ItemPosition | null, limit: number, } | { "type": "subscribe", subscription: SubscriptionId, query: string, unknown: UnknownNames, limit: number, of: Of, } | { "type": "extend", subscription: SubscriptionId, limit: number, } | { "type": "unsubscribe", subscription: SubscriptionId, } | { "type": "list_home" } | { "type": "list_conversation", entry: EntryId, } | { "type": "list_message_entries", message: MessageId, } | { "type": "load_message", message: MessageId, } | { "type": "always_show_images", rule: ImageRule, always: boolean, } | { "type": "modify_labels", entries: Array<EntryId>, add: Array<LabelId>, remove: Array<LabelId>, } | { "type": "act_on_conversations", conversations: ConversationSet, action: ConversationAction, 
/**
 * Done by a view being shown (opening a conversation reads it).
 */
shown: boolean, } | { "type": "count_conversations", query: string, } | { "type": "list_drafts" } | { "type": "create_draft", id: DraftId, account: string, content: DraftContent, in_reply_to: MessageId | null, } | { "type": "edit_draft", draft: DraftId, revision: number, field: DraftField, splice: Splice, } | { "type": "set_draft_format", draft: DraftId, revision: number, format: DraftFormat, } | { "type": "delete_draft", draft: DraftId, } | { "type": "attach_to_draft", draft: DraftId, blob: BlobId, name: string, mime: string, } | { "type": "detach_from_draft", draft: DraftId, attachment: DraftAttachmentId, } | { "type": "send_draft", draft: DraftId, } | { "type": "cancel_send", item: OutboxId, } | { "type": "keep_sent", item: OutboxId, } | { "type": "list_outbox" } | { "type": "keep_observed", account: string, op: TxLogId | null, } | { "type": "list_rooms" } | { "type": "list_timeline", room: RoomId, page: TimelinePage, limit: number, } | { "type": "fill_gap", room: RoomId, gap: GapId, } | { "type": "list_room_events", room: RoomId, events: Array<RoomEventId>, } | { "type": "list_edits", room: RoomId, event: RoomEventId, } | { "type": "edit_text", room: RoomId, event: RoomEventId, } | { "type": "list_image_packs", room: RoomId, } | { "type": "send_matrix_message", room: RoomId, key: string, content: MatrixContent, } | { "type": "list_room_drafts" } | { "type": "edit_room_draft", at: RoomBox, revision: number, splice: Splice, } | { "type": "set_room_draft_reply", at: RoomBox, reply_to: RoomEventId | null, } | { "type": "attach_to_room_draft", at: RoomBox, blob: BlobId, name: string, mime: string, } | { "type": "detach_from_room_draft", at: RoomBox, attachment: DraftAttachmentId, } | { "type": "cancel_matrix_send", item: MatrixSendId, } | { "type": "keep_matrix_sent", item: MatrixSendId, } | { "type": "attend", place: Place | null, } | { "type": "mark_room_read", room: RoomId, event: RoomEventId, 
/**
 * Done by the room being shown, as it is read.
 */
shown: boolean, 
/**
 * Caught up on too: the user is done with it (SPEC §12.15).
 */
fully: boolean, } | { "type": "mark_thread_read", room: RoomId, root: RoomEventId, event: RoomEventId, 
/**
 * Done by the thread being shown, as it is read.
 */
shown: boolean, } | { "type": "mark_room_fully_read", room: RoomId, event: RoomEventId, } | { "type": "catch_up_room", room: RoomId, from: RoomEventId | null, event: RoomEventId, } | { "type": "set_typing", room: RoomId, typing: boolean, } | { "type": "list_receipts", room: RoomId, } | { "type": "list_members", room: RoomId, } | { "type": "list_pinned", room: RoomId, } | { "type": "list_thread", room: RoomId, root: RoomEventId, } | { "type": "search_room", room: RoomId, query: string, before: RoomEventId | null, limit: number, } | { "type": "preview_url", room: RoomId, event: RoomEventId, url: string, } | { "type": "create_matrix_room", account: string, room: NewRoom, } | { "type": "start_direct_chat", account: string, user: string, } | { "type": "join_matrix_room", account: string, room: string, } | { "type": "resolve_room_alias", account: string, alias: string, } | { "type": "get_matrix_security", account: string, } | { "type": "recover_matrix", account: string, recovery: string, } | { "type": "verify_matrix_device", account: string, device: string | null, } | { "type": "answer_verification", account: string, flow_id: string, answer: VerificationAnswer, } | { "type": "import_room_keys", account: string, blob: BlobId, passphrase: string, } | { "type": "change_membership", room: RoomId, change: MembershipChange, } | { "type": "order_spaces", changes: Array<SpaceOrderChange>, } | { "type": "set_pinned", room: RoomId, event: string, pinned: boolean, } | { "type": "set_followed", room: RoomId, root: string, followed: boolean, } | { "type": "modify_room_tags", rooms: Array<RoomId>, add: Array<string>, remove: Array<string>, } | { "type": "list_events", from: number, to: number, } | { "type": "get_event", event: EventId, } | { "type": "respond_to_event", event: EventId, response: EventResponse, } | { "type": "create_event", account: string, fields: EventFields, time_zone: string, } | { "type": "update_event", event: EventId, series: boolean, fields: EventFields, edited: Array<EventField>, time_zone: string, } | { "type": "delete_event", event: EventId, series: boolean, } | { "type": "list_todos" } | { "type": "create_todo", title: string, notes: string, due: string | null, message: MessageId | null, room_event: RoomEventId | null, } | { "type": "edit_todo", todo: TodoId, edit: TodoEdit, } | { "type": "delete_todo", todo: TodoId, };

export type ServerResponse = { "type": "undone", tx_log_id: TxLogId, } | { "type": "dispatched", tx_log_id: TxLogId, } | { "type": "done" } | { "type": "matrix_security", security: MatrixSecurity, } | { "type": "room_keys_imported", imported: number, total: number, } | { "type": "accounts", as_of: TxLogId, accounts: Array<Account>, } | { "type": "conversations", as_of: TxLogId, conversations: Array<Conversation>, 
/**
 * Where the next page starts, if there may be one.
 */
next: ListPosition | null, 
/**
 * The entries the list's conversations are made of, as label
 * changes move entries into and out of them.
 */
scope: ListScope, } | { "type": "entries", as_of: TxLogId, entries: Array<Entry>, } | { "type": "conversation_count", count: number, } | { "type": "home", buckets: Array<HomeBucket>, 
/**
 * How many items of each bucket home shows, of a window of as
 * many, or of [`BADGED_WINDOW`] for an `alert` or `count` bucket:
 * the server keeps those listed (SPEC §5.7).
 */
limit: number, notifications: Notifications, 
/**
 * Of each urgency that some bucket notifies with, the query of
 * its buckets (as `buckets` has them, joined by `OR`), whose
 * unseen messages notify (SPEC §12.16).
 */
notifying: Array<Notifying>, } | { "type": "items", as_of: TxLogId, 
/**
 * The most recently active first.
 */
items: Array<Item>, next: ItemPosition | null, 
/**
 * Of its conversations.
 */
scope: ListScope, 
/**
 * The rooms whose messages the query looked through, of which not
 * the whole history is stored (`Room::history`): it may not have
 * found all it would.
 */
partial_rooms: Array<RoomId>, } | { "type": "window", as_of: TxLogId, change: WindowChange<Item>, 
/**
 * Of its conversations.
 */
scope: ListScope, } | { "type": "unseen_window", as_of: TxLogId, change: WindowChange<Unseen>, } | { "type": "message", message: MessageContent, } | { "type": "drafts", as_of: TxLogId, drafts: Array<Draft>, } | { "type": "room_drafts", as_of: TxLogId, drafts: Array<RoomDraft>, } | { "type": "outbox", as_of: TxLogId, accounts: Array<AccountOutbox>, } | { "type": "rooms", as_of: TxLogId, accounts: Array<MatrixAccount>, rooms: Array<Room>, } | { "type": "timeline", as_of: TxLogId, room: RoomId, events: Array<RoomEvent>, 
/**
 * Whether there are earlier events than those listed.
 */
more_before: boolean, 
/**
 * The gaps just before the events listed, and after the last, if
 * it is the latest.
 */
gaps: Array<TimelineGap>, 
/**
 * Of a page that reaches the timeline's end (the latest, or one
 * after an event that is not full): the room's messages being
 * sent, sent and not yet synced back, or sent though cancelled,
 * which follow it. With the events, so that one synced back
 * shows in one place or the other, never both or neither.
 */
sends: Array<MatrixSend> | null, } | { "type": "room_events", as_of: TxLogId, room: RoomId, events: Array<RoomEvent>, } | { "type": "image_packs", room: RoomId, packs: Array<ImagePack>, } | { "type": "edits", as_of: TxLogId, room: RoomId, event: RoomEventId, edits: Array<RoomEvent>, } | { "type": "edit_text", as_of: TxLogId, room: RoomId, event: RoomEventId, text: string, } | { "type": "room_search", as_of: TxLogId, room: RoomId, events: Array<RoomEvent>, more: boolean, } | { "type": "url_preview", preview: UrlPreview | null, } | { "type": "pinned", as_of: TxLogId, room: RoomId, events: Array<RoomEvent>, } | { "type": "thread", as_of: TxLogId, room: RoomId, root: RoomEvent, replies: Array<RoomEvent>, 
/**
 * The thread's read marker (MSC3771), if set: its messages are
 * read up to it, or to the room's read marker, whichever is
 * later.
 */
read_up_to: ReadMarker | null, } | { "type": "receipts", room: RoomId, receipts: Array<MemberReceipt>, } | { "type": "matrix_room_joined", room_id: string, } | { "type": "room_alias_resolved", room_id: string, } | { "type": "members", room: RoomId, members: Array<MemberInfo>, powers: RoomPowers, } | { "type": "todos", as_of: TxLogId, todos: Array<Todo>, } | { "type": "events", as_of: TxLogId, events: Array<CalendarEvent>, 
/**
 * The time zones configured to show the hours in too.
 */
time_zones: Array<TimeZone>, } | { "type": "event", as_of: TxLogId, details: EventDetails, } | { "type": "history", as_of: TxLogId, entries: Array<HistoryEntry>, 
/**
 * Whether there are earlier ones than those listed.
 */
more: boolean, };

export type ServerError = { code: ErrorCode, message: string, };

/**
 * A bucket of the home view, as configured.
 */
export type HomeBucket = { name: string, 
/**
 * What it lists, of names no kind has as false
 * ([`UnknownNames::False`]): its query, less what earlier buckets
 * list.
 */
query: string, 
/**
 * How it shows on the icon and in the nav (SPEC §12.14), and so
 * on rows of mail elsewhere. An `alert` or `count` bucket has a
 * [`BADGED_WINDOW`]-item window.
 */
badge: Badge | null, };

/**
 * How a home bucket shows on the app's icon and in the nav (SPEC
 * §12.14), and so how what comes into it notifies (SPEC §12.16).
 */
export type Badge = "alert" | "count" | "dot";

/**
 * How a notification calls for the user (SPEC §12.16).
 */
export type Urgency = "interrupting" | "quiet";

/**
 * What the badged home buckets hold: the marks of the nav's places.
 */
export type Badges = { marks: Marks, };

/**
 * Of each place of the nav that has a mark (SPEC §12.14), the mark:
 * those without are not listed. Folded places' are the client's.
 */
export type Marks = { 
/**
 * The icon's.
 */
home: Mark, labels: Array<[LabelId, Mark]>, 
/**
 * Of each mail account's All Mail.
 */
accounts: Array<[string, Mark]>, rooms: Array<[RoomId, Mark]>, todos: Mark, calendar: Mark, };

/**
 * A place of the nav, where items are (SPEC §12.14).
 */
export type Place = { "kind": "home" } | { "kind": "inboxes" } | { "kind": "label", label: LabelId, } | { "kind": "account", account: string, } | { "kind": "room", room: RoomId, } | { "kind": "todos" } | { "kind": "calendar" };

/**
 * Of the badged buckets' items in a place: how many of those of `alert`
 * buckets, and of `count` buckets (a room by its messages that notify,
 * or 1), and whether any of a `dot` bucket's is.
 */
export type Mark = { alert: number, count: number, dot: boolean, };

/**
 * An item of a list of every kind (SPEC §8.7).
 */
export type Item = { "kind": "mail", conversation: Conversation, } | { "kind": "room", room: Room, hits: RoomHits | null, } | { "kind": "todo", todo: Todo, } | { "kind": "event", event: CalendarEvent, };

/**
 * The kinds of item, in the order items as recently active are listed.
 */
export type ItemKind = "mail" | "room" | "todo" | "event";

/**
 * Where an item is in a list of every kind, which runs from the most
 * recently active: by when it was last active (ms since the epoch: when
 * a conversation's latest entry came, a room's latest hit or event, a
 * to-do or event last changed), then by kind, then by id, the greatest
 * first (a conversation's being its latest entry's). Ordered as listed.
 */
export type ItemPosition = { at: number, kind: ItemKind, id: number, };

/**
 * What identifies an item of a list while it changes ([`Item::key`]).
 */
export type ItemKey = string;

/**
 * The client's name for a subscription (SPEC §5.7).
 */
export type SubscriptionId = number;

/**
 * What a query's names of labels, tags or accounts that no kind has
 * mean.
 */
export type UnknownNames = "invalid" | "false";

/**
 * What changed of a subscription's window (SPEC §5.7): applied to what
 * the client has of it, it gives what the window has now, in their
 * order, `position`'s. Of items, or of the unseen (`Of`).
 */
export type WindowChange<T> = { 
/**
 * Those new to the window, or changed (moved, too).
 */
upserted: Array<Listed<T>>, 
/**
 * Those gone from it.
 */
removed: Array<ItemKey>, 
/**
 * Whether the query matches more than the window has.
 */
more: boolean, 
/**
 * As `Items`' (`ListItems`): the rooms whose messages the query
 * looked through, of which not the whole history is stored.
 */
partial_rooms: Array<RoomId>, };

/**
 * An item, or a message unseen, as a window lists it.
 */
export type Listed<T> = { key: ItemKey, position: ItemPosition, item: T, };

/**
 * A room's messages a query matches (SPEC §8.7).
 */
export type RoomHits = { count: number, 
/**
 * The latest, by the room's timeline.
 */
latest: RoomEvent, };

/**
 * How notifications are configured (SPEC §3.2, §12.16).
 */
export type Notifications = { 
/**
 * How many of each urgency stand at once: its window's limit.
 */
limit: number, 
/**
 * How long without the user's input a place shown is no longer
 * attended (SPEC §12.15).
 */
idle_minutes: number, };

/**
 * What notifies of an urgency: the unseen messages of `query`.
 */
export type Notifying = { urgency: Urgency, query: string, };

/**
 * What a window lists (SPEC §5.7).
 */
export type Of = "items" | "unseen";

/**
 * A message unseen (SPEC §5.7, §12.15), as a notification shows it.
 */
export type Unseen = { "kind": "mail", conversation: ItemKey, entry: Entry, } | { "kind": "message", room: RoomId, name: string, 
/**
 * Its room's notification sound (`Room::sound`), if any, as a notification plays it.
 */
sound: string | null, event: RoomEvent, } | { "kind": "invite", room: RoomId, name: string, invitation: Invitation, };

/**
 * An invitation to a room (SPEC §9.5): of the stripped `m.room.member`
 * event of the account that sync gives, which has no id of its own, nor
 * time.
 */
export type Invitation = { id: InvitationId, 
/**
 * Who invited the account, by Matrix id.
 */
inviter: string, inviter_name: string | null, 
/**
 * When it was stored, ms since the Unix epoch.
 */
stored_at: number, };

/**
 * An invitation to a room, as uplink numbers it: in the order stored.
 */
export type InvitationId = number;

export type ErrorCode = "not_found" | "not_undoable" | "already_undone" | "conflict" | "invalid" | "internal";

export type LogEntry = { id: TxLogId, 
/**
 * Milliseconds since the Unix epoch.
 */
ts: number, source: Source, description: string, op_type: string, 
/**
 * Set if this entry is the undo of entry `undoes`, which is thereby
 * undone.
 */
undoes: TxLogId | null, 
/**
 * What the entry changed, for clients to apply to their state.
 */
events: Array<ServerEvent>, 
/**
 * Whether a view dispatched it by being shown, not by the user's
 * hand (SPEC §12.15): `z` passes over it.
 */
shown: boolean, };

/**
 * Which entries a list's conversations are made of (SPEC §4): those
 * with one of the labels, in a list of Trash or Spam; else those with
 * none of them, Trash and Spam (none at all with `in:anywhere`).
 */
export type ListScope = { "type": "within", labels: Array<LabelId>, } | { "type": "except", labels: Array<LabelId>, };

/**
 * Conversations to act on (SPEC §12.8).
 */
export type ConversationSet = { "type": "listed", conversations: Array<Array<EntryId>>, } | { "type": "matching", query: string, };

/**
 * What is done to conversations, as Gmail's actions do (SPEC §12.8): to
 * each of their entries, but for marking unread and starring, which
 * take the latest.
 */
export type ConversationAction = { "type": "archive" } | { "type": "trash" } | { "type": "spam", spam: boolean, } | { "type": "read", read: boolean, } | { "type": "star", star: boolean, } | { "type": "important", important: boolean, } | { "type": "label", label: LabelId, add: boolean, } | { "type": "move", from: LabelId, to: LabelId, };

/**
 * A user's op as the history lists it.
 */
export type HistoryEntry = { entry: LogEntry, 
/**
 * The entry that undid it, if it was undone.
 */
undone_by: TxLogId | null, };

export type Source = { "type": "user" } | { "type": "account", id: string, };

/**
 * A change to state that clients mirror (SPEC §5.4). Events carry ids
 * rather than content, since they are stored in the log; clients query
 * what they display.
 */
export type ServerEvent = { "type": "entries_added" } & EntriesAdded | { "type": "entries_removed" } & EntriesRemoved | { "type": "labels_changed" } & LabelsChanged | { "type": "label_list_changed" } & LabelListChanged | { "type": "account_changed" } & AccountChanged | { "type": "image_rule_changed" } & ImageRuleChanged | { "type": "draft_edited" } & DraftEdited | { "type": "draft_format_changed" } & DraftFormatChanged | { "type": "drafts_changed" } & DraftsChanged | { "type": "outbox_changed" } & OutboxChanged | { "type": "rooms_changed" } & RoomsChanged | { "type": "timeline_added" } & TimelineAdded | { "type": "timeline_filled" } & TimelineFilled | { "type": "timeline_changed" } & TimelineChanged | { "type": "matrix_sends_changed" } & MatrixSendsChanged | { "type": "room_draft_edited" } & RoomDraftEdited | { "type": "room_drafts_changed" } & RoomDraftsChanged | { "type": "todos_changed" } & TodosChanged | { "type": "calendar_changed" } & CalendarChanged | { "type": "seen_changed" };

export type MessageId = number;

export type EntryId = number;

export type LabelId = number;

export type Account = { id: string, address: string, 
/**
 * The addresses its mail is sent from, and that are the user's in its
 * mail (SPEC §3.2): `address` first, the default.
 */
identities: Array<Identity>, compose_format: DraftFormat, provider: MailProvider, 
/**
 * Whether the first full sync has completed.
 */
synced: boolean, 
/**
 * Until then, how far it has got, if the provider says how far it
 * goes.
 */
listing: ListingProgress | null, 
/**
 * Why its changes are not told as they happen (SPEC §8.14), while
 * they are not: the provider's watch is failing, so its mail is only
 * polled.
 */
watch_failing: Failing | null, labels: Array<Label>, };

/**
 * An address a mail account sends from (SPEC §3.2): one, or any at a
 * domain; with the name mail from it is sent under.
 */
export type Identity = { address: string, name: string | null, } | { domain: string, name: string | null, };

/**
 * Who keeps a mail account.
 */
export type MailProvider = "gmail" | "m365" | "imap" | "pop3" | "jmap";

export type Label = { id: LabelId, 
/**
 * The provider's id, e.g. `INBOX` or `Label_12`.
 */
external_id: string, name: string, 
/**
 * Defined by the provider rather than the user.
 */
system: boolean, kind: LabelKind, 
/**
 * Conversations with an entry carrying the label (as desired).
 */
total: number, 
/**
 * Of those, the ones with an entry carrying it and `UNREAD` too.
 */
unread: number, };

/**
 * What a label says of the entries with it (SPEC §6.6): where they are,
 * or something else of them.
 */
export type LabelKind = "tag" | "mailbox" | "folder";

/**
 * An entry as shown in a message list.
 */
export type Entry = { id: EntryId, account: string, message: MessageId, thread_id: string | null, 
/**
 * When the account received it, ms since the Unix epoch.
 */
received_at: number, subject: string | null, from_addr: string | null, from_name: string | null, snippet: string, 
/**
 * Whether it has attachments other than images its HTML body shows.
 */
has_attachments: boolean, 
/**
 * Labels as desired, i.e. including changes not yet pushed.
 */
labels: Array<LabelId>, };

/**
 * A conversation as a list shows it: the entries of one account's
 * thread (Gmail's `threadId`, Microsoft 365's `conversationId`), or an
 * entry without one by itself, as far as the list's scope goes: the
 * entries in Trash, in a list of Trash; else those not in Trash or Spam.
 */
export type Conversation = { 
/**
 * Its newest entry: the row shows it, and the list is ordered by it.
 */
latest: Entry, 
/**
 * Its other entries, oldest first.
 */
earlier: Array<Member>, 
/**
 * Who sent its entries, each once, in the order they first did.
 */
senders: Array<Sender>, 
/**
 * Whether any of its entries has attachments.
 */
has_attachments: boolean, };

export type ListingProgress = { 
/**
 * Messages stored.
 */
stored: number, 
/**
 * Messages the mailbox held as the listing began, Spam and Trash
 * included, as the listing does.
 */
total: number, };

/**
 * An entry of a conversation other than its latest.
 */
export type Member = { id: EntryId, message: MessageId, 
/**
 * Labels as desired.
 */
labels: Array<LabelId>, };

export type Sender = { name: string | null, addr: string | null, };

/**
 * Where a page of a message list ends: its last conversation's latest
 * entry. Lists run newest first.
 */
export type ListPosition = { received_at: number, entry: EntryId, };

export type MessageContent = { id: MessageId, message_id: string, subject: string | null, from_addr: string | null, from_name: string | null, to_addrs: Array<string>, cc_addrs: Array<string>, 
/**
 * The addresses it was sent to as the user's mail server says, the
 * envelope's before forwarding rewrote it (`X-Original-To:`), and as
 * mail servers delivered it (`Delivered-To:`, latest first): what a
 * response is from (SPEC §8.5).
 */
original_to: Array<string>, delivered_to: Array<string>, 
/**
 * The `Date:` header, unix seconds.
 */
date_sent: number | null, 
/**
 * The body as text, selected as in SPEC §8.9.
 */
body_text: string, 
/**
 * The HTML body, sanitized, if the message has one. It may refer to
 * remote resources, which clients should not load unasked.
 */
body_html: string | null, 
/**
 * The hosts of its remote images, by name, and how many each has: but
 * likely tracking pixels (tiny or hidden `<img>`s), which never load,
 * and are only counted.
 */
remote_images: Array<RemoteHost>, tracking_pixels: number, 
/**
 * The user's rules that have some of its remote images shown
 * unasked (`AlwaysShowImages`).
 */
image_rules: Array<ImageRule>, attachments: Array<Attachment>, };

/**
 * A part of a message other than its body. Its content is had over HTTP:
 * `/api/messages/{message}/attachments/{index}`.
 */
export type Attachment = { index: number, 
/**
 * The file name the message gives it, if any.
 */
name: string | null, 
/**
 * `type/subtype`.
 */
mime: string, 
/**
 * Decoded, in bytes.
 */
size: number, 
/**
 * An image the HTML body shows, rather than a file attached.
 */
inline: boolean, };

export type EntriesAdded = { entries: Array<EntryId>, };

export type EntriesRemoved = { entries: Array<EntryId>, 
/**
 * The keys of the conversations they were of, as their items are
 * keyed: gone, or of the entries `remaining`.
 */
conversations: Array<string>, 
/**
 * An entry of each of those conversations that holds others still.
 */
remaining: Array<EntryId>, };

export type LabelsChanged = { changes: Array<LabelState>, };

/**
 * An entry's membership of a label after a change.
 */
export type LabelState = { entry: EntryId, label: LabelId, desired: boolean, observed: boolean, };

/**
 * An account's labels were created, renamed or deleted.
 */
export type LabelListChanged = { account: string, };

/**
 * What `ListAccounts` tells of an account changed, other than its mail
 * and labels: whether it is watched (SPEC §8.14).
 */
export type AccountChanged = { account: string, };

/**
 * A host a message's remote images are at, as its HTML body has them
 * fetched: `/api/remote-image/<host>?url=…`.
 */
export type RemoteHost = { host: string, images: number, };

/**
 * What has the user's mail's remote images shown unasked (SPEC §8.9):
 * all of a sender's, or those at a host, whoever's. Lowercased.
 */
export type ImageRule = { "type": "sender", address: string, } | { "type": "domain", domain: string, } | { "type": "host", host: string, };

/**
 * Whether the user has the rule, now.
 */
export type ImageRuleChanged = { rule: ImageRule, always: boolean, };

/**
 * Chosen by the client creating the draft (a UUID), so that it can be
 * edited before the server has answered.
 */
export type DraftId = string;

export type OutboxId = number;

export type DraftFormat = "html" | "plain";

export type DraftContent = { 
/**
 * The address it is sent from, as typed: one of the account's
 * identities (SPEC §3.2), or empty for the account's own address.
 */
from: string, 
/**
 * Address lists as typed, e.g. `Bob <bob@example.com>, carol@example.com`.
 */
to: string, cc: string, bcc: string, subject: string, format: DraftFormat, 
/**
 * The body as produced by the editor, in `format`.
 */
body: string, };

/**
 * A file uploaded to be attached (`POST /api/blobs`, SPEC §7.4): the
 * lowercase hex SHA-256 of its content.
 */
export type BlobId = string;

/**
 * The answer to `POST /api/blobs`.
 */
export type UploadedBlob = { blob: BlobId, 
/**
 * In bytes.
 */
size: number, };

/**
 * A browser signed in (SPEC §13.1), as `GET /api/sessions` lists it.
 */
export type BrowserSession = { 
/**
 * What it is revoked by.
 */
id: number, 
/**
 * The browser's `User-Agent` at login.
 */
user_agent: string, 
/**
 * The address it logged in from: a proxy's, behind one.
 */
address: string, 
/**
 * When it logged in, in milliseconds since the epoch.
 */
created_at: number, 
/**
 * When it was last used, within an hour.
 */
last_seen_at: number, 
/**
 * Whether it is the asking request's.
 */
current: boolean, };

export type DraftAttachmentId = number;

/**
 * A file attached to a draft.
 */
export type DraftAttachment = { id: DraftAttachmentId, blob: BlobId, 
/**
 * The file name it is sent with.
 */
name: string, mime: string, 
/**
 * In bytes.
 */
size: number, };

export type Draft = { id: DraftId, 
/**
 * The account it is sent from.
 */
account: string, 
/**
 * Number of edits applied since creation.
 */
revision: number, 
/**
 * Revision of the last format change, or zero.
 */
format_revision: number, content: DraftContent, 
/**
 * In the order attached. Not part of `content`: attaching and
 * detaching are ops of their own, and leave the revision as it is.
 */
attachments: Array<DraftAttachment>, 
/**
 * The message this replies to.
 */
in_reply_to: MessageId | null, 
/**
 * Ms since the Unix epoch.
 */
updated_at: number, };

export type DraftField = "from" | "to" | "cc" | "bcc" | "subject" | "body";

/**
 * Replaces `delete` at `offset` of a text with `insert` (SPEC §7.2).
 */
export type Splice = { 
/**
 * In UTF-16 code units.
 */
offset: number, delete: string, insert: string, };

/**
 * Where a mail being sent is (SPEC §6.7).
 */
export type SendState = "queued" | "sending" | "unknown" | "sent" | "refused";

/**
 * A mail being sent, or sent and not yet synced back, or sent though no
 * longer wanted (needing a decision).
 */
export type OutboxItem = { id: OutboxId, account: string, draft: Draft, state: SendState, 
/**
 * Whether it is to be sent: `false` once cancelled while it could no
 * longer be taken back for sure. Sent, it needs a decision: keeping
 * it sent.
 */
wanted: boolean, error: string | null, 
/**
 * When it is sent, ms since the Unix epoch.
 */
not_before: number, };

/**
 * What of an account is not yet reconciled with its provider (SPEC §6.6).
 */
export type AccountOutbox = { account: string, 
/**
 * Why its changes are not reaching the provider, while they are not.
 */
failing: Failing | null, pending: Pending, };

/**
 * What is pending, by the kind of account.
 */
export type Pending = { "kind": "mail", 
/**
 * Label changes pending, by the op that made them, newest first.
 */
changes: Array<PendingChanges>, 
/**
 * Mail being sent, sent and not yet synced back, or sent though
 * cancelled.
 */
sends: Array<OutboxItem>, } | { "kind": "matrix", 
/**
 * Messages being sent, sent and not yet synced back, or sent
 * though cancelled.
 */
sends: Array<MatrixSend>, 
/**
 * Rooms being joined or left, by the op that asked, newest first.
 */
memberships: Array<PendingMembership>, 
/**
 * Spaces being reordered, by the op that asked, newest first.
 */
space_orders: Array<PendingSpaceOrders>, 
/**
 * Rooms being tagged or untagged, by the op that asked, newest
 * first.
 */
room_tags: Array<PendingRoomTags>, 
/**
 * Events being pinned or unpinned, by the op that asked, newest
 * first.
 */
pins: Array<PendingPins>, 
/**
 * Threads being followed or unfollowed, by the op that asked,
 * newest first.
 */
follows: Array<PendingFollows>, 
/**
 * Rooms read past their latest read receipt.
 */
receipts: Array<RoomId>, } | { "kind": "calendar", 
/**
 * Meeting requests being answered, newest first.
 */
responses: Array<PendingResponse>, 
/**
 * Events being created, changed or deleted, newest first.
 */
changes: Array<PendingEventChange>, };

export type Failing = { error: string, 
/**
 * Ms since the Unix epoch.
 */
since: number, };

/**
 * The label changes of one op not yet in effect at the provider.
 */
export type PendingChanges = { 
/**
 * The op, with what it did and when; `None` for changes made before
 * ops were recorded with them.
 */
op: PendingOp | null, 
/**
 * The messages with changes still to push.
 */
entries: number, 
/**
 * Of those, the ones the provider refused, by its reason.
 */
refused: Array<Refusal>, };

export type PendingOp = { id: TxLogId, description: string, 
/**
 * Ms since the Unix epoch.
 */
ts: number, };

export type Refusal = { reason: string, entries: number, };

/**
 * A draft's `field` changed by `splice`, making its revision `revision`.
 */
export type DraftEdited = { draft: DraftId, revision: number, field: DraftField, splice: Splice, };

/**
 * A draft's format and body changed together.
 */
export type DraftFormatChanged = { draft: DraftId, revision: number, format: DraftFormat, body: string, };

/**
 * Drafts were created or deleted.
 */
export type DraftsChanged = { drafts: Array<DraftId>, };

/**
 * Something not yet reconciled in these accounts was added, changed
 * state or went (SPEC §6.6).
 */
export type OutboxChanged = { accounts: Array<string>, };

/**
 * A room of one account, as uplink numbers it.
 */
export type RoomId = number;

/**
 * A timeline event, as uplink numbers it: in the order sync delivered
 * events, so also the timeline's order.
 */
export type RoomEventId = number;

export type MatrixSendId = number;

export type MatrixAccount = { id: string, mxid: string, 
/**
 * Whether the first sync has completed.
 */
synced: boolean, 
/**
 * Whether its homeserver keeps whom follows which threads (MSC4306
 * thread subscriptions), as it last synced: threads can be followed.
 */
follows: boolean, };

export type Membership = "joined" | "invited" | "left";

/**
 * Joining a room one is invited to, or leaving (or declining) one.
 */
export type MembershipChange = "join" | "leave";

export type Room = { id: RoomId, account: string, 
/**
 * The Matrix room id, `!opaque:server`.
 */
room_id: string, name: string, encrypted: boolean, membership: Membership, 
/**
 * Messages from others after the read marker (counting those that
 * could not be decrypted), counted up to [`ROOM_UNREAD_COUNTED`]:
 * that many is at least as many.
 */
unread: number, 
/**
 * Of those, of the main timeline and threads, how many notify,
 * by the account's push rules (SPEC §9.2).
 */
notifying: number, 
/**
 * The events pinned, in the order pinned (Matrix event ids).
 */
pinned: Array<string>, 
/**
 * Whether the account may pin and unpin events.
 */
may_pin: boolean, 
/**
 * The latest event's time, ms since the Unix epoch.
 */
last_event_ts: number | null, 
/**
 * The latest event the room's main timeline lists: reading the room
 * marks it read up to that.
 */
latest: RoomEventId | null, read_up_to: ReadMarker | null, 
/**
 * Where catching up has got to (`m.fully_read`, SPEC §12.15).
 */
fully_read: ReadMarker | null, 
/**
 * Messages from others after it that mention the account: they are
 * unread however the read marker moved (`is:mention is:new`).
 */
mentions: number, 
/**
 * What calls for the user (its newest unread notifying message or new
 * mention), else its latest message of the main timeline or of a
 * followed thread, as lists of rooms show it (SPEC §12.13).
 */
preview: RoomPreview | null, 
/**
 * A change the user asked for that has yet to take effect.
 */
pending: MembershipChange | null, 
/**
 * Why the homeserver refused the last change asked for.
 */
membership_error: string | null, 
/**
 * Whether the room is a space.
 */
space: boolean, 
/**
 * Whether it is a direct chat, by the account's `m.direct` as the
 * room was last synced.
 */
direct: boolean, 
/**
 * `mxc://server/media`: the room's avatar, or of a direct chat without
 * one, the other user's. Served at
 * `/api/rooms/{id}/avatar/{server}/{media}`.
 */
avatar: string | null, 
/**
 * Of a bridged room, its network, if the bridge gives it an icon.
 */
bridge: Bridge | null, 
/**
 * Of a space, the Matrix ids of the rooms it lists, joined or not, in
 * the space's order.
 */
children: Array<string>, 
/**
 * `m.room.topic`, if set and not empty.
 */
topic: string | null, 
/**
 * Its address (`m.room.canonical_alias`), if it has one.
 */
alias: string | null, 
/**
 * How many members have joined, as the homeserver counts them.
 */
joined_members: number, 
/**
 * Of a space, where the user puts it among the top-level spaces
 * (MSC3230): its `order`, as asked for if being changed.
 */
space_order: string | null, 
/**
 * `mxc://server/media`: the room's notification sound as Element sets it
 * (SPEC §9.5). Served at `/api/rooms/{id}/sound/{server}/{media}`.
 */
sound: string | null, 
/**
 * Its tags (`m.tag`: `m.favourite`, `m.lowpriority`, the user's own
 * `u.*`), as asked for if being changed, in order.
 */
tags: Array<string>, 
/**
 * How much of its history is stored, which is what search finds
 * (SPEC §9.2).
 */
history: RoomHistory, };

export type Encryption = "none" | "decrypted" | "undecryptable";

export type RoomEvent = { id: RoomEventId, 
/**
 * Where it is in the timeline, which is in this order: events
 * fetched later may be earlier (SPEC §9.2).
 */
pos: number, 
/**
 * The Matrix event id, `$opaque`.
 */
event_id: string, sender: string, sender_name: string | null, 
/**
 * `origin_server_ts`, ms since the Unix epoch.
 */
ts: number, 
/**
 * The event type, e.g. `m.room.message`.
 */
kind: string, 
/**
 * Of `m.room.message`: `m.text`, `m.notice`, `m.image`, ….
 */
msgtype: string | null, 
/**
 * Of `m.room.message`: the plain-text body.
 */
body: string | null, 
/**
 * The event as JSON, decrypted if it could be: what clients show of
 * it beyond the fields here (media, state), and its source.
 */
raw: string, encryption: Encryption, 
/**
 * Whether the event is redacted: `raw` is as redacted, with
 * `unsigned.redacted_because`.
 */
redacted: boolean, 
/**
 * Of a message, its latest edit by its sender.
 */
edit: EventEdit | null, 
/**
 * The reactions to it, by key, in the order first reacted with.
 */
reactions: Array<Reaction>, 
/**
 * Of a reply (`m.in_reply_to`), the event it answers, if stored.
 */
replied: RepliedEvent | null, 
/**
 * Of a message with an HTML `formatted_body`, that, sanitized
 * (SPEC §9.2).
 */
html: string | null, 
/**
 * Of the root of a thread, the thread summed up.
 */
thread: ThreadSummary | null, 
/**
 * Of a message of a thread whose root is stored, the root: the
 * thread lists it, not the main timeline.
 */
thread_root: RoomEventId | null, 
/**
 * Whether the account's push rules highlight it: it mentions the
 * account (by `m.mentions`, its name or `@room`) or a keyword.
 */
highlight: boolean, 
/**
 * Whether the account follows the thread it is the root of, or would
 * be (SPEC §9.2), as asked for if being changed.
 */
followed: boolean, };

/**
 * An edit (`m.replace`) of a message.
 */
export type EventEdit = { event_id: string, 
/**
 * Ms since the Unix epoch.
 */
ts: number, 
/**
 * The message's content as edited (`m.new_content`), as JSON.
 */
content: string, 
/**
 * Its HTML `formatted_body`, if it has one, sanitized (SPEC §9.2).
 */
html: string | null, };

export type Reaction = { 
/**
 * What is reacted with: usually an emoji, or an image's `mxc:` URI
 * (MSC4027, a custom reaction), served as media the event names
 * (SPEC §9.8).
 */
key: string, 
/**
 * The image's name, as `:shortcode:`: the first its reactions give
 * (MSC4027's `com.beeper.reaction.shortcode`).
 */
shortcode: string | null, 
/**
 * Each sender once, in the order they reacted.
 */
senders: Array<Reactor>, };

export type Reactor = { sender: string, sender_name: string | null, 
/**
 * The reaction's event: redacting it takes the reaction back.
 */
event_id: string, };

/**
 * An image pack (MSC2545) a room offers to react with (SPEC §9.9).
 */
export type ImagePack = { 
/**
 * Its `display_name`, else its room's name; `None` of the account's
 * own, unnamed.
 */
name: string | null, 
/**
 * Its images usable as emoji, by shortcode.
 */
images: Array<PackImage>, };

/**
 * An image of a pack: served by `/api/rooms/{room}/emotes/{server}/{media}`.
 */
export type PackImage = { 
/**
 * What it is named by, without colons.
 */
shortcode: string, 
/**
 * Its `mxc:` URI.
 */
url: string, 
/**
 * What it shows, in words.
 */
body: string | null, };

/**
 * The event a reply answers, as the reply shows it.
 */
export type RepliedEvent = { id: RoomEventId, event_id: string, sender: string, sender_name: string | null, kind: string, 
/**
 * As last edited.
 */
msgtype: string | null, 
/**
 * As last edited.
 */
body: string | null, redacted: boolean, };

/**
 * A thread, as its root shows it (SPEC §9.2).
 */
export type ThreadSummary = { 
/**
 * How many messages it has, but the root.
 */
replies: number, latest: RepliedEvent, };

/**
 * What a linked page says of itself (OpenGraph), as the homeserver
 * previews it (SPEC §9.8).
 */
export type UrlPreview = { title: string | null, description: string | null, site_name: string | null, 
/**
 * The page's image, as the homeserver uploaded it: shown by
 * `/api/rooms/{room}/events/{event}/preview/{server}/{media}?url=`.
 */
image: string | null, image_width: number | null, image_height: number | null, };

/**
 * Which part of a room's timeline to list.
 */
export type TimelinePage = { "type": "latest" } | { "type": "before", event: RoomEventId, } | { "type": "after", event: RoomEventId, };

/**
 * Where a Matrix message being sent is (SPEC §9.3). Never unknown: the
 * homeserver deduplicates the transaction id, so it is sent again.
 */
export type MatrixSendState = "queued" | "sending" | "sent" | "refused" | "taking_back";

/**
 * What a send sends to a room (SPEC §9.3). Events it is of are named
 * by their Matrix ids, which the homeserver knows them by.
 */
export type MatrixContent = { "type": "text", body: string, format: TextFormat, 
/**
 * `m.emote` (`/me`) rather than `m.text`.
 */
emote: boolean, 
/**
 * The event it replies to.
 */
reply_to: string | null, 
/**
 * The account's own message it edits (`m.replace`).
 */
replaces: string | null, 
/**
 * The root of the thread it is of (`m.thread`); then it replies
 * to the thread's root or one of its messages, if to any.
 */
thread: string | null, } | { "type": "reaction", event: string, key: string, shortcode: string | null, } | { "type": "redaction", event: string, } | { "type": "file", blob: BlobId, name: string, mime: string, reply_to: string | null, caption: FileCaption | null, thread: string | null, } | { "type": "name", name: string, } | { "type": "topic", topic: string, } | { "type": "member", user: string, action: MemberAction, reason: string | null, };

export type FileCaption = { body: string, format: TextFormat, };

/**
 * A message being sent, sent and not yet synced back, or sent though
 * cancelled (being taken back, or needing a decision).
 */
export type MatrixSend = { id: MatrixSendId, room: RoomId, content: MatrixContent, state: MatrixSendState, 
/**
 * Whether it is to be sent: `false` once cancelled while being
 * sent, or after.
 */
wanted: boolean, 
/**
 * Whether, sent, cancelling it takes it back: see
 * [`MatrixContent::retractable`].
 */
retractable: boolean, error: string | null, 
/**
 * Ms since the Unix epoch.
 */
queued_at: number, };

/**
 * A room being joined or left (SPEC §9.7).
 */
export type PendingMembership = { room: RoomId, change: MembershipChange, 
/**
 * The op that asked for it: undoing it keeps the room as it is.
 */
op: PendingOp, 
/**
 * Why the homeserver refused it: it needs a decision, which undoing
 * the op makes.
 */
refused: string | null, };

/**
 * A change to a space's order among the top-level spaces (MSC3230):
 * from `from`, as it is, to `to`; `None` is no order, which puts the
 * space after those with one.
 */
export type SpaceOrderChange = { space: RoomId, from: string | null, to: string | null, };

/**
 * Spaces being reordered by one op.
 */
export type PendingSpaceOrders = { 
/**
 * The op that asked: undoing it puts the spaces back.
 */
op: PendingOp, 
/**
 * The spaces whose order is yet to reach the homeserver.
 */
spaces: Array<RoomId>, 
/**
 * Why the homeserver refused one, if it did: it needs a decision,
 * which undoing the op makes.
 */
refused: string | null, };

/**
 * A room tagged, or untagged.
 */
export type RoomTagChange = { room: RoomId, tag: string, desired: boolean, };

/**
 * Rooms being tagged or untagged by one op.
 */
export type PendingRoomTags = { 
/**
 * The op that asked: undoing it puts the tags back.
 */
op: PendingOp, 
/**
 * The changes yet to reach the homeserver.
 */
changes: Array<RoomTagChange>, 
/**
 * Why the homeserver refused one, if it did: it needs a decision,
 * which undoing the op makes.
 */
refused: string | null, };

/**
 * A room's event pinned, or unpinned (`m.room.pinned_events`).
 */
export type PinChange = { room: RoomId, 
/**
 * The event's Matrix id.
 */
event: string, pinned: boolean, };

/**
 * Events being pinned or unpinned by one op.
 */
export type PendingPins = { 
/**
 * The op that asked: undoing it puts the pins back.
 */
op: PendingOp, 
/**
 * The changes yet to reach the homeserver.
 */
changes: Array<PinChange>, 
/**
 * Why the homeserver refused one, if it did: it needs a decision,
 * which undoing the op makes.
 */
refused: string | null, };

/**
 * A thread followed, or unfollowed (MSC4306 thread subscriptions).
 */
export type FollowChange = { room: RoomId, 
/**
 * The Matrix id of the thread's root.
 */
root: string, followed: boolean, };

/**
 * Threads being followed or unfollowed by one op.
 */
export type PendingFollows = { 
/**
 * The op that asked: undoing it puts the follows back.
 */
op: PendingOp, 
/**
 * The changes yet to reach the homeserver.
 */
changes: Array<FollowChange>, 
/**
 * Why the homeserver refused one, if it did: it needs a decision,
 * which undoing the op makes.
 */
refused: string | null, };

/**
 * Rooms appeared, or their name, membership, avatar, children, unread
 * count or read marker changed.
 */
export type RoomsChanged = { rooms: Array<RoomId>, };

/**
 * Events were added to the end of a room's timeline.
 */
export type TimelineAdded = { room: RoomId, events: Array<RoomEventId>, };

/**
 * What these events of the room show changed: they were edited,
 * reacted to or redacted, or the event they reply to was.
 */
export type TimelineChanged = { room: RoomId, events: Array<RoomEventId>, };

/**
 * Messages being sent to these rooms were added, changed state or went.
 */
export type MatrixSendsChanged = { rooms: Array<RoomId>, };

/**
 * Where a message is written (SPEC §7.6): a room's box, or that of
 * one of its threads.
 */
export type RoomBox = { room: RoomId, 
/**
 * The thread's root; `None` for the room's box.
 */
thread: RoomEventId | null, };

/**
 * What is being written in a box (SPEC §7.6). A box never written to
 * has none: it is empty, at revision 0.
 */
export type RoomDraft = { at: RoomBox, 
/**
 * Number of edits applied to the text.
 */
revision: number, 
/**
 * As typed: Markdown, or a command.
 */
text: string, 
/**
 * The message it replies to, as the timeline lists it.
 */
reply_to: RoomEvent | null, 
/**
 * The files to send from this box, in the order attached. Attaching
 * and detaching leave the text revision as it is.
 */
attachments: Array<DraftAttachment>, };

/**
 * A box's text changed by `splice`, making its revision `revision`.
 */
export type RoomDraftEdited = { at: RoomBox, revision: number, splice: Splice, };

/**
 * What these rooms' boxes reply to, or their files, changed.
 */
export type RoomDraftsChanged = { rooms: Array<RoomId>, };

export type TodoId = number;

export type Todo = { id: TodoId, title: string, notes: string, 
/**
 * A date, `YYYY-MM-DD`.
 */
due: string | null, 
/**
 * When it was done, ms since the Unix epoch; `None` while open.
 */
done_at: number | null, 
/**
 * The message it was flagged from, which is flagged while it is open.
 */
message: MessageId | null, 
/**
 * The room's message it was flagged from, likewise. Not of to-dos
 * logged before there were such.
 */
room_event: TodoRoomEvent | null, 
/**
 * Ms since the Unix epoch.
 */
created_at: number, 
/**
 * When it last changed, ms since the Unix epoch.
 */
updated_at: number, };

/**
 * A room's message a to-do was flagged from.
 */
export type TodoRoomEvent = { room: RoomId, event: RoomEventId, };

/**
 * A change to one of a to-do's fields.
 */
export type TodoEdit = { "field": "title", title: string, } | { "field": "notes", notes: string, } | { "field": "due", due: string | null, } | { "field": "done", done: boolean, };

/**
 * To-dos were added, removed or changed.
 */
export type TodosChanged = { todos: Array<TodoId>, };

export type EventId = number;

/**
 * An event as the calendar shows it: a single event, or one occurrence
 * of a series.
 */
export type CalendarEvent = { id: EventId, account: string, subject: string, location: string, 
/**
 * The start of the body, as text.
 */
preview: string, 
/**
 * Ms since the Unix epoch. An all-day event's start and end are UTC
 * midnights, of its first day and of the day after its last.
 */
start: number, end: number, all_day: boolean, 
/**
 * One occurrence of a series.
 */
recurring: boolean, 
/**
 * An occurrence of a series changed from what the series says.
 */
exception: boolean, 
/**
 * Cancelled by its organizer, but still on the calendar.
 */
cancelled: boolean, show_as: ShowAs, 
/**
 * The user's answer to it.
 */
response: EventResponse, 
/**
 * Where to join its online meeting.
 */
join_url: string | null, 
/**
 * How many minutes before its start the user is reminded of it, if
 * at all.
 */
reminder: number | null, 
/**
 * When it last changed, as its calendar says: ms since the epoch.
 */
modified: number, };

/**
 * How an event has the user's time shown to others (Graph `showAs`).
 */
export type ShowAs = "free" | "tentative" | "busy" | "oof" | "workingElsewhere" | "unknown";

/**
 * An answer to a meeting request (Graph `responseType`).
 */
export type EventResponse = "none" | "organizer" | "tentativelyAccepted" | "accepted" | "declined" | "notResponded";

/**
 * What a calendar shows of an event opened: all it has, as the provider
 * has it.
 */
export type EventDetails = { event: CalendarEvent, organizer: Person | null, attendees: Array<Attendee>, 
/**
 * The body, sanitized, if it is HTML. It may refer to remote images,
 * which clients should not load unasked, as of a message's.
 */
body_html: string | null, 
/**
 * The body, if it is text.
 */
body_text: string | null, remote_images: Array<RemoteHost>, 
/**
 * Where the provider's web app shows it.
 */
web_link: string | null, 
/**
 * What the user can edit of it, as shown, if it is the user's own (not
 * a meeting request, nor cancelled): its body as `body_html` has it.
 */
editable: EventFields | null, 
/**
 * Of an occurrence of the user's own series, the series', once the
 * calendar has it.
 */
series: EventFields | null, 
/**
 * The provider's JSON of it, indented; `None` while being created.
 */
raw: string | null, };

export type Person = { 
/**
 * The address, if it has no name.
 */
name: string, address: string | null, };

export type Attendee = { person: Person, kind: AttendeeKind, response: EventResponse, };

/**
 * Graph `attendeeType`.
 */
export type AttendeeKind = "required" | "optional" | "resource";

/**
 * A time zone the week's hours are also shown in (SPEC §10.2), beside
 * the browser's.
 */
export type TimeZone = { 
/**
 * What its column is headed.
 */
label: string, 
/**
 * Its IANA name, e.g. `Europe/Berlin`.
 */
zone: string, };

/**
 * A meeting request being answered (SPEC §10.3).
 */
export type PendingResponse = { event: EventId, subject: string, response: EventResponse, 
/**
 * The op that answered: undoing it takes the answer back.
 */
op: PendingOp, 
/**
 * Why the provider refused, if it did: it needs a decision, which
 * undoing the op makes.
 */
refused: string | null, };

/**
 * An event as the user makes it (SPEC §10.4): a single event, an
 * occurrence of a series, or a series.
 */
export type EventFields = { subject: string, location: string, 
/**
 * HTML, as a message's body is written.
 */
body: string, 
/**
 * Ms since the Unix epoch; of an all-day event, UTC midnights, of its
 * first day and of the day after its last. Of a series, its first
 * occurrence's.
 */
start: number, end: number, all_day: boolean, 
/**
 * Its attendees, as typed: comma-separated, each `addr` or
 * `Name <addr>`.
 */
required: string, optional: string, 
/**
 * It is a Teams meeting.
 */
online_meeting: boolean, 
/**
 * Minutes before its start the user is reminded of it, if at all.
 */
reminder: number | null, show_as: ShowAs, 
/**
 * How a series recurs; `None` of a single event or an occurrence.
 */
recurrence: Recurrence | null, };

/**
 * What an edit of an event changes: the fields the user edited.
 */
export type EventField = "subject" | "location" | "body" | "time" | "attendees" | "online_meeting" | "reminder" | "show_as" | "recurrence";

/**
 * How a series recurs, as Graph has it (`patternedRecurrence`): every
 * `interval` days, weeks, months or years, as `pattern` says which,
 * from its first occurrence until `until`.
 */
export type Recurrence = { pattern: RecurrencePattern, interval: number, until: RecurrenceEnd, };

export type RecurrencePattern = { "type": "daily" } | { "type": "weekly", days: Array<Weekday>, } | { "type": "absolute_monthly", day: number, } | { "type": "relative_monthly", index: WeekIndex, days: Array<Weekday>, } | { "type": "absolute_yearly", month: number, day: number, } | { "type": "relative_yearly", month: number, index: WeekIndex, days: Array<Weekday>, };

export type Weekday = "sunday" | "monday" | "tuesday" | "wednesday" | "thursday" | "friday" | "saturday";

/**
 * Which of the month's such days (Graph `weekIndex`).
 */
export type WeekIndex = "first" | "second" | "third" | "fourth" | "last";

export type RecurrenceEnd = { "type": "never" } | { "type": "on", date: string, } | { "type": "after", count: number, };

/**
 * An event being created, changed or deleted (SPEC §10.4).
 */
export type PendingEventChange = { 
/**
 * The event, of the series if the change is; `None` once it is gone
 * (deleted, its deletion still to be given).
 */
event: EventId | null, subject: string, change: EventChangeKind, 
/**
 * Of the series, rather than of one event.
 */
series: boolean, 
/**
 * The op that asked: undoing it takes the change back.
 */
op: PendingOp, 
/**
 * Why the provider refused, if it did: it needs a decision, which
 * undoing the op or changing the event again makes.
 */
refused: string | null, };

export type EventChangeKind = "create" | "update" | "delete";

/**
 * An account's calendar changed.
 */
export type CalendarChanged = { account: string, };

/** How far a room's unread count counts: that many is at least as many. */
export const ROOM_UNREAD_COUNTED = 1000

/** How many items Home subscribes to for an alert or count bucket. */
export const BADGED_WINDOW = 500

/** Of these types: what `Hello` says the client speaks. */
export const PROTOCOL_VERSION = "5e5347f9315d34bb"
