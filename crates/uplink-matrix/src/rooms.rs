//! Rooms and their timelines as synced, and the read marker (SPEC §9.2,
//! §9.5).
//!
//! The read marker is desired state (§6.6): marking a room read moves it
//! locally, and the account's sync task sends a read receipt for it.
//! Receipts only move forward, so undoing a mark-read moves the marker
//! back in uplink only. A receipt of the account's own from another device
//! moves the marker forward.
//!
//! Timelines fold edits, reactions and redactions into the events they
//! are of, when those are stored (SPEC §9.2).

use anyhow::{bail, ensure, Context, Result};
use matrix_sdk::{
    ruma::{
        canonical_json::{self, CanonicalJsonObject, RedactedBecause},
        room_version_rules::RedactionRules,
        RoomVersionId,
    },
    ROOM_VERSION_RULES_FALLBACK,
};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use uplink_protocol::{
    matrix::{
        Bridge, Encryption, EventEdit, GapId, MatrixSendsChanged, Membership, Reaction, Reactor,
        ReadMarker, RepliedEvent, Room, RoomEvent, RoomEventId, RoomHistory, RoomId, RoomPreview,
        RoomsChanged, ThreadSummary, TimelineAdded, TimelineChanged, TimelineFilled, TimelineGap,
        TimelinePage,
    },
    ServerEvent, TxLogId,
};
use uplink_storage::rusqlite::{
    self, params, types::Type, Connection, OptionalExtension, Row, Transaction,
};
use uplink_tx_log::{Applied, Conflict, Inverse, Observation, Observed, Op};

use crate::{
    html, image_packs,
    membership::{self, parse_desired, parse_membership},
    notification_sound, outbox, pins, room_tags, send,
    service::ConfiguredAccount,
    space_order,
};

pub const ACCOUNT_KIND: &str = "matrix";

/// What a custom reaction's image is named in its content (MSC4027).
pub const REACTION_SHORTCODE: &str = "com.beeper.reaction.shortcode";

/// Of a reaction `e`, in SQL, its [`REACTION_SHORTCODE`], if a string
/// naming an image: bridges (mautrix-slack) give one with emoji too,
/// which an emoji's reaction would only be refused for sending back.
pub const SHORTCODE: &str =
    "CASE WHEN json_type(e.raw_json, '$.content.\"com.beeper.reaction.shortcode\"') = 'text'
    AND substr(json_extract(e.raw_json, '$.content.\"m.relates_to\".key'), 1, 6) = 'mxc://'
  THEN json_extract(e.raw_json, '$.content.\"com.beeper.reaction.shortcode\"') END";

// ── sync ──────────────────────────────────────────────────────────────────

/// `account.sync_state` of a Matrix account.
#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SyncState {
    /// The `since` token to sync from next.
    pub next_batch: String,
    /// Whether the homeserver keeps thread subscriptions (MSC4306), as it
    /// said then: threads can be followed (SPEC §9.2).
    #[serde(default)]
    pub follows: bool,
}

/// What a sync response changed. Sync responses that change nothing uplink
/// stores are not recorded, so the token in `account.sync_state` may lag:
/// syncing again from it delivers nothing new.
#[derive(Debug, Serialize)]
pub struct Synced {
    pub next_batch: String,
    /// The last entry before the sync request was sent (SPEC §6.6.2).
    pub as_of: TxLogId,
    pub rooms: Vec<ObservedRoom>,
    /// Whether the homeserver keeps thread subscriptions (MSC4306).
    pub follows: bool,
    /// What the account's account data says of image packs, if the
    /// response changed it (or is the first). Not in the log: it is
    /// stored.
    #[serde(skip)]
    pub packs: Option<image_packs::AccountPacks>,
}

#[derive(Debug, Serialize)]
pub struct ObservedRoom {
    pub room_id: String,
    pub name: String,
    pub encrypted: bool,
    pub membership: Membership,
    /// Whether the room is a space (of type `m.space`).
    pub space: bool,
    /// Whether it is a direct chat, by the account's `m.direct`.
    pub direct: bool,
    /// `mxc://` URI: the room's avatar, or of a direct chat without one,
    /// the other user's.
    pub avatar: Option<String>,
    /// Of a bridged room, its network (`bridge::parse`).
    pub bridge: Option<Bridge>,
    /// Of a space, the rooms it lists.
    pub children: Vec<SpaceChild>,
    /// Its MSC3230 order among the top-level spaces (`None` if none or
    /// invalid), if the response told it.
    pub space_order: Option<Option<String>>,
    /// Element's notification sound (`notification_sound`), if the response told it.
    pub sound: Option<Option<String>>,
    /// Its tags (`m.tag`), as the homeserver has them, if the response
    /// told them.
    pub tags: Option<Vec<String>>,
    /// `m.room.topic`, if set and not empty.
    pub topic: Option<String>,
    /// Its address, `m.room.canonical_alias`, if it has one.
    pub alias: Option<String>,
    /// The events pinned (`m.room.pinned_events`), in its order.
    pub pinned: Vec<String>,
    /// Whether the account may pin and unpin events, by the room's power
    /// levels.
    pub may_pin: bool,
    /// How many members have joined, as the homeserver counts them.
    pub joined_members: u64,
    /// When it was created (its `m.room.create`'s time, ms), if the client
    /// has that event: not of rooms invited to.
    pub created: Option<i64>,
    /// The room version, whose rules redact its events: the SDK's
    /// fallback if it does not know.
    pub version: String,
    /// Timeline events, in order. Not in the log: they are stored.
    #[serde(skip)]
    pub events: Vec<ObservedEvent>,
    /// Whether events since the last sync were left out: a gap before
    /// those of `events` (SPEC §9.2).
    pub limited: bool,
    /// Events the account's own read receipts in the response are for.
    pub own_receipts: Vec<String>,
    /// Of its threaded read receipts (MSC3771), the thread's root and the
    /// event, each.
    pub own_thread_receipts: Vec<(String, String)>,
    /// The event the account's `m.fully_read` is at, if it has one.
    pub fully_read: Option<String>,
    /// Of a room invited to, the invitation: of no other.
    pub invitation: Option<ObservedInvitation>,
    /// Its image packs, by state key, in its order. Not in the log: they
    /// are stored.
    #[serde(skip)]
    pub image_packs: Vec<(String, image_packs::Pack)>,
}

/// An invitation, as the stripped `m.room.member` event of the account
/// says (SPEC §9.5).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ObservedInvitation {
    /// Who sent it, by Matrix id.
    pub inviter: String,
    /// Their display name in the room, if the client has it.
    pub inviter_name: Option<String>,
}

/// A room a space lists, by an `m.space.child` event with `via`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct SpaceChild {
    pub room_id: String,
    /// The event's `order`, if it is valid: at most 50 characters, from
    /// `\x20` to `\x7E`.
    pub order: Option<String>,
}

impl SpaceChild {
    /// Reads a space's `m.space.child` event; `None` if it lists no room
    /// (it has no `via`, as one that removes a child).
    pub fn parse(raw: &str) -> Result<Option<Self>> {
        let event: serde_json::Value = serde_json::from_str(raw).context("event JSON")?;
        let room_id = event["state_key"]
            .as_str()
            .with_context(|| format!("m.space.child without a state key: {raw}"))?;
        let content = &event["content"];
        let listed = content["via"].as_array().is_some_and(|via| !via.is_empty());
        Ok(listed.then(|| Self {
            room_id: room_id.to_owned(),
            order: space_order::parse(content),
        }))
    }
}

#[derive(Debug, Clone)]
pub struct ObservedEvent {
    pub event_id: String,
    pub sender: String,
    pub sender_name: Option<String>,
    pub ts: i64,
    pub kind: String,
    pub msgtype: Option<String>,
    pub body: Option<String>,
    pub raw: String,
    pub encryption: Encryption,
    /// What it relates to (V0025).
    pub relation: Relation,
    /// What the account's push rules make of it (V0032).
    pub push: Push,
}

/// What the account's push rules make of an event, as its client
/// evaluates them: whether it notifies, and whether it highlights. Not
/// evaluated, neither.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Push {
    pub notify: bool,
    pub highlight: bool,
}

impl Push {
    pub fn of(actions: Option<&[matrix_sdk::ruma::push::Action]>) -> Self {
        let actions = actions.unwrap_or_default();
        Self {
            notify: actions.iter().any(|a| a.should_notify()),
            highlight: actions.iter().any(|a| a.is_highlight()),
        }
    }
}

/// What an event relates to, by its JSON (V0025).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Relation {
    pub rel_type: Option<String>,
    pub relates_to: Option<String>,
    pub reply_to: Option<String>,
    pub redacts: Option<String>,
    pub redacted: bool,
}

impl Relation {
    fn of(event: &serde_json::Value) -> Self {
        let relates = &event["content"]["m.relates_to"];
        let text = |value: &serde_json::Value| value.as_str().map(str::to_owned);
        Self {
            rel_type: text(&relates["rel_type"]),
            relates_to: text(&relates["event_id"]),
            reply_to: text(&relates["m.in_reply_to"]["event_id"]),
            // In the content from room version 11, at the top level before.
            redacts: (event["type"] == "m.room.redaction")
                .then(|| text(&event["content"]["redacts"]).or_else(|| text(&event["redacts"])))
                .flatten(),
            redacted: event["unsigned"]["redacted_because"].is_object(),
        }
    }
}

impl ObservedEvent {
    /// Reads what uplink stores of an event from its JSON (decrypted, if it
    /// was encrypted and could be). Fails only if the JSON is not a room
    /// event at all; any content is fine.
    pub fn parse(raw: &str, sender_name: Option<String>, encryption: Encryption) -> Result<Self> {
        let event: serde_json::Value = serde_json::from_str(raw).context("event JSON")?;
        let field = |name: &str| {
            event[name]
                .as_str()
                .map(str::to_owned)
                .with_context(|| format!("event has no {name}: {raw}"))
        };
        let kind = field("type")?;
        let (msgtype, body) = message_text(&kind, &event["content"]);
        Ok(Self {
            event_id: field("event_id")?,
            sender: field("sender")?,
            sender_name,
            ts: event["origin_server_ts"]
                .as_i64()
                .with_context(|| format!("event has no origin_server_ts: {raw}"))?,
            msgtype,
            body,
            kind,
            relation: Relation::of(&event),
            raw: raw.to_owned(),
            encryption,
            push: Push::default(),
        })
    }
}

/// Of an `m.room.message` event's `content`, the `msgtype` and plain-text
/// `body`.
fn message_text(kind: &str, content: &serde_json::Value) -> (Option<String>, Option<String>) {
    if kind != "m.room.message" {
        return (None, None);
    }
    let text = |name: &str| content[name].as_str().map(str::to_owned);
    (text("msgtype"), text("body"))
}

fn encryption_str(encryption: Encryption) -> &'static str {
    match encryption {
        Encryption::None => "none",
        Encryption::Decrypted => "decrypted",
        Encryption::Undecryptable => "undecryptable",
    }
}

/// The room's name, as stored.
pub(crate) fn name(conn: &Connection, room: RoomId) -> Result<String> {
    conn.query_row(
        "SELECT name FROM matrix_room WHERE id = ?1",
        [room.0],
        |r| r.get(0),
    )
    .with_context(|| format!("no room {}", room.0))
}

impl Observation for Synced {
    const KIND: &'static str = "matrix.synced";

