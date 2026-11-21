//! Read-only queries over mailbox state, on a reader connection. Each runs
//! in one read transaction and reports the log position it reflects.

use anyhow::{Context, Result};
use std::collections::HashMap;
use uplink_protocol::{
    compose::Failing,
    mail::{
        Conversation, Entry, EntryId, Identity, Label, LabelId, ListPosition, ListScope,
        ListingProgress, MailProvider, Member, MessageId, Sender,
    },
    TxLogId,
};
use uplink_query::{fts_phrase, Fields, Invalid, Kind, Query, Term};
use uplink_storage::rusqlite::{params, Connection, OptionalExtension, Row, Transaction};
use uplink_tx_log::as_of;

/// A configured mail account.
#[derive(Debug, Clone)]
pub struct ConfiguredAccount {
    pub id: String,
    pub address: String,
    /// `address`'s first (SPEC §3.2).
    pub identities: Vec<Identity>,
    pub provider: MailProvider,
}

pub fn accounts(
    conn: &mut Connection,
    configured: &[ConfiguredAccount],
) -> Result<(TxLogId, Vec<uplink_protocol::mail::Account>)> {
    let tx = conn.transaction()?;
    let as_of = as_of(&tx)?;
    let mut accounts = vec![];
    for account in configured {
        let (synced, total, watch_error, watch_failing_since): (
            bool,
            Option<u32>,
            Option<String>,
            Option<i64>,
        ) = tx
            .query_row(
                "SELECT synced, listing_total, watch_error, watch_failing_since
                 FROM account WHERE id = ?1",
                [&account.id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .optional()?
            .unwrap_or((false, None, None, None));
        let watch_failing = match (watch_error, watch_failing_since) {
            (Some(error), Some(since)) => Some(Failing { error, since }),
            (None, None) => None,
            other => anyhow::bail!("account {} is recorded as {other:?}", account.id),
        };
        let listing = match total {
            Some(total) => Some(ListingProgress {
                stored: tx.query_row(
                    "SELECT count(*) FROM mail_entry WHERE account_id = ?1",
                    [&account.id],
                    |r| r.get(0),
                )?,
                total,
            }),
            None => None,
        };
        // Kept as entries change (SPEC §4).
        let labels = tx
            .prepare(
                "SELECT id, external_id, name, system, kind,
                        conversations, unread_conversations
                 FROM label
                 WHERE account_id = ?1
                 ORDER BY NOT system, name",
            )?
            .query_map([&account.id], |r| {
                Ok(Label {
                    id: LabelId(r.get(0)?),
                    external_id: r.get(1)?,
                    name: r.get(2)?,
                    system: r.get(3)?,
                    kind: crate::mailbox::kind_at(r, 4)?,
                    total: r.get(5)?,
                    unread: r.get(6)?,
                })
            })?
            .collect::<Result<_, _>>()?;
        accounts.push(uplink_protocol::mail::Account {
            id: account.id.clone(),
            address: account.address.clone(),
            identities: account.identities.clone(),
            provider: account.provider,
            synced,
            listing,
            watch_failing,
            labels,
        });
    }
    Ok((as_of, accounts))
}

const ENTRY_COLUMNS: &str = "e.id, e.account_id, e.message, e.thread_id, e.received_at,
                             m.subject, m.from_addr, m.from_name, m.snippet,
                             m.has_attachments";

/// A page of conversations, newest first.
pub struct Page {
    pub conversations: Vec<Conversation>,
    pub next: Option<ListPosition>,
    pub scope: ListScope,
}

/// Why a query lists nothing: it names what does not exist.
#[derive(Debug)]
pub enum ListError {
    Invalid(Invalid),
    Internal(anyhow::Error),
}

impl From<anyhow::Error> for ListError {
    fn from(e: anyhow::Error) -> Self {
        Self::Internal(e)
    }
}

impl From<uplink_storage::rusqlite::Error> for ListError {
    fn from(e: uplink_storage::rusqlite::Error) -> Self {
        Self::Internal(e.into())
    }
}

/// Below this many candidates, a page is found by sorting them all; above,
/// by walking entries newest first (by an index) until the page is full,
/// which many candidates make quick. Candidates are the entries that meet
/// the whole condition, found by the conjunct of an index met by fewest:
/// two labels of many entries each may have few in common, which walking
/// would look through the whole mailbox for. Either way a page costs
/// about this many rows at most, or the fewest's, however large the
/// mailbox.
const SORT_AT_MOST: i64 = 2000;

/// A query as SQL is made of: a condition on an entry, with the parts
/// a page can be found by kept apart.
enum Condition {
    And(Vec<Condition>),
    Or(Vec<Condition>),
    Not(Box<Condition>),
    /// Its message matches the FTS5 expression.
    Fts(String),
    /// It has one of the labels.
    Label(Vec<LabelId>),
    /// It is the account's.
    Account(String),
    /// It is of the conversation of one of these entries.
    Conversations(Vec<i64>),
    /// Any other: SQL over the entry alias it is given.
    Sql(Box<dyn Fn(&str) -> String>),
    /// Of every entry, or none: as a term mail lacks (`is:room`) is false.
    Const(bool),
    /// `has:(…)`: an entry of its conversation in this scope meets it.
    Has(Box<Condition>, ListScope),
}

impl Condition {
    /// All of `all`, constants folded away, and those of an `And` among
    /// them: each a conjunct a page may be found by (`newest`), not one
    /// within another.
    fn and(all: Vec<Condition>) -> Condition {
        let mut kept = vec![];
        for c in all {
            match c {
                Condition::Const(true) => {}
                Condition::Const(false) => return Condition::Const(false),
                Condition::And(all) => kept.extend(all),
                c => kept.push(c),
            }
        }
        match kept.len() {
            0 => Condition::Const(true),
            1 => kept.pop().unwrap(),
            _ => Condition::And(kept),
        }
    }

    /// Any of `any`, constants folded away.
    fn or(any: Vec<Condition>) -> Condition {
        let mut kept = vec![];
        for c in any {
            match c {
                Condition::Const(false) => {}
                Condition::Const(true) => return Condition::Const(true),
                c => kept.push(c),
            }
        }
        match kept.len() {
            0 => Condition::Const(false),
            1 => kept.pop().unwrap(),
            _ => Condition::Or(kept),
        }
    }

    fn not(c: Condition) -> Condition {
        match c {
            Condition::Const(b) => Condition::Const(!b),
            c => Condition::Not(Box::new(c)),
        }
    }

    /// SQL: whether entry `x` meets it.
    fn sql(&self, x: &str) -> String {
        let join = |all: &[Condition], with: &str, empty: &str| match all {
            [] => empty.to_owned(),
            _ => all
                .iter()
                .map(|c| format!("({})", c.sql(x)))
                .collect::<Vec<_>>()
                .join(with),
        };
        match self {
            Condition::And(all) => join(all, " AND ", "1"),
            Condition::Or(any) => join(any, " OR ", "0"),
            Condition::Not(c) => format!("NOT ({})", c.sql(x)),
            Condition::Fts(fts) => format!(
                "{x}.message IN (SELECT rowid FROM message_fts WHERE message_fts MATCH {})",
                literal(fts)
            ),
            // A look-up, where it is: not `EXISTS`, which SQLite makes a
            // join, and so checks after a costlier condition of the entry
            // alone (`-has:(…)` of each, where this would rule out most).
            Condition::Label(labels) => format!(
                "(SELECT 1 FROM entry_label ml
                  WHERE ml.entry = {x}.id AND ml.label IN ({}) AND ml.desired LIMIT 1) IS NOT NULL",
                ids(labels)
            ),
            Condition::Account(account) => format!("{x}.account_id = {}", literal(account)),
            Condition::Conversations(entries) => {
                format!("{x}.id IN ({})", of_conversations(entries))
            }
            Condition::Sql(sql) => sql(x),
            Condition::Const(true) => "1".into(),
            Condition::Const(false) => "0".into(),
            // Of the thread, by its index; or, of none, of the entry.
            Condition::Has(condition, scope) => {
                let h = format!("{x}h");
                format!(
                    "CASE WHEN {x}.thread_id IS NULL THEN {scope_x} AND ({matches_x})
                     ELSE EXISTS (SELECT 1 FROM mail_entry {h}
                                  WHERE {h}.account_id = {x}.account_id
                                    AND {h}.thread_id = {x}.thread_id
                                    AND {scope_h} AND ({matches_h}))
                     END",
                    scope_x = in_scope(scope, x),
                    matches_x = condition.sql(x),
                    scope_h = in_scope(scope, &h),
                    matches_h = condition.sql(&h),
                )
            }
        }
    }

    /// Whether it holds a `has:(…)`, which looks through a thread.
    fn looks_through_threads(&self) -> bool {
        match self {
            Condition::Has(..) => true,
            Condition::Not(c) => c.looks_through_threads(),
            Condition::And(all) | Condition::Or(all) => {
                all.iter().any(Condition::looks_through_threads)
            }
            _ => false,
        }
    }

    /// Whether it is the same of every entry of a conversation: of the
    /// conversation, as `has:(…)` and the account are.
    fn of_conversation(&self) -> bool {
        match self {
            Condition::Has(..)
            | Condition::Conversations(_)
            | Condition::Account(_)
            | Condition::Const(_) => true,
            Condition::Not(c) => c.of_conversation(),
            Condition::And(all) | Condition::Or(all) => all.iter().all(Condition::of_conversation),
            Condition::Fts(_) | Condition::Label(_) | Condition::Sql(_) => false,
        }
    }
}

/// SQL: the entries of the conversations of `entries`.
fn of_conversations(entries: &[i64]) -> String {
    let entries = entries
        .iter()
        .map(i64::to_string)
        .collect::<Vec<_>>()
        .join(", ");
    format!(
        "SELECT m.id FROM mail_entry t
         JOIN mail_entry m ON m.account_id = t.account_id
                          AND (m.id = t.id OR m.thread_id = t.thread_id)
         WHERE t.id IN ({entries})"
    )
}

/// A string as an SQL literal.
fn literal(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}

fn ids(labels: &[LabelId]) -> String {
    labels
        .iter()
        .map(|l| l.0.to_string())
        .collect::<Vec<_>>()
        .join(", ")
}

/// SQL: whether entry `x` is in `scope`.
fn in_scope(scope: &ListScope, x: &str) -> String {
    let with = |labels: &[LabelId]| {
        format!(
            "EXISTS (SELECT 1 FROM entry_label sl
                         WHERE sl.entry = {x}.id AND sl.label IN ({}) AND sl.desired)",
            ids(labels)
        )
    };
    match scope {
        ListScope::Within { labels } => with(labels),
        ListScope::Except { labels } if labels.is_empty() => "1".into(),
        ListScope::Except { labels } => format!("NOT {}", with(labels)),
    }
}

