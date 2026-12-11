//! Wire types for the WebSocket protocol (SPEC §5).
//!
//! Every message is a JSON text frame carrying a `type` discriminator.
//! Payload enums nest under a `body` field rather than being flattened, so
//! their own `type` tags don't collide with the envelope's.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

pub mod calendar;
pub mod compose;
pub mod mail;
pub mod matrix;
pub mod todos;
pub mod typescript;

use compose::{
    BlobId, Draft, DraftAttachmentId, DraftContent, DraftField, DraftId, OutboxId, Splice,
};
use mail::{EntryId, LabelId, ListPosition, MessageId};
use matrix::{MatrixSendId, MembershipChange, RoomEventId, RoomId, TimelinePage};
use todos::{TodoEdit, TodoId};

/// Id of a log entry. Entries are numbered from 1 in commit order, so an
/// id also serves as a position in the event stream; 0 is the position
/// before the first entry.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, TS)]
#[serde(transparent)]
pub struct TxLogId(pub i64);

// ── envelopes ─────────────────────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum WsClientMsg {
    Ping {
        seq: u64,
    },
    /// Must be the first message on a connection.
    Hello {
        /// The version of the protocol the client speaks
        /// ([`typescript::version`]); a server speaking another closes the
        /// connection, and the client loads anew.
        version: String,
        /// The last entry the client received on a previous connection, if
        /// it wants to resume rather than load afresh.
        since: Option<TxLogId>,
    },
    /// The server answers with a `Response` or `RequestFailed` carrying the
    /// same `request_id`.
    Request {
        request_id: u64,
        body: ClientRequest,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum WsServerMsg {
    Pong {
        seq: u64,
    },
    /// Reply to `Hello`.
    ///
    /// If `resumed`, every entry after the client's `since` follows
    /// immediately, then live ones. Otherwise the client must discard its
    /// state and reload, and adopt `cursor` as its position; only entries
    /// after it will follow.
    Welcome {
        /// The most recent entry at the time of `Hello`.
        cursor: TxLogId,
        resumed: bool,
    },
    Response {
        request_id: u64,
        body: ServerResponse,
    },
    RequestFailed {
        request_id: u64,
        error: ServerError,
    },
    Entry {
        entry: LogEntry,
    },
    /// What the badged buckets hold (SPEC §12.14): right after `Welcome`,
    /// and again whenever it changes.
    Badges {
        badges: Badges,
    },
    /// What is only of the moment, as it happens: not logged, so not
    /// replayed. A client that reconnects forgets what notices told it
    /// (SPEC §5.5).
    Notice {
        notice: Notice,
    },
    /// What changed of a subscription's window (SPEC §5.7), right after
    /// the entries it reflects.
    WindowChanged {
        subscription: SubscriptionId,
        change: WindowChange<Item>,
        scope: mail::ListScope,
    },
    /// As `WindowChanged`, of a window of the unseen (`Of::Unseen`).
    UnseenChanged {
        subscription: SubscriptionId,
        change: WindowChange<Unseen>,
    },
}

/// A notice of the moment (SPEC §5.5).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Notice {
    /// The home view's buckets were configured anew: list it again.
    HomeChanged,
    /// The calendar was configured anew (its time zones): list it again.
    CalendarConfigured,
    Typing(matrix::Typing),
    ReceiptsChanged(matrix::ReceiptsChanged),
    /// The account's devices, their trust or its key backup changed.
    SecurityChanged(matrix::SecurityChanged),
}

/// How a notification calls for the user (SPEC §12.16).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum Urgency {
    /// It stays until dismissed, with uplink's sound, or its room's.
    Interrupting,
    /// It goes by, silently.
    Quiet,
}