    fn apply(self, account: &str, tx: &Transaction) -> Result<Observed> {
        tx.execute(
            // What is sent from now on is news (SPEC §12.15).
            "INSERT INTO account (id, kind, news_since)
             VALUES (?1, ?2, CAST(unixepoch('subsec') * 1000 AS INTEGER))
             ON CONFLICT (id) DO NOTHING",
            [account, ACCOUNT_KIND],
        )?;
        let kind: String =
            tx.query_row("SELECT kind FROM account WHERE id = ?1", [account], |r| {
                r.get(0)
            })?;
        ensure!(
            kind == ACCOUNT_KIND,
            "account {account} is a {kind} account"
        );

        // What the account's first sync stores is no news (SPEC §12.15).
        let first: bool = tx.query_row(
            "SELECT sync_state IS NULL FROM account WHERE id = ?1",
            [account],
            |r| r.get(0),
        )?;
        let pending = outbox::pending_rooms(tx, account)?;
        let mut events = vec![];
        let mut changed_rooms = vec![];
        let mut sent = vec![];
        let mut added_total = 0;
        for room in self.rooms {
            ensure!(
                (room.membership == Membership::Invited) == room.invitation.is_some(),
                "room {} is {:?}, with an invitation: {:?}",
                room.room_id,
                room.membership,
                room.invitation
            );
            let (id, upserted) = upsert_room(tx, account, &room, self.as_of)?;
            let member = membership::observe(tx, id, room.membership, self.as_of)?;
            let tagged = match &room.tags {
                Some(tags) => room_tags::observe(tx, id, tags, self.as_of)?,
                None => false,
            };
            image_packs::observe_room(tx, account, id, &room.image_packs)?;
            let invited = observe_invitation(tx, id, room.invitation.as_ref(), !first)?;
            let ordered = match &room.space_order {
                Some(order) => space_order::observe(tx, id, order.clone(), self.as_of)?,
                None => false,
            };
            let sounded = match &room.sound {
                Some(sound) => notification_sound::observe(tx, id, sound.as_deref())?,
                None => false,
            };
            let pinned = pins::observe(tx, id, &room.pinned, self.as_of)?;
            let changed = set_children(tx, id, &room.children)?
                || upserted
                || member
                || tagged
                || invited
                || ordered
                || sounded
                || pinned;
            let positions = synced_positions(tx, id, room.events.len())?;
            let inserted = insert_events(tx, id, &room.events, &positions)?;
            if let (true, Some(Some(first))) = (room.limited, inserted.first()) {
                tx.execute(
                    "INSERT INTO matrix_gap (room, before_event) VALUES (?1, ?2)",
                    params![id.0, first.0],
                )?;
            }
            let added: Vec<RoomEventId> = inserted.into_iter().flatten().collect();
            let redacted = redact(tx, id, &room.version, &added)?;
            let mut touched = touched(tx, &added, &redacted)?;
            // A member's new name names their messages that had none.
            add_touched(&mut touched, name_unnamed(tx, id, &added)?);
            if send::sends_synced(tx, id)? {
                sent.push(id);
            }
            let read = observe_receipts(tx, id, &room.own_receipts)?
                | observe_thread_receipts(tx, id, &room.own_thread_receipts)?
                | observe_fully_read(tx, id, room.fully_read.as_deref())?;
            if changed || read || !added.is_empty() || !redacted.is_empty() {
                changed_rooms.push(id);
            }
            if !added.is_empty() {
                added_total += added.len();
                events.push(ServerEvent::TimelineAdded(TimelineAdded {
                    room: id,
                    events: added,
                }));
            }
            if !touched.is_empty() {
                events.push(ServerEvent::TimelineChanged(TimelineChanged {
                    room: id,
                    events: touched,
                }));
            }
        }
        if let Some(packs) = &self.packs {
            image_packs::observe_account(tx, account, packs)?;
        }
        if !changed_rooms.is_empty() {
            events.push(ServerEvent::RoomsChanged(RoomsChanged {
                rooms: changed_rooms,
            }));
        }
        let outbox_changed = !sent.is_empty() || outbox::pending_rooms(tx, account)? != pending;
        if !sent.is_empty() {
            events.push(ServerEvent::MatrixSendsChanged(MatrixSendsChanged {
                rooms: sent,
            }));
        }
        if outbox_changed {
            events.push(outbox::outbox_changed(account));
        }
        let state = serde_json::to_string(&SyncState {
            next_batch: self.next_batch,
            follows: self.follows,
        })?;
        tx.execute(
            "UPDATE account SET sync_state = ?1 WHERE id = ?2",
            params![state, account],
        )?;
        Ok(Observed {
            description: match added_total {
                0 => "Synced rooms".to_owned(),
                1 => "Received 1 event".to_owned(),
                n => format!("Received {n} events"),
            },
            events,
        })
    }
}

/// The room's id, and whether it is new or its name, encryption, type,
/// avatar, bridge, topic, address, power to pin, member count or
/// being a direct chat changed. A new room's membership is as observed by
/// a request sent after `as_of`; an existing one's is the caller's to
/// observe.
fn upsert_room(
    tx: &Transaction,
    account: &str,
    room: &ObservedRoom,
    as_of: TxLogId,
) -> Result<(RoomId, bool)> {
    type Stored = (
        i64,
        String,
        bool,
        bool,
        Option<String>,
        Option<String>,
        u64,
        bool,
        bool,
        Option<String>,
        Option<i64>,
        Option<String>,
        Option<String>,
    );
    let (bridge_name, bridge_icon) = match &room.bridge {
        Some(b) => (Some(&b.name), Some(&b.icon)),
        None => (None, None),
    };
    let existing: Option<Stored> = tx
        .query_row(
            "SELECT id, name, encrypted, space, avatar, topic, joined_members,
                    may_pin, direct, alias, created, bridge_name, bridge_icon
             FROM matrix_room WHERE account_id = ?1 AND room_id = ?2",
            [account, &room.room_id],
            |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                    r.get(6)?,
                    r.get(7)?,
                    r.get(8)?,
                    r.get(9)?,
                    r.get(10)?,
                    r.get(11)?,
                    r.get(12)?,
                ))
            },
        )
        .optional()?;
    Ok(match existing {
        Some((
            id,
            name,
            encrypted,
            space,
            avatar,
            topic,
            joined,
            may_pin,
            direct,
            alias,
            created,
            old_bridge_name,
            old_bridge_icon,
        )) => {
            let changed = name != room.name
                || encrypted != room.encrypted
                || space != room.space
                || avatar != room.avatar
                || topic != room.topic
                || joined != room.joined_members
                || may_pin != room.may_pin
                || direct != room.direct
                || alias != room.alias
                || created != room.created
                || old_bridge_name.as_ref() != bridge_name
                || old_bridge_icon.as_ref() != bridge_icon;
            if changed {
                tx.execute(
                    "UPDATE matrix_room SET name = ?1, encrypted = ?2,
                       space = ?3, avatar = ?4, topic = ?5, joined_members = ?6,
                       may_pin = ?8, direct = ?9, alias = ?10, created = ?11,
                       bridge_name = ?12, bridge_icon = ?13
                     WHERE id = ?7",
                    params![
                        room.name,
                        room.encrypted,
                        room.space,
                        room.avatar,
                        room.topic,
                        room.joined_members,
                        id,
                        room.may_pin,
                        room.direct,
                        room.alias,
                        room.created,
                        bridge_name,
                        bridge_icon,
                    ],
                )?;
            }
            (RoomId(id), changed)
        }
        None => {
            let id = tx.query_row(
                "INSERT INTO matrix_room
                   (account_id, room_id, name, encrypted, membership_field, space, avatar, topic,
                    joined_members, may_pin, direct, alias, created,
                    bridge_name, bridge_icon)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)
                 RETURNING id",
                params![
                    account,
                    room.room_id,
                    room.name,
                    room.encrypted,
                    membership::new_field(room.membership, as_of),
                    room.space,
                    room.avatar,
                    room.topic,
                    room.joined_members,
                    room.may_pin,
                    room.direct,
                    room.alias,
                    room.created,
                    bridge_name,
                    bridge_icon,
                ],
                |r| r.get(0),
            )?;
            (RoomId(id), true)
        }
    })
}

/// Keeps the room's invitation while it is invited to (`invitation`), as
/// the first sync to tell of it does: a later one is of the same, unless
/// the room was left meanwhile. Returns whether it changed.
fn observe_invitation(
    tx: &Transaction,
    room: RoomId,
    invitation: Option<&ObservedInvitation>,
    news: bool,
) -> Result<bool> {
    let changed = match invitation {
        Some(invitation) => tx.execute(
            "INSERT INTO matrix_invitation (room, inviter, inviter_name, stored_at, news)
             VALUES (?1, ?2, ?3, CAST(unixepoch('subsec') * 1000 AS INTEGER), ?4)
             ON CONFLICT (room) DO NOTHING",
            params![room.0, invitation.inviter, invitation.inviter_name, news],
        )?,
        None => tx.execute("DELETE FROM matrix_invitation WHERE room = ?1", [room.0])?,
    };
    Ok(changed > 0)
}

/// Records the rooms the space lists; returns whether they changed.
fn set_children(tx: &Transaction, space: RoomId, children: &[SpaceChild]) -> Result<bool> {
    let stored: Vec<(String, Option<String>)> = tx
        .prepare(
            "SELECT child, child_order FROM matrix_space_child WHERE space = ?1 ORDER BY child",
        )?
        .query_map([space.0], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<Result<_, _>>()?;
    let mut observed: Vec<(String, Option<String>)> = children
        .iter()
        .map(|c| (c.room_id.clone(), c.order.clone()))
        .collect();
    observed.sort();
    if stored == observed {
        return Ok(false);
    }
    tx.execute("DELETE FROM matrix_space_child WHERE space = ?1", [space.0])?;
    let mut insert = tx.prepare(
        "INSERT INTO matrix_space_child (space, child, child_order) VALUES (?1, ?2, ?3)",
    )?;
    for (child, order) in observed {
        insert.execute(params![space.0, child, order])?;
    }
    Ok(true)
}

/// How far apart synced events are placed: the room for events
/// backfilled into a gap between two.
const SPACING: i64 = 1 << 20;

/// Positions for `n` events synced to the end of the room's timeline.
fn synced_positions(tx: &Transaction, room: RoomId, n: usize) -> Result<Vec<i64>> {
    let last: i64 = tx.query_row(
        "SELECT coalesce(max(pos), 0) FROM matrix_event WHERE room = ?1",
        [room.0],
        |r| r.get(0),
    )?;
    Ok((1..=n as i64).map(|i| last + i * SPACING).collect())
}

/// Of an event of room `?1` sent at `ts` (SQL), whether it is news: sent
/// once uplink began to sync the room's account (`account.news_since`,
/// SPEC §12.15). Only news notifies or highlights: the history a first
/// sync or filling a gap stores, however late, is not, though the push
/// rules evaluate it as any.
fn news(ts: &str) -> String {
    format!(
        "({ts} >= (SELECT a.news_since FROM matrix_room r JOIN account a ON a.id = r.account_id
                   WHERE r.id = ?1))"
    )
}

/// Stores the events not stored yet, at `positions`; returns, of each,
/// its id if it was stored now.
fn insert_events(
    tx: &Transaction,
    room: RoomId,
    events: &[ObservedEvent],
    positions: &[i64],
) -> Result<Vec<Option<RoomEventId>>> {
    assert_eq!(events.len(), positions.len());
    let mut insert = tx.prepare(&format!(
        "INSERT INTO matrix_event
           (room, event_id, sender, sender_name, ts, type, msgtype, body, raw_json, encryption,
            rel_type, relates_to, reply_to, redacts, redacted, pos, notify, highlight)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16,
                 ?17 AND {news}, ?18 AND {news})
         ON CONFLICT (room, event_id) DO NOTHING
         RETURNING id",
        news = news("?5"),
    ))?;
    let mut added = vec![];
    for (e, pos) in events.iter().zip(positions) {
        let r = &e.relation;
        let id = insert
            .query_row(
                params![
                    room.0,
                    e.event_id,
                    e.sender,
                    e.sender_name,
                    e.ts,
                    e.kind,
                    e.msgtype,
                    e.body,
                    e.raw,
                    encryption_str(e.encryption),
                    r.rel_type,
                    r.relates_to,
                    r.reply_to,
                    r.redacts,
                    r.redacted,
                    pos,
                    e.push.notify,
                    e.push.highlight,
                ],
                |r| r.get(0),
            )
            .optional()?;
        added.push(id.map(RoomEventId));
    }
    Ok(added)
}