/// What a label or account no mail account has makes of a query.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Unknown {
    /// An error, as in a list of mail: a misspelt name lists nothing.
    Refuse,
    /// A term false of mail: of a query of other kinds too, whose names
    /// were checked against all of them (a room's tag, a Matrix account).
    False,
}

/// A query made SQL, with the names it holds resolved.
struct Compiler<'a> {
    tx: &'a Transaction<'a>,
    accounts: &'a [ConfiguredAccount],
    unknown: Unknown,
    /// Trash's and Spam's labels the query names, but not to exclude them.
    hiding: Vec<LabelId>,
    /// Whether it names `in:anywhere`, but not to exclude it.
    anywhere: bool,
}

impl Compiler<'_> {
    fn condition(&mut self, query: &Query, positive: bool) -> Result<Condition, ListError> {
        if let Some(fts) = fts(query) {
            return Ok(Condition::Fts(fts));
        }
        Ok(match query {
            // Its text, in one FTS5 expression, is one index lookup.
            Query::And(all) => {
                let (text, rest) = fts_and(all);
                let mut conditions: Vec<Condition> = text.into_iter().map(Condition::Fts).collect();
                for q in rest {
                    conditions.push(self.condition(q, positive)?);
                }
                Condition::and(conditions)
            }
            Query::Or(any) => Condition::or(
                any.iter()
                    .map(|q| self.condition(q, positive))
                    .collect::<Result<_, _>>()?,
            ),
            Query::Not(q) => Condition::not(self.condition(q, !positive)?),
            Query::Term(term) => self.term(term, positive)?,
        })
    }

    fn term(&mut self, term: &Term, positive: bool) -> Result<Condition, ListError> {
        let sql = |f: Box<dyn Fn(&str) -> String>| Ok(Condition::Sql(f));
        match term {
            Term::Text { .. } => unreachable!("text is FTS"),
            Term::Me(fields) => {
                let accounts: Vec<(String, Vec<Identity>)> = self
                    .accounts
                    .iter()
                    .map(|a| (literal(&a.id), a.identities.clone()))
                    .collect();
                let field = *fields;
                sql(Box::new(move |x| {
                    let of = |identities: &[Identity]| match field {
                        Fields::From => mine(identities, "mm.from_addr"),
                        Fields::To => {
                            format!("{} OR {}", among("to", identities), among("cc", identities))
                        }
                        Fields::Cc => among("cc", identities),
                        Fields::Subject | Fields::Body => unreachable!("no me: in {field:?}"),
                    };
                    let accounts: Vec<String> = accounts
                        .iter()
                        .map(|(id, identities)| {
                            format!("({x}.account_id = {id} AND ({}))", of(identities))
                        })
                        .collect();
                    match accounts.is_empty() {
                        true => "0".into(),
                        false => format!(
                            "EXISTS (SELECT 1 FROM message mm WHERE mm.id = {x}.message AND ({}))",
                            accounts.join(" OR ")
                        ),
                    }
                }))
            }
            Term::Label(name) => self.label(name, positive),
            Term::Unread => self.label("UNREAD", positive),
            // Of the conversation: an entry of its thread (or, of none,
            // itself) meets the query, in that query's own scope.
            Term::Has(query) => {
                let (condition, scope) = compile(self.tx, self.accounts, query, self.unknown)?;
                Ok(match condition {
                    Condition::Const(false) => Condition::Const(false),
                    condition => Condition::Has(Box::new(condition), scope),
                })
            }
            Term::Kind(kind) => Ok(Condition::Const(*kind == Kind::Mail)),
            // Of other kinds.
            Term::New
            | Term::Mention
            | Term::Notifying
            | Term::Followed
            | Term::Direct
            | Term::Invited
            | Term::Space(_)
            | Term::Due(_)
            | Term::Overdue
            | Term::HasDue
            | Term::Done => Ok(Condition::Const(false)),
            // Of no entries, of no conversation.
            Term::Among(among) => Ok(match among.entries.is_empty() {
                true => Condition::Const(false),
                false => Condition::Conversations(among.entries.clone()),
            }),
            Term::Anywhere => {
                self.anywhere |= positive;
                sql(Box::new(|_| "1".into()))
            }
            Term::Account(account) => {
                let configured = self
                    .accounts
                    .iter()
                    .find(|a| a.id == *account || a.address.eq_ignore_ascii_case(account));
                match (configured, self.unknown) {
                    (Some(configured), _) => Ok(Condition::Account(configured.id.clone())),
                    (None, Unknown::Refuse) => {
                        Err(ListError::Invalid(Invalid(format!("no account {account}"))))
                    }
                    (None, Unknown::False) => Ok(Condition::Const(false)),
                }
            }
            Term::HasAttachment => sql(Box::new(|x| {
                format!(
                    "EXISTS (SELECT 1 FROM message mm
                             WHERE mm.id = {x}.message AND mm.has_attachments)"
                )
            })),
            &Term::After(at) => sql(Box::new(move |x| format!("{x}.received_at >= {at}"))),
            &Term::Before(at) => sql(Box::new(move |x| format!("{x}.received_at < {at}"))),
            &Term::Larger(bytes) => sql(Box::new(move |x| format!("{} > {bytes}", size(x)))),
            &Term::Smaller(bytes) => sql(Box::new(move |x| format!("{} < {bytes}", size(x)))),
            Term::MessageId(id) => {
                let id = literal(id);
                sql(Box::new(move |x| {
                    format!("{x}.message IN (SELECT id FROM message WHERE message_id = {id})")
                }))
            }
        }
    }
}

