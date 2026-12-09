use anyhow::{Context, Result};
use arc_swap::ArcSwap;
use axum::{
    body::Bytes,
    extract::{self, ws::WebSocketUpgrade, DefaultBodyLimit, Request, State},
    http::{header, HeaderMap, Method, StatusCode, Uri},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{delete, get, post},
    Extension, Json, Router,
};
use hyper::body::Incoming;
use outbox::Outbox;
use rust_embed::Embed;
use rustls::ServerConfig;
use rustls_pemfile::{certs, private_key};
use sha2::Digest;
use std::{
    io::BufReader,
    net::SocketAddr,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tokio::net::TcpListener;
use tokio_rustls::TlsAcceptor;
use tower::Service;
use tracing::info;
use uplink_calendar::service::Calendar;
use uplink_config::{AccountConfig, Config, ConfigChanged, ConfigSection, Watcher};
use uplink_email::{gmail, imap, jmap, m365, pop3, query::ConfiguredAccount, service::Mail};
use uplink_matrix::{room_view::RoomsView, service::Matrix};
use uplink_protocol::{
    mail::{ConversationAction, ConversationSet, MailProvider},
    Changed, ClientRequest, ErrorCode, Item, Notice, Place, ServerError, ServerResponse, TxLogId,
    UnknownNames, Unseen,
};
use uplink_realtime::{Answer, Backend, Held, Hub, Listing, Replay};
use uplink_storage::seal::MasterKey;
use uplink_todos::service::Todos;
use uplink_tx_log::{Dispatcher, LogReader, Registry, UndoError};

mod auth;
mod badges;
mod items;
mod outbox;
mod remote_image;
mod seen;
use auth::{Auth, Peer, Session};
use remote_image::RemoteImages;

/// How far a session may lag the live stream before it is disconnected.
const HUB_CAPACITY: usize = 4096;
/// A reconnecting client further behind than this reloads instead.
const MAX_REPLAY: usize = 4096;
/// The most history entries one request may ask for.
const MAX_HISTORY: u32 = 500;
/// Connections the items' queries run on at once: so that a request
/// waits not for windows listed again and badges derived, nor they for
/// each other.
const ITEM_READERS: usize = 4;

#[derive(Embed)]
#[folder = "static/"]
struct StaticFiles;

#[derive(Clone)]
struct AppState {
    auth: Auth,
    services: Services,
    remote_images: RemoteImages,
}

/// Runs the server for the config at `config_path` until it fails.
pub async fn serve(config_path: PathBuf) -> Result<()> {
    let config = Config::load(&config_path)?;
    let services = open(&config, Registry::new())?;
    start_syncs(&config, &services)?;

    let bind: SocketAddr = config
        .server
        .bind
        .parse()
        .with_context(|| format!("parsing bind address '{}'", config.server.bind))?;

    let listener = TcpListener::bind(&bind).await?;
    let scheme = if config.server.tls.is_some() {
        "https"
    } else {
        "http"
    };
    info!("listening on {scheme}://{bind}");

    serve_with_listener(config, config_path, listener, services).await
}

/// Starts the sync task of every configured account.
pub fn start_syncs(config: &Config, services: &Services) -> Result<()> {
    // The master key is needed only to unseal accounts' secrets.
    if config.accounts.is_empty() {
        return Ok(());
    }
    let key = Arc::new(MasterKey::open(&config.master_key_file())?);
    let http = reqwest::Client::new();
    let dispatcher = &services.dispatcher;
    let root = &config.data_dir;
    for account in &config.accounts {
        match account {
            AccountConfig::Gmail(account) => {
                let sync = gmail::sync::task(
                    account,
                    key.clone(),
                    http.clone(),
                    dispatcher.clone(),
                    root,
                )?;
                info!(account = account.id, "starting Gmail sync");
                tokio::spawn(sync.run());
            }
            AccountConfig::M365(account) => {
                // One Graph, so that both syncs refresh one token.
                let graph = m365::api::Graph::of(account, key.clone(), http.clone());
                let calendar =
                    uplink_calendar::sync::task(account, graph.clone(), dispatcher.clone(), root)?;
                let sync = m365::sync::task(account, graph, dispatcher.clone(), root)?;
                info!(account = account.id, "starting Microsoft 365 sync");
                tokio::spawn(sync.run());
                tokio::spawn(calendar.run());
            }
            AccountConfig::Imap(account) => {
                let sync =
                    imap::sync::task(account, key.clone(), http.clone(), dispatcher.clone(), root)?;
                info!(account = account.id, "starting IMAP sync");
                tokio::spawn(sync.run());
            }
            AccountConfig::Pop3(account) => {
                let sync =
                    pop3::sync::task(account, key.clone(), http.clone(), dispatcher.clone(), root)?;
                info!(account = account.id, "starting POP3 sync");
                tokio::spawn(sync.run());
            }
            AccountConfig::Jmap(account) => {
                let sync =
                    jmap::sync::task(account, key.clone(), http.clone(), dispatcher.clone(), root)?;
                info!(account = account.id, "starting JMAP sync");
                tokio::spawn(sync.run());
            }
            AccountConfig::Matrix(account) => {
                let sync = uplink_matrix::sync::Sync::new(
                    account,
                    services.matrix.clients(),
                    key.clone(),
                    dispatcher.clone(),
                    root,
                );
                info!(account = account.id, "starting Matrix sync");
                tokio::spawn(sync.run());
            }
        }
    }
    Ok(())
}

/// What answers clients: the database's only writer, a reader for replay,
/// and the domains.
#[derive(Clone)]
pub struct Services {
    pub dispatcher: Dispatcher,
    pub reader: Arc<LogReader>,
    pub mail: Mail,
    pub matrix: Matrix,
    pub outbox: Outbox,
    pub items: items::Items,
    pub todos: Todos,
    pub calendar: Calendar,
}

/// Opens (and migrates) the database under the configured data root, with
/// a dispatcher for the domains' op kinds plus those in `registry`.
pub fn open(config: &Config, mut registry: Registry) -> Result<Services> {
    uplink_email::mailbox::register(&mut registry);
    uplink_email::compose::register(&mut registry);
    uplink_email::image_rules::register(&mut registry);
    uplink_matrix::register(&mut registry);
    uplink_todos::register(&mut registry);
    uplink_calendar::register(&mut registry);
    seen::register(&mut registry);
    let root = &config.data_dir;
    let mut writer = uplink_storage::open(root)?;
    uplink_email::mailbox::index_attachments(
        &mut writer,
        &uplink_storage::store::Store::mail(root),
    )?;
    let dispatcher = Dispatcher::new(writer, registry, Arc::new(Hub::new(HUB_CAPACITY)));
    let mail_accounts: Vec<ConfiguredAccount> = config
        .accounts
        .iter()
        .filter_map(|account| match account {
            AccountConfig::Gmail(gmail) => Some(ConfiguredAccount {
                id: gmail.id.clone(),
                address: gmail.address.clone(),
                identities: gmail.identities(),
                compose_format: gmail.compose_format,
                provider: MailProvider::Gmail,
            }),
            AccountConfig::M365(m365) => Some(ConfiguredAccount {
                id: m365.id.clone(),
                address: m365.address.clone(),
                identities: m365.identities(),
                compose_format: m365.compose_format,
                provider: MailProvider::M365,
            }),
            AccountConfig::Imap(imap) => Some(ConfiguredAccount {
                id: imap.id.clone(),
                address: imap.address.clone(),
                identities: imap.identities(),
                compose_format: imap.compose_format,
                provider: MailProvider::Imap,
            }),
            AccountConfig::Pop3(pop3) => Some(ConfiguredAccount {
                id: pop3.id.clone(),
                address: pop3.address.clone(),
                identities: pop3.identities(),
                compose_format: pop3.compose_format,
                provider: MailProvider::Pop3,
            }),
            AccountConfig::Jmap(jmap) => Some(ConfiguredAccount {
                id: jmap.id.clone(),
                address: jmap.address.clone(),
                identities: jmap.identities(),
                compose_format: jmap.compose_format,
                provider: MailProvider::Jmap,
            }),
            AccountConfig::Matrix(_) => None,
        })
        .collect();
    let matrix_accounts: Vec<uplink_matrix::service::ConfiguredAccount> = config
        .accounts
        .iter()
        .filter_map(|account| match account {
            AccountConfig::Matrix(matrix) => Some(uplink_matrix::service::ConfiguredAccount {
                id: matrix.id.clone(),
                mxid: matrix.mxid.clone(),
                history_members: matrix.history_members,
            }),
            AccountConfig::Gmail(_)
            | AccountConfig::M365(_)
            | AccountConfig::Imap(_)
            | AccountConfig::Pop3(_)
            | AccountConfig::Jmap(_) => None,
        })
        .collect();
    let rooms = RoomsView::kept(&dispatcher, matrix_accounts)?;
    Ok(Services {
        outbox: Outbox::new(uplink_storage::open_reader(root)?),
        items: items::Items::new(
            (0..ITEM_READERS)
                .map(|_| uplink_storage::open_reader(root))
                .collect::<Result<_>>()?,
            mail_accounts.clone(),
            rooms.clone(),
            config.home.clone(),
            config.notifications.into(),
            dispatcher.hub().attended(),
        ),
        todos: Todos::new(dispatcher.clone(), uplink_storage::open_reader(root)?),
        calendar: Calendar::new(
            dispatcher.clone(),
            uplink_storage::open_reader(root)?,
            config.calendar.time_zones.clone(),
        ),
        matrix: Matrix::new(
            dispatcher.clone(),
            uplink_storage::open_reader(root)?,
            rooms,
            uplink_storage::store::Store::blobs(root),
        ),
        mail: Mail::new(
            dispatcher.clone(),
            uplink_storage::open_reader(root)?,
            root,
            mail_accounts,
            Duration::from_secs(config.send_delay_secs.into()),
        ),
        reader: Arc::new(LogReader::new(
            uplink_storage::open_reader(root)?,
            MAX_REPLAY,
        )),
        dispatcher,
    })
}

/// Start accepting connections on `listener` using `config`: over TLS if
/// it has a certificate, else plain HTTP. The `config_path` is watched for
/// changes; cert/key files named in the initial TLS config are also
/// watched.
pub async fn serve_with_listener(
    config: Config,
    config_path: PathBuf,
    listener: TcpListener,
    services: Services,
) -> Result<()> {
    let tls_holder: Option<Arc<ArcSwap<ServerConfig>>> = config
        .server
        .tls
        .as_ref()
        .map(|tls| build_tls_server_config_from_paths(&tls.cert, &tls.key))
        .transpose()?
        .map(|tls| Arc::new(ArcSwap::from(tls)));

    let auth = Auth::new(
        uplink_storage::open_sessions(&config.data_dir)?,
        config.server.password_bcrypt.clone(),
    )?;

    let state = AppState {
        auth,
        services,
        remote_images: RemoteImages::new(remote_image::public),
    };
    state
        .remote_images
        .set_private_hosts(&config.remote_images.private_hosts);
    state
        .remote_images
        .set_direct_hosts(&config.remote_images.direct_hosts);

    let (tx, rx) = tokio::sync::broadcast::channel::<ConfigChanged>(16);

    let _watcher = Watcher::new(config_path.clone(), tx).context("starting config watcher")?;

    tokio::spawn(config_reload_task(
        rx,
        config_path,
        tls_holder.clone(),
        state.auth.clone(),
        state.services.clone(),
        state.remote_images.clone(),
    ));

    // Set before any session is served, which is sent them at once.
    let hub = state.services.dispatcher.hub().clone();
    let (badged, badges) = state
        .services
        .items
        .badged()
        .await
        .map_err(|e| anyhow::anyhow!("reading the badges: {}", e.message))?;
    hub.set_badges(badges);
    tokio::spawn(badges::keep(
        state.services.items.clone(),
        hub.clone(),
        badged,
    ));
    tokio::spawn(uplink_realtime::keep_windows(
        hub.clone(),
        state.services.clone(),
    ));
    hub.windows().pin(state.services.items.pins());

    let app = build_app(state);

    loop {
        let (stream, peer_addr) = listener.accept().await?;
        let app = app.clone();
        let Some(tls_holder) = &tls_holder else {
            tokio::spawn(serve_connection(stream, app, peer_addr));
            continue;
        };
        // Load the current TLS config for this connection; in-flight
        // connections keep their own Arc<ServerConfig> reference.
        let acceptor = TlsAcceptor::from(tls_holder.load_full());
        tokio::spawn(async move {
            match acceptor.accept(stream).await {
                Ok(tls_stream) => serve_connection(tls_stream, app, peer_addr).await,
                Err(e) => tracing::debug!("TLS handshake error from {}: {}", peer_addr, e),
            }
        });
    }
}

/// Serves HTTP on one connection, until it closes.
async fn serve_connection<S>(stream: S, app: Router, peer_addr: SocketAddr)
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
{
    let io = hyper_util::rt::TokioIo::new(stream);
    let hyper_service = hyper::service::service_fn(move |mut req: Request<Incoming>| {
        req.extensions_mut().insert(Peer(peer_addr));
        app.clone().call(req)
    });
    let result = hyper_util::server::conn::auto::Builder::new(hyper_util::rt::TokioExecutor::new())
        .serve_connection_with_upgrades(io, hyper_service)
        .await;
    if let Err(e) = result {
        tracing::debug!("connection error from {}: {}", peer_addr, e);
    }
}

async fn config_reload_task(
    mut rx: tokio::sync::broadcast::Receiver<ConfigChanged>,
    config_path: PathBuf,
    tls_holder: Option<Arc<ArcSwap<ServerConfig>>>,
    auth: Auth,
    services: Services,
    remote_images: RemoteImages,
) {
    loop {
        match rx.recv().await {
            Ok(event) => {
                handle_config_changed(
                    event,
                    &config_path,
                    tls_holder.as_ref(),
                    &auth,
                    &services,
                    &remote_images,
                )
                .await;
            }
            Err(tokio::sync::broadcast::error::RecvError::Lagged(n)) => {
                tracing::warn!("config: dropped {n} reload events (lagged)");
            }
            Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
        }
    }
}

async fn handle_config_changed(
    event: ConfigChanged,
    config_path: &Path,
    tls_holder: Option<&Arc<ArcSwap<ServerConfig>>>,
    auth: &Auth,
    services: &Services,
    remote_images: &RemoteImages,
) {
    match event.section {
        ConfigSection::Tls => match Config::load(config_path) {
            Ok(cfg) => {
                // A certificate is swapped live; turning TLS on or off is
                // not.
                let (Some(tls_holder), Some(tls)) = (tls_holder, &cfg.server.tls) else {
                    tracing::warn!("config: tls turned on or off — restart required (ignored)");
                    return;
                };
                let cert_pem = match std::fs::read(&tls.cert) {
                    Ok(b) => b,
                    Err(e) => {
                        tracing::error!("config: tls reload failed reading cert: {e:#}");
                        return;
                    }
                };
                let key_pem = match std::fs::read(&tls.key) {
                    Ok(b) => b,
                    Err(e) => {
                        tracing::error!("config: tls reload failed reading key: {e:#}");
                        return;
                    }
                };
                let fp = pem_fingerprint(&cert_pem);
                match build_tls_server_config(&cert_pem, &key_pem) {
                    Ok(sc) => {
                        tls_holder.store(sc);
                        info!("config: tls cert reloaded ({fp})");
                    }
                    Err(e) => {
                        tracing::error!("config: tls reload failed, keeping old cert: {e:#}");
                    }
                }
            }
            Err(e) => {
                tracing::error!("config: could not read config for tls reload: {e:#}");
            }
        },
        ConfigSection::Password => match Config::load(config_path) {
            Ok(cfg) => match auth.set_password(cfg.server.password_bcrypt).await {
                Ok(()) => info!("config: password reloaded"),
                // They are refused all the same, being of the old one.
                Err(e) => tracing::error!("config: password reloaded, but {e:#}"),
            },
            Err(e) => {
                tracing::error!("config: password reload failed, keeping old config: {e:#}");
            }
        },
        ConfigSection::Home => match Config::load(config_path) {
            Ok(cfg) => {
                services
                    .items
                    .configure_home(cfg.home, cfg.notifications.into());
                let hub = services.dispatcher.hub();
                hub.windows().pin(services.items.pins());
                hub.notify(Notice::HomeChanged);
                info!("config: home reloaded");
            }
            Err(e) => {
                tracing::error!("config: home reload failed, keeping old config: {e:#}");
            }
        },
        ConfigSection::Calendar => match Config::load(config_path) {
            Ok(cfg) => {
                services.calendar.configure(cfg.calendar.time_zones);
                services.dispatcher.hub().notify(Notice::CalendarConfigured);
                info!("config: calendar reloaded");
            }
            Err(e) => {
                tracing::error!("config: calendar reload failed, keeping old config: {e:#}");
            }
        },
        ConfigSection::RemoteImages => match Config::load(config_path) {
            Ok(cfg) => {
                remote_images.set_private_hosts(&cfg.remote_images.private_hosts);
                remote_images.set_direct_hosts(&cfg.remote_images.direct_hosts);
                info!("config: remote_images reloaded");
            }
            Err(e) => {
                tracing::error!("config: remote_images reload failed, keeping old config: {e:#}");
            }
        },
        ConfigSection::Accounts => {
            tracing::warn!("config: accounts changed — restart required (ignored)");
        }
        ConfigSection::Bind => {
            tracing::warn!("config: bind changed — restart required (ignored)");
        }
        ConfigSection::Data => {
            tracing::warn!("config: data changed — restart required (ignored)");
        }
        ConfigSection::SendDelay => {
            tracing::warn!("config: send_delay_secs changed — restart required (ignored)");
        }
    }
}

/// Compute a short hex SHA-256 fingerprint of the first DER cert in a PEM blob.
fn pem_fingerprint(cert_pem: &[u8]) -> String {
    let mut reader = BufReader::new(cert_pem);
    let first = certs(&mut reader).next();
    match first {
        Some(Ok(der)) => {
            let hash = sha2::Sha256::digest(&*der);
            hash.iter().map(|b| format!("{b:02x}")).collect()
        }
        _ => "unknown".to_string(),
    }
}

fn build_app(state: AppState) -> Router {
    Router::new()
        .route("/", get(index_handler))
        .route("/ws", get(ws_handler))
        .route(
            "/api/messages/:message/attachments/:index",
            get(attachment_handler),
        )
        .route(
            "/api/messages/:message/attachments/:index/blob",
            post(copy_attachment_handler),
        )
        .route("/api/entries/:entry/raw", get(raw_entry_handler))
        .route(
            "/api/rooms/:room/avatar/:server/:media",
            get(room_avatar_handler),
        )
        .route(
            "/api/rooms/:room/sound/:server/:media",
            get(room_sound_handler),
        )
        .route(
            "/api/rooms/:room/emotes/:server/:media",
            get(pack_image_handler),
        )
        .route(
            "/api/rooms/:room/events/:event/media/:server/:media",
            get(|state, path| event_media_handler(state, path, false)),
        )
        .route(
            "/api/rooms/:room/events/:event/thumbnail/:server/:media",
            get(|state, path| event_media_handler(state, path, true)),
        )
        .route(
            "/api/rooms/:room/members/:user/avatar",
            get(member_avatar_handler),
        )
        .route(
            "/api/rooms/:room/events/:event/preview/:server/:media",
            get(preview_image_handler),
        )
        .route("/api/matrix/:account/room-keys", post(room_keys_handler))
        .route(
            &format!("{}/:host", uplink_email::remote::REMOTE_IMAGE_PATH),
            get(remote_image_handler),
        )
        .route(
            "/api/blobs",
            post(blob_handler).layer(DefaultBodyLimit::max(
                uplink_email::service::MAX_ATTACHMENTS
                    .try_into()
                    .expect("fits in usize"),
            )),
        )
        .route("/api/session", get(auth::session_status))
        .route("/api/logout", post(auth::logout))
        .route("/api/logout-everywhere", post(auth::logout_everywhere))
        .route("/api/sessions", get(auth::list_sessions))
        .route("/api/sessions/:id", delete(auth::revoke_session))
        .fallback(static_file_handler)
        .layer(middleware::from_fn_with_state(
            state.clone(),
            auth::require_session,
        ))
        // After the layer: signing in needs no session.
        .route("/login", get(auth::login_page).post(auth::login_submit))
        .layer(middleware::from_fn(cross_site_middleware))
        .with_state(state)
}

/// Requests of other sites' pages, refused, before the session is asked
/// after: the browser would send its session cookie with some (a sibling
/// site's, say), so a page elsewhere could otherwise open the WebSocket and
/// act as the user, post to the API, or probe it with `<img>` (SPEC §13.1).
/// Going to
/// uplink, by a link to the app or a download, stays. As the browser
/// tells (`Sec-Fetch-*`, and a WebSocket's `Origin`); a request without
/// it is no browser's, or a browser's that predates it (Safari before
/// 16.4).
async fn cross_site_middleware(req: Request, next: Next) -> Response {
    if admitted(&req) {
        next.run(req).await
    } else {
        (StatusCode::FORBIDDEN, "Cross-site request refused\n").into_response()
    }
}

fn admitted(req: &Request) -> bool {
    let get = |name: &str| req.headers().get(name).and_then(|v| v.to_str().ok());
    if get("upgrade").is_some_and(|u| u.eq_ignore_ascii_case("websocket")) {
        // Chromium sends no `Sec-Fetch-*` with a WebSocket's handshake,
        // but every browser its `Origin`: the page's, which must be at
        // the authority asked for (as a proxy in front is to keep it).
        return match get("origin") {
            None => true,
            Some(origin) => get("host").is_some_and(|host| auth::same_authority(origin, host)),
        };
    }
    match get("sec-fetch-site") {
        None | Some("same-origin" | "none") => true,
        Some(_) => {
            req.method() == Method::GET
                && get("sec-fetch-mode") == Some("navigate")
                && get("sec-fetch-dest") == Some("document")
        }
    }
}

/// The app's: its own scripts, styles and images only (and `data:` ones,
/// the direct hosts' (`img_src`), and inline styles, which mail has, its
/// frame inheriting this), and never framed by another page. Matrix HTML
/// is in the app's own document: were its sanitizing to miss, this would
/// still refuse its scripts.
fn app_csp(img_src: &str) -> String {
    format!(
        "default-src 'self'; img-src {img_src}; \
         style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; \
         form-action 'none'; frame-ancestors 'none'"
    )
}

/// A message's attachment, as a download: never shown by the browser in
/// uplink's origin, where an HTML one could act as the page.
async fn attachment_handler(
    State(state): State<AppState>,
    extract::Path((message, index)): extract::Path<(i64, u32)>,
) -> Response {
    match state
        .services
        .mail
        .attachment(uplink_protocol::mail::MessageId(message), index)
        .await
    {
        Ok((name, mime, content)) => {
            let name = name.unwrap_or_else(|| format!("attachment-{index}"));
            (
                [
                    (header::CONTENT_TYPE, mime),
                    (
                        header::CONTENT_DISPOSITION,
                        format!("attachment; filename*=UTF-8''{}", percent_encode(&name)),
                    ),
                    (header::X_CONTENT_TYPE_OPTIONS, "nosniff".to_owned()),
                    (header::CONTENT_SECURITY_POLICY, "sandbox".to_owned()),
                ],
                content,
            )
                .into_response()
        }
        Err(e) if e.code == ErrorCode::NotFound => {
            (StatusCode::NOT_FOUND, e.message).into_response()
        }
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e.message).into_response(),
    }
}

