//! The scan guard, of tests (SPEC §4.2): a statement that would scan a
//! large table whole, planned as in use, fails the test that runs it.
//! Statements are planned once each, by a database of the schema and of
//! the planner's statistics of one in use (`production_stats.sql`), not
//! by the test's own, whose few rows the planner would scan anyway.
//!
//! A test's own statements, which look at its tables (`SELECT … FROM
//! tx_log ORDER BY id`), are not uplink's, and pass.
//!
//! A statement is planned for its own loops, without its foreign keys':
//! those a parent's row looks for its children by are of the schema, as
//! its test has them (`a_parent_finds_its_children_by_an_index`), and
//! those of an insert into a parent run only while its children wait for
//! it (deferred), by the same lookups.

use crate::watch::{loops, text};
use rusqlite::{ffi, Connection};
use std::collections::HashMap;
use std::ffi::CString;
use std::io::Write;
use std::sync::{LazyLock, Mutex};

/// A table of this many rows, by the statistics, is large.
const LARGE: i64 = 10_000;

/// What a statement says, in its SQL, of why it scans a large table
/// whole: `/* scans: … */`.
const SAYS_WHY: &str = "/* scans: ";

static PLANNER: LazyLock<Mutex<Planner>> = LazyLock::new(|| Mutex::new(Planner::new()));

struct Planner {
    conn: Connection,
    /// Of each table and index that is large, its table.
    large: HashMap<String, String>,
    /// Of each statement planned already, its `scans`.
    planned: HashMap<String, Vec<(String, String)>>,
}

impl Planner {
    fn new() -> Self {
        let mut conn = Connection::open_in_memory().expect("an in-memory database");
        conn.pragma_update(None, "foreign_keys", "ON")
            .expect("foreign keys");
        crate::embedded::migrations::runner()
            .set_grouped(true)
            .run(&mut conn)
            .expect("the migrations apply to an empty database");
        conn.pragma_update(None, "foreign_keys", "OFF")
            .expect("foreign keys");
        // ANALYZE makes sqlite_stat1; its rows are replaced, and read
        // again (`ANALYZE sqlite_schema`).
        conn.execute_batch(&format!(
            "ANALYZE; DELETE FROM sqlite_stat1; {} ANALYZE sqlite_schema;",
            include_str!("production_stats.sql")
        ))
        .expect("the statistics load");
        // A table is as large as its largest index (of a partial one, of
        // what it holds); an index, as it is.
        let large = conn
            .prepare(
                "SELECT s.name, s.tbl_name FROM sqlite_schema s
                 WHERE s.type IN ('table', 'index')
                   AND coalesce(
                     (SELECT CAST(stat AS INTEGER) FROM sqlite_stat1 WHERE idx = s.name),
                     (SELECT max(CAST(stat AS INTEGER)) FROM sqlite_stat1
                      WHERE tbl = s.tbl_name)) >= ?1",
            )
            .and_then(|mut stmt| {
                stmt.query_map([LARGE], |r| Ok((r.get(0)?, r.get(1)?)))?
                    .collect()
            })
            .expect("the large tables");
        Self {
            conn,
            large,
            planned: HashMap::new(),
        }
    }

    /// The loops of `sql`'s plan that scan a large table whole: each's
    /// table, and step. Of none, if it says why it does, or is not of the
    /// schema (of a migration's test, of an older one; of a temporary
    /// table).
    fn scans(&self, sql: &str) -> Vec<(String, String)> {
        if sql.contains(SAYS_WHY) {
            return vec![];
        }
        let sql = CString::new(sql).expect("SQL has no NUL");
        // SAFETY: the statement is prepared, read and finalized here, on
        // the planner's connection, which the lock holds.
        unsafe {
            let mut stmt = std::ptr::null_mut();
            let rc = ffi::sqlite3_prepare_v2(
                self.conn.handle(),
                sql.as_ptr(),
                -1,
                &raw mut stmt,
                std::ptr::null_mut(),
            );
            if rc != ffi::SQLITE_OK {
                return vec![];
            }
            let scans = loops(stmt)
                .into_iter()
                .filter(|l| l.explain.starts_with("SCAN "))
                .filter_map(|l| Some((self.large.get(&l.name)?.clone(), l.explain)))
                .collect();
            ffi::sqlite3_finalize(stmt);
            scans
        }
    }
}

/// Whether the statement a backtrace (`at`, of `check`) is of was
/// written by a test: whether its first frame that is not of SQLite, of
/// its bindings, of Rust's library, nor of the watch, is of a test: of a
/// module of tests (`tests`, `…_tests`), or of a crate of tests, which are
/// not uplink's.
fn of_test(at: &str) -> bool {
    const NOT_WHO_ASKED: &[&str] = &[
        "uplink_storage::watch::",
        "uplink_storage::guard::",
        "invokeProfileCallback",
        "sqlite3",
        "rusqlite::",
        "<rusqlite::",
        "fallible_streaming_iterator::",
        "<fallible_streaming_iterator::",
        "core::",
        "<core::",
        "alloc::",
        "<alloc::",
        "std::",
        "<std::",
    ];
    let asker = at
        .lines()
        .filter_map(|line| Some(line.trim_start().split_once(": ")?.1))
        .find(|symbol| !NOT_WHO_ASKED.iter().any(|not| symbol.starts_with(not)))
        .unwrap_or_else(|| panic!("a frame asked for the statement, of symbols: {at}"));
    let uplink = asker.starts_with("uplink_") || asker.starts_with("<uplink_");
    !uplink
        || asker
            .split("::")
            .any(|module| module == "tests" || module.ends_with("_tests"))
}