// ── requests ──────────────────────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum ClientRequest {
    /// Undo a log entry. Undoing an undo entry is a redo.
    Undo {
        tx_log_id: TxLogId,
    },
    /// The user's ops, newest first, starting before `before` (SPEC §6.3):
    /// what can be undone, and what was.
    ListHistory {
        before: Option<TxLogId>,
        limit: u32,
    },
    /// The configured mail accounts and their labels.
    ListAccounts,
    /// A page of the conversations `query` lists (SPEC §8.7), in every
    /// account, newest first, starting after `after`. Lists of labels are
    /// queries too, as in notmuch: the Inbox is `in:inbox`.
    ListEntries {
        query: String,
        after: Option<ListPosition>,
        limit: u32,
    },
    /// A page of what `query` matches of every kind (SPEC §8.7): mail's
    /// conversations (as `ListEntries` lists them), rooms, to-dos and
    /// events, the most recently active first, after `after`.
    ListItems {
        query: String,
        after: Option<ItemPosition>,
        limit: u32,
    },
    /// Keeps the client's copy of what `query` matches, as `ListItems`
    /// lists it, current (SPEC §5.7): its first `limit` items, its
    /// window, answered `Window`; then `WindowChanged` as they change,
    /// until `Unsubscribe` or the connection's end. Of `Of::Unseen`, its
    /// unseen messages instead, answered `UnseenWindow`, then
    /// `UnseenChanged`. `subscription` is the client's name for it, of
    /// none other on the connection.
    Subscribe {
        subscription: SubscriptionId,
        query: String,
        unknown: UnknownNames,
        limit: u32,
        of: Of,
    },
    /// Widens the subscription's window by `limit` items, answered
    /// `Window`.
    Extend {
        subscription: SubscriptionId,
        limit: u32,
    },
    Unsubscribe {
        subscription: SubscriptionId,
    },
    /// The home view's buckets (SPEC §12.13), as configured, each with
    /// the query that lists it, to subscribe to: its own, less every
    /// earlier bucket's, so an item is in the first bucket that matches
    /// it. `HomeChanged` says they changed.
    ListHome,
    /// The entries of the entry's conversation, in Trash and Spam too,
    /// oldest first.
    ListConversation {
        entry: EntryId,
    },
    /// The message's entries, in every account, newest first.
    ListMessageEntries {
        message: MessageId,
    },
    LoadMessage {
        message: MessageId,
    },
    /// Have the rule (of any case) show remote images unasked, or no
    /// longer.
    AlwaysShowImages {
        rule: mail::ImageRule,
        always: bool,
    },
    /// Add and remove labels on entries, all of the labels' account.
    /// Archiving is removing `INBOX`; marking read, removing `UNREAD`.
    ModifyLabels {
        entries: Vec<EntryId>,
        add: Vec<LabelId>,
        remove: Vec<LabelId>,
    },
    /// Does `action` to the conversations, as one op.
    ActOnConversations {
        conversations: mail::ConversationSet,
        action: mail::ConversationAction,
        /// Done by a view being shown (opening a conversation reads it).
        shown: bool,
    },
    /// How many conversations `query` lists, as a search does.
    CountConversations {
        query: String,
    },
    /// All drafts.
    ListDrafts,
    /// Create a draft, with revision 0.
    CreateDraft {
        id: DraftId,
        account: String,
        content: DraftContent,
        in_reply_to: Option<MessageId>,
    },
    /// Apply `splice` to `field` of the draft at `revision`; refused with
    /// `conflict` if the draft is at another revision.
    EditDraft {
        draft: DraftId,
        revision: i64,
        field: DraftField,
        splice: Splice,
    },
    SetDraftFormat {
        draft: DraftId,
        revision: i64,
        format: compose::DraftFormat,
    },
    DeleteDraft {
        draft: DraftId,
    },
    /// Attach the uploaded `blob` to the draft, as a file `name` of type
    /// `mime`.
    AttachToDraft {
        draft: DraftId,
        blob: BlobId,
        name: String,
        mime: String,
    },
    DetachFromDraft {
        draft: DraftId,
        attachment: DraftAttachmentId,
    },
    /// Move the draft to the outbox, to be sent after the send delay.
    SendDraft {
        draft: DraftId,
    },
    /// Take a mail being sent back, into drafts: at once if it has not
    /// been handed to the provider, or if the provider refuses it; if it
    /// went out, it needs a decision (SPEC §6.7).
    CancelSend {
        item: OutboxId,
    },
    /// Keep a mail sent though cancelled: resolves it.
    KeepSent {
        item: OutboxId,
    },
    /// What is not yet reconciled with the providers: per account with
    /// anything, what is pending (SPEC §6.6).
    ListOutbox,
    /// Resolve the changes the provider refused, of `op` (`None`: those
    /// made before ops were recorded with them) in `account`, by keeping
    /// what the provider has: an op, undoable like any other.
    KeepObserved {
        account: String,
        op: Option<TxLogId>,
    },
    /// The configured Matrix accounts and their rooms.
    ListRooms,
    /// Up to `limit` events of the room's timeline, oldest first.
    ListTimeline {
        room: RoomId,
        page: TimelinePage,
        limit: u32,
    },
    /// Fetch events missing from the room's timeline: the homeserver's
    /// page of them before the gap. Answered `Done` once they are stored,
    /// as `TimelineFilled` says.
    FillGap {
        room: RoomId,
        gap: matrix::GapId,
    },
    /// These events of the room's timeline, as listed there; those
    /// unknown or not listed are left out.
    ListRoomEvents {
        room: RoomId,
        events: Vec<RoomEventId>,
    },
    /// The edits of the room's message `event`, oldest first.
    ListEdits {
        room: RoomId,
        event: RoomEventId,
    },
    /// The text an edit of the account's own message `event` begins
    /// from, as last edited (SPEC §12.11).
    EditText {
        room: RoomId,
        event: RoomEventId,
    },
    /// The image packs the room offers to react with (SPEC §9.9).
    ListImagePacks {
        room: RoomId,
    },
    /// Send to the room: a message, a reaction, a redaction, a file, a
    /// name, a topic or a change to a member. `key`, chosen by the client
    /// (a UUID), is the send's: asked again with it (resent on a new
    /// connection, say), it is answered with the entry that queued it, and
    /// not sent twice.
    SendMatrixMessage {
        room: RoomId,
        key: String,
        content: matrix::MatrixContent,
    },
    /// What is being written to the rooms (SPEC §7.6): every box written
    /// to, even if emptied since.
    ListRoomDrafts,
    /// Apply `splice` to the text of the box at `revision`; refused with
    /// `conflict` if it is at another revision.
    EditRoomDraft {
        at: matrix::RoomBox,
        revision: i64,
        splice: Splice,
    },
    /// What the box's message replies to: `reply_to`, or nothing.
    SetRoomDraftReply {
        at: matrix::RoomBox,
        reply_to: Option<RoomEventId>,
    },
    /// Attach the uploaded `blob` to the box, as a file `name` of
    /// type `mime`, to send with its message.
    AttachToRoomDraft {
        at: matrix::RoomBox,
        blob: BlobId,
        name: String,
        mime: String,
    },
    DetachFromRoomDraft {
        at: matrix::RoomBox,
        attachment: DraftAttachmentId,
    },
    /// Take a message being sent back: at once if it has not been handed
    /// to the homeserver, or if the homeserver refuses it; if it went out,
    /// it needs a decision (SPEC §9.3).
    CancelMatrixSend {
        item: MatrixSendId,
    },
    /// Keep a message sent though cancelled: resolves it.
    KeepMatrixSent {
        item: MatrixSendId,
    },
    /// What the client attends (SPEC §12.15): the place shown in a
    /// visible tab of a focused window, its user active; none once it no
    /// longer does. Of the moment: answered `Done`, and not logged.
    Attend {
        place: Option<Place>,
    },
    /// Move the room's read marker to `event`: it and everything before
    /// it are read.
    MarkRoomRead {
        room: RoomId,
        event: RoomEventId,
        /// Done by the room being shown, as it is read.
        shown: bool,
        /// Caught up on too: the user is done with it (SPEC §12.15).
        fully: bool,
    },
    /// Move the read marker of the room's thread of root `root` to its
    /// message `event` (MSC3771): it and the thread's messages before it
    /// are read, and caught up on.
    MarkThreadRead {
        room: RoomId,
        root: RoomEventId,
        event: RoomEventId,
        /// Done by the thread being shown, as it is read.
        shown: bool,
    },
    /// Move the room's fully-read marker to `event`, as catching up does,
    /// by the room being shown (SPEC §12.15).
    MarkRoomFullyRead {
        room: RoomId,
        event: RoomEventId,
    },
    /// Catch the room up to its message `event`, as the user does jumping
    /// to a mention (SPEC §12.15): its fully-read marker moves there from
    /// `from`, where the user saw it (`None`: none), and its read marker too
    /// if behind. Refused if the marker is no longer at `from`.
    CatchUpRoom {
        room: RoomId,
        from: Option<RoomEventId>,
        event: RoomEventId,
    },
    /// Tell the room the account is typing, or has stopped. Not an op:
    /// typing is of the moment.
    SetTyping {
        room: RoomId,
        typing: bool,
    },
    /// How far the room's members have read, as their receipts say.
    ListReceipts {
        room: RoomId,
    },
    /// The room's members, and what the account may do in it.
    ListMembers {
        room: RoomId,
    },
    /// The room's pinned events, of those stored.
    ListPinned {
        room: RoomId,
    },
    /// A thread: its root, and its messages.
    ListThread {
        room: RoomId,
        root: RoomEventId,
    },
    /// The room's messages whose text (or an edit's) has every word of
    /// `query`, newest first: up to `limit`, before `before` if given.
    SearchRoom {
        room: RoomId,
        query: String,
        before: Option<RoomEventId>,
        limit: u32,
    },
    /// A preview of the page `url` that the room's message `event` links,
    /// but in encrypted rooms (SPEC §9.8). Not logged.
    PreviewUrl {
        room: RoomId,
        event: RoomEventId,
        url: String,
    },
    /// Creates a room, which the account joins. Answered once the
    /// homeserver has; sync then brings it.
    CreateMatrixRoom {
        account: String,
        room: matrix::NewRoom,
    },
    /// Opens a direct chat with `user`: the account's joined one, or one
    /// created, inviting them.
    StartDirectChat {
        account: String,
        user: String,
    },
    /// Joins a room by its address (`#alias:server`) or id.
    JoinMatrixRoom {
        account: String,
        room: String,
    },
    /// The room the address (`#alias:server`) is of, as the account's
    /// homeserver resolves it. Not logged.
    ResolveRoomAlias {
        account: String,
        alias: String,
    },
    /// The account's device, its trust, key backup and recovery, and the
    /// account's other devices (SPEC §9.4).
    GetMatrixSecurity {
        account: String,
    },
    /// Unlock Secret Storage with the recovery key or passphrase: the
    /// device then has the cross-signing keys, and so is verified, and the
    /// key backup's key. Not an op: it is the account's, not uplink's.
    RecoverMatrix {
        account: String,
        recovery: String,
    },
    /// Ask to verify uplink's device with another of the account's: `device`,
    /// or whichever answers first. Answered with the security.
    VerifyMatrixDevice {
        account: String,
        device: Option<String>,
    },
    /// Answer a verification. Answered with the security.
    AnswerVerification {
        account: String,
        flow_id: String,
        answer: matrix::VerificationAnswer,
    },
    /// Import room keys from an export (an uploaded blob), as another
    /// client makes it, encrypted with `passphrase`.
    ImportRoomKeys {
        account: String,
        blob: compose::BlobId,
        passphrase: String,
    },
    /// Join a room one is invited to, or leave or decline one (SPEC §9.7).
    ChangeMembership {
        room: RoomId,
        change: MembershipChange,
    },
    /// Reorder top-level spaces (MSC3230): each change is to a joined
    /// space of the same account.
    OrderSpaces {
        changes: Vec<matrix::SpaceOrderChange>,
    },
    /// Pin the room's event `event`, or unpin it (`m.room.pinned_events`):
    /// a stored event not deleted is pinned; any is unpinned.
    SetPinned {
        room: RoomId,
        event: String,
        pinned: bool,
    },
    /// Follow the room's thread of root `root` (a Matrix event id), or
    /// unfollow it (MSC4306 thread subscriptions): a stored message not
    /// deleted, nor of a thread, is followed, as the thread it is the
    /// root of, or would be; any is unfollowed.
    SetFollowed {
        room: RoomId,
        root: String,
        followed: bool,
    },
    /// Tag rooms and untag them (`m.tag`): added tags are `m.favourite`,
    /// `m.lowpriority` or the user's own, `u.` and a name. A favourite
    /// is not of low priority, and the other way.
    ModifyRoomTags {
        rooms: Vec<RoomId>,
        add: Vec<String>,
        remove: Vec<String>,
    },
    /// The events overlapping `from`–`to` (ms since the Unix epoch), of
    /// every account's calendar, by start.
    ListEvents {
        from: i64,
        to: i64,
    },
    /// All the calendar has of an event.
    GetEvent {
        event: calendar::EventId,
    },
    /// Answers a meeting request: `accepted`, `tentativelyAccepted` or
    /// `declined`, the organizer told.
    RespondToEvent {
        event: calendar::EventId,
        response: calendar::EventResponse,
    },
    /// Creates an event, or a series, on the account's calendar; its
    /// attendees are invited. Its times, and how it recurs, are of
    /// `time_zone` (IANA's name: the client's).
    CreateEvent {
        account: String,
        fields: Box<calendar::EventFields>,
        time_zone: String,
    },
    /// Changes the `edited` fields of the user's own event to `fields`'
    /// (the others are not read), or of its series; its attendees are
    /// told.
    UpdateEvent {
        event: calendar::EventId,
        series: bool,
        fields: Box<calendar::EventFields>,
        edited: Vec<calendar::EventField>,
        time_zone: String,
    },
    /// Deletes the user's own event, or its series; a meeting is
    /// cancelled, its attendees told.
    DeleteEvent {
        event: calendar::EventId,
        series: bool,
    },
    /// All to-dos.
    ListTodos,
    /// Flagging a message for follow-up is creating a to-do of it.
    CreateTodo {
        title: String,
        notes: String,
        due: Option<String>,
        message: Option<MessageId>,
        room_event: Option<RoomEventId>,
    },
    EditTodo {
        todo: TodoId,
        edit: TodoEdit,
    },
    DeleteTodo {
        todo: TodoId,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum ServerResponse {
    /// The undo was recorded as the log entry `tx_log_id`.
    Undone {
        tx_log_id: TxLogId,
    },
    /// The op was recorded as the log entry `tx_log_id`.
    Dispatched {
        tx_log_id: TxLogId,
    },
    /// Done, and nothing logged: of what is of the moment.
    Done,
    /// Of `GetMatrixSecurity`, `RecoverMatrix`, `VerifyMatrixDevice` and
    /// `AnswerVerification`: as the client has it
    /// now, not logged.
    MatrixSecurity {
        security: matrix::MatrixSecurity,
    },
    /// Of `ImportRoomKeys`: how many of the keys exported were new.
    RoomKeysImported {
        imported: u64,
        total: u64,
    },
    /// Query results reflect the log up to and including entry `as_of`;
    /// events of later entries apply on top.
    Accounts {
        as_of: TxLogId,
        accounts: Vec<mail::Account>,
    },
    Conversations {
        as_of: TxLogId,
        conversations: Vec<mail::Conversation>,
        /// Where the next page starts, if there may be one.
        next: Option<ListPosition>,
        /// The entries the list's conversations are made of, as label
        /// changes move entries into and out of them.
        scope: mail::ListScope,
    },
    Entries {
        as_of: TxLogId,
        entries: Vec<mail::Entry>,
    },
    /// Of `CountConversations`.
    ConversationCount {
        count: u64,
    },
    /// Of `ListHome`: of the configuration, not the log.
    Home {
        buckets: Vec<HomeBucket>,
        /// How many items of each bucket home shows, of a window of as
        /// many, or of [`BADGED_WINDOW`] for an `alert` or `count` bucket:
        /// the server keeps those listed (SPEC §5.7).
        limit: u32,
        notifications: Notifications,
        /// Of each urgency that some bucket notifies with, the query of
        /// its buckets (as `buckets` has them, joined by `OR`), whose
        /// unseen messages notify (SPEC §12.16).
        notifying: Vec<Notifying>,
    },
    Items {
        as_of: TxLogId,
        /// The most recently active first.
        items: Vec<Item>,
        next: Option<ItemPosition>,
        /// Of its conversations.
        scope: mail::ListScope,
        /// The rooms whose messages the query looked through, of which not
        /// the whole history is stored (`Room::history`): it may not have
        /// found all it would.
        partial_rooms: Vec<matrix::RoomId>,
    },
    /// Of `Subscribe` and `Extend`: what changed of the window, from
    /// nothing at first.
    Window {
        as_of: TxLogId,
        change: WindowChange<Item>,
        /// Of its conversations.
        scope: mail::ListScope,
    },
    /// As `Window`, of a window of the unseen (`Of::Unseen`).
    UnseenWindow {
        as_of: TxLogId,
        change: WindowChange<Unseen>,
    },
    Message {
        message: Box<mail::MessageContent>,
    },
    Drafts {
        as_of: TxLogId,
        drafts: Vec<Draft>,
    },
    RoomDrafts {
        as_of: TxLogId,
        drafts: Vec<matrix::RoomDraft>,
    },
    Outbox {
        as_of: TxLogId,
        accounts: Vec<compose::AccountOutbox>,
    },
    Rooms {
        as_of: TxLogId,
        accounts: Vec<matrix::MatrixAccount>,
        rooms: Vec<matrix::Room>,
    },
    Timeline {
        as_of: TxLogId,
        room: RoomId,
        events: Vec<matrix::RoomEvent>,
        /// Whether there are earlier events than those listed.
        more_before: bool,
        /// The gaps just before the events listed, and after the last, if
        /// it is the latest.
        gaps: Vec<matrix::TimelineGap>,
        /// Of a page that reaches the timeline's end (the latest, or one
        /// after an event that is not full): the room's messages being
        /// sent, sent and not yet synced back, or sent though cancelled,
        /// which follow it. With the events, so that one synced back
        /// shows in one place or the other, never both or neither.
        sends: Option<Vec<matrix::MatrixSend>>,
    },
    RoomEvents {
        as_of: TxLogId,
        room: RoomId,
        events: Vec<matrix::RoomEvent>,
    },
    /// Of `ListImagePacks`, in the order offered: the account's own, the
    /// room's, its spaces', those it uses everywhere.
    ImagePacks {
        room: RoomId,
        packs: Vec<matrix::ImagePack>,
    },
    /// Of `ListEdits`: the edit events, as stored.
    Edits {
        as_of: TxLogId,
        room: RoomId,
        event: RoomEventId,
        edits: Vec<matrix::RoomEvent>,
    },
    /// Of `EditText`: Markdown that formats as the message does, or else
    /// a command that sends it as it is (`/html`, `/plain`); one that
    /// begins with a `/` with another, as the composer sends it.
    EditText {
        as_of: TxLogId,
        room: RoomId,
        event: RoomEventId,
        text: String,
    },
    /// Of `SearchRoom`: whether there are more, before the last.
    RoomSearch {
        as_of: TxLogId,
        room: RoomId,
        events: Vec<matrix::RoomEvent>,
        more: bool,
    },
    /// Of `PreviewUrl`: `None` if the page says nothing of itself.
    UrlPreview {
        preview: Option<matrix::UrlPreview>,
    },
    /// Of `ListPinned`: in the order pinned.
    Pinned {
        as_of: TxLogId,
        room: RoomId,
        events: Vec<matrix::RoomEvent>,
    },
    /// Of `ListThread`: its messages, oldest first.
    Thread {
        as_of: TxLogId,
        room: RoomId,
        root: Box<matrix::RoomEvent>,
        replies: Vec<matrix::RoomEvent>,
        /// The thread's read marker (MSC3771), if set: its messages are
        /// read up to it, or to the room's read marker, whichever is
        /// later.
        read_up_to: Option<matrix::ReadMarker>,
    },
    /// Of `ListReceipts`: as the homeserver last said, not logged.
    Receipts {
        room: RoomId,
        receipts: Vec<matrix::MemberReceipt>,
    },
    /// Of `CreateMatrixRoom`, `StartDirectChat` and `JoinMatrixRoom`: the
    /// room joined, by its Matrix id, which sync lists soon if not yet.
    MatrixRoomJoined {
        room_id: String,
    },
    /// Of `ResolveRoomAlias`: the room, by its Matrix id.
    RoomAliasResolved {
        room_id: String,
    },
    /// Of `ListMembers`: as the account's client knows them, not logged.
    Members {
        room: RoomId,
        members: Vec<matrix::MemberInfo>,
        powers: matrix::RoomPowers,
    },
    Todos {
        as_of: TxLogId,
        todos: Vec<todos::Todo>,
    },
    Events {
        as_of: TxLogId,
        events: Vec<calendar::CalendarEvent>,
        /// The time zones configured to show the hours in too.
        time_zones: Vec<calendar::TimeZone>,
    },
    Event {
        as_of: TxLogId,
        details: Box<calendar::EventDetails>,
    },
    History {
        as_of: TxLogId,
        entries: Vec<HistoryEntry>,
        /// Whether there are earlier ones than those listed.
        more: bool,
    },
}

impl ServerResponse {
    /// The log entry up to which the response reflects the log. The server
    /// sends every entry up to it before the response, and only later ones
    /// after.
    pub fn position(&self) -> Option<TxLogId> {
        match self {
            Self::Undone { tx_log_id } | Self::Dispatched { tx_log_id } => Some(*tx_log_id),
            Self::Accounts { as_of, .. }
            | Self::Conversations { as_of, .. }
            | Self::Entries { as_of, .. }
            | Self::Items { as_of, .. }
            | Self::Window { as_of, .. }
            | Self::UnseenWindow { as_of, .. }
            | Self::Drafts { as_of, .. }
            | Self::RoomDrafts { as_of, .. }
            | Self::Outbox { as_of, .. }
            | Self::Rooms { as_of, .. }
            | Self::Timeline { as_of, .. }
            | Self::RoomEvents { as_of, .. }
            | Self::Edits { as_of, .. }
            | Self::EditText { as_of, .. }
            | Self::Thread { as_of, .. }
            | Self::RoomSearch { as_of, .. }
            | Self::Pinned { as_of, .. }
            | Self::Todos { as_of, .. }
            | Self::Events { as_of, .. }
            | Self::Event { as_of, .. }
            | Self::History { as_of, .. } => Some(*as_of),
            // Message content does not change; a count is of the moment, as
            // are a room's packs, which change unannounced; home's buckets
            // are of the configuration; the rest is not logged.
            Self::Message { .. }
            | Self::Home { .. }
            | Self::ConversationCount { .. }
            | Self::Done
            | Self::Receipts { .. }
            | Self::Members { .. }
            | Self::ImagePacks { .. }
            | Self::MatrixRoomJoined { .. }
            | Self::RoomAliasResolved { .. }
            | Self::MatrixSecurity { .. }
            | Self::UrlPreview { .. }
            | Self::RoomKeysImported { .. } => None,
        }
    }
}

/// A bucket of the home view, as configured.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct HomeBucket {
    pub name: String,
    /// What it lists, of names no kind has as false
    /// ([`UnknownNames::False`]): its query, less what earlier buckets
    /// list.
    pub query: String,
    /// How it shows on the icon and in the nav (SPEC §12.14), and so
    /// on rows of mail elsewhere. An `alert` or `count` bucket has a
    /// [`BADGED_WINDOW`]-item window.
    pub badge: Option<Badge>,
}

