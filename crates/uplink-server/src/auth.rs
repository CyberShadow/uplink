//! Signing in (SPEC §13.1): the login page, and the sessions its logins
//! start, each known by a cookie.

use crate::{percent_encode, AppState, StaticFiles};
use anyhow::{Context, Result};
use arc_swap::ArcSwap;
use axum::{
    extract::{self, Request, State},
    http::{header, HeaderMap, HeaderValue, Method, StatusCode},
    middleware::Next,
    response::{IntoResponse, Response},
    Extension, Form, Json,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use sha2::{Digest, Sha256};
use std::{
    future::Future,
    net::SocketAddr,
    sync::{Arc, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::sync::watch;
use uplink_protocol::BrowserSession;
use uplink_storage::rusqlite::{self, params, Connection, OptionalExtension};

/// The session cookie's name.
const COOKIE: &str = "uplink-session";
/// A session not used for this long is over.
const SESSION_IDLE: Duration = Duration::from_secs(30 * 24 * 60 * 60);
/// A session in use is recorded as used at most this often.
const TOUCH_EVERY: Duration = Duration::from_secs(60 * 60);
/// How long the browser keeps the cookie: as long as browsers will. Whether
/// it still signs in is the server's to say, so it is not renewed.
const COOKIE_MAX_AGE: Duration = Duration::from_secs(400 * 24 * 60 * 60);

const LOGIN_PAGE: &str = include_str!("../../../web/login.html");
/// The login page's: it runs nothing, and its form posts only to uplink.
const LOGIN_CSP: &str = "default-src 'none'; style-src 'self'; img-src 'self'; \
     manifest-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

/// What is asked for without a session, besides the login page: the login
/// page's stylesheet, and the app's icons and manifest, which the browser
/// fetches apart from the page too (a notification's icon). They are the
/// repository's, and tell nothing.
pub(crate) const PUBLIC_PATHS: &[&str] = &[
    "/login.css",
    "/manifest.webmanifest",
    "/logo.svg",
    "/logo-192.png",
    "/logo-512.png",
    "/logo-maskable-512.png",
    "/apple-touch-icon.png",
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct SessionId(i64);

/// The session a request is of, in its extensions.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Session {
    pub id: SessionId,
}

/// Where a request's connection comes from, in its extensions.
#[derive(Clone, Copy)]
pub(crate) struct Peer(pub SocketAddr);

/// The SHA-256 of the configured password's hash: a session is of the one
/// it logged in against, and over once another is configured.
type Credential = [u8; 32];

fn credential(password_bcrypt: &str) -> Credential {
    Sha256::digest(password_bcrypt).into()
}

/// The sessions, as stored. A session is live if it is of the credential
/// asked for, and was seen less than [`SESSION_IDLE`] before `now`
/// (milliseconds since the epoch).
struct Sessions(Connection);

impl Sessions {
    /// Starts a session: the token that signs in as it. Forgets those idle
    /// too long.
    fn create(
        &mut self,
        credential: &Credential,
        user_agent: &str,
        address: &str,
        now: i64,
    ) -> rusqlite::Result<String> {
        let mut bytes = [0; 32];
        rand::fill(&mut bytes);
        let token = URL_SAFE_NO_PAD.encode(bytes);
        let tx = self.0.transaction()?;
        tx.execute(
            "DELETE FROM session WHERE last_seen_at <= ?1",
            [now - millis(SESSION_IDLE)],
        )?;
        tx.execute(
            "INSERT INTO session (token_hash, credential, created_at, last_seen_at,
                                  user_agent, address)
             VALUES (?1, ?2, ?3, ?3, ?4, ?5)",
            params![
                Sha256::digest(&token).as_slice(),
                credential,
                now,
                user_agent,
                address
            ],
        )?;
        tx.commit()?;
        Ok(token)
    }

    /// The live session `token` signs in as, recorded as used.
    fn authenticate(
        &mut self,
        token: &str,
        credential: &Credential,
        now: i64,
    ) -> rusqlite::Result<Option<SessionId>> {
        let id = self
            .0
            .query_row(
                "SELECT id FROM session WHERE token_hash = ?1",
                [Sha256::digest(token).as_slice()],
                |row| row.get(0).map(SessionId),
            )
            .optional()?;
        let Some(id) = id else { return Ok(None) };
        Ok(self.live_and_touch(id, credential, now)?.then_some(id))
    }

    /// Whether the session is live, recording it as used if it is, and was
    /// not for [`TOUCH_EVERY`].
    fn live_and_touch(
        &mut self,
        id: SessionId,
        credential: &Credential,
        now: i64,
    ) -> rusqlite::Result<bool> {
        let last_seen: Option<i64> = self
            .0
            .query_row(
                "SELECT last_seen_at FROM session
                 WHERE id = ?1 AND credential = ?2 AND last_seen_at > ?3",
                params![id.0, credential, now - millis(SESSION_IDLE)],
                |row| row.get(0),
            )
            .optional()?;
        let Some(last_seen) = last_seen else {
            return Ok(false);
        };
        if last_seen <= now - millis(TOUCH_EVERY) {
            self.0.execute(
                "UPDATE session SET last_seen_at = ?2 WHERE id = ?1",
                params![id.0, now],
            )?;
        }
        Ok(true)
    }

    /// The live sessions: `current` first, then the last used.
    fn list(
        &mut self,
        credential: &Credential,
        current: SessionId,
        now: i64,
    ) -> rusqlite::Result<Vec<BrowserSession>> {
        self.0
            .prepare(
                "SELECT id, user_agent, address, created_at, last_seen_at, id = ?3 AS current
                 FROM session WHERE credential = ?1 AND last_seen_at > ?2
                 ORDER BY current DESC, last_seen_at DESC",
            )?
            .query_map(
                params![credential, now - millis(SESSION_IDLE), current.0],
                |row| {
                    Ok(BrowserSession {
                        id: row.get("id")?,
                        user_agent: row.get("user_agent")?,
                        address: row.get("address")?,
                        created_at: row.get("created_at")?,
                        last_seen_at: row.get("last_seen_at")?,
                        current: row.get("current")?,
                    })
                },
            )?
            .collect()
    }

    /// Forgets the live session `id`: whether there was one.
    fn revoke(
        &mut self,
        id: SessionId,
        credential: &Credential,
        now: i64,
    ) -> rusqlite::Result<bool> {
        let deleted = self.0.execute(
            "DELETE FROM session WHERE id = ?1 AND credential = ?2 AND last_seen_at > ?3",
            params![id.0, credential, now - millis(SESSION_IDLE)],
        )?;
        Ok(deleted > 0)
    }

    /// Forgets every session: how many there were.
    fn revoke_all(&mut self) -> rusqlite::Result<usize> {
        self.0.execute("DELETE FROM session", [])
    }

    /// Forgets the sessions of another credential than `credential`.
    fn keep_credential(&mut self, credential: &Credential) -> rusqlite::Result<()> {
        self.0.execute(
            "DELETE FROM session WHERE credential != ?1",
            [credential.as_slice()],
        )?;
        Ok(())
    }
}

fn millis(duration: Duration) -> i64 {
    duration.as_millis().try_into().expect("fits in i64")
}

fn now_ms() -> i64 {
    millis(
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("the clock is past 1970"),
    )
}

/// Who is signed in: the configured password, and the sessions of it.
#[derive(Clone)]
pub(crate) struct Auth {
    sessions: Arc<Mutex<Sessions>>,
    password_bcrypt: Arc<ArcSwap<String>>,
    /// Held while a password is checked, so that one is at a time: bcrypt
    /// takes about 200 ms by design, which so bounds how fast passwords can
    /// be guessed, and what guessing costs the server.
    login: Arc<tokio::sync::Mutex<()>>,
    /// Told as sessions are deleted.
    revoked: watch::Sender<()>,
}

impl Auth {
    /// Of the sessions in `conn`, those of another password than the
    /// configured one forgotten: it changed while the server was down.
    pub fn new(conn: Connection, password_bcrypt: String) -> Result<Auth> {
        let mut sessions = Sessions(conn);
        sessions
            .keep_credential(&credential(&password_bcrypt))
            .context("forgetting another password's sessions")?;
        Ok(Auth {
            sessions: Arc::new(Mutex::new(sessions)),
            password_bcrypt: Arc::new(ArcSwap::from_pointee(password_bcrypt)),
            login: Arc::new(tokio::sync::Mutex::new(())),
            revoked: watch::Sender::new(()),
        })
    }

    /// The configured password is now `password_bcrypt`'s: the sessions of
    /// another end.
    pub async fn set_password(&self, password_bcrypt: String) -> Result<()> {
        let credential = credential(&password_bcrypt);
        self.password_bcrypt.store(Arc::new(password_bcrypt));
        let forgotten = self
            .db(move |sessions| sessions.keep_credential(&credential))
            .await;
        self.revoked.send_replace(());
        forgotten.context("forgetting another password's sessions")
    }

    /// The live sessions, `current`'s first.
    pub async fn list(&self, current: Session) -> Result<Vec<BrowserSession>> {
        let credential = credential(&self.password_bcrypt.load());
        self.db(move |sessions| sessions.list(&credential, current.id, now_ms()))
            .await
            .context("listing the sessions")
    }

    /// Ends the session `id`: whether there was one.
    pub async fn revoke(&self, id: SessionId) -> Result<bool> {
        let credential = credential(&self.password_bcrypt.load());
        let revoked = self
            .db(move |sessions| sessions.revoke(id, &credential, now_ms()))
            .await;
        self.revoked.send_replace(());
        revoked.context("ending a session")
    }

    /// Ends every session.
    pub async fn revoke_all(&self) -> Result<()> {
        let revoked = self.db(Sessions::revoke_all).await;
        self.revoked.send_replace(());
        revoked.context("ending every session")?;
        Ok(())
    }

    /// The session the request's cookie signs in as, if live.
    pub async fn authenticate(&self, headers: &HeaderMap) -> Result<Option<Session>> {
        let Some(token) = cookie_token(headers) else {
            return Ok(None);
        };
        let token = token.to_owned();
        let credential = credential(&self.password_bcrypt.load());
        let id = self
            .db(move |sessions| sessions.authenticate(&token, &credential, now_ms()))
            .await
            .context("authenticating a session")?;
        Ok(id.map(|id| Session { id }))
    }

    /// Starts a session, if `password` is the configured one: its token.
    pub async fn login(
        &self,
        password: String,
        user_agent: String,
        address: String,
    ) -> Result<Option<String>> {
        let one = self.login.clone().lock_owned().await;
        let configured = self.password_bcrypt.load_full();
        let hash = configured.clone();
        // Off the async threads, which it would hold up. It keeps the lock,
        // as it goes on if the request is dropped.
        let verified = tokio::task::spawn_blocking(move || {
            let _one = one;
            bcrypt::verify(password, &hash)
        })
        .await
        .expect("bcrypt does not panic")
        .context("verifying against server.password_bcrypt")?;
        if !verified {
            return Ok(None);
        }
        // Of the password checked: should it have changed since, the
        // session is of the old one, and never admitted.
        let credential = credential(&configured);
        let token = self
            .db(move |sessions| sessions.create(&credential, &user_agent, &address, now_ms()))
            .await
            .context("starting a session")?;
        Ok(Some(token))
    }

    /// Resolves once `session` is over. Until then, it is recorded as used,
    /// so that one a WebSocket is open for does not idle out.
    pub fn ended(&self, session: Session) -> impl Future<Output = ()> + Send + 'static {
        let auth = self.clone();
        let mut revoked = self.revoked.subscribe();
        async move {
            // Its first tick is at once, which sees what was deleted before
            // the subscription above.
            let mut tick = tokio::time::interval(TOUCH_EVERY);
            loop {
                tokio::select! {
                    changed = revoked.changed() => changed.expect("auth holds the sender"),
                    _ = tick.tick() => {}
                }
                let credential = credential(&auth.password_bcrypt.load());
                let live = auth
                    .db(move |sessions| sessions.live_and_touch(session.id, &credential, now_ms()))
                    .await;
                match live {
                    Ok(true) => {}
                    Ok(false) => return,
                    // One that cannot be told live is not.
                    Err(e) => {
                        tracing::error!("checking a session: {e:#}");
                        return;
                    }
                }
            }
        }
    }

    /// Runs `work` on the sessions, off the async threads.
    async fn db<T: Send + 'static>(
        &self,
        work: impl FnOnce(&mut Sessions) -> rusqlite::Result<T> + Send + 'static,
    ) -> rusqlite::Result<T> {
        let sessions = self.sessions.clone();
        tokio::task::spawn_blocking(move || work(&mut sessions.lock().unwrap()))
            .await
            .expect("the sessions' queries do not panic")
    }
}