/// Redacts, as the room `version`'s rules do, the events that the
/// redactions just stored (`added`, of the room's events) redact, and
/// those just stored that a redaction stored before redacts (it may come
/// before what it redacts); returns them. Only what was just stored is
/// looked at, not every redaction of the room (those of before V0025,
/// stored without redacting, were redacted as rooms synced since).
fn redact(
    tx: &Transaction,
    room: RoomId,
    version: &str,
    added: &[RoomEventId],
) -> Result<Vec<RoomEventId>> {
    let added = serde_json::to_string(&added.iter().map(|e| e.0).collect::<Vec<_>>())?;
    let pending: Vec<(i64, String, String)> = tx
        .prepare(
            "SELECT t.id, t.raw_json, r.raw_json
             FROM matrix_event r JOIN matrix_event t ON t.room = r.room AND t.event_id = r.redacts
             WHERE r.id IN (SELECT value FROM json_each(?2)) AND r.redacts IS NOT NULL
               AND NOT t.redacted
             UNION
             -- Of each, a look-up, not a join, which SQLite would walk by
             -- every redaction of the room.
             SELECT id, raw_json, redaction FROM
               (SELECT t.id, t.raw_json,
                       (SELECT r.raw_json FROM matrix_event r
                        WHERE r.room = t.room AND r.redacts = t.event_id
                        ORDER BY r.id LIMIT 1) AS redaction
                FROM matrix_event t
                WHERE t.id IN (SELECT value FROM json_each(?2)) AND t.room = ?1
                  AND NOT t.redacted)
             WHERE redaction IS NOT NULL",
        )?
        .query_map(params![room.0, added], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?))
        })?
        .collect::<Result<_, _>>()?;
    let rules = RoomVersionId::try_from(version)
        .ok()
        .and_then(|v| v.rules())
        .unwrap_or(ROOM_VERSION_RULES_FALLBACK);
    let mut redacted = vec![];
    for (id, raw, redaction) in pending {
        let raw = redacted_json(&raw, &redaction, &rules.redaction)
            .with_context(|| format!("redacting event {id}"))?;
        tx.execute(
            "UPDATE matrix_event SET raw_json = ?1, redacted = 1, msgtype = NULL, body = NULL
             WHERE id = ?2",
            params![raw, id],
        )?;
        redacted.push(RoomEventId(id));
    }
    Ok(redacted)
}

/// The event JSON `raw` as `redaction` redacts it, by `rules`.
pub(crate) fn redacted_json(raw: &str, redaction: &str, rules: &RedactionRules) -> Result<String> {
    let because = RedactedBecause::from_json(serde_json::from_str(redaction)?);
    match serde_json::from_str::<CanonicalJsonObject>(raw) {
        Ok(event) => Ok(serde_json::to_string(&canonical_json::redact(
            event,
            rules,
            Some(because),
        )?)?),
        // Homeservers allow only canonical JSON in events, so only the
        // payload of an encrypted one can be otherwise (a float, say).
        // That is a message-like event, of which redaction keeps no
        // content.
        Err(_) => {
            let mut event: serde_json::Value = serde_json::from_str(raw)?;
            event["content"] = serde_json::json!({});
            event["unsigned"] = serde_json::json!({
                "redacted_because": serde_json::from_str::<serde_json::Value>(redaction)?,
            });
            Ok(event.to_string())
        }
    }
}

/// The room's listed events whose display `added` and `redacted` changed
/// (but those added): the events added or redacted reactions are of; the
/// roots of threads they are of, which sum their threads up; those whose
/// content changed (redacted, or of edits added or redacted), the replies
/// to those, which show what they reply to, and the roots of threads of
/// which they are, whose latest message may be one; and the messages of
/// threads whose roots were added, which go from the main timeline to
/// the thread.
/// Names the room's messages whose sender had no name when they were
/// sent (a member joined before they were named, as a bridge's members
/// can be) by the name they were given next: that of their first later
/// member event with one (SPEC §9.2). Of what `added` can name: those of
/// them, and of the members they name, those before (others before a
/// stored name were named as it was stored). The others named, which
/// were stored before.
fn name_unnamed(tx: &Transaction, room: RoomId, added: &[RoomEventId]) -> Result<Vec<RoomEventId>> {
    const NEXT_NAME: &str = "FROM matrix_event m
         WHERE m.room = e.room AND m.member = e.sender AND m.member_name IS NOT NULL
           AND m.pos > e.pos";
    let set_name = format!(
        "UPDATE matrix_event AS e
         SET sender_name = (SELECT m.member_name {NEXT_NAME} ORDER BY m.pos LIMIT 1)"
    );
    let added_json = serde_json::to_string(&added.iter().map(|e| e.0).collect::<Vec<_>>())?;
    tx.prepare_cached(&format!(
        "{set_name}
         WHERE e.id IN (SELECT value FROM json_each(?1)) AND e.sender_name IS NULL
           AND EXISTS (SELECT 1 {NEXT_NAME})"
    ))?
    .execute([&added_json])?;
    // Of each member an added event names, the latest such event.
    let naming: Vec<(String, i64)> = tx
        .prepare_cached(
            "SELECT member, max(pos) FROM matrix_event
             WHERE id IN (SELECT value FROM json_each(?1)) AND member_name IS NOT NULL
             GROUP BY member",
        )?
        .query_map([&added_json], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<Result<_, _>>()?;
    let mut before = tx.prepare_cached(&format!(
        "{set_name}
         WHERE e.room = ?1 AND e.sender = ?2 AND e.sender_name IS NULL AND e.pos < ?3
         RETURNING id"
    ))?;
    let mut named = vec![];
    for (member, pos) in naming {
        for id in before.query_map(params![room.0, member, pos], |r| r.get(0))? {
            let id = RoomEventId(id?);
            if !added.contains(&id) {
                named.push(id);
            }
        }
    }
    Ok(named)
}

/// `touched`, and `more` not already among them.
fn add_touched(touched: &mut Vec<RoomEventId>, more: Vec<RoomEventId>) {
    for id in more {
        if !touched.contains(&id) {
            touched.push(id);
        }
    }
}

fn touched(
    tx: &Transaction,
    added: &[RoomEventId],
    redacted: &[RoomEventId],
) -> Result<Vec<RoomEventId>> {
    let mut target = tx.prepare(
        "SELECT t.id, e.rel_type FROM matrix_event e JOIN matrix_event t
           ON t.room = e.room AND t.event_id = e.relates_to
         WHERE e.id = ?1 AND e.rel_type IN ('m.replace', 'm.annotation', 'm.thread')",
    )?;
    let mut touched = std::collections::BTreeSet::new();
    let mut content_changed: Vec<RoomEventId> = redacted.to_vec();
    for event in added.iter().chain(redacted) {
        let of: Option<(i64, String)> = target
            .query_row([event.0], |r| Ok((r.get(0)?, r.get(1)?)))
            .optional()?;
        if let Some((of, rel_type)) = of {
            touched.insert(RoomEventId(of));
            if rel_type == "m.replace" {
                content_changed.push(RoomEventId(of));
            }
        }
    }
    let mut replies = tx.prepare(
        "SELECT r.id FROM matrix_event e JOIN matrix_event r
           ON r.room = e.room AND r.reply_to = e.event_id
         WHERE e.id = ?1
         UNION
         SELECT t.id FROM matrix_event e JOIN matrix_event t
           ON t.room = e.room AND t.event_id = e.relates_to
         WHERE e.id = ?1 AND e.rel_type = 'm.thread'",
    )?;
    let mut of_thread = tx.prepare(
        "SELECT m.id FROM matrix_event t JOIN matrix_event m
           ON m.room = t.room AND m.relates_to = t.event_id
         WHERE t.id = ?1 AND m.rel_type = 'm.thread'",
    )?;
    for event in content_changed {
        touched.insert(event);
        for reply in replies.query_map([event.0], |r| r.get(0))? {
            touched.insert(RoomEventId(reply?));
        }
    }
    for event in added {
        for message in of_thread.query_map([event.0], |r| r.get(0))? {
            touched.insert(RoomEventId(message?));
        }
    }
    for event in added {
        touched.remove(event);
    }
    let touched = serde_json::to_string(&touched.into_iter().map(|e| e.0).collect::<Vec<_>>())?;
    Ok(tx
        .prepare(&format!(
            "SELECT e.id FROM matrix_event e
             WHERE e.id IN (SELECT value FROM json_each(?1)) AND {LISTED} ORDER BY e.pos"
        ))?
        .query_map([touched], |r| Ok(RoomEventId(r.get(0)?)))?
        .collect::<Result<_, _>>()?)
}

/// Moves the read marker forward to the latest of the events the
/// account's own receipts are for, if that is past the latest receipt
/// already sent or observed; returns whether it moved.
fn observe_receipts(tx: &Transaction, room: RoomId, receipts: &[String]) -> Result<bool> {
    // The latest, by position.
    let mut latest: Option<(i64, i64)> = None;
    for event_id in receipts {
        let event: Option<(i64, i64)> = tx
            .query_row(
                "SELECT pos, id FROM matrix_event WHERE room = ?1 AND event_id = ?2",
                params![room.0, event_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        latest = latest.max(event);
    }
    let Some((pos, latest)) = latest else {
        return Ok(false);
    };
    Ok(tx.execute(
        &format!(
            "UPDATE matrix_room
             SET read_pushed = ?1,
                 read_up_to = CASE WHEN {up_to} IS NULL OR {up_to} < ?3 THEN ?1 ELSE read_up_to END
             WHERE id = ?2 AND ({pushed} IS NULL OR {pushed} < ?3)",
            up_to = pos_of("read_up_to"),
            pushed = pos_of("read_pushed"),
        ),
        params![latest, room.0, pos],
    )? > 0)
}

/// Moves each thread's read marker forward to the event of the account's
/// own receipt of it (`(root, event)`), if past the latest receipt of it
/// already sent or observed; returns whether one moved.
fn observe_thread_receipts(
    tx: &Transaction,
    room: RoomId,
    receipts: &[(String, String)],
) -> Result<bool> {
    let mut moved = false;
    for (root, event_id) in receipts {
        let Some((pos, event)) = tx
            .query_row(
                "SELECT pos, id FROM matrix_event WHERE room = ?1 AND event_id = ?2",
                params![room.0, event_id],
                |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)),
            )
            .optional()?
        else {
            continue;
        };
        tx.execute(
            "INSERT INTO matrix_thread_read (room, root) VALUES (?1, ?2)
             ON CONFLICT (room, root) DO NOTHING",
            params![room.0, root],
        )?;
        moved |= tx.execute(
            &format!(
                "UPDATE matrix_thread_read
                 SET read_pushed = ?1,
                     read_up_to = CASE WHEN {up_to} IS NULL OR {up_to} < ?4
                                  THEN ?1 ELSE read_up_to END
                 WHERE room = ?2 AND root = ?3 AND ({pushed} IS NULL OR {pushed} < ?4)",
                up_to = pos_of("read_up_to"),
                pushed = pos_of("read_pushed"),
            ),
            params![event, room.0, root, pos],
        )? > 0;
    }
    Ok(moved)
}

/// Moves the fully-read marker forward to the event the account's
/// `m.fully_read` is at, if that is past the latest pushed or observed;
/// returns whether it moved.
fn observe_fully_read(tx: &Transaction, room: RoomId, event_id: Option<&str>) -> Result<bool> {
    let Some(event_id) = event_id else {
        return Ok(false);
    };
    let Some((pos, event)) = tx
        .query_row(
            "SELECT pos, id FROM matrix_event WHERE room = ?1 AND event_id = ?2",
            params![room.0, event_id],
            |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)),
        )
        .optional()?
    else {
        return Ok(false);
    };
    Ok(tx.execute(
        &format!(
            "UPDATE matrix_room
             SET fully_read_pushed = ?1,
                 fully_read = CASE WHEN {at} IS NULL OR {at} < ?3 THEN ?1 ELSE fully_read END
             WHERE id = ?2 AND ({pushed} IS NULL OR {pushed} < ?3)",
            at = pos_of("fully_read"),
            pushed = pos_of("fully_read_pushed"),
        ),
        params![event, room.0, pos],
    )? > 0)
}

// ── decrypting late ───────────────────────────────────────────────────────

/// Events of the room stored undecryptable that the client has decrypted
/// since: their keys came later, from another device, the key backup or
/// an import (SPEC §9.2).
#[derive(Debug, Serialize)]
pub struct Decrypted {
    pub room_id: String,
    /// Not in the log: they are stored.
    #[serde(skip)]
    pub events: Vec<ObservedEvent>,
}

impl Observation for Decrypted {
    const KIND: &'static str = "matrix.decrypted";