/// How notifications are configured (SPEC §3.2, §12.16).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct Notifications {
    /// How many of each urgency stand at once: its window's limit.
    pub limit: u32,
    /// How long without the user's input a place shown is no longer
    /// attended (SPEC §12.15).
    pub idle_minutes: u32,
}

/// What notifies of an urgency: the unseen messages of `query`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct Notifying {
    pub urgency: Urgency,
    pub query: String,
}

/// What a window lists (SPEC §5.7).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum Of {
    /// The items the query matches.
    Items,
    /// The unseen messages it matches, each as it matches it within its
    /// item (SPEC §12.15): what notifications are of (SPEC §12.16).
    Unseen,
}

/// What a query's names of labels, tags or accounts that no kind has
/// mean.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum UnknownNames {
    /// The query is `Invalid`, as a search's is: the name is misspelt.
    Invalid,
    /// They match nothing, as in home's buckets, which name Gmail's
    /// labels and Element's tags that some accounts lack.
    False,
}

/// An item of a list of every kind (SPEC §8.7).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum Item {
    Mail {
        conversation: mail::Conversation,
    },
    /// A room, matched by its own terms, or by its messages (`hits`).
    Room {
        room: Box<matrix::Room>,
        hits: Option<matrix::RoomHits>,
    },
    Todo {
        todo: todos::Todo,
    },
    Event {
        event: calendar::CalendarEvent,
    },
}