/// The session cookie's token, if the request has the cookie.
fn cookie_token(headers: &HeaderMap) -> Option<&str> {
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(';'))
        .find_map(|pair| pair.trim().strip_prefix(COOKIE)?.strip_prefix('='))
}

/// The `Set-Cookie` that signs the browser in with `token`; `secure` if it
/// is to send it over https only.
fn cookie(token: &str, secure: bool) -> HeaderValue {
    let secure = if secure { "; Secure" } else { "" };
    HeaderValue::try_from(format!(
        "{COOKIE}={token}; Path=/; HttpOnly; SameSite=Lax; Max-Age={}{secure}",
        COOKIE_MAX_AGE.as_secs()
    ))
    .expect("a token is of base64url")
}

/// Whether `path` is of one of the SPA's pages: any but the WebSocket's, the
/// API's, and its files'.
pub(crate) fn page(path: &str) -> bool {
    path != "/ws"
        && !path.starts_with("/api/")
        && !path.starts_with("/assets/")
        && StaticFiles::get(path.trim_start_matches('/')).is_none()
}

/// Whether `origin` (an `Origin` header's) is at the authority `host`.
pub(crate) fn same_authority(origin: &str, host: &str) -> bool {
    origin
        .split_once("://")
        .is_some_and(|(_, authority)| authority == host)
}

