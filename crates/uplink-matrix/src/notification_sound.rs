//! Element's per-room notification sound (SPEC §9.5). No spec or MSC
//! defines it. Cinny, Nheko and Element X ignore it. Uplink only reads
//! the room setting, which Element writes in its room settings. Element
//! never writes the account-level setting.

use anyhow::Result;
use serde_json::Value;
use uplink_protocol::matrix::RoomId;
use uplink_storage::rusqlite::{params, Connection, OptionalExtension, Transaction};

pub const EVENT_TYPE: &str = "im.vector.web.settings";

pub fn parse(content: &Value) -> Option<String> {
    content["notificationSound"]["url"]
        .as_str()
        .filter(|u| u.starts_with("mxc://"))
        .map(str::to_owned)
}

pub(crate) fn observe(tx: &Transaction<'_>, room: RoomId, sound: Option<&str>) -> Result<bool> {
    let changed = tx.execute(
        "UPDATE matrix_room SET sound = ?2 WHERE id = ?1 AND sound IS NOT ?2",
        params![room.0, sound],
    )?;
    Ok(changed > 0)
}

/// The room's account and current sound, if the room exists.
pub fn of_room(conn: &Connection, room: RoomId) -> Result<Option<(String, Option<String>)>> {
    Ok(conn
        .query_row(
            "SELECT account_id, sound FROM matrix_room WHERE id = ?1",
            [room.0],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?)
}