impl Item {
    /// Identifies it while it changes: a conversation by its thread (or
    /// by its entry, of none), as it gains and loses entries.
    pub fn key(&self) -> ItemKey {
        ItemKey(match self {
            Item::Mail { conversation } => {
                let latest = &conversation.latest;
                match &latest.thread_id {
                    Some(thread) => format!("{}/{thread}", latest.account),
                    None => format!("#{}", latest.id.0),
                }
            }
            Item::Room { room, .. } => format!("room:{}", room.id.0),
            Item::Todo { todo } => format!("todo:{}", todo.id.0),
            Item::Event { event } => format!("event:{}", event.id.0),
        })
    }

    /// Where it is listed.
    pub fn position(&self) -> ItemPosition {
        let (at, kind, id) = match self {
            Item::Mail { conversation } => (
                conversation.latest.received_at,
                ItemKind::Mail,
                conversation.latest.id.0,
            ),
            Item::Room { room, hits } => (
                // An invitation has no activity of its own: the oldest.
                hits.as_ref()
                    .map(|hits| hits.latest.ts)
                    .or(room.last_event_ts)
                    .unwrap_or(0),
                ItemKind::Room,
                room.id.0,
            ),
            Item::Todo { todo } => (todo.updated_at, ItemKind::Todo, todo.id.0),
            Item::Event { event } => (event.modified, ItemKind::Event, event.id.0),
        };
        ItemPosition { at, kind, id }
    }
}