/// Fails the process if `stmt` would scan a large table whole, unless it
/// says why. Of a statement as it finishes, on a connection watched.
///
/// # Safety
///
/// `stmt` is a statement prepared, not finalized.
pub(crate) unsafe fn check(stmt: *mut ffi::sqlite3_stmt) {
    let sql = text(ffi::sqlite3_sql(stmt));
    let scans = {
        let mut planner = PLANNER.lock().expect("the planner never panics while held");
        match planner.planned.get(&sql) {
            Some(scans) => scans.clone(),
            None => {
                let scans = planner.scans(&sql);
                planner.planned.insert(sql.clone(), scans.clone());
                scans
            }
        }
    };
    if scans.is_empty() {
        return;
    }
    let scans: Vec<String> = scans
        .into_iter()
        .map(|(table, step)| format!("  {step} (of {table})"))
        .collect();
    let at = std::backtrace::Backtrace::force_capture().to_string();
    if of_test(&at) {
        return;
    }
    let message = format!(
        "\nThis statement scans a large table whole, as planned by the statistics of a \
         database in use (production_stats.sql):\n\n{sql}\n\n{}\n\nFind its rows by an \
         index, or say why scanning them is right, in it: `{SAYS_WHY}…*/`.\n\n{at}\n",
        scans.join("\n"),
    );
    // Not a panic, which cannot unwind out of SQLite's callback: the
    // message, then the abort. To stderr itself: a test captures what
    // `eprint!` writes, and an abort loses it.
    std::io::stderr()
        .write_all(message.as_bytes())
        .expect("stderr takes the message");
    std::process::abort();
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Planned as in use: a lookup by an index passes, as a scan of a
    /// small table does; a scan of a large one does not, but as it says
    /// why.
    #[test]
    fn a_statement_scanning_a_large_table_is_told() {
        let planner = PLANNER.lock().unwrap();
        assert_eq!(
            planner.scans("SELECT id FROM matrix_event WHERE body = ?1"),
            [("matrix_event".to_owned(), "SCAN matrix_event".to_owned())]
        );
        assert_eq!(
            planner.scans("SELECT body FROM matrix_event WHERE id = ?1"),
            []
        );
        assert_eq!(planner.scans("SELECT id FROM account"), []);
        assert_eq!(
            planner.scans("SELECT id FROM matrix_event /* scans: all of them */ WHERE body = ?1"),
            []
        );
    }

    #[test]
    fn a_statement_is_of_a_test_as_its_asker_is() {
        let at = |asker: &str| {
            format!(
                "   0: uplink_storage::guard::check\n             at crates/uplink-storage/src/guard.rs:1:1\n   \
                 1: uplink_storage::watch::finished\n   2: invokeProfileCallback\n   3: sqlite3_step\n   \
                 4: <rusqlite::row::MappedRows<{asker}::{{closure#0}}>>::next\n   5: {asker}\n"
            )
        };
        assert!(!of_test(&at("uplink_email::query::page")));
        assert!(!of_test(&at("<uplink_email::Mail>::list")));
        assert!(of_test(&at("uplink_email::tests::lists_conversations")));
        assert!(of_test(&at("<uplink_email::tests::Db>::query::<i64>")));
        assert!(of_test(&at("<uplink_matrix::storing_tests::Db>::stored")));
        assert!(of_test(&at("synapse::sends_are_received")));
    }

    /// The foreign keys whose children (`table`, `columns`) a parent's
    /// row finds by a scan of a large table, as it is deleted or its key
    /// changes: why that is right.
    const SCANNED_FOR: &[(&str, &str, &str)] = &[
        (
            "entry_label",
            "label",
            "a label is deleted only as its provider drops it, rarely",
        ),
        (
            "mail_entry",
            "variant",
            "a variant is never deleted (a message's are folded into another's), nor its hash changed",
        ),
        (
            "tx_log",
            "undoes",
            "the log is never deleted from, nor its ids changed",
        ),
        (
            "tx_log",
            "undone_by",
            "the log is never deleted from, nor its ids changed",
        ),
    ];

    /// As a parent's row is deleted or its key changes, its children are
    /// found by an index, not by a scan of a large table (but those
    /// `SCANNED_FOR` says why of): SQLite looks for them as `SELECT …
    /// FROM child WHERE columns = ?`, which is planned here.
    #[test]
    fn a_parent_finds_its_children_by_an_index() {
        let planner = PLANNER.lock().unwrap();
        let mut keys: Vec<((String, i64), String)> = planner
            .conn
            .prepare(
                "SELECT m.name, k.id, k.\"from\" FROM sqlite_schema m,
                   pragma_foreign_key_list(m.name) k
                 WHERE m.type = 'table' ORDER BY m.name, k.id, k.seq",
            )
            .unwrap()
            .query_map([], |r| Ok(((r.get(0)?, r.get(1)?), r.get(2)?)))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        keys.dedup_by(|b, a| {
            let same = a.0 == b.0;
            if same {
                a.1 = format!("{}, {}", a.1, b.1);
            }
            same
        });
        let scanned: Vec<(String, String)> = keys
            .into_iter()
            .filter(|((table, _), columns)| {
                let wheres: Vec<String> = columns.split(", ").map(|c| format!("{c} = ?")).collect();
                !planner
                    .scans(&format!(
                        "SELECT 1 FROM {table} WHERE {}",
                        wheres.join(" AND ")
                    ))
                    .is_empty()
            })
            .map(|((table, _), columns)| (table, columns))
            .collect();
        let said: Vec<(String, String)> = SCANNED_FOR
            .iter()
            .map(|(table, columns, _)| (table.to_string(), columns.to_string()))
            .collect();
        assert_eq!(scanned, said);
    }
}