/// Where the login page goes once signed in: `next`, if it is a path (and
/// query) of uplink's own, else `/`. A browser takes `//host`, and `\` for
/// `/`, to be elsewhere, and drops some control characters, which would
/// make those of others.
fn sanitize_next(next: Option<&str>) -> &str {
    next.filter(|next| {
        next.starts_with('/')
            && !next.starts_with("//")
            && next.bytes().all(|b| b.is_ascii_graphic() && b != b'\\')
    })
    .unwrap_or("/")
}

/// Admits requests of a live session, and those for [`PUBLIC_PATHS`]. Of the
/// others, one going to a page of the SPA's is sent to the login page, to
/// come back to it; the rest are refused.
pub(crate) async fn require_session(
    State(state): State<AppState>,
    mut req: Request,
    next: Next,
) -> Response {
    if req.method() == Method::GET && PUBLIC_PATHS.contains(&req.uri().path()) {
        return next.run(req).await;
    }
    match state.auth.authenticate(req.headers()).await {
        Ok(Some(session)) => {
            req.extensions_mut().insert(session);
            next.run(req).await
        }
        Ok(None) if req.method() == Method::GET && page(req.uri().path()) => {
            let asked = req.uri().path_and_query().expect("a request has a path");
            see_other(&format!("/login?next={}", percent_encode(asked.as_str())))
        }
        Ok(None) => (StatusCode::UNAUTHORIZED, "Unauthorized\n").into_response(),
        Err(e) => internal(e),
    }
}