/// A thumbnail of a room's avatar `mxc://server/media`. The path names the
/// avatar, so it is one image for good.
async fn room_avatar_handler(
    State(state): State<AppState>,
    extract::Path((room, server, media)): extract::Path<(i64, String, String)>,
) -> Response {
    match state
        .services
        .matrix
        .avatar(
            uplink_protocol::matrix::RoomId(room),
            format!("mxc://{server}/{media}"),
        )
        .await
    {
        Ok((mime, image)) => (
            [
                (header::CONTENT_TYPE, mime),
                (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
                (header::CONTENT_SECURITY_POLICY, "sandbox"),
                (
                    header::CACHE_CONTROL,
                    "private, max-age=31536000, immutable",
                ),
            ],
            image,
        )
            .into_response(),
        Err(e) if e.code == ErrorCode::NotFound => {
            (StatusCode::NOT_FOUND, e.message).into_response()
        }
        Err(e) => (StatusCode::BAD_GATEWAY, e.message).into_response(),
    }
}

/// The room's current notification sound `mxc://server/media` (SPEC §9.8).
async fn room_sound_handler(
    State(state): State<AppState>,
    extract::Path((room, server, media)): extract::Path<(i64, String, String)>,
) -> Response {
    match state
        .services
        .matrix
        .sound(
            uplink_protocol::matrix::RoomId(room),
            format!("mxc://{server}/{media}"),
        )
        .await
    {
        Ok((mime, audio)) => (
            [
                (header::CONTENT_TYPE, mime),
                (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
                (header::CONTENT_SECURITY_POLICY, "sandbox"),
                (
                    header::CACHE_CONTROL,
                    "private, max-age=31536000, immutable",
                ),
            ],
            audio,
        )
            .into_response(),
        Err(e) if e.code == ErrorCode::NotFound => {
            (StatusCode::NOT_FOUND, e.message).into_response()
        }
        Err(e) if e.code == ErrorCode::Invalid => {
            (StatusCode::BAD_REQUEST, e.message).into_response()
        }
        Err(e) => (StatusCode::BAD_GATEWAY, e.message).into_response(),
    }
}

/// The image `mxc://server/media` of an image pack the room offers
/// (SPEC §9.9). Media never change, so it is cached for good.
async fn pack_image_handler(
    State(state): State<AppState>,
    extract::Path((room, server, media)): extract::Path<(i64, String, String)>,
) -> Response {
    match state
        .services
        .matrix
        .pack_image(
            uplink_protocol::matrix::RoomId(room),
            format!("mxc://{server}/{media}"),
        )
        .await
    {
        Ok((mime, image)) => (
            [
                (header::CONTENT_TYPE, mime),
                (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
                (header::CONTENT_SECURITY_POLICY, "sandbox"),
                (
                    header::CACHE_CONTROL,
                    "private, max-age=31536000, immutable",
                ),
            ],
            image,
        )
            .into_response(),
        Err(e) if e.code == ErrorCode::NotFound => {
            (StatusCode::NOT_FOUND, e.message).into_response()
        }
        Err(e) => (StatusCode::BAD_GATEWAY, e.message).into_response(),
    }
}

/// The media `mxc://server/media` that a room's event names, or a
/// thumbnail of it (SPEC §9.8). Media never change, so they are cached
/// for good. Sandboxed, and only images, video and audio are shown by
/// the browser; anything else is downloaded, as mail attachments are.
async fn event_media_handler(
    State(state): State<AppState>,
    extract::Path((room, event, server, media)): extract::Path<(i64, i64, String, String)>,
    thumbnail: bool,
) -> Response {
    let fetched = state
        .services
        .matrix
        .media(
            uplink_protocol::matrix::RoomId(room),
            uplink_protocol::matrix::RoomEventId(event),
            format!("mxc://{server}/{media}"),
            thumbnail,
        )
        .await;
    match fetched {
        Ok(media) => {
            let disposition = if media.inline { "inline" } else { "attachment" };
            let disposition = match &media.name {
                Some(name) => format!("{disposition}; filename*=UTF-8''{}", percent_encode(name)),
                None => disposition.to_owned(),
            };
            (
                [
                    (header::CONTENT_TYPE, media.mime),
                    (header::CONTENT_DISPOSITION, disposition),
                    (header::X_CONTENT_TYPE_OPTIONS, "nosniff".to_owned()),
                    (header::CONTENT_SECURITY_POLICY, "sandbox".to_owned()),
                    (
                        header::CACHE_CONTROL,
                        "private, max-age=31536000, immutable".to_owned(),
                    ),
                ],
                media.data,
            )
                .into_response()
        }
        Err(e) if e.code == ErrorCode::NotFound => {
            (StatusCode::NOT_FOUND, e.message).into_response()
        }
        Err(e) if e.code == ErrorCode::Invalid => {
            (StatusCode::BAD_REQUEST, e.message).into_response()
        }
        Err(e) => (StatusCode::BAD_GATEWAY, e.message).into_response(),
    }
}

/// A thumbnail of a room member's avatar. Members change their avatars,
/// so it is cached for an hour only. A member without one is no error,
/// which browsers would log for each: it is No Content.
async fn member_avatar_handler(
    State(state): State<AppState>,
    extract::Path((room, user)): extract::Path<(i64, String)>,
) -> Response {
    match state
        .services
        .matrix
        .member_avatar(uplink_protocol::matrix::RoomId(room), user)
        .await
    {
        Ok(None) => (
            StatusCode::NO_CONTENT,
            [(header::CACHE_CONTROL, "private, max-age=3600")],
        )
            .into_response(),
        Ok(Some((mime, image))) => (
            [
                (header::CONTENT_TYPE, mime),
                (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
                (header::CONTENT_SECURITY_POLICY, "sandbox"),
                (header::CACHE_CONTROL, "private, max-age=3600"),
            ],
            image,
        )
            .into_response(),
        Err(e) if e.code == ErrorCode::NotFound => {
            (StatusCode::NOT_FOUND, e.message).into_response()
        }
        Err(e) => (StatusCode::BAD_GATEWAY, e.message).into_response(),
    }
}

#[derive(serde::Deserialize)]
struct PreviewedUrl {
    /// As the message has it: it is looked for there.
    url: String,
}

/// A thumbnail of the image `mxc://server/media` of the preview of the
/// page `url` that a room's message links (SPEC §9.8).
async fn preview_image_handler(
    State(state): State<AppState>,
    extract::Path((room, event, server, media)): extract::Path<(i64, i64, String, String)>,
    extract::Query(PreviewedUrl { url }): extract::Query<PreviewedUrl>,
) -> Response {
    match state
        .services
        .matrix
        .preview_image(
            uplink_protocol::matrix::RoomId(room),
            uplink_protocol::matrix::RoomEventId(event),
            url,
            format!("mxc://{server}/{media}"),
        )
        .await
    {
        Ok((mime, image)) => (
            [
                (header::CONTENT_TYPE, mime),
                (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
                (header::CONTENT_SECURITY_POLICY, "sandbox"),
                (
                    header::CACHE_CONTROL,
                    "private, max-age=31536000, immutable",
                ),
            ],
            image,
        )
            .into_response(),
        Err(e) if e.code == ErrorCode::NotFound => {
            (StatusCode::NOT_FOUND, e.message).into_response()
        }
        Err(e) if e.code == ErrorCode::Invalid => {
            (StatusCode::BAD_REQUEST, e.message).into_response()
        }
        Err(e) => (StatusCode::BAD_GATEWAY, e.message).into_response(),
    }
}

/// The account's room keys, exported encrypted with the passphrase the
/// body is (SPEC §9.4), as a download. A POST: it reads a secret.
async fn room_keys_handler(
    State(state): State<AppState>,
    extract::Path(account): extract::Path<String>,
    passphrase: String,
) -> Response {
    if passphrase.is_empty() {
        return (StatusCode::BAD_REQUEST, "the passphrase is empty").into_response();
    }
    match state
        .services
        .matrix
        .export_room_keys(&account, &passphrase)
        .await
    {
        Ok(export) => (
            [
                (header::CONTENT_TYPE, "text/plain; charset=utf-8".to_owned()),
                (
                    header::CONTENT_DISPOSITION,
                    format!("attachment; filename=\"element-keys-{account}.txt\""),
                ),
                (header::X_CONTENT_TYPE_OPTIONS, "nosniff".to_owned()),
                (header::CACHE_CONTROL, "no-store".to_owned()),
            ],
            export,
        )
            .into_response(),
        Err(e) if e.code == ErrorCode::NotFound => {
            (StatusCode::NOT_FOUND, e.message).into_response()
        }
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e.message).into_response(),
    }
}

/// A message as its account has it, raw, for "Show original": text, which
/// the browser shows as is; sandboxed, as an attachment is.
async fn raw_entry_handler(
    State(state): State<AppState>,
    extract::Path(entry): extract::Path<i64>,
) -> Response {
    match state
        .services
        .mail
        .raw_entry(uplink_protocol::mail::EntryId(entry))
        .await
    {
        Ok(raw) => (
            [
                (header::CONTENT_TYPE, "text/plain; charset=utf-8"),
                (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
                (header::CONTENT_SECURITY_POLICY, "sandbox"),
            ],
            raw,
        )
            .into_response(),
        Err(e) if e.code == ErrorCode::NotFound => {
            (StatusCode::NOT_FOUND, e.message).into_response()
        }
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e.message).into_response(),
    }
}

#[derive(serde::Deserialize)]
struct RemoteImage {
    url: reqwest::Url,
}

/// A remote image of a mail's, fetched by the server (SPEC §8.9): only
/// at the host its path names, which the frame's CSP lets through as
/// the user has them shown.
async fn remote_image_handler(
    State(state): State<AppState>,
    extract::Path(host): extract::Path<String>,
    extract::Query(RemoteImage { url }): extract::Query<RemoteImage>,
) -> Response {
    if uplink_email::remote::remote(url.as_str()).map(|(of, _)| of) != Some(host) {
        return (StatusCode::BAD_REQUEST, "Not an image of that host\n").into_response();
    }
    state.remote_images.get(url).await
}

/// Stores an uploaded file, to be attached to drafts (SPEC §7.4).
async fn blob_handler(State(state): State<AppState>, content: Bytes) -> Response {
    match state.services.mail.put_blob(content.into()).await {
        Ok(uploaded) => Json(uploaded).into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e.message).into_response(),
    }
}

/// Stores a message's attachment as a blob, for a draft forwarding it.
async fn copy_attachment_handler(
    State(state): State<AppState>,
    extract::Path((message, index)): extract::Path<(i64, u32)>,
) -> Response {
    match state
        .services
        .mail
        .copy_attachment(uplink_protocol::mail::MessageId(message), index)
        .await
    {
        Ok(uploaded) => Json(uploaded).into_response(),
        Err(e) if e.code == ErrorCode::NotFound => {
            (StatusCode::NOT_FOUND, e.message).into_response()
        }
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e.message).into_response(),
    }
}

/// RFC 5987 encoding, for `filename*`: all but unreserved characters.
fn percent_encode(s: &str) -> String {
    s.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                (b as char).to_string()
            }
            _ => format!("%{b:02X}"),
        })
        .collect()
}

