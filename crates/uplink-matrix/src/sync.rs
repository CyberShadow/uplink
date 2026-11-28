//! The sync task of a Matrix account (SPEC §9): mirrors rooms and their
//! timelines into uplink, sends queued messages and pushes the read
//! marker.
//!
//! Two loops share the account's client: one long-polls `/sync` (v2,
//! which every homeserver has) and records what it delivers; the other
//! sends and pushes when the user changes something, so that sending does
//! not wait for a long poll to return. Others by their side decrypt late
//! and fetch rooms' history (`crawl`).

use crate::{
    bridge, client,
    crawl::Crawler,
    follows::{self, Evaluator, Follows, FollowsSeen},
    image_packs, markdown,
    membership::Memberships,
    notification_sound,
    pins::Pins,
    reconciler::{self, Homeserver, Kind, Rooms},
    room_tags::{self, Tags},
    rooms::{
        self, Decrypted, ObservedEvent, ObservedInvitation, ObservedRoom, Push, ReceiptSent,
        SpaceChild, Synced,
    },
    send::{
        self, SendFailed, SendStarted, SendSucceeded, TakeBackFailed, TakeBackStarted,
        TakeBackSucceeded,
    },
    space_order::{self, Orders},
    verification,
};
use anyhow::{Context, Result};
use matrix_sdk::encryption::backups::BackupState;
use matrix_sdk::ruma::events::key::verification::request::ToDeviceKeyVerificationRequestEvent;
use matrix_sdk::ruma::{events::room::encrypted::OriginalSyncRoomEncryptedEvent, serde::Raw};
use matrix_sdk::stream::StreamExt;
use matrix_sdk::{
    attachment::AttachmentConfig,
    config::{SyncSettings, SyncToken},
    deserialized_responses::{
        RawAnySyncOrStrippedState, RawSyncOrStrippedState, TimelineEvent, TimelineEventKind,
    },
    room::reply::{EnforceThread, Reply},
    ruma::{
        api::client::{
            filter::{FilterDefinition, RoomEventFilter},
            receipt::create_receipt::v3::ReceiptType,
            sync::sync_events::v3::Filter,
        },
        events::{
            receipt::ReceiptThread,
            room::message::{AddMentions, FormattedBody, TextMessageEventContent},
            AnyRoomAccountDataEvent, GlobalAccountDataEventType, StateEventType,
        },
        EventId, OwnedEventId, OwnedTransactionId, RoomId, UserId,
    },
    sync::{State, SyncResponse, Timeline},
    Client, Room,
};
use serde_json::json;
use std::{
    collections::HashMap,
    path::Path,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::sync::{
    broadcast::{self, error::RecvError},
    mpsc,
};
use uplink_config::MatrixAccountConfig;
use uplink_protocol::{
    matrix::{
        Bridge, Encryption, MatrixContent, MemberAction, Membership, ReceiptsChanged, RoomMember,
        SecurityChanged, TextFormat, Typing,
    },
    LogEntry, Notice, Source,
};
use uplink_storage::{
    rusqlite::Connection,
    seal::MasterKey,
    store::{Store, VariantHash},
};
use uplink_tx_log::{
    push::{self, PushFailing},
    reconcile::Ended,
    reconciler::PushEnded,
    Conflict, Dispatcher, Observation,
};

/// How long a `/sync` long poll waits for something to happen.
const LONG_POLL: Duration = Duration::from_secs(30);
/// The long poll of the first `/sync`. Without a token there is always
/// something to answer with, every room, so the homeserver does not wait;
/// but building that answer can take it minutes on a large account. The
/// SDK allows a sync request its long poll on top of the usual request
/// timeout (30 seconds), so this is what lets the first sync finish.
const FIRST_SYNC: Duration = Duration::from_secs(600);
/// How often the sender checks for work when nothing wakes it.
const SEND_INTERVAL: Duration = Duration::from_secs(30);
const MAX_BACKOFF: Duration = Duration::from_secs(60);

pub struct Sync {
    account: MatrixAccountConfig,
    clients: client::Clients,
    key: Arc<MasterKey>,
    dispatcher: Dispatcher,
    data_root: std::path::PathBuf,
}

impl Sync {
    /// `clients`: where to put the account's client once restored.
    pub fn new(
        account: &MatrixAccountConfig,
        clients: client::Clients,
        key: Arc<MasterKey>,
        dispatcher: Dispatcher,
        data_root: &Path,
    ) -> Self {
        Self {
            account: account.clone(),
            clients,
            key,
            dispatcher,
            data_root: data_root.to_owned(),
        }
    }

    /// Runs until the process exits, retrying failures with backoff.
    pub async fn run(self) {
        let id = self.account.id.clone();
        let client = retry(&id, "restoring the session", || async {
            client::restore(&self.account, &self.key).await
        })
        .await;
        self.clients.insert(&id, client.clone());
        // Verifications other devices of the account ask for.
        let (clients, dispatcher, account) =
            (self.clients.clone(), self.dispatcher.clone(), id.clone());
        client.add_event_handler(
            move |event: ToDeviceKeyVerificationRequestEvent, client: Client| {
                let (clients, dispatcher, account) =
                    (clients.clone(), dispatcher.clone(), account.clone());
                async move {
                    if Some(&*event.sender) != client.user_id() {
                        return;
                    }
                    let Some(request) = client
                        .encryption()
                        .get_verification_request(&event.sender, &event.content.transaction_id)
                        .await
                    else {
                        return;
                    };
                    verification::track(&clients, &dispatcher, &account, request);
                }
            },
        );
        let reader = |what| {
            uplink_storage::open_reader(&self.data_root)
                .map(|conn| Arc::new(Mutex::new(conn)))
                .unwrap_or_else(|e| panic!("opening a reader for the Matrix {what}: {e:#}"))
        };
        let sender = Sender {
            account: id.clone(),
            client: client.clone(),
            blobs: Store::blobs(&self.data_root),
            dispatcher: self.dispatcher.clone(),
            reader: reader("sender"),
            wake: self.dispatcher.hub().subscribe(),
        };
        let (undecryptable, received) = mpsc::unbounded_channel();
        let (id_for_security, client_for_security) = (id.clone(), client.clone());
        let dispatcher = self.dispatcher.clone();
        let redecryptor = Redecryptor {
            account: id.clone(),
            client: client.clone(),
            dispatcher: self.dispatcher.clone(),
            reader: reader("redecryptor"),
            undecryptable: received,
        };
        let crawler = Crawler {
            account: id.clone(),
            client: client.clone(),
            dispatcher: self.dispatcher.clone(),
            reader: reader("crawler"),
            members: self.account.history_members,
            wake: self.dispatcher.hub().subscribe(),
        };
        let syncer = Syncer {
            account: id,
            client,
            dispatcher: self.dispatcher,
            reader: reader("sync"),
            undecryptable,
        };
        let security = watch_security(id_for_security, client_for_security, dispatcher);
        tokio::join!(
            sender.run(),
            syncer.run(),
            redecryptor.run(),
            security,
            crawler.run()
        );
    }
}

/// Runs `f` until it succeeds, with backoff.
pub(crate) async fn retry<T, F: std::future::Future<Output = Result<T>>>(
    account: &str,
    what: &str,
    mut f: impl FnMut() -> F,
) -> T {
    let mut backoff = Duration::from_secs(1);
    loop {
        match f().await {
            Ok(t) => return t,
            Err(e) => {
                tracing::warn!(account, "{what} failed: {e:#}");
                tokio::time::sleep(backoff).await;
                backoff = (backoff * 2).min(MAX_BACKOFF);
            }
        }
    }
}

pub(crate) async fn read<R: Send + 'static>(
    reader: &Arc<Mutex<Connection>>,
    f: impl FnOnce(&Connection) -> Result<R> + Send + 'static,
) -> Result<R> {
    let reader = reader.clone();
    match tokio::task::spawn_blocking(move || f(&reader.lock().expect("reader poisoned"))).await {
        Ok(r) => r,
        Err(e) => std::panic::resume_unwind(e.into_panic()),
    }
}

