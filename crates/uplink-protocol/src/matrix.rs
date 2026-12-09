//! Matrix rooms, their timelines, and messages being sent (SPEC §9).

use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// A room of one account, as uplink numbers it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, TS)]
#[serde(transparent)]
pub struct RoomId(pub i64);

/// A timeline event, as uplink numbers it: in the order sync delivered
/// events, so also the timeline's order.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, TS)]
#[serde(transparent)]
pub struct RoomEventId(pub i64);

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, TS)]
#[serde(transparent)]
pub struct MatrixSendId(pub i64);

/// An invitation to a room, as uplink numbers it: in the order stored.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, TS)]
#[serde(transparent)]
pub struct InvitationId(pub i64);

/// An invitation to a room (SPEC §9.5): of the stripped `m.room.member`
/// event of the account that sync gives, which has no id of its own, nor
/// time.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct Invitation {
    pub id: InvitationId,
    /// Who invited the account, by Matrix id.
    pub inviter: String,
    pub inviter_name: Option<String>,
    /// When it was stored, ms since the Unix epoch.
    pub stored_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct MatrixAccount {
    pub id: String,
    pub mxid: String,
    /// Whether the first sync has completed.
    pub synced: bool,
    /// Whether its homeserver keeps whom follows which threads (MSC4306
    /// thread subscriptions), as it last synced: threads can be followed.
    pub follows: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum Membership {
    Joined,
    Invited,
    Left,
}

/// Joining a room one is invited to, or leaving (or declining) one.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum MembershipChange {
    Join,
    Leave,
}

/// How far a room's unread count counts (`Room::unread`): further would
/// cost a walk of every one, on each list of rooms, of tens of thousands
/// in a busy room never read.
pub const ROOM_UNREAD_COUNTED: u32 = 1000;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct Room {
    pub id: RoomId,
    pub account: String,
    /// The Matrix room id, `!opaque:server`.
    pub room_id: String,
    pub name: String,
    pub encrypted: bool,
    pub membership: Membership,
    /// Messages from others after the read marker (counting those that
    /// could not be decrypted), counted up to [`ROOM_UNREAD_COUNTED`]:
    /// that many is at least as many.
    pub unread: u32,
    /// Of those, of the main timeline and threads, how many notify,
    /// by the account's push rules (SPEC §9.2).
    pub notifying: u32,
    /// The events pinned, in the order pinned (Matrix event ids).
    pub pinned: Vec<String>,
    /// Whether the account may pin and unpin events.
    pub may_pin: bool,
    /// The latest event's time, ms since the Unix epoch.
    pub last_event_ts: Option<i64>,
    /// The latest event the room's main timeline lists: reading the room
    /// marks it read up to that.
    pub latest: Option<RoomEventId>,
    pub read_up_to: Option<ReadMarker>,
    /// Where catching up has got to (`m.fully_read`, SPEC §12.15).
    pub fully_read: Option<ReadMarker>,
    /// Messages from others after it that mention the account: they are
    /// unread however the read marker moved (`is:mention is:new`).
    pub mentions: u32,
    /// What calls for the user (its newest unread notifying message or new
    /// mention), else its latest message of the main timeline or of a
    /// followed thread, as lists of rooms show it (SPEC §12.13).
    pub preview: Option<RoomPreview>,
    /// A change the user asked for that has yet to take effect.
    pub pending: Option<MembershipChange>,
    /// Why the homeserver refused the last change asked for.
    pub membership_error: Option<String>,
    /// Whether the room is a space.
    pub space: bool,
    /// Whether it is a direct chat, by the account's `m.direct` as the
    /// room was last synced.
    pub direct: bool,
    /// `mxc://server/media`: the room's avatar, or of a direct chat without
    /// one, the other user's. Served at
    /// `/api/rooms/{id}/avatar/{server}/{media}`.
    pub avatar: Option<String>,
    /// Of a bridged room, its network, if the bridge gives it an icon.
    pub bridge: Option<Bridge>,
    /// Of a space, the Matrix ids of the rooms it lists, joined or not, in
    /// the space's order.
    pub children: Vec<String>,
    /// `m.room.topic`, if set and not empty.
    pub topic: Option<String>,
    /// Its address (`m.room.canonical_alias`), if it has one.
    pub alias: Option<String>,
    /// How many members have joined, as the homeserver counts them.
    pub joined_members: u64,
    /// Of a space, where the user puts it among the top-level spaces
    /// (MSC3230): its `order`, as asked for if being changed.
    pub space_order: Option<String>,
    /// `mxc://server/media`: the room's notification sound as Element sets it
    /// (SPEC §9.5). Served at `/api/rooms/{id}/sound/{server}/{media}`.
    pub sound: Option<String>,
    /// Its tags (`m.tag`: `m.favourite`, `m.lowpriority`, the user's own
    /// `u.*`), as asked for if being changed, in order.
    pub tags: Vec<String>,
    /// How much of its history is stored, which is what search finds
    /// (SPEC §9.2).
    pub history: RoomHistory,
}