/// A message unseen (SPEC §5.7, §12.15), as a notification shows it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum Unseen {
    /// An entry, of its conversation (`Item::key`'s).
    Mail {
        conversation: ItemKey,
        entry: mail::Entry,
    },
    /// A room's message, as last edited.
    Message {
        room: RoomId,
        name: String,
        /// Its room's notification sound (`Room::sound`), if any, as a notification plays it.
        sound: Option<String>,
        event: Box<matrix::RoomEvent>,
    },
    /// A room's invitation.
    Invite {
        room: RoomId,
        name: String,
        invitation: matrix::Invitation,
    },
}

impl Unseen {
    /// Identifies it while it changes, as an edit does.
    pub fn key(&self) -> ItemKey {
        ItemKey(match self {
            Unseen::Mail { entry, .. } => format!("mail:{}", entry.id.0),
            Unseen::Message { event, .. } => format!("event:{}", event.id.0),
            Unseen::Invite { invitation, .. } => format!("invite:{}", invitation.id.0),
        })
    }

    /// The key of its item, as `Item::key` has it.
    pub fn item(&self) -> ItemKey {
        match self {
            Unseen::Mail { conversation, .. } => conversation.clone(),
            Unseen::Message { room, .. } | Unseen::Invite { room, .. } => {
                ItemKey(format!("room:{}", room.0))
            }
        }
    }