// ── receiving ─────────────────────────────────────────────────────────────

struct Syncer {
    account: String,
    client: Client,
    dispatcher: Dispatcher,
    reader: Arc<Mutex<Connection>>,
    /// Where events recorded undecryptable go, to be decrypted later.
    undecryptable: mpsc::UnboundedSender<Vec<(String, String)>>,
}

impl Syncer {
    async fn run(self) {
        // What the homeserver supports is cached in the store for a day,
        // and refreshed only then: asked anew as uplink starts, so that a
        // restart sees what it now supports (thread subscriptions,
        // SPEC §9.5) and not what it did.
        if let Err(error) = self.client.reset_supported_versions().await {
            tracing::warn!(account = %self.account, "forgetting what the homeserver supports: {error:#}");
        }
        let account = self.account.clone();
        let reader = self.reader.clone();
        let recorded = retry(&self.account, "reading the sync state", || {
            let account = account.clone();
            let reader = reader.clone();
            async move { read(&reader, move |conn| rooms::sync_state(conn, &account)).await }
        })
        .await;
        let mut token = recorded.map(|s| s.next_batch);
        loop {
            token = Some(retry(&self.account, "sync", || self.sync(token.clone())).await);
        }
    }

    /// Syncs once from `token` (from the start if `None`), and records what
    /// changed; returns the token to sync from next.
    async fn sync(&self, token: Option<String>) -> Result<String> {
        let first = token.is_none();
        let settings = SyncSettings::new()
            .filter(filter())
            .token(match token {
                Some(token) => SyncToken::Specific(token),
                None => SyncToken::NoToken,
            })
            .timeout(if first { FIRST_SYNC } else { LONG_POLL });
        let as_of = read(&self.reader, uplink_tx_log::as_of).await?;
        let response = self.client.sync_once(settings).await?;
        let follows = follows::supported(&self.client).await?;
        let next_batch = response.next_batch.clone();
        let moment = self.moment(&response).await?;
        let packs_changed = response.account_data.iter().any(|raw| {
            matches!(raw.get_field::<String>("type"),
                     Ok(Some(t)) if t == image_packs::USER_PACK || t == image_packs::EMOTE_ROOMS)
        });
        let packs = if first || packs_changed {
            Some(self.account_packs().await?)
        } else {
            None
        };
        // Of a sync's news only (not a first sync's history), the
        // homeserver is asked what it has of threads, and mentions follow.
        let news_since = if first {
            None
        } else {
            let account = self.account.clone();
            read(&self.reader, move |conn| rooms::news_since(conn, &account)).await?
        };
        let mut evaluator = Evaluator {
            client: &self.client,
            reader: Some(&self.reader),
            known: HashMap::new(),
            account: &self.account,
            sync: news_since,
            seen: vec![],
        };
        let rooms = self.observe(response, first, &mut evaluator).await?;
        let seen = evaluator.seen;
        let undecryptable: Vec<(String, String)> = rooms
            .iter()
            .flat_map(|room| {
                room.events
                    .iter()
                    .filter(|e| e.encryption == Encryption::Undecryptable)
                    .map(|e| (room.room_id.clone(), e.raw.clone()))
            })
            .collect();
        if first || !rooms.is_empty() || packs.is_some() {
            self.dispatcher
                .observe(
                    self.account.clone(),
                    Synced {
                        next_batch: next_batch.clone(),
                        as_of,
                        rooms,
                        follows,
                        packs,
                    },
                )
                .await?;
        }
        // Once the rooms are stored.
        if !seen.is_empty() {
            self.dispatcher
                .observe(self.account.clone(), FollowsSeen { as_of, seen })
                .await?;
        }
        self.notify(moment).await?;
        if !undecryptable.is_empty() {
            self.undecryptable
                .send(undecryptable)
                .expect("the redecryptor runs as long as the syncer");
        }
        Ok(next_batch)
    }

    /// What the response says of the moment, by joined room: who is
    /// typing, if that changed, and whether others sent read receipts.
    async fn moment(&self, response: &SyncResponse) -> Result<Vec<Moment>> {
        let own = self.client.user_id().context("the client has no user")?;
        let mut moments = vec![];
        for (room_id, update) in &response.rooms.joined {
            let mut moment = Moment {
                room_id: room_id.to_string(),
                typing: None,
                receipts: false,
            };
            for raw in &update.ephemeral {
                let event: serde_json::Value = serde_json::from_str(raw.json().get())?;
                match event["type"].as_str() {
                    Some("m.typing") => {
                        let room = self.client.get_room(room_id).with_context(|| {
                            format!("synced room {room_id} is not in the client")
                        })?;
                        let mut users = vec![];
                        for user in event["content"]["user_ids"]
                            .as_array()
                            .into_iter()
                            .flatten()
                        {
                            let user = <&UserId>::try_from(
                                user.as_str()
                                    .context("m.typing with a user id not a string")?,
                            )?;
                            if user == own {
                                continue;
                            }
                            let name = room
                                .get_member_no_sync(user)
                                .await?
                                .and_then(|member| member.display_name().map(str::to_owned));
                            users.push(RoomMember {
                                user: user.to_string(),
                                name,
                            });
                        }
                        moment.typing = Some(users);
                    }
                    Some("m.receipt") => {
                        moment.receipts |= receipts_of_others(own, &event);
                    }
                    _ => {}
                }
            }
            if moment.typing.is_some() || moment.receipts {
                moments.push(moment);
            }
        }
        Ok(moments)
    }

    /// Tells connected clients of the moment, in rooms recorded.
    async fn notify(&self, moments: Vec<Moment>) -> Result<()> {
        if moments.is_empty() {
            return Ok(());
        }
        let account = self.account.clone();
        let ids: Vec<String> = moments.iter().map(|m| m.room_id.clone()).collect();
        let rooms = read(&self.reader, move |conn| {
            rooms::room_ids(conn, &account, &ids)
        })
        .await?;
        let hub = self.dispatcher.hub();
        for (moment, room) in moments.into_iter().zip(rooms) {
            let Some(room) = room else { continue };
            if let Some(users) = moment.typing {
                hub.notify(Notice::Typing(Typing { room, users }));
            }
            if moment.receipts {
                hub.notify(Notice::ReceiptsChanged(ReceiptsChanged { room }));
            }
        }
        Ok(())
    }