/// How much of a room's history is stored.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum RoomHistory {
    /// All of it, as far back as the account may see.
    Whole,
    /// All of it since `since` (ms since the Unix epoch, the time of the
    /// event just after its latest gap), and of earlier, what was
    /// scrolled to; the rest is being fetched, back to `created`, when
    /// the room was created, if the client knows.
    Fetching { since: i64, created: Option<i64> },
    /// Likewise, but too large to fetch whole: no more is fetched but
    /// what is scrolled to.
    Partial { since: i64 },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum Encryption {
    None,
    Decrypted,
    /// Encrypted, and uplink has not got the key.
    Undecryptable,
}

/// A bridged room's network, by the bridge's state (`m.bridge`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct Bridge {
    /// The protocol's display name, else its id.
    pub name: String,
    /// `mxc://server/media`: the protocol's icon. Served, as the room's
    /// avatar is, at `/api/rooms/{id}/avatar/{server}/{media}`.
    pub icon: String,
}

/// The message a room's row shows, as last edited, including the account's own.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct RoomPreview {
    pub event: RoomEventId,
    /// The stored thread root, as in RoomEvent.thread_root. When present,
    /// the message appears in that thread.
    pub thread_root: Option<RoomEventId>,
    pub sender: String,
    pub sender_name: Option<String>,
    /// `m.room.message`, or `m.room.encrypted` if undecryptable.
    pub kind: String,
    pub msgtype: Option<String>,
    /// `None` if undecryptable.
    pub body: Option<String>,
}

/// A room's messages a query matches (SPEC §8.7).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct RoomHits {
    pub count: u32,
    /// The latest, by the room's timeline.
    pub latest: Box<RoomEvent>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct RoomEvent {
    pub id: RoomEventId,
    /// Where it is in the timeline, which is in this order: events
    /// fetched later may be earlier (SPEC §9.2).
    pub pos: i64,
    /// The Matrix event id, `$opaque`.
    pub event_id: String,
    pub sender: String,
    pub sender_name: Option<String>,
    /// `origin_server_ts`, ms since the Unix epoch.
    pub ts: i64,
    /// The event type, e.g. `m.room.message`.
    pub kind: String,
    /// Of `m.room.message`: `m.text`, `m.notice`, `m.image`, ….
    pub msgtype: Option<String>,
    /// Of `m.room.message`: the plain-text body.
    pub body: Option<String>,
    /// The event as JSON, decrypted if it could be: what clients show of
    /// it beyond the fields here (media, state), and its source.
    pub raw: String,
    pub encryption: Encryption,
    /// Whether the event is redacted: `raw` is as redacted, with
    /// `unsigned.redacted_because`.
    pub redacted: bool,
    /// Of a message, its latest edit by its sender.
    pub edit: Option<EventEdit>,
    /// The reactions to it, by key, in the order first reacted with.
    pub reactions: Vec<Reaction>,
    /// Of a reply (`m.in_reply_to`), the event it answers, if stored.
    pub replied: Option<RepliedEvent>,
    /// Of a message with an HTML `formatted_body`, that, sanitized
    /// (SPEC §9.2).
    pub html: Option<String>,
    /// Of the root of a thread, the thread summed up.
    pub thread: Option<ThreadSummary>,
    /// Of a message of a thread whose root is stored, the root: the
    /// thread lists it, not the main timeline.
    pub thread_root: Option<RoomEventId>,
    /// Whether the account's push rules highlight it: it mentions the
    /// account (by `m.mentions`, its name or `@room`) or a keyword.
    pub highlight: bool,
    /// Whether the account follows the thread it is the root of, or would
    /// be (SPEC §9.2), as asked for if being changed.
    pub followed: bool,
}