impl Compiler<'_> {
    /// Entries with a label by this name, in any account.
    fn label(&mut self, name: &str, positive: bool) -> Result<Condition, ListError> {
        let labels: Vec<(LabelId, bool)> = self
            .tx
            .prepare(
                "SELECT id, external_id IN ('TRASH', 'SPAM') FROM label
                 WHERE name = ?1 COLLATE NOCASE ORDER BY id",
            )?
            .query_map([name], |r| Ok((LabelId(r.get(0)?), r.get(1)?)))?
            .collect::<Result<_, _>>()?;
        if labels.is_empty() {
            return match self.unknown {
                Unknown::Refuse => Err(ListError::Invalid(Invalid(format!("no label {name}")))),
                Unknown::False => Ok(Condition::Const(false)),
            };
        }
        if positive {
            self.hiding
                .extend(labels.iter().filter(|(_, hiding)| *hiding).map(|(l, _)| *l));
        }
        Ok(Condition::Label(
            labels.into_iter().map(|(l, _)| l).collect(),
        ))
    }
}

/// SQL: whether an address of message `mm`'s `field` (`to`, `cc`) is of
/// `identities`.
fn among(field: &str, identities: &[Identity]) -> String {
    format!(
        "EXISTS (SELECT 1 FROM json_each(mm.{field}_addrs) WHERE {})",
        mine(identities, "value")
    )
}

/// SQL: whether the address `value` is of `identities` (as
/// [`crate::identity::of`] has it): one of them, or at a domain of one.
fn mine(identities: &[Identity], value: &str) -> String {
    identities
        .iter()
        .map(|identity| match identity {
            Identity::Address { address, .. } => {
                format!("{value} = {} COLLATE NOCASE", literal(address))
            }
            Identity::Domain { domain, .. } => format!(
                "substr({value}, instr({value}, '@') + 1) = {} COLLATE NOCASE",
                literal(domain)
            ),
        })
        .collect::<Vec<_>>()
        .join(" OR ")
}