fn see_other(location: &str) -> Response {
    (
        StatusCode::SEE_OTHER,
        [(header::LOCATION, location.to_owned())],
    )
        .into_response()
}

fn internal(e: anyhow::Error) -> Response {
    tracing::error!("auth: {e:#}");
    StatusCode::INTERNAL_SERVER_ERROR.into_response()
}

#[derive(serde::Deserialize)]
pub(crate) struct LoginQuery {
    next: Option<String>,
}

/// The login form's fields; its `username` is for password managers only.
#[derive(serde::Deserialize)]
pub(crate) struct LoginForm {
    password: String,
}

/// The login page; a signed-in browser is sent on.
pub(crate) async fn login_page(
    State(state): State<AppState>,
    extract::Query(LoginQuery { next }): extract::Query<LoginQuery>,
    headers: HeaderMap,
) -> Response {
    match state.auth.authenticate(&headers).await {
        Ok(Some(_)) => see_other(sanitize_next(next.as_deref())),
        Ok(None) => login_response(StatusCode::OK, ""),
        Err(e) => internal(e),
    }
}

/// The login page, with `error` in it.
fn login_response(status: StatusCode, error: &str) -> Response {
    (
        status,
        [
            (header::CONTENT_TYPE, "text/html; charset=utf-8"),
            (header::CONTENT_SECURITY_POLICY, LOGIN_CSP),
            (header::CACHE_CONTROL, "no-store"),
        ],
        LOGIN_PAGE.replace("<!--error-->", error),
    )
        .into_response()
}