    /// Where it is listed: by its own time, the newest first.
    pub fn position(&self) -> ItemPosition {
        let (at, kind, id) = match self {
            Unseen::Mail { entry, .. } => (entry.received_at, ItemKind::Mail, entry.id.0),
            Unseen::Message { event, .. } => (event.ts, ItemKind::Room, event.id.0),
            Unseen::Invite { invitation, .. } => {
                (invitation.stored_at, ItemKind::Room, invitation.id.0)
            }
        };
        ItemPosition { at, kind, id }
    }
}

/// What identifies an item of a list while it changes ([`Item::key`]).
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(transparent)]
pub struct ItemKey(pub String);

/// The client's name for a subscription (SPEC §5.7).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(transparent)]
pub struct SubscriptionId(pub u64);

/// The most items a page, or a window's widening, may ask for.
pub const MAX_PAGE: u32 = 500;

/// How many items home's window of a bucket badged `alert` or `count`
/// is of (SPEC §12.13): rows of mail elsewhere name the bucket holding
/// them from it (§12.14). Bounded so that a botched import or alert
/// rule, putting thousands of conversations in such a bucket, cannot
/// make the client unusable; rows past it lack the name. A page's
/// most, as a window is subscribed to in one.
pub const BADGED_WINDOW: u32 = MAX_PAGE;

/// What changed of a subscription's window (SPEC §5.7): applied to what
/// the client has of it, it gives what the window has now, in their
/// order, `position`'s. Of items, or of the unseen (`Of`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct WindowChange<T> {
    /// Those new to the window, or changed (moved, too).
    pub upserted: Vec<Listed<T>>,
    /// Those gone from it.
    pub removed: Vec<ItemKey>,
    /// Whether the query matches more than the window has.
    pub more: bool,
    /// As `Items`' (`ListItems`): the rooms whose messages the query
    /// looked through, of which not the whole history is stored.
    pub partial_rooms: Vec<matrix::RoomId>,
}

/// An item, or a message unseen, as a window lists it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct Listed<T> {
    pub key: ItemKey,
    pub position: ItemPosition,
    pub item: T,
}

/// The kinds of item, in the order items as recently active are listed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ItemKind {
    Mail,
    Room,
    Todo,
    Event,
}

/// Where an item is in a list of every kind, which runs from the most
/// recently active: by when it was last active (ms since the epoch: when
/// a conversation's latest entry came, a room's latest hit or event, a
/// to-do or event last changed), then by kind, then by id, the greatest
/// first (a conversation's being its latest entry's). Ordered as listed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct ItemPosition {
    pub at: i64,
    pub kind: ItemKind,
    pub id: i64,
}