async fn index_handler(State(state): State<AppState>) -> impl IntoResponse {
    let csp = app_csp(&state.remote_images.app_img_src());
    let (mime, body) = match StaticFiles::get("index.html") {
        Some(file) => ("text/html; charset=utf-8", file.data.into_owned()),
        None => ("text/plain", b"hello from uplink".to_vec()),
    };
    (
        [
            (header::CONTENT_TYPE, mime.to_owned()),
            (header::CONTENT_SECURITY_POLICY, csp),
            // Asked for again, by going back too, so that a session over
            // is seen to be.
            (header::CACHE_CONTROL, "no-store".to_owned()),
        ],
        body,
    )
        .into_response()
}

async fn ws_handler(
    State(state): State<AppState>,
    Extension(session): Extension<Session>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    let offered = headers
        .get_all(header::SEC_WEBSOCKET_PROTOCOL)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(','))
        .any(|p| p.trim() == uplink_realtime::PROTOCOL);
    if !offered {
        return (
            StatusCode::BAD_REQUEST,
            format!(
                "WebSocket subprotocol {} required\n",
                uplink_realtime::PROTOCOL
            ),
        )
            .into_response();
    }
    let ended = state.auth.ended(session);
    ws.protocols([uplink_realtime::PROTOCOL])
        .on_upgrade(move |socket| async move {
            uplink_realtime::run_session(
                socket,
                state.services.dispatcher.hub(),
                &state.services,
                ended,
            )
            .await
        })
}