    /// The rooms in `response` with changes uplink may store: events, the
    /// account's own receipts, state (a name, an avatar, a space's
    /// children), account data (a space's order), or membership. Others' receipts are not stored, so on
    /// their own they are not changes; but the first sync records every
    /// room.
    async fn observe(
        &self,
        response: SyncResponse,
        first: bool,
        evaluator: &mut Evaluator<'_>,
    ) -> Result<Vec<ObservedRoom>> {
        let own = self.client.user_id().context("the client has no user")?;
        let mut observed = vec![];
        for (room_id, update) in response.rooms.joined {
            let receipts = own_receipts(own, &update.ephemeral)?;
            let state = match &update.state {
                State::Before(events) | State::After(events) => events,
            };
            if first
                || !update.timeline.events.is_empty()
                || !state.is_empty()
                || !update.account_data.is_empty()
                || !receipts.is_empty()
            {
                let data = AccountData::of(&update.account_data, first)?;
                observed.push(
                    self.room(
                        &room_id,
                        Membership::Joined,
                        update.timeline,
                        receipts,
                        data,
                        evaluator,
                    )
                    .await?,
                );
            }
        }
        for (room_id, update) in response.rooms.left {
            let data = AccountData::of(&update.account_data, first)?;
            observed.push(
                self.room(
                    &room_id,
                    Membership::Left,
                    update.timeline,
                    OwnReceipts::default(),
                    data,
                    evaluator,
                )
                .await?,
            );
        }
        for room_id in response.rooms.invited.into_keys() {
            observed.push(
                self.room(
                    &room_id,
                    Membership::Invited,
                    Timeline::default(),
                    OwnReceipts::default(),
                    AccountData::default(),
                    evaluator,
                )
                .await?,
            );
        }
        Ok(observed)
    }

    async fn room(
        &self,
        room_id: &RoomId,
        membership: Membership,
        Timeline {
            events, limited, ..
        }: Timeline,
        receipts: OwnReceipts,
        data: AccountData,
        evaluator: &mut Evaluator<'_>,
    ) -> Result<ObservedRoom> {
        let room = self
            .client
            .get_room(room_id)
            .with_context(|| format!("synced room {room_id} is not in the client"))?;
        let mut names = HashMap::new();
        let mut observed = Vec::with_capacity(events.len());
        for event in &events {
            observed.push(timeline_event(&room, event, &mut names).await?);
        }
        evaluator.evaluate(&room, &mut observed, &events).await?;
        Ok(ObservedRoom {
            room_id: room_id.to_string(),
            name: room.display_name().await?.to_string(),
            encrypted: room.encryption_state().is_encrypted(),
            membership,
            space: room.is_space(),
            direct: room.is_direct().await?,
            avatar: avatar(&room).await?,
            bridge: bridge(&room).await?,
            children: space_children(&room).await?,
            space_order: data.space_order,
            sound: data.sound,
            tags: data.tags,
            topic: room.topic().filter(|t| !t.trim().is_empty()),
            alias: room.canonical_alias().map(|a| a.to_string()),
            pinned: room
                .pinned_event_ids()
                .unwrap_or_default()
                .iter()
                .map(ToString::to_string)
                .collect(),
            // Of a room invited to, by the default levels: not.
            may_pin: room.power_levels_or_default().await.user_can_send_state(
                room.own_user_id(),
                matrix_sdk::ruma::events::StateEventType::RoomPinnedEvents,
            ),
            joined_members: room.joined_members_count(),
            created: created(&room).await?,
            version: room
                .version()
                .unwrap_or(matrix_sdk::ROOM_VERSION_FALLBACK)
                .to_string(),
            events: observed,
            limited,
            own_receipts: receipts.room,
            own_thread_receipts: receipts.threads,
            fully_read: room.fully_read_event_id().map(|e| e.to_string()),
            image_packs: image_packs(&room).await?,
            invitation: match membership {
                Membership::Invited => Some(invitation(&room).await?),
                Membership::Joined | Membership::Left => None,
            },
        })
    }

    /// What the account's account data says of image packs, as the
    /// client's store has it.
    async fn account_packs(&self) -> Result<image_packs::AccountPacks> {
        let account = self.client.account();
        let content = |raw: Option<Raw<_>>| -> Result<Option<serde_json::Value>> {
            raw.map(|raw| serde_json::from_str(raw.json().get()))
                .transpose()
                .map_err(Into::into)
        };
        let user = content(
            account
                .account_data_raw(GlobalAccountDataEventType::from(image_packs::USER_PACK))
                .await?,
        )?;
        let everywhere = content(
            account
                .account_data_raw(GlobalAccountDataEventType::from(image_packs::EMOTE_ROOMS))
                .await?,
        )?;
        Ok(image_packs::AccountPacks {
            user: user.as_ref().map(image_packs::Pack::parse),
            everywhere: everywhere
                .as_ref()
                .map(image_packs::parse_emote_rooms)
                .unwrap_or_default(),
        })
    }
}

/// Of a room invited to, who invited the account: the sender of its own
/// `m.room.member` in the stripped state.
async fn invitation(room: &Room) -> Result<ObservedInvitation> {
    let invite = room.invite_details().await?;
    Ok(ObservedInvitation {
        inviter: invite.inviter_id.to_string(),
        inviter_name: invite
            .inviter
            .and_then(|member| member.display_name().map(str::to_owned)),
    })
}

/// The room's image packs, by state key, in its order: of a room invited
/// to, none, as its stripped state has none.
async fn image_packs(room: &Room) -> Result<Vec<(String, image_packs::Pack)>> {
    let mut packs = vec![];
    for event in room
        .get_state_events(StateEventType::from(image_packs::ROOM_PACKS))
        .await?
    {
        let RawAnySyncOrStrippedState::Sync(raw) = event else {
            continue;
        };
        let event: serde_json::Value = serde_json::from_str(raw.json().get())?;
        let key = event["state_key"]
            .as_str()
            .context("a state event without a state key")?;
        packs.push((key.to_owned(), image_packs::Pack::parse(&event["content"])));
    }
    packs.sort_by(|a, b| a.0.cmp(&b.0));
    Ok(packs)
}

/// The room's avatar or, of a direct chat without one, the other user's,
/// as Element shows.
async fn avatar(room: &Room) -> Result<Option<String>> {
    if let Some(url) = room.avatar_url() {
        return Ok(Some(url.to_string()));
    }
    let targets = room.direct_targets();
    let [target] = targets.iter().collect::<Vec<_>>()[..] else {
        return Ok(None);
    };
    let Some(user) = target.as_user_id() else {
        return Ok(None);
    };
    Ok(room
        .get_member_no_sync(user)
        .await?
        .and_then(|member| member.avatar_url().map(ToString::to_string)))
}

/// The room's bridge: of its bridge state, by type then state key, the
/// first that tells of one (`bridge::parse`); of a room invited to, as its
/// stripped state has it.
async fn bridge(room: &Room) -> Result<Option<Bridge>> {
    for kind in bridge::EVENT_TYPES {
        let mut events = vec![];
        for event in room.get_state_events(StateEventType::from(kind)).await? {
            let raw = match &event {
                RawAnySyncOrStrippedState::Sync(raw) => raw.json().get(),
                RawAnySyncOrStrippedState::Stripped(raw) => raw.json().get(),
            };
            let event: serde_json::Value = serde_json::from_str(raw)?;
            let key = event["state_key"]
                .as_str()
                .context("a state event without a state key")?
                .to_owned();
            events.push((key, event));
        }
        events.sort_by(|a, b| a.0.cmp(&b.0));
        if let Some(bridge) = events
            .iter()
            .find_map(|(_, event)| bridge::parse(&event["content"]))
        {
            return Ok(Some(bridge));
        }
    }
    Ok(None)
}