impl Ord for ItemPosition {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        (other.at, self.kind, other.id).cmp(&(self.at, other.kind, self.id))
    }
}

impl PartialOrd for ItemPosition {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

/// How a home bucket shows on the app's icon and in the nav (SPEC
/// §12.14), and so how what comes into it notifies (SPEC §12.16).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum Badge {
    /// A red count of its items; what comes interrupts.
    Alert,
    /// A count of its items in the accent colour; what comes notifies
    /// quietly.
    Count,
    /// A dot while any of its items is unseen; what comes does not
    /// notify.
    Dot,
}

impl Badge {
    /// How what comes into the bucket notifies, if it does.
    pub fn urgency(self) -> Option<Urgency> {
        match self {
            Badge::Alert => Some(Urgency::Interrupting),
            Badge::Count => Some(Urgency::Quiet),
            Badge::Dot => None,
        }
    }
}

/// What the badged home buckets hold: the marks of the nav's places.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct Badges {
    pub marks: Marks,
}

/// A place of the nav, where items are (SPEC §12.14).
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum Place {
    Home,
    /// Every account's Inbox.
    Inboxes,
    Label {
        label: mail::LabelId,
    },
    /// An account's All Mail.
    Account {
        account: String,
    },
    Room {
        room: RoomId,
    },
    Todos,
    Calendar,
}

/// Of each place of the nav that has a mark (SPEC §12.14), the mark:
/// those without are not listed. Folded places' are the client's.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct Marks {
    /// The icon's.
    pub home: Mark,
    pub labels: Vec<(mail::LabelId, Mark)>,
    /// Of each mail account's All Mail.
    pub accounts: Vec<(String, Mark)>,
    pub rooms: Vec<(RoomId, Mark)>,
    pub todos: Mark,
    pub calendar: Mark,
}

/// Of the badged buckets' items in a place: how many of those of `alert`
/// buckets, and of `count` buckets (a room by its messages that notify,
/// or 1), and whether any of a `dot` bucket's is.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct Mark {
    pub alert: u32,
    pub count: u32,
    pub dot: bool,
}

impl Mark {
    pub fn add(&mut self, badge: Badge, count: u32) {
        match badge {
            Badge::Alert => self.alert += count,
            Badge::Count => self.count += count,
            Badge::Dot => self.dot |= count > 0,
        }
    }

    pub fn is_none(&self) -> bool {
        *self == Mark::default()
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct ServerError {
    pub code: ErrorCode,
    pub message: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    NotFound,
    /// The entry is an observation of external state, not a user op.
    NotUndoable,
    AlreadyUndone,
    /// The current state is not what the request expects (SPEC §6.2).
    Conflict,
    /// The request is malformed, e.g. names a label of another account.
    Invalid,
    Internal,
}

// ── browser sessions ──────────────────────────────────────────────────────

/// A browser signed in (SPEC §13.1), as `GET /api/sessions` lists it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct BrowserSession {
    /// What it is revoked by.
    pub id: i64,
    /// The browser's `User-Agent` at login.
    pub user_agent: String,
    /// The address it logged in from: a proxy's, behind one.
    pub address: String,
    /// When it logged in, in milliseconds since the epoch.
    pub created_at: i64,
    /// When it was last used, within an hour.
    pub last_seen_at: i64,
    /// Whether it is the asking request's.
    pub current: bool,
}

// ── log entries ───────────────────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct LogEntry {
    pub id: TxLogId,
    /// Milliseconds since the Unix epoch.
    pub ts: i64,
    pub source: Source,
    pub description: String,
    pub op_type: String,
    /// Set if this entry is the undo of entry `undoes`, which is thereby
    /// undone.
    pub undoes: Option<TxLogId>,
    /// What the entry changed, for clients to apply to their state.
    pub events: Vec<ServerEvent>,
    /// Whether a view dispatched it by being shown, not by the user's
    /// hand (SPEC §12.15): `z` passes over it.
    pub shown: bool,
}

/// A user's op as the history lists it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct HistoryEntry {
    pub entry: LogEntry,
    /// The entry that undid it, if it was undone.
    pub undone_by: Option<TxLogId>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum Source {
    /// An op the user dispatched; it can be undone.
    User,
    /// A change to external state, observed by syncing an account.
    Account { id: String },
}

/// A change to state that clients mirror (SPEC §5.4). Events carry ids
/// rather than content, since they are stored in the log; clients query
/// what they display.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ServerEvent {
    EntriesAdded(mail::EntriesAdded),
    EntriesRemoved(mail::EntriesRemoved),
    LabelsChanged(mail::LabelsChanged),
    LabelListChanged(mail::LabelListChanged),
    AccountChanged(mail::AccountChanged),
    ImageRuleChanged(mail::ImageRuleChanged),
    DraftEdited(compose::DraftEdited),
    DraftFormatChanged(compose::DraftFormatChanged),
    DraftsChanged(compose::DraftsChanged),
    OutboxChanged(compose::OutboxChanged),
    RoomsChanged(matrix::RoomsChanged),
    TimelineAdded(matrix::TimelineAdded),
    TimelineFilled(matrix::TimelineFilled),
    TimelineChanged(matrix::TimelineChanged),
    MatrixSendsChanged(matrix::MatrixSendsChanged),
    RoomDraftEdited(matrix::RoomDraftEdited),
    RoomDraftsChanged(matrix::RoomDraftsChanged),
    TodosChanged(todos::TodosChanged),
    CalendarChanged(calendar::CalendarChanged),
    /// Places were seen, or no longer (SPEC §12.15): what was new may
    /// not be, or be again.
    SeenChanged,
}

