//! Drafts and the outbox (SPEC §6.6, §6.7, §7).
//!
//! A draft is edited by span replacements on its text fields
//! ([`Splice`]), each based on the draft's revision: an edit based on an
//! older revision than the current one is refused, and the client rebases
//! it (§7.2). Offsets and lengths count UTF-16 code units, as JavaScript
//! strings do.

use crate::{mail::MessageId, TxLogId};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// Chosen by the client creating the draft (a UUID), so that it can be
/// edited before the server has answered.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, TS)]
#[serde(transparent)]
pub struct DraftId(pub String);

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, TS)]
#[serde(transparent)]
pub struct OutboxId(pub i64);

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum DraftFormat {
    #[default]
    Html,
    Plain,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct DraftContent {
    /// The address it is sent from, as typed: one of the account's
    /// identities (SPEC §3.2), or empty for the account's own address.
    pub from: String,
    /// Address lists as typed, e.g. `Bob <bob@example.com>, carol@example.com`.
    pub to: String,
    pub cc: String,
    pub bcc: String,
    pub subject: String,
    #[serde(default)]
    pub format: DraftFormat,
    /// The body as produced by the editor, in `format`.
    pub body: String,
}

/// A file uploaded to be attached (`POST /api/blobs`, SPEC §7.4): the
/// lowercase hex SHA-256 of its content.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, TS)]
#[serde(transparent)]
pub struct BlobId(pub String);

/// The answer to `POST /api/blobs`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct UploadedBlob {
    pub blob: BlobId,
    /// In bytes.
    pub size: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, TS)]
#[serde(transparent)]
pub struct DraftAttachmentId(pub i64);

/// A file attached to a draft.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct DraftAttachment {
    pub id: DraftAttachmentId,
    pub blob: BlobId,
    /// The file name it is sent with.
    pub name: String,
    pub mime: String,
    /// In bytes.
    pub size: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct Draft {
    pub id: DraftId,
    /// The account it is sent from.
    pub account: String,
    /// Number of edits applied since creation.
    pub revision: i64,
    /// Revision of the last format change, or zero.
    #[serde(default)]
    pub format_revision: i64,
    pub content: DraftContent,
    /// In the order attached. Not part of `content`: attaching and
    /// detaching are ops of their own, and leave the revision as it is.
    pub attachments: Vec<DraftAttachment>,
    /// The message this replies to.
    pub in_reply_to: Option<MessageId>,
    /// Ms since the Unix epoch.
    pub updated_at: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum DraftField {
    From,
    To,
    Cc,
    Bcc,
    Subject,
    Body,
}

/// Replaces `delete` at `offset` of a text with `insert` (SPEC §7.2).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct Splice {
    /// In UTF-16 code units.
    pub offset: u32,
    pub delete: String,
    pub insert: String,
}

impl Splice {
    /// `text` with the splice applied, if what it deletes is at its
    /// offset.
    pub fn apply(&self, text: &str) -> Option<String> {
        let start = byte_offset(text, self.offset)?;
        let rest = text[start..].strip_prefix(self.delete.as_str())?;
        Some([&text[..start], &self.insert, rest].concat())
    }

    /// What undoes it, of the text it made.
    pub fn inverse(&self) -> Self {
        Self {
            offset: self.offset,
            delete: self.insert.clone(),
            insert: self.delete.clone(),
        }
    }
}

/// The byte offset of `units` UTF-16 code units into `text`; `None` past
/// the end or inside a surrogate pair.
fn byte_offset(text: &str, units: u32) -> Option<usize> {
    let units = units as usize;
    let mut counted = 0;
    for (i, c) in text.char_indices() {
        if counted == units {
            return Some(i);
        }
        counted += c.len_utf16();
        if counted > units {
            return None;
        }
    }
    (counted == units).then_some(text.len())
}

/// Where a mail being sent is (SPEC §6.7).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum SendState {
    /// Waiting for the send delay to pass; cancelling takes it back.
    Queued,
    /// Being handed to the provider.
    Sending,
    /// Handed over, but whether the provider took it is not known yet;
    /// `error` says why. Settled by observing the provider's sent mail.
    Unknown,
    /// Accepted by the provider; listed until its copy is synced back.
    Sent,
    /// Refused by the provider, or unbuildable; `error` says why. Needs a
    /// decision: cancelling returns the draft.
    Refused,
}