/// The rooms a space lists (none, of a room that is not a space).
async fn space_children(room: &Room) -> Result<Vec<SpaceChild>> {
    let mut children = vec![];
    for event in room.get_state_events(StateEventType::SpaceChild).await? {
        let raw = match &event {
            RawAnySyncOrStrippedState::Sync(raw) => raw.json().get(),
            RawAnySyncOrStrippedState::Stripped(raw) => raw.json().get(),
        };
        children.extend(SpaceChild::parse(raw)?);
    }
    Ok(children)
}

/// What a sync response's account data of a room tells of what uplink
/// reconciles (SPEC §6.6): as the response has it, not the client's store,
/// which may be newer or older than what uplink knows (§6.6.2). The first
/// sync tells all of a room's account data, so what it lacks the room has
/// none of; later ones tell only what changed.
#[derive(Default)]
struct AccountData {
    tags: Option<Vec<String>>,
    space_order: Option<Option<String>>,
    sound: Option<Option<String>>,
}

/// When the room was created, by its `m.room.create` as the client's store
/// has it: of a room invited to, only stripped, which has no time.
async fn created(room: &Room) -> Result<Option<i64>> {
    use matrix_sdk::ruma::events::room::create::RoomCreateEventContent;
    Ok(
        match room
            .get_state_event_static::<RoomCreateEventContent>()
            .await?
        {
            Some(RawSyncOrStrippedState::Sync(raw)) => {
                let event: serde_json::Value = serde_json::from_str(raw.json().get())?;
                Some(
                    event["origin_server_ts"]
                        .as_i64()
                        .context("m.room.create without origin_server_ts")?,
                )
            }
            Some(RawSyncOrStrippedState::Stripped(_)) | None => None,
        },
    )
}

impl AccountData {
    fn of(account_data: &[Raw<AnyRoomAccountDataEvent>], first: bool) -> Result<Self> {
        let mut data = Self {
            tags: first.then(Vec::new),
            space_order: first.then_some(None),
            sound: first.then_some(None),
        };
        for raw in account_data {
            let event: serde_json::Value = serde_json::from_str(raw.json().get())?;
            let content = &event["content"];
            match event["type"].as_str() {
                Some("m.tag") => data.tags = Some(room_tags::parse(content)?),
                Some(space_order::EVENT_TYPE) => {
                    data.space_order = Some(space_order::parse(content));
                }
                Some(notification_sound::EVENT_TYPE) => {
                    data.sound = Some(notification_sound::parse(content));
                }
                _ => {}
            }
        }
        Ok(data)
    }
}

/// The sync filter: no presence, and of ephemeral events receipts and
/// typing.
fn filter() -> Filter {
    let mut filter = FilterDefinition::with_lazy_loading();
    filter.presence = matrix_sdk::ruma::api::client::filter::Filter::ignore_all();
    filter.room.ephemeral = RoomEventFilter::default();
    filter.room.ephemeral.types = Some(vec!["m.receipt".to_owned(), "m.typing".to_owned()]);
    Filter::FilterDefinition(filter)
}

/// The event as stored, with its sender's name in the room, which `names`
/// caches.
/// Its push rules are as the SDK evaluated them, which do not know the
/// threads followed: of a message of a thread, [`Evaluator`] evaluates
/// them again.
pub(crate) async fn timeline_event(
    room: &Room,
    event: &TimelineEvent,
    names: &mut HashMap<String, Option<String>>,
) -> Result<ObservedEvent> {
    let encryption = match &event.kind {
        TimelineEventKind::Decrypted(_) => Encryption::Decrypted,
        TimelineEventKind::UnableToDecrypt { .. } => Encryption::Undecryptable,
        TimelineEventKind::PlainText { .. } => Encryption::None,
    };
    let mut parsed = ObservedEvent::parse(event.raw().json().get(), None, encryption)?;
    parsed.push = Push::of(event.push_actions());
    if !names.contains_key(&parsed.sender) {
        let user = <&UserId>::try_from(parsed.sender.as_str())
            .with_context(|| format!("event sender {}", parsed.sender))?;
        let name = room
            .get_member_no_sync(user)
            .await?
            .and_then(|member| member.display_name().map(str::to_owned));
        names.insert(parsed.sender.clone(), name);
    }
    parsed.sender_name = names[&parsed.sender].clone();
    Ok(parsed)
}

/// What a sync says of a joined room's moment.
struct Moment {
    room_id: String,
    /// Who is typing now, if the sync says.
    typing: Option<Vec<RoomMember>>,
    /// Whether others sent read receipts.
    receipts: bool,
}

/// Whether the `m.receipt` event has receipts of others than `own`.
fn receipts_of_others(own: &UserId, event: &serde_json::Value) -> bool {
    event["content"]
        .as_object()
        .into_iter()
        .flatten()
        .any(|(_, receipts)| {
            receipts
                .as_object()
                .into_iter()
                .flatten()
                .any(|(_, users)| {
                    users
                        .as_object()
                        .is_some_and(|users| users.keys().any(|user| user != own.as_str()))
                })
        })
}

/// What the account's own read receipts in a sync are for.
#[derive(Debug, Default)]
struct OwnReceipts {
    /// Events of receipts of the room: unthreaded, or of its main
    /// timeline.
    room: Vec<String>,
    /// Of threaded ones (MSC3771), the thread's root and the event.
    threads: Vec<(String, String)>,
}

impl OwnReceipts {
    fn is_empty(&self) -> bool {
        self.room.is_empty() && self.threads.is_empty()
    }
}

/// What `own`'s read receipts among `ephemeral` are for.
fn own_receipts(
    own: &UserId,
    ephemeral: &[matrix_sdk::ruma::serde::Raw<
        matrix_sdk::ruma::events::AnySyncEphemeralRoomEvent,
    >],
) -> Result<OwnReceipts> {
    let mut events = OwnReceipts::default();
    for raw in ephemeral {
        let event: serde_json::Value = serde_json::from_str(raw.json().get())?;
        if event["type"] != "m.receipt" {
            continue;
        }
        let content = event["content"]
            .as_object()
            .context("m.receipt without content")?;
        for (event_id, receipts) in content {
            for kind in ["m.read", "m.read.private"] {
                let Some(receipt) = receipts[kind].get(own.as_str()) else {
                    continue;
                };
                match receipt["thread_id"].as_str() {
                    None | Some("main") => events.room.push(event_id.clone()),
                    Some(root) => events.threads.push((root.to_owned(), event_id.clone())),
                }
            }
        }
    }
    Ok(events)
}

// ── decrypting late ───────────────────────────────────────────────────────

/// Decrypts events recorded undecryptable once their keys come: from
/// another device, from the key backup (which a failed decryption asks,
/// if the device has the backup's key), or imported (SPEC §9.2).
struct Redecryptor {
    account: String,
    client: Client,
    dispatcher: Dispatcher,
    reader: Arc<Mutex<Connection>>,
    /// Events the syncer recorded undecryptable, by room id, as JSON.
    undecryptable: mpsc::UnboundedReceiver<Vec<(String, String)>>,
}