impl Services {
    async fn history(
        &self,
        before: Option<TxLogId>,
        limit: u32,
    ) -> uplink_tx_log::answer::Response {
        if !(1..=MAX_HISTORY).contains(&limit) {
            return Err(ServerError {
                code: ErrorCode::Invalid,
                message: format!("limit must be between 1 and {MAX_HISTORY}"),
            });
        }
        let (as_of, entries, more) = self
            .reader
            .history(before, limit)
            .await
            .map_err(uplink_tx_log::answer::internal)?;
        Ok(ServerResponse::History {
            as_of,
            entries,
            more,
        })
    }
}

impl Services {
    /// A query's conversations are those its search lists.
    async fn act_on_conversations(
        &self,
        conversations: ConversationSet,
        action: ConversationAction,
        shown: bool,
    ) -> uplink_tx_log::answer::Response {
        let conversations = match conversations {
            ConversationSet::Listed { conversations } => conversations,
            ConversationSet::Matching { query } => self.items.matching(query).await?,
        };
        self.mail
            .act_on_conversations(conversations, action, shown)
            .await
    }
}

impl Backend for Services {
    async fn handle(&self, request: ClientRequest) -> Answer {
        // Those that wait on a homeserver return how they are answered:
        // their remote part, later (SPEC §5.6).
        let response = match request {
            ClientRequest::Subscribe { .. }
            | ClientRequest::Extend { .. }
            | ClientRequest::Unsubscribe { .. }
            | ClientRequest::Attend { .. } => {
                unreachable!("sessions keep their subscriptions and attention themselves")
            }
            ClientRequest::Undo { tx_log_id } => self
                .dispatcher
                .undo(tx_log_id)
                .await
                .map(|id| ServerResponse::Undone { tx_log_id: id })
                .map_err(undo_error),
            ClientRequest::ListHistory { before, limit } => self.history(before, limit).await,
            ClientRequest::ListAccounts => self.mail.list_accounts().await,
            ClientRequest::ListHome => self.items.home(),
            ClientRequest::ListItems {
                query,
                after,
                limit,
            } => self.items.list(query, after, limit).await,
            ClientRequest::ListEntries {
                query,
                after,
                limit,
            } => self.mail.list_entries(query, after, limit).await,
            ClientRequest::ListMessageEntries { message } => {
                self.mail.list_message_entries(message).await
            }
            ClientRequest::ListConversation { entry } => self.mail.list_conversation(entry).await,
            ClientRequest::LoadMessage { message } => self.mail.load_message(message).await,
            ClientRequest::AlwaysShowImages { rule, always } => {
                self.mail.always_show_images(rule, always).await
            }
            ClientRequest::ModifyLabels {
                entries,
                add,
                remove,
            } => self.mail.modify_labels(entries, add, remove).await,
            ClientRequest::ActOnConversations {
                conversations,
                action,
                shown,
            } => {
                self.act_on_conversations(conversations, action, shown)
                    .await
            }
            ClientRequest::CountConversations { query } => self.items.count(query).await,
            ClientRequest::ListDrafts => self.mail.list_drafts().await,
            ClientRequest::CreateDraft {
                id,
                account,
                content,
                in_reply_to,
            } => {
                self.mail
                    .create_draft(id, account, content, in_reply_to)
                    .await
            }
            ClientRequest::EditDraft {
                draft,
                revision,
                field,
                splice,
            } => self.mail.edit_draft(draft, revision, field, splice).await,
            ClientRequest::SetDraftFormat {
                draft,
                revision,
                format,
            } => self.mail.set_draft_format(draft, revision, format).await,
            ClientRequest::DeleteDraft { draft } => self.mail.delete_draft(draft).await,
            ClientRequest::AttachToDraft {
                draft,
                blob,
                name,
                mime,
            } => self.mail.attach_to_draft(draft, blob, name, mime).await,
            ClientRequest::DetachFromDraft { draft, attachment } => {
                self.mail.detach_from_draft(draft, attachment).await
            }
            ClientRequest::SendDraft { draft } => self.mail.send_draft(draft).await,
            ClientRequest::CancelSend { item } => self.mail.cancel_send(item).await,
            ClientRequest::KeepSent { item } => self.mail.keep_sent(item).await,
            ClientRequest::ListOutbox => self.outbox.list().await,
            ClientRequest::KeepObserved { account, op } => {
                self.mail.keep_observed(account, op).await
            }
            ClientRequest::ListRooms => self.matrix.list_rooms().await,
            ClientRequest::ListTimeline { room, page, limit } => {
                self.matrix.list_timeline(room, page, limit).await
            }
            ClientRequest::ListRoomEvents { room, events } => {
                self.matrix.list_room_events(room, events).await
            }
            ClientRequest::ListEdits { room, event } => self.matrix.list_edits(room, event).await,
            ClientRequest::ListImagePacks { room } => self.matrix.list_image_packs(room).await,
            ClientRequest::EditText { room, event } => self.matrix.edit_text(room, event).await,
            ClientRequest::ListThread { room, root } => self.matrix.list_thread(room, root).await,
            ClientRequest::ListPinned { room } => self.matrix.list_pinned(room).await,
            ClientRequest::SearchRoom {
                room,
                query,
                before,
                limit,
            } => match self.items.query(&query) {
                Ok(query) => self.matrix.search_room(room, query, before, limit).await,
                Err(error) => Err(error),
            },
            ClientRequest::PreviewUrl { room, event, url } => {
                return self.matrix.preview_url(room, event, url).await.into()
            }
            ClientRequest::SendMatrixMessage { room, key, content } => {
                self.matrix.send_message(room, key, content).await
            }
            ClientRequest::ListRoomDrafts => self.matrix.list_room_drafts().await,
            ClientRequest::EditRoomDraft {
                at,
                revision,
                splice,
            } => self.matrix.edit_room_draft(at, revision, splice).await,
            ClientRequest::SetRoomDraftReply { at, reply_to } => {
                self.matrix.set_room_draft_reply(at, reply_to).await
            }
            ClientRequest::AttachToRoomDraft {
                at,
                blob,
                name,
                mime,
            } => self.matrix.attach_to_room_draft(at, blob, name, mime).await,
            ClientRequest::DetachFromRoomDraft { at, attachment } => {
                self.matrix.detach_from_room_draft(at, attachment).await
            }
            ClientRequest::CancelMatrixSend { item } => self.matrix.cancel_send(item).await,
            ClientRequest::KeepMatrixSent { item } => self.matrix.keep_sent(item).await,
            ClientRequest::MarkRoomRead {
                room,
                event,
                shown,
                fully,
            } => self.matrix.mark_read(room, event, shown, fully).await,
            ClientRequest::MarkThreadRead {
                room,
                root,
                event,
                shown,
            } => self.matrix.mark_thread_read(room, root, event, shown).await,
            ClientRequest::MarkRoomFullyRead { room, event } => {
                self.matrix.mark_fully_read(room, event).await
            }
            ClientRequest::CatchUpRoom { room, from, event } => {
                self.matrix.catch_up(room, from, event).await
            }
            ClientRequest::SetTyping { room, typing } => self.matrix.set_typing(room, typing).await,
            ClientRequest::ListReceipts { room } => {
                return self.matrix.list_receipts(room).await.into()
            }
            ClientRequest::ListMembers { room } => {
                return self.matrix.list_members(room).await.into()
            }
            ClientRequest::CreateMatrixRoom { account, room } => {
                return self.matrix.create_room(&account, room).await.into()
            }
            ClientRequest::StartDirectChat { account, user } => {
                return self.matrix.start_direct_chat(&account, &user).await.into()
            }
            ClientRequest::JoinMatrixRoom { account, room } => {
                return self.matrix.join_room(&account, &room).await.into()
            }
            ClientRequest::ResolveRoomAlias { account, alias } => {
                return self.matrix.resolve_alias(&account, &alias).await.into()
            }
            ClientRequest::FillGap { room, gap } => {
                return self.matrix.fill_gap(room, gap).await.into()
            }
            ClientRequest::GetMatrixSecurity { account } => {
                return self.matrix.get_security(&account).await.into()
            }
            ClientRequest::VerifyMatrixDevice { account, device } => {
                return self
                    .matrix
                    .verify_device(&account, device.as_deref())
                    .await
                    .into()
            }
            ClientRequest::AnswerVerification {
                account,
                flow_id,
                answer,
            } => {
                return self
                    .matrix
                    .answer_verification(&account, &flow_id, answer)
                    .await
                    .into()
            }
            ClientRequest::RecoverMatrix { account, recovery } => {
                return self.matrix.recover(&account, &recovery).await.into()
            }
            ClientRequest::ImportRoomKeys {
                account,
                blob,
                passphrase,
            } => {
                return self
                    .matrix
                    .import_room_keys(&account, &blob, &passphrase)
                    .await
                    .into()
            }
            ClientRequest::ChangeMembership { room, change } => {
                self.matrix.change_membership(room, change).await
            }
            ClientRequest::OrderSpaces { changes } => self.matrix.order_spaces(changes).await,
            ClientRequest::SetPinned {
                room,
                event,
                pinned,
            } => self.matrix.set_pinned(room, event, pinned).await,
            ClientRequest::SetFollowed {
                room,
                root,
                followed,
            } => self.matrix.set_followed(room, root, followed).await,
            ClientRequest::ModifyRoomTags { rooms, add, remove } => {
                self.matrix.modify_room_tags(rooms, add, remove).await
            }
            ClientRequest::ListTodos => self.todos.list().await,
            ClientRequest::ListEvents { from, to } => self.calendar.list(from, to).await,
            ClientRequest::GetEvent { event } => self.calendar.get(event).await,
            ClientRequest::RespondToEvent { event, response } => {
                self.calendar.respond(event, response).await
            }
            ClientRequest::CreateEvent {
                account,
                fields,
                time_zone,
            } => self.calendar.create(account, *fields, time_zone).await,
            ClientRequest::UpdateEvent {
                event,
                series,
                fields,
                edited,
                time_zone,
            } => {
                self.calendar
                    .update(event, series, *fields, edited, time_zone)
                    .await
            }
            ClientRequest::DeleteEvent { event, series } => {
                self.calendar.delete(event, series).await
            }
            ClientRequest::CreateTodo {
                title,
                notes,
                due,
                message,
                room_event,
            } => {
                self.todos
                    .create(title, notes, due, message, room_event)
                    .await
            }
            ClientRequest::EditTodo { todo, edit } => self.todos.edit(todo, edit).await,
            ClientRequest::DeleteTodo { todo } => self.todos.delete(todo).await,
        };
        Answer::Now(response)
    }