/// A login: the form of the login page, posted to its own URL.
pub(crate) async fn login_submit(
    State(state): State<AppState>,
    Extension(Peer(peer)): Extension<Peer>,
    extract::Query(LoginQuery { next }): extract::Query<LoginQuery>,
    headers: HeaderMap,
    Form(LoginForm { password }): Form<LoginForm>,
) -> Response {
    let get = |name| headers.get(name).and_then(|v| v.to_str().ok());
    // Of uplink's own page: its origin tells whether the browser came over
    // https, behind a proxy too, and so how the cookie is to be sent back.
    let origin = match (get(header::ORIGIN), get(header::HOST)) {
        (Some(origin), Some(host)) if same_authority(origin, host) => origin,
        _ => return (StatusCode::FORBIDDEN, "Login from another origin refused\n").into_response(),
    };
    let user_agent = get(header::USER_AGENT).unwrap_or_default().to_owned();
    let address = peer.ip().to_string();
    match state
        .auth
        .login(password, user_agent, address.clone())
        .await
    {
        Ok(Some(token)) => {
            let mut response = see_other(sanitize_next(next.as_deref()));
            response.headers_mut().insert(
                header::SET_COOKIE,
                cookie(&token, origin.starts_with("https://")),
            );
            response
        }
        Ok(None) => {
            // For fail2ban (SPEC §13.1).
            tracing::warn!("login: wrong password from {address}");
            login_response(
                StatusCode::UNAUTHORIZED,
                r#"<p role="alert">Incorrect password.</p>"#,
            )
        }
        Err(e) => internal(e),
    }
}

/// Answers only a signed-in browser: what the SPA asks, its connection
/// lost, to learn whether it still is.
pub(crate) async fn session_status() -> StatusCode {
    StatusCode::NO_CONTENT
}

/// Logs out: ends the request's session.
pub(crate) async fn logout(
    State(state): State<AppState>,
    Extension(session): Extension<Session>,
) -> Response {
    ended(state.auth.revoke(session.id).await.map(drop))
}

/// Logs out everywhere: ends every session.
pub(crate) async fn logout_everywhere(State(state): State<AppState>) -> Response {
    ended(state.auth.revoke_all().await)
}

fn ended(revoked: Result<()>) -> Response {
    match revoked {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(e) => internal(e),
    }
}

/// The browsers signed in.
pub(crate) async fn list_sessions(
    State(state): State<AppState>,
    Extension(session): Extension<Session>,
) -> Response {
    match state.auth.list(session).await {
        Ok(sessions) => ([(header::CACHE_CONTROL, "no-store")], Json(sessions)).into_response(),
        Err(e) => internal(e),
    }
}