/// What a linked page says of itself (OpenGraph), as the homeserver
/// previews it (SPEC §9.8).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct UrlPreview {
    pub title: Option<String>,
    pub description: Option<String>,
    pub site_name: Option<String>,
    /// The page's image, as the homeserver uploaded it: shown by
    /// `/api/rooms/{room}/events/{event}/preview/{server}/{media}?url=`.
    pub image: Option<String>,
    pub image_width: Option<u32>,
    pub image_height: Option<u32>,
}

/// A thread, as its root shows it (SPEC §9.2).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct ThreadSummary {
    /// How many messages it has, but the root.
    pub replies: u32,
    pub latest: RepliedEvent,
}

/// An edit (`m.replace`) of a message.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct EventEdit {
    pub event_id: String,
    /// Ms since the Unix epoch.
    pub ts: i64,
    /// The message's content as edited (`m.new_content`), as JSON.
    pub content: String,
    /// Its HTML `formatted_body`, if it has one, sanitized (SPEC §9.2).
    pub html: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct Reaction {
    /// What is reacted with: usually an emoji, or an image's `mxc:` URI
    /// (MSC4027, a custom reaction), served as media the event names
    /// (SPEC §9.8).
    pub key: String,
    /// The image's name, as `:shortcode:`: the first its reactions give
    /// (MSC4027's `com.beeper.reaction.shortcode`).
    pub shortcode: Option<String>,
    /// Each sender once, in the order they reacted.
    pub senders: Vec<Reactor>,
}

/// An image pack (MSC2545) a room offers to react with (SPEC §9.9).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct ImagePack {
    /// Its `display_name`, else its room's name; `None` of the account's
    /// own, unnamed.
    pub name: Option<String>,
    /// Its images usable as emoji, by shortcode.
    pub images: Vec<PackImage>,
}

/// An image of a pack: served by `/api/rooms/{room}/emotes/{server}/{media}`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct PackImage {
    /// What it is named by, without colons.
    pub shortcode: String,
    /// Its `mxc:` URI.
    pub url: String,
    /// What it shows, in words.
    pub body: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct Reactor {
    pub sender: String,
    pub sender_name: Option<String>,
    /// The reaction's event: redacting it takes the reaction back.
    pub event_id: String,
}

/// The event a reply answers, as the reply shows it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct RepliedEvent {
    pub id: RoomEventId,
    pub event_id: String,
    pub sender: String,
    pub sender_name: Option<String>,
    pub kind: String,
    /// As last edited.
    pub msgtype: Option<String>,
    /// As last edited.
    pub body: Option<String>,
    pub redacted: bool,
}

/// Which part of a room's timeline to list.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum TimelinePage {
    /// The latest events.
    Latest,
    /// Events before this one.
    Before { event: RoomEventId },
    /// Events after this one.
    After { event: RoomEventId },
}

/// Where a Matrix message being sent is (SPEC §9.3). Never unknown: the
/// homeserver deduplicates the transaction id, so it is sent again.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum MatrixSendState {
    /// Waiting for the homeserver; cancelling takes it back.
    Queued,
    /// Being handed to the homeserver.
    Sending,
    /// Accepted; listed until its event is synced back. Cancelled, it is
    /// taken back if `retractable`; if not, or if the homeserver refused
    /// to (`error` says why), that needs a decision: keeping it sent.
    Sent,
    /// Refused by the homeserver; `error` says why. Needs a decision:
    /// cancelling drops it.
    Refused,
    /// Cancelled once sent, and being taken back. Once it is, it is
    /// listed no more.
    TakingBack,
}

/// Where a message is written (SPEC §7.6): a room's box, or that of
/// one of its threads.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct RoomBox {
    pub room: RoomId,
    /// The thread's root; `None` for the room's box.
    pub thread: Option<RoomEventId>,
}

/// What is being written in a box (SPEC §7.6). A box never written to
/// has none: it is empty, at revision 0.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct RoomDraft {
    pub at: RoomBox,
    /// Number of edits applied to the text.
    pub revision: i64,
    /// As typed: Markdown, or a command.
    pub text: String,
    /// The message it replies to, as the timeline lists it.
    pub reply_to: Option<RoomEvent>,
    /// The files to send from this box, in the order attached. Attaching
    /// and detaching leave the text revision as it is.
    pub attachments: Vec<crate::compose::DraftAttachment>,
}

