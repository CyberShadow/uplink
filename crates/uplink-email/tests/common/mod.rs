//! The Gmail account provider-facing tests run against: vercel-labs/emulate
//! by default (`UPLINK_EMULATE`, set by the dev shell and `nix flake
//! check`), or a real account when `UPLINK_TEST_GMAIL_CONFIG` names an
//! uplink.yaml and `UPLINK_TEST_GMAIL_ACCOUNT` one of its Gmail accounts,
//! authorized with `uplink oauth init` (SPEC §15.10). Tests arrange
//! provider-side state through the Gmail API itself, so they work the same
//! in both modes.

#![allow(dead_code)]

pub mod dovecot;
pub mod stalwart;
pub mod uplink;

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde::Deserialize;
use serde_json::json;
use std::{path::Path, process::Stdio, sync::Arc, time::Duration};
use uplink_config::{AccountConfig, Config, GmailAccountConfig, GmailOAuthConfig, GoogleEndpoints};
use uplink_email::{
    gmail::oauth,
    oauth::{Credentials, Token},
};
use uplink_storage::seal::{self, MasterKey};

pub struct Provider {
    pub account: GmailAccountConfig,
    pub key: Arc<MasterKey>,
    http: reqwest::Client,
    credentials: Credentials,
    emulate: Option<tokio::process::Child>,
    delivered: std::sync::Mutex<Vec<String>>,
}

/// Whether the tests run against a real account.
pub fn real() -> bool {
    std::env::var_os("UPLINK_TEST_GMAIL_CONFIG").is_some()
}

/// The real account the environment names, and its refresh token.
fn real_account() -> (GmailAccountConfig, Token) {
    let path = std::env::var_os("UPLINK_TEST_GMAIL_CONFIG").unwrap();
    let id = std::env::var("UPLINK_TEST_GMAIL_ACCOUNT")
        .expect("UPLINK_TEST_GMAIL_ACCOUNT names the account in UPLINK_TEST_GMAIL_CONFIG");
    let config = Config::load(Path::new(&path)).unwrap();
    let key = MasterKey::load(&config.master_key_file()).unwrap();
    let account = config
        .accounts
        .into_iter()
        .find_map(|account| match account {
            AccountConfig::Gmail(gmail) if gmail.id == id => Some(gmail),
            _ => None,
        })
        .unwrap_or_else(|| panic!("no Gmail account {id} in {}", path.display()));

    let token = seal::read::<Token>(&key, &account.id, &account.oauth.token_file).unwrap();
    (account, token)
}

impl Provider {
    /// `history_limit` configures the emulator to keep only that many
    /// history records (only emulated tests may ask for it).
    pub async fn start(dir: &Path, history_limit: Option<u32>) -> Self {
        let key_path = dir.join("master.key");
        let key = Arc::new(MasterKey::open(&key_path).unwrap());
        let token_file = dir.join("accounts/test.token");
        let http = reqwest::Client::new();

        let (account, emulate) = if real() {
            assert!(
                history_limit.is_none(),
                "a real account's history can't be limited"
            );
            // A copy of the account under the test's own key and
            // directory, so the configured one is left as it was.
            let (real, token) = real_account();
            let account = GmailAccountConfig {
                id: "test".into(),
                oauth: GmailOAuthConfig {
                    token_file,
                    ..real.oauth
                },
                ..real
            };
            seal::write(&key, &account.id, &token, &account.oauth.token_file).unwrap();
            (account, None)
        } else {
            let config = format!(
                "google:\n{}  users:\n    - email: alice@example.com\n      name: Alice\n  \
                 oauth_clients:\n    - client_id: uplink-test\n      client_secret: uplink-test-secret\n      \
                 redirect_uris: [\"http://127.0.0.1/\"]\n",
                history_limit
                    .map(|l| format!("  gmail_history_limit: {l}\n"))
                    .unwrap_or_default(),
            );
            let (base, child) = start_emulate(dir, "google", &config).await;
            let account = GmailAccountConfig {
                id: "test".into(),
                address: "alice@example.com".into(),
                name: None,
                identities: vec![],
                compose_format: Default::default(),
                oauth: GmailOAuthConfig {
                    client_id: "uplink-test".into(),
                    client_secret: "uplink-test-secret".into(),
                    project: "uplink-test".into(),
                    token_file,
                },
                endpoints: GoogleEndpoints {
                    auth: format!("{base}/o/oauth2/v2/auth"),
                    token: format!("{base}/oauth2/token"),
                    api: base.clone(),
                    pubsub: base.clone(),
                },
            };
            authorize(&http, &account, &key, &base).await;
            (account, Some(child))
        };
        Self {
            credentials: Credentials::new(http.clone(), oauth::grant(&account), key.clone()),
            account,
            key,
            http,
            emulate,
            delivered: Default::default(),
        }
    }

    pub fn emulated(&self) -> bool {
        self.emulate.is_some()
    }