    async fn replay(&self, since: Option<TxLogId>) -> Result<Replay> {
        self.reader.replay(since).await
    }

    async fn window(
        &self,
        query: String,
        unknown: UnknownNames,
        limit: u32,
        held: Option<Held>,
        changed: Changed,
    ) -> Result<Listing<Item>, ServerError> {
        self.items
            .window(query, unknown, limit, held, changed)
            .await
    }

    async fn unseen(
        &self,
        query: String,
        unknown: UnknownNames,
        limit: u32,
    ) -> Result<Listing<Unseen>, ServerError> {
        self.items.unseen(query, unknown, limit).await
    }

    /// What is attended is seen, as of then, as attention to it ends,
    /// before what comes after is unseen again; and as it begins, as
    /// attention is not kept (SPEC §12.15). Failing, `session` attends
    /// none.
    async fn attend(
        &self,
        session: u64,
        from: Option<Place>,
        to: Option<Place>,
    ) -> Result<(), ServerError> {
        let hub = self.dispatcher.hub();
        let seen = async {
            if let Some(place) = from {
                self.see(place).await?;
            }
            hub.attend(session, to.clone());
            if let Some(place) = to {
                self.see(place).await?;
            }
            Ok(())
        }
        .await;
        if seen.is_err() {
            hub.attend(session, None);
        }
        seen
    }
}

