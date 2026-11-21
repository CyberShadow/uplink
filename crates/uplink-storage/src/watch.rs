//! What each statement cost, as it finishes (SPEC §4.2): one that took
//! long is logged with what each loop of its plan went through, so that
//! what is slow in use is told by the statement and the loop, not found
//! by probing.

use rusqlite::{ffi, Connection};
use std::ffi::{c_char, c_int, c_uint, c_void, CStr};

/// A statement as long as this is logged, in ns.
const SLOW_NS: i64 = 100_000_000;

/// Watches the statements of `conn` as they finish.
pub(crate) fn watch(conn: &Connection) {
    // SAFETY: the callback reads only the statement it is given, as it
    // finishes, and is a plain function, which outlives the connection.
    unsafe {
        ffi::sqlite3_trace_v2(
            conn.handle(),
            ffi::SQLITE_TRACE_PROFILE as c_uint,
            Some(finished),
            std::ptr::null_mut(),
        );
    }
}

/// `SQLITE_TRACE_PROFILE`'s callback: `stmt` finished, in `*ns`.
unsafe extern "C" fn finished(
    _event: c_uint,
    _context: *mut c_void,
    stmt: *mut c_void,
    ns: *mut c_void,
) -> c_int {
    let stmt = stmt.cast::<ffi::sqlite3_stmt>();
    let ns = *ns.cast::<i64>();
    // Of this run alone: each is reset as it is read, as a statement may
    // run again.
    let status = |op| ffi::sqlite3_stmt_status(stmt, op, 1);
    let steps = status(ffi::SQLITE_STMTSTATUS_VM_STEP);
    let scanned = status(ffi::SQLITE_STMTSTATUS_FULLSCAN_STEP);
    let sorted = status(ffi::SQLITE_STMTSTATUS_SORT);
    let loops = loops(stmt);
    ffi::sqlite3_stmt_scanstatus_reset(stmt);
    #[cfg(any(test, feature = "scan-guard"))]
    crate::guard::check(stmt);
    if ns >= SLOW_NS {
        // As written, quoted: of its lines joined, a `--` comment would
        // take the rest.
        let sql = text(ffi::sqlite3_sql(stmt));
        let loops: Vec<String> = loops
            .iter()
            .map(|l| format!("{}: {} rows", l.explain, l.visited))
            .collect();
        tracing::warn!(
            ms = ns / 1_000_000,
            steps,
            scanned,
            sorted,
            loops = loops.join("; "),
            "slow statement: {sql:?}"
        );
    }
    0
}

/// A loop of a statement's plan (SQLite's scan status).
pub(crate) struct Loop {
    /// Its step of the plan, as `EXPLAIN QUERY PLAN` says it.
    pub explain: String,
    /// The table or index it goes through.
    #[cfg(any(test, feature = "scan-guard"))]
    pub name: String,
    /// The rows it went through, since the counts were last reset.
    pub visited: i64,
}

/// The loops of `stmt`'s plan.
///
/// # Safety
///
/// `stmt` is a statement prepared, not finalized.
pub(crate) unsafe fn loops(stmt: *mut ffi::sqlite3_stmt) -> Vec<Loop> {
    let mut loops = vec![];
    for idx in 0.. {
        let mut explain: *const c_char = std::ptr::null();
        // Past the last loop, it fails.
        if ffi::sqlite3_stmt_scanstatus(
            stmt,
            idx,
            ffi::SQLITE_SCANSTAT_EXPLAIN,
            (&raw mut explain).cast(),
        ) != 0
        {
            break;
        }
        let mut visited: i64 = 0;
        ffi::sqlite3_stmt_scanstatus(
            stmt,
            idx,
            ffi::SQLITE_SCANSTAT_NVISIT,
            (&raw mut visited).cast(),
        );
        loops.push(Loop {
            explain: text(explain),
            #[cfg(any(test, feature = "scan-guard"))]
            name: {
                let mut name: *const c_char = std::ptr::null();
                ffi::sqlite3_stmt_scanstatus(
                    stmt,
                    idx,
                    ffi::SQLITE_SCANSTAT_NAME,
                    (&raw mut name).cast(),
                );
                text(name)
            },
            visited,
        });
    }
    loops
}

/// A C string of SQLite's, or none.
pub(crate) unsafe fn text(s: *const c_char) -> String {
    match s.is_null() {
        true => String::new(),
        false => CStr::from_ptr(s).to_string_lossy().into_owned(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::CString;

    /// Runs `sql` on `conn` to its end, and tells its loops.
    fn run(conn: &Connection, sql: &str) -> Vec<(String, i64)> {
        let sql = CString::new(sql).unwrap();
        unsafe {
            let mut stmt = std::ptr::null_mut();
            let rc = ffi::sqlite3_prepare_v2(
                conn.handle(),
                sql.as_ptr(),
                -1,
                &raw mut stmt,
                std::ptr::null_mut(),
            );
            assert_eq!(rc, ffi::SQLITE_OK);
            while ffi::sqlite3_step(stmt) == ffi::SQLITE_ROW {}
            let found = loops(stmt)
                .into_iter()
                .map(|l| (l.explain, l.visited))
                .collect();
            ffi::sqlite3_finalize(stmt);
            found
        }
    }

    #[test]
    fn a_loop_tells_its_step_and_the_rows_it_went_through() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE t (id INTEGER PRIMARY KEY, x);
             WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 100)
             INSERT INTO t (x) SELECT i FROM n;",
        )
        .unwrap();
        assert_eq!(
            run(&conn, "SELECT count(*) FROM t WHERE x > 50"),
            [("SCAN t".to_owned(), 100)]
        );
        assert_eq!(
            run(&conn, "SELECT x FROM t WHERE id = 7"),
            [("SEARCH t USING INTEGER PRIMARY KEY (rowid=?)".to_owned(), 1)]
        );
    }
}