impl Redecryptor {
    async fn run(mut self) {
        let mut keys = self
            .client
            .encryption()
            .room_keys_received_stream()
            .await
            .expect("a restored client has its crypto store");
        let mut backup = self.client.encryption().backups().state_stream();
        // Keys may have come while uplink was not running.
        retry(&self.account, "decrypting stored events", || {
            self.decrypt_stored(None)
        })
        .await;
        loop {
            tokio::select! {
                received = keys.next() => match received {
                    Some(Ok(keys)) => {
                        for key in keys {
                            let session = (key.room_id.to_string(), key.session_id);
                            retry(&self.account, "decrypting stored events", || {
                                self.decrypt_stored(Some(session.clone()))
                            })
                            .await;
                        }
                    }
                    // Some went by unseen: try them all.
                    Some(Err(_lagged)) => {
                        retry(&self.account, "decrypting stored events", || {
                            self.decrypt_stored(None)
                        })
                        .await;
                    }
                    None => panic!("the room key stream ends with the client"),
                },
                // A backup usable now (as on recovering) has keys of
                // events stored: trying them asks it for those.
                state = backup.next() => match state {
                    Some(Ok(BackupState::Enabled)) | Some(Err(_)) => {
                        retry(&self.account, "decrypting stored events", || {
                            self.decrypt_stored(None)
                        })
                        .await;
                    }
                    Some(Ok(_)) => {}
                    None => panic!("the backup state stream ends with the client"),
                },
                recorded = self.undecryptable.recv() => {
                    let recorded: Vec<(String, String)> = recorded.expect("the syncer runs as long as the redecryptor");
                    // Trying asks the key backup for their keys.
                    retry(&self.account, "decrypting new events", || {
                        self.decrypt(recorded.clone())
                    })
                    .await;
                }
            }
        }
    }

    /// Decrypts the stored events still undecryptable, of a session only,
    /// if given: a room's Matrix id and a Megolm session id.
    async fn decrypt_stored(&self, session: Option<(String, String)>) -> Result<()> {
        let account = self.account.clone();
        let stored = read(&self.reader, move |conn| {
            rooms::undecryptable(
                conn,
                &account,
                session.as_ref().map(|(r, s)| (r.as_str(), s.as_str())),
            )
        })
        .await?;
        self.decrypt(stored).await
    }

    /// Decrypts `events` (by room id, as JSON), recording those it can.
    async fn decrypt(&self, events: Vec<(String, String)>) -> Result<()> {
        let mut decrypted: Vec<(String, Vec<ObservedEvent>, Vec<TimelineEvent>)> = vec![];
        for (room_id, raw) in events {
            let Some(room) = self.client.get_room(<&RoomId>::try_from(room_id.as_str())?) else {
                continue;
            };
            let encrypted: Raw<OriginalSyncRoomEncryptedEvent> = serde_json::from_str(&raw)?;
            let push = room.push_context().await?;
            let event = room.decrypt_event(&encrypted, push.as_ref()).await?;
            if !matches!(event.kind, TimelineEventKind::Decrypted(_)) {
                continue;
            }
            let mut parsed =
                ObservedEvent::parse(event.raw().json().get(), None, Encryption::Decrypted)?;
            parsed.push = Push::of(event.push_actions());
            match decrypted.last_mut() {
                Some((last, events, timeline)) if *last == room_id => {
                    events.push(parsed);
                    timeline.push(event);
                }
                _ => decrypted.push((room_id, vec![parsed], vec![event])),
            }
        }
        for (room_id, mut events, timeline) in decrypted {
            // Its threads as uplink has them: they were not read when it
            // came, of no thread then that was known.
            let room = self
                .client
                .get_room(<&RoomId>::try_from(room_id.as_str())?)
                .expect("decrypted of a room of the client");
            Evaluator {
                client: &self.client,
                reader: Some(&self.reader),
                known: HashMap::new(),
                account: &self.account,
                sync: None,
                seen: vec![],
            }
            .evaluate(&room, &mut events, &timeline)
            .await?;
            self.dispatcher
                .observe(self.account.clone(), Decrypted { room_id, events })
                .await?;
        }
        Ok(())
    }
}

/// Tells connected clients when the account's devices, their trust, its
/// key backup or recovery change (SPEC §9.4).
async fn watch_security(account: String, client: Client, dispatcher: Dispatcher) {
    let encryption = client.encryption();
    let mut backup = encryption.backups().state_stream();
    let mut recovery = encryption.recovery().state_stream();
    let mut devices = encryption
        .devices_stream()
        .await
        .expect("a restored client has its crypto store");
    let mut identities = encryption
        .user_identities_stream()
        .await
        .expect("a restored client has its crypto store");
    loop {
        tokio::select! {
            changed = backup.next() => changed.map(drop),
            changed = recovery.next() => changed.map(drop),
            changed = devices.next() => changed.map(drop),
            changed = identities.next() => changed.map(drop),
        }
        .expect("the client's streams end with it");
        dispatcher
            .hub()
            .notify(Notice::SecurityChanged(SecurityChanged {
                account: account.clone(),
            }));
    }
}

// ── sending ───────────────────────────────────────────────────────────────

struct Sender {
    account: String,
    client: Client,
    /// The files uploaded to send.
    blobs: Store,
    dispatcher: Dispatcher,
    reader: Arc<Mutex<Connection>>,
    wake: broadcast::Receiver<Arc<LogEntry>>,
}

type MessageTargets = (Option<(String, String)>, Option<(String, String)>);

impl Sender {
    /// Pushes until the process exits, retrying failures with backoff. A
    /// failure holds up the account's pushes, as they go in turn, so it is
    /// recorded for the outbox as they start and stop failing, not at each
    /// retry (SPEC §6.6).
    async fn run(mut self) {
        retry(&self.account, "recovering interrupted sends", || {
            self.recover()
        })
        .await;
        let mut failing = retry(&self.account, "reading whether failing", || async {
            let account = self.account.clone();
            read(&self.reader, move |conn| push::is_failing(conn, &account)).await
        })
        .await;
        let mut backoff = Duration::from_secs(1);
        loop {
            match self.step().await {
                Ok(()) => {
                    backoff = Duration::from_secs(1);
                    if failing {
                        self.record_failing(None).await;
                        failing = false;
                    }
                    self.wait().await;
                }
                Err(e) => {
                    let error = format!("{e:#}");
                    tracing::warn!(account = self.account, "sending failed: {error}");
                    if !failing {
                        self.record_failing(Some(error)).await;
                        failing = true;
                    }
                    tokio::time::sleep(backoff).await;
                    backoff = (backoff * 2).min(MAX_BACKOFF);
                }
            }
        }
    }

    /// Records that the account's changes are not reaching the homeserver,
    /// for `error`, or are again. If that cannot be recorded either, the
    /// database is failing too, which the next step reports.
    async fn record_failing(&self, error: Option<String>) {
        let at = send::now_ms();
        if let Err(e) = self.observe(PushFailing { error, at }).await {
            tracing::warn!(account = self.account, "recording the failure: {e:#}");
        }
    }

    /// Queues again the messages a previous run was interrupted sending,
    /// or taking back: their transaction ids make doing it again safe.
    async fn recover(&self) -> Result<()> {
        let account = self.account.clone();
        let (interrupted, taking_back) = read(&self.reader, move |conn| {
            Ok((
                send::interrupted(conn, &account)?,
                send::interrupted_take_backs(conn, &account)?,
            ))
        })
        .await?;
        for item in interrupted {
            self.observe(SendFailed {
                item,
                refused: None,
            })
            .await?;
        }
        for item in taking_back {
            self.observe(TakeBackFailed {
                item,
                refused: None,
            })
            .await?;
        }
        Ok(())
    }