impl Services {
    /// Records `place` seen, if anything was stored since it last was.
    async fn see(&self, place: Place) -> Result<(), ServerError> {
        if self.items.stale(place.clone()).await? {
            self.dispatcher.answer(seen::MarkSeen { place }).await?;
        }
        Ok(())
    }
}

fn undo_error(e: UndoError) -> ServerError {
    let code = match &e {
        UndoError::NotFound(_) => ErrorCode::NotFound,
        UndoError::NotUndoable(_) => ErrorCode::NotUndoable,
        UndoError::AlreadyUndone { .. } => ErrorCode::AlreadyUndone,
        UndoError::Conflict { .. } => ErrorCode::Conflict,
        UndoError::Failed(e) => {
            tracing::error!("undo failed: {e:#}");
            ErrorCode::Internal
        }
    };
    ServerError {
        code,
        message: format!("{e:#}"),
    }
}

/// Serves the SPA's files; any other path outside `/assets/` and `/api/`
/// is one of the SPA's routes, so it gets `index.html`.
async fn static_file_handler(state: State<AppState>, uri: Uri) -> Response {
    let path = uri.path().trim_start_matches('/');
    if let Some(file) = StaticFiles::get(path) {
        let mime = mime_guess::from_path(path).first_or_octet_stream();
        return (
            [(header::CONTENT_TYPE, mime.as_ref().to_owned())],
            file.data.into_owned(),
        )
            .into_response();
    }
    if !auth::page(uri.path()) {
        return StatusCode::NOT_FOUND.into_response();
    }
    index_handler(state).await.into_response()
}

/// Load cert+key PEM files and build a `rustls::ServerConfig`.
pub fn build_tls_server_config_from_paths(
    cert_path: &Path,
    key_path: &Path,
) -> Result<Arc<ServerConfig>> {
    let cert_bytes = std::fs::read(cert_path)
        .with_context(|| format!("reading TLS cert {}", cert_path.display()))?;
    let key_bytes = std::fs::read(key_path)
        .with_context(|| format!("reading TLS key {}", key_path.display()))?;

    build_tls_server_config(&cert_bytes, &key_bytes)
}