    fn apply(self, account: &str, tx: &Transaction) -> Result<Observed> {
        let room: RoomId = tx
            .query_row(
                "SELECT id FROM matrix_room WHERE account_id = ?1 AND room_id = ?2",
                [account, &self.room_id],
                |r| Ok(RoomId(r.get(0)?)),
            )
            .with_context(|| format!("no room {} of {account}", self.room_id))?;
        // Those redacted meanwhile have no content left to show.
        let mut update = tx.prepare(&format!(
            "UPDATE matrix_event
             SET type = ?3, msgtype = ?4, body = ?5, raw_json = ?6, encryption = 'decrypted',
                 rel_type = ?7, relates_to = ?8, reply_to = ?9, redacts = ?10,
                 notify = ?11 AND {news}, highlight = ?12 AND {news}
             WHERE room = ?1 AND event_id = ?2 AND encryption = 'undecryptable' AND NOT redacted
             RETURNING id",
            news = news("ts"),
        ))?;
        let mut decrypted = vec![];
        for e in &self.events {
            let r = &e.relation;
            let id = update
                .query_row(
                    params![
                        room.0,
                        e.event_id,
                        e.kind,
                        e.msgtype,
                        e.body,
                        e.raw,
                        r.rel_type,
                        r.relates_to,
                        r.reply_to,
                        r.redacts,
                        e.push.notify,
                        e.push.highlight,
                    ],
                    |r| r.get(0),
                )
                .optional()?;
            decrypted.extend(id.map(RoomEventId));
        }
        // Edits and reactions now known change what they are of; the
        // events decrypted change themselves, and may now be relations no
        // longer listed.
        let mut changed: std::collections::BTreeSet<RoomEventId> =
            touched(tx, &decrypted, &[])?.into_iter().collect();
        changed.extend(&decrypted);
        let events = if decrypted.is_empty() {
            vec![]
        } else {
            vec![
                ServerEvent::TimelineChanged(TimelineChanged {
                    room,
                    events: changed.into_iter().collect(),
                }),
                // Its unread count, of messages.
                ServerEvent::RoomsChanged(RoomsChanged { rooms: vec![room] }),
            ]
        };
        Ok(Observed {
            description: match decrypted.len() {
                1 => "Decrypted 1 event".to_owned(),
                n => format!("Decrypted {n} events"),
            },
            events,
        })
    }
}

/// The account's events stored undecryptable (and not redacted), by
/// their room's Matrix id, with their encrypted JSON; of the session
/// `session` (a room's Matrix id and a Megolm session id) only, if given.
pub fn undecryptable(
    conn: &Connection,
    account: &str,
    session: Option<(&str, &str)>,
) -> Result<Vec<(String, String)>> {
    let (room_id, session_id) = session.unzip();
    Ok(conn
        .prepare(
            "SELECT r.room_id, e.raw_json FROM matrix_event e JOIN matrix_room r ON r.id = e.room
             WHERE r.account_id = ?1 AND e.encryption = 'undecryptable' AND NOT e.redacted
               AND (?2 IS NULL OR (r.room_id = ?2
                    AND json_extract(e.raw_json, '$.content.session_id') = ?3))
             ORDER BY e.id",
        )?
        .query_map(params![account, room_id, session_id], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })?
        .collect::<Result<_, _>>()?)
}

// ── the read marker ───────────────────────────────────────────────────────

/// Sets the room's read marker; `None` is before the first event. With
/// `fully_read`, its fully-read marker too: the user is done with it
/// (SPEC §12.15). `shown`: by the room being shown.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MarkRead {
    pub room: RoomId,
    pub up_to: Option<RoomEventId>,
    #[serde(default)]
    pub shown: bool,
    #[serde(default)]
    pub fully_read: Option<FullyRead>,
}

/// Where a fully-read marker is set to; `None` is before the first event.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FullyRead {
    pub up_to: Option<RoomEventId>,
}

/// Sets the room's fully-read marker alone, as catching up moves it
/// (SPEC §12.15): over what was on screen, by the room being shown.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MarkFullyRead {
    pub room: RoomId,
    pub up_to: Option<RoomEventId>,
    pub shown: bool,
}

/// Catches up to a mention from the fully-read marker the bar counted
/// from (SPEC §12.15). A changed marker invalidates that choice.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CatchUp {
    pub room: RoomId,
    pub from: Option<RoomEventId>,
    pub up_to: RoomEventId,
}

/// Sets the room's markers, each a column and where it is set to,
/// returning where they were, the room's name, and the events clients
/// are told of.
fn set_marker(
    tx: &Transaction,
    room: RoomId,
    markers: &[(&str, Option<RoomEventId>)],
) -> Result<(Vec<Option<RoomEventId>>, String, Vec<ServerEvent>)> {
    let (account, name): (String, String) = tx
        .query_row(
            "SELECT account_id, name FROM matrix_room WHERE id = ?1",
            [room.0],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .with_context(|| format!("no room {}", room.0))?;
    let pending = outbox::pending_rooms(tx, &account)?;
    let mut previous = vec![];
    for (column, up_to) in markers {
        previous.push(
            tx.query_row(
                &format!("SELECT {column} FROM matrix_room WHERE id = ?1"),
                [room.0],
                |r| r.get::<_, Option<i64>>(0),
            )?
            .map(RoomEventId),
        );
        tx.execute(
            &format!("UPDATE matrix_room SET {column} = ?1 WHERE id = ?2"),
            params![up_to.map(|e| e.0), room.0],
        )?;
    }
    let mut events = vec![ServerEvent::RoomsChanged(RoomsChanged {
        rooms: vec![room],
    })];
    // A receipt to send, or none.
    if outbox::pending_rooms(tx, &account)? != pending {
        events.push(outbox::outbox_changed(&account));
    }
    Ok((previous, name, events))
}

impl Op for MarkRead {
    const KIND: &'static str = "matrix.mark_read";

    fn apply(self, tx: &Transaction) -> Result<Applied> {
        let mut markers = vec![("read_up_to", self.up_to)];
        markers.extend(self.fully_read.map(|f| ("fully_read", f.up_to)));
        let (previous, name, events) = set_marker(tx, self.room, &markers)?;
        Ok(Applied {
            description: format!("Read {name}"),
            inverse: Inverse::of(&MarkRead {
                room: self.room,
                up_to: previous[0],
                shown: false,
                fully_read: self.fully_read.map(|_| FullyRead { up_to: previous[1] }),
            }),
            events,
        })
    }

    fn shown(&self) -> bool {
        self.shown
    }
}

impl Op for MarkFullyRead {
    const KIND: &'static str = "matrix.mark_fully_read";

    fn apply(self, tx: &Transaction) -> Result<Applied> {
        let (previous, name, events) = set_marker(tx, self.room, &[("fully_read", self.up_to)])?;
        Ok(Applied {
            description: format!("Caught up on {name}"),
            inverse: Inverse::of(&MarkFullyRead {
                room: self.room,
                up_to: previous[0],
                shown: false,
            }),
            events,
        })
    }

    fn shown(&self) -> bool {
        self.shown
    }
}

impl Op for CatchUp {
    const KIND: &'static str = "matrix.catch_up";

    fn apply(self, tx: &Transaction) -> Result<Applied> {
        let (name, fully, read): (String, Option<i64>, Option<i64>) = tx.query_row(
            "SELECT name, fully_read, read_up_to FROM matrix_room WHERE id = ?1",
            [self.room.0],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )?;
        if fully.map(RoomEventId) != self.from {
            bail!(Conflict(format!("'{name}' was caught up on since")));
        }

        let pos = |event| {
            tx.query_row("SELECT pos FROM matrix_event WHERE id = ?1", [event], |r| {
                r.get::<_, i64>(0)
            })
        };
        let target = pos(self.up_to.0)?;
        ensure!(
            fully.map(pos).transpose()?.is_none_or(|from| target > from),
            "catch-up must move forward"
        );
        let mut markers = vec![("fully_read", Some(self.up_to))];
        let inverse = if read.map(pos).transpose()?.is_none_or(|read| read < target) {
            markers.push(("read_up_to", Some(self.up_to)));
            Inverse::of(&MarkRead {
                room: self.room,
                up_to: read.map(RoomEventId),
                shown: false,
                fully_read: Some(FullyRead { up_to: self.from }),
            })
        } else {
            Inverse::of(&MarkFullyRead {
                room: self.room,
                up_to: self.from,
                shown: false,
            })
        };
        let (_, _, events) = set_marker(tx, self.room, &markers)?;
        Ok(Applied {
            description: format!("Caught up on {name}"),
            inverse,
            events,
        })
    }
}

/// Sets the read marker of the room's thread of root `root` (a Matrix
/// event id), as its message `up_to`, or before its first, `None`
/// (MSC3771, SPEC §12.15); `shown`: by the thread being shown. Its
/// inverse moves it back in uplink only, as receipts only move forward.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MarkThreadRead {
    pub room: RoomId,
    pub root: String,
    pub up_to: Option<RoomEventId>,
    #[serde(default)]
    pub shown: bool,
}

impl Op for MarkThreadRead {
    const KIND: &'static str = "matrix.mark_thread_read";

    fn apply(self, tx: &Transaction) -> Result<Applied> {
        let (account, name): (String, String) = tx
            .query_row(
                "SELECT account_id, name FROM matrix_room WHERE id = ?1",
                [self.room.0],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .with_context(|| format!("no room {}", self.room.0))?;
        let pending = outbox::pending_rooms(tx, &account)?;
        let previous: Option<RoomEventId> = tx
            .query_row(
                "SELECT read_up_to FROM matrix_thread_read WHERE room = ?1 AND root = ?2",
                params![self.room.0, self.root],
                |r| r.get::<_, Option<i64>>(0),
            )
            .optional()?
            .flatten()
            .map(RoomEventId);
        tx.execute(
            "INSERT INTO matrix_thread_read (room, root, read_up_to) VALUES (?1, ?2, ?3)
             ON CONFLICT (room, root) DO UPDATE SET read_up_to = excluded.read_up_to",
            params![self.room.0, self.root, self.up_to.map(|e| e.0)],
        )?;
        let mut events = vec![ServerEvent::RoomsChanged(RoomsChanged {
            rooms: vec![self.room],
        })];
        // Its root, whose thread clients list again.
        let root: Option<i64> = tx
            .query_row(
                "SELECT id FROM matrix_event WHERE room = ?1 AND event_id = ?2",
                params![self.room.0, self.root],
                |r| r.get(0),
            )
            .optional()?;
        if let Some(root) = root {
            events.push(ServerEvent::TimelineChanged(TimelineChanged {
                room: self.room,
                events: vec![RoomEventId(root)],
            }));
        }
        // A receipt to send, or none.
        if outbox::pending_rooms(tx, &account)? != pending {
            events.push(outbox::outbox_changed(&account));
        }
        Ok(Applied {
            description: format!("Read a thread of {name}"),
            inverse: Inverse::of(&MarkThreadRead {
                up_to: previous,
                shown: false,
                ..self
            }),
            events,
        })
    }

    fn shown(&self) -> bool {
        self.shown
    }
}

/// A read receipt was sent for the room's event `up_to`: of its thread
/// of root `thread`, if given (MSC3771); or, if `fully_read`, the
/// fully-read marker set at it.
#[derive(Debug, Serialize)]
pub struct ReceiptSent {
    pub room: RoomId,
    pub up_to: RoomEventId,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub fully_read: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread: Option<String>,
}

impl Observation for ReceiptSent {
    const KIND: &'static str = "matrix.receipt_sent";