    /// Delivers a message to the inbox, unread; returns its Gmail id.
    pub async fn deliver(&self, raw: &[u8]) -> String {
        #[derive(Deserialize)]
        struct Imported {
            id: String,
        }
        let imported: Imported = self
            .call(
                reqwest::Method::POST,
                "/messages/import",
                Some(json!({
                    "raw": URL_SAFE_NO_PAD.encode(raw),
                    "labelIds": ["INBOX", "UNREAD"],
                })),
            )
            .await
            .json()
            .await
            .unwrap();
        self.delivered.lock().unwrap().push(imported.id.clone());
        imported.id
    }

    pub async fn labels(&self, id: &str) -> Vec<String> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Minimal {
            #[serde(default)]
            label_ids: Vec<String>,
        }
        let mut labels = self
            .call(
                reqwest::Method::GET,
                &format!("/messages/{id}?format=minimal"),
                None,
            )
            .await
            .json::<Minimal>()
            .await
            .unwrap()
            .label_ids;
        labels.sort();
        labels
    }

    pub async fn modify(&self, id: &str, add: &[&str], remove: &[&str]) {
        self.call(
            reqwest::Method::POST,
            &format!("/messages/{id}/modify"),
            Some(json!({ "addLabelIds": add, "removeLabelIds": remove })),
        )
        .await;
    }

    /// Creates a user label; returns its id.
    pub async fn create_label(&self, name: &str) -> String {
        #[derive(Deserialize)]
        struct Created {
            id: String,
        }
        self.call(
            reqwest::Method::POST,
            "/labels",
            Some(json!({ "name": name })),
        )
        .await
        .json::<Created>()
        .await
        .unwrap()
        .id
    }

    pub async fn delete_label(&self, id: &str) {
        self.call(reqwest::Method::DELETE, &format!("/labels/{id}"), None)
            .await;
    }

    /// Makes `raw` a draft and sends it, as an attempt whose answer was
    /// lost would have; returns the draft's id and thread, and the id of
    /// the message sent.
    pub async fn send_as_draft(&self, raw: &[u8]) -> (String, String, String) {
        #[derive(Deserialize)]
        struct Draft {
            id: String,
            message: Sent,
        }
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Sent {
            id: String,
            thread_id: String,
        }
        let draft: Draft = self
            .call(
                reqwest::Method::POST,
                "/drafts",
                Some(json!({ "message": { "raw": URL_SAFE_NO_PAD.encode(raw) } })),
            )
            .await
            .json()
            .await
            .unwrap();
        let sent: Sent = self
            .call(
                reqwest::Method::POST,
                "/drafts/send",
                Some(json!({ "id": draft.id })),
            )
            .await
            .json()
            .await
            .unwrap();
        self.delivered.lock().unwrap().push(sent.id.clone());
        (draft.id, draft.message.thread_id, sent.id)
    }

    /// The ids of the messages of `thread` that are in Sent.
    pub async fn sent_in_thread(&self, thread: &str) -> Vec<String> {
        #[derive(Deserialize)]
        struct Thread {
            messages: Vec<Minimal>,
        }
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Minimal {
            id: String,
            #[serde(default)]
            label_ids: Vec<String>,
        }
        let thread: Thread = self
            .call(
                reqwest::Method::GET,
                &format!("/threads/{thread}?format=minimal"),
                None,
            )
            .await
            .json()
            .await
            .unwrap();
        thread
            .messages
            .into_iter()
            .filter(|m| m.label_ids.iter().any(|l| l == "SENT"))
            .map(|m| m.id)
            .collect()
    }

    /// The status of `history.list` from `start`.
    pub async fn history_status(&self, start: &str) -> reqwest::StatusCode {
        let url = format!(
            "{}/gmail/v1/users/me/history",
            self.account.endpoints.api.trim_end_matches('/')
        );
        self.http
            .get(url)
            .query(&[("startHistoryId", start)])
            .bearer_auth(self.credentials.access_token().await.unwrap())
            .send()
            .await
            .unwrap()
            .status()
    }

    /// Deletes a message permanently (emulated accounts only: uplink's
    /// scope can't).
    pub async fn delete(&self, id: &str) {
        assert!(self.emulated());
        self.call(reqwest::Method::DELETE, &format!("/messages/{id}"), None)
            .await;
    }

    /// Has `clean_up` remove message `id` too.
    pub fn clean_up_later(&self, id: String) {
        self.delivered.lock().unwrap().push(id);
    }

    /// Moves what the tests delivered to the trash, so a real account
    /// stays as it was.
    pub async fn clean_up(&self) {
        let delivered = std::mem::take(&mut *self.delivered.lock().unwrap());
        for id in delivered {
            self.call(
                reqwest::Method::POST,
                &format!("/messages/{id}/trash"),
                None,
            )
            .await;
        }
    }

    async fn call(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<serde_json::Value>,
    ) -> reqwest::Response {
        let url = format!(
            "{}/gmail/v1/users/me{path}",
            self.account.endpoints.api.trim_end_matches('/')
        );
        let mut request = self
            .http
            .request(method, &url)
            .bearer_auth(self.credentials.access_token().await.unwrap());
        if let Some(body) = body {
            request = request.json(&body);
        }
        let response = request.send().await.unwrap();
        assert!(
            response.status().is_success(),
            "{path}: {}",
            response.status()
        );
        response
    }
}