/// A mail being sent, or sent and not yet synced back, or sent though no
/// longer wanted (needing a decision).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct OutboxItem {
    pub id: OutboxId,
    pub account: String,
    pub draft: Draft,
    pub state: SendState,
    /// Whether it is to be sent: `false` once cancelled while it could no
    /// longer be taken back for sure. Sent, it needs a decision: keeping
    /// it sent.
    pub wanted: bool,
    pub error: Option<String>,
    /// When it is sent, ms since the Unix epoch.
    pub not_before: i64,
}

/// What of an account is not yet reconciled with its provider (SPEC §6.6).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct AccountOutbox {
    pub account: String,
    /// Why its changes are not reaching the provider, while they are not.
    pub failing: Option<Failing>,
    pub pending: Pending,
}

/// What is pending, by the kind of account.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum Pending {
    Mail {
        /// Label changes pending, by the op that made them, newest first.
        changes: Vec<PendingChanges>,
        /// Mail being sent, sent and not yet synced back, or sent though
        /// cancelled.
        sends: Vec<OutboxItem>,
    },
    Matrix {
        /// Messages being sent, sent and not yet synced back, or sent
        /// though cancelled.
        sends: Vec<crate::matrix::MatrixSend>,
        /// Rooms being joined or left, by the op that asked, newest first.
        memberships: Vec<crate::matrix::PendingMembership>,
        /// Spaces being reordered, by the op that asked, newest first.
        space_orders: Vec<crate::matrix::PendingSpaceOrders>,
        /// Rooms being tagged or untagged, by the op that asked, newest
        /// first.
        room_tags: Vec<crate::matrix::PendingRoomTags>,
        /// Events being pinned or unpinned, by the op that asked, newest
        /// first.
        pins: Vec<crate::matrix::PendingPins>,
        /// Threads being followed or unfollowed, by the op that asked,
        /// newest first.
        follows: Vec<crate::matrix::PendingFollows>,
        /// Rooms read past their latest read receipt.
        receipts: Vec<crate::matrix::RoomId>,
    },
    Calendar {
        /// Meeting requests being answered, newest first.
        responses: Vec<crate::calendar::PendingResponse>,
        /// Events being created, changed or deleted, newest first.
        changes: Vec<crate::calendar::PendingEventChange>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct Failing {
    pub error: String,
    /// Ms since the Unix epoch.
    pub since: i64,
}

/// The label changes of one op not yet in effect at the provider.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct PendingChanges {
    /// The op, with what it did and when; `None` for changes made before
    /// ops were recorded with them.
    pub op: Option<PendingOp>,
    /// The messages with changes still to push.
    pub entries: u32,
    /// Of those, the ones the provider refused, by its reason.
    pub refused: Vec<Refusal>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct PendingOp {
    pub id: TxLogId,
    pub description: String,
    /// Ms since the Unix epoch.
    pub ts: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct Refusal {
    pub reason: String,
    pub entries: u32,
}

// ── events ────────────────────────────────────────────────────────────────

/// A draft's `field` changed by `splice`, making its revision `revision`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct DraftEdited {
    pub draft: DraftId,
    pub revision: i64,
    pub field: DraftField,
    pub splice: Splice,
}

/// A draft's format and body changed together.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct DraftFormatChanged {
    pub draft: DraftId,
    pub revision: i64,
    pub format: DraftFormat,
    pub body: String,
}

/// Drafts were created or deleted.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct DraftsChanged {
    pub drafts: Vec<DraftId>,
}

/// Something not yet reconciled in these accounts was added, changed
/// state or went (SPEC §6.6).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct OutboxChanged {
    pub accounts: Vec<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splices_count_utf16_units() {
        let text = "a😀b";
        assert_eq!(byte_offset(text, 0), Some(0));
        assert_eq!(byte_offset(text, 1), Some(1));
        assert_eq!(byte_offset(text, 2), None, "inside the surrogate pair");
        assert_eq!(byte_offset(text, 3), Some(5));
        assert_eq!(byte_offset(text, 4), Some(6));
        assert_eq!(byte_offset(text, 5), None);
        let s = |offset, delete: &str, insert: &str| Splice {
            offset,
            delete: delete.into(),
            insert: insert.into(),
        };
        assert_eq!(s(3, "b", "c").apply(text).as_deref(), Some("a😀c"));
        assert_eq!(s(1, "😀", "").apply(text).as_deref(), Some("ab"));
        assert_eq!(s(4, "", "!").apply(text).as_deref(), Some("a😀b!"));
        assert_eq!(s(1, "b", "").apply(text), None);
        assert_eq!(
            s(3, "b", "c").inverse().apply("a😀c").as_deref(),
            Some(text)
        );
    }
}