    fn apply(self, account: &str, tx: &Transaction) -> Result<Observed> {
        let pending = outbox::pending_rooms(tx, account)?;
        let column = match self.fully_read {
            false => "read_pushed",
            true => "fully_read_pushed",
        };
        match &self.thread {
            None => tx.execute(
                &format!(
                    "UPDATE matrix_room SET {column} = ?1
                     WHERE id = ?2 AND ({pushed} IS NULL OR {pushed} < {sent})",
                    pushed = pos_of(column),
                    sent = pos_of("?1"),
                ),
                params![self.up_to.0, self.room.0],
            )?,
            Some(root) => tx.execute(
                &format!(
                    "UPDATE matrix_thread_read SET read_pushed = ?1
                     WHERE room = ?2 AND root = ?3
                       AND ({pushed} IS NULL OR {pushed} < {sent})",
                    pushed = pos_of("read_pushed"),
                    sent = pos_of("?1"),
                ),
                params![self.up_to.0, self.room.0, root],
            )?,
        };
        // Nothing else clients show changed.
        let events = if outbox::pending_rooms(tx, account)? == pending {
            vec![]
        } else {
            vec![outbox::outbox_changed(account)]
        };
        Ok(Observed {
            description: match (self.fully_read, &self.thread) {
                (false, None) => "Sent a read receipt".to_owned(),
                (false, Some(_)) => "Sent a read receipt of a thread".to_owned(),
                (true, _) => "Set the fully-read marker".to_owned(),
            },
            events,
        })
    }
}

/// A read receipt to send: the room's read marker is past the latest
/// receipt, or that of its thread of root `thread`, if given; or, if
/// `fully_read`, its fully-read marker past the latest set.
#[derive(Debug, Clone)]
pub struct UnsentReceipt {
    pub room: RoomId,
    pub room_id: String,
    pub up_to: RoomEventId,
    pub event_id: String,
    pub fully_read: bool,
    pub thread: Option<String>,
}

pub fn unsent_receipts(conn: &Connection, account: &str) -> Result<Vec<UnsentReceipt>> {
    let mut unsent = vec![];
    for (fully_read, at, pushed) in [
        (false, "read_up_to", "read_pushed"),
        (true, "fully_read", "fully_read_pushed"),
    ] {
        let mut stmt = conn.prepare(&format!(
            "SELECT r.id, r.room_id, e.id, e.event_id
             FROM matrix_room r JOIN matrix_event e ON e.id = r.{at}
             WHERE r.account_id = ?1 AND r.membership = 'joined'
               AND (r.{pushed} IS NULL OR e.pos > {pushed_pos})
             ORDER BY r.id",
            pushed_pos = pos_of(&format!("r.{pushed}")),
        ))?;
        let rows = stmt.query_map([account], |r| {
            Ok(UnsentReceipt {
                room: RoomId(r.get(0)?),
                room_id: r.get(1)?,
                up_to: RoomEventId(r.get(2)?),
                event_id: r.get(3)?,
                fully_read,
                thread: None,
            })
        })?;
        for row in rows {
            unsent.push(row?);
        }
    }
    let mut stmt = conn.prepare(&format!(
        "SELECT r.id, r.room_id, e.id, e.event_id, t.root
         FROM matrix_thread_read t JOIN matrix_room r ON r.id = t.room
           JOIN matrix_event e ON e.id = t.read_up_to
         WHERE r.account_id = ?1 AND r.membership = 'joined'
           AND (t.read_pushed IS NULL OR e.pos > {pushed_pos})
         ORDER BY r.id, t.root",
        pushed_pos = pos_of("t.read_pushed"),
    ))?;
    let rows = stmt.query_map([account], |r| {
        Ok(UnsentReceipt {
            room: RoomId(r.get(0)?),
            room_id: r.get(1)?,
            up_to: RoomEventId(r.get(2)?),
            event_id: r.get(3)?,
            fully_read: false,
            thread: Some(r.get(4)?),
        })
    })?;
    for row in rows {
        unsent.push(row?);
    }
    Ok(unsent)
}

// ── queries ───────────────────────────────────────────────────────────────

pub fn sync_state(conn: &Connection, account: &str) -> Result<Option<SyncState>> {
    let state: Option<Option<String>> = conn
        .query_row(
            "SELECT sync_state FROM account WHERE id = ?1",
            [account],
            |r| r.get(0),
        )
        .optional()?;
    state
        .flatten()
        .map(|s| serde_json::from_str(&s).context("decoding the Matrix sync state"))
        .transpose()
}

/// Since when what the account's rooms are sent is news (SPEC §12.15),
/// once it synced first.
pub fn news_since(conn: &Connection, account: &str) -> Result<Option<i64>> {
    Ok(conn
        .query_row(
            "SELECT news_since FROM account WHERE id = ?1",
            [account],
            |r| r.get(0),
        )
        .optional()?
        .flatten())
}

/// The rooms of `account`, but those left (unless joining them again),
/// most recently active first.
/// `mxid` is the account's user: its own messages are never unread. Its
/// counts are by the conditions queries find messages by (`message`,
/// `after`).
/// Of those, `only` these, if given.
pub fn rooms(
    tx: &Transaction,
    account: &ConfiguredAccount,
    only: Option<&[RoomId]>,
) -> Result<Vec<Room>> {
    // Of room `r`, its messages from others after its marker.
    let after = |marker: Marker| {
        format!(
            "e.room = r.id AND {message} AND {after}",
            message = message(),
            after = after(marker, "?2"),
        )
    };
    let sql = format!(
            "SELECT r.id, r.account_id, r.room_id, r.name, r.encrypted, r.membership,
                    -- Of the main timeline, and of threads followed, so
                    -- far. None of a room whose newest is not news, found
                    -- without walking its history after the marker.
                    CASE WHEN (SELECT max(ts) FROM matrix_event e WHERE e.room = r.id)
                              >= r.news_since
                    THEN (SELECT count(*) FROM (SELECT 1 FROM matrix_event e
                          WHERE {unread} AND ({MAIN} OR {followed}) LIMIT {counted}))
                    ELSE 0 END,
                    (SELECT max(ts) FROM matrix_event e WHERE e.room = r.id),
                    r.read_up_to, r.desired, r.membership_field, r.space, r.avatar,
                    -- In the space's order: by `order`, those without last.
                    (SELECT json_group_array(child) FROM
                       (SELECT child FROM matrix_space_child c WHERE c.space = r.id
                        ORDER BY child_order IS NULL, child_order, child)),
                    r.topic, r.joined_members, {read_pos}, {shown_pins}, r.may_pin,
                    -- Of threads too, as Element counts them.
                    (SELECT count(*) FROM matrix_event e WHERE {unread} AND e.notify),
                    {shown_order}, {shown_tags}, r.direct,
                    (SELECT e.id FROM matrix_event e WHERE e.room = r.id AND {MAIN} AND {LISTED}
                     ORDER BY e.pos DESC LIMIT 1),
                    r.alias, r.fully_read, {fully_pos},
                    (SELECT count(*) FROM matrix_event e WHERE {after_fully} AND e.highlight),
                    p.id, p.sender, p.sender_name, p.type,
                    coalesce(json_extract(pe.raw_json, '$.content.\"m.new_content\".msgtype'), p.msgtype),
                    coalesce(json_extract(pe.raw_json, '$.content.\"m.new_content\".body'), p.body),
                    {HISTORY_SINCE}, {fetched}, r.created, r.bridge_name, r.bridge_icon, r.sound,
                    (SELECT t.id FROM matrix_event t
                     WHERE p.rel_type = 'm.thread' AND t.room = p.room AND t.event_id = p.relates_to)
             FROM {rooms} r
             -- Its preview: the newer of its newest unread notifying
             -- message (of notifying) and its newest new mention (of
             -- mentions), each sought after its own marker. Else its
             -- latest message of the main timeline or a followed thread,
             -- by the index of messages not redacted (V0088).
             LEFT JOIN matrix_event p ON p.id = coalesce(
               (SELECT c.id FROM matrix_event c WHERE c.id IN (
                  (SELECT e.id FROM matrix_event e INDEXED BY matrix_event_notifying
                   WHERE e.notify AND {unread}
                   ORDER BY e.pos DESC LIMIT 1),
                  (SELECT e.id FROM matrix_event e INDEXED BY matrix_event_highlights
                   WHERE e.highlight AND {after_fully}
                   ORDER BY e.pos DESC LIMIT 1))
                ORDER BY c.pos DESC LIMIT 1),
               (SELECT e.id FROM matrix_event e INDEXED BY matrix_event_previews
                WHERE e.room = r.id AND e.type IN ('m.room.message', 'm.room.encrypted')
                  AND e.redacted = 0 AND {LISTED} AND ({MAIN} OR {followed})
                ORDER BY e.pos DESC LIMIT 1))
             LEFT JOIN matrix_event pe ON pe.id = (
               SELECT e.id FROM matrix_event t
               JOIN matrix_event e ON e.room = t.room AND e.relates_to = t.event_id
               WHERE t.id = p.id AND {EDIT}
               ORDER BY e.ts DESC, e.event_id DESC LIMIT 1)
             ORDER BY 8 DESC NULLS LAST, r.id",
            rooms = marked(
                "?2",
                "r.account_id = ?1 AND (r.membership != 'left' OR r.desired = 'joined')
                 AND (?4 IS NULL OR r.id IN (SELECT value FROM json_each(?4)))"
            ),
            read_pos = pos_of("r.read_up_to"),
            fully_pos = pos_of("r.fully_read"),
            after_fully = after(Marker::FullyRead),
            unread = after(Marker::Read),
            followed = crate::follows::FOLLOWED,
            counted = uplink_protocol::matrix::ROOM_UNREAD_COUNTED,
            shown_order = space_order::SHOWN,
            shown_tags = room_tags::SHOWN,
            fetched = fetched_whole("?3"),
            shown_pins = pins::SHOWN,
        );
    Ok(tx
        .prepare(&sql)?
        .query_map(
            params![
                account.id,
                account.mxid,
                account.history_members,
                only.map(|ids| {
                    serde_json::to_string(&ids.iter().map(|id| id.0).collect::<Vec<_>>())
                        .expect("ids serialize")
                }),
            ],
            |r| {
                Ok(Room {
                    id: RoomId(r.get(0)?),
                    account: r.get(1)?,
                    room_id: r.get(2)?,
                    name: r.get(3)?,
                    encrypted: r.get(4)?,
                    membership: parse_membership(&r.get::<_, String>(5)?),
                    unread: r.get(6)?,
                    last_event_ts: r.get(7)?,
                    read_up_to: match (r.get::<_, Option<i64>>(8)?, r.get(16)?) {
                        (Some(event), Some(pos)) => Some(ReadMarker {
                            event: RoomEventId(event),
                            pos,
                        }),
                        (None, None) => None,
                        _ => unreachable!("a read marker is of a stored event"),
                    },
                    pending: parse_desired(r.get::<_, Option<String>>(9)?.as_deref()),
                    membership_error: membership::parse_field(&r.get::<_, String>(10)?)
                        .map_err(|e| {
                            rusqlite::Error::FromSqlConversionFailure(10, Type::Text, e.into())
                        })?
                        .decision
                        .map(|d| d.reason().to_owned()),
                    space: r.get(11)?,
                    avatar: r.get(12)?,
                    bridge: match (r.get(37)?, r.get(38)?) {
                        (Some(name), Some(icon)) => Some(Bridge { name, icon }),
                        (None, None) => None,
                        _ => unreachable!("a bridge has a name and an icon"),
                    },
                    children: serde_json::from_str(&r.get::<_, String>(13)?)
                        .expect("json_group_array makes an array of strings"),
                    topic: r.get(14)?,
                    alias: r.get(24)?,
                    joined_members: r.get(15)?,
                    may_pin: r.get(18)?,
                    notifying: r.get(19)?,
                    pinned: serde_json::from_str(&r.get::<_, String>(17)?)
                        .expect("pinned is a JSON array of strings"),
                    space_order: r.get(20)?,
                    sound: r.get(39)?,
                    tags: serde_json::from_str(&r.get::<_, String>(21)?)
                        .expect("json_group_array makes an array of strings"),
                    direct: r.get(22)?,
                    latest: r.get::<_, Option<i64>>(23)?.map(RoomEventId),
                    fully_read: match (r.get::<_, Option<i64>>(25)?, r.get(26)?) {
                        (Some(event), Some(pos)) => Some(ReadMarker {
                            event: RoomEventId(event),
                            pos,
                        }),
                        (None, None) => None,
                        _ => unreachable!("a fully-read marker is of a stored event"),
                    },
                    mentions: r.get(27)?,
                    preview: match r.get::<_, Option<i64>>(28)? {
                        Some(event) => Some(RoomPreview {
                            event: RoomEventId(event),
                            sender: r.get(29)?,
                            sender_name: r.get(30)?,
                            kind: r.get(31)?,
                            msgtype: r.get(32)?,
                            body: r.get(33)?,
                            thread_root: r.get::<_, Option<i64>>(40)?.map(RoomEventId),
                        }),
                        None => None,
                    },
                    history: match (r.get::<_, Option<i64>>(34)?, r.get(35)?) {
                        (None, _) => RoomHistory::Whole,
                        (Some(since), true) => RoomHistory::Fetching {
                            since,
                            created: r.get(36)?,
                        },
                        (Some(since), false) => RoomHistory::Partial { since },
                    },
                })
            },
        )?
        .collect::<Result<_, _>>()?)
}

/// The account a room is of and the images it is shown by, its avatar
/// and its bridge's icon (of those it has), if the room exists.
pub fn room_images(conn: &Connection, room: RoomId) -> Result<Option<(String, Vec<String>)>> {
    Ok(conn
        .query_row(
            "SELECT account_id, avatar, bridge_icon FROM matrix_room WHERE id = ?1",
            [room.0],
            |r| {
                let images: [Option<String>; 2] = [r.get(1)?, r.get(2)?];
                Ok((r.get(0)?, images.into_iter().flatten().collect()))
            },
        )
        .optional()?)
}

/// What requests about a room are checked against.
pub struct Standing {
    pub account: String,
    pub membership: Membership,
    pub space: bool,
}

/// The room's standing, if the room exists.
pub fn standing(conn: &Connection, room: RoomId) -> Result<Option<Standing>> {
    Ok(conn
        .query_row(
            "SELECT account_id, membership, space FROM matrix_room WHERE id = ?1",
            [room.0],
            |r| {
                Ok(Standing {
                    account: r.get(0)?,
                    membership: parse_membership(&r.get::<_, String>(1)?),
                    space: r.get(2)?,
                })
            },
        )
        .optional()?)
}

/// The account a room is of, if the room exists.
pub fn room_account(conn: &Connection, room: RoomId) -> Result<Option<String>> {
    Ok(conn
        .query_row(
            "SELECT account_id FROM matrix_room WHERE id = ?1",
            [room.0],
            |r| r.get(0),
        )
        .optional()?)
}

/// The account the room is of, and the contents of its event `event`: its
/// own, then its edits' new ones, latest first; `None` if the event is
/// not of the room.
pub fn event_contents(
    tx: &Transaction,
    room: RoomId,
    event: RoomEventId,
) -> Result<Option<(String, Vec<serde_json::Value>)>> {
    let Some((account, raw)): Option<(String, String)> = tx
        .query_row(
            "SELECT r.account_id, e.raw_json FROM matrix_event e JOIN matrix_room r ON r.id = e.room
             WHERE e.id = ?1 AND e.room = ?2",
            params![event.0, room.0],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?
    else {
        return Ok(None);
    };
    let raw: serde_json::Value = serde_json::from_str(&raw)?;
    let mut contents = vec![raw["content"].clone()];
    let edits: Vec<String> = tx
        .prepare(&format!(
            "SELECT json_extract(e.raw_json, '$.content.\"m.new_content\"')
             FROM matrix_event t JOIN matrix_event e ON e.room = t.room AND e.relates_to = t.event_id
             WHERE t.id = ?1 AND {EDIT} ORDER BY e.ts DESC, e.event_id DESC"
        ))?
        .query_map([event.0], |r| r.get(0))?
        .collect::<Result<_, _>>()?;
    for edit in edits {
        contents.push(serde_json::from_str(&edit)?);
    }
    Ok(Some((account, contents)))
}

/// Whether the stored event `event` has a reaction with `key` (redacted
/// ones no longer say what they were).
pub fn reacted_with(tx: &Transaction, event: RoomEventId, key: &str) -> Result<bool> {
    Ok(tx.query_row(
        "SELECT EXISTS (
           SELECT 1 FROM matrix_event t
           JOIN matrix_event e ON e.room = t.room AND e.relates_to = t.event_id
           WHERE t.id = ?1 AND e.rel_type = 'm.annotation' AND e.type = 'm.reaction'
             AND NOT e.redacted
             AND json_extract(e.raw_json, '$.content.\"m.relates_to\".key') = ?2)",
        params![event.0, key],
        |r| r.get(0),
    )?)
}

/// The room's message `event`, if `mxid` sent it and it is not redacted:
/// its content as last edited (its latest edit's new one).
pub fn own_message(
    tx: &Transaction,
    room: RoomId,
    event: RoomEventId,
    mxid: &str,
) -> Result<Option<serde_json::Value>> {
    let Some(raw): Option<String> = tx
        .query_row(
            "SELECT raw_json FROM matrix_event
             WHERE id = ?1 AND room = ?2 AND sender = ?3 AND type = 'm.room.message'
               AND NOT redacted",
            params![event.0, room.0, mxid],
            |r| r.get(0),
        )
        .optional()?
    else {
        return Ok(None);
    };
    let edited: Option<String> = tx
        .query_row(
            &format!(
                "SELECT json_extract(e.raw_json, '$.content.\"m.new_content\"')
                 FROM matrix_event t JOIN matrix_event e
                   ON e.room = t.room AND e.relates_to = t.event_id
                 WHERE t.id = ?1 AND {EDIT} ORDER BY e.ts DESC, e.event_id DESC LIMIT 1"
            ),
            [event.0],
            |r| r.get(0),
        )
        .optional()?;
    Ok(Some(match edited {
        Some(new) => serde_json::from_str(&new)?,
        None => serde_json::from_str::<serde_json::Value>(&raw)?["content"].take(),
    }))
}

/// The ids of the account's rooms `room_ids` (Matrix ids), of those
/// recorded.
pub fn room_ids(
    conn: &Connection,
    account: &str,
    room_ids: &[String],
) -> Result<Vec<Option<RoomId>>> {
    let mut query =
        conn.prepare("SELECT id FROM matrix_room WHERE account_id = ?1 AND room_id = ?2")?;
    room_ids
        .iter()
        .map(|room_id| {
            Ok(query
                .query_row([account, room_id], |r| Ok(RoomId(r.get(0)?)))
                .optional()?)
        })
        .collect()
}

/// The stored ids of the room's events `event_ids` (Matrix ids), with
/// their positions, of those stored.
/// The room's latest `limit` stored events, of any type, latest first:
/// their Matrix ids, and where they are.
pub fn latest_events(
    conn: &Connection,
    room: RoomId,
    limit: usize,
) -> Result<Vec<(String, RoomEventId, i64)>> {
    conn.prepare(
        "SELECT event_id, id, pos FROM matrix_event WHERE room = ?1 ORDER BY pos DESC LIMIT ?2",
    )?
    .query_map(params![room.0, limit], |r| {
        Ok((r.get(0)?, RoomEventId(r.get(1)?), r.get(2)?))
    })?
    .collect::<Result<_, _>>()
    .map_err(Into::into)
}

/// The account a room is of and its Matrix id, if the room exists.
pub fn room_of(conn: &Connection, room: RoomId) -> Result<Option<(String, String)>> {
    Ok(conn
        .query_row(
            "SELECT account_id, room_id FROM matrix_room WHERE id = ?1",
            [room.0],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?)
}

/// What a send to the room needs to know of its event `event_id`.
pub struct StoredEvent {
    pub sender: String,
    pub kind: String,
    pub redacted: bool,
    /// Its relation (`m.relates_to`): its type, and the event it is of.
    pub rel_type: Option<String>,
    pub relates_to: Option<String>,
}

pub fn stored_event(
    conn: &Connection,
    room: RoomId,
    event_id: &str,
) -> Result<Option<StoredEvent>> {
    Ok(conn
        .query_row(
            "SELECT sender, type, redacted, rel_type, relates_to FROM matrix_event
             WHERE room = ?1 AND event_id = ?2",
            params![room.0, event_id],
            |r| {
                Ok(StoredEvent {
                    sender: r.get(0)?,
                    kind: r.get(1)?,
                    redacted: r.get(2)?,
                    rel_type: r.get(3)?,
                    relates_to: r.get(4)?,
                })
            },
        )
        .optional()?)
}

/// Whether `event` is of `room`.
pub fn event_in_room(conn: &Connection, room: RoomId, event: RoomEventId) -> Result<bool> {
    Ok(conn
        .query_row(
            "SELECT 1 FROM matrix_event WHERE id = ?1 AND room = ?2",
            params![event.0, room.0],
            |_| Ok(()),
        )
        .optional()?
        .is_some())
}

/// Of an event `e`, whether its timeline lists it: not if it is folded
/// into a stored event (an edit, a reaction or a redaction of one), nor a
/// reaction redacted (which no longer says what it was of).
pub(crate) const LISTED: &str = "NOT (
      (e.rel_type IN ('m.replace', 'm.annotation') OR e.type = 'm.room.redaction')
      AND EXISTS (SELECT 1 FROM matrix_event t
                  WHERE t.room = e.room AND t.event_id = coalesce(e.redacts, e.relates_to)))
    AND NOT (e.type = 'm.reaction' AND e.redacted)";

/// Of an event `e`, whether the room's main timeline lists it: listed,
/// and not of a thread whose root is stored, which the thread lists
/// (`RoomEvent::thread_root`).
pub(crate) const MAIN: &str = "NOT (e.rel_type = 'm.thread'
      AND EXISTS (SELECT 1 FROM matrix_event t
                  WHERE t.room = e.room AND t.event_id = e.relates_to))";