/// What changed of the items, as log entries say (SPEC §8.7): which
/// items, in what order, or what they show. For what is derived of them,
/// lists and badges, to be checked again of those alone.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Changed {
    /// Mail by its entries: each of its conversation.
    pub entries: Vec<EntryId>,
    /// Mail by its conversations' keys: of entries gone, which name no
    /// conversation now (those that hold others are named by them too).
    pub conversations: Vec<String>,
    pub rooms: Vec<RoomId>,
    pub todos: Vec<TodoId>,
    /// The events, which the log names only by their calendars: all.
    pub events: bool,
    /// Time passed, which moves items into `due:today` and out of
    /// `newer_than:`: what it moves (a query's).
    pub time: bool,
    /// Places were seen, or no longer, or what is attended changed (SPEC
    /// §12.15): what is unseen, which items themselves are not.
    pub seen: bool,
    /// What the log does not name item by item: everything.
    pub everything: bool,
}

impl Changed {
    /// Of everything.
    pub fn everything() -> Self {
        Self {
            everything: true,
            ..Self::default()
        }
    }

    /// Of time passed.
    pub fn time() -> Self {
        Self {
            time: true,
            ..Self::default()
        }
    }

    /// Of what is seen.
    pub fn seen() -> Self {
        Self {
            seen: true,
            ..Self::default()
        }
    }

    /// Whether nothing changed.
    pub fn is_empty(&self) -> bool {
        *self == Self::default()
    }

    /// Whether anything of the items changed: not only what is seen.
    pub fn of_items(&self) -> bool {
        !self.is_empty() && *self != Self::seen()
    }

    /// With what `entry`'s events say changed.
    pub fn came(&mut self, entry: &LogEntry) {
        entry.events.iter().for_each(|event| self.add(event));
    }

    /// With what changed in `other` too.
    pub fn merge(&mut self, other: Changed) {
        self.entries.extend(other.entries);
        self.conversations.extend(other.conversations);
        self.rooms.extend(other.rooms);
        self.todos.extend(other.todos);
        self.events |= other.events;
        self.time |= other.time;
        self.seen |= other.seen;
        self.everything |= other.everything;
    }

    fn add(&mut self, event: &ServerEvent) {
        match event {
            ServerEvent::EntriesAdded(added) => self.entries.extend(&added.entries),
            ServerEvent::LabelsChanged(changed) => {
                self.entries.extend(changed.changes.iter().map(|c| c.entry))
            }
            ServerEvent::RoomsChanged(changed) => self.rooms.extend(&changed.rooms),
            ServerEvent::TimelineAdded(added) => self.rooms.push(added.room),
            ServerEvent::TimelineFilled(filled) => self.rooms.push(filled.room),
            ServerEvent::TimelineChanged(changed) => self.rooms.push(changed.room),
            ServerEvent::TodosChanged(changed) => self.todos.extend(&changed.todos),
            ServerEvent::CalendarChanged(_) => self.events = true,
            ServerEvent::SeenChanged => self.seen = true,
            ServerEvent::EntriesRemoved(removed) => {
                self.conversations
                    .extend(removed.conversations.iter().cloned());
                self.entries.extend(&removed.remaining);
            }
            // A label renamed or deleted, of what its name meant.
            ServerEvent::LabelListChanged(_) => self.everything = true,
            ServerEvent::ImageRuleChanged(_)
            | ServerEvent::AccountChanged(_)
            | ServerEvent::DraftEdited(_)
            | ServerEvent::DraftFormatChanged(_)
            | ServerEvent::DraftsChanged(_)
            | ServerEvent::OutboxChanged(_)
            | ServerEvent::MatrixSendsChanged(_)
            | ServerEvent::RoomDraftEdited(_)
            | ServerEvent::RoomDraftsChanged(_) => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn client_request_nests_body() {
        let msg: WsClientMsg = serde_json::from_value(json!({
            "type": "request",
            "request_id": 7,
            "body": { "type": "undo", "tx_log_id": 3 },
        }))
        .unwrap();
        assert_eq!(
            msg,
            WsClientMsg::Request {
                request_id: 7,
                body: ClientRequest::Undo {
                    tx_log_id: TxLogId(3)
                },
            }
        );
    }

    #[test]
    fn event_shape() {
        let event = ServerEvent::EntriesAdded(mail::EntriesAdded {
            entries: vec![EntryId(1)],
        });
        let json = serde_json::to_value(&event).unwrap();
        assert_eq!(json, json!({ "type": "entries_added", "entries": [1] }));
        assert_eq!(serde_json::from_value::<ServerEvent>(json).unwrap(), event);
        assert!(serde_json::from_value::<ServerEvent>(
            json!({ "type": "entries_added", "entries": [1], "x": 2 })
        )
        .is_err());
    }

    #[test]
    fn unknown_fields_rejected() {
        assert!(
            serde_json::from_value::<WsClientMsg>(json!({"type": "ping", "seq": 1, "x": 2}))
                .is_err()
        );
    }

    #[test]
    fn entry_shape() {
        let msg = WsServerMsg::Entry {
            entry: LogEntry {
                id: TxLogId(5),
                ts: 1000,
                source: Source::Account { id: "gmail".into() },
                description: "d".into(),
                op_type: "t".into(),
                undoes: None,
                events: vec![],
                shown: false,
            },
        };
        assert_eq!(
            serde_json::to_value(&msg).unwrap(),
            json!({
                "type": "entry",
                "entry": {
                    "id": 5,
                    "ts": 1000,
                    "source": { "type": "account", "id": "gmail" },
                    "description": "d",
                    "op_type": "t",
                    "undoes": null,
                    "events": [],
                    "shown": false,
                },
            })
        );
    }
}