/// Signs a browser out: the request's own too, if asked.
pub(crate) async fn revoke_session(
    State(state): State<AppState>,
    extract::Path(id): extract::Path<i64>,
) -> Response {
    match state.auth.revoke(SessionId(id)).await {
        Ok(true) => StatusCode::NO_CONTENT.into_response(),
        Ok(false) => StatusCode::NOT_FOUND.into_response(),
        Err(e) => internal(e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::pin::Pin;

    const NOW: i64 = 1_800_000_000_000;
    const OF: Credential = [1; 32];
    const IDLE: i64 = 30 * 24 * 60 * 60 * 1000;
    const HOUR: i64 = 60 * 60 * 1000;

    fn sessions() -> (tempfile::TempDir, Sessions) {
        let dir = tempfile::tempdir().unwrap();
        let conn = uplink_storage::open_sessions(dir.path()).unwrap();
        (dir, Sessions(conn))
    }

    fn start(sessions: &mut Sessions, now: i64) -> String {
        sessions.create(&OF, "agent", "192.0.2.1", now).unwrap()
    }

    fn count(sessions: &Sessions) -> i64 {
        sessions
            .0
            .query_row("SELECT count(*) FROM session", [], |r| r.get(0))
            .unwrap()
    }

    fn last_seen(sessions: &Sessions) -> i64 {
        sessions
            .0
            .query_row("SELECT last_seen_at FROM session", [], |r| r.get(0))
            .unwrap()
    }

    #[test]
    fn a_token_signs_in_as_its_session() {
        let (_dir, mut sessions) = sessions();
        let a = start(&mut sessions, NOW);
        let b = start(&mut sessions, NOW);
        assert_eq!(a.len(), 43);
        assert_ne!(a, b);
        let a = sessions.authenticate(&a, &OF, NOW).unwrap().unwrap();
        let b = sessions.authenticate(&b, &OF, NOW).unwrap().unwrap();
        assert_ne!(a, b);
        assert_eq!(sessions.authenticate("nope", &OF, NOW).unwrap(), None);
    }

    #[test]
    fn a_session_ends_after_the_idle_time() {
        let (_dir, mut sessions) = sessions();
        let token = start(&mut sessions, NOW);
        assert_eq!(
            sessions.authenticate(&token, &OF, NOW + IDLE).unwrap(),
            None
        );
        assert!(sessions
            .authenticate(&token, &OF, NOW + IDLE - 1)
            .unwrap()
            .is_some());
    }

    #[test]
    fn a_session_in_use_is_touched_at_most_hourly() {
        let (_dir, mut sessions) = sessions();
        let token = start(&mut sessions, NOW);
        let updated = sessions.0.total_changes();
        let id = sessions
            .authenticate(&token, &OF, NOW + HOUR - 1)
            .unwrap()
            .unwrap();
        assert_eq!(sessions.0.total_changes(), updated);
        assert_eq!(last_seen(&sessions), NOW);
        assert!(sessions.live_and_touch(id, &OF, NOW + HOUR).unwrap());
        assert_eq!(last_seen(&sessions), NOW + HOUR);
    }

    #[test]
    fn use_puts_off_the_end() {
        let (_dir, mut sessions) = sessions();
        let token = start(&mut sessions, NOW);
        let used = NOW + IDLE - 1;
        assert!(sessions.authenticate(&token, &OF, used).unwrap().is_some());
        assert!(sessions
            .authenticate(&token, &OF, used + IDLE - 1)
            .unwrap()
            .is_some());
    }

    #[test]
    fn another_passwords_sessions_are_refused_and_forgotten() {
        let (_dir, mut sessions) = sessions();
        let old = start(&mut sessions, NOW);
        let new = [2; 32];
        let kept = sessions.create(&new, "agent", "192.0.2.1", NOW).unwrap();
        assert_eq!(sessions.authenticate(&old, &new, NOW).unwrap(), None);
        assert_eq!(count(&sessions), 2);
        sessions.keep_credential(&new).unwrap();
        assert_eq!(count(&sessions), 1);
        assert!(sessions.authenticate(&kept, &new, NOW).unwrap().is_some());
    }

    #[test]
    fn starting_a_session_forgets_the_idle_ones() {
        let (_dir, mut sessions) = sessions();
        start(&mut sessions, NOW);
        start(&mut sessions, NOW + 1);
        start(&mut sessions, NOW + IDLE);
        assert_eq!(count(&sessions), 2);
    }

    /// An id deleted is not given again: a WebSocket of its session would
    /// take the new one for it.
    #[test]
    fn a_sessions_id_is_its_own_for_good() {
        let (_dir, mut sessions) = sessions();
        let old = start(&mut sessions, NOW);
        let old = sessions.authenticate(&old, &OF, NOW).unwrap().unwrap();
        sessions.keep_credential(&[2; 32]).unwrap();
        start(&mut sessions, NOW);
        assert!(!sessions.live_and_touch(old, &OF, NOW).unwrap());
    }

    #[test]
    fn a_session_revoked_is_over() {
        let (_dir, mut sessions) = sessions();
        let a = start(&mut sessions, NOW);
        let b = start(&mut sessions, NOW);
        let id = sessions.authenticate(&a, &OF, NOW).unwrap().unwrap();
        assert!(sessions.revoke(id, &OF, NOW).unwrap());
        assert!(!sessions.revoke(id, &OF, NOW).unwrap());
        assert_eq!(sessions.authenticate(&a, &OF, NOW).unwrap(), None);
        assert!(sessions.authenticate(&b, &OF, NOW).unwrap().is_some());
        start(&mut sessions, NOW);
        assert_eq!(sessions.revoke_all().unwrap(), 2);
        assert_eq!(sessions.authenticate(&b, &OF, NOW).unwrap(), None);
        assert_eq!(count(&sessions), 0);
    }

    #[test]
    fn only_live_sessions_are_listed_and_revoked() {
        let (_dir, mut sessions) = sessions();
        let idle = start(&mut sessions, NOW);
        let idle = sessions.authenticate(&idle, &OF, NOW).unwrap().unwrap();
        let other = [2; 32];
        let of_another = sessions
            .create(&other, "agent", "192.0.2.1", NOW + 1)
            .unwrap();
        let of_another = sessions
            .authenticate(&of_another, &other, NOW + 1)
            .unwrap()
            .unwrap();
        let [a, b, c] = [2, 3, 4].map(|after| {
            let token = start(&mut sessions, NOW + after);
            sessions
                .authenticate(&token, &OF, NOW + after)
                .unwrap()
                .unwrap()
        });
        // `idle` is idle too long from now, though not yet forgotten.
        let now = NOW + IDLE;
        let listed: Vec<(i64, bool)> = sessions
            .list(&OF, b, now)
            .unwrap()
            .iter()
            .map(|session| (session.id, session.current))
            .collect();
        // The one asking, then the last used first.
        assert_eq!(listed, [(b.0, true), (c.0, false), (a.0, false)]);
        assert!(!sessions.revoke(idle, &OF, now).unwrap());
        assert!(!sessions.revoke(of_another, &OF, now).unwrap());
        assert_eq!(count(&sessions), 5);
    }

    #[test]
    fn the_cookie_is_read_from_among_others() {
        let mut headers = HeaderMap::new();
        headers.append(header::COOKIE, "a=1; uplink-session-x=2".parse().unwrap());
        assert_eq!(cookie_token(&headers), None);
        headers.append(header::COOKIE, "b=3; uplink-session=t".parse().unwrap());
        assert_eq!(cookie_token(&headers), Some("t"));
    }

    /// Whether `ended` has not resolved, after a while.
    async fn goes_on(ended: &mut Pin<&mut impl Future<Output = ()>>) -> bool {
        tokio::time::timeout(Duration::from_millis(100), ended)
            .await
            .is_err()
    }

    // password = "testpass", cost = 4
    const PASSWORD_BCRYPT: &str = "$2b$04$G1zE/xiQeRXdPalTbG/Quu55uU6n5a9ICljrYbTpceT/qklM.0yay";

    /// An [`Auth`] of "testpass", in a directory of its own.
    fn auth() -> (tempfile::TempDir, Auth) {
        let dir = tempfile::tempdir().unwrap();
        let conn = uplink_storage::open_sessions(dir.path()).unwrap();
        (dir, Auth::new(conn, PASSWORD_BCRYPT.to_owned()).unwrap())
    }

    /// A new session of `auth`'s.
    async fn log_in(auth: &Auth) -> Session {
        let token = auth
            .login("testpass".to_owned(), String::new(), String::new())
            .await
            .unwrap()
            .unwrap();
        let mut headers = HeaderMap::new();
        headers.insert(header::COOKIE, cookie(&token, false));
        auth.authenticate(&headers).await.unwrap().unwrap()
    }

    #[tokio::test]
    async fn a_session_ends_when_the_password_changes() {
        let (_dir, auth) = auth();
        let session = log_in(&auth).await;
        let mut ended = std::pin::pin!(auth.ended(session));
        assert!(goes_on(&mut ended).await);
        // Told of deletions that spare it, it goes on.
        auth.set_password(PASSWORD_BCRYPT.to_owned()).await.unwrap();
        assert!(goes_on(&mut ended).await);
        auth.set_password(bcrypt::hash("new", 4).unwrap())
            .await
            .unwrap();
        assert!(!goes_on(&mut ended).await);
    }

    #[tokio::test]
    async fn a_session_ends_when_it_is_revoked() {
        let (_dir, auth) = auth();
        let session = log_in(&auth).await;
        let other = log_in(&auth).await;
        let mut ended = std::pin::pin!(auth.ended(session));
        assert!(goes_on(&mut ended).await);
        assert!(auth.revoke(other.id).await.unwrap());
        assert!(goes_on(&mut ended).await);
        assert!(auth.revoke(session.id).await.unwrap());
        assert!(!goes_on(&mut ended).await);
    }

    #[tokio::test]
    async fn every_session_ends_when_all_are_revoked() {
        let (_dir, auth) = auth();
        let session = log_in(&auth).await;
        let mut ended = std::pin::pin!(auth.ended(session));
        assert!(goes_on(&mut ended).await);
        auth.revoke_all().await.unwrap();
        assert!(!goes_on(&mut ended).await);
    }
}