/// An event's columns, and the event it replies to: but not the fallback
/// of a message of a thread (to the thread's latest), which only clients
/// that do not know threads show.
const COLUMNS: &str = "e.id, e.event_id, e.sender, e.sender_name, e.ts, e.type, e.msgtype, \
     e.body, e.raw_json, e.encryption, e.redacted, \
     CASE WHEN e.rel_type = 'm.thread' \
       AND json_extract(e.raw_json, '$.content.\"m.relates_to\".is_falling_back') \
     THEN NULL ELSE e.reply_to END, e.pos, \
     (SELECT t.id FROM matrix_event t \
      WHERE e.rel_type = 'm.thread' AND t.room = e.room AND t.event_id = e.relates_to), \
     e.highlight, \
     EXISTS (SELECT 1 FROM matrix_thread_follow f \
             WHERE f.room = e.room AND f.root = e.event_id AND f.desired)";

/// An event of [`COLUMNS`], without what relates to it, and the event it
/// replies to.
fn room_event(r: &Row) -> uplink_storage::rusqlite::Result<(RoomEvent, Option<String>)> {
    let encryption: String = r.get(9)?;
    Ok((
        RoomEvent {
            id: RoomEventId(r.get(0)?),
            pos: r.get(12)?,
            event_id: r.get(1)?,
            sender: r.get(2)?,
            sender_name: r.get(3)?,
            ts: r.get(4)?,
            kind: r.get(5)?,
            msgtype: r.get(6)?,
            body: r.get(7)?,
            raw: r.get(8)?,
            encryption: match encryption.as_str() {
                "none" => Encryption::None,
                "decrypted" => Encryption::Decrypted,
                "undecryptable" => Encryption::Undecryptable,
                _ => unreachable!("the schema allows no encryption {encryption}"),
            },
            redacted: r.get(10)?,
            edit: None,
            reactions: vec![],
            replied: None,
            html: None,
            thread: None,
            thread_root: r.get::<_, Option<i64>>(13)?.map(RoomEventId),
            highlight: r.get(14)?,
            followed: r.get(15)?,
        },
        r.get(11)?,
    ))
}

/// A page of the room's timeline: up to `limit` events, oldest first;
/// whether there are earlier ones; and the gaps among them (see
/// `ServerResponse::Timeline`).
pub fn timeline(
    tx: &Transaction,
    room: RoomId,
    page: TimelinePage,
    limit: u32,
) -> Result<(Vec<RoomEvent>, bool, Vec<TimelineGap>)> {
    let select = |condition: &str, order: &str| {
        format!(
            "SELECT {COLUMNS} FROM matrix_event e
             WHERE e.room = ?1 AND {condition} AND {LISTED} AND {MAIN}
             ORDER BY e.pos {order} LIMIT ?3"
        )
    };
    let anchor = pos_of("?2");
    let (sql, after, newest_first) = match page {
        TimelinePage::Latest => (select("?2 IS NULL", "DESC"), None, true),
        TimelinePage::Before { event } => (
            select(&format!("e.pos < {anchor}"), "DESC"),
            Some(event.0),
            true,
        ),
        TimelinePage::After { event } => (
            select(&format!("e.pos > {anchor}"), "ASC"),
            Some(event.0),
            false,
        ),
    };
    let mut events = query_events(tx, room, &sql, params![room.0, after, limit])?;
    if newest_first {
        events.reverse();
    }
    let more_before = match events.first() {
        Some(first) => tx
            .query_row(
                &format!(
                    "SELECT 1 FROM matrix_event e
                     WHERE e.room = ?1 AND e.pos < ?2 AND {LISTED} AND {MAIN}"
                ),
                params![room.0, first.pos],
                |_| Ok(()),
            )
            .optional()?
            .is_some(),
        None => false,
    };
    // A page is the latest if nothing listed comes after it.
    let latest = match events.last() {
        Some(last) => tx
            .query_row(
                &format!(
                    "SELECT 1 FROM matrix_event e
                     WHERE e.room = ?1 AND e.pos > ?2 AND {LISTED} AND {MAIN}"
                ),
                params![room.0, last.pos],
                |_| Ok(()),
            )
            .optional()?
            .is_none(),
        None => matches!(page, TimelinePage::Latest),
    };
    let listed: HashSet<RoomEventId> = events.iter().map(|e| e.id).collect();
    let gaps = gaps(tx, room)?
        .into_iter()
        .filter(|gap| match gap.before {
            Some(before) => listed.contains(&before),
            None => latest,
        })
        .collect();
    Ok((events, more_before, gaps))
}