/// SQL: the size of entry `x`'s copy of its message.
fn size(x: &str) -> String {
    format!("(SELECT size_bytes FROM message_variant WHERE sha256 = {x}.variant)")
}

/// Of terms that must all match, the text as one FTS5 expression, and
/// the rest. Text a term must lack is left out of it (FTS5's NOT is
/// binary) unless there is text it must have.
fn fts_and(all: &[Query]) -> (Option<String>, Vec<&Query>) {
    let mut have = vec![];
    let mut lack = vec![];
    let mut rest = vec![];
    for q in all {
        match (fts(q), q) {
            (Some(f), _) => have.push(format!("({f})")),
            (None, Query::Not(n)) if fts(n).is_some() => lack.push((q, fts(n).unwrap())),
            (None, _) => rest.push(q),
        }
    }
    if have.is_empty() {
        rest.extend(lack.into_iter().map(|(q, _)| q));
        return (None, rest);
    }
    let mut text = format!("({})", have.join(" AND "));
    for (_, f) in lack {
        text = format!("{text} NOT ({f})");
    }
    (Some(text), rest)
}

/// The query as one FTS5 expression, if it is of text alone.
fn fts(query: &Query) -> Option<String> {
    match query {
        Query::And(queries) => match fts_and(queries) {
            (text, rest) if rest.is_empty() => text,
            _ => None,
        },
        Query::Or(queries) => {
            let parts = queries
                .iter()
                .map(|q| fts(q).map(|f| format!("({f})")))
                .collect::<Option<Vec<_>>>()?;
            (!parts.is_empty()).then(|| parts.join(" OR "))
        }
        Query::Not(_) => None,
        Query::Term(Term::Text {
            fields,
            text,
            exact,
        }) => {
            let columns = match fields {
                None => "",
                Some(Fields::From) => "{from_addr from_name} : ",
                Some(Fields::To) => "{to_addrs cc_addrs} : ",
                Some(Fields::Cc) => "{cc_addrs} : ",
                Some(Fields::Subject) => "{subject} : ",
                Some(Fields::Body) => "{body_text} : ",
            };
            Some(format!("{columns}{}", fts_phrase(text, *exact)))
        }
        Query::Term(_) => None,
    }
}

/// Whether a mail label is by this name, ignoring case.
pub fn label_known(tx: &Transaction, name: &str) -> Result<bool> {
    Ok(tx
        .query_row(
            "SELECT 1 FROM label WHERE name = ?1 COLLATE NOCASE",
            [name],
            |_| Ok(()),
        )
        .optional()?
        .is_some())
}

/// The conversations `query` lists, newest first, after `after`: up to
/// `limit`, and where the next page is, if there are more.
pub fn conversations(
    tx: &Transaction,
    accounts: &[ConfiguredAccount],
    query: &Query,
    unknown: Unknown,
    after: Option<ListPosition>,
    limit: u32,
) -> Result<Page, ListError> {
    let (condition, scope) = compile(tx, accounts, query, unknown)?;
    let mut conversations = match condition {
        // Of none, as a query of other kinds is: nothing to look for.
        Condition::Const(false) => vec![],
        // One too many, to know if there are more.
        condition => page(tx, &scope, condition, after, limit + 1)?,
    };
    let more = conversations.len() > limit as usize;
    conversations.truncate(limit as usize);
    let next = more.then(|| {
        let last = &conversations
            .last()
            .expect("a full page is not empty")
            .latest;
        ListPosition {
            received_at: last.received_at,
            entry: last.id,
        }
    });
    Ok(Page {
        conversations,
        next,
        scope,
    })
}

/// How many conversations `query` lists.
pub fn count(
    tx: &Transaction,
    accounts: &[ConfiguredAccount],
    query: &Query,
    unknown: Unknown,
) -> Result<u64, ListError> {
    let (condition, scope) = compile(tx, accounts, query, unknown)?;
    if matches!(condition, Condition::Const(false)) {
        return Ok(0);
    }
    let Newest {
        from, condition, ..
    } = newest(tx, &scope, condition)?;
    let count: i64 = tx.query_row(
        &format!("SELECT count(*) FROM {from} WHERE {condition}"),
        [],
        |r| r.get(0),
    )?;
    Ok(count as u64)
}

/// A conversation `query` lists, where it is, as the nav links to it
/// (SPEC §12.14): its account, and the labels of its entries (in scope).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Placed {
    /// As `Item::key` has it.
    pub key: String,
    pub account: String,
    pub labels: Vec<LabelId>,
}

/// When each place was last seen (SPEC §12.15), by its key (`home`,
/// `account:<id>`, `label:<id>`): the latest entry stored then.
pub type Seen = HashMap<String, i64>;