/// Starts emulate's `service`, seeded with `config`; returns its base URL.
pub async fn start_emulate(
    dir: &Path,
    service: &str,
    config: &str,
) -> (String, tokio::process::Child) {
    let emulate = std::env::var_os("UPLINK_EMULATE")
        .expect("UPLINK_EMULATE must name the emulate binary (the dev shell sets it)");
    let config_file = dir.join(format!("emulate-{service}.yaml"));
    std::fs::write(&config_file, config).unwrap();
    let ([port], _picking) = free_ports().await;
    let child = tokio::process::Command::new(emulate)
        .args(["start", "--service", service, "--port", &port.to_string()])
        .arg("--config")
        .arg(&config_file)
        .current_dir(dir)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let base = format!("http://127.0.0.1:{port}");
    let ready = format!("{base}/.well-known/openid-configuration");
    for _ in 0..300 {
        if reqwest::get(&ready)
            .await
            .is_ok_and(|r| r.status().is_success())
        {
            return (base, child);
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    panic!("emulate did not start");
}

/// `N` distinct ports free on 127.0.0.1, for a server of the test's to
/// listen on; and a lock no other test picks ports while held, to hold
/// until the server listens on them: else another test could be handed
/// them too, and connect to this test's server.
pub async fn free_ports<const N: usize>() -> ([u16; N], tokio::sync::MutexGuard<'static, ()>) {
    static PICKING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let picking = PICKING.lock().await;
    // All bound at once, to be distinct.
    let listeners: [_; N] =
        std::array::from_fn(|_| std::net::TcpListener::bind("127.0.0.1:0").unwrap());
    (listeners.map(|l| l.local_addr().unwrap().port()), picking)
}

/// Runs `uplink oauth init`'s flow, signing in on emulate's form as a
/// browser would.
async fn authorize(
    http: &reqwest::Client,
    account: &GmailAccountConfig,
    key: &MasterKey,
    base: &str,
) {
    let (url_tx, url_rx) = tokio::sync::oneshot::channel();
    let (authorized, ()) = tokio::join!(
        oauth::authorize(
            account,
            key,
            |url| url_tx.send(url.clone()).unwrap(),
            std::future::pending(),
        ),
        async { sign_in_at_emulate(http, base, url_rx.await.unwrap(), &account.address).await },
    );
    authorized.unwrap();
}

/// Signs in as `email` at emulate's Google (at `base`), where the
/// authorization `url` leads, as a browser would: the form posted, and
/// the redirect followed back to the loopback.
pub async fn sign_in_at_emulate(http: &reqwest::Client, base: &str, url: url::Url, email: &str) {
    let params: std::collections::HashMap<String, String> =
        url.query_pairs().into_owned().collect();
    let mut form: Vec<(&str, &str)> = [
        "redirect_uri",
        "scope",
        "state",
        "client_id",
        "code_challenge",
        "code_challenge_method",
    ]
    .iter()
    .map(|k| (*k, params[*k].as_str()))
    .collect();
    form.push(("email", email));
    let no_redirects = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap();
    let signed_in = no_redirects
        .post(format!("{base}/o/oauth2/v2/auth/callback"))
        .form(&form)
        .send()
        .await
        .unwrap();
    assert_eq!(signed_in.status(), 302);
    let location = signed_in.headers()["location"].to_str().unwrap().to_owned();
    assert!(location.starts_with(&params["redirect_uri"]));
    assert!(http
        .get(location)
        .send()
        .await
        .unwrap()
        .status()
        .is_success());
}

/// Random, to tell the test run's messages apart from others'.
pub fn nonce() -> String {
    let mut nonce = [0u8; 8];
    rand::fill(&mut nonce);
    nonce.iter().map(|b| format!("{b:02x}")).collect()
}

/// A message unique to the test run, findable by `tag`.
pub fn message(tag: &str, body: &str) -> Vec<u8> {
    let nonce = nonce();
    format!(
        "Message-ID: <{tag}.{nonce}@uplink.test>\r\nFrom: Tester <tester@uplink.test>\r\n\
         To: alice@example.com\r\nDate: Tue, 3 Nov 2026 10:00:00 +0000\r\n\
         Subject: {tag} {nonce}\r\n\r\n{body}\r\n"
    )
    .into_bytes()
}

/// Polls `f` until it returns `Some`.
pub async fn eventually<T, F: std::future::Future<Output = Option<T>>>(
    what: &str,
    mut f: impl FnMut() -> F,
) -> T {
    for _ in 0..400 {
        if let Some(t) = f().await {
            return t;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("timed out waiting for {what}");
}