/// The room's gaps.
pub fn gaps(tx: &Transaction, room: RoomId) -> Result<Vec<TimelineGap>> {
    Ok(tx
        .prepare(&format!(
            "SELECT g.id,
                    (SELECT e.id FROM matrix_event e
                     WHERE e.room = g.room AND e.pos >= {before} AND {LISTED} AND {MAIN}
                     ORDER BY e.pos LIMIT 1)
             FROM matrix_gap g WHERE g.room = ?1 ORDER BY {before}",
            before = pos_of("g.before_event"),
        ))?
        .query_map([room.0], |r| {
            Ok(TimelineGap {
                id: GapId(r.get(0)?),
                before: r.get::<_, Option<i64>>(1)?.map(RoomEventId),
            })
        })?
        .collect::<Result<_, _>>()?)
}

/// A gap whose events the account fetches by itself (SPEC §9.2).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GapToFill {
    pub room: RoomId,
    /// The room's Matrix id.
    pub room_id: String,
    pub gap: GapId,
    /// The Matrix id of the event just after it.
    pub before: String,
}

/// Of a room `r`, whether its whole history is fetched by itself (SPEC
/// §9.2), of an account's whose `history_members` is `members` (SQL):
/// joined rooms of at most that many joined members, but spaces.
fn fetched_whole(members: &str) -> String {
    format!("(r.membership = 'joined' AND NOT r.space AND r.joined_members <= {members})")
}

/// Of a room `r`, the time of the event just after its latest gap, if it
/// has one.
const HISTORY_SINCE: &str =
    "(SELECT e.ts FROM matrix_gap g JOIN matrix_event e ON e.id = g.before_event
   WHERE g.room = r.id ORDER BY e.pos DESC LIMIT 1)";

/// Of the account's rooms whose whole history is fetched, the gap of the
/// latest history, but those of `skip`.
pub fn gap_to_fill(
    conn: &Connection,
    account: &str,
    members: u64,
    skip: &[GapId],
) -> Result<Option<GapToFill>> {
    let skip = serde_json::to_string(&skip.iter().map(|g| g.0).collect::<Vec<_>>())?;
    Ok(conn
        .query_row(
            &format!(
                "SELECT g.room, r.room_id, g.id, e.event_id
                 FROM matrix_gap g
                 JOIN matrix_room r ON r.id = g.room
                 JOIN matrix_event e ON e.id = g.before_event
                 WHERE r.account_id = ?1 AND {fetched}
                   AND g.id NOT IN (SELECT value FROM json_each(?3))
                 ORDER BY e.ts DESC, g.id DESC LIMIT 1",
                fetched = fetched_whole("?2"),
            ),
            params![account, members, skip],
            |r| {
                Ok(GapToFill {
                    room: RoomId(r.get(0)?),
                    room_id: r.get(1)?,
                    gap: GapId(r.get(2)?),
                    before: r.get(3)?,
                })
            },
        )
        .optional()?)
}

/// Of an event `e`, whether it is a message, as rooms count them and
/// queries find them: undecryptable events are, which nearly always are
/// messages; edits, redacted messages and other events are not.
pub(crate) fn message() -> String {
    format!("(e.type IN ('m.room.message', 'm.room.encrypted') AND NOT e.redacted AND {LISTED})")
}

/// A room's marker of how far its messages are caught up on (SPEC
/// §12.15).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum Marker {
    /// `read_up_to`: the messages after it are unread.
    Read,
    /// `fully_read`: the messages after it are new.
    FullyRead,
}

impl Marker {
    /// Of room `r` of [`marked`], the position its messages after it are
    /// after: a bound of `e.pos`, so that the index `(room, pos)` finds
    /// them rather than all of the room's.
    pub(crate) fn pos(self) -> &'static str {
        match self {
            Marker::Read => "r.read_floor",
            Marker::FullyRead => "r.fully_floor",
        }
    }
}

/// The rooms `filter` (SQL of a room `r`) holds, to name `r` by (`FROM
/// {marked} r`), with what their messages are after, each found once a
/// room (materialized), not again for each message: of each marker
/// ([`Marker::pos`]), its position, or that of the latest message of
/// `me` (SQL of the room's account's Matrix id) in the main timeline,
/// who read what they answered, as Element counts it (a thread's, the
/// thread), below every position without either; and since when its
/// messages are news (`news_since`, SPEC §12.15).
pub(crate) fn marked(me: &str, filter: &str) -> String {
    let own = format!(
        "(SELECT o.pos FROM matrix_event o
          WHERE o.room = r.id AND o.sender = {me}
            AND o.type IN ('m.room.message', 'm.room.encrypted')
            AND o.rel_type IS NOT 'm.thread'
          ORDER BY o.pos DESC LIMIT 1)"
    );
    let floor = |marker: &str| {
        format!(
            "max(coalesce({marker}, {min}), coalesce({own}, {min}))",
            marker = pos_of(marker),
            min = i64::MIN
        )
    };
    format!(
        "(WITH marked AS MATERIALIZED (
            SELECT r.*, {read} AS read_floor, {fully} AS fully_floor,
                   (SELECT a.news_since FROM account a WHERE a.id = r.account_id) AS news_since
            FROM matrix_room r WHERE {filter})
          SELECT * FROM marked)",
        read = floor("r.read_up_to"),
        fully = floor("r.fully_read"),
    )
}

/// Of a message `e` of room `r` (of [`marked`]), whether it is after
/// `r`'s `marker`, of others than `me` (SQL of the room's account's
/// Matrix id), and news: the history stored of before uplink synced the
/// account is no more unread, or new, than it notifies. Found by
/// position, after the marker (few), its time only checked (`+`, not of
/// an index): since news began is most of the room, as it is used.
///
/// A thread's message is read, and caught up on, once its thread's read
/// marker is past it too, or the account's own latest message of the
/// thread (MSC3771, SPEC §12.15): a thread has no fully-read marker, so
/// its read marker is both. Each of those is found by a seek of the
/// thread's root ([`thread_unread`]).
pub(crate) fn after(marker: Marker, me: &str) -> String {
    format!(
        "(e.pos > {pos} AND e.sender != {me} AND +e.ts >= r.news_since AND {thread})",
        pos = marker.pos(),
        thread = thread_unread(me),
    )
}

/// Of an event `e`, that it is not of a thread, or is after how far its
/// thread is read: its read marker (`matrix_thread_read`, by its
/// primary key), or the latest message of `me` (SQL of the account's
/// Matrix id) in it (`matrix_event_thread_by_sender`).
pub(crate) fn thread_unread(me: &str) -> String {
    format!(
        "(e.rel_type IS NOT 'm.thread' OR e.pos > max(
           coalesce((SELECT (SELECT p.pos FROM matrix_event p WHERE p.id = t.read_up_to)
                     FROM matrix_thread_read t
                     WHERE t.room = e.room AND t.root = e.relates_to), {min}),
           coalesce((SELECT max(o.pos) FROM matrix_event o
                     WHERE o.room = e.room AND o.relates_to = e.relates_to
                       AND o.sender = {me} AND o.rel_type = 'm.thread'), {min})))",
        min = i64::MIN
    )
}

/// The position of the event whose id `id` (an SQL expression) is.
pub(crate) fn pos_of(id: &str) -> String {
    format!("(SELECT pos FROM matrix_event WHERE id = {id})")
}

/// Of a room `r`, whether its read marker is past the latest receipt
/// sent or observed, or its fully-read marker past the latest set.
pub(crate) const UNSENT_RECEIPT: &str = "((r.read_up_to IS NOT NULL AND (r.read_pushed IS NULL
      OR (SELECT pos FROM matrix_event WHERE id = r.read_up_to)
         > (SELECT pos FROM matrix_event WHERE id = r.read_pushed)))
    OR (r.fully_read IS NOT NULL AND (r.fully_read_pushed IS NULL
      OR (SELECT pos FROM matrix_event WHERE id = r.fully_read)
         > (SELECT pos FROM matrix_event WHERE id = r.fully_read_pushed)))
    OR EXISTS (SELECT 1 FROM matrix_thread_read t JOIN matrix_event u ON u.id = t.read_up_to
               WHERE t.room = r.id AND (t.read_pushed IS NULL
                 OR u.pos > (SELECT pos FROM matrix_event WHERE id = t.read_pushed))))";

// ── filling gaps ──────────────────────────────────────────────────────────

/// A page of events missing from the room's timeline, fetched from the
/// homeserver before the gap `gap` (SPEC §9.2).
#[derive(Debug, Serialize)]
pub struct Filled {
    pub room: RoomId,
    pub gap: GapId,
    /// The room version, whose rules redact events.
    pub version: String,
    /// Newest first, as the homeserver pages backwards. Not in the log:
    /// they are stored.
    #[serde(skip)]
    pub events: Vec<ObservedEvent>,
    /// Whether the homeserver has no earlier events.
    pub start: bool,
    /// The events of the account's own read receipts, and of its
    /// fully-read marker, which may be among those fetched (SPEC §9.5).
    pub own_receipts: Vec<String>,
    /// Of its threaded receipts of the threads fetched, the thread's root
    /// and the event, each.
    pub own_thread_receipts: Vec<(String, String)>,
    pub fully_read: Option<String>,
}

impl Observation for Filled {
    const KIND: &'static str = "matrix.filled";