/// A box's text changed by `splice`, making its revision `revision`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct RoomDraftEdited {
    pub at: RoomBox,
    pub revision: i64,
    pub splice: crate::compose::Splice,
}

/// What these rooms' boxes reply to, or their files, changed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct RoomDraftsChanged {
    pub rooms: Vec<RoomId>,
}

/// What a send sends to a room (SPEC §9.3). Events it is of are named
/// by their Matrix ids, which the homeserver knows them by.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum MatrixContent {
    /// A message of text, in `format`.
    Text {
        body: String,
        format: TextFormat,
        /// `m.emote` (`/me`) rather than `m.text`.
        emote: bool,
        /// The event it replies to.
        reply_to: Option<String>,
        /// The account's own message it edits (`m.replace`).
        replaces: Option<String>,
        /// The root of the thread it is of (`m.thread`); then it replies
        /// to the thread's root or one of its messages, if to any.
        thread: Option<String>,
    },
    /// Reacts to an event with `key`, usually an emoji, or an image's
    /// `mxc:` URI named by `shortcode` (MSC4027).
    Reaction {
        event: String,
        key: String,
        shortcode: Option<String>,
    },
    /// Redacts an event: deletes a message, or takes a reaction back.
    Redaction { event: String },
    /// A file uploaded to uplink, sent as an image, a video, audio or a
    /// file, by its type.
    File {
        blob: crate::compose::BlobId,
        name: String,
        mime: String,
        reply_to: Option<String>,
        #[serde(default)]
        caption: Option<FileCaption>,
        #[serde(default)]
        thread: Option<String>,
    },
    /// Names the room (`m.room.name`); empty takes the name away.
    Name { name: String },
    /// Sets the room's topic (`m.room.topic`); empty takes it away.
    Topic { topic: String },
    /// Invites, kicks, bans or unbans `user`, a Matrix user id.
    Member {
        user: String,
        action: MemberAction,
        reason: Option<String>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct FileCaption {
    pub body: String,
    pub format: TextFormat,
}

impl MatrixContent {
    /// Whether, once sent, it is taken back if cancelled (SPEC §6.7,
    /// §9.3), as nearly as Matrix allows: a message, a file, a reaction or
    /// an edit is redacted (others may have seen it; an edit redacted
    /// shows the message as it was). A redaction cannot
    /// be taken back; a name, topic or change to a member is not, yet.
    pub fn retractable(&self) -> bool {
        match self {
            Self::Text { .. } | Self::Reaction { .. } | Self::File { .. } => true,
            Self::Redaction { .. }
            | Self::Name { .. }
            | Self::Topic { .. }
            | Self::Member { .. } => false,
        }
    }
}

/// What a message's text is written in (SPEC §9.3).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum TextFormat {
    /// Markdown, formatted (if it formats anything) as HTML, whose links
    /// to users (`[name](https://matrix.to/#/@user:server)`) mention them.
    Markdown,
    /// Plain text, sent as it is (`/plain`).
    Plain,
    /// HTML, sent as it is (`/html`), whose links to users mention them.
    Html,
}

/// What a send does to a member of the room.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum MemberAction {
    Invite,
    Kick,
    Ban,
    Unban,
}

/// A message being sent, sent and not yet synced back, or sent though
/// cancelled (being taken back, or needing a decision).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct MatrixSend {
    pub id: MatrixSendId,
    pub room: RoomId,
    pub content: MatrixContent,
    pub state: MatrixSendState,
    /// Whether it is to be sent: `false` once cancelled while being
    /// sent, or after.
    pub wanted: bool,
    /// Whether, sent, cancelling it takes it back: see
    /// [`MatrixContent::retractable`].
    pub retractable: bool,
    pub error: Option<String>,
    /// Ms since the Unix epoch.
    pub queued_at: i64,
}

/// A room being joined or left (SPEC §9.7).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct PendingMembership {
    pub room: RoomId,
    pub change: MembershipChange,
    /// The op that asked for it: undoing it keeps the room as it is.
    pub op: crate::compose::PendingOp,
    /// Why the homeserver refused it: it needs a decision, which undoing
    /// the op makes.
    pub refused: Option<String>,
}

/// A change to a space's order among the top-level spaces (MSC3230):
/// from `from`, as it is, to `to`; `None` is no order, which puts the
/// space after those with one.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct SpaceOrderChange {
    pub space: RoomId,
    pub from: Option<String>,
    pub to: Option<String>,
}