/// The conversations `query` lists, where each is. If `unseen`, only
/// those whose latest entry came after each of their places was last
/// seen, as it has them (of Home, their account's All Mail and their
/// labels), and is news: reached the provider after uplink began to sync
/// its account (`account.news_since`), not stored by a listing however
/// late.
pub fn placed(
    tx: &Transaction,
    accounts: &[ConfiguredAccount],
    query: &Query,
    unknown: Unknown,
    unseen: Option<&Seen>,
) -> Result<Vec<Placed>, ListError> {
    let (condition, scope) = compile(tx, accounts, query, unknown)?;
    if matches!(condition, Condition::Const(false)) {
        return Ok(vec![]);
    }
    // Not walked newest first: the unseen are found by their ids.
    let Newest {
        from, condition, ..
    } = newest(tx, &scope, condition)?;
    // Home holds every conversation of its buckets, so those it showed
    // are seen: the unseen are only those after (and the rest is not
    // walked, which may be most of the mailbox).
    let (after, unseen, seen) = match unseen {
        None => (0, "1".to_owned(), Seen::new()),
        Some(seen) => (
            seen.get("home").copied().unwrap_or(0),
            // News, after their account's All Mail and each of their
            // labels.
            "n.received_at >= (SELECT a.news_since FROM account a WHERE a.id = n.account_id)
             AND n.id > max(
               coalesce((SELECT s.mail FROM seen_mail s WHERE s.place = 'account:' || n.account_id), 0),
               coalesce((SELECT ls.mark FROM label_seen ls WHERE ls.conversation = n.id), 0))"
                .to_owned(),
            seen.clone(),
        ),
    };
    // The conversations once, by their newest entries; their entries by
    // their thread (by its index); and their labels, by their entries.
    // Joined in that order (`CROSS JOIN`): the planner, not knowing how
    // few the newest are, would rather go through every entry's thread
    // and every label's entries.
    let mut stmt = tx.prepare(&format!(
        "WITH seen_mail (place, mail) AS (SELECT key, value FROM json_each(?1)),
         newest AS MATERIALIZED (
           SELECT e.id, e.account_id, e.thread_id, e.received_at FROM {from}
           WHERE e.id > {after} AND ({condition})),
         members (conversation, entry) AS (
           SELECT id, id FROM newest WHERE thread_id IS NULL
           UNION ALL
           SELECT n.id, m.id FROM newest n
           CROSS JOIN mail_entry m ON m.account_id = n.account_id AND m.thread_id = n.thread_id
           WHERE {scope}),
         labelled AS MATERIALIZED (
           SELECT DISTINCT mb.conversation, el.label FROM members mb
           CROSS JOIN entry_label el ON el.entry = mb.entry AND el.desired),
         label_seen AS MATERIALIZED (
           SELECT l.conversation, max(s.mail) AS mark FROM labelled l
           JOIN seen_mail s ON s.place = 'label:' || l.label
           GROUP BY l.conversation),
         counted AS MATERIALIZED (
           SELECT n.id, n.account_id, n.thread_id FROM newest n WHERE {unseen})
         SELECT c.id, c.account_id, c.thread_id, l.label FROM counted c
         LEFT JOIN labelled l ON l.conversation = c.id
         ORDER BY c.id, l.label",
        scope = in_scope(&scope, "m"),
    ))?;
    let mut rows =
        stmt.query([serde_json::to_string(&seen).expect("a map of numbers serializes")])?;
    let mut placed: Vec<Placed> = vec![];
    let mut last = None;
    while let Some(row) = rows.next()? {
        let id: i64 = row.get(0)?;
        if last != Some(id) {
            let account: String = row.get(1)?;
            let key = match row.get::<_, Option<String>>(2)? {
                Some(thread) => format!("{account}/{thread}"),
                None => format!("#{id}"),
            };
            placed.push(Placed {
                key,
                account,
                labels: vec![],
            });
            last = Some(id);
        }
        if let Some(label) = row.get::<_, Option<i64>>(3)? {
            placed
                .last_mut()
                .expect("pushed")
                .labels
                .push(LabelId(label));
        }
    }
    Ok(placed)
}

/// The entries `query` matches, each as it matches it within its
/// conversation (`has:(…)` of it), that are unseen (SPEC §12.15): news,
/// and stored after each place of its conversation was last seen, as
/// `seen` has them (Home, its account's All Mail, its conversation's
/// labels). The newest first, up to `limit`, each with its
/// conversation's key (`Item::key`'s).
pub fn unseen(
    tx: &Transaction,
    accounts: &[ConfiguredAccount],
    query: &Query,
    unknown: Unknown,
    seen: &Seen,
    limit: u32,
) -> Result<Vec<(String, Entry)>, ListError> {
    let (condition, scope) = compile(tx, accounts, query, unknown)?;
    if matches!(condition, Condition::Const(false)) {
        return Ok(vec![]);
    }
    // Home holds them all: those after it only, by the key (`NOT
    // INDEXED`: not walked newest first through the whole mailbox to find
    // the few after it).
    let home = seen.get("home").copied().unwrap_or(0);
    let mut stmt = tx.prepare(&format!(
        "WITH seen_mail (place, mail) AS (SELECT key, value FROM json_each(?1))
         SELECT {ENTRY_COLUMNS} FROM mail_entry e NOT INDEXED JOIN message m ON m.id = e.message
         WHERE e.id > ?2 AND {scope_e} AND ({condition_e})
           AND e.received_at >= (SELECT a.news_since FROM account a WHERE a.id = e.account_id)
           AND e.id > coalesce(
             (SELECT s.mail FROM seen_mail s WHERE s.place = 'account:' || e.account_id), 0)
           AND NOT EXISTS (
             SELECT 1 FROM mail_entry c
             JOIN entry_label el ON el.entry = c.id AND el.desired
             JOIN seen_mail s ON s.place = 'label:' || el.label
             WHERE (c.id = e.id OR (c.account_id = e.account_id AND c.thread_id = e.thread_id))
               AND {scope_c} AND s.mail >= e.id)
         ORDER BY e.received_at DESC, e.id DESC
         LIMIT ?3",
        scope_e = in_scope(&scope, "e"),
        condition_e = condition.sql("e"),
        scope_c = in_scope(&scope, "c"),
    ))?;
    let entries = stmt
        .query_map(
            params![
                serde_json::to_string(seen).expect("a map of numbers serializes"),
                home,
                limit
            ],
            entry_row,
        )?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(with_labels(tx, entries)?
        .into_iter()
        .map(|entry| {
            let key = match &entry.thread_id {
                Some(thread) => format!("{}/{thread}", entry.account),
                None => format!("#{}", entry.id.0),
            };
            (key, entry)
        })
        .collect())
}

/// The keys (as `Item::key` has them) of the conversations of these
/// entries, of those stored.
pub fn conversation_keys(tx: &Transaction, entries: &[EntryId]) -> Result<Vec<String>> {
    let ids: Vec<i64> = entries.iter().map(|e| e.0).collect();
    let keys = tx
        .prepare(
            "SELECT DISTINCT CASE WHEN thread_id IS NULL THEN '#' || id
                                  ELSE account_id || '/' || thread_id END
             FROM mail_entry WHERE id IN (SELECT value FROM json_each(?1))",
        )?
        .query_map([serde_json::to_string(&ids)?], |r| r.get(0))?
        .collect::<Result<_, _>>()?;
    Ok(keys)
}