    fn apply(self, _account: &str, tx: &Transaction) -> Result<Observed> {
        let gap: Option<(i64, i64)> = tx
            .query_row(
                "SELECT g.before_event, e.pos FROM matrix_gap g JOIN matrix_event e
                   ON e.id = g.before_event
                 WHERE g.id = ?1 AND g.room = ?2",
                params![self.gap.0, self.room.0],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        // Filled meanwhile (by another session's request).
        let Some((_, before)) = gap else {
            return Ok(Observed {
                description: "Fetched earlier events".to_owned(),
                events: vec![],
            });
        };
        let previous: Option<i64> = tx.query_row(
            "SELECT max(pos) FROM matrix_event WHERE room = ?1 AND pos < ?2",
            params![self.room.0, before],
            |r| r.get(0),
        )?;
        // Up to the first already stored, which closes the gap.
        let stored = |e: &ObservedEvent| -> Result<bool> {
            Ok(tx
                .query_row(
                    "SELECT 1 FROM matrix_event WHERE room = ?1 AND event_id = ?2",
                    params![self.room.0, e.event_id],
                    |_| Ok(()),
                )
                .optional()?
                .is_some())
        };
        let mut missing = vec![];
        let mut seen = HashSet::new();
        let mut closed = false;
        for e in self.events {
            if stored(&e)? {
                closed = true;
                break;
            }
            // A page may list an event twice (tuwunel gave two rooms one
            // id, and the room its creation twice): it is stored once.
            if seen.insert(e.event_id.clone()) {
                missing.push(e);
            }
        }
        let n = missing.len() as i64;
        ensure!(
            previous.is_none_or(|previous| before - n > previous),
            "{n} events do not fit in the gap {} of room {}",
            self.gap.0,
            self.room.0
        );
        // Oldest first, just before the gap's event.
        missing.reverse();
        let positions: Vec<i64> = (0..n).map(|i| before - n + i).collect();
        // An error, not a panic: a panic here, holding the database,
        // poisons it for every request after.
        let added: Vec<RoomEventId> = insert_events(tx, self.room, &missing, &positions)?
            .into_iter()
            .zip(&missing)
            .map(|(id, e)| {
                id.with_context(|| {
                    format!(
                        "event {} of room {} was not stored",
                        e.event_id, self.room.0
                    )
                })
            })
            .collect::<Result<_>>()?;
        tx.execute("DELETE FROM matrix_gap WHERE id = ?1", [self.gap.0])?;
        let left = match added.first() {
            Some(oldest) if !closed && !self.start => {
                let id = tx.query_row(
                    "INSERT INTO matrix_gap (room, before_event) VALUES (?1, ?2) RETURNING id",
                    params![self.room.0, oldest.0],
                    |r| r.get(0),
                )?;
                Some(GapId(id))
            }
            _ => None,
        };
        let redacted = redact(tx, self.room, &self.version, &added)?;
        let mut touched = touched(tx, &added, &redacted)?;
        // Earlier messages of members named later.
        add_touched(&mut touched, name_unnamed(tx, self.room, &added)?);
        // What is before them is read, as of synced events.
        observe_receipts(tx, self.room, &self.own_receipts)?;
        observe_thread_receipts(tx, self.room, &self.own_thread_receipts)?;
        observe_fully_read(tx, self.room, self.fully_read.as_deref())?;
        let listed: Vec<RoomEventId> = listed_events(tx, self.room, &added)?
            .into_iter()
            .map(|e| e.id)
            .collect();
        let left = left.map(|left| {
            gaps(tx, self.room).map(|gaps| {
                *gaps
                    .iter()
                    .find(|g| g.id == left)
                    .expect("the gap left is the room's")
            })
        });
        let mut events = vec![ServerEvent::TimelineFilled(TimelineFilled {
            room: self.room,
            gap: self.gap,
            events: listed,
            left: left.transpose()?,
        })];
        if !touched.is_empty() {
            events.push(ServerEvent::TimelineChanged(TimelineChanged {
                room: self.room,
                events: touched,
            }));
        }
        // Unread counts, as of the read marker.
        events.push(ServerEvent::RoomsChanged(RoomsChanged {
            rooms: vec![self.room],
        }));
        Ok(Observed {
            description: match added.len() {
                1 => "Fetched 1 earlier event".to_owned(),
                n => format!("Fetched {n} earlier events"),
            },
            events,
        })
    }
}

/// Those of `events` that the room's timeline lists, as it lists them, in
/// its order.
pub fn listed_events(
    tx: &Transaction,
    room: RoomId,
    events: &[RoomEventId],
) -> Result<Vec<RoomEvent>> {
    let ids = serde_json::to_string(&events.iter().map(|e| e.0).collect::<Vec<_>>())?;
    // By their ids (`+room`: not by the room's index of positions, which
    // walks every event of the room for the order).
    query_events(
        tx,
        room,
        &format!(
            "SELECT {COLUMNS} FROM matrix_event e
             WHERE +e.room = ?1 AND e.id IN (SELECT value FROM json_each(?2)) AND {LISTED}
             ORDER BY e.pos"
        ),
        params![room.0, ids],
    )
}

/// A pattern of `LIKE ... ESCAPE '\\'` that has `text`, its own `%` and
/// `_` (and the escape) escaped.
pub(crate) fn having(text: &str) -> String {
    let escaped = text
        .replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_");
    format!("%{escaped}%")
}

/// SQL of the messages whose text, or that of one of their edits, has
/// the words of `phrase` (a parameter: an FTS5 expression, of
/// `uplink_query::fts_phrase`), by the full-text index: their ids, each
/// once.
pub(crate) fn with_text(phrase: &str) -> String {
    format!(
        "SELECT f.rowid AS id FROM matrix_event_fts f WHERE matrix_event_fts MATCH {phrase}
         UNION
         SELECT o.id FROM matrix_event_fts f
         JOIN matrix_event x ON x.id = f.rowid
         JOIN matrix_event o ON o.room = x.room AND o.event_id = x.relates_to
         WHERE matrix_event_fts MATCH {phrase} AND x.rel_type = 'm.replace' AND x.sender = o.sender"
    )
}

/// Of the room's pinned events, those stored and listed, in the order
/// pinned.
pub fn pinned(tx: &Transaction, room: RoomId) -> Result<Vec<RoomEvent>> {
    query_events(
        tx,
        room,
        &format!(
            "SELECT {COLUMNS} FROM matrix_room r
             JOIN matrix_room_pin p ON p.room = r.id AND p.desired
             JOIN matrix_event e ON e.room = r.id AND e.event_id = p.event
             WHERE r.id = ?1 AND {LISTED}
             ORDER BY {order}",
            order = pins::ORDER
        ),
        params![room.0],
    )
}

/// The thread whose root is `root`, if the main timeline lists it: the
/// root, and the thread's messages, in timeline order.
/// A thread: its root, its messages in timeline order, and its read
/// marker, if set (MSC3771).
pub type Thread = (RoomEvent, Vec<RoomEvent>, Option<ReadMarker>);

pub fn thread(tx: &Transaction, room: RoomId, root: RoomEventId) -> Result<Option<Thread>> {
    let Some(root) = query_events(
        tx,
        room,
        &format!(
            "SELECT {COLUMNS} FROM matrix_event e
             WHERE e.room = ?1 AND e.id = ?2 AND {LISTED} AND {MAIN}"
        ),
        params![room.0, root.0],
    )?
    .pop() else {
        return Ok(None);
    };
    let replies = query_events(
        tx,
        room,
        &format!(
            "SELECT {COLUMNS} FROM matrix_event e
             WHERE e.room = ?1 AND e.rel_type = 'm.thread' AND e.relates_to = ?2 AND {LISTED}
             ORDER BY e.pos"
        ),
        params![room.0, root.event_id],
    )?;
    let read = tx
        .query_row(
            "SELECT e.id, e.pos FROM matrix_thread_read t JOIN matrix_event e ON e.id = t.read_up_to
             WHERE t.room = ?1 AND t.root = ?2",
            params![room.0, root.event_id],
            |r| {
                Ok(ReadMarker {
                    event: RoomEventId(r.get(0)?),
                    pos: r.get(1)?,
                })
            },
        )
        .optional()?;
    Ok(Some((root, replies, read)))
}

/// The latest message of the thread whose root is `root` (a Matrix event
/// id), else the root: what a message sent to it answers by fallback.
pub fn thread_latest(conn: &Connection, room: RoomId, root: &str) -> Result<String> {
    Ok(conn
        .query_row(
            "SELECT event_id FROM matrix_event
             WHERE room = ?1 AND rel_type = 'm.thread' AND relates_to = ?2
             ORDER BY pos DESC LIMIT 1",
            params![room.0, root],
            |r| r.get(0),
        )
        .optional()?
        .unwrap_or_else(|| root.to_owned()))
}

/// The edits of the room's message `event` by its sender, oldest first.
pub fn edits(tx: &Transaction, room: RoomId, event: RoomEventId) -> Result<Vec<RoomEvent>> {
    query_events(
        tx,
        room,
        &format!(
            "SELECT {COLUMNS} FROM matrix_event t JOIN matrix_event e
               ON e.room = t.room AND e.relates_to = t.event_id
             WHERE t.room = ?1 AND t.id = ?2 AND {EDIT} ORDER BY e.ts, e.event_id"
        ),
        params![room.0, event.0],
    )
}

/// Of an event `t`, whether `e` is a valid edit of it: a message replacing
/// it, sent by its sender, with new content, and neither redacted. An edit
/// is not edited itself.
const EDIT: &str = "e.rel_type = 'm.replace' AND e.type = 'm.room.message' AND NOT e.redacted
    AND NOT t.redacted AND e.sender = t.sender AND coalesce(t.rel_type, '') != 'm.replace'
    AND json_type(e.raw_json, '$.content.\"m.new_content\"') = 'object'";

/// The events `sql` selects, of [`COLUMNS`], with what relates to them.
fn query_events(
    tx: &Transaction,
    room: RoomId,
    sql: &str,
    params: impl uplink_storage::rusqlite::Params,
) -> Result<Vec<RoomEvent>> {
    let rows: Vec<(RoomEvent, Option<String>)> = tx
        .prepare(sql)?
        .query_map(params, room_event)?
        .collect::<Result<_, _>>()?;
    let mut latest_edit = tx.prepare(&format!(
        "SELECT e.event_id, e.ts, json_extract(e.raw_json, '$.content.\"m.new_content\"')
         FROM matrix_event t JOIN matrix_event e ON e.room = t.room AND e.relates_to = t.event_id
         WHERE t.id = ?1 AND {EDIT}
         ORDER BY e.ts DESC, e.event_id DESC LIMIT 1"
    ))?;
    let mut reactions = tx.prepare(&format!(
        "SELECT json_extract(e.raw_json, '$.content.\"m.relates_to\".key'),
                e.sender, e.sender_name, e.event_id, {SHORTCODE}
         FROM matrix_event t JOIN matrix_event e ON e.room = t.room AND e.relates_to = t.event_id
         WHERE t.id = ?1 AND e.rel_type = 'm.annotation' AND e.type = 'm.reaction'
           AND NOT e.redacted
           AND json_type(e.raw_json, '$.content.\"m.relates_to\".key') = 'text'
         ORDER BY e.id"
    ))?;
    let mut replied = tx.prepare(&format!(
        "SELECT t.id, t.event_id, t.sender, t.sender_name, t.type, t.redacted,
                coalesce(json_extract(e.raw_json, '$.content.\"m.new_content\".msgtype'), t.msgtype),
                coalesce(json_extract(e.raw_json, '$.content.\"m.new_content\".body'), t.body)
         FROM matrix_event t LEFT JOIN matrix_event e ON e.id = (
           SELECT e.id FROM matrix_event e
           WHERE e.room = t.room AND e.relates_to = t.event_id AND {EDIT}
           ORDER BY e.ts DESC, e.event_id DESC LIMIT 1)
         WHERE t.room = ?1 AND t.event_id = ?2"
    ))?;
    let mut thread = tx.prepare(&format!(
        "SELECT count(*),
                (SELECT e.event_id FROM matrix_event e
                 WHERE e.room = t.room AND e.relates_to = t.event_id AND e.rel_type = 'm.thread'
                   AND {LISTED}
                 ORDER BY e.pos DESC LIMIT 1)
         FROM matrix_event t JOIN matrix_event e ON e.room = t.room AND e.relates_to = t.event_id
         WHERE t.id = ?1 AND e.rel_type = 'm.thread' AND {LISTED}"
    ))?;
    let mut events = Vec::with_capacity(rows.len());
    for (mut event, reply_to) in rows {
        event.edit = latest_edit
            .query_row([event.id.0], |r| {
                Ok(EventEdit {
                    event_id: r.get(0)?,
                    ts: r.get(1)?,
                    content: r.get(2)?,
                    html: None,
                })
            })
            .optional()?;
        if let Some(edit) = &mut event.edit {
            let content: serde_json::Value = serde_json::from_str(&edit.content)?;
            edit.html = html::sanitized(room, event.id, &content);
        }
        let raw: serde_json::Value = serde_json::from_str(&event.raw)?;
        event.html = html::sanitized(room, event.id, &raw["content"]);
        for row in reactions.query_map([event.id.0], |r| {
            Ok((
                r.get::<_, String>(0)?,
                Reactor {
                    sender: r.get(1)?,
                    sender_name: r.get(2)?,
                    event_id: r.get(3)?,
                },
                r.get::<_, Option<String>>(4)?,
            ))
        })? {
            let (key, reactor, shortcode) = row?;
            match event.reactions.iter_mut().find(|r| r.key == key) {
                Some(reaction) => {
                    // Each sender counts once per key.
                    if !reaction.senders.iter().any(|s| s.sender == reactor.sender) {
                        reaction.senders.push(reactor);
                    }
                    if reaction.shortcode.is_none() {
                        reaction.shortcode = shortcode;
                    }
                }
                None => event.reactions.push(Reaction {
                    key,
                    shortcode,
                    senders: vec![reactor],
                }),
            }
        }
        let mut summed = |event_id: &str| {
            replied
                .query_row(params![room.0, event_id], |r| {
                    Ok(RepliedEvent {
                        id: RoomEventId(r.get(0)?),
                        event_id: r.get(1)?,
                        sender: r.get(2)?,
                        sender_name: r.get(3)?,
                        kind: r.get(4)?,
                        redacted: r.get(5)?,
                        msgtype: r.get(6)?,
                        body: r.get(7)?,
                    })
                })
                .optional()
        };
        if let Some(reply_to) = reply_to {
            event.replied = summed(&reply_to)?;
        }
        let (replies, latest): (u32, Option<String>) =
            thread.query_row([event.id.0], |r| Ok((r.get(0)?, r.get(1)?)))?;
        if let Some(latest) = latest {
            event.thread = Some(ThreadSummary {
                replies,
                latest: summed(&latest)?.expect("the thread's latest is stored"),
            });
        }
        events.push(event);
    }
    Ok(events)
}