/// A room tagged, or untagged.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct RoomTagChange {
    pub room: RoomId,
    pub tag: String,
    pub desired: bool,
}

/// Rooms being tagged or untagged by one op.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct PendingRoomTags {
    /// The op that asked: undoing it puts the tags back.
    pub op: crate::compose::PendingOp,
    /// The changes yet to reach the homeserver.
    pub changes: Vec<RoomTagChange>,
    /// Why the homeserver refused one, if it did: it needs a decision,
    /// which undoing the op makes.
    pub refused: Option<String>,
}

/// A room's event pinned, or unpinned (`m.room.pinned_events`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct PinChange {
    pub room: RoomId,
    /// The event's Matrix id.
    pub event: String,
    pub pinned: bool,
}

/// A thread followed, or unfollowed (MSC4306 thread subscriptions).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct FollowChange {
    pub room: RoomId,
    /// The Matrix id of the thread's root.
    pub root: String,
    pub followed: bool,
}

/// Threads being followed or unfollowed by one op.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct PendingFollows {
    /// The op that asked: undoing it puts the follows back.
    pub op: crate::compose::PendingOp,
    /// The changes yet to reach the homeserver.
    pub changes: Vec<FollowChange>,
    /// Why the homeserver refused one, if it did: it needs a decision,
    /// which undoing the op makes.
    pub refused: Option<String>,
}

/// Events being pinned or unpinned by one op.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct PendingPins {
    /// The op that asked: undoing it puts the pins back.
    pub op: crate::compose::PendingOp,
    /// The changes yet to reach the homeserver.
    pub changes: Vec<PinChange>,
    /// Why the homeserver refused one, if it did: it needs a decision,
    /// which undoing the op makes.
    pub refused: Option<String>,
}

/// Spaces being reordered by one op.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct PendingSpaceOrders {
    /// The op that asked: undoing it puts the spaces back.
    pub op: crate::compose::PendingOp,
    /// The spaces whose order is yet to reach the homeserver.
    pub spaces: Vec<RoomId>,
    /// Why the homeserver refused one, if it did: it needs a decision,
    /// which undoing the op makes.
    pub refused: Option<String>,
}

// ── events ────────────────────────────────────────────────────────────────

/// Rooms appeared, or their name, membership, avatar, children, unread
/// count or read marker changed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct RoomsChanged {
    pub rooms: Vec<RoomId>,
}

/// The room's read marker: the event read up to, and where it is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct ReadMarker {
    pub event: RoomEventId,
    pub pos: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, TS)]
#[serde(transparent)]
pub struct GapId(pub i64);

/// Events missing from a room's timeline (SPEC §9.2), which `FillGap`
/// fetches from the homeserver.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct TimelineGap {
    pub id: GapId,
    /// The listed event the gap is just before; `None` if it is after
    /// every listed event (of a sync that brought only edits, say).
    pub before: Option<RoomEventId>,
}

/// Events missing from a room's timeline were fetched: they fill `gap`,
/// which `left` replaces if they did not all come.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct TimelineFilled {
    pub room: RoomId,
    pub gap: GapId,
    /// Those listed, of the events fetched.
    pub events: Vec<RoomEventId>,
    pub left: Option<TimelineGap>,
}

/// Events were added to the end of a room's timeline.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct TimelineAdded {
    pub room: RoomId,
    pub events: Vec<RoomEventId>,
}

/// What these events of the room show changed: they were edited,
/// reacted to or redacted, or the event they reply to was.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct TimelineChanged {
    pub room: RoomId,
    pub events: Vec<RoomEventId>,
}

/// Who is typing in the room, but the account: all of them, each time.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct Typing {
    pub room: RoomId,
    pub users: Vec<RoomMember>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct RoomMember {
    pub user: String,
    /// Their display name in the room, if they have one.
    pub name: Option<String>,
}

/// Members of the room sent read receipts.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct ReceiptsChanged {
    pub room: RoomId,
}

/// The account's devices, their trust or its key backup changed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct SecurityChanged {
    pub account: String,
}