    async fn step(&self) -> Result<()> {
        self.reconcile::<Memberships>().await?;
        self.reconcile::<Orders>().await?;
        self.reconcile::<Tags>().await?;
        self.reconcile::<Pins>().await?;
        self.send_due().await?;
        // After sending, as what is sent follows its thread.
        self.reconcile::<Follows>().await?;
        self.take_back_due().await?;
        self.push_receipts().await
    }

    /// Pushes the fields of kind `K` the user changed, and reads back what
    /// that is to be confirmed by (SPEC §6.6), at once: the sync, a long
    /// poll, may be under way since before the push, and tell of it only
    /// ambiguously. Until nothing is left to read: what a read finds may
    /// be to push again (another push of it landed, after the last).
    async fn reconcile<K: Kind>(&self) -> Result<()> {
        // Each round pushes and confirms; few are needed.
        const ROUNDS: usize = 8;
        for _ in 0..ROUNDS {
            uplink_tx_log::reconciler::push::<Rooms<K>>(self).await?;
            if !uplink_tx_log::reconciler::read_back::<Rooms<K>>(self).await? {
                return Ok(());
            }
        }
        anyhow::bail!("{} still to push or read after {ROUNDS} rounds", K::WHAT)
    }

    fn homeserver(&self) -> Result<Homeserver> {
        Ok(Homeserver {
            client: self.client.clone(),
            user: self
                .client
                .user_id()
                .context("the client has no user")?
                .to_owned(),
        })
    }

    /// Until the user changes something, or the interval passes.
    async fn wait(&mut self) {
        let deadline = tokio::time::sleep(SEND_INTERVAL);
        tokio::pin!(deadline);
        loop {
            tokio::select! {
                () = &mut deadline => return,
                entry = self.wake.recv() => match entry {
                    Ok(entry) if entry.source == Source::User => return,
                    Ok(_) => {}
                    Err(RecvError::Lagged(_)) => return,
                    Err(RecvError::Closed) => panic!("the hub outlives sync tasks"),
                },
            }
        }
    }

    /// Sends the queued messages, in order; stops at the first that fails
    /// for a passing reason, so that messages to a room stay in order.
    async fn send_due(&self) -> Result<()> {
        let account = self.account.clone();
        let due = read(&self.reader, move |conn| send::due(conn, &account)).await?;
        for item in due {
            match self.observe(SendStarted { item: item.item }).await {
                Ok(()) => {}
                // Cancelled meanwhile.
                Err(e) if e.is::<Conflict>() => continue,
                Err(e) => return Err(e),
            }
            let room_id = <&RoomId>::try_from(item.room_id.as_str())?;
            let Some(room) = self.client.get_room(room_id) else {
                self.observe(SendFailed {
                    item: item.item,
                    refused: Some("uplink is not in the room".into()),
                })
                .await?;
                continue;
            };
            let txn_id: OwnedTransactionId = send::transaction_id(item.item).into();
            let sent = self.send(&room, item.room, &item.content, txn_id).await?;
            match sent {
                Ok(event_id) => {
                    self.observe(SendSucceeded {
                        item: item.item,
                        event_id: event_id.map(|id| id.to_string()),
                    })
                    .await?
                }
                Err(e) => {
                    let refused = refusal(&e);
                    self.observe(SendFailed {
                        item: item.item,
                        refused: refused.clone(),
                    })
                    .await?;
                    if refused.is_none() {
                        return Err(e).context("sending a message");
                    }
                }
            }
        }
        Ok(())
    }

    /// Takes back the messages sent though cancelled, in order; stops at
    /// the first that fails for a passing reason.
    async fn take_back_due(&self) -> Result<()> {
        let account = self.account.clone();
        let due = read(&self.reader, move |conn| {
            send::take_backs_due(conn, &account)
        })
        .await?;
        for item in due {
            match self.observe(TakeBackStarted { item: item.item }).await {
                Ok(()) => {}
                // Kept sent meanwhile.
                Err(e) if e.is::<Conflict>() => continue,
                Err(e) => return Err(e),
            }
            let room_id = <&RoomId>::try_from(item.room_id.as_str())?;
            let Some(room) = self.client.get_room(room_id) else {
                self.observe(TakeBackFailed {
                    item: item.item,
                    refused: Some("uplink is not in the room".into()),
                })
                .await?;
                continue;
            };
            let txn_id: OwnedTransactionId = send::take_back_transaction_id(item.item).into();
            match self.send(&room, item.room, &item.content, txn_id).await? {
                Ok(_) => self.observe(TakeBackSucceeded { item: item.item }).await?,
                Err(e) => {
                    let refused = refusal(&e);
                    self.observe(TakeBackFailed {
                        item: item.item,
                        refused: refused.clone(),
                    })
                    .await?;
                    if refused.is_none() {
                        return Err(e).context("taking back a message");
                    }
                }
            }
        }
        Ok(())
    }

    /// The explicit reply and the thread's fallback target, as stored.
    async fn message_targets(
        &self,
        room: uplink_protocol::matrix::RoomId,
        reply: Option<&str>,
        thread: Option<&str>,
    ) -> Result<MessageTargets> {
        if reply.is_none() && thread.is_none() {
            return Ok((None, None));
        }
        let reply = reply.map(str::to_owned);
        let thread = thread.map(str::to_owned);
        read(&self.reader, move |conn| {
            let reply = reply
                .map(|event| {
                    let replied = rooms::stored_event(conn, room, &event)?
                        .context("the event replied to is stored")?;
                    Ok::<_, anyhow::Error>((event, replied.sender))
                })
                .transpose()?;
            let thread = thread
                .map(|root| {
                    let latest = rooms::thread_latest(conn, room, &root)?;
                    Ok::<_, anyhow::Error>((root, latest))
                })
                .transpose()?;
            Ok((reply, thread))
        })
        .await
    }