/// Build a `rustls::ServerConfig` from PEM bytes.
pub fn build_tls_server_config(cert_pem: &[u8], key_pem: &[u8]) -> Result<Arc<ServerConfig>> {
    let cert_chain: Vec<_> = certs(&mut BufReader::new(cert_pem))
        .collect::<Result<_, _>>()
        .context("parsing TLS cert PEM")?;

    let key = private_key(&mut BufReader::new(key_pem))
        .context("parsing TLS key PEM")?
        .context("no private key found in key file")?;

    let sc = ServerConfig::builder()
        .with_no_client_auth()
        .with_single_cert(cert_chain, key)
        .context("building TLS ServerConfig")?;

    Ok(Arc::new(sc))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use http_body_util::BodyExt;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tower::ServiceExt;
    use uplink_protocol::BrowserSession;

    // password = "testpass", cost = 4 (min cost for fast tests)
    const TEST_BCRYPT: &str = "$2b$04$G1zE/xiQeRXdPalTbG/Quu55uU6n5a9ICljrYbTpceT/qklM.0yay";
    const TEST_PASS: &str = "testpass";

    /// These tests don't touch the database; they share one.
    static SERVICES: std::sync::LazyLock<(tempfile::TempDir, Services)> =
        std::sync::LazyLock::new(|| {
            let dir = tempfile::tempdir().unwrap();
            let conn = uplink_storage::open(dir.path()).unwrap();
            let reader = || uplink_storage::open_reader(dir.path()).unwrap();
            let dispatcher = Dispatcher::new(conn, Registry::new(), Arc::new(Hub::new(16)));
            let rooms = RoomsView::kept(&dispatcher, vec![]).unwrap();
            let services = Services {
                mail: Mail::new(
                    dispatcher.clone(),
                    reader(),
                    dir.path(),
                    vec![],
                    Duration::from_secs(10),
                ),
                matrix: Matrix::new(
                    dispatcher.clone(),
                    reader(),
                    rooms.clone(),
                    uplink_storage::store::Store::blobs(dir.path()),
                ),
                outbox: Outbox::new(reader()),
                items: items::Items::new(
                    vec![reader()],
                    vec![],
                    rooms,
                    vec![],
                    uplink_config::NotificationsConfig::default().into(),
                    dispatcher.hub().attended(),
                ),
                todos: Todos::new(dispatcher.clone(), reader()),
                calendar: Calendar::new(dispatcher.clone(), reader(), vec![]),
                reader: Arc::new(LogReader::new(reader(), 16)),
                dispatcher,
            };
            (dir, services)
        });

    /// With sessions of its own, in a directory kept as long as
    /// [`SERVICES`]'.
    fn test_state() -> AppState {
        static STATES: AtomicUsize = AtomicUsize::new(0);
        let n = STATES.fetch_add(1, Ordering::Relaxed);
        state_in(&SERVICES.0.path().join(format!("state-{n}")))
    }

    /// With its sessions' database under `data_root`.
    fn state_in(data_root: &Path) -> AppState {
        let sessions = uplink_storage::open_sessions(data_root).unwrap();
        AppState {
            auth: Auth::new(sessions, TEST_BCRYPT.to_owned()).unwrap(),
            services: SERVICES.1.clone(),
            remote_images: RemoteImages::new(remote_image::public),
        }
    }

    /// A new session's `Cookie`.
    async fn signed_in(state: &AppState) -> String {
        let token = state
            .auth
            .login(TEST_PASS.to_owned(), String::new(), String::new())
            .await
            .unwrap()
            .expect("the test password is the configured one");
        format!("uplink-session={token}")
    }

    /// The response to a request of `method` and `uri`, with `headers`.
    async fn ask(
        state: &AppState,
        method: Method,
        uri: &str,
        headers: &[(header::HeaderName, &str)],
    ) -> Response {
        let mut request = Request::builder().method(method).uri(uri);
        for (name, value) in headers {
            request = request.header(name, *value);
        }
        build_app(state.clone())
            .oneshot(request.body(Body::empty()).unwrap())
            .await
            .unwrap()
    }

    /// The response to a login, posted to `uri` from a page of `origin`.
    async fn log_in(state: &AppState, uri: &str, origin: Option<&str>, password: &str) -> Response {
        let mut request = Request::builder()
            .method(Method::POST)
            .uri(uri)
            .header(header::HOST, "localhost")
            .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
            .extension(Peer("192.0.2.1:4000".parse().unwrap()));
        if let Some(origin) = origin {
            request = request.header(header::ORIGIN, origin);
        }
        let form = format!("username=uplink&password={}", percent_encode(password));
        build_app(state.clone())
            .oneshot(request.body(Body::from(form)).unwrap())
            .await
            .unwrap()
    }

    async fn text(response: Response) -> String {
        let body = response.into_body().collect().await.unwrap().to_bytes();
        String::from_utf8(body.to_vec()).unwrap()
    }

    #[tokio::test]
    async fn pages_redirect_to_the_login_page() {
        let state = test_state();
        for (uri, location) in [
            ("/", "/login?next=%2F"),
            ("/inbox?x=1", "/login?next=%2Finbox%3Fx%3D1"),
            ("/search/a%20b", "/login?next=%2Fsearch%2Fa%2520b"),
        ] {
            for headers in [vec![], vec![(header::COOKIE, "uplink-session=stale")]] {
                let response = ask(&state, Method::GET, uri, &headers).await;
                assert_eq!(response.status(), StatusCode::SEE_OTHER, "{uri}");
                assert_eq!(response.headers()[header::LOCATION], location, "{uri}");
            }
        }
    }

    #[tokio::test]
    async fn everything_else_is_401() {
        let state = test_state();
        let upgrade = [
            (header::UPGRADE, "websocket"),
            (header::CONNECTION, "upgrade"),
            (header::SEC_WEBSOCKET_VERSION, "13"),
            (header::SEC_WEBSOCKET_KEY, "dGhlIHNhbXBsZSBub25jZQ=="),
            (header::SEC_WEBSOCKET_PROTOCOL, "uplink.v1"),
        ];
        let mut requests = vec![
            (Method::GET, "/api/session"),
            (Method::GET, "/api/entries/1/raw"),
            (Method::POST, "/api/blobs"),
            (Method::POST, "/api/logout"),
            (Method::POST, "/api/logout-everywhere"),
            (Method::GET, "/api/sessions"),
            (Method::DELETE, "/api/sessions/1"),
            (Method::GET, "/assets/index-x.js"),
            (Method::GET, "/ws"),
            // Only pages are gone to.
            (Method::POST, "/"),
            // And only a `GET` of a public file needs no session.
            (Method::POST, "/logo.svg"),
        ];
        // A file is no page, once there is one: when the web UI is built.
        if StaticFiles::get("index.html").is_some() {
            requests.push((Method::GET, "/index.html"));
        }
        for (method, uri) in requests {
            let response = ask(&state, method.clone(), uri, &upgrade).await;
            assert_eq!(
                response.status(),
                StatusCode::UNAUTHORIZED,
                "{method} {uri}"
            );
            assert!(
                !response.headers().contains_key(header::WWW_AUTHENTICATE),
                "{method} {uri}"
            );
        }
    }

    #[tokio::test]
    async fn the_login_page_and_icons_need_no_session() {
        let state = test_state();
        for path in auth::PUBLIC_PATHS {
            let response = ask(&state, Method::GET, path, &[]).await;
            assert_eq!(response.status(), StatusCode::OK, "{path}");
        }
        let response = ask(&state, Method::GET, "/login", &[]).await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            response.headers()[header::CONTENT_SECURITY_POLICY],
            "default-src 'none'; style-src 'self'; img-src 'self'; manifest-src 'self'; \
             form-action 'self'; frame-ancestors 'none'; base-uri 'none'"
        );
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
        let page = text(response).await;
        assert!(page.contains(r#"<form method="post">"#), "{page}");
        assert!(!page.contains("<script"), "{page}");
        assert!(!page.contains(r#"role="alert""#), "{page}");
    }

    #[tokio::test]
    async fn logging_in_sets_the_cookie() {
        let state = test_state();
        for (origin, secure) in [("http://localhost", ""), ("https://localhost", "; Secure")] {
            let response = log_in(
                &state,
                "/login?next=%2Ftodos%3Fx%3D1",
                Some(origin),
                TEST_PASS,
            )
            .await;
            assert_eq!(response.status(), StatusCode::SEE_OTHER);
            assert_eq!(response.headers()[header::LOCATION], "/todos?x=1");
            let set = response.headers()[header::SET_COOKIE].to_str().unwrap();
            let (cookie, attributes) = set.split_once(';').unwrap();
            let token = cookie.strip_prefix("uplink-session=").unwrap();
            assert_eq!(token.len(), 43, "{set}");
            assert_eq!(
                attributes,
                format!(" Path=/; HttpOnly; SameSite=Lax; Max-Age=34560000{secure}")
            );

            let signed_in = [(header::COOKIE, cookie)];
            let page = ask(&state, Method::GET, "/", &signed_in).await;
            assert_eq!(page.status(), StatusCode::OK);
            assert_eq!(page.headers()[header::CACHE_CONTROL], "no-store");
            let status = ask(&state, Method::GET, "/api/session", &signed_in).await;
            assert_eq!(status.status(), StatusCode::NO_CONTENT);
        }
    }

    #[tokio::test]
    async fn a_wrong_password_shows_the_page_again() {
        let response = log_in(&test_state(), "/login", Some("http://localhost"), "wrong").await;
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
        assert!(!response.headers().contains_key(header::SET_COOKIE));
        assert!(!response.headers().contains_key(header::WWW_AUTHENTICATE));
        let page = text(response).await;
        assert!(
            page.contains(r#"<p role="alert">Incorrect password.</p>"#),
            "{page}"
        );
    }

    #[tokio::test]
    async fn login_needs_a_matching_origin() {
        let state = test_state();
        for origin in [
            None,
            Some("null"),
            Some("https://evil.example"),
            Some("http://localhost:8443"),
        ] {
            let response = log_in(&state, "/login", origin, TEST_PASS).await;
            assert_eq!(response.status(), StatusCode::FORBIDDEN, "{origin:?}");
            assert!(!response.headers().contains_key(header::SET_COOKIE));
        }
    }

    #[tokio::test]
    async fn next_stays_on_uplink() {
        let state = test_state();
        for next in [
            "//evil.example",
            "/\\evil.example",
            "https://evil.example",
            "/x\r\n",
            "/\t/evil.example",
            "/é",
            "",
        ] {
            let uri = format!("/login?next={}", percent_encode(next));
            let response = log_in(&state, &uri, Some("http://localhost"), TEST_PASS).await;
            assert_eq!(response.status(), StatusCode::SEE_OTHER, "{next:?}");
            assert_eq!(response.headers()[header::LOCATION], "/", "{next:?}");
        }
    }

    #[tokio::test]
    async fn the_login_page_sends_a_signed_in_browser_on() {
        let state = test_state();
        let cookie = signed_in(&state).await;
        let response = ask(
            &state,
            Method::GET,
            "/login?next=/todos",
            &[(header::COOKIE, &cookie)],
        )
        .await;
        assert_eq!(response.status(), StatusCode::SEE_OTHER);
        assert_eq!(response.headers()[header::LOCATION], "/todos");
    }

    #[tokio::test]
    async fn changing_the_password_ends_the_sessions() {
        let state = test_state();
        let cookie = signed_in(&state).await;
        let signed_in = [(header::COOKIE, cookie.as_str())];
        let status = |uri| {
            let (state, signed_in) = (&state, &signed_in);
            async move { ask(state, Method::GET, uri, signed_in).await.status() }
        };
        assert_eq!(status("/").await, StatusCode::OK);

        const NEW_PASS: &str = "newpass";
        state
            .auth
            .set_password(bcrypt::hash(NEW_PASS, 4).unwrap())
            .await
            .unwrap();
        assert_eq!(status("/api/session").await, StatusCode::UNAUTHORIZED);
        assert_eq!(status("/").await, StatusCode::SEE_OTHER);

        let origin = Some("http://localhost");
        let old = log_in(&state, "/login", origin, TEST_PASS).await;
        assert_eq!(old.status(), StatusCode::UNAUTHORIZED);
        let new = log_in(&state, "/login", origin, NEW_PASS).await;
        assert_eq!(new.status(), StatusCode::SEE_OTHER);
    }

    /// What `/api/session` answers the browser sending `cookie`.
    async fn session_status(state: &AppState, cookie: &str) -> StatusCode {
        let headers = [(header::COOKIE, cookie)];
        ask(state, Method::GET, "/api/session", &headers)
            .await
            .status()
    }

    #[tokio::test]
    async fn logging_out_ends_this_session_only() {
        let state = test_state();
        let (a, b) = (signed_in(&state).await, signed_in(&state).await);
        let headers = [(header::COOKIE, a.as_str())];
        let response = ask(&state, Method::POST, "/api/logout", &headers).await;
        assert_eq!(response.status(), StatusCode::NO_CONTENT);
        assert_eq!(session_status(&state, &a).await, StatusCode::UNAUTHORIZED);
        assert_eq!(session_status(&state, &b).await, StatusCode::NO_CONTENT);
    }

    #[tokio::test]
    async fn logging_out_everywhere_ends_all() {
        let state = test_state();
        let (a, b) = (signed_in(&state).await, signed_in(&state).await);
        let headers = [(header::COOKIE, a.as_str())];
        let response = ask(&state, Method::POST, "/api/logout-everywhere", &headers).await;
        assert_eq!(response.status(), StatusCode::NO_CONTENT);
        assert_eq!(session_status(&state, &a).await, StatusCode::UNAUTHORIZED);
        assert_eq!(session_status(&state, &b).await, StatusCode::UNAUTHORIZED);
    }

    /// A new session's `Cookie`, logged in by a browser calling itself
    /// `agent`.
    async fn signed_in_as(state: &AppState, agent: &str) -> String {
        let token = state
            .auth
            .login(
                TEST_PASS.to_owned(),
                agent.to_owned(),
                "192.0.2.1".to_owned(),
            )
            .await
            .unwrap()
            .expect("the test password is the configured one");
        format!("uplink-session={token}")
    }

    /// The sessions listed to the browser sending `cookie`, and the
    /// response's text.
    async fn list_sessions(state: &AppState, cookie: &str) -> (Vec<BrowserSession>, String) {
        let headers = [(header::COOKIE, cookie)];
        let response = ask(state, Method::GET, "/api/sessions", &headers).await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
        let body = text(response).await;
        (serde_json::from_str(&body).unwrap(), body)
    }

    #[tokio::test]
    async fn sessions_are_listed_without_secrets() {
        let state = test_state();
        let a = signed_in_as(&state, "A").await;
        let b = signed_in_as(&state, "B").await;
        for (cookie, order) in [(&a, ["A", "B"]), (&b, ["B", "A"])] {
            let (sessions, body) = list_sessions(&state, cookie).await;
            let listed: Vec<_> = sessions
                .iter()
                .map(|s| (s.user_agent.as_str(), s.address.as_str(), s.current))
                .collect();
            assert_eq!(
                listed,
                [
                    (order[0], "192.0.2.1", true),
                    (order[1], "192.0.2.1", false)
                ]
            );
            // The wire type has no other keys (`deny_unknown_fields`), and
            // of no key is a token.
            for cookie in [&a, &b] {
                let token = cookie.strip_prefix("uplink-session=").unwrap();
                assert!(!body.contains(token), "{body}");
            }
            assert!(!body.contains("token"), "{body}");
        }
    }

    #[tokio::test]
    async fn revoking_a_session_by_id() {
        let state = test_state();
        let a = signed_in_as(&state, "A").await;
        let b = signed_in_as(&state, "B").await;
        let id = list_sessions(&state, &b).await.0[0].id;
        let revoke = |uri: String| {
            let (state, a) = (&state, &a);
            async move {
                let headers = [(header::COOKIE, a.as_str())];
                ask(state, Method::DELETE, &uri, &headers).await.status()
            }
        };
        let uri = format!("/api/sessions/{id}");
        assert_eq!(revoke(uri.clone()).await, StatusCode::NO_CONTENT);
        assert_eq!(session_status(&state, &b).await, StatusCode::UNAUTHORIZED);
        assert_eq!(revoke(uri).await, StatusCode::NOT_FOUND);
        assert_eq!(
            revoke("/api/sessions/x".to_owned()).await,
            StatusCode::BAD_REQUEST
        );
        // The asking session's own too.
        let own = list_sessions(&state, &a).await.0[0].id;
        assert_eq!(
            revoke(format!("/api/sessions/{own}")).await,
            StatusCode::NO_CONTENT
        );
        assert_eq!(session_status(&state, &a).await, StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn the_session_cookie_is_not_the_stored_token() {
        let dir = tempfile::tempdir().unwrap();
        let state = state_in(dir.path());
        let cookie = signed_in(&state).await;
        let token = cookie.strip_prefix("uplink-session=").unwrap();
        let path = uplink_storage::sessions_db_path(dir.path());
        let stored: Vec<u8> = uplink_storage::rusqlite::Connection::open(&path)
            .unwrap()
            .query_row("SELECT token_hash FROM session", [], |r| r.get(0))
            .unwrap();
        assert_eq!(stored, sha2::Sha256::digest(token).to_vec());
        for file in [path.clone(), path.with_extension("sqlite-wal")] {
            let bytes = std::fs::read(&file).unwrap_or_default();
            assert!(
                !bytes.windows(token.len()).any(|w| w == token.as_bytes()),
                "{}",
                file.display()
            );
        }
    }

    #[tokio::test]
    async fn other_sites_requests_are_refused() {
        let state = test_state();
        let cookie = signed_in(&state).await;
        let app = build_app(state);
        let refused = |request: &str, headers: &str| {
            let (method, uri) = request.split_once(' ').unwrap();
            let mut request = Request::builder()
                .method(method)
                .uri(uri)
                .header(header::HOST, "uplink.example")
                .header(header::COOKIE, &cookie);
            for header in headers.split_whitespace() {
                let (name, value) = header.split_once('=').unwrap();
                request = request.header(name, value);
            }
            let app = app.clone();
            async move {
                let response = app.oneshot(request.body(Body::empty()).unwrap()).await;
                response.unwrap().status() == StatusCode::FORBIDDEN
            }
        };
        let navigate = "sec-fetch-mode=navigate sec-fetch-dest=document";
        let ws = "upgrade=websocket connection=upgrade sec-websocket-version=13";
        for (request, headers, expected) in [
            // The app's own, typed in, or of no browser.
            (
                "GET /",
                "sec-fetch-site=same-origin sec-fetch-mode=cors",
                false,
            ),
            ("GET /", &format!("sec-fetch-site=none {navigate}"), false),
            ("GET /", "", false),
            // A link from elsewhere.
            (
                "GET /",
                &format!("sec-fetch-site=cross-site {navigate}"),
                false,
            ),
            // But no fetch, image, frame or form of another site's, even a
            // sibling's.
            (
                "POST /api/blobs",
                "sec-fetch-site=cross-site sec-fetch-mode=no-cors",
                true,
            ),
            (
                "POST /api/blobs",
                "sec-fetch-site=same-site sec-fetch-mode=cors",
                true,
            ),
            (
                "POST /api/logout",
                "sec-fetch-site=cross-site sec-fetch-mode=cors",
                true,
            ),
            (
                "GET /api/remote-image/x.example?url=https://x.example/",
                "sec-fetch-site=cross-site sec-fetch-mode=no-cors sec-fetch-dest=image",
                true,
            ),
            (
                "GET /",
                "sec-fetch-site=cross-site sec-fetch-mode=navigate sec-fetch-dest=iframe",
                true,
            ),
            (
                "POST /",
                &format!("sec-fetch-site=cross-site {navigate}"),
                true,
            ),
            // Nor WebSocket, told by its origin (Chromium's, which has no
            // `Sec-Fetch-*`), whatever else it says.
            (
                "GET /ws",
                &format!("{ws} origin=https://uplink.example"),
                false,
            ),
            ("GET /ws", ws, false),
            (
                "GET /ws",
                &format!("{ws} origin=https://evil.example"),
                true,
            ),
            (
                "GET /ws",
                &format!("{ws} origin=https://uplink.example.evil.example"),
                true,
            ),
            ("GET /ws", &format!("{ws} origin=null"), true),
            (
                "GET /ws",
                &format!("{ws} origin=https://evil.example sec-fetch-site=same-origin"),
                true,
            ),
        ] {
            assert_eq!(
                refused(request, headers).await,
                expected,
                "{request} {headers}"
            );
        }
    }

    #[tokio::test]
    async fn the_apps_csp_lets_the_direct_hosts_images_through() {
        let state = test_state();
        state
            .remote_images
            .set_direct_hosts(&["git.example".to_owned()]);
        let cookie = signed_in(&state).await;
        let app = build_app(state);
        for uri in ["/", "/mail/inbox"] {
            let response = app
                .clone()
                .oneshot(
                    Request::builder()
                        .uri(uri)
                        .header(header::COOKIE, &cookie)
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            let csp = response.headers()[header::CONTENT_SECURITY_POLICY]
                .to_str()
                .unwrap();
            assert!(
                csp.contains("img-src 'self' data: https://git.example;"),
                "{uri}: {csp}"
            );
        }
    }

    #[tokio::test]
    async fn remote_images_are_fetched_only_at_the_host_named() {
        let state = test_state();
        let cookie = signed_in(&state).await;
        let app = build_app(state);
        for uri in [
            "/api/remote-image/a.example?url=https://b.example/x.gif",
            "/api/remote-image/a.example?url=https://a.example.b.example/x.gif",
            "/api/remote-image/a.example?url=ftp://a.example/x.gif",
            "/api/remote-pixel/a.example?url=https://a.example/x.gif",
        ] {
            let response = app
                .clone()
                .oneshot(
                    Request::builder()
                        .uri(uri)
                        .header(header::COOKIE, &cookie)
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert!(
                matches!(
                    response.status(),
                    StatusCode::BAD_REQUEST | StatusCode::NOT_FOUND
                ),
                "{uri}: {}",
                response.status()
            );
        }
    }

    #[tokio::test]
    async fn authenticated_root_returns_200() {
        assert_eq!(get_status("/").await, StatusCode::OK);
    }

    #[tokio::test]
    async fn raw_messages_need_auth_and_an_existing_entry() {
        let uri = "/api/entries/7/raw";
        assert_eq!(
            ask(&test_state(), Method::GET, uri, &[]).await.status(),
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(get_status(uri).await, StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn attachments_need_auth_and_an_existing_message() {
        let state = test_state();
        let cookie = signed_in(&state).await;
        let signed_in = [(header::COOKIE, cookie.as_str())];
        let uri = "/api/messages/7/attachments/0";
        assert_eq!(
            ask(&state, Method::GET, uri, &[]).await.status(),
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            ask(&state, Method::GET, uri, &signed_in).await.status(),
            StatusCode::NOT_FOUND
        );
        let copy = "/api/messages/7/attachments/0/blob";
        assert_eq!(
            ask(&state, Method::POST, copy, &signed_in).await.status(),
            StatusCode::NOT_FOUND
        );
    }

    #[tokio::test]
    async fn blobs_are_uploaded_within_the_limit() {
        let state = test_state();
        let cookie = signed_in(&state).await;
        let post = |body: Vec<u8>| {
            build_app(state.clone()).oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/blobs")
                    .header(header::COOKIE, &cookie)
                    .body(Body::from(body))
                    .unwrap(),
            )
        };
        let response = post(b"hello".to_vec()).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let uploaded: uplink_protocol::compose::UploadedBlob =
            serde_json::from_slice(&body).unwrap();
        assert_eq!(uploaded.size, 5);
        assert_eq!(
            uploaded.blob.0,
            "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"
        );
        let too_big = vec![0; uplink_email::service::MAX_ATTACHMENTS as usize + 1];
        assert_eq!(
            post(too_big).await.unwrap().status(),
            StatusCode::PAYLOAD_TOO_LARGE
        );
    }

    #[test]
    fn attachment_names_are_percent_encoded() {
        assert_eq!(percent_encode("Résumé 1.pdf"), "R%C3%A9sum%C3%A9%201.pdf");
        assert_eq!(percent_encode("a\"b;c"), "a%22b%3Bc");
    }

    #[tokio::test]
    async fn static_assets_are_served() {
        let Some(index_file) = StaticFiles::get("index.html") else {
            return;
        };
        let index_html = String::from_utf8(index_file.data.into_owned()).unwrap();

        let Some(asset_path) = index_html
            .split('"')
            .find(|s| s.starts_with("/assets/") && s.ends_with(".js"))
        else {
            return;
        };
        let asset_path = asset_path.to_owned();

        let state = test_state();
        let cookie = signed_in(&state).await;
        let response = ask(
            &state,
            Method::GET,
            &asset_path,
            &[(header::COOKIE, &cookie)],
        )
        .await;

        assert_eq!(response.status(), StatusCode::OK);
        let content_type = response
            .headers()
            .get(header::CONTENT_TYPE)
            .expect("Content-Type header missing")
            .to_str()
            .unwrap();
        assert!(
            content_type.contains("javascript"),
            "expected javascript content-type, got: {content_type}"
        );

        let body = response.into_body().collect().await.unwrap().to_bytes();
        assert!(!body.is_empty());
    }

    /// The status of a signed-in `GET` of `path`.
    async fn get_status(path: &str) -> StatusCode {
        let state = test_state();
        let cookie = signed_in(&state).await;
        ask(&state, Method::GET, path, &[(header::COOKIE, &cookie)])
            .await
            .status()
    }

    #[tokio::test]
    async fn spa_routes_load_the_app() {
        assert_eq!(get_status("/mail/work/INBOX").await, StatusCode::OK);
    }

    #[tokio::test]
    async fn missing_assets_and_api_paths_return_404() {
        assert_eq!(
            get_status("/assets/missing.js").await,
            StatusCode::NOT_FOUND
        );
        assert_eq!(get_status("/api/missing").await, StatusCode::NOT_FOUND);
    }
}