/// The account's device and its encryption, as its client has them
/// (SPEC §9.4).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct MatrixSecurity {
    pub account: String,
    /// uplink's device.
    pub device_id: String,
    /// Whether the account's cross-signing has signed uplink's device:
    /// others then trust it.
    pub verified: bool,
    /// Whether the device has the account's cross-signing keys (all
    /// three), and so can verify others.
    pub cross_signing: bool,
    pub backup: KeyBackup,
    pub recovery: Recovery,
    /// The account's devices, uplink's among them, most recently seen
    /// first.
    pub devices: Vec<MatrixDevice>,
    /// Verifications of the account's devices with uplink's, going on or
    /// ended since the last began, oldest first.
    pub verifications: Vec<MatrixVerification>,
}

/// A verification of uplink's device with another of the account's, by
/// comparing emoji (SAS), as clients do (SPEC §9.4).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct MatrixVerification {
    pub flow_id: String,
    /// The other device, once known: a request uplink makes goes to every
    /// device of the account, and one answers.
    pub other_device: Option<String>,
    /// Whether uplink asked.
    pub we_started: bool,
    pub phase: VerificationPhase,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum VerificationPhase {
    /// Asked: of the other device, which has not answered yet, or of the
    /// user, who accepts or not.
    Requested,
    /// Accepted; comparing starts.
    Ready,
    /// The devices are exchanging keys.
    Started,
    /// Both devices show these: the user says whether they match.
    Compare {
        emoji: Vec<SasEmoji>,
        decimals: Vec<u16>,
    },
    /// They match here; the other device has yet to say.
    Confirmed,
    Done,
    Cancelled {
        reason: String,
        by_us: bool,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct SasEmoji {
    pub symbol: String,
    pub description: String,
}

/// What the user says of a verification.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum VerificationAnswer {
    /// Of one asked of the user.
    Accept,
    /// The emoji match.
    Confirm,
    /// They do not: the other device may be an impostor's.
    Mismatch,
    Cancel,
}

/// The state of the key backup, which keeps room keys on the homeserver
/// for the account's devices (as the SDK's `BackupState`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum KeyBackup {
    /// Not used by this device: there is none, or it lacks its key.
    Unknown,
    Creating,
    Enabling,
    Resuming,
    Enabled,
    /// Downloading the backup's keys, after enabling it.
    Downloading,
    Disabling,
}

/// Whether the account's secrets are kept in Secret Storage, for devices
/// to recover them (as the SDK's `RecoveryState`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum Recovery {
    Unknown,
    /// All are, and this device has them.
    Enabled,
    Disabled,
    /// Some are, or this device lacks them: recover with the key.
    Incomplete,
}

/// A device of the account.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct MatrixDevice {
    pub device_id: String,
    pub name: Option<String>,
    /// When it was last seen, ms since the Unix epoch, and where from.
    pub last_seen_ts: Option<i64>,
    pub last_seen_ip: Option<String>,
    /// Whether uplink's device trusts it: the account's cross-signing
    /// signed it.
    pub verified: bool,
    /// Whether it is uplink's.
    pub current: bool,
}

/// A room to create (SPEC §9.7).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct NewRoom {
    /// Empty: none.
    pub name: String,
    pub topic: Option<String>,
    /// Matrix user ids to invite.
    pub invite: Vec<String>,
    pub encrypted: bool,
    /// The localpart of the address it is published under, as a public
    /// room anyone may join; else it is private, by invitation.
    pub alias: Option<String>,
}

/// A member of the room: joined, invited, left or banned.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct MemberInfo {
    pub user: String,
    /// Their display name in the room, if they have one.
    pub name: Option<String>,
    pub membership: MemberState,
    /// Their power level in the room; `None` for a creator of a room of
    /// version 12 or later, whose power is above any.
    pub power: Option<i64>,
    /// Whether the account may kick them, and ban them (unbanning needs
    /// both), as its power is above theirs and the room's levels say.
    pub kickable: bool,
    pub bannable: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum MemberState {
    Joined,
    Invited,
    Knocking,
    Left,
    Banned,
}

/// What the account may do in the room, as its power levels say.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct RoomPowers {
    pub invite: bool,
    pub name: bool,
    pub topic: bool,
}

/// How far a member of the room (not the account) has read.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct MemberReceipt {
    pub member: RoomMember,
    /// The stored event their receipt is for, and where it is.
    pub event: RoomEventId,
    pub pos: i64,
    /// When they read it, ms since the Unix epoch, if the receipt says.
    pub ts: Option<i64>,
}

/// Messages being sent to these rooms were added, changed state or went.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct MatrixSendsChanged {
    pub rooms: Vec<RoomId>,
}