    /// Sends `content` to the room as transaction `txn_id`; the event id
    /// the homeserver gave it (but for changes to members, of which the
    /// homeserver says none), or why it did not. Fails if the file to
    /// send could not be read.
    async fn send(
        &self,
        room: &Room,
        stored_room: uplink_protocol::matrix::RoomId,
        content: &MatrixContent,
        txn_id: OwnedTransactionId,
    ) -> Result<Result<Option<OwnedEventId>, matrix_sdk::Error>> {
        let sent = match content {
            MatrixContent::Text {
                body,
                format,
                emote,
                reply_to,
                replaces,
                thread,
            } => {
                let (reply, thread) = self
                    .message_targets(stored_room, reply_to.as_deref(), thread.as_deref())
                    .await?;
                let content = text_content(
                    body,
                    *format,
                    *emote,
                    reply
                        .as_ref()
                        .map(|(event, sender)| (event.as_str(), sender.as_str())),
                    thread
                        .as_ref()
                        .map(|(root, latest)| (root.as_str(), latest.as_str())),
                    replaces.as_deref(),
                );
                room.send_raw("m.room.message", content)
                    .with_transaction_id(&txn_id)
                    .await
                    .map(|sent| sent.response.event_id)
            }
            MatrixContent::Reaction {
                event,
                key,
                shortcode,
            } => room
                .send_raw("m.reaction", {
                    let mut content = json!({ "m.relates_to": {
                        "rel_type": "m.annotation", "event_id": event, "key": key,
                    } });
                    if let Some(shortcode) = shortcode {
                        content[rooms::REACTION_SHORTCODE] = json!(shortcode);
                    }
                    content
                })
                .with_transaction_id(&txn_id)
                .await
                .map(|sent| sent.response.event_id),
            MatrixContent::Redaction { event } => room
                .redact(<&EventId>::try_from(event.as_str())?, None, Some(txn_id))
                .await
                .map(|redacted| redacted.event_id)
                .map_err(matrix_sdk::Error::from),
            MatrixContent::File {
                blob,
                name,
                mime,
                reply_to,
                caption,
                thread,
            } => {
                let blobs = self.blobs.clone();
                let hash = VariantHash(blob.0.clone());
                let data = tokio::task::spawn_blocking(move || blobs.get(&hash))
                    .await
                    .expect("reading a blob does not panic")
                    .with_context(|| format!("reading blob {}", blob.0))?;
                let mime: mime::Mime = mime.parse().context("the send's MIME type")?;
                let mut config = AttachmentConfig::new().txn_id(txn_id);
                if thread.is_some() {
                    let (reply, thread) = self
                        .message_targets(stored_room, reply_to.as_deref(), thread.as_deref())
                        .await?;
                    let reply = reply
                        .as_ref()
                        .map(|(event, sender)| (event.as_str(), sender.as_str()));
                    let thread = thread
                        .as_ref()
                        .map(|(root, latest)| (root.as_str(), latest.as_str()));
                    // Keep the SDK media upload and use the same relation as text.
                    let mut extra = serde_json::Map::new();
                    extra.insert(
                        "m.relates_to".into(),
                        message_relation(reply.map(|(event, _)| event), thread)
                            .expect("thread relation"),
                    );
                    config = config.extra_content(Some(extra));
                    if let Some((_, sender)) = reply {
                        let mut mentions = matrix_sdk::ruma::events::Mentions::new();
                        mentions
                            .user_ids
                            .insert(<&UserId>::try_from(sender)?.to_owned());
                        config = config.mentions(Some(mentions));
                    }
                } else if let Some(event) = reply_to {
                    config = config.reply(Some(Reply {
                        event_id: <&EventId>::try_from(event.as_str())?.to_owned(),
                        enforce_thread: EnforceThread::MaybeThreaded,
                        add_mentions: AddMentions::Yes,
                    }));
                }
                if let Some(caption) = caption {
                    let content =
                        text_content(&caption.body, caption.format, false, None, None, None);
                    let mentions: matrix_sdk::ruma::events::Mentions =
                        serde_json::from_value(content["m.mentions"].clone())?;
                    let caption: TextMessageEventContent = serde_json::from_value(content)?;
                    let mentions = match config.mentions.take() {
                        Some(mut reply) => {
                            reply.user_ids.extend(mentions.user_ids);
                            reply.room = mentions.room;
                            reply
                        }
                        None => mentions,
                    };
                    config = config.caption(Some(caption)).mentions(Some(mentions));
                }
                room.send_attachment(name, &mime, data, config)
                    .await
                    .map(|sent| sent.event_id)
            }
            MatrixContent::Name { name } => room
                .send_state_event_raw("m.room.name", "", json!({ "name": name }))
                .await
                .map(|sent| sent.event_id),
            MatrixContent::Topic { topic } => room
                .send_state_event_raw("m.room.topic", "", json!({ "topic": topic }))
                .await
                .map(|sent| sent.event_id),
            MatrixContent::Member {
                user,
                action,
                reason,
            } => {
                // Unlike events, these have no transaction id: sent again
                // after an interrupted send that went out, the homeserver
                // may refuse them as made already.
                let user = <&UserId>::try_from(user.as_str())?;
                let reason = reason.as_deref();
                return Ok(match action {
                    MemberAction::Invite => room.invite_user_by_id(user).await,
                    MemberAction::Kick => room.kick_user(user, reason).await,
                    MemberAction::Ban => room.ban_user(user, reason).await,
                    MemberAction::Unban => room.unban_user(user, reason).await,
                }
                .map(|()| None));
            }
        };
        Ok(sent.map(Some))
    }

    /// Sends a read receipt for each joined room whose read marker moved
    /// past the latest receipt, and for each thread alike (MSC3771), and
    /// sets the fully-read marker of each
    /// whose fully-read marker moved past the latest set.
    async fn push_receipts(&self) -> Result<()> {
        let account = self.account.clone();
        let unsent = read(&self.reader, move |conn| {
            rooms::unsent_receipts(conn, &account)
        })
        .await?;
        for receipt in unsent {
            let room_id = <&RoomId>::try_from(receipt.room_id.as_str())?;
            let room = self
                .client
                .get_room(room_id)
                .with_context(|| format!("joined room {room_id} is not in the client"))?;
            let kind = match receipt.fully_read {
                false => ReceiptType::Read,
                true => ReceiptType::FullyRead,
            };
            let thread = match &receipt.thread {
                None => ReceiptThread::Unthreaded,
                Some(root) => {
                    ReceiptThread::Thread(<&EventId>::try_from(root.as_str())?.to_owned())
                }
            };
            room.send_single_receipt(
                kind,
                thread,
                <&EventId>::try_from(receipt.event_id.as_str())?.to_owned(),
            )
            .await?;
            self.observe(ReceiptSent {
                room: receipt.room,
                up_to: receipt.up_to,
                fully_read: receipt.fully_read,
                thread: receipt.thread,
            })
            .await?;
        }
        Ok(())
    }

    async fn observe(&self, observation: impl Observation) -> Result<()> {
        self.dispatcher
            .observe(self.account.clone(), observation)
            .await
            .map(drop)
    }
}

/// The content of a message of text, in `format`: Markdown, formatted as
/// HTML if it formats anything, its links to users mentioning them (the
/// plain body has their names); plain text; or HTML, its plain body as
/// Markdown, mentioning as Markdown does. It may reply to an event
/// (`reply_to`: the event and its sender), which mentions its sender; be
/// of a thread (`thread`: its root, and its latest message, which it
/// answers by fallback unless it replies to one); or edit a message: the
/// edit's own content, for clients that do not know edits, is the new
/// one marked as such (as Element marks it), and as the edited message
/// mentioned whom it did, it mentions none anew.
pub fn text_content(
    body: &str,
    format: TextFormat,
    emote: bool,
    reply_to: Option<(&str, &str)>,
    thread: Option<(&str, &str)>,
    replaces: Option<&str>,
) -> serde_json::Value {
    let message = |mentioned: &[&str]| {
        let ((plain, mut users), html) = match format {
            TextFormat::Markdown => (
                mentions(body),
                FormattedBody::markdown(body).map(|html| html.body),
            ),
            TextFormat::Plain => ((body.to_owned(), vec![]), None),
            TextFormat::Html => (mentions(&markdown::plain(body)), Some(body.to_owned())),
        };
        users.extend(mentioned.iter().map(|&user| user.to_owned()));
        users.sort();
        users.dedup();
        let mut said = json!({});
        if !users.is_empty() {
            said["user_ids"] = json!(users);
        }
        if mentions_room(&plain) {
            said["room"] = json!(true);
        }
        let mut content = json!({
            "msgtype": if emote { "m.emote" } else { "m.text" },
            "body": plain,
            "m.mentions": said,
        });
        if let Some(html) = html {
            content["format"] = json!("org.matrix.custom.html");
            content["formatted_body"] = json!(html);
        }
        content
    };
    let replied: Vec<&str> = reply_to.iter().map(|&(_, sender)| sender).collect();
    match replaces {
        Some(replaces) => {
            let new = message(&replied);
            let mut content = new.clone();
            content["body"] = json!(format!("* {}", new["body"].as_str().expect("a body")));
            if let Some(html) = new["formatted_body"].as_str() {
                content["formatted_body"] = json!(format!("* {html}"));
            }
            content["m.mentions"] = json!({});
            content["m.new_content"] = new;
            content["m.relates_to"] = json!({ "rel_type": "m.replace", "event_id": replaces });
            content
        }
        None => {
            let mut content = message(&replied);
            if let Some(relation) = message_relation(reply_to.map(|(event, _)| event), thread) {
                content["m.relates_to"] = relation;
            }
            content
        }
    }
}