/// The entries of every conversation `query` lists, in its scope, each
/// conversation's oldest first.
pub fn matching(
    tx: &Transaction,
    accounts: &[ConfiguredAccount],
    query: &Query,
    unknown: Unknown,
) -> Result<Vec<Vec<EntryId>>, ListError> {
    let (condition, scope) = compile(tx, accounts, query, unknown)?;
    if matches!(condition, Condition::Const(false)) {
        return Ok(vec![]);
    }
    let Newest {
        from, condition, ..
    } = newest(tx, &scope, condition)?;
    let newest = tx
        .prepare(&format!(
            "SELECT e.id, e.account_id, e.thread_id FROM {from} WHERE {condition}"
        ))?
        .query_map([], |r| {
            Ok((
                EntryId(r.get(0)?),
                r.get::<_, String>(1)?,
                r.get::<_, Option<String>>(2)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    let mut members = tx.prepare(&format!(
        "SELECT e.id FROM mail_entry e
         WHERE e.account_id = ?1 AND e.thread_id = ?2 AND {}
         ORDER BY e.received_at, e.id",
        in_scope(&scope, "e")
    ))?;
    Ok(newest
        .into_iter()
        .map(|(id, account, thread)| match thread {
            Some(thread) => members
                .query_map(params![account, thread], |r| Ok(EntryId(r.get(0)?)))?
                .collect(),
            None => Ok(vec![id]),
        })
        .collect::<Result<_, uplink_storage::rusqlite::Error>>()?)
}

/// The query made SQL: the condition an entry meets, and the scope of the
/// conversations it lists.
fn compile(
    tx: &Transaction,
    accounts: &[ConfiguredAccount],
    query: &Query,
    unknown: Unknown,
) -> Result<(Condition, ListScope), ListError> {
    let mut compiler = Compiler {
        tx,
        accounts,
        unknown,
        hiding: vec![],
        anywhere: false,
    };
    let condition = compiler.condition(query, true)?;
    let scope = match (compiler.anywhere, compiler.hiding) {
        (true, _) => ListScope::Except { labels: vec![] },
        (false, mut hiding) if !hiding.is_empty() => {
            hiding.sort();
            hiding.dedup();
            ListScope::Within { labels: hiding }
        }
        (false, _) => ListScope::Except {
            labels: tx
                .prepare("SELECT id FROM label WHERE external_id IN ('TRASH', 'SPAM') ORDER BY id")?
                .query_map([], |r| Ok(LabelId(r.get(0)?)))?
                .collect::<Result<_, _>>()?,
        },
    };
    Ok((condition, scope))
}

/// The conversations with an entry in scope that meets `condition`,
/// newest first, after `after`. A conversation is listed by its newest
/// entry in scope, which need not meet it itself (a reply in Sent, to a
/// thread in the Inbox).
fn page(
    tx: &Transaction,
    scope: &ListScope,
    condition: Condition,
    after: Option<ListPosition>,
    limit: u32,
) -> Result<Vec<Conversation>> {
    let Newest {
        from,
        condition,
        walk,
    } = newest(tx, scope, condition)?;
    // Of many, newest first by the index, as far as the page.
    let from = match walk {
        Some(index) => format!("{from} INDEXED BY {index}"),
        None => from,
    };
    // Positions compare as (received_at, entry); the first page starts
    // after the greatest possible one.
    let after = after.unwrap_or(ListPosition {
        received_at: i64::MAX,
        entry: EntryId(i64::MAX),
    });
    let mut latest = tx.prepare(&format!(
        "SELECT {ENTRY_COLUMNS}
         FROM {from}
         JOIN message m ON m.id = e.message
         WHERE {condition}
           AND (e.received_at, e.id) < (?1, ?2)
         ORDER BY e.received_at DESC, e.id DESC
         LIMIT ?3"
    ))?;
    let latest = latest
        .query_map(params![after.received_at, after.entry.0, limit], entry_row)?
        .collect::<Result<Vec<_>, _>>()?;
    let latest = with_labels(tx, latest)?;
    conversations_of(tx, scope, latest)
}

/// The newest entries in scope of the conversations with an entry in
/// scope that meets some condition: `FROM {from} WHERE {condition}`,
/// naming them `e`.
struct Newest {
    from: String,
    condition: String,
    /// Of too many to sort, the index of `e` that walks them newest
    /// first, for a page of them.
    walk: Option<&'static str>,
}

/// The `Newest` of the conversations with an entry in scope that meets
/// `condition`.
fn newest(tx: &Transaction, scope: &ListScope, condition: Condition) -> Result<Newest> {
    let scope_sql = |x: &str| in_scope(scope, x);
    let mut conjuncts = match condition {
        Condition::And(all) => all,
        c => vec![c],
    };
    // The fewest candidates a conjunct is met by, if it is of an index:
    // `FROM … WHERE …`, naming the entries `c`. Each is counted by its
    // index alone (a label's rows are of entries), as far as to know if
    // it is few enough to sort; of more, a label is told by the
    // conversations kept counted of it (V0017), not counted again.
    let mut fewest: Option<(i64, usize, String, String)> = None;
    // Those of the conversations of some entries first, then labels: the
    // fewest bound how far a text match is counted.
    let mut order: Vec<usize> = (0..conjuncts.len()).collect();
    order.sort_by_key(|&at| match conjuncts[at] {
        Condition::Conversations(_) => 0,
        Condition::Label(_) => 1,
        _ => 2,
    });
    for at in order {
        let conjunct = &conjuncts[at];
        let (counted, from, condition) = match conjunct {
            Condition::Fts(fts) => (
                "message_fts f JOIN mail_entry c ON c.message = f.rowid",
                "message_fts f JOIN mail_entry c ON c.message = f.rowid",
                format!("message_fts MATCH {}", literal(fts)),
            ),
            Condition::Label(labels) => (
                "entry_label el",
                "entry_label el JOIN mail_entry c ON c.id = el.entry",
                format!("el.label IN ({}) AND el.desired", ids(labels)),
            ),
            Condition::Conversations(entries) => (
                "mail_entry c",
                "mail_entry c",
                format!("c.id IN ({})", of_conversations(entries)),
            ),
            _ => continue,
        };
        let least = fewest.as_ref().map_or(i64::MAX, |(least, ..)| *least);
        let limit = match conjunct {
            Condition::Label(_) => least.min(SORT_AT_MOST + 1),
            _ => least,
        };
        let mut count: i64 = tx.query_row(
            &format!(
                "SELECT count(*) FROM (SELECT 1 FROM {counted} WHERE {condition} LIMIT {limit})"
            ),
            [],
            |r| r.get(0),
        )?;
        if let (Condition::Label(labels), true) = (conjunct, count > SORT_AT_MOST) {
            count = tx.query_row(
                &format!(
                    "SELECT max(sum(conversations), {}) FROM label WHERE id IN ({})",
                    SORT_AT_MOST + 1,
                    ids(labels)
                ),
                [],
                |r| r.get(0),
            )?;
        }
        if count < least {
            fewest = Some((count, at, from.to_owned(), condition));
        }
    }
    // Of the fewest, those that meet the other conjuncts too, up to one
    // too many: once, to sort them, not walked again.
    let candidates = |at: usize, from: &str, condition: &str| -> Result<Vec<i64>> {
        // Not those of the conversation, which cost a look through its
        // thread each: of more, there are too many, and they are walked.
        let rest: Vec<String> = conjuncts
            .iter()
            .enumerate()
            .filter(|(i, c)| *i != at && !c.looks_through_threads())
            .map(|(_, c)| format!("({})", c.sql("c")))
            .chain(std::iter::once("1".to_owned()))
            .collect();
        Ok(tx
            .prepare(&format!(
                "SELECT c.id FROM {from} WHERE {condition} AND {rest} AND {scope}
                 LIMIT {limit}",
                rest = rest.join(" AND "),
                scope = scope_sql("c"),
                limit = SORT_AT_MOST + 1,
            ))?
            .query_map([], |r| r.get(0))?
            .collect::<Result<_, _>>()?)
    };
    let sorted = match fewest {
        Some((count, at, from, condition)) if count <= SORT_AT_MOST => Some((at, from, condition)),
        Some((_, at, from, condition)) if conjuncts.len() > 1 => {
            let found = candidates(at, &from, &condition)?;
            (found.len() as i64 <= SORT_AT_MOST).then(|| {
                let found: Vec<String> = found.iter().map(i64::to_string).collect();
                (
                    at,
                    "mail_entry c".to_owned(),
                    format!("c.id IN ({})", found.join(", ")),
                )
            })
        }
        _ => None,
    };
    Ok(match sorted {
        // The conversations of the candidates, by their newest entries.
        Some((at, from, condition)) => {
            conjuncts.remove(at);
            let rest = Condition::And(conjuncts);
            Newest {
                from: format!(
                    "(SELECT DISTINCT
                        CASE WHEN c.thread_id IS NULL THEN c.id
                        ELSE (SELECT n.id FROM mail_entry n
                              WHERE n.account_id = c.account_id AND n.thread_id = c.thread_id
                                AND {scope_n}
                              ORDER BY n.received_at DESC, n.id DESC LIMIT 1)
                        END AS id
                      FROM {from} WHERE {condition} AND {rest_c} AND {scope_c}) newest
                     JOIN mail_entry e ON e.id = newest.id",
                    scope_n = scope_sql("n"),
                    rest_c = rest.sql("c"),
                    scope_c = scope_sql("c"),
                ),
                condition: "1".to_owned(),
                walk: None,
            }
        }
        // Entries that are their conversation's newest, and whose
        // conversation has an entry that meets the condition, walked
        // newest first, for a page, by an index: an account's, if the
        // condition is of one, since its conversations are.
        _ => {
            let (index, walked) = match conjuncts.iter().find_map(|c| match c {
                Condition::Account(account) => Some(account),
                _ => None,
            }) {
                Some(account) => (
                    "mail_entry_by_account_received",
                    format!("e.account_id = {}", literal(account)),
                ),
                None => ("mail_entry_by_received", "1".to_owned()),
            };
            // What is of the conversation is asked of its newest entry
            // alone, not of each of its entries.
            let (of_conversation, of_entries): (Vec<_>, Vec<_>) =
                conjuncts.into_iter().partition(Condition::of_conversation);
            let condition = Condition::And(of_entries);
            let of_conversation = Condition::And(of_conversation).sql("e");
            Newest {
                from: "mail_entry e".to_owned(),
                condition: format!(
                    "{walked} AND {scope_e}
                     AND (e.thread_id IS NULL
                          OR NOT EXISTS (SELECT 1 FROM mail_entry n
                                         WHERE n.account_id = e.account_id
                                           AND n.thread_id = e.thread_id
                                           AND (n.received_at, n.id) > (e.received_at, e.id)
                                           AND {scope_n}))
                     AND ({matches_e}
                          OR (e.thread_id IS NOT NULL
                              AND EXISTS (SELECT 1 FROM mail_entry x
                                          WHERE x.account_id = e.account_id
                                            AND x.thread_id = e.thread_id AND x.id <> e.id
                                            AND {matches_x} AND {scope_x})))
                     AND {of_conversation}",
                    scope_e = scope_sql("e"),
                    scope_n = scope_sql("n"),
                    scope_x = scope_sql("x"),
                    matches_e = condition.sql("e"),
                    matches_x = condition.sql("x"),
                ),
                walk: Some(index),
            }
        }
    })
}

/// The conversations whose newest entries in scope are `latest`.
fn conversations_of(
    tx: &Transaction,
    scope: &ListScope,
    latest: Vec<Entry>,
) -> Result<Vec<Conversation>> {
    let mut members = tx.prepare(&format!(
        "SELECT e.id, e.message, m.from_name, m.from_addr, m.has_attachments
         FROM mail_entry e JOIN message m ON m.id = e.message
         WHERE e.account_id = ?1 AND e.thread_id = ?2 AND e.id <> ?3
           AND {}
         ORDER BY e.received_at, e.id",
        in_scope(scope, "e")
    ))?;
    let mut labels =
        tx.prepare("SELECT label FROM entry_label WHERE entry = ?1 AND desired ORDER BY label")?;
    latest
        .into_iter()
        .map(|latest| {
            let mut senders: Vec<Sender> = vec![];
            let mut has_attachments = latest.has_attachments;
            let mut earlier = vec![];
            let mut add_sender = |name: Option<String>, addr: Option<String>| {
                let same = |s: &Sender| match (&addr, &s.addr) {
                    (Some(a), Some(b)) => a.eq_ignore_ascii_case(b),
                    (None, None) => name == s.name,
                    _ => false,
                };
                if !senders.iter().any(same) {
                    senders.push(Sender { name, addr });
                }
            };
            if let Some(thread_id) = &latest.thread_id {
                let mut rows = members.query(params![latest.account, thread_id, latest.id.0])?;
                while let Some(r) = rows.next()? {
                    let id = EntryId(r.get(0)?);
                    add_sender(r.get(2)?, r.get(3)?);
                    has_attachments |= r.get::<_, bool>(4)?;
                    earlier.push(Member {
                        id,
                        message: MessageId(r.get(1)?),
                        labels: labels
                            .query_map([id.0], |r| Ok(LabelId(r.get(0)?)))?
                            .collect::<Result<_, _>>()?,
                    });
                }
            }
            add_sender(latest.from_name.clone(), latest.from_addr.clone());
            Ok(Conversation {
                latest,
                earlier,
                senders,
                has_attachments,
            })
        })
        .collect()
}

/// The message's entries, in every account, newest first; `None` if there
/// is no such message.
pub fn message_entries(
    conn: &mut Connection,
    message: MessageId,
) -> Result<Option<(TxLogId, Vec<Entry>)>> {
    let tx = conn.transaction()?;
    let as_of = as_of(&tx)?;
    if preferred_variant(&tx, message)?.is_none() {
        return Ok(None);
    }
    let entries = tx
        .prepare(&format!(
            "SELECT {ENTRY_COLUMNS}
             FROM mail_entry e JOIN message m ON m.id = e.message
             WHERE e.message = ?1
             ORDER BY e.received_at DESC, e.id DESC"
        ))?
        .query_map([message.0], entry_row)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(Some((as_of, with_labels(&tx, entries)?)))
}

/// The entries of the entry's conversation, whatever their labels, oldest
/// first; `None` if there is no such entry.
pub fn conversation(
    conn: &mut Connection,
    entry: EntryId,
) -> Result<Option<(TxLogId, Vec<Entry>)>> {
    let tx = conn.transaction()?;
    let as_of = as_of(&tx)?;
    let Some((account, thread_id)) = tx
        .query_row(
            "SELECT account_id, thread_id FROM mail_entry WHERE id = ?1",
            [entry.0],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?)),
        )
        .optional()?
    else {
        return Ok(None);
    };
    let select = |condition: &str| {
        format!(
            "SELECT {ENTRY_COLUMNS}
             FROM mail_entry e JOIN message m ON m.id = e.message
             WHERE {condition}
             ORDER BY e.received_at, e.id"
        )
    };
    let entries = match thread_id {
        None => tx
            .prepare(&select("e.id = ?1"))?
            .query_map([entry.0], entry_row)?
            .collect::<Result<Vec<_>, _>>()?,
        Some(thread_id) => tx
            .prepare(&select("e.account_id = ?1 AND e.thread_id = ?2"))?
            .query_map(params![account, thread_id], entry_row)?
            .collect::<Result<Vec<_>, _>>()?,
    };
    Ok(Some((as_of, with_labels(&tx, entries)?)))
}

fn entry_row(r: &Row) -> uplink_storage::rusqlite::Result<Entry> {
    Ok(Entry {
        id: EntryId(r.get(0)?),
        account: r.get(1)?,
        message: MessageId(r.get(2)?),
        thread_id: r.get(3)?,
        received_at: r.get(4)?,
        subject: r.get(5)?,
        from_addr: r.get(6)?,
        from_name: r.get(7)?,
        snippet: r.get(8)?,
        has_attachments: r.get(9)?,
        labels: vec![],
    })
}

fn with_labels(tx: &Transaction, mut entries: Vec<Entry>) -> Result<Vec<Entry>> {
    let mut stmt =
        tx.prepare("SELECT label FROM entry_label WHERE entry = ?1 AND desired ORDER BY label")?;
    for entry in &mut entries {
        entry.labels = stmt
            .query_map([entry.id.0], |r| Ok(LabelId(r.get(0)?)))?
            .collect::<Result<_, _>>()?;
    }
    Ok(entries)
}

/// The account of each label, `None` for labels that don't exist.
pub fn label_accounts(conn: &Connection, labels: &[LabelId]) -> Result<Vec<Option<String>>> {
    let mut stmt = conn.prepare("SELECT account_id FROM label WHERE id = ?1")?;
    labels
        .iter()
        .map(|l| Ok(stmt.query_row([l.0], |r| r.get(0)).optional()?))
        .collect()
}

/// The account of each entry, `None` for entries that don't exist.
pub fn entry_accounts(conn: &Connection, entries: &[EntryId]) -> Result<Vec<Option<String>>> {
    let mut stmt = conn.prepare("SELECT account_id FROM mail_entry WHERE id = ?1")?;
    entries
        .iter()
        .map(|e| Ok(stmt.query_row([e.0], |r| r.get(0)).optional()?))
        .collect()
}

/// The message's preferred variant.
pub fn preferred_variant(
    conn: &Connection,
    message: MessageId,
) -> Result<Option<(String, String)>> {
    conn.query_row(
        "SELECT message_id, preferred_variant FROM message WHERE id = ?1",
        [message.0],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )
    .optional()
    .context("reading message")
}
