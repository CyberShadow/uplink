//! Without `server.tls`, uplink serves plain HTTP, for a reverse proxy in
//! front that terminates TLS (SPEC §13.6).

mod common;

use common::{http, login, session_cookie, set_cookie, start_server};
use uplink_tx_log::Registry;

/// The status line of a GET of `/`, with `cookie` if given.
async fn get(addr: std::net::SocketAddr, cookie: Option<&str>) -> String {
    let cookie = cookie.map_or(String::new(), |c| format!("Cookie: {c}\r\n"));
    let response = http(
        addr,
        false,
        &format!("GET / HTTP/1.1\r\nHost: localhost\r\n{cookie}Connection: close\r\n\r\n"),
    )
    .await;
    response.lines().next().unwrap().to_owned()
}

#[tokio::test]
async fn serves_plain_http_without_tls() {
    let dir = tempfile::tempdir().unwrap();
    let config_path = dir.path().join("uplink.yaml");
    std::fs::write(
        &config_path,
        "server:\n  bind: \"127.0.0.1:0\"\n  password_bcrypt: \"$2b$04$G1zE/xiQeRXdPalTbG/Quu55uU6n5a9ICljrYbTpceT/qklM.0yay\"\ndata_dir: data\n",
    )
    .unwrap();
    let (addr, _) = start_server(&config_path, Registry::new()).await;
    assert_eq!(get(addr, None).await, "HTTP/1.1 303 See Other");
    let response = login(addr, false).await;
    // The cookie is sent back in the clear too.
    assert!(!set_cookie(&response).contains("Secure"), "{response}");
    assert_eq!(
        get(addr, Some(&session_cookie(&response))).await,
        "HTTP/1.1 200 OK"
    );
    // The data directory is the config file's.
    assert!(dir.path().join("data/db/sessions.sqlite").is_file());
}