fn message_relation(
    reply: Option<&str>,
    thread: Option<(&str, &str)>,
) -> Option<serde_json::Value> {
    let in_reply_to = |event: &str| json!({ "event_id": event });
    match thread {
        Some((root, latest)) => Some(json!({
            "rel_type": "m.thread",
            "event_id": root,
            "is_falling_back": reply.is_none(),
            "m.in_reply_to": in_reply_to(reply.unwrap_or(latest)),
        })),
        None => reply.map(|event| json!({ "m.in_reply_to": in_reply_to(event) })),
    }
}

/// Markdown's links to users, `[name](https://matrix.to/#/@user:server)`:
/// the text with each as its name, and the users.
/// Whether the text says `@room`, as a word of its own (not of a user id,
/// `@room:example.org`), which mentions the whole room, Markdown or not:
/// as Element's pill, `m.mentions.room`.
fn mentions_room(text: &str) -> bool {
    let word = |c: char| c.is_alphanumeric() || "_-.=/@".contains(c);
    text.match_indices("@room").any(|(at, _)| {
        let mut after = text[at + "@room".len()..].chars();
        !text[..at].chars().next_back().is_some_and(word)
            && match after.next() {
                // A user id's server follows its colon at once.
                Some(':') => after.next().is_none_or(char::is_whitespace),
                next => !next.is_some_and(word),
            }
    })
}

fn mentions(markdown: &str) -> (String, Vec<String>) {
    const PERMALINK: &str = "](https://matrix.to/#/";
    let mut plain = String::new();
    let mut users = vec![];
    let mut rest = markdown;
    while let Some(open) = rest.find('[') {
        let link = rest[open + 1..]
            .split_once(PERMALINK)
            .and_then(|(name, after)| {
                let (target, after) = after.split_once(')')?;
                let user = matrix_sdk::ruma::UserId::parse(target).ok()?;
                (!name.contains(['[', ']'])).then_some((name, user, after))
            });
        match link {
            Some((name, user, after)) => {
                plain.push_str(&rest[..open]);
                plain.push_str(name);
                users.push(user.to_string());
                rest = after;
            }
            None => {
                plain.push_str(&rest[..=open]);
                rest = &rest[open + 1..];
            }
        }
    }
    plain.push_str(rest);
    (plain, users)
}

/// A kind of room's fields, pushed by the kind's requests, and read back
/// a room at a time.
impl<K: Kind> uplink_tx_log::reconciler::Provider<Rooms<K>> for Sender {
    fn account(&self) -> &str {
        &self.account
    }

    fn dispatcher(&self) -> &Dispatcher {
        &self.dispatcher
    }

    fn reader(&self) -> &Arc<Mutex<Connection>> {
        &self.reader
    }

    async fn push(
        &self,
        in_flight: Vec<uplink_tx_log::reconciler::Stored<Rooms<K>>>,
    ) -> Vec<PushEnded<Rooms<K>>> {
        // Failing before a request is sent, its fields' pushes are not
        // applied.
        let not_sent = |fields, error: anyhow::Error| PushEnded {
            push: uplink_tx_log::reconciler::Push {
                fields,
                ended: Ended::NotApplied { refused: None },
                rekeyed: None,
            },
            error: Some(error.context(format!("setting {}", K::WHAT))),
        };
        let keys = in_flight.iter().map(|s| s.key.clone()).collect();
        let in_flight = in_flight.into_iter().map(reconciler::stored).collect();
        let requests = match read(&self.reader, move |conn| K::requests(conn, in_flight)).await {
            Ok(requests) => requests,
            Err(e) => return vec![not_sent(keys, e)],
        };
        let mut pushes = vec![];
        for (request, fields) in requests {
            let keys: Vec<_> = fields.iter().map(|s| (s.room, s.key.clone())).collect();
            let sent = async {
                let room_id = <&RoomId>::try_from(fields[0].room_id.as_str())?;
                anyhow::Ok(K::push(&self.homeserver()?, room_id, &request).await)
            };
            let done = match sent.await {
                Ok(done) => done,
                Err(e) => {
                    pushes.push(not_sent(keys, e));
                    continue;
                }
            };
            let outcome = ended(&done);
            let error = match (done, &outcome) {
                (Err(e), Ended::NotApplied { refused: None } | Ended::Unknown { .. }) => {
                    Some(anyhow::Error::from(e).context(format!("setting {}", K::WHAT)))
                }
                _ => None,
            };
            pushes.push(PushEnded {
                push: uplink_tx_log::reconciler::Push {
                    fields: keys,
                    ended: outcome,
                    rekeyed: None,
                },
                error,
            });
        }
        pushes
    }

    async fn read(&self, rooms: Vec<uplink_tx_log::reconciler::Stored<Rooms<K>>>) -> Result<()> {
        for stored in rooms {
            let (room, key) = stored.key;
            let as_of = read(&self.reader, uplink_tx_log::as_of).await?;
            let read = K::read(
                &self.homeserver()?,
                stored.target.as_str().try_into()?,
                &key,
            )
            .await?;
            self.observe(reconciler::Read::<K> { room, read, as_of })
                .await?;
        }
        Ok(())
    }
}

/// How a push ended (SPEC §6.6.3): applied; not applied, refused if the
/// homeserver said why, or else never sent or rate limited; or else of
/// unknown outcome, as of now.
pub(crate) fn ended<T>(result: &Result<T, matrix_sdk::Error>) -> Ended {
    let Err(error) = result else {
        return Ended::Applied;
    };
    if let Some(refused) = refusal(error) {
        return Ended::NotApplied {
            refused: Some(refused),
        };
    }
    let rate_limited = error
        .as_client_api_error()
        .is_some_and(|api| api.status_code.as_u16() == 429);
    let unsent = matches!(
        error,
        matrix_sdk::Error::Http(http)
            if matches!(&**http, matrix_sdk::HttpError::Reqwest(e) if e.is_connect())
    );
    if rate_limited || unsent {
        Ended::NotApplied { refused: None }
    } else {
        Ended::Unknown {
            at_ms: send::now_ms(),
        }
    }
}

/// The homeserver's reason, if it refused the request (a 4xx other than
/// rate limiting); `None` if the failure may pass.
pub(crate) fn refusal(error: &matrix_sdk::Error) -> Option<String> {
    let api = error.as_client_api_error()?;
    let status = api.status_code.as_u16();
    ((400..500).contains(&status) && status != 429).then(|| api.to_string())
}
