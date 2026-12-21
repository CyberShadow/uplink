# uplink — MVP technical specification

A self-hosted, single-user, web-based personal communication and productivity
tool. This document specifies the MVP cut targeted by `docs/ROADMAP.md`: one
Gmail account, one Microsoft 365 account (mail + calendar), one
Matrix homeserver (plain text only), a local TODO list, a unified
transaction-log-backed undo system, and a Preact SPA frontend over a single-
process Rust backend.

**Audience:** the implementor (you). This is opinionated. Decisions are made
rather than enumerated. Anything left intentionally open is in §15.

**Companion documents:**

- `docs/VISION.md` — goals, non-goals.
- `docs/ROADMAP.md` — MVP scope by complement (i.e. what's *not* in MVP).

---

## Table of contents

1. [Overview & invariants](#1-overview--invariants)
2. [Repository layout](#2-repository-layout)
3. [Configuration](#3-configuration)
4. [Storage & schema](#4-storage--schema)
5. [Wire protocol (WebSocket)](#5-wire-protocol-websocket)
6. [Transaction log & undo](#6-transaction-log--undo)
7. [Drafts](#7-drafts)
8. [Email pipeline (Gmail, M365, IMAP, POP3, JMAP)](#8-email-pipeline-gmail-m365-imap-pop3-jmap)
9. [Matrix pipeline](#9-matrix-pipeline)
10. [Calendar pipeline](#10-calendar-pipeline)
11. [TODOs](#11-todos)
12. [Frontend](#12-frontend)
13. [Authentication & secrets](#13-authentication--secrets)
14. [Milestones](#14-milestones)
15. [Risks & open items](#15-risks--open-items)
16. [UI shell](#16-ui-shell)

Appendices:

- [A. Crate dependency summary](#appendix-a--crate-dependency-summary)
- [B. Code review checklist](#appendix-b--code-review-checklist)

---

## 1. Overview & invariants

### 1.1 Architecture at 30,000 ft

```
                        ┌──────────────────────────────────────────┐
                        │              uplink (one process)        │
                        │                                          │
   browser tab(s)       │  ┌─────────┐  ┌────────────────────────┐ │
   ─── WS/HTTPS ───────►│  │  axum   ├─►│  in-memory broadcast    │ │
                        │  │ rustls  │  │  hub (tokio::sync)      │ │
                        │  └────┬────┘  └──┬──────────────┬──────┘ │
                        │       │          │              │        │
                        │       ▼          ▼              ▼        │
                        │  ┌─────────────────────────────────────┐ │
                        │  │       op dispatcher (tx_log)        │ │
                        │  │  records → applies → broadcasts     │ │
                        │  └──┬───────────┬──────────┬──────┬────┘ │
                        │     │           │          │      │      │
                        │     ▼           ▼          ▼      ▼      │
                        │  Gmail        M365      Matrix   local   │
                        │  REST API    Graph    matrix-     todo   │
                        │  history     delta    rust-sdk    /draft │
                        │             ICS read                     │
                        │     │           │          │      │      │
                        │     └─────┬─────┴──────────┴──────┘      │
                        │           ▼                              │
                        │     ┌──────────────────────────┐         │
                        │     │ SQLite (WAL + FTS5)      │         │
                        │     │ + raw .eml on disk       │         │
                        │     │ + matrix sdk state store │         │
                        │     └──────────────────────────┘         │
                        └──────────────────────────────────────────┘
```

### 1.2 Hard invariants

These are the non-negotiable load-bearing decisions everything else hangs on.
Don't litigate these in code review.

1. **Single Rust binary, single port, single tokio runtime.** No daemon split,
   no sidecar, no separate sync worker. axum + tokio handles every connection:
   HTTP for the SPA, WebSocket for live data, plus async tasks for provider
   sync and reconciliation and the matrix-rust-sdk sync loop.
2. **Server is the trust boundary.** All credentials, all OAuth refresh
   tokens, all Matrix decryption keys, all message bodies live server-side in
   plaintext at rest (encryption of OAuth secrets is at-rest, with the key
   in a sibling file — see §13). Client receives already-decrypted, already-
   resolved, ready-to-render payloads.
3. **Every user-initiated state mutation is dispatched through the
   tx_log.** Single chokepoint. Every dispatch applies an op and records it
   with its inverse in one transaction. Ops change *desired* state locally;
   reconcilers bring provider state in line afterwards (§6.6). Mass
   operations are a *single* tx_log entry with a batch inverse. Undo is
   itself an op (append-only log).
4. **Raw `.eml` files are sacred.** Content-addressed by
   SHA-256(raw bytes), never modified, never deleted by the application, no
   attachment extraction. Indexes (search, threading, labels) live in SQLite
   and are *derived* and rebuildable from the on-disk blobs. (Calendar
   events are not files: Graph has no iCalendar export, and an event,
   unlike a message, changes. Each is kept as Graph's JSON in its row, a
   mirror that can be listed anew from Graph; §10.1.)
5. **Real-time uses one channel: a JSON-over-WebSocket protocol uplink
   defines.** No SSE, no long-poll, no second port. Heartbeat is app-level
   ping/pong at 25–30 s. The stream is the log itself (§6): reconnection
   replays the entries after the last one the client saw. A dropped
   client reconnects with backoff, once the server answers over HTTP
   (`GET /api/session`): a WebSocket that fails to connect makes Firefox
   hold the next back, unseen, for up to a minute (RFC 6455 §7.2.3), so
   none is tried while the server is down. The first connection, of a page just
   loaded, goes ahead at once.
6. **No client-side persistence.** No client cache of mail metadata, no
   client cache of Matrix events. The SPA loads from the server on connect,
   keeps reactive state in memory, and writes nothing to disk. (IndexedDB
   write-through of draft text is deferred, §7.5.)

### 1.3 Out of scope for MVP (covered in `docs/ROADMAP.md`)

Quick references so the reader doesn't have to flip:

- All Matrix rich features (formatted body, reactions, replies, threads,
  edits, mentions, moderation, room settings). Plain text only; unknown
  event types render as raw JSON.
- E2EE on the client — server decrypts, client receives plaintext.
- SPA-side Matrix device-verification UI. Pairing is a CLI subcommand.
- SMTP send for Gmail, M365 and JMAP: Gmail sends via Gmail API, M365 via
  Graph, JMAP by `EmailSubmission`; SMTP serves IMAP and POP3 accounts
  only (§8.11).
- Drafts on the wire (only local drafts in MVP).
- Calendar writes other than answering meeting requests (§10.3), such
  as creating and editing events. Google Calendar, CalDAV, ICS feeds: out.
- TODO backends other than local SQLite.
- ACME / Let's Encrypt automation — BYO cert + key, with hot-reload.

---

## 2. Repository layout

```
uplink/
├── Cargo.toml                       # workspace
├── crates/
│   ├── uplink-protocol/             # wire types; ts-rs codegen target
│   ├── uplink-config/               # YAML + inotify reload + section diff
│   ├── uplink-storage/              # rusqlite + migrations + .eml store
│   ├── uplink-tx-log/               # op dispatcher, Op trait, undo
│   ├── uplink-realtime/             # WebSocket protocol + broadcast hub
│   ├── uplink-query/                # the query language, of every kind
│   ├── uplink-email/                # Gmail API, M365 Graph mail; send
│   ├── uplink-matrix/               # matrix-rust-sdk wrapper
│   ├── uplink-calendar/             # M365 Graph calendar; answering meetings
│   ├── uplink-todos/                # local to-dos and their ops
│   ├── uplink-server/               # axum, TLS, sessions, routes
│   └── uplink-cli/                  # `uplink matrix pair`, `uplink migrate`
├── web/                             # Preact SPA (Vite)
│   ├── package.json
│   ├── vite.config.ts               # dev proxy to the backend
│   ├── src/
│   │   ├── main.tsx
│   │   ├── connection.ts            # WS manager + reconnect
│   │   ├── stores/                  # @preact/signals stores
│   │   ├── views/                   # Mail, Matrix, Calendar, TODO
│   │   ├── components/
│   │   └── generated/protocol.ts    # ts-rs output, checked in
│   └── tsconfig.json
├── docs/
│   ├── VISION.md
│   ├── ROADMAP.md
│   └── SPEC.md                      # this file
├── flake.nix                        # NixOS dev shell + buildable derivation
└── README.md
```

### 2.1 Why the split

- **`uplink-protocol`** is a leaf crate with no deps on the others. It owns
  every type that crosses the WS boundary, every type that crosses the SPA
  boundary, and derives `ts-rs` bindings for them: its `typescript`
  example prints `web/src/generated/protocol.ts`, which is checked in, and
  the `protocol-ts` flake check fails when it is stale. Keeps TS-side
  imports clean; nothing else can accidentally export a wire type.
- **`uplink-tx-log`** sits between callers (mail/matrix/todo handlers, undo
  endpoint, draft endpoint) and the storage layer. There's no second path
  into the database. Storage primitives can be called only via an op.
- **`uplink-realtime`** owns the broadcast hub and the WebSocket protocol.
  It is the only place that serializes server→client events. Callers push
  `ServerEvent` enum values into the hub; the realtime crate handles fan-out,
  buffering, and replay.
- **`uplink-server`** is the binary's entry point. It composes the others.
  It owns TLS config hot-reload (swap `Arc<rustls::ServerConfig>` on file
  change), the login page and sessions (§13.1), route registration, and the
  HTTP→WS upgrade path. It does *no* business logic.

### 2.2 Why not one big crate

Workspace crates compile incrementally; touching the Matrix wrapper doesn't
recompile the email pipeline. They also force you to be honest about which
module depends on which — `uplink-protocol` is a leaf, `uplink-tx-log`
sits below `uplink-email`/`-matrix`/`-todos`/`-calendar`, `uplink-server`
sits at the top. No cycles.

---

## 3. Configuration

### 3.1 File

Single YAML file. Path: `--config <path>` flag, default `./uplink.yaml`.
Hot-reloaded via `notify` crate (inotify on Linux). On change, the config
crate diffs the new vs old by section and pushes `ConfigChanged{section}`
events into the broadcast hub. Consumers (TLS, accounts, sign-in) decide
whether to take effect immediately, lazily, or require restart.

### 3.2 Annotated example

`uplink init` writes `examples/uplink.yaml` (the reference, with every
account kind commented in it) with the password it asks for,
and makes the data directory with the master key. Only what cannot be
derived is configured: paths under the data directory are fixed (§4.1),
and Microsoft 365's sign-in is Entra ID's and Graph's unless set. Relative
paths are relative to the file's directory.

```yaml
server:
  bind: "127.0.0.1:8443"         # default
  # Optional: without it, plain HTTP, for a reverse proxy in front that
  # terminates TLS (§13.6).
  tls:
    cert: /etc/uplink/cert.pem    # PEM, full chain
    key:  /etc/uplink/key.pem     # PEM, encrypted is rejected
  # bcrypt hash with cost ≥10 (`uplink hash-password`) of the web UI's
  # password. uplink rejects plaintext.
  password_bcrypt: "$2b$12$xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"

# Everything uplink keeps (§4.1), including the master key and tokens.
data_dir: /var/lib/uplink

# How long sent mail waits in the outbox, during which undoing the send
# takes it back for sure (§6.7). Default 10.
send_delay_secs: 10

# The home view's buckets (§12.13), top to bottom, each a query (§8.7):
# names are unique ignoring case and cannot contain NUL. Queries cannot
# use `bucket:`.
# An item is in the first that matches it. `badge` shows it on the app's
# icon and in the nav (§12.14), and says how what comes into it notifies
# (§12.16): `alert`, a red count, interrupting; `count`, a count in the
# accent colour, quietly; `dot`, a dot while any is unseen, not at all.
# Without `home`, these.
home:
  - name: Urgent
    query: (in:inbox is:unread is:important to:me) OR (is:mention is:new)
      OR (is:followed is:notifying is:new) OR (is:dm is:unread is:notifying)
      OR is:invite
    badge: alert
  - name: Important
    query: (in:inbox is:unread is:important) OR (is:unread is:notifying)
      OR is:overdue OR due:today
    badge: count
  - name: Unread
    query: (in:inbox is:unread) OR (is:unread tag:favourite)
    badge: dot
  - name: Backlog
    query: is:starred OR is:todo
  - name: Unsorted
    query: in:inbox
  - name: Other
    query: is:unread -tag:lowpriority

# The calendar (§10.2): its week's hours also in these time zones (IANA
# names), in columns left of the browser's own. None, without it.
# Notifications (§12.16), and seen (§12.15): how many of each urgency
# stand at once, and how long without the user's input a place shown
# is no longer attended. Without it, these.
notifications:
  limit: 100
  idle_minutes: 5

calendar:
  time_zones:
    - label: Office
      zone: Europe/Berlin

accounts:
  # — Gmail — with the user's own Google Cloud project (Desktop app OAuth
  # client); scopes gmail.modify (read, label, send; no permanent delete)
  # and pubsub (push notifications, published in `project`, §8.1).
  - id: alice-gmail
    kind: gmail
    address: alice@gmail.com
    compose_format: plain           # any mail account: new drafts default to html
    # Any mail account: the name its mail is sent under (none, without
    # it), and the addresses it is also sent from, its identities: exact
    # ones, and domains, any address at which is one; each under `name`
    # unless it has its own. Gmail sends from its send-as aliases only.
    name: Alice Liddell
    identities:
      - address: alice.liddell@gmail.com
    oauth:
      client_id:     "1234.apps.googleusercontent.com"
      client_secret: "GOCSPX-xxxxxxxxxx"
      project:       "uplink-123456"

  # — Microsoft 365 (work) — with an Entra ID app registration of the
  # user's (or their organization's), a public client; v1 endpoint with
  # `resource=` (§13.3). `authority` and `resource` default to the
  # multi-tenant authority and Graph; tests point them at a fake.
  - id: alice-m365
    kind: m365
    address: alice@example.com
    oauth:
      client_id: "11111111-2222-3333-4444-555555555555"

  # — Any mail server — IMAP and SMTP over TLS (`security: starttls` to
  # upgrade instead; ports default to 993 and 465, or 143 and 587), the
  # password sealed by `uplink password` (§13.4), or `oauth` (§13.7).
  - id: alice-mail
    kind: imap
    address: alice@example.org
    imap: { host: imap.example.org }
    smtp: { host: smtp.example.org }

  # — A mail server by POP3 (§8.12) — as IMAP, ports 995 or 110; mail is
  # left on the server unless `delete_after_download: true`.
  - id: alice-pop
    kind: pop3
    address: alice@example.net
    pop3: { host: pop.example.net }
    smtp: { host: smtp.example.net }

  # — A mail server by JMAP (§8.13) — its session resource, over https;
  # signed in as IMAP is (`user`, the password `uplink password` sealed,
  # or `oauth`), by HTTP's Basic or Bearer.
  - id: alice-jmap
    kind: jmap
    address: alice@example.com
    session_url: "https://mail.example.com/.well-known/jmap"
    name: Alice Liddell
    identities:
      - domain: example.com          # any address @example.com
      - address: alice@example.org
        name: "Alice (Example.org)"

  # — Matrix — the device is created once by `uplink matrix pair` (§9.4).
  # No password in YAML.
  - id: alice-matrix
    kind: matrix
    homeserver: "https://matrix.example.org"
    mxid: "@alice:example.org"
    # Rooms of at most this many joined members have their whole history
    # fetched in the background, so that search finds it (§9.2); 0: of none.
    history_members: 100             # default
```

A mail account's **identities** are the addresses it sends from: its
`address`, the default, then `identities`, each an `address`, or a
`domain` any address at which is one (for those who give each
correspondent an address of their own). An address is of the identity
of that address, else of its domain's, without regard to case. They are
all the user's in the account's mail: `me` in its searches (§8.7) and
conversations' senders (§12.8), and left out of reply-all (§8.5); a
reply is from the identity the original was sent to (§8.5), and the
server refuses to send from any other address (§8.5). Each provider
sends from them as it can (§8.2, §8.4, §8.11, §8.13). An identity not
an address (`bob`), or a domain with an `@`, is refused. Identities are
of the accounts section, so changing them needs a restart (§3.3).

An empty or missing file is refused with a pointer to `uplink init`;
buckets without a name or a query, with names that repeat ignoring case,
with a NUL in their name, or with invalid queries are refused too. A
bucket's query cannot use `bucket:`, even inside `has:(…)`. Unknown fields
are refused, so a field that went away (`data.root`,
`master_key_file`, `token_file`, `state_dir`, in configurations written
before these were derived) is reported rather than ignored.

### 3.3 Hot-reload semantics

| Section change | Action |
|---|---|
| `server.tls.cert` / `key` | Reload PEMs, swap `Arc<rustls::ServerConfig>`. No connection drops. Adding or removing `tls` needs a restart. |
| `server.password_bcrypt` | Update in-memory hash. Every session ends, its WebSockets closed (§13.1); logins are checked against the new hash. |
| `accounts[].oauth.*` | Re-issue refresh token if file changed; restart that account's sync task. |
| `accounts[]` add/remove | Spawn / shut down sync task. Push `AccountListChanged` to clients. |

Account changes currently require a restart (logged and ignored, like
`server.bind`); applying them live is deferred to M10. A sync task
re-reads its token file on every refresh, so re-running `uplink oauth
init` needs no restart.
| `server.bind` | **Restart required.** Logged as warning, ignored at runtime. |
| `home`, `notifications` | The buckets are swapped; the notice `HomeChanged` (§5.5) has clients list home again. |

### 3.4 Why not env vars / multiple files

- The user is the operator. One file is one place to look.
- Hot-reload of a directory tree is more complex than watching one file.
- Env vars don't survive `systemctl reload` cleanly.
- A single file is easy to btrfs-snapshot alongside data.

---

## 4. Storage & schema

### 4.1 On-disk layout

```
$DATA/                                # data_dir
├── master.key                        # made on first use (§13.4)
├── db/
│   ├── uplink.sqlite                 # main DB
│   ├── uplink.sqlite-wal
│   ├── uplink.sqlite-shm
│   └── sessions.sqlite               # browser sessions (§13.1), with its -wal and -shm
├── mail/
│   └── <sha256>/<sha256>.eml         # content-addressed; 2-char shard dir
├── matrix/
│   └── <account_id>/                 # matrix-rust-sdk stores, sealed session
└── accounts/
    └── <account_id>.token            # sealed OAuth refresh token
```

The `.eml` files are **sacred** (invariant 4). They are written
once, read many times, never mutated. If the SQLite index becomes corrupt,
the entire derived state can be rebuilt by walking the directory and re-
indexing — this is a basic correctness lever, not a performance feature.

`mail/<sha256>/<sha256>.eml` — 2-char sharding gives ~256 dirs at the top
level. With `~1 M` messages that's ~4 K files per dir, fine for ext4/btrfs.

### 4.2 SQLite settings

- `journal_mode = WAL` — readers + one writer, snapshot-friendly.
- `synchronous = NORMAL` — fsync on checkpoint only. Acceptable durability
  given btrfs snapshots.
- `foreign_keys = ON`.
- `temp_store = MEMORY`, of each connection, writing or reading.
- `cache_size = -64000` (64 MiB) of the writer, `-2000` (2 MiB, SQLite's
  default) of each reader. A reader's cache is dropped as it begins to
  read after another connection wrote, which the syncs do all the time:
  what it reads again comes from the OS's page cache, which every
  connection shares, and grows and shrinks with the machine's memory. Of
  a 14 GB database, a page load was no faster with readers of 64 MiB
  (warm, or read from a disk throttled to SATA or SD-card speed), and
  their caches held 125 MiB more. Nor is `mmap_size` set: SQLite maps at
  most 2 GiB as usually built, and a page fault's readahead read 11 times
  as much from a cold disk, slower.
- On open, after the migrations, `PRAGMA optimize = 0x10002` (with
  `analysis_limit = 1000`): statistics of the tables that have none, or
  have grown much since, so that the planner chooses indexes by how
  selective they are rather than by guesses (an index that orders a whole
  room's events over one that finds an event's few relations). Again, by
  the writer, before a write once 10,000 rows changed since: statistics
  of a table gathered while it was small (a new database, an account's
  first sync) would have it planned for as small as it grows.
- Each connection's statements are watched as they finish
  (`uplink_storage::watch`, by `sqlite3_trace_v2`): one of 100 ms or more
  is logged, a warning, with its steps, full-scan steps and sorts, and
  each loop of its plan with the rows it went through (SQLite's scan
  status, of a SQLite built with `SQLITE_ENABLE_STMT_SCANSTATUS`, as
  nixpkgs' is), so that what is slow in use names its statement and loop.
- Of tests, the scan guard (`uplink_storage::guard`, by each crate's
  dev-dependencies' `scan-guard` feature): each statement a watched
  connection finishes is planned, once, by a database of the schema and
  of the planner's statistics of one in use (`production_stats.sql`, its
  rows rounded; again, as tables grow, by `production_stats.py`), not by
  the test's few rows; one with a loop that scans a large table whole
  (of 10,000 rows or more, of a partial index as many as it holds) aborts
  the test, naming the statement, its loops and who ran it, unless it
  says why, in its SQL (`/* scans: … */`). A test's own statements (of a
  `tests` or `…_tests` module, of a crate of tests) pass. Statements are
  planned without their foreign keys; what a parent's row finds its
  children by, as it is deleted or its key changes, is of the schema, and
  its test plans each foreign key's lookup alike, listing those that scan
  with why.
- One write connection, owned by the op dispatcher and used from the tokio
  blocking pool; read connections added as queries need them.
- Browser sessions (§13.1) are in a database of their own,
  `db/sessions.sqlite`, with its own migrations
  (`crates/uplink-storage/sessions_migrations/`) and one connection, the
  server's. They are the HTTP layer's state, not the mailbox's: no log
  entry is to broadcast, replay or undo them, so their writes are not the
  dispatcher's; and the main database, and its snapshots, hold none of
  their tokens. WAL and `synchronous = NORMAL` too; not watched, as it
  holds a handful of rows, reached by key.
- All writes serialized through the op dispatcher; read connections run in
  the tokio blocking pool. Each domain reads on its own; the items'
  queries (lists, windows, home, badges, §8.7) on a pool of four
  (`Reader::pool`), so that a click waits not for a window listed again
  or the badges derived, which are long and many as mail syncs.
- What queries would derive anew as they read, many times an entry (each
  window and badge), and is costly to, the writer keeps instead as views
  (`View`): as it writes each entry, of what the entry names, published
  before the entry reaches the hub. So the rooms (§9.5): each entry lists
  anew only the rooms it names. A reader takes a view with its snapshot,
  as of the earlier of the two, so that what came between is told again
  (every change to a room names it: checked, as tests write, against the
  rooms listed anew).
- How the work of something grows with the database is tested, not
  timed: `uplink_storage::work::Work` counts the steps of SQLite's
  virtual machine on the connections a test opens (a progress handler),
  which are as many each run, however busy the machine. A test so
  measures it over a database and one some times larger, and holds the
  ratio to what the design says: as much (a log entry's windows and
  badges, of however many rooms; a page of labels of few conversations
  in common, of however large a mailbox; the rooms, of however long their histories),
  or as many times more (the rooms, of as many times more rooms). The
  writer's is not counted: as tests write, it lists the rooms anew after
  each entry, to check those it keeps.

**Why rusqlite over sqlx**: no compile-time DB schema dependency (sqlx
verifies queries against a live DB at build time, which is brittle for an
embedded DB with migrations and FTS5). `rusqlite` has first-class FTS5
support and works directly from `spawn_blocking`.
For a single-writer embedded DB, sqlx's pool semantics buy nothing.

**Migrations**: `refinery` crate. Forward-only, embedded SQL files in
`crates/uplink-storage/migrations/V0001__init.sql`, etc. The CLI command
`uplink migrate` runs them; the server runs them automatically at startup
and refuses to start if the migration set has been edited (checksum
mismatch). Those pending are applied in one transaction, each with its
record (refinery's `grouped`): a server stopped as it migrates leaves
none applied, not one applied but not recorded, which would be applied
again, and fail.

### 4.3 Schema (initial migration sketch)

```sql
-- ── mail (migrations/V0002__mail.sql) ────────────────────────────────
-- An account, as far as sync is concerned. Created by its first
-- observation; configuration (address, credentials) stays in the YAML.
CREATE TABLE account (
  id          TEXT PRIMARY KEY,
  kind        TEXT NOT NULL,       -- 'gmail' | 'm365' | 'matrix'
  sync_state  TEXT,                -- per-kind JSON; NULL until the first
                                   -- sync has begun
  synced      INTEGER NOT NULL     -- (V0013) the first listing is done, so
              DEFAULT 0,           -- the mailbox is mirrored
  listing_total INTEGER            -- (V0015) while it is not: the messages
                                   -- the mailbox held as it began (Gmail's
                                   -- profile, Spam and Trash included)
  push_error  TEXT,                -- (V0018) why pushes are failing, while
  push_failing_since INTEGER,      -- they are (§6.6); unix ms
  watch_error TEXT,                -- (V0057) why the provider's watch is
  watch_failing_since INTEGER,     -- failing, while it is (§8.14); unix ms
  labels_known_at INTEGER NOT NULL -- (V0073) known_at of every entry_label
              DEFAULT 0            -- field (§6.6.2): raised by pushes
                                   -- applied and expired
);

-- A logical message, identified by its Message-ID across accounts.
CREATE TABLE message (
  id                INTEGER PRIMARY KEY,
  message_id        TEXT NOT NULL UNIQUE,   -- RFC 5322, or synthetic (§4.4)
  preferred_variant TEXT NOT NULL,          -- sha256 of the variant shown
  -- Of the preferred variant, for listing and for the merge check:
  subject           TEXT,
  from_addr         TEXT,
  from_name         TEXT,
  to_addrs          TEXT NOT NULL,          -- JSON array of addresses
  cc_addrs          TEXT NOT NULL,
  date_sent         INTEGER,                -- Date:, unix seconds
  senders           TEXT NOT NULL,          -- JSON array: addresses a variant
                                            -- may name as its sender (§4.4)
  snippet           TEXT NOT NULL,          -- start of the body text
  has_attachments   INTEGER                 -- (V0014) files attached, not
                                            -- inline images; NULL until
                                            -- indexed, at startup, for
                                            -- messages stored before
);
-- (V0084) Those startup indexes, found without a scan of every message.
CREATE INDEX message_attachments_unindexed ON message(id) WHERE has_attachments IS NULL;

-- One distinct copy of a message, stored at mail/<sha[0:2]>/<sha>.eml.
CREATE TABLE message_variant (
  sha256        TEXT PRIMARY KEY,
  message       INTEGER NOT NULL REFERENCES message(id),
  source        TEXT NOT NULL,     -- account id it was first fetched from
  size_bytes    INTEGER NOT NULL
);
CREATE INDEX message_variant_by_message ON message_variant(message);

-- A message as it exists in an account (a Gmail message, a Graph item).
-- An account may hold several copies of one logical message.
CREATE TABLE mail_entry (
  id           INTEGER PRIMARY KEY,
  account_id   TEXT NOT NULL REFERENCES account(id),
  external_id  TEXT NOT NULL,      -- Gmail message id / Graph message id
  message      INTEGER NOT NULL REFERENCES message(id),
  variant      TEXT NOT NULL REFERENCES message_variant(sha256),
  thread_id    TEXT,               -- Gmail threadId / Graph conversationId
  received_at  INTEGER NOT NULL,   -- unix ms (Gmail internalDate)
  key_unknown  INTEGER NOT NULL    -- (V0074) a push moved it without telling
               DEFAULT 0,          -- its new key: left out of pushes and
                                   -- read-backs until a sync re-keys it (§6.6.5)
  UNIQUE (account_id, external_id)
);
CREATE INDEX mail_entry_by_message ON mail_entry(message);
CREATE INDEX mail_entry_by_thread ON mail_entry(account_id, thread_id, received_at, id); -- (V0016)

CREATE TABLE label (
  id           INTEGER PRIMARY KEY,
  account_id   TEXT NOT NULL REFERENCES account(id),
  external_id  TEXT NOT NULL,      -- Gmail label id ('INBOX', 'Label_1')
  name         TEXT NOT NULL,
  system       INTEGER NOT NULL,   -- provider-defined (0/1)
  -- (V0050) 'tag', 'mailbox' or 'folder': where an entry is (§6.6).
  kind         TEXT NOT NULL DEFAULT 'tag',
  -- (V0017) Kept by triggers (below): the conversations with the label,
  -- and those of them unread, as §4 counts them.
  conversations        INTEGER NOT NULL DEFAULT 0,
  unread_conversations INTEGER NOT NULL DEFAULT 0,
  UNIQUE (account_id, external_id)
);

-- Label membership of an entry: a field (§6.6.1) of each (entry, label),
-- Field<bool> stored as columns (V0073), its known_at the account's
-- `labels_known_at`. Read and starred state are labels too (UNREAD,
-- STARRED). A row that says nothing (neither desired nor observed, no
-- opinion, no push) is deleted.
CREATE TABLE entry_label (
  entry      INTEGER NOT NULL REFERENCES mail_entry(id) ON DELETE CASCADE,
  label      INTEGER NOT NULL REFERENCES label(id) ON DELETE CASCADE,
  desired    INTEGER NOT NULL,     -- shown
  observed   INTEGER NOT NULL,     -- as the provider has it, last seen
  -- (V0018) The op whose opinion `desired` is, until it is reconciled:
  -- the outbox's item it belongs to.
  desired_by INTEGER REFERENCES tx_log(id) DEFERRABLE INITIALLY DEFERRED,
  decision   TEXT,                 -- (V0073) a Decision's JSON: refused, …
  push       TEXT,                 -- (V0073) {attempt, straggler, check},
                                   -- NULL when none
  PRIMARY KEY (entry, label),
  CHECK (desired OR observed OR desired_by IS NOT NULL OR push IS NOT NULL),
  CHECK (desired_by IS NOT NULL OR (desired = observed AND decision IS NULL))
);
CREATE INDEX entry_label_by_label ON entry_label(label, entry) WHERE desired;
CREATE INDEX entry_label_reconciling ON entry_label(entry)
  WHERE desired_by IS NOT NULL OR push IS NOT NULL;

-- (V0017) Label counts, kept as entries change rather than counted when
-- asked. A view says how an entry counts now (`entry_label_counted`: per
-- desired label, its conversation and whether it is unread, Trash and
-- Spam hiding it from other labels); `counted_label` holds how it counted
-- last, and `label_conversation(label, conversation, entries, unread)`
-- the sums per conversation. Triggers on changes to `entry_label`
-- (insert, delete, `desired`) and `mail_entry` (delete, `thread_id`)
-- queue the entry in `entry_recount`, whose trigger takes away how it
-- counted last and adds how it counts now, moving `label`'s counts where
-- a conversation's sum leaves or reaches 0. (Not a pair of before and
-- after triggers: an upsert that updates fires BEFORE INSERT ones too.)

-- (V0086) Each conversation's labels, in FTS5 indexes (§8.7), kept as
-- entries change: a row per conversation of a scope, its tokens the
-- labels some entry of it in the scope has (`l<id>`), its account
-- (`a<hex>`) and `all`, its rowid its newest entry's, as lists order
-- them: `received_at / 1000 * 2^30 + id`. `mail_conversation_kept` (of
-- entries in neither Trash nor Spam), `_anywhere`, `_trash`, `_spam`
-- (of entries with their account's label). Contentless; they mirror
-- `mail_conversation_row(account_id, conversation, kind, key, tokens)`,
-- by its triggers, which the rest keeps: an entry added raises its
-- conversation's keys, a label added (not Trash's or Spam's) adds its
-- token; anything else (an entry or a label taken away, an entry's
-- thread or time changed, Trash or Spam) queues the conversation in
-- `mail_conversation_reindex`, whose trigger makes its rows anew. An
-- entry beyond 2^30, or a time beyond 2^33 seconds of 1970, is refused.

-- Full-text index, one row per logical message (rowid = message.id).
CREATE VIRTUAL TABLE message_fts USING fts5(
  subject, from_addr, from_name, to_addrs, cc_addrs, body_text,  -- cc: V0031
  tokenize = 'unicode61 remove_diacritics 2',
  prefix = '1 2 3'                                               -- V0009
);

-- ── matrix (V0004; §9) ───────────────────────────────────────────────
-- Local ids, never reused. Rooms and events as synced; messages being
-- sent. Events are in sync order, which is also the timeline's.
CREATE TABLE matrix_room (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id   TEXT NOT NULL REFERENCES account(id),
  room_id      TEXT NOT NULL,        -- !opaque:server
  name         TEXT NOT NULL,        -- display name, as the SDK computes it
  encrypted    INTEGER NOT NULL,
  sound        TEXT,                -- Element's notification sound (V0087; §9.5)
  read_up_to   INTEGER REFERENCES matrix_event(id), -- desired read marker
  read_pushed  INTEGER REFERENCES matrix_event(id), -- last receipt sent/seen
  membership_field TEXT NOT NULL,    -- Field<Membership> as JSON (§6.6, §9.7; V0071)
  -- generated from it: membership ('joined' | 'invited' | 'left', as had),
  -- desired and membership_by (asked for, and by which op, while pending),
  -- membership_decision (a refusal waiting for the user)
  pins_known_at INTEGER NOT NULL,    -- of events with no matrix_room_pin row (V0075)
  UNIQUE (account_id, room_id)
);
CREATE TABLE matrix_room_pin (  -- an event pinned, or asked about (V0075; §9.5)
  room         INTEGER NOT NULL REFERENCES matrix_room(id),
  event        TEXT NOT NULL,        -- its Matrix id; it need not be stored
  field        TEXT NOT NULL,        -- Field<bool> as JSON (§6.6)
  pos          INTEGER,              -- its place in m.room.pinned_events, as observed
  -- generated from it: desired, desired_by (the opinion), decision
  PRIMARY KEY (room, event)
);
CREATE TABLE matrix_event (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  room         INTEGER NOT NULL REFERENCES matrix_room(id),
  event_id     TEXT NOT NULL,
  sender       TEXT NOT NULL,
  sender_name  TEXT,
  ts           INTEGER NOT NULL,     -- origin_server_ts
  type         TEXT NOT NULL,
  msgtype      TEXT,                 -- of m.room.message
  body         TEXT,                 -- of m.room.message
  raw_json     TEXT NOT NULL,        -- the event, decrypted if it could be
  encryption   TEXT NOT NULL,        -- 'none' | 'decrypted' | 'undecryptable'
  pos          INTEGER NOT NULL,     -- where it is in the timeline (V0028, §9.2)
  UNIQUE (room, event_id)
);
-- A room's messages not redacted (V0088): by which its preview's fallback,
-- the latest of them of the main timeline or a followed thread (§12.13), is found without walking
-- the redactions and redacted messages after it. The preview alone says
-- `redacted = 0`, which implies it: other queries (`NOT redacted`) keep
-- the sparser indexes, or the times', they find their messages by.
CREATE INDEX matrix_event_previews ON matrix_event(room, pos)
  WHERE type IN ('m.room.message', 'm.room.encrypted') AND redacted = 0;
-- Each sender of an event stored, by each name it was stored with (''
-- of none), kept by triggers on matrix_event as events are stored or
-- named (V0083): what `from:` finds senders by (§8.7), of whose messages
-- matrix_event_messages_of_sender (sender, room) finds those of each room.
CREATE TABLE matrix_sender (
  sender TEXT NOT NULL,
  name   TEXT NOT NULL,
  PRIMARY KEY (sender, name)
) WITHOUT ROWID;
CREATE TABLE matrix_gap (      -- events missing before an event (V0028)
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  room         INTEGER NOT NULL REFERENCES matrix_room(id),
  before_event INTEGER NOT NULL UNIQUE REFERENCES matrix_event(id)
);
CREATE TABLE matrix_send (     -- (V0023: was matrix_outbox)
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  room         INTEGER NOT NULL REFERENCES matrix_room(id),
  body         TEXT NOT NULL,
  queued_at    INTEGER NOT NULL,
  wanted       INTEGER NOT NULL,     -- desired, as mail_send's (§6.7)
  desired_by   INTEGER NOT NULL REFERENCES tx_log(id),
  state        TEXT NOT NULL,        -- 'queued' | 'sending' | 'sent' | 'refused'
                                     -- | 'taking_back' | 'taken_back' (V0037, §9.3)
  error        TEXT,                 -- why refused, or refused taking back (V0037)
  event_id     TEXT,                 -- set if sent, but of a member's change (V0029)
  synced       INTEGER NOT NULL      -- the event is synced: out of the outbox
);
-- What is being written to a room (V0077, §7.6): a box's text as typed,
-- edited as a draft's (§7.2); a box never written to has no row.
CREATE TABLE matrix_draft (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  room      INTEGER NOT NULL REFERENCES matrix_room(id),
  thread    INTEGER REFERENCES matrix_event(id), -- its root; NULL: the room's box
  revision  INTEGER NOT NULL,          -- edits so far
  text      TEXT NOT NULL,
  reply_to  INTEGER REFERENCES matrix_event(id)
);
CREATE UNIQUE INDEX matrix_draft_box ON matrix_draft(room, coalesce(thread, 0));
CREATE TABLE matrix_draft_attachment ( -- as draft_attachment (§7.4)
  id     INTEGER PRIMARY KEY AUTOINCREMENT,
  draft  INTEGER NOT NULL REFERENCES matrix_draft(id),
  blob   TEXT NOT NULL,
  name   TEXT NOT NULL,
  mime   TEXT NOT NULL,
  size   INTEGER NOT NULL
);
-- Full-text index of events' text (V0082), rowid = matrix_event.id:
-- an edit's new text, any other's body, none of one redacted (the view
-- matrix_event_text). Contentless, tokenized as message_fts; triggers
-- on matrix_event keep it, whatever writes.
CREATE VIRTUAL TABLE matrix_event_fts USING fts5(
  text, content = '', contentless_delete = 1,
  tokenize = 'unicode61 remove_diacritics 2', prefix = '1 2 3'
);

-- ── calendar (M365; as built, V0012, V0054; §10) ─────────────────────
-- A series' master, which calendar views list only in their delta (V0054):
-- its JSON, as delta sends it with the series, says how it recurs and
-- fills its occurrences in (§10.1); a change to the series is desired of
-- it (§10.4).
CREATE TABLE calendar_series (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id       TEXT NOT NULL REFERENCES account(id),
  external_id      TEXT,              -- Graph id; NULL while being created
  transaction_id   TEXT,              -- Graph's, of one uplink creates
  raw              TEXT,              -- the master's JSON, once sent
  desired          TEXT,              -- JSON: to create, fields edited, or delete
  desired_by       INTEGER REFERENCES tx_log(id),
  desired_refused  TEXT,              -- why the provider refused it
  UNIQUE (account_id, external_id),
  UNIQUE (account_id, transaction_id)
);
-- One row per event *instance*, as a Graph calendar view lists them:
-- single events, and each occurrence or exception of a series. Its
-- columns are as shown: what is desired of it, or of its series, over
-- what the provider has (`raw`).
CREATE TABLE calendar_event (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id      TEXT NOT NULL REFERENCES account(id),
  external_id     TEXT,                     -- Graph id; NULL while being created
  transaction_id  TEXT,                     -- Graph's, of one uplink creates (V0054)
  series_id       INTEGER REFERENCES calendar_series(id),  -- if recurring (V0054)
  exception       INTEGER NOT NULL,         -- an occurrence changed from its series
  subject         TEXT NOT NULL,
  location        TEXT NOT NULL,
  preview         TEXT NOT NULL,            -- bodyPreview
  start_ts        INTEGER NOT NULL,         -- ms since the epoch, UTC
  end_ts          INTEGER NOT NULL,
  all_day         INTEGER NOT NULL,         -- then start/end are UTC midnights
  cancelled       INTEGER NOT NULL,         -- isCancelled (V0046)
  show_as         TEXT NOT NULL,            -- showAs: free, tentative, busy, …
  response_field  TEXT NOT NULL,            -- Field<EventResponse> as JSON (§10.3; V0072)
  -- generated from it: response (responseStatus.response, as Graph has it),
  -- desired_response (shown), response_by (the op asking, while pending),
  -- response_decision (a refusal waiting for the user)
  join_url        TEXT,                     -- its online meeting's (V0047)
  reminder        INTEGER,                  -- minutes before; NULL: none (V0048)
  modified_ts     INTEGER NOT NULL,         -- lastModifiedDateTime, ms (V0051)
  raw             TEXT,                     -- the event's Graph JSON; NULL while being created
  desired_response TEXT,                    -- an answer pending (V0049, §10.3)
  response_by     INTEGER REFERENCES tx_log(id),
  response_refused TEXT,
  desired         TEXT,                     -- as calendar_series' (V0054, §10.4)
  desired_by      INTEGER REFERENCES tx_log(id),
  desired_refused TEXT,
  UNIQUE (account_id, external_id),
  UNIQUE (account_id, transaction_id)
);
CREATE INDEX calendar_event_by_start ON calendar_event(start_ts);
-- The window listed and its delta link: {start, end, delta_link}.
CREATE TABLE calendar_sync (
  account_id      TEXT PRIMARY KEY REFERENCES account(id),
  state           TEXT NOT NULL
);

-- ── TODOs (local-only MVP; as built, V0005) ──────────────────────────
-- Ids are never reused (AUTOINCREMENT): log entries refer to them.
CREATE TABLE todo (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  title       TEXT NOT NULL,
  notes       TEXT NOT NULL,
  due         TEXT,                  -- a date, YYYY-MM-DD; no time of day
  done_at     INTEGER,               -- unix ms; NULL while open
  -- The message it was flagged from (§11.2). Message rows are never
  -- deleted (entries are), so the link holds.
  message     INTEGER REFERENCES message(id),
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  -- The room's message it was flagged from, likewise (V0079): event rows
  -- are never deleted either. Of one or the other, or of neither.
  room_event  INTEGER REFERENCES matrix_event(id)
);
CREATE INDEX todo_by_message ON todo(message) WHERE message IS NOT NULL;
CREATE INDEX todo_by_room_event ON todo(room_event) WHERE room_event IS NOT NULL;

-- ── drafts (local-only MVP) ──────────────────────────────────────────
-- Edited only through draft ops (§7); history lives in tx_log.
CREATE TABLE draft (
  id             TEXT PRIMARY KEY,          -- chosen by the creating client
  account_id     TEXT NOT NULL,             -- configured account sent from
  revision       INTEGER NOT NULL,          -- edits so far (§7.2)
  from_addr      TEXT NOT NULL,             -- an identity's address as typed,
                                            -- '' for the account's (§8.5)
  to_addrs       TEXT NOT NULL,             -- address lists as typed
  cc_addrs       TEXT NOT NULL,
  bcc_addrs      TEXT NOT NULL,
  subject        TEXT NOT NULL,
  body           TEXT NOT NULL,             -- HTML or plain text
  format         TEXT NOT NULL DEFAULT 'html' CHECK (format IN ('html', 'plain')),
  format_revision INTEGER NOT NULL DEFAULT 0, -- revision of the last format change
  in_reply_to    INTEGER REFERENCES message(id),
  updated_at     INTEGER NOT NULL
);

-- ── sends (§6.7) ─────────────────────────────────────────────────────
-- Mail only; Matrix sends get their own table, as their payload and
-- reconciler differ. Ids are never reused: log entries refer to them.
-- (V0019: was mail_outbox; sends are kept once synced.)
CREATE TABLE mail_send (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id     TEXT NOT NULL,
  draft          TEXT NOT NULL,             -- JSON: the draft as sent
  message_id     TEXT NOT NULL UNIQUE,      -- generated when queued
  delay_ms       INTEGER NOT NULL,          -- the send delay queued with
  not_before     INTEGER NOT NULL,          -- unix ms
  wanted         INTEGER NOT NULL,          -- desired: 0 once cancelled while it can't be taken back
  desired_by     INTEGER NOT NULL REFERENCES tx_log(id), -- the op that set `wanted`
  state          TEXT NOT NULL,             -- 'queued' | 'sending' | 'unknown' | 'sent' | 'refused'
  attempted_at   INTEGER,                   -- unix ms: when the last attempt began
  provider_draft TEXT,                      -- Gmail, M365: the draft it is sent as (§8.2, §8.4)
  provider_thread TEXT,                     -- Gmail: that draft's thread
  provider_copy  TEXT,                      -- Gmail: its copy's message id, as Gmail told
  error          TEXT,                      -- set iff refused or unknown: why
  message        INTEGER REFERENCES message(id), -- set iff sent: the local copy
  synced         INTEGER NOT NULL           -- the provider's copy is observed, or can't be told
                                            -- (§8.2): out of the outbox
);

-- ── the log ─────────────────────────────────────────────────────────
-- Every change to uplink's state, in commit order (§6). User ops carry
-- their inverse; observations of external state (account_id set) have
-- none. Doubles as the event stream (§5.3).
CREATE TABLE tx_log (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  ts             INTEGER NOT NULL,          -- ms since epoch
  account_id     TEXT,                      -- NULL: user op; else the account observed
  description    TEXT NOT NULL,             -- human string, e.g. 'archived 12 messages'
  op_type        TEXT NOT NULL,             -- op / observation kind
  op_json        TEXT NOT NULL,             -- op / observation payload
  inverse_type   TEXT,                      -- inverse op kind
  inverse_json   TEXT,                      -- inverse op payload
  events_json    TEXT NOT NULL,             -- JSON array of the ServerEvents produced
  undone_by      INTEGER REFERENCES tx_log(id), -- set once this entry is undone
  undoes         INTEGER REFERENCES tx_log(id), -- set if this entry is an undo
  CHECK ((account_id IS NULL) = (inverse_type IS NOT NULL)),
  CHECK ((inverse_type IS NULL) = (inverse_json IS NULL)),
  CHECK (account_id IS NULL OR (undone_by IS NULL AND undoes IS NULL))
);
CREATE INDEX tx_log_by_ts ON tx_log(ts DESC);
```

### 4.4 Schema design notes

- **Message identity is the Message-ID, globally.** The same email in
  Gmail and M365 is one logical message (for a unified inbox) with
  per-account state in `mail_entry`. Every distinct copy is a
  `message_variant`; re-fetching identical bytes is idempotent (same
  sha256). Gmail rejects mail without a valid Message-ID, so a missing one
  is rare, but other paths can deliver it.
- **Merging is checked, not assumed.** A new variant joins an existing
  message only if it agrees on `Date:` (exact) and the sender address —
  where a mailing list rewrote `From:` for DMARC (`List-Id` present), on
  the original sender (`X-Original-From` / `Reply-To`). A variant that
  fails the check is a Message-ID *collision* (spam, broken clients): it
  becomes its own logical message under a synthetic Message-ID
  `<sha256@variant.uplink.invalid>` and the collision is logged. Variants
  without a Message-ID get the same synthetic form, so they never merge
  with anything. The preferred variant is the first one stored, so a
  later colliding copy cannot replace what is displayed.
- **Entries.** A `mail_entry` is a message as it exists in one account
  (a Gmail message, a Graph item), keyed by the provider's id; an account
  may hold several copies of one logical message. Labels attach to
  entries, since providers label their copies independently.
- **Accounts are recorded by their first observation** (`account.kind`,
  `sync_state`), so that every change to the database is a log entry;
  their configuration (address, credentials) stays in the YAML.
- **Variants are addressed by hash**: `mail/<sha256[0:2]>/<sha256>.eml`,
  so no path is stored. Message-IDs are stored without angle brackets.
- **No threads table.** `thread_id` is per account in `mail_entry`. Threading
  is whatever the provider tells us (Gmail `threadId`, M365 `conversationId`):
  Gmail's own grouping, subject-based included, and its cap of 100
  messages a thread. We don't synthesize threads when the provider
  doesn't give them; an entry without one is a conversation by itself.
- **Lists are of conversations**, as Gmail's are (in its Conversation
  view, the only one uplink has), and every list is a query (§8.7), as
  in notmuch: the Inbox is `in:inbox`. A conversation is the entries of
  one account's thread in the list's *scope* (in a query that names
  Trash or Spam, the entries with that label; with `in:anywhere`, all;
  in any other, those in neither). A list holds the conversations with
  an entry that matches, ordered by their newest entry in scope, which need
  not be on it itself: a reply the user sent brings a conversation in the
  Inbox to the top. Label counts are of conversations too.
- **Flags are labels.** Gmail already models read and starred as system
  labels (`UNREAD`, `STARRED`), so there is one desired/observed
  mechanism, not two. M365's `isRead` and flag status will map onto the
  same labels.
- **Soft delete is label removal, not `message` deletion.** The
  raw `.eml` stays on disk forever (invariant 4). An entry the provider
  deleted is removed with its labels, but its message and variants stay.
  Hard delete is deferred — see ROADMAP.
- **`tx_log` carries forward AND inverse.** Recorded inside the same SQLite
  transaction as the apply. The inverse is the inverse *edit* (§6.2), not a
  snapshot of pre-state.
- **`undone_by` / `undoes`** form pairs: when entry A is undone, a new entry
  B is appended with `B.undoes = A.id`, and a separate update sets
  `A.undone_by = B.id`. Both updates happen inside one transaction. Redo
  of an undo is a normal new op with `undoes = B.id`.

### 4.5 Body-text extraction for FTS

The fetch path writes the `.eml`, then parses it with `mail-parser`
(stalwartlabs) — outside the writer lock, before recording the
observation — taking the first `text/plain` part, or else the first
`text/html` part converted by mail-parser's own HTML-to-text. The
observation inserts the `message_fts` row (headers + the first 64 KB of
body text) when it creates the logical message; the preferred variant
never changes, so neither does the row. Parsing takes milliseconds and
fetching dominates, so no separate indexing queue is needed. The parsed
fields are not part of the recorded observation: they are derived from
the `.eml`.

---

## 5. Wire protocol (WebSocket)

### 5.1 Transport

- One WebSocket per browser tab. Path: `/ws`. Subprotocol: `uplink.v1`.
- Authenticated by the session cookie (§13.1), which the browser sends
  with the upgrade. Once its session is over, the server closes the
  connection with code 4003, before any more of its requests are done; the
  client, which then finds `GET /api/session` refused, goes to the login
  page.
- Messages are JSON text frames (UTF-8). No binary frames in MVP. Binary
  payloads (attachments, images) go through HTTP under `/api/...`.
- App-level heartbeat: client sends `{"type":"ping","seq":N}` every 30 s;
  server responds `{"type":"pong","seq":N}`. Server closes after 60 s of
  silence.
- Versioned by `Hello`'s `version`: a hash (FNV-1a, 64 bits) of the wire
  types' TypeScript declarations (`uplink_protocol::typescript`), which
  `web/src/generated/protocol.ts` ends with as `PROTOCOL_VERSION` (the
  `protocol-ts` check keeps it current). Any change to the types changes
  it, with nothing to remember to bump. A server speaking another closes
  the connection with code 4002; the client, a page of another build,
  reloads itself rather than reconnecting (it would be refused again,
  each time, as a tab left open across an upgrade was, every second).

### 5.2 Message shape

All messages use a tagged enum discriminator. In Rust:

```rust
// crates/uplink-protocol/src/lib.rs

#[derive(Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum WsClientMsg {
    Ping { seq: u64 },
    /// First message after connection: the protocol version the client
    /// speaks (§5.1), and the last entry it saw, if it wants to resume.
    Hello { version: String, since: Option<TxLogId> },
    /// Request/response: the matching reply carries the same request_id.
    Request { request_id: u64, body: ClientRequest },
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum WsServerMsg {
    Pong { seq: u64 },
    /// Reply to Hello (see §5.3).
    Welcome { cursor: TxLogId, resumed: bool },
    Response { request_id: u64, body: ServerResponse },
    RequestFailed { request_id: u64, error: ServerError },
    /// A log entry, as committed; replayed or live.
    Entry { entry: LogEntry },
}

pub struct LogEntry {
    pub id: TxLogId,
    pub ts: i64,
    pub source: Source,          // User | Account { id }
    pub description: String,
    pub op_type: String,
    pub undoes: Option<TxLogId>, // set on undo entries
    pub events: Vec<ServerEvent>,
}
```

Payloads nest under `body` rather than being `#[serde(flatten)]`ed: they
are tagged enums themselves, and their `type` tag would collide with the
envelope's.

`ClientRequest`, `ServerEvent`, `ServerResponse` are
themselves tagged enums; per-domain variants live in domain submodules
(`protocol::mail::*`, `protocol::matrix::*`, …) and are re-exported.

### 5.3 Replay

Clients follow the log: the cursor is the id of the last entry received,
and it means the same thing across server restarts. On
`Hello { since: Some(id) }`, the server replies `Welcome { resumed: true }`
followed by every entry after `id` read from SQLite, then live ones. It
replies `Welcome { resumed: false, cursor }` instead when the client says
`since: None`, is more than 4096 entries behind, or names an id the log
never had; the client then discards its state, reloads, and adopts
`cursor` as its position.

The session subscribes to the hub's live fan-out *before* reading the log,
and skips live entries it already replayed, so nothing committed in
between is lost. A session that falls further behind the live fan-out
than it buffers is closed; the client reconnects and resumes.

### 5.4 Event types (MVP)

`ServerEvent` variants by domain:

- **Mail**: `EntriesAdded`, `EntriesRemoved { entries, conversations,
  remaining }` (the keys of the conversations they were of, gone or held
  still by an entry of each `remaining`, so that what lists them is
  checked again of those alone), `LabelsChanged` (desired
  and observed membership per entry and label), `LabelListChanged`,
  `ImageRuleChanged { rule, always }` (§8.9).
  Events carry ids, not content, since they are stored in the log;
  clients query what they display. As the log is replayed, a change to
  an event's shape migrates the recorded ones too (V0022 did, for
  `OutboxChanged`).
- **Matrix**: `RoomsChanged { rooms }` (appeared, or name, membership,
  unread count or read marker changed), `TimelineAdded { room, events }`
  (appended to the timeline), `TimelineChanged { room, events }` (what
  those events show changed: they were edited, reacted to or redacted,
  or what they reply to was; §9.2), `MatrixSendsChanged { rooms }` (their
  sends were added, changed state or went), `RoomDraftEdited { at,
  revision, splice }` and `RoomDraftsChanged { rooms }` (what is being
  written to them, §7.6).
- **Calendar**: `CalendarEventAdded`, `CalendarEventRemoved`,
  `CalendarEventChanged`.
- **To-dos**: `TodosChanged { todos }` (added, edited or deleted; the
  client lists them again, as it does drafts).
- **Seen**: `SeenChanged` — places were seen, or no longer (§12.15),
  so what is unseen changed: what `dot` badges hold (§12.14) and windows
  of the unseen list, which are derived anew of it. Items are not of
  it, so windows of items are not checked again.
- **Draft**: `DraftEdited { draft, revision, field, splice }` and
  `DraftFormatChanged { draft, revision, format, body }` (§7.2), and
  `DraftsChanged { drafts }` when drafts are created or deleted.
- **Outbox**: `OutboxChanged { accounts }` — something not yet reconciled
  in those accounts was added, changed state or went (§6.6); clients
  showing the outbox ask for it again.
- **Config**: `ConfigChanged { section }`.

`ClientRequest` variants (MVP):

- `ListAccounts` — mail accounts with their labels and counts, and,
  until an account's first listing is done, how far it has got: the
  messages stored of `listing_total`, which the nav shows as a
  percentage; its tooltip estimates the time left, from the pace the
  count rose at over the last ten minutes the page saw.
- `ListEntries { query, after, limit }` — a page of the conversations a
  query lists (§4, §8.7), in every account, newest first: a label's is
  `account:… label:…`, every account's Inbox `in:inbox`, an account's All
  Mail (§8.1) `account:…`, and a search the user's query. Each has its
  newest entry in full, the others' ids, messages and labels (enough to
  act on them and follow label changes), its senders, and whether any
  has attachments; a page ends at its last conversation's newest entry.
  The response says the list's scope, as labels an entry has one of or
  none of: which of a conversation's entries the list shows. A query
  that does not parse, or names a label or account there is none of, is
  `Invalid`, with why. The client's lists subscribe instead (§5.7).
- `CountConversations { query }` — how many conversations a query
  lists, as a search does, loaded or not: the toolbar's offer to select
  every match.
- `ListConversation { entry }` — the entries of the entry's conversation,
  in Trash and Spam too (the client keeps the list's scope), oldest
  first: the conversation view's.
- `ListMessageEntries { message }` — a message's entries, in every
  account: a to-do's message.
- `LoadMessage { message }` — headers, the text body, and the sanitized
  HTML body if there is one, its remote images' hosts (with how many
  of each), how many likely tracking pixels it has, and the user's rules
  that show its images unasked (§8.9).
- `ListRooms` — Matrix accounts and their rooms with unread counts;
  `ListTimeline { room, page, limit }` — the latest events, or those
  before or after one, oldest first, each with what is folded into it
  (§9.2), and, of a page that reaches the end (the latest, or one after
  an event that is not full), the room's sends not yet synced back,
  which follow it: with the events, so that a send synced back shows as
  one or the other, never both or neither; `ListRoomEvents { room, events }` — those of the events the
  timeline lists, as it lists them (for `TimelineChanged`);
  `ListEdits { room, event }` — a message's edits, oldest first, for its
  edit history; `ListThread { room, root }` — a thread (§9.2);
  `ListPinned { room }` — of the room's pinned events, those stored and
  listed, in the order pinned (§9.5);
  `PreviewUrl { room, event, url }` — a link's preview (§9.8);
  `ListImagePacks { room }` — the image packs the room offers (§9.9);
  `ResolveRoomAlias { account, alias }` — the room an address is of
  (§9.7);
  `SearchRoom { room, query, before, limit }` — the room's messages
  (of the main timeline and its threads, not deleted) the query, of the
  query language (§8.7), matches as a room's messages decide it: its
  words of their text, or an edit's (by `matrix_event_fts`, as mail's
  words are matched), not the room's name; newest first, a
  page at a time, and whether there are more. Messages are stored
  decrypted, so encrypted rooms are searched too.
- `Undo { tx_log_id }`; `ListHistory { before, limit }` — the user's
  ops, newest first, each with the entry that undid it, if any (§6.3).
- `ListDrafts` — all drafts. `ListOutbox` — per account, its push
  error, if failing, and what is not yet reconciled (§6.6), by the kind
  of account: of mail, label changes grouped by the op that made them
  (its description, the entries left, how many refused, with their
  reasons) and sends; of Matrix, sends, rooms being joined or left (with
  the op that asked, and the refusal), and the rooms whose read receipt
  is still to send; each with its state. The server lists both kinds in
  one read, so as of one log position.
- One request per op kind the client can dispatch, answered with the
  tx_log id: `ActOnConversations { conversations, action }` does an
  action to conversations (§12.8), as one `SetLabels` op: the
  conversations as a list shows them (each its entries in the list's
  scope), or every one a query lists, as a search does, when the op is
  done; `ModifyLabels { entries, add, remove }` changes labels of
  entries (mark unread from a message on); `CreateDraft`, `EditDraft { draft, revision,
  field, splice }`, `SetDraftFormat { draft, revision, format }`,
  `DeleteDraft`, `SendDraft`, `CancelSend { item }`,
  `KeepSent { item }` (§6.7, §7); `KeepObserved { op }` — a refused
  change taken back to what the provider has (§6.6); `AlwaysShowImages
  { rule, always }` (§8.9);
  `SendMatrixMessage { room, key, content }`, `CancelMatrixSend { item }`,
  `KeepMatrixSent { item }`,
  `ListRoomDrafts`, `EditRoomDraft { at, revision, splice }`,
  `SetRoomDraftReply { at, reply_to }`, `AttachToRoomDraft { room, blob,
  name, mime }`, `DetachFromRoomDraft { room, attachment }` (§7.6),
  `MarkRoomRead { room, event }`, `ChangeMembership { room, change }`,
  `OrderSpaces { changes }` (§9).

Query responses carry `as_of`, the last log entry they reflect; `Undone`
and `Dispatched` reflect the log up to their own entry. The session sends
every entry up to that position before the response, and only later ones
after it, so a client replaces its state with a response and applies every
entry that follows on top, without comparing ids. (Requests are handled
one at a time per session, and the hub publishes in commit order, so the
session only ever waits for entries already committed.)

---

### 5.5 Notices

What is only of the moment — who is typing, that members sent read
receipts, that the account's devices or keys changed, that the home view's buckets were
configured anew — is not logged:
the server pushes it to the sessions connected as `Notice { notice }`,
live only, never replayed. A session that falls behind the notices skips
those it missed. A client that reconnects forgets what notices told it
(no one is typing) and loads again what they invalidate. Requests of the
moment (`SetTyping`) are not ops either: they answer `Done` and log
nothing, and queries of state not logged (`ListReceipts`, `ListMembers`) are not
positioned in the log, so a client loads again after one in flight when
told of a change meanwhile.

State derived from the log, which every session needs as it is, is
pushed rather than asked for: the badges (§12.14), as `Badges { badges }`
right after `Welcome`, and again whenever they change. The server
derives them once, for every session (`uplink_realtime::Hub` keeps them),
before it serves any.

### 5.6 Requests: local now, remote later

A session handles its requests one at a time, in the order sent: each
request's ops commit before the next is looked at, so ops sent without
waiting for each other's answers (starring and unstarring, typing and
stopping) take effect in that order. So that no request holds up those
after it (nor the pings: a session waiting on one is not reading), what a
request does at once is local only — the database, the clients' own
stores — and never waits on anything remote. Ops are desired state
(§6): they record what is wanted, and tasks of their own carry it out
remotely, in order.

A request that needs a homeserver's answer (`PreviewUrl`, `FillGap`,
`ListMembers`, `GetMatrixSecurity` and the requests answered with the
security state, `CreateMatrixRoom`, `StartDirectChat`, `JoinMatrixRoom`,
`ResolveRoomAlias`, `ImportRoomKeys`) does its local part (checks, reads) in turn, then
hands what waits on the homeserver to a task of its own, and the session
goes on; it answers when the task is done, as `Answer::Later`. Responses
thus come in any order, as the client already takes them, by
`request_id`; one to a request the client no longer cares for, it drops.
The task runs to its end even if the session ends first, so that what it
stores (a gap's events) is not lost: it reaches the client through the
log, and a client that lost the connection asks again what it still
wants (§12.3). What waits remotely and must keep its order is desired
state instead (`SetTyping`, §9.5). A request answered later is still
positioned in the log as one answered at once (§5.4).

### 5.7 Subscriptions

A list the client shows — a search, a label's, the Inboxes', an
account's All Mail (`is:mail …`), a bucket of home (§12.13) — is a
subscription to its query, which the server keeps current, sending only
what changed of it. `Subscribe { subscription, query, unknown, limit }`
opens it: its window, the first `limit` items of what the query matches,
as `ListItems` lists them (§8.7), answered `Window { as_of, change,
scope }`; `unknown` says what a label, tag or account no kind has means
in it: `invalid`, as in a search, where it is misspelt, or `false`, as
in home's buckets;
`Extend { subscription, limit }` widens the window by `limit` items, as
the client pages on, answered `Window` too; `Unsubscribe` closes it, as
does the connection's end. The id is the client's, new on its
connection. A page, or a widening, is of 500 items at most; a window
is of however many it was widened to.

A `change` is what changed of the window since the client was last
told: the items new to it or changed (`upserted`, each with its key,
which stays the same as it changes — a conversation's is its thread's —
and its position), the keys of those gone from it (`removed`),
whether the query matches more than it has, and, as `Items` says, the
rooms it looked through of which not the whole history is stored
(`partial_rooms`), which change as it is fetched. Applied to what the client
had, it gives what the window has now; the client orders the items by
position.

A window is of a listing, which the server shares: of each query (with
its `unknown`, and what it lists, `of`), one, of as many items as the
widest window of it, kept current once however many sessions, or tabs,
subscribe to it, and gone with the last of them. Home's windows (§12.13)
are pinned: listed from the server's start, and kept while no session
subscribes, so that a window of one is answered at once, as it is.
The server keeps, of each listing, its query, its size, the items it
lists, and what changed of the items since (`Changed`, of the events of
the entries committed: mail by its entries, rooms, to-dos; the events,
named only by their calendars, whole; of none, a draft's keystrokes);
the session keeps, of each window, its size, the items it last sent and
their scope.
As entries come, the server lists each listing again as of then, and,
for each window of it that changed, the session sends `WindowChanged {
subscription, change, scope }` after the entries it reflects. The scope
is sent with every item-window update, including when it changes on its
own, so the client opens conversations using the current listing's scope.
Of what it held, it checks again only what changed: what the query matches
of it (of mail, of the conversations of the entries named; of a query
naming a space, its rooms whole, as a room changed may change which
rooms it holds) takes its place, of as many as the window holds (and
one too many, to know if there are more), and what the query no longer
matches leaves; what comes after what it held is listed after it, to
fill it. It keeps the first item after what it holds: unchanged, it is
still the first after, so that there are more is known without listing
again; and of the rooms it looked through not whole, those of the rooms
that did not change are as they were. Each minute it checks again what time alone moves (`time`):
of every query, its to-dos (into `due:today`) and events (as of now)
whole, and of a query bounded by a time (`newer_than:`), its mail and
rooms whole too. After an event the log does not name items by (entries
removed, a label list changed, a place seen, §12.15), it lists each
whole. Each listing records the Home configuration used to resolve
its query. When next listed under a different configuration, it is listed
whole. `HomeChanged` makes every window due for a full relist. The server
checks pending notices before choosing each listing job. It lists
windows one at a time, in turn, those wanted first (new, or
widened), then those due longest, each due once however many entries
came; a listing reads what changed, not the window. So the client
needs no reloads, and neither judges what a query matches, nor
truncates what it has paged through: a window has exactly the first
items it was widened to, whatever comes and goes before them; an item
after it is not sent, so a client showing a page while thousands of
messages are first synced is sent only what changes of that page.

A window is of items, or, with `of: unseen`, of the messages the query
matches that are unseen (§12.15), as notifications want (§12.16), where
home wants conversations: each message as the query matches it within
its item (§8.7: `has:(…)` of its conversation or room, a room's own
terms holding of its messages), newest first by its own time (an
entry's receipt, a message's `ts`), keyed by its entry or event, with
its item's key, and as the client shows it (an entry's sender, subject
and snippet; a room's name, a message's sender and text, as last
edited). Messages are mail's entries, and a room's messages and its
invitation (§9.5); to-dos and events have none, so such a window never
has them. It changes as an item window does: an edit upserts its
message, and what is read, archived, redacted or seen leaves.

Windows are of their connection. On a new one, resumed or not, the
client subscribes anew, from the first page: what it had of them is
void, and replaced (from the listing, if it is kept). A listing that
fails to list again because a label or bucket it names was deleted ends the sessions
of its windows (1011); subscribing anew lists anew, and is then
`Invalid`, which the client shows.

## 6. Transaction log & undo

### 6.1 The dispatcher

```rust
// crates/uplink-tx-log/src/lib.rs

pub trait Op: Serialize + DeserializeOwned + Send + 'static {
    /// Discriminator recorded in tx_log, e.g. "mail.archive".
    const KIND: &'static str;

    /// Apply within `tx`, computing the inverse from pre-state. On error,
    /// the transaction rolls back.
    fn apply(self, tx: &Transaction) -> Result<Applied>;
}

pub struct Applied {
    pub description: String,       // what it did, e.g. "Archived 3 messages"
    pub inverse: Inverse,          // Inverse::of(&some_op)
    pub events: Vec<ServerEvent>,  // broadcast after commit
}

impl Dispatcher {
    pub async fn dispatch<O: Op>(&self, op: O) -> Result<TxLogId>;
    pub async fn undo(&self, id: TxLogId) -> Result<TxLogId, UndoError>;
}
```

The dispatcher owns the single write connection. `dispatch` begins a
transaction, applies the op, inserts the tx_log row (forward and inverse
kind + JSON, and the events produced), commits, then publishes the entry
— while still holding the writer, so publication order equals commit
order. `observe(account, observation)` does the same for observations of
external state, which record no inverse; `undo` refuses them.

Key properties:

- **Op application and tx_log INSERT are in the same SQLite transaction.**
  If the op fails, no log entry; if the log INSERT fails, the op rolls back.
  Atomic.
- **Broadcast happens after commit.** Subscribers see only committed state.
- **The inverse is computed inside `apply`** from what the op actually
  changed. For mass operations this is one inverse describing all the
  per-row changes.
- **Op author writes the inverse.** No automatic introspection. Op-specific
  knowledge of which fields changed is encoded in `apply`.
- **The description comes from `apply`**, so it says what actually
  happened, in the user's terms (label names rather than ids, the count of
  messages that actually changed).
- **An op knows its own entry's id** (`this_entry(tx)`: ids are never
  reused and the dispatcher is the only writer, so it is the next one,
  which `record` asserts), so that state can name the op that set it, as
  pending changes do (§6.6).

### 6.2 Inverses

An inverse is itself an op: `Inverse::of(&op)` records its kind and JSON.
Op kinds are registered in a `Registry` by the crates that define them
(tx-log sits below the domain crates, so it cannot name their types).
Dispatch rejects an op whose inverse kind is unregistered, so every
recorded entry can be undone.

**An inverse performs the inverse edit only** — it never restores a
snapshot. Undoing "archive these 50" re-adds INBOX to exactly the messages
the archive removed it from; changes made to them since are untouched.
Edits that replace a value (set a field from A to B) record the value
they replaced, and their inverse expects to find B: if the value changed
again in the meantime, undo **refuses** with a conflict rather than
overwriting. This is the same conflict as in desired-state sync (§6.6);
a future UI may let the user pick which version to keep.

Ops change desired state, never provider state directly (§6.6), so every
inverse is itself just a desired-state change. Whether the provider can
still be brought in line is the reconciler's to find out, not the
inverse's to decide: un-sending a mail that has gone out is applied,
and shown in the outbox as irreconcilable until resolved (§6.6, §6.7);
a Matrix message is taken back as nearly as Matrix allows, by redacting
it (§9.3).

### 6.3 Undo

The `Undo { tx_log_id }` request:

1. Look up tx_log entry by id.
2. If `entry.undone_by IS NOT NULL`, error: already undone.
3. Construct an `Op` from `entry.inverse_json` (an `inverse_type` lookup
   in the registry).
4. Apply and record it like any op, with `undoes = entry_id`, and set
   `tx_log[entry_id].undone_by = new_id` — all in one transaction.

Redo of an undo is just "undo the undo entry". This means the user can
toggle back and forth.

The history view (`/history`, M10; linked below the accounts in the
nav, as of all of them) shows the outbox (§6.6), then lists the user's
ops, newest first,
from `ListHistory` (a partial index on `tx_log(id) WHERE account_id IS
NULL` keeps that quick however many observations syncing records), with
Undo on each not yet undone, and Redo on undo entries. The client loads
it once per connection and then applies the entries that follow: a
user's op goes on top, an undo marks the entry it undid. What views did
by being shown (§12.15) is listed dimmed.

### 6.4 Mass operations

A mass operation (e.g. "archive 50 selected messages") is a *single* Op,
not 50 ops. Its `apply` mutates 50 rows, computes a single inverse covering
the rows it changed, and produces one tx_log entry. The UI shows it as
"Archived 50 messages" with one Undo button.

Without this property, the undo log would be flooded with per-row noise
and undo would have to replay 50 entries to roll back one user gesture.

### 6.5 Which operations go through the dispatcher

**Every change to persistent state** is a log entry: user-initiated ops,
and observations of external state. User op examples:

- Marking message read/unread, archiving, labeling, deleting.
- Editing a draft (§7), sending mail, sending a Matrix message (§6.7).
- Creating, editing, completing a TODO.
- Flagging a message for follow-up (creates a linked TODO).

Observations (`Dispatcher::observe`, recorded with the observing
account): new mail arriving, Matrix events streaming in, calendar deltas,
and reconciler bookkeeping (§6.6). They have no inverse and cannot be
undone. Bulk ingest (e.g. the first sync of a mailbox) records one entry
per batch, not per message, and event payloads stay small (ids and
changed fields, not bodies), since they are stored.

Not log entries: read-only queries (search, load message body, load room
timeline).

### 6.6 Desired state, reconciliation and the outbox

Ops record what the user wants; they do not call providers. Everything
that mirrors a provider is stored twice: *desired* (set by ops) and
*observed* (what the provider was last seen to have):

- a mail entry's labels: its labels, folder, read and starred state;
- whether a mail or a Matrix message is sent (§6.7);
- a Matrix room's membership (§9.7), tags, pinned events and read
  receipt, a space's order (§9.5), and whether a thread is followed
  (§9.2);
- the user's answer to a meeting request (§10.3);
- the user's own events created, changed and deleted (§10.4).

**Where an entry is.** A label is of one of three kinds (`label.kind`):
a *tag*, under no rule of where an entry is (Gmail's labels, read and
starred, keywords, categories); a *mailbox*, where an entry is, in any
number of them (JMAP's, §8.13); or a *folder*, where it is alone
(Microsoft 365's and IMAP's, §8.3, §8.10; JMAP's Trash, Junk and
Archive). Of an account with folders or mailboxes, an entry is in one
folder or in mailboxes, and `SetLabels` keeps it so: adding a folder
takes it out of every other place (a move), adding a mailbox takes it
out of the folders, and leaving its last place puts it in the Archive;
adding a folder with any other place at once is refused. Those implied
changes are part of the op, and of its inverse, so its undo puts the
entry back where it was; a move is described as one ("Moved 1 message
to Trash"). Gmail's labels are tags, as Gmail keeps an entry in no
label (All Mail) and Trash and Spam apart by itself (§8.1).

Each account runs a reconciler (its sync task) that, after every commit
touching its state, pushes the differences — Gmail `messages.batchModify`
and draft `send`; Graph `PATCH`, `move` and draft `send`; Matrix sends,
joins, leaves, receipts, tags, pins, thread follows and space orders; Graph `accept`,
`tentativelyAccept` and `decline`, and events' `POST`, `PATCH`,
`DELETE` and `cancel` (the calendar's sync task). The UI shows desired state
immediately, so actions feel instant and survive a provider outage.

The provider is not ours, and pushing to it races with syncing from it,
with the user's further changes, and with the network failing midway. So
that every account and every kind of state is reconciled alike, the
reconciliation is in layers: one model of a field (§6.6.1) and of when
what is seen of the provider can be trusted (§6.6.2); how pushes end
(§6.6.3); the kinds of state built on fields (§6.6.4); the entities they
are of (§6.6.5); and what each provider supplies (§6.6.6). The model is
one pure module, and one reconciler drives it for every kind of field,
given how the kind is stored and how its provider pushes and reads it
back; both are tested by simulating providers that lag, reorder, time
out and apply requests late (§15.10); the crates hold none of it.

The model is Kubernetes' (desired *spec*, observed *status*, reconciled
level by level, never trusting a cache older than one's own last write:
KEP-5647) with Firestore's view of pending writes (shown over the
provider's state until confirmed); unlike either, its providers mostly
give no versions to order by, so it orders by its own log (§6.6.2).

#### 6.6.1 Fields and opinions

A *field* is one value the provider holds: an entry's having a label, a
room's membership, a space's order, an answer. Of each, uplink records:

- `desired`, and `desired_by`: the op whose *opinion* it is. Without one
  (`desired_by` NULL) uplink has no opinion: desired follows observed,
  and the provider's changes, by whomever, are the user's state;
- `observed`: the value last seen authoritatively (§6.6.2), and when;
- the *attempt*, if any: the value last pushed, the op whose opinion it
  pushed, and its outcome so far — *in flight*, *applied* (and when
  recorded), *unknown* (and since when), or *expired* (§6.6.3); while
  its own outcome is in flight, the attempt it superseded, which is what
  the provider has if this one is not applied;
- the *straggler*: since when the latest superseded push of unknown
  outcome is so, until it expires (§6.6.3);
- whether, and since when, it is to be *read back* (§6.6.2).

What the provider may hold is the observed value and, while there is an
attempt or a straggler, the pushed ones. A field is **pending** while
uplink has an opinion and the provider may hold anything but the
desired value: that is, `desired != observed`, or an attempt or a
straggler is outstanding. (Pending is never `desired != observed`
alone: the attempt is what makes "back to as it was" safe, below.)

An opinion is formed by an op, and goes only when:

- an op sets desired back to observed, and **no attempt or straggler is
  outstanding**: nothing was asked of the provider, so nothing is left
  to reconcile (cancelling a send before it is claimed, §6.7, is this);
- it is **confirmed**: an authoritative observation (§6.6.2) shows the
  desired value, after the last attempt's outcome was recorded, and no
  straggler may still land;
- its entity is authoritatively gone (§6.6.5);
- the user resolves it, when it needs a decision (§6.6.3).

Ops never touch attempts, and never cancel what is in flight: undo is a
desired-state change like any other (§6.2). Undoing while a push is in
flight or of unknown outcome leaves the field pending, and the
reconciler pushes the desired value again once the attempt has ended:
pushes state what should be, so a push superseding another is harmless.
Of a change and its undo made before anything was pushed, nothing is
pushed at all.

An attempt's outcome is recorded against the value it pushed, whatever
is desired by then: the provider has what was sent, not what is wanted
now.

#### 6.6.2 Order: when what is seen can be trusted

Pushes and syncs are separate requests, possibly concurrent, and their
answers arrive in an order unrelated to the provider's. A sync answered
before a push but recorded after its outcome is older than what uplink
knows; one that agrees with an undo may predate the change it undoes.
Most providers' state has no version to tell (Matrix account data,
Gmail's `batchModify`), so uplink orders by its own log, assuming only
that a provider reads its own writes: a request sent after a write
was answered sees it.

Every observation of the provider carries `as_of`: the log position
taken **before** the request that produced it was sent (taken early, it
errs towards distrust), and is recorded at an entry of its own. A
request sent after an entry is answered after what the entry recorded
was; of two observations, the one sent later is not therefore the newer
(a long poll is answered late), but one sent after the other was
recorded is. An observation of a field is:

- **authoritative** if its `as_of` is at or after the field's *known*
  position: the recording of its last applied or expired attempt's
  outcome, or of the last authoritative observation; and no attempt is
  in flight or of unknown outcome. It becomes observed, and the known
  position its recording. With no opinion, that is the user's state.
  With one, it confirms it if it shows the desired value; else the local
  change wins, and is pushed again (but see *not kept*, §6.6.3);
- **ambiguous** otherwise: it may predate what is known, or be another
  client's change since, and nothing tells which. It is never adopted,
  and changes neither the opinion nor the attempt. If it differs from
  the observed or the desired value, the field is **read back** by a
  request sent after its recording, and settled by that as by any
  authoritative observation: the local change winning if there still is
  one. (Ignoring it could lose another client's change for good: syncs
  are incremental, and that change will not be told again.) An
  authoritative observation sent before the ambiguous one was recorded
  does not end that.

An attempt of unknown outcome is never ordered by: the request may
still land. It is superseded by pushing the desired value again, whose
outcome is; the superseded one, its outcome still unknown, becomes the
straggler (§6.6.3).

An applied push is confirmed only by an authoritative observation, and
a sync may never give one: a Matrix long poll is usually already waiting
when uplink pushes, and is woken by the push's own echo, so it is
ambiguous, and it tells of the field once. So after an applied push of
the value still desired, the reconciler **reads the field back**
directly; where sync and pushes take turns (§6.6.6), only once the
next sync, sent after the outcome is recorded, did not tell of it. It does
not read back while a push is in flight or of unknown outcome: no
observation would be trusted.

A provider that does not read its own writes (a replica behind) can
still mislead an authoritative observation: while an opinion is pending,
that takes the push for not kept, for the user to decide though there was
nothing to; once confirmed, a stale value is shown until the provider
tells of the field again. Accepted (§6.6.7).

#### 6.6.3 Pushes and how they end

The reconciler **claims** what it pushes, in one transaction: it reads
the desired value and records it as the field's attempt, in flight.
The request sends exactly what was claimed, so that an op committed in
between is pushed next, not lost. A batch is claimed, and its outcome
recorded, as one entry; outcomes are recorded **as each request ends**,
never only at the end of a step, so a failure later in a step loses
none of those before it.

A request ends one of three ways:

- **applied**: the attempt is applied, and the field confirmed once seen
  so (§6.6.2);
- **not applied**: the provider cannot have acted on it — the
  connection was never made (refused, DNS, TLS), or it answered with an
  error that means it did not (4xx, 429). The attempt ends, as if it
  had not been made: an undo meanwhile is then fulfilled locally.
  Refused (4xx other than for rate): the difference is marked refused,
  with the provider's reason, and not pushed again until the user
  decides; the rest are pushed regardless (a refused batch is split
  until the differences it refused are found). Rate limits and the like
  are retried with the task's backoff;
- **unknown**: it may have acted — a timeout once sent, the connection
  lost mid-request, a 5xx, the process stopped while it was in flight.
  The attempt stays, unknown, and the desired value is pushed again,
  with backoff: harmlessly, as pushes state what should be (sends,
  which are not states, are pushed again only once the provider is seen
  not to have them, §6.7).

  A request of unknown outcome may still land, after a later one: until
  then, it is the field's *straggler*, and the opinion is not confirmed
  (a contradiction meanwhile is pushed again, and is no sign of a value
  not kept, below). Five minutes after its outcome became unknown, the
  provider is taken to be done with it: the outcome is **expired**,
  recorded as an entry, and what is observed after it is trusted. An
  expired attempt, or straggler, is read back, to learn what became of
  it.

The account records, as an observation, when its pushes start failing
(with the error) and when they recover, not each retry.

**Not kept.** A provider may accept a value and keep another: Gmail
ignoring a change to some system labels, an IMAP server without the
keyword among its `PERMANENTFLAGS`, a homeserver dropping an order it
deems invalid. Or another client set its own since. Either way, an
authoritative observation contradicts an applied push of the same
opinion, and the difference is *irreconcilable* ("not kept by the
provider"), not pushed again until the user decides: pushing again would
get the same, or override a change later than the user's. Values are stored
as the provider keeps them (§6.6.6), so that its spelling of a value is
not mistaken for this.

A difference that can't be reconciled is *irreconcilable*: one refused,
one not kept, or one asking for what no push can do, such as un-sending
a message that has gone out. It stays until the user resolves it by
changing desired state, usually to the observed ("keep Gmail's", "keep
it sent"), with an op that is logged and undoable like any other; or
otherwise (a refused send's draft fixed and sent again). Undo is
therefore never refused for the provider's sake: what it asks of the
provider is reconciled or shown, like everything else. (Undo refuses
only conflicts in uplink's own state, §6.2.)

#### 6.6.4 Kinds of state

Built on fields, by how their values combine:

- **Registers**, one value each, as above: an entry's folder (where it
  has exactly one), a room's membership, a space's order, an answer.
- **Sets**, as one register per member (has it, or not): an entry's
  labels and read and starred state, a room's tags, its pinned events,
  the threads followed.
  So a change to one member is never a change to the others, however
  the provider writes them. Where it writes the whole set
  (`m.room.pinned_events`), the push is built from uplink's own state —
  the observed members, with each member's attempt or desired value
  over it — never from a copy that lags uplink's own pushes (the SDK's
  store, which only a sync updates). Another client's change to the set
  between uplink's observing it and its push is lost: Matrix has no
  compare-and-swap. Accepted (§6.6.7).
- **Monotonic** values, which only advance: read receipts and the
  fully-read marker, by the position of the event they are at. An older
  observation changes nothing, so they need no ordering; a desired value
  behind the observed is not pushed (going back is local, §12.15).
- **Sends**, fulfilled once rather than kept (§6.7): claimed before
  sending, and told apart by the provider's id for them (a transaction
  id, a draft) rather than by value.

#### 6.6.5 Entities

Fields are of entities the provider keys its own way: a message by
folder and UID (IMAP), by id (Gmail, Graph, JMAP); a room by its id.

- A push that changes the entity's key records the new key with its
  outcome (IMAP `MOVE`'s `COPYUID`). Without one, the entity's key is
  *unknown*, and it is left out of pushes until a sync finds it again
  (by Message-ID), rather than pushed to a key that is gone, which IMAP
  would silently accept.
- An entity seen gone takes its pending changes with it, but only if
  seen gone authoritatively (§6.6.2). Missing from an ambiguous
  observation (a folder listed while a message moved, a room among a
  stale sync's left rooms), it is in *limbo*: shown as it was, its
  changes kept, until a direct read settles it.

#### 6.6.6 What a provider supplies

Each provider's crate adapts it to the model, supplying:

- **observations** stamped with `as_of` (§6.6.2): its sync, and **direct
  reads** of fields and entities, for confirming (read-back) and limbo;
- **writes** of fields, each ending applied, not applied (refused or
  not) or unknown (§6.6.3), and recording any new key (§6.6.5);
- **normalization**: a desired value as the provider will keep it
  (labels by id, categories as Graph spells them), so that its echo
  confirms rather than contradicts;
- **conditional writes**, where it has them, which also catch what
  ordering cannot (§6.6.7): IMAP `UNCHANGEDSINCE`, Graph `If-Match`,
  JMAP `ifInState`. Gmail's labels and Matrix have none.

How they order:

- Gmail, IMAP, Graph, JMAP and the calendar: one task per account takes
  sync and pushes in turns, so each sync is sent after the
  outcomes of the pushes before it are recorded, and is authoritative
  for them. After a push applied (or one of unknown outcome expired),
  the next sync is sent at once, and confirms what it tells of; then
  what it did not is read back (Gmail `messages.get`, IMAP `UID FETCH
  FLAGS`, Graph `GET /messages/{id}`, JMAP `Email/get`; the calendar's
  answers by `GET /events/{id}`): an incremental sync tells only of
  what changed, and may not mention an entry the push left as it was.
  So a bulk change is fetched once, by the sync, not again by its
  read-back. IDLE and JMAP's push only wake the task. Should anything observe out of turn, it
  stamps `as_of` like any other.
- POP3: labels are uplink's own; a push is applied at once, and read
  back as uplink has it.
- Matrix: `/sync` long-polls alongside the pushes, so its answers are
  often ambiguous, and applied pushes are read back (tags by `GET
  .../tags`, other room account data by `GET .../account_data/{type}`,
  membership by the room's state, a thread's follow by `GET
  .../thread/{root}/subscription`, a thread at a time, not the room's
  whole).
  Following a thread is the one field uplink sets without an op of the
  user's own making it so: the sending of a message follows its thread
  by the op that sent it (§9.2); a mention follows one as the
  homeserver's, observed.

#### 6.6.7 Accepted risks

Without versions from the provider, some interleavings can't be told
apart, and are accepted rather than guessed at:

- a request of unknown outcome that the provider applies **later than
  its expiry** (§6.6.3), after a later push: the late value wins, and
  with no opinion left, it is taken for another client's. Only
  conditional writes catch it;
- a provider not reading its own writes (§6.6.2): a stale value shown
  once a change is confirmed, until it changes again;
- a set written whole: another client's concurrent change to it lost
  (§6.6.4);
- another client changing the value after a push of it: irreconcilable
  (§6.6.3), for the user to decide, though the later change could have
  been taken as such.

#### 6.6.8 Remote changes and the outbox

When sync observes a remote change:

- if uplink has no opinion of the field, desired follows observed (the
  remote change wins);
- if it has, the local change wins and is pushed (§6.6.2). Surfacing such
  conflicts to the user is deferred, together with undo conflicts (§6.2);
- an entity the provider deleted takes its pending changes with it
  (§6.6.5): there is nothing left for them to apply to.

**The outbox** (atop the history, §6.3) shows everything not yet
reconciled: per account, the ops whose desired state the provider does not reflect yet,
newest first, each with what is left of it ("Archived 214
conversations: 180 to go") and its state: waiting (a send's delay),
being pushed, retrying (with the account's error, and since when), or
needing a decision (refused or irreconcilable: the reason, and the
actions that resolve it). Each has its Undo. A field pending for an
attempt after its opinion went back to as it was (an undo while a push
was in flight) stays listed under the undo. Changes pending from before
ops were recorded with them (V0018) are listed together, as made
earlier. Sends are listed until the
provider's copy is synced (§8.6), so a sent mail stays until it is in
Sent. The nav shows the outbox's count on the history, and marks it
while an account's pushes are failing or something needs a decision. An empty outbox means
the providers, as last observed, match what the user has done.

**Not yet so.** The crates predate this model, and each reconciles in
its own way: the model is implemented, and simulated, as
`uplink_tx_log::reconcile`, driven by `uplink_tx_log::reconciler`, and
Matrix room tags, pinned events, space
orders (§9.5), memberships (§9.7) and thread follows (§9.2), calendar answers (§10.3) and mail
labels (§8) use it, and an IMAP move re-keys its entry (§6.6.5); nothing
uses limbo yet. The user's own events created, changed and deleted
(§10.4) are reconciled their own way still: desired as a whole change
of the event (`calendar_event.desired`), pushed with its outcome, not
as fields.

### 6.7 Sends: desired state fulfilled once

Sending mail or a Matrix message is desired state like any other: that
the message be sent from the account. It differs in how it is fulfilled:
once, by the provider accepting the message, after which nothing undoes
it.

`mail.send` (`SendDraft`) turns the draft into a send (`mail_send`),
wanted, with a Message-ID chosen there and then and `not_before` the
send delay (`send_delay_secs`, default 10) away; the draft leaves Drafts.
Its inverse, `mail.cancel_send` (also an op of its own, `CancelSend`),
makes the send unwanted, and is never refused:

- before the reconciler has claimed the send, it is fulfilled at once:
  the send goes, and the draft is back. The send delay is therefore a
  reliable undo-send window;
- once claimed (`sending`, the push in flight; `unknown`) or sent, it is
  a pending difference that only an outcome of not sent or refused
  fulfils (then the draft is back). If the message went out, it is irreconcilable ("sent before the
  undo"), resolved by keeping it sent (`mail.keep_sent`), which makes the
  send wanted again; the draft stays gone.

Sends are kept once sent, rather than deleted when synced, so undoing an
old send is shown the same way.

The reconciler claims a due send before handing it to the provider, so
that a cancel knows whether it can still be fulfilled locally. Then:

- accepted: `sent`, with the message as sent (§8.6);
- refused (4xx), or unbuildable (bad addresses): `refused`, with the
  reason; it needs a decision, and cancelling (the draft back for
  fixing) is fulfilled at once, as the provider has nothing;
- not sent for a passing reason: back to `queued`, retried with backoff;
- outcome unknown (a timeout; the process stopped while `sending`):
  `unknown`, until the provider is observed:
  - Gmail files the sent copy in accepting a send, but under a
    Message-ID of its own (§8.2), so sync can't tell by ours. It sends
    a draft created first, by its id, so sending it again is safe
    regardless: once a sync has run long enough (5 minutes) after the
    attempt that Gmail is done with the request, the send is queued
    again, and a draft already sent is gone, so it is not sent twice.
    Open: one no longer wanted is taken back then, its draft back,
    though it may have gone out; asking Gmail about its draft (gone
    means sent) would tell;
  - Graph the same way, its copy filed in Sent Items. As Graph sends a
    draft created first, by its id (§8.4), sending it again is safe
    regardless: a draft already sent is not sent twice.
  - JMAP the same way: the message is imported as a draft first, and
    submitted by its id, its copy moved to Sent as the server accepts
    it (§8.13); before a draft is submitted again, its submissions are
    asked for, so it is not submitted twice.
  - SMTP (IMAP and POP3 accounts) not so: the copy in Sent is filed by
    uplink once the server accepted the message, so its absence shows
    nothing, and the send stays unknown until a copy turns up or the
    user decides (§8.11). Providers say which they are (`FILES_SENT`).

SMTP and Gmail's `messages.send` take no idempotency key (RFC 1047
describes the duplicate a lost acknowledgement causes); observing the
outcome, by the Message-ID or the draft, is what makes a retry safe.
Gmail doesn't deduplicate by Message-ID either, as it replaces it.

Matrix messages (§9.3) differ in three ways. They have no send delay,
since chat expects immediacy: a cancel is fulfilled at once only until
the task claims the message. Sent, a cancel is fulfilled as nearly as
Matrix allows: the message is redacted. And the homeserver deduplicates a transaction
id, so a message whose outcome is unknown is simply sent again. Showing
queued items in Sent / the room timeline as a local echo is deferred;
the outbox stands in for it.

---

### 6.8 Asking first

Actions are not confirmed: undo (§6.3) and the outbox (§6.6) are how a
mistake is taken back. The one exception is an action that takes away,
from other people, something they already have, because once the
provider has it no undo can give it back as it was. Such an action asks
first, in a dialog titled and buttoned with the action's name: that
button has the focus, so `Enter` does it, and `Keep` (or `Esc`, or a
click outside) leaves things as they are. A key for the action (`#`)
asks as its button does. So far, two actions ask:

- deleting one's own Matrix message (§9.3): it is redacted for everyone
  in the room, and a redaction cannot be undone;
- cancelling a meeting, an occurrence of one or its series (§10.4): the
  attendees are told, and undoing it afterwards invites them anew.

These do not ask, by the rule:

- sending something new (mail, a Matrix message, a meeting's
  invitations or its update, an answer to a meeting request): it waits
  in the outbox, undoable until it is given (§6.7, §15.9), as Gmail's
  undo send has it, rather than a dialog before it;
- changing what is the user's own alone (labels, read state, a room's
  tags, an event without attendees, deleted too): undo restores it,
  as it was or as nearly as the provider allows (an event deleted comes
  back as a new one);
- declining a meeting request: Graph cannot take a decline back, but the
  answer can be changed, the organizer told again, so the organizer
  loses nothing (§10.3), and Outlook does not ask either.

A new action that takes away what others have asks the same way; one
that does not, does not.

## 7. Drafts

### 7.1 What we actually need

Single user, a few tabs (or laptop+phone, eventually). Tab A is typing in
the compose window, tab B has the same draft open. We want:

- Tab B sees tab A's edits within ~500 ms.
- If both edit at once, neither's edit is silently dropped.
- If the network drops, tab A's text survives locally and flushes on
  reconnect.

We do not need operational transforms, CRDTs, or presence.

### 7.2 Draft edits are ops

Draft changes are ordinary tx_log ops, so undo, history and broadcast
need nothing draft-specific:

```rust
/// Creates a draft (revision 0), or restores a deleted one.
struct PutDraft { id: DraftId, account: String, revision: i64, format_revision: i64, content: DraftContent, in_reply_to: Option<MessageId> }
struct DeleteDraft { id: DraftId }
/// Replace `delete` with `insert` at `offset` of one text field, based on
/// the draft at `revision`.
struct EditDraft { id: DraftId, revision: Option<i64>, format_revision: i64, field: DraftField, splice: Splice }
struct Splice { offset: u32, delete: String, insert: String }
```

Every field edited by a splice is text: From is an address as typed, and To, Cc and Bcc
address lists as typed, parsed when sent, so they are edited like the
subject and body, undone and rebased as they are. Offsets count
UTF-16 code units, as JavaScript strings do; a splice inside a surrogate
pair is refused.

An edit names the revision it was computed against, and is refused if
the draft has moved on: checking only that `delete` is at `offset` would
not catch an insertion landing in the wrong place after an edit from
another tab. Each edit increments the revision. The inverse swaps
`delete` and `insert` and carries no revision, since undo applies it to
whatever revision the draft has reached. It checks that the text it
removes is where it expects (§6.2). An inverse body splice also checks
that no format change has occurred since the edit. Splice entries
store only the changed span.

`SetDraftFormat` changes the format and replaces the body at the requested
revision in one op. It records that new revision as the format revision.
Its inverse restores the previous format and exact body if the format
revision and body still match the ones it produced. Edits to the other fields
can remain in place. Open tabs get both changes in one event.

The client (`web/src/compose/session.ts`) keeps the text as typed and the
server's draft it is based on: a session edits any text of fields the
server holds at a revision (a mail draft's six; the one of what is written
to a room, §7.6), told what the server has of it and how to edit it. Typing pauses for 500 ms, then one edit
goes out for the first field that differs (common prefix/suffix, never
splitting a surrogate pair), one edit in flight at a time. When the
server's draft changes, the client recognizes its own edit (the next
revision, with exactly its change) and otherwise rebases: its own
changes, as one span against the old base, are moved past the remote
change and applied to the new text. Where the two overlap, the local
change gives up deleting what the remote one changed, so neither side's
insertion is lost. An edit in flight meanwhile is refused as stale and
recomputed. The editor's undo keeps operating on keystrokes; tx_log undo
steps back one saved edit at a time.

A format change sets a boundary for body editing. A stale body splice is
refused and old-format body text is never rebased across the boundary.
A local switch flushes pending edits first. If a save fails, the switch
is aborted and the text remains available to retry. Send and Close also
wait for a successful save of pending edits. On a remote switch, a tab
shows the new editor and the converted server body, and reports any
unsaved body edits it discarded. The notice stays until dismissed, and
save errors appear alongside it. Any pending flush fails, while other
fields still rebase and save.

Creating and editing drafts are safe to resend after a reconnect, since
neither can apply twice (the id exists; the revision moved on), so the
connection resends them like queries.

### 7.3 History

Runs of consecutive edits to the same text (a draft's, or what is written
to a room, §7.6) are shown collapsed as one row in the history ("Edited
draft 'Re: lunch'", and how many edits), which its button, or Enter on
it, opens: the edits then follow it, each with its Undo. An undo of
one is an edit of the text too, so of the run. Because undo is
appended rather than destructive, the history of a draft is never lost —
in the spirit of vim's and emacs' persistent undo.

### 7.4 Attachments

A file is attached in two steps. The browser uploads it, `POST
/api/blobs` with the file as the body, into the blob store: `blobs/` in
the data root, content-addressed like the mail store (§4.1), and answered
with `{blob, size}` (the SHA-256). Then `AttachToDraft {draft, blob, name,
mime}` attaches it, as an op of its own:

```rust
/// With an `id`, reattaches the attachment as it was before it was
/// detached (the inverse of `DetachFromDraft`).
struct AttachToDraft { draft: DraftId, id: Option<DraftAttachmentId>, blob: BlobId, name: String, mime: String, size: i64 }
struct DetachFromDraft { draft: DraftId, attachment: DraftAttachmentId }
```

Uploading is over HTTP rather than the WebSocket because files are large
and binary; it changes nothing but the blob store, so it needs no log
entry, and a blob attached to nothing is harmless. Attachments
(`draft_attachment`) are part of the draft (`Draft.attachments`), but not
of its text: attaching and detaching leave the revision as it is, so they
never conflict with edits in flight, and they announce themselves with
`DraftsChanged`, upon which tabs reload the drafts. Discarding, sending
and undoing either take the attachments along (`PutDraft` and the
send's copy of the draft include them). Blobs are never deleted: log
entries refer to them, as they do to mail.

The server refuses names that are empty or contain control characters,
MIME types that are not `type/subtype`, unknown blobs, and attachments
totalling more than 25 MB, Gmail's limit (uploads are cut off there
too). The client sends the browser's MIME type for the file, or
`application/octet-stream` when it has none.

Forwarding takes the original's files along (not the images its body
shows, since the forward quotes its text): `POST
/api/messages/{message}/attachments/{index}/blob` copies each into the
blob store, server-side, and the client attaches it.

In the compose window, Attach opens the file picker; files can also be
dropped onto it. Each attachment shows as a chip, with × to remove it.
Send waits until uploads have finished.

### 7.5 IndexedDB write-through (deferred)

Unsaved text survives a dropped connection without it: the tab keeps it,
and edits are resent on reconnect. Only closing the tab while
disconnected loses it, which is offline use, a non-goal (VISION). If it
turns out to matter: write every debounced edit to IndexedDB before it is
sent, remove it once acknowledged, and re-send pending edits on startup.

### 7.6 What is written to a room

What is written to a Matrix room and not sent is a draft too: the
server's, so that it is there on coming back to the room, after a reload,
and in every tab, as VISION asks of client state. It is local to uplink:
Matrix has no drafts for other clients to share.

There is one per box (`RoomBox { room, thread }`: a room's, or that of
one of its threads, by its root), which needs no creating or discarding:
a box never written to is empty, at revision 0, and has no row; a row,
once made, stays when the box is emptied, so that its revision only
rises (a revision starting over would let a stale edit apply). A draft
(`RoomDraft`) is the box's text as typed (Markdown, or a command), what
its message replies to, and the files to send with it (§12.11).

- **The text** is edited as a mail draft's is (§7.2), by the same splices
  against a revision, the same session in the client and the same rebase:
  `matrix.draft.edit` (`EditRoomDraft { at, revision, splice }`),
  announced by `RoomDraftEdited`. An edit of one's own message (§12.11) is
  not the draft: it stays the tab's, and leaves the draft as it is.
- **What it replies to** is set by `matrix.draft.reply`
  (`SetRoomDraftReply { at, reply_to }`, an event of the room, or
  nothing), whose inverse sets what it replaced.
- **Files** are uploaded as a mail draft's (§7.4), when attached, pasted
  or dropped, then attached by `matrix.draft.attach` and removed by
  `matrix.draft.detach`, each the other's inverse. Attachments belong to
  the box's draft row, and both requests identify the box.

The last two leave the revision as it is and announce themselves with
`RoomDraftsChanged`, upon which tabs list the drafts again
(`ListRoomDrafts`: every box written to). The tab that made such a change
shows it at once, until the drafts it lists are as of the change's entry.

**Sending is not of the draft.** The client sends what it makes of the
text (a message, a caption, or a command's doing, §12.11) and of each
file (§9.3), and empties the box by the ops that filled it: the text by
an edit, the reply by setting none, each file by detaching it. So a
message typed and sent before the 500 ms pause was never saved, and
leaves nothing but its send in the log; and undoing a send takes the
message back, while undoing the edit that emptied the box puts its text
back in the box, whatever was written there since.

The nav marks a room with text or files in one of its boxes (a pencil,
"Draft in …"): a link of its own, beside the room's, to the box: the
room's own, if written in; else, of its threads', the one begun last,
its thread opened at its box (`/rooms/:room/threads/:root`), wherever
its root is in the timeline. A thread's root says "Draft" under it while
its box is written in, replies or none.

---

## 8. Email pipeline (Gmail, M365, IMAP, POP3, JMAP)

### 8.1 Gmail — receive

All Gmail access goes through the Gmail REST API (`reqwest`, no SDK). Its
model — one message with many labels, `threadId`, a `historyId` change
feed — matches uplink's (desired/observed labels, §6.6) far better than
IMAP's per-folder copies, and a REST fake is practical to test against
(§15.10).

- **Initial sync**: `messages.list` (all mail, newest first) for ids, then
  `messages.get?format=raw` for content, stored as variants (§4.4), most
  recent first. Each batch of 50 is one log entry: a page of 500 takes
  about 6 minutes of quota, and its messages show, and survive an
  interruption, as they come. Record the profile's
  `historyId` *before* starting, so nothing that changes during the walk
  is missed. The listing records the mailbox as it was; what changes
  meanwhile, new mail most of all, the polls record, which go on between
  its steps from that history id, each step beginning with one (2 quota
  units): a first sync takes days, and holds up no new mail. A message a
  poll added is not fetched again as the listing reaches it, nor one it
  removed taken as gone again. The listing resumes after an
  interruption: `sync_state` holds `{changes_from, before}`, the history
  id the changes are recorded up to (where the listing began, moved on
  by the polls) and the last entry recorded before it began. A resumed
  listing lists anew (page tokens do not last), fetches only messages it
  has not, and fetches labels again only of entries up to `before`,
  since the polls cover changes to those it fetched. Then the state
  becomes `{history_id: changes_from}`, and the account `synced`.
  History that has expired meanwhile (a poll's 404) begins the listing
  anew. The listing goes in steps, each one page listed, or one batch
  fetched, or the labels of 150 entries up to `before` (as much quota
  as a batch), between which the account's task pushes label changes
  and sends due mail (§6.6, §6.7), so that what the user does meanwhile
  reaches Gmail at once rather than after it. The account task asks for
  the next step without waiting for the poll interval. Where it has got
  (page token, ids listed, ids yet to fetch) is kept in memory only, and
  a failed step is retried from there.
- **Quota**: Gmail allows a user 6,000 quota units a minute (projects
  created since 1 May 2026, as a user's own will be; older ones keep
  15,000) and refuses with 403 `rateLimitExceeded` for the rest of the
  minute once they are spent. Since May 2026, `messages.get` costs 60
  with `format=raw` (20 with `minimal`), so a mailbox downloads at about
  100 messages a minute at most. Each account's requests are paced by a
  token bucket of 80 units a second, 400 at once: 80 messages a minute,
  so a mailbox of 50,000 takes about 10 hours to list.
- **Incremental**: `history.list?startHistoryId=…` —
  `messagesAdded`, `messagesDeleted`, `labelsAdded`, `labelsRemoved` map
  directly onto observations. Persist the last `historyId` in
  `account.sync_state`, in the same transaction as the observations. If
  Google answers 404 (history id too old), fall back to a full resync.
  Called as push notifications tell of changes, and every 60 s besides,
  as Google recommends, since notifications can be delayed or dropped;
  every 5 s while there is no watch (2 quota units a call, against 6,000
  a minute per user).
- **Push**: the API's only push is `users.watch`, which publishes the
  mailbox's changes to a Cloud Pub/Sub topic. No public endpoint is
  needed: uplink reads them from a pull subscription by REST
  `subscriptions.pull`, which, without `returnImmediately`, waits a
  bounded time for a message, i.e. a plain-HTTPS long poll (a pull taking
  over 2 minutes is taken for lost and made anew). The topic must be in
  the project of the account's OAuth client, which the account names
  (`oauth.project`); topic and subscription are `uplink-<account id>`
  there, and uplink makes them as the watch (re)begins, unless they are
  there: the topic, its IAM policy letting
  `gmail-api-push@system.gserviceaccount.com` publish
  (`roles/pubsub.publisher`, other bindings kept), and the subscription,
  never to expire and keeping messages 10 minutes (Pub/Sub's least: a
  notification only says that something changed, and the sync as the
  watch begins finds what did). A subscription there to another topic
  (as when the topic was deleted) is an error, saying to delete it. This
  takes the `pubsub` OAuth scope, besides `gmail.modify`; of the project,
  the user only enables the Pub/Sub API (README). Then `watch`, renewed
  daily (Google recommends; it lapses after 7 days). The messages of each
  pull are acknowledged and wake the sync task (`Provider::told`), as
  does the watch's (re)beginning, since changes may have been missed
  meanwhile; they are not read, the topic being the account's alone. A
  watch that fails begins anew 30 s later, the mailbox polled every 5 s
  meanwhile, and the failure recorded (§8.14). No IMAP anywhere.
- **Threading**: Gmail's `threadId`.
- **Labels**: `labels.list`; each label becomes a `label` row.
- **Trash and Spam** are labels like any other (the listing includes
  them, `includeSpamTrash`), but, as in Gmail, an entry with either is
  shown only in Trash or Spam: other labels' lists and counts, and
  search, leave it out. Trashing (`#`) adds TRASH and leaves INBOX, so
  undo is just removing TRASH; reporting spam (`!`) adds SPAM, and `!` on
  spam removes it and adds INBOX, as Gmail's "Not spam" does. Both go to
  Gmail through `batchModify`, which takes TRASH and SPAM.
- **All Mail** is not a label: it is every entry of the account outside
  Trash and Spam (`/all/:account`, `ga`).

### 8.2 Gmail — send

- **Transport**: in two steps, as M365's (§8.4). First the RFC 5322
  message we built becomes a draft, `users.drafts.create`, POSTed as a
  multipart upload (`/upload/...?uploadType=multipart`: JSON metadata
  with the message's `threadId`, then the message as `message/rfc822`),
  which takes messages of up to 35 MB; a JSON body with the message
  inlined as base64url is limited to 5 MB, too little for attachments.
  The draft's id and thread are recorded on the send (`provider_draft`,
  `provider_thread`, by `mail.send_drafted`). This sends nothing, so
  whatever its outcome it counts as not sent; one whose answer was lost
  leaves a draft behind in Gmail's Drafts. Then `users.drafts.send`
  sends the draft by its id.
- **Gmail's copy**: Gmail sends mail under a Message-ID and a `Date:` of
  its own, whatever ours were (from `messages.send` and `drafts.send`
  alike; SMTP would keep them, but doesn't file the copy in Sent). So
  its copy in Sent is not found by our Message-ID, and it is no variant
  of the same logical message by §4.4's rules. Instead `drafts.send`
  answers with the copy's message id, recorded on the send
  (`provider_copy`), and once the copy is synced the message as sent
  joins its logical message (§8.6). A draft sent is a new message of
  the draft's thread, and the draft is gone: sending it again answers
  404 and sends nothing. So the copy of a send whose answer was lost
  is looked for in the draft's thread: the message in Sent there, from
  no earlier than the send was due (less a minute, for clock skew), and
  no other send's copy. With one, it is the copy; with none, the draft
  was deleted at Gmail, which refuses the send (the user decides); with
  several, which is the copy can't be told, and the send is left
  synced, its message as sent apart.
- **Why API not SMTP**: avoids "Sent" folder synchronization mismatch
  (Gmail SMTP doesn't append to Sent; the API does).
- **Library**: hand-rolled HTTPS+JSON via `reqwest`. No SDK; Gmail send is
  ~30 lines of code.
- **OAuth scope**: `gmail.modify`, which uplink already asks for, covers
  sending (`gmail.send` is the narrower scope for send-only clients),
  and reading the send-as addresses (`settings.sendAs.list`).
- **From** (§8.5): Gmail sends from the account's address and its
  send-as aliases (Settings, Accounts, "Send mail as"), and puts the
  account's address in a From of any other. So before the draft is
  made, the send-as addresses are listed, and mail from one that is not
  among them, or not yet verified (`verificationStatus` not
  `accepted`), is refused, saying so; nothing reaches Gmail. An
  identity that is a domain does not make its addresses Gmail's: each
  must be an alias there. (Verified against emulate, which lists the
  account's own address only; what real Gmail does with an alias's
  display name, and an alias of `treatAsAlias`, is not.)
- **Threading**: a reply carries `In-Reply-To` and `References` (the
  original's References plus its Message-ID), and is sent with the
  `threadId` of the original's entry in the account, as Gmail requires
  for it to join the thread.

### 8.3 M365 — receive

- **Transport**: Microsoft Graph `GET /me/mailFolders/{folder}/messages/delta`
  per folder on first call, then `@odata.deltaLink` for subsequent calls.
  Library: `reqwest` (no Rust Graph SDK; Graph is JSON+OAuth, easy to call
  directly). Raw MIME for storage via `/messages/{id}/$value`.
- **Polling**: the delta link of every folder, every
  `poll_interval_secs` (default 30). Cheap under
  Graph throttling for a single user. The user must never see UI for
  "manual refresh"; polling is silent.
- **Push**, opted in to: IDLE (RFC 2177) on the Inbox at Exchange's
  IMAP (`imap`, Exchange Online's being `{ host: outlook.office365.com
  }`), by the IMAP watch of §8.10, wakes the sync, which takes every folder's delta as for a
  poll; IMAP carries no mail, only the wake. It signs in by XOAUTH2 as
  the account's address, with an access token for Exchange
  (`oauth.imap_resource`, default `https://outlook.office.com`) of the
  same refresh token as Graph's (§13.3), which the registration's
  Graph `IMAP.AccessAsUser.All` permission allows. A test tenant
  (2026-11-14) told new mail by `EXISTS` about 3 s after Graph accepted
  it, a message read by `FETCH` and one moved out by `EXPUNGE` within a
  second; mail sent to the account was in uplink 2.6–5 s after. Exchange
  has IDLE but not NOTIFY, so other folders wait for the poll. A tenant
  that has IMAP off, or a registration without the permission, has the
  watch fail, which is shown (§8.14), and the account polled. Without
  `imap`, an account is only polled, by Graph: an organization may not
  expect its client to sign in by a second protocol (whose access may be
  off for the mailbox, or not granted the registration, while Graph's
  is, or refused by a Conditional Access policy of Exchange's), and a
  sign-in refused and tried again every 30 s, without end, may raise an
  alert. Why not else: EWS (whose streaming notifications were the plan) is being
  switched off in Exchange Online, from 2026-10-01 to 2027-04-01, and
  Graph's change notifications need a public HTTPS endpoint (or an Azure
  Event Hub) (§15.11).
- **Ids**: every request asks for immutable ids (`Prefer:
  IdType="ImmutableId"`), so a message keeps its id when it moves, and
  is one `mail_entry` whatever folder it is in.
- **Threading**: use `conversationId` from each message.
- **Folders**: Graph exposes mailFolders; each folder becomes a `label`
  row marked as a folder, and an entry is in exactly one folder (§6.6,
  `SetLabels`): adding a folder moves the entry out of its other one,
  and removing its last one puts it in the Archive, as the web UI's
  archive (`e`, removing INBOX) means. The well-known folders take the
  ids of the Gmail system labels that mean the same, so the rest of
  uplink treats both providers alike: `inbox` → `INBOX`, `sentitems` →
  `SENT`, `drafts` → `DRAFT`, `deleteditems` → `TRASH`, `junkemail` →
  `SPAM`, plus `archive` → `ARCHIVE`. The Outbox, and what is below it,
  is left out, as Gmail has no counterpart. Other folders are keyed by
  their Graph id and named by their path of display names
  (`Inbox/Projects`).
- **State labels**: `isRead` false is `UNREAD`, `flag.flagStatus`
  `flagged` is `STARRED`, and `importance` `high` is `IMPORTANT`.
  Categories (`categories: ["red", "blue"]`) become labels `cat:<name>`;
  Graph has no list of them that a delta reports, so the account's
  categories are those recorded plus those seen on messages.
- **A poll round** is one step of the account's task (unlike Gmail's
  listing, §8.1): a first round, of the whole mailbox, holds up pushes
  and sends until it ends. (Open: stepping it as Gmail's listing is, if
  a mailbox this large comes up.) It follows each folder's delta link to
  its end, then settles what left: a message moved is reported gone from one folder
  and present in another, and the folders' links are read one after
  another, so a removal is only acted on once every folder has been
  read. A removal from a folder the entry was not last seen in is a
  stale one and is ignored; a removal not explained by the message
  being present elsewhere, an entry listed in two folders, or an entry
  of a folder listed anew but not in the listing, is checked with `GET
  /messages/{id}`: there, it is where it is; gone (404), it is removed.
  The round's observations carry the new delta links
  (`account.sync_state`: `{"folders": {<id>: <delta link>}}`); a round
  that changes nothing records nothing. A delta link Graph has forgotten
  (410 Gone) is replaced by listing that folder anew.
- **Push**: a claimed folder change is `POST /messages/{id}/move` to the
  desired folder (by well-known name or id); read, flag, importance and
  categories are one `PATCH /messages/{id}` with the claimed values,
  sent first (categories in full: as last observed, but for those
  claimed). Each request's outcome is its own, as its response tells
  (§10.3's `Failed`); once one fails, the other is not sent. A message
  gone meanwhile (404) is not changed, and left to the next round to
  remove.
- **OAuth**: a public client of the user's own Entra ID app
  registration. v1 endpoint, `resource=` parameter, no PKCE. See §13.3.

### 8.4 M365 — send

- **Transport**: in two steps, each safe to repeat (§6.7). First the
  RFC 5322 message we built becomes a draft: `POST /me/messages` (base64
  MIME, `Content-Type: text/plain`), whose id is recorded on the send
  (`provider_draft`, by the observation `mail.send_drafted`). This has
  no effect anyone else sees, so whatever its outcome it counts as not
  sent; repeating it first looks in Drafts for our Message-ID
  (`$filter=internetMessageId eq …`), so as not to leave a second
  draft. Then `POST /me/messages/{id}/send` sends that draft. Ids are
  immutable (§8.3), so the draft keeps its id as Graph files it in Sent
  Items; sending it again (its outcome unknown, then settled as not
  sent, §6.7) refuses one no longer a draft (`isDraft`), which means an
  earlier attempt sent it: that counts as sent, so it goes out once
  only. Graph sends asynchronously (202), its copy in Sent Items not at
  once, so an unknown outcome is settled by sync as Gmail's is, not by
  reading the draft right away. Our Message-ID is kept, so the copy in
  Sent Items becomes a variant of the same logical message. Graph
  threads by the headers; there is no thread id to pass. The draft
  shows in Outlook's Drafts until sent; sync takes it for a draft, not
  for the send's copy, which is the one in Sent Items. Graph takes MIME
  messages of up to 4 MB this way; larger attachments would be added to
  the draft by an upload session (not done). Verified against the
  emulator only (§15.12).
- **OAuth scope required**: `Mail.Send`.
- **From** (§8.5): the MIME message's From is Exchange's to honour. From
  an address of another mailbox, Graph refuses the send
  (`ErrorSendAsDenied`) unless the user has Send As (or Send on Behalf)
  permission on it, which is a refusal (§6.7). From a proxy address (an
  alias) of the user's own mailbox, Exchange Online sends from the
  primary address unless the organization allows sending from aliases
  (`Set-OrganizationConfig -SendFromAliasEnabled $true`); uplink cannot
  tell which from Graph, so an M365 account's identities should be
  addresses it may send from. Not verified against a real tenant
  (§15.12).

### 8.5 Compose

- **Body**. The TipTap email editor uses paragraphs, line breaks, bold,
  italic, underline, strikethrough, links, lists and blockquotes. The
  formatting toolbar offers only formats retained by ammonia on send.
  Clear formatting removes the four text styles while preserving links,
  lists and quotes. Markdown-style typing and pasting stay literal, and
  URLs still autolink. Pasted headings become paragraphs, code becomes
  plain text, and horizontal rules disappear. The same normalization
  applies to older drafts when the body is next edited.
  Links are underlined in the accent colour and end before text typed
  immediately after them. With the caret or selection inside one link,
  the toolbar shows its URL with controls for opening, editing and
  removing it. The Link button and `Mod+K` open the URL dialog under the
  toolbar. Enter applies the URL,
  or removes the link if the field is empty. Recognized hostnames
  without a scheme use HTTPS. Other destinations need an absolute URL
  with a supported scheme. Escape closes the dialog and restores
  body focus. Leaving the dialog or changing the editor document or
  selection cancels the link edit.
  Plain drafts use a monospace textarea and store the text as typed. The
  account's `compose_format` sets the format of new messages and defaults
  to `html`.
- **Switching format**: use the compose button or `Ctrl+Shift+0`
  (`Cmd+Shift+0` on macOS), including from within the body editor. The
  server converts HTML using the same
  sanitized text as outbound MIME. Switching to HTML escapes text into
  paragraphs with line breaks as `<br>`, preserves spaces and expands
  each tab to four spaces. A format switch can be undone
  through the notice or History (§7.2).
- **Outbound MIME assembly**: `mail-builder` sends HTML drafts as
  `multipart/alternative { text/plain; text/html }`. The server sanitizes
  HTML with `ammonia` (default allowlist) and derives the text with
  mail-parser's `html_to_text`. Plain drafts send a single `text/plain`
  body with fixed lines and no HTML sanitization. Either body is wrapped
  in `multipart/mixed` when attached files (§7.4) are read from the blob
  store for sending. The Message-ID is generated when the mail is queued,
  `<random@account.uplink>`, and the Date when it is sent.
- **From**: the draft's `from`, an address as typed, or empty for the
  account's own `address`; drafts made before it were all from that.
  Mail goes from an identity of the account (§3.2) only, under that
  identity's name: the server is the boundary, and refuses another
  address when the draft is sent (`SendDraft`), and again as the send is
  built, should the configuration have changed meanwhile (then the send
  is `refused`, §6.7). The address is sent as typed; a name typed with
  it (`Name <addr>`) is refused, as the name is the identity's. The
  compose window offers the account's addresses (its domains being
  typed), shows its own as the placeholder, and says the name it is
  sent under, or that it is none of the account's. Each provider sends
  from the address or refuses to, never from another (§8.2, §8.4,
  §8.11, §8.13).
- **Replies and forwards** are prefilled by the client from the loaded
  message: `Re:`/`Fwd:` subject, recipients (reply-all drops the
  account's identities, §3.2), and the body quoted. The draft uses HTML
  if and only if the selected body has an HTML leaf
  (`MessageContent.body_html` is non-null, §8.9). Otherwise it uses plain text,
  with each quoted line prefixed by `> `. A response is from
  the address of the account's the original was sent to (as the
  message has it, `MessageContent.original_to` and `delivered_to`
  among its headers): its `X-Original-To:`, which the user's mail
  server adds before forwarding rewrites the envelope; else a
  `Delivered-To:` (as forwarding rewrites those, to addresses such as
  `alice+net@gmail.com`, one counts only as an identity's, and not the
  account's own address, to which every copy in the account is
  delivered); else its To, else its Cc; else its From, for the user's
  own mail followed up; else, or if that is the account's own address,
  the From is left empty, for it. A domain identity's yields the
  address itself. The headers are of the message's preferred copy
  (§4.4), which may be another account's: only the responding
  account's identities count among them. Mail Bcc'd to the user, or
  through a list, names none, until the mail server adds
  `X-Original-To:`; it is from the account's own address. A forward takes the
  original's files along (§7.4).

### 8.6 Persistence of sent mail

When the reconciler sends a mail (§6.7):

1. Persist the assembled RFC 5322 bytes as a variant (source: the
   account), creating the logical message (its Message-ID is the one we
   generated).
2. Mark the send `sent` and broadcast.

Next sync pass, the provider's Sent copy is observed. It has the same
Message-ID but different bytes (the provider adds headers), so it is
stored as a second variant of the same message, and the message gains its
`mail_entry` for the account; the send is then `synced`, and leaves the
outbox. The same observation settles a send whose outcome was unknown
(§6.7): its Message-ID's copy in Sent means it went out.

Gmail's copy has a Message-ID of its own (§8.2), so it is stored as a
logical message of its own; the provider told which it is, and once both
are recorded (in either order), the message as sent joins it: its
variant, and whatever referred to it, move to the copy's message, under
Gmail's Message-ID, which is the one replies will refer to. The copy's
variant stays the preferred one, having been stored as the message's
first.

### 8.7 Body extraction & FTS

See §4.5. mail-parser accepts anything; a message it cannot make sense of
is still stored and listed, with empty fields.

**The query language** (`uplink-query`), after Gmail's and
notmuch's, lists conversations by their entries: every term must match
one entry. A word matches as a prefix of a word in the subject, sender,
To, Cc or body; a "quoted phrase" exactly (punctuation splits words, as
FTS5 does: `alice@x.org` is the phrase `alice x org`). Terms side by side
(or with `AND`) must all match; `OR`, `NOT` or a leading `-`, and
parentheses combine them, uppercase so that "or" is a word. Operators:
`from:`, `to:` (To or Cc), `cc:`, `subject:`, `body:`, of which `from:me`,
`to:me` and `cc:me` are the entry's own account's identities (§3.2);
`label:`/`tag:` (by name, in any account, ignoring case), `in:` (a label,
`drafts`, or `anywhere`), `is:unread|read|starred|important`,
`category:` (Gmail's), `has:attachment`, `account:` (id or address),
`after:`/`before:` (a date, `2026-11-09` or `2026/11/9`, UTC),
`newer_than:`/`older_than:` (`3d`, `2w`, `6m` of 30 days, `1y` of 365),
`larger:`/`smaller:` (bytes, or K, M, G of 1024), `id:`/`rfc822msgid:`,
and `bucket:` (a Home bucket by name, ignoring case). The server expands
`bucket:Name` to what Home lists under that name, excluding earlier buckets
(§12.13), evaluated at the same time as the rest of the query. Missing names
inside the expansion match nothing under Home's rules. A missing bucket
is an error except under `unknown: false`, when it matches nothing.
A bucket's own query cannot use `bucket:`. `SearchRoom` resolves it and
the mail-only `ListEntries` refuses it.
`has:(…)` is of the conversation, not the entry: true of each of its
entries if one of them (an entry of its thread, or, of none, itself)
matches the query it holds, as that query alone would find them, its
own Trash and Spam with it (`has:(in:trash)` lists a conversation with
an entry in Trash, by those not). So a negation is of an entry, as in
Gmail (`in:inbox -is:unread` lists a conversation with a read entry in
the Inbox, however many are unread), and `-has:(…)` of the
conversation (`in:inbox -has:(is:unread)`: none unread). Compiled,
it is an `EXISTS` over the thread (`mail_entry_by_thread`).
Trash and Spam are left out unless the query names them outside a
negation, as notmuch's excluded tags are: then the list is of them, as
Gmail's Trash is, or with `in:anywhere` of everything. Errors fail fast:
an operator uplink does not know is an error, not text (adding one must
never change what a query meant), and so is a label no account has.
The web app explains the language at `/help/search`.

**Of every kind.** The language lists rooms, to-dos and calendar events
too, by the terms they have: a term a kind lacks is false of it, and so
its negation true (`from:alice` lists only mail; `-category:promotions`
leaves every room in). `is:mail`, `is:room`, `is:todo` and `is:event`
name a kind. Words match, as in mail (by words, ignoring case, the last
a prefix unless quoted), a room's name, a to-do's title and notes, and
an event's subject, location and preview. Of rooms, by their own terms:
`is:dm` (a direct chat, by `m.direct`, as the room was last synced:
V0036 `matrix_room.direct`), `is:invite`, `label:`/`tag:` (its tags,
§9.5, by name or as they are, ignoring case, spaces, `_` and `-`:
`tag:lowpriority`, `tag:"Low priority"`, `tag:m.lowpriority`; a user
tag `u.work` is `tag:work`), `space:` (a space it is in, however deeply,
by name), `account:` (id or Matrix id), and words, of its name. Spaces
are not listed. A room has the other terms of its messages (messages and
undecryptable events, which nearly always are: `rooms::message`), as a
conversation has its entries': it matches if one of them does, with its
own terms of it; `has:(…)`, as of a conversation, is of the room: one
of its messages matches what it holds (and of a to-do or an event, its
own one, as `is:done` would list it). A room's `has:(…)` is found once,
as the rooms its query matches, of as many queries as name it (one
`Rooms` load: each bucket of home names those before it), and is then
one of the room's own terms: of the rooms asked of, those a query is
among (a log entry's, checked again), or a room searched, not of every
room's messages. A message's words match its text or an edit's (by
words, as mail's, by the full-text index; a search with words looks
through their messages only), `from:` its sender's id or
name, `from:me` the accounts' own; `is:unread` is of one after the
room's read marker, of the main timeline or of a thread followed, and
not the account's (as the room counts it unread, §9.5), `is:new` of one
after its fully-read marker and not the account's (not yet caught up
on, §12.15; so `is:mention is:new` is of `Room.mentions`); of a
thread's message, both only if after its thread's read marker too
(§12.15), `is:mention` and
`is:notifying` of one that highlights or notifies, by the push rules,
read or not; `is:followed` of one of a thread the account follows
(§9.2), as shown; dates are of the message. So a state is said, not implied:
`is:mention` finds every room the account was ever mentioned in, and
the home view's buckets say `is:mention is:new` or `is:unread
is:notifying`. A room's own terms decide what they can
(`uplink_query::decides`: `tag:work` holds or not of the room, whatever
its messages; words its name has hold), and its messages decide the
rest: a room the query matches by its own terms is found as a room;
one it leaves to its messages, by those it matches (its hits, of which
it shows the latest: `uplink_matrix::query::Group`). Messages are many,
so the rest is compiled to SQL of them, the rooms' terms as the rooms
they hold of; if each of its alternatives is only of messages after a
marker (`is:unread`, `is:new`), they are found by the index of
positions after the room's marker, room by room, so that what is
caught up on is not read however many messages a room has (a thread's
message among them is checked against its thread's marker by a seek
of its root, `matrix_thread_read`'s key, and against the account's own
latest of the thread, `matrix_event_thread_by_sender`, V0081: neither
reads the thread) (the home
view's buckets, and their badges on every change, cost what is unread,
not the history); else, of words they require, by the full-text index;
else, of a sender they require (`from:`, `from:me`), by the senders it
names, of `matrix_sender` (V0083: each sender stored, by each name it
was stored with), and their messages, by `matrix_event_messages_of_sender`,
so that a sender's search costs its messages, not every message's.
Alternatives bounded apart (by other markers, or by the indexes of the
messages that highlight or notify, V0059 and V0085), alone or among
what else the query requires of a message (as its rooms), are searched
each on its own, with all of that, and their messages found by id, each
once: so a room caught up on long ago is not walked for the few that
mention or notify. A query requiring one of each of several such is
searched as one, as their combinations would multiply. Of to-dos: `due:` (`today`, `tomorrow` or a
date), `is:overdue` (open, and due before today), `has:due`, `is:done`,
and dates, of its creation; done ones are left out unless the query
names `is:done` outside a negation, as Trash is. Of events: `account:`
and dates, of their start. A label or
account no kind has is an error. `ListItems { query, after, limit }`
lists them all in one read, as one list, a page at a time: `Item`s of
every kind (a conversation, a room, a to-do, an event), the most
recently active first, by an `ItemPosition { at, kind, id }` — a
conversation's latest entry's receipt, a room's latest message matched
(else its last event), a to-do's last change, an event's (Graph's
`lastModifiedDateTime`); ties by kind (mail, rooms, to-dos, events),
then id, newest first. `after` is the position of the last item of the
previous page, `next` that of this one's if there are more. A room its
messages decide is one item. If what the query asks of messages (its
terms of other kinds false of them: Urgent's alternative of mail,
`… to:me`, asks nothing) seeks particular ones (by their words,
sender, or time, outside a negation), it has
its hits (`RoomHits { count, latest }`: how many of its messages match,
and the latest of them), and opens that search of it (§12.11). Else
(`is:unread`, `is:new`, `is:mention`, `is:notifying` alone, as home's
buckets have them), as one its own terms decide, it has none: the room
is what was found, and opens itself, at what is new. The
search box at the top searches the current room's messages in a room
(§12.11). On a label or folder, All inboxes, All Mail, a search or To-dos,
it starts with the list's query and a trailing space. A search with a
top-level `OR` starts in parentheses so appended terms narrow every
alternative. Each destination fills the box anew, including Back and
Forward to the same URL. Submitting the current search resets the box
without adding a duplicate history entry. Focus puts the caret at the
end so typing narrows the list.
Home has several buckets, Drafts and History show things outside the query
language, and Calendar shows a time grid, so those views start empty. Clear the box outside a room to
search everything. The search page lists
every kind in mail's list, each row a link to its item; it lists again
when rooms, to-dos or calendars change, as it does when mail does. Today, which `due:` and
`is:overdue` count from, is the server's, of UTC (`uplink_query::today`)
as dates are: the user is assumed to be on UTC, until time zones are
supported (ROADMAP). Rooms, to-dos and events are few, so they are
matched as listed, in Rust (`uplink_query::matches`, a room's own terms
by `decides`); mail's terms of
other kinds fold to constants in its SQL, and a query of other kinds
reads no mail.

The parsed query becomes one SQL condition on an entry. Its text terms,
those it must lack too, become one FTS5 expression where they can,
since that is one index lookup.

Speed (M10): `message_fts` has prefix indexes (`prefix = '1 2 3'`), so a
short prefix is one index lookup rather than a merge of every term it
starts. Results, like lists, are newest first. A page is found one of two ways, by how
many candidates there are (counted first, cheaply, of each term of the
query an index finds: its text, or a label, each by its index alone and
only as far as it may be the fewest; a label only as far as 2001, and of
more, told by its conversations kept counted, §4.3, not counted again):
up to 2000 of the fewest are all sorted. More, and the conversations are
walked newest first by the scope's conversation index (V0086), as far as
the page and the end of the second of its last (the index keys its rows
by the second, then the entry; the page is sorted by the millisecond, as
lists are, and each row is of its conversation's newest entry so): those
of its rows with the query's labels and account, as far
as `AND` and `OR` hold them (not what it lacks, since an entry may lack
a label another entry of its conversation has), FTS5 intersecting their
lists of rows, so that labels of many entries each but of few in common
(`in:inbox is:unread is:important`) cost as the few; and of each row the
whole query is asked of its conversation's entries in scope, by the
thread's index, as `has:(…)` asks it (the tokens are of the labels some
entry has, not one all of them). Of no label, but text, those of the
fewest that meet the whole query are found first, up to 2001: up to
2000, and those are sorted, not looked for again. A list of Trash and
Spam both walks both indexes at once (by rowid, merged), a conversation
by its newest row of the two. A page so costs about 2000 rows at most,
or the conversations walked to fill it, however large the mailbox.
Label counts are kept by the schema as entries change (§4.3), so reading
them costs nothing like the mailbox's size; a change of labels costs
about 0.25 ms more for it, and the conversation indexes about 0.3 ms an
entry stored (an entry added, then its labels: each a row's change). The
ignored test `speed_of_search_and_listing` measures a 50,000-message
mailbox: search 6–72 ms (words, `OR`, `-`, labels, dates), a page of the
Inbox (of conversations) 3 ms, All Mail 2.5 ms, Home's buckets 160–230
ms, the counts 0.05 ms.

### 8.8 Error semantics

- **OAuth refresh fails** (revoked token, password changed): set
  `account.enabled = 0`, broadcast `AccountListChanged` with an error flag,
  surface in UI as "Reauthenticate <account>".
- **Provider requests fail** (network, 5xx): retry with backoff (1s, 2s,
  4s, 8s, 16s, 30s, 60s cap). Log warning at 5 m of continuous failure.
- **Refused for rate**: Gmail's 429, or 403 with reason
  `rateLimitExceeded`/`userRateLimitExceeded`, is tried again after 1 s,
  2 s, … 64 s (Gmail sends no `Retry-After`), then fails the round,
  which the sync's backoff retries. Graph's 429 fails the round, for now;
  respecting its `Retry-After` comes with a real tenant to see it.

### 8.9 Displaying HTML mail

`LoadMessage` walks the MIME tree to select the message body. It skips
parts explicitly disposed as attachments, including their subtrees. It
also skips leaves recovered after decoding fails or the parser reaches
the end of the message without finding their enclosing delimiter. Earlier
siblings remain eligible. Recovered plain text at the message root can
still be shown.
Parts that the parser classifies as attachments remain listed. The walk
stops below depth 64 (the root is at depth zero). Mixed and other ordinary
multiparts contribute their inline body parts in order. Alternatives
contribute their last supported HTML alternative if available, or their
last supported alternative otherwise. A related multipart contributes only
its root, named by `start` or defaulting to its first child.

`body_html` is null when the selection contains no `text/html` leaf.
Otherwise the server escapes plain-text parts, sanitizes each part
separately, and concatenates them. `body_text` uses the same walk,
preferring each alternative's last supported plain version, converting
HTML to text, and joining the parts with newlines. Opening a message
uses this selection for display and quoting. Stored snippets and search
text use it when a logical message is first ingested. Existing logical
messages keep their stored values.

Ammonia removes scripts, event handlers and forms. The `<style>` element and
presentational attributes stay, since mail layout depends on them. The
client shows it in an `<iframe srcdoc>` sandboxed without scripts (same
origin only so that it can be sized to its content; popups so that links,
with `<base target=_blank>`, open in a new tab), under a CSP of
`default-src 'none'; img-src data:; style-src 'unsafe-inline'`: nothing
remote loads, so tracking pixels and remote fonts don't. The message's
own images (`<img src="cid:…">`) are inlined by the server as `data:`
URIs; `cid:` anywhere else is dropped. Messages with a null `body_html` show
`body_text`.

Three layers keep mail in its place, each holding if the one inside it
fails: ammonia's sanitizing (it parses the HTML as browsers do, keeps an
allowlist of elements and attributes, and writes a new document from its
tree), the sandbox (no scripts, ever: with `allow-same-origin`, they
could lift it), and the CSP (nothing loads but what it names). The frame
also turns DNS prefetching off (`x-dns-prefetch-control`), so that the
hosts a mail links to are not looked up, telling their DNS servers it was
read. The layers are tested against hostile mail: the sanitized HTML,
parsed as the browser parses it, against a corpus of ways past them
(`uplink-email`'s `parse/hostile.rs`); and the frame, in Chromium and
Firefox (the `e2e` test), for anything that runs, navigates or reaches
the network but as asked.

Remote images are fetched by the server, never by the browser. Before
sanitizing, the HTML is parsed into a DOM (html5ever, as ammonia parses
it) and its CSS into tokens (cssparser, escapes and all), and the URLs a
browser would fetch images by are rewritten there, never in text:
`http:`, `https:` and scheme-relative URLs of `<img src>`, and of CSS in
`style` attributes and `<style>` elements (`url(…)`, `src(…)`, strings
in `image-set(…)` and after `@import`), become
`/api/remote-image/<host>?url=<URL>`, by the URL's host: a name of DNS's
letters, digits, `-`, `_` and `.`, or an IPv4 address (URLs take hosts of
`;`, `"` and more, which would end the frame's CSP, below; those of
IPv6 addresses or other characters are as other URLs). Other `<img>` sources go (but `cid:`, which
sanitizing inlines); other CSS URLs become `""` (but `data:`): relative
ones would load from uplink. The URLs are written back with their `<`
escaped (`\3c `): read with their escapes undone, a `data:` one could
otherwise close the `<style>` it is in, and what followed would be read
as HTML that was never rewritten. CSS nested deeper than cssparser reads (75
blocks) is dropped whole. Whatever the rewriting misses, the CSP blocks:
a miss is an image not shown, never one fetched by the browser.

An `<img>` likely to be a tracking pixel becomes
`/api/remote-pixel/<host>?url=<URL>` instead, which nothing serves and the
CSP never lets load: too small to see (both sides at most 2px, by its
`style` before its attributes, or one so and the other not given), or
hidden by its `style` (`display: none`, `visibility: hidden`, or an
`opacity`, `max-width` or `max-height` of 0). Only its markup tells:
fetching it to see would be what tracks. In the user's mail, where a
mail had both such images and others, those were on another host than
the others' in all but a few percent; a pixel taken wrongly is a box
left empty that was all but empty. The client says how many there are
("N likely trackers blocked"), never showing them.

Asked to show them ("Show them"), the client lets the frame load the
images of each of the mail's hosts from uplink's origin, by path
(`img-src data: <origin>/api/remote-image/<host> …`; the origin named:
Firefox does not match a `srcdoc` frame's `'self'` to the origin it
inherits); the server serves a URL only at the path of its own host, so
that a host shown cannot pass for another. A sender then learns the server's address, a
fixed user agent (`Mozilla/5.0 (compatible; uplink)`) and when the mail
was shown, but nothing of the browser: no client headers, cookies or
referrer. Remote fonts and stylesheets still don't load. Shown, the mail's
`<style>` elements end in a comment: Firefox reuses a sheet it parsed
for an earlier document of the same text and principal, with its images
as that document's CSP refused them, and would otherwise not show those
of the frame shown without them (the comment names the hosts shown).

The user may have remote images shown unasked by rules ("Always show ▾"
beside "Show them"), until asked not to (from the message's menu): all
of a sender's, by the `From:` address or its domain (exactly: not its
subdomains'), or those at a host, whoever's mail they are in, as the
menu offers them for the message, with how many of its images each host
has. Mail of hosts only some shown says "Some remote images are not
shown." Rules are lowercased, kept by uplink alone (`image_rule`) and
set by an op, `mail.always_show_images`, which undoing reverses; a
message loads with the rules it has, and events since change them.
`From:` is not authenticated, so anyone may claim to be such a sender,
and anyone may put an image of a host shown in their mail: what that
gives them is what showing would, that the mail was opened, when, and
by uplink's server. Exact hosts, rather than their sites: the user's
mail has tracking pixels on other hosts of the same site as the images
it shows (`click.` or `email.` beside `images.`) as often as on other
sites. The endpoint
(behind the session) fetches only from public addresses (not loopback,
private, link-local, shared, benchmarking, multicast or reserved ones,
nor IPv6 ones carrying such an IPv4 one: mapped, compatible, NAT64's or
6to4's; checked as names
resolve and at each of at most 5 redirects, with no HTTP proxy to resolve
past the check), so that a mail cannot make the server reach what only
it can; but for the hosts in `remote_images.private_hosts`, exact names
the user trusts mail's images of (an intranet's), fetched from at
whatever they resolve to, as of the next connection to them. Refused, it
says so: `<host> resolves only to addresses not of the public internet
(<addresses>)`, not as a failure of DNS. Those in
`remote_images.direct_hosts`, it redirects to (307, over HTTPS): the
browser loads them itself, with its cookies, for images served only to
those signed in (an intranet GitLab's avatars). The frame's CSP has each
shown host's `https://<host>` beside its path; the app's, which the
frame inherits, has only the direct hosts', so that no other host's
image is loaded by the browser, rewritten or not. Any mail's images of a
direct host then make the browser send it requests as the user, so
those are hosts the user trusts with that; and the browser must send
cookies to them from uplink's site (in Firefox, not with Enhanced
Tracking Protection on for it). It serves only `image/*` responses, of at most 16 MB, within
30 s, with `nosniff`, `Content-Security-Policy: sandbox` (an SVG opened
as a page runs nothing in uplink's origin) and a day's private caching;
anything else is a 502.

Mail sees white paper whatever the theme: the frame element has
`color-scheme: light`, so the frame's `prefers-color-scheme` is light,
and mail with a dark mode of its own (often partial: dark text turned
light on backgrounds it leaves light) keeps to its light one. In a dark
theme (the parent's `prefers-color-scheme`, as a class on the frame's
root), the frame's page is then inverted with its hues kept
(`filter: invert(1) hue-rotate(180deg)`, as Dark Reader's filter mode),
and its images, videos and background images inverted back: mail is
written for white paper, and whatever colours it sets become their dark
counterparts. Mail designed only dark comes out light. Pictures come out a
little muted: the filter is not exactly undone. The page and the frame
carry `<meta name="darkreader-lock">`, so that the Dark Reader browser
extension, which a user may keep for other sites, does not darken them
again.

Attachments: `LoadMessage` lists the message's parts other than its body
(name, MIME type, decoded size; `inline` if the HTML body shows it), and
`GET /api/messages/{message}/attachments/{index}` (behind the session,
like everything) serves one as a download: `Content-Disposition:
attachment`, `nosniff`, and `Content-Security-Policy: sandbox`, so that
an HTML attachment opened anyway cannot act as uplink's page. Attaching
files to drafts: §7.4.

### 8.10 IMAP — receive

Any mail server: account kind `imap`, read by IMAP (`async-imap`, over
TLS from the start or by STARTTLS; never in the clear) and sent from by
SMTP (§8.11). Gmail and Microsoft 365 keep their own kinds, whose APIs
fit uplink better (§8.1, §8.3).

- **Sign-in**: the user name (the address unless `user` says otherwise)
  and the password `uplink password --account <id>` seals
  (`accounts/<id>.password`, §13.4), read at each sign-in so a new one
  applies without a restart; or, with `oauth` configured, an access
  token by XOAUTH2 (§13.7).
- **Folders** are labels, an entry in exactly one, as Microsoft 365's
  (§8.3), and they take the same ids: `INBOX`, and the special-use
  folders (RFC 6154, from `LIST`) `\Sent` → `SENT`, `\Drafts` → `DRAFT`,
  `\Trash` → `TRASH`, `\Junk` → `SPAM`, `\Archive` → `ARCHIVE`; a server
  without the attribute has the folder of the usual name (`Sent`, `Sent
  Items`, …, `Archive`), and one without either has it made when first
  filed in (`CREATE`), so that archiving works everywhere. Virtual
  folders that show what others hold (`\All`, `\Flagged`) are left out,
  as are those that cannot hold mail (`\Noselect`). Other folders are
  `mailbox:<name>`, named by their decoded path (modified UTF-7, the
  server's hierarchy delimiter shown as `/`).
- **State labels**: `\Seen` unset is `UNREAD`, `\Flagged` is `STARRED`,
  `$Important` (RFC 8457) is `IMPORTANT` (Stalwart reports it as
  `\Important`, which is read as it too); other keywords are labels
  `kw:<keyword>`, but for those of clients' conventions (`$Forwarded`,
  `$Junk`, …). A message with `\Deleted` is
  gone, as other clients show it.
- **Entries** are keyed `<uidvalidity>:<uid>:<folder>`. IMAP has no id
  that survives a move (OBJECTID, RFC 8474, is not widespread), so a
  message moved gets a new key: an entry gone from one folder whose
  Message-ID is new in another moved there, and is re-keyed
  (`MailboxObserved.rekeyed`), not removed and added, so that what the
  user did to it, and its undo, stay with it. That holds for moves by
  uplink (§6.6) and by other clients, and for a folder renamed.
- **A step** checks every folder's `STATUS` (messages, UIDNEXT,
  UIDVALIDITY, and with CONDSTORE, RFC 7162, HIGHESTMODSEQ), after a
  `NOOP`: of the folder the connection has selected, a server may answer
  as the connection last saw it (Dovecot does; RFC 9051 asks clients not
  to ask), and the NOOP brings that up to date. With CONDSTORE, a
  folder as recorded has not changed and is skipped. A
  folder that changed is selected; `UID SEARCH UNDELETED` lists what it
  holds, against which the entries recorded in it are gone or kept, and
  the rest is new; flags are fetched for all, or with CONDSTORE those
  changed since the recorded mod-sequence, and recorded where they
  differ from what is observed. A UIDVALIDITY changed makes the folder's
  entries gone (and, by Message-ID, re-keyed to the new UIDs). Folders
  are looked at one by one, so a move made meanwhile could be seen half
  (gone from one, not yet in the other): a step that saw messages come
  or go takes every `STATUS` again, and if any changed, records nothing
  and is taken again. New mail
  is fetched (`BODY.PEEK[]`, so not marked read; `INTERNALDATE` is when
  it was received) 50 at a time, Inbox first and newest first, each
  step one log entry, so a first sync goes in steps between which the
  task pushes and sends, as Gmail's listing does (§8.1); the account is
  listing until the first sync has fetched all. Where it has got is not
  kept: each step finds what is still new anew. A folder's state is
  recorded once all its new mail is (`account.sync_state`:
  `{"listing": …, "folders": {<name>: {uidvalidity, uidnext, messages,
  highestmodseq}}}`); a step that changes nothing records nothing.
  Polled every 30 s.
- **Watches** tell of changes as they happen, on connections that do
  nothing else, waiting by IDLE (RFC 2177; a server without it is only
  polled). A server with NOTIFY (RFC 5465, e.g. Dovecot) tells of every
  folder, on one connection: `NOTIFY SET (personal (MessageNew
  MessageExpunge FlagChange MailboxName))`, after `ENABLE CONDSTORE`, as
  NOTIFY tells of a folder not selected by STATUS, in which a flag
  changed shows only as a new HIGHESTMODSEQ; folders made since are told
  of too. Elsewhere IDLE tells of the selected folder only: the Inbox is
  watched, and the folders the account names (`watch`, by their path,
  `/` between levels), each on a connection of its own; the others wait
  for the poll. Other clients do alike (Thunderbird checks the folders
  the user ticks, K-9 pushes the folders of the classes the user picks),
  as servers limit a user's connections (Dovecot to 10 an address, by
  default; Gmail to 15), so what a folder watched costs is the user's to
  weigh; with NOTIFY, `watch` is not needed, and the log says so. What a
  watch tells wakes the sync task (`Provider::told`), which takes a
  step as for a poll; so does a watch's (re)beginning, as changes may
  have been missed meanwhile. An IDLE is renewed every 10 minutes (RFC
  2177's limit is 29), which also finds a connection lost without a
  word; a watch that fails (a folder named that the server lacks
  included) begins anew 30 s later, polling going on meanwhile and the
  failure recorded (§8.14). The watches begin as the task first waits.
- **Threading**: IMAP servers give no thread ids, so they are the
  headers': the first message a message's `References` names, else the
  one it replies to (`In-Reply-To`), else itself. Unlike Gmail's, such
  threads do not join messages by subject.
- **Push**: a message's flags are stored (`UID STORE +FLAGS.SILENT` /
  `-FLAGS.SILENT`), then, if its folder is to change, it is moved (`UID
  MOVE`, RFC 6851; without it, `UID COPY`, `\Deleted` and `UID EXPUNGE`,
  RFC 4315; a server with neither refuses moves, as the plain `EXPUNGE`
  would remove others' deleted mail too). The flags added, those
  removed and the move are each a request with an outcome of its own;
  once one fails, the rest are not sent. The move's `COPYUID` (RFC 4315;
  of `MOVE`, RFC 6851 §4.3) is the message's new key, recorded with the
  move's outcome; a server not telling it leaves the key unknown, until
  the next step re-keys the entry by Message-ID (§6.6.5). A `NO` is a
  refusal; an entry whose folder or UIDVALIDITY is gone is left for the
  next step to re-key or remove.
- **Connection**: one per account, kept between steps and made anew
  after a failure.

### 8.11 SMTP — send

- **Transport**: SMTP submission (`mail-send`, the stalwartlabs crate
  beside mail-parser and mail-builder), over TLS from the start (port
  465) or by STARTTLS (587), signed in as IMAP is. The envelope is from
  the message's From (`MAIL FROM`, the draft's identity, §8.5), to its
  To, Cc and Bcc; the Bcc header is left out of what is transmitted. A
  server that does not let the account send from the address refuses
  `MAIL FROM` (Stalwart: 501, unless the address, or its domain's
  catch-all, is the account's), which refuses the send.
- **Outcome**: a failure before the message is written (connecting,
  signing in, `MAIL`, `RCPT`) did not send it: a 5xx reply refuses it, a
  4xx or a broken connection leaves it to be tried again. A reply to
  `DATA` says what became of it; no reply, once it was written, is an
  unknown outcome (§6.7).
- **Sent**: SMTP leaves filing to the client, so once the server accepts
  the message, it is `APPEND`ed to Sent (`\Seen`), the copy that becomes
  its entry when synced (§8.6). If that fails, it was sent all the same,
  and is listed as waiting for its copy.
- **Unknown outcomes are not resent**: as the copy in Sent is uplink's,
  filed only once the server accepted the message, finding none does not
  show that it did not go out (unlike Gmail's and Graph's, §6.7). Such a
  send stays unknown until its copy turns up (a server that files
  submitted mail itself) or the user decides. (Open: a way to decide in
  the outbox: "send again" or "it went out".)

### 8.12 POP3 — receive

For servers with POP3 only, or accounts kept that way: kind `pop3`, read
by POP3 (uplink's own client, RFC 1939: `UIDL`, `RETR`, `DELE`; TLS from
the start, port 995, or by `STLS`, 110; signed in by `USER`/`PASS` or
`AUTH XOAUTH2`, as IMAP accounts are) and sent from by SMTP (§8.11).

- **Mail is downloaded**, and is uplink's from then on: an entry per
  message, keyed `uidl:<unique id>`; the maildrop's ids not among the
  entries are new, downloaded newest first, 50 a step, each step one log
  entry, as IMAP's are (§8.10). A message gone from the server (deleted
  by another client) stays. `received_at` is the first `Received`
  header's date (the last hop's), else the `Date`, else the download's
  time; threads are the headers' (§8.10). `account.sync_state` says only
  whether the first sync is still listing: what was downloaded is the
  entries.
- **Deleting from the server** is the account's choice
  (`delete_after_download`, off by default, so that other clients still
  see the mail): each step, once its downloads are recorded, `DELE`s
  every message of the maildrop already downloaded, which the server
  deletes as the session ends (`QUIT`); a session that fails before it
  deletes nothing, and the next step deletes again.
- **Labels are uplink's**: POP3 has no folders or flags to keep in step,
  so the account has Gmail's system labels (`INBOX`, `UNREAD`, `STARRED`,
  `SENT`, `SPAM`, `TRASH`; none a folder, so archiving takes `INBOX`
  away); new mail is in `INBOX`, unread. A change takes effect as it is
  pushed (§6.6), touching nothing at the server.
- **Sent mail** is filed by uplink: once the SMTP server accepts it, its
  entry (`sent:<Message-ID>`, labelled `SENT`) is recorded, which settles
  the send (§8.6). An unknown outcome waits for the user, as an IMAP
  account's does (§8.11).
- Polled every 60 s: each poll signs in anew, which providers may limit.
  A server without `UIDL` cannot be synced (the step fails, saying so).

### 8.13 JMAP

Any mail server that speaks JMAP (RFC 8620, core; RFC 8621, mail; e.g.
Stalwart, Fastmail, Cyrus): kind `jmap`, read, filed and sent from by
JMAP alone. The client is uplink's own, on the server's shared `reqwest`
one, as Gmail's and Graph's are: `jmap-client` (Stalwart's crate) makes
an HTTP client per request, cannot trust another root, and keeps the
credentials it was built with, which an OAuth token outlives.

- **Session**: `session_url` (`https:` only; most servers' is
  `https://<host>/.well-known/jmap`) names the API, blob and event
  source URLs and the mail account (its primary one); a server without
  the core, mail and submission capabilities is refused. The session is
  fetched anew once a response's `sessionState` differs from it.
- **Sign-in**: the user name (the address unless `user` says otherwise)
  and the password `uplink password` seals, by HTTP's `Basic`; or, with
  `oauth`, an access token, by `Bearer` (§13.7). What signs in is kept
  until a 401, after which the next request reads the password anew, or
  refreshes the token.
- **Mailboxes are labels** (kind `mailbox`, §6.6): an email may be in
  several, and adding one leaves the others. But Trash, Junk and the
  Archive are folders (kind `folder`): trashing an email, as RFC 8621
  has it (§4.6), leaves it in Trash alone, so that other clients do not
  show it in the Inbox too; reporting spam the same. JMAP keeps every
  email in some mailbox, and uplink keeps it so (§6.6): archiving
  (removing `INBOX`) an email in no other mailbox files it in the
  Archive, and giving an email in the Archive a mailbox takes it out.
  Undo restores the mailboxes; restoring from Trash otherwise (removing
  `TRASH`) files the email in the Archive, as the server no longer has
  where it was. Those of a role take the ids of the Gmail labels that
  mean the same: `inbox` → `INBOX`, `sent` → `SENT`, `drafts` →
  `DRAFT`, `trash` → `TRASH`, `junk` → `SPAM`, `archive` → `ARCHIVE`;
  each but the Inbox is a label whether or not the server has its
  mailbox, which is made (`Mailbox/set`, of the role) as an email is
  first filed or sent into it. The rest are `mailbox:<id>` (by the
  server's id, which a rename keeps), named by their path
  (`Parent/Child`). Virtual mailboxes (`all`, `flagged`) are left out.
  An email another client left in Trash and elsewhere shows in Trash
  only, as Gmail's does.
- **State labels**: `$seen` unset is `UNREAD`, `$flagged` is `STARRED`,
  `$important` (RFC 8457: as a server's filters or a classifier set it,
  or the user, `+`/`-`) is `IMPORTANT`; other keywords are labels
  `kw:<keyword>`, but for those of clients' conventions (`$answered`,
  `$forwarded`, …).
- **Entries** are emails, keyed by their ids, which JMAP keeps as an
  email moves; threads are the server's (`threadId`), however it
  groups them (RFC 8621 §3 leaves that to it, suggesting a message id
  shared and the same subject, as Stalwart and Gmail do).
- **A step** is one request: the mailboxes (all of them, each step, as
  they are few; the labels are recorded where they differ), and the
  emails' changes since the recorded state (`Email/changes`, at most 50),
  with the changed emails' mailboxes and keywords (`Email/get`, by
  back-reference). An email new to uplink, created or updated, is
  downloaded (its blob, 4 at once) and recorded as received at its
  `receivedAt`; one it has is relabelled; one destroyed is removed. More
  changes than a step takes are taken by the next at once. A state the
  server can no longer calculate changes from (`cannotCalculateChanges`)
  lists the emails anew. A step that changes nothing records nothing.
- **Listing**, the first sync or a state lost, is Gmail's (§8.1): the
  state as it began is recorded (`account.sync_state`:
  `{"emails": <state>, "listing_before": <entry>}`), the emails are
  listed newest first (`Email/query` by `receivedAt`, 500 a page, each
  after the last one's id, by `anchor`, so that emails gone meanwhile
  shift nothing), the new ones fetched 50 a step, and the ones known
  before it began relabelled; at its end, what was not listed is
  removed and the state recorded (`{"emails": <state>}`). What changes
  meanwhile, the polls record, which go on between its steps, each step
  beginning with one, and move the recorded state on: new mail is not
  held up by the listing. A listing interrupted
  resumes, listing anew and fetching only what it has not; so does one
  whose anchor is gone (`anchorNotFound`).
- **Push**: each email's keywords and mailboxes are patched (`Email/set`,
  `keywords/<k>` and `mailboxIds/<id>`, so that what other clients
  changed meanwhile stays); a `notFound` is left for the next step to
  remove, any other error is a refusal (as is a patch that, by another
  client's change meanwhile, would leave an email in no mailbox).
- **Event source** (RFC 8620 §7.3): a connection of its own tells of
  changes to emails and mailboxes as they happen, waking the sync task
  (`Provider::told`), which takes a step as for a poll; so does the
  watch's (re)beginning. It asks for a ping a minute (Stalwart pings
  every 30 s at least), and one silent for 5 minutes is taken for lost;
  a watch that fails begins anew 30 s later, polling going on meanwhile
  (every 30 s) and the failure recorded (§8.14). The watch begins as the
  task first waits. (Stalwart tells nothing of an `Email/import`; of mail
  delivered, it does.)
- **Sending** (§6.7): the message is uploaded and imported into Drafts
  (`Email/import`, `$draft` and `$seen`), which is recorded
  (`SendDrafted`), then submitted (`EmailSubmission/set`, the envelope
  the server's: From, and To, Cc and Bcc; the server takes Bcc out of
  what it delivers, and the copy keeps it), as the server's identity
  of the message's From (§8.5), else of its domain (`*@domain`, RFC
  8621's wildcard), else any identity at its domain; with none, the
  send is refused. The envelope is from the identity's address, the
  message from its own: Stalwart has identities of the account's
  addresses only (it makes one of each, and none of a domain's
  catch-all, nor lets one be made), so mail from an address at a
  catch-all's domain goes as another address there, its bounces to
  that, its domain aligned for DMARC. The copy moved
  from Drafts to Sent as the server accepts it (`onSuccessUpdateEmail`):
  the draft is the copy (`SentCopy::Id`). Before a draft recorded is
  submitted again, its submissions are asked for (`EmailSubmission/query`
  by `emailIds`): one there means it went out. A failure before the
  submission did not send it; a submission refused (`notCreated`), or a
  draft gone, is a refusal; an answer lost is an unknown outcome,
  settled by the copy in Sent once synced, or else sent again after 5
  minutes, which finds the submission if it was made (`FILES_SENT`).
- **Connection**: HTTP's, kept by the client; a request may take a
  minute, a blob ten.

### 8.14 Watches failing

A provider's watch (Gmail's Pub/Sub, §8.1; Microsoft 365's IDLE at
Exchange's IMAP, §8.3; IMAP's IDLE or NOTIFY, §8.10; JMAP's event
source, §8.13) is what makes changes show as they
happen; while it fails, they show at the next poll only, which the user
cannot tell from the mail by itself. So the account records, as an
observation (`account.watch_failing`, "Not watched, only polled: …",
then "Watched again"), when its watch starts failing, with the error,
and when it is watched again; not at each retry, as for pushes (§6.6).
An account of several watches (IMAP's Inbox and the folders it names)
fails while any does, with each one's error. The watches tell the
account's sync task (`Provider::told`) as each fails and (re)begins;
the task records what differs from what is recorded, so a failure
recorded before the process stopped ends as the watches begin again. A
server that cannot watch (IMAP without IDLE) is polled as it is to be,
not failing. `ListAccounts` tells each mail account's `watch_failing`
(the error, and since when), and an `account_changed` event that it
changed; the nav marks the account "(not watched)", the error and since
when in its tooltip.

---

## 9. Matrix pipeline

### 9.1 SDK & shape

`matrix-sdk` 0.19 (matrix-rust-sdk, the crate Element X uses), with E2EE,
one client per account. Its stores (state, crypto, event cache) are
SQLite under the account's directory (`matrix/<id>` under the data directory), encrypted with a passphrase
derived from the master key (`MasterKey::derive("matrix-store:<id>")`).
The SDK does not keep the session (access token, device id); uplink seals
it in `session.sealed` there (§13.4).

The account's sync task (`uplink_matrix::sync`) runs two loops on the
client:

- **Receiving.** `/sync` (v2, §15.6) long polls of 30 s, from the token
  recorded in `account.sync_state`, passed explicitly: the SDK's own
  stored token is not used, so what uplink recorded and where it syncs
  from always agree. A response that changes something uplink stores is
  recorded as one `matrix.synced` observation (rooms upserted, events
  added, own receipts applied, the token updated) in one transaction.
  Responses that change nothing uplink stores (empty long polls, others'
  receipts) are not recorded, to keep the log quiet; the next sync
  starts from their token all the same. After a restart, sync resumes
  from the recorded token, and events already stored are skipped. The
  SDK decrypts as it syncs. The filter lazy-loads members, drops
  presence, and keeps receipts and typing of the ephemeral events.
  Who is typing (but the account), and that others sent read receipts,
  are pushed as notices (§5.5) once the response is recorded.
- **Sending.** On every user op (the hub), or every 30 s: sends queued
  messages (§9.3) and pushes the read marker (§9.5).

### 9.2 Persistence

Every timeline event becomes a `matrix_event` row: its type, for
`m.room.message` its `msgtype` and plain-text `body`, the event JSON
(decrypted, if it was encrypted and could be), whether it was encrypted,
and the sender's display name in the room at the time. A sender who had
none then (a member joined before they were named, as a bridge's can
be) is named by the name they were given next, their first later member
event with one, once it is stored, and the messages' rows are changed
(`TimelineChanged`).

**Nothing is dropped:** the timeline shows text message types (`m.text`,
`m.notice`, `m.emote`) as text, undecryptable events as such, and every
other event — other message types, state events, types uplink has never
heard of — as its raw JSON, collapsed under its type. This is the "fail
open" invariant from the ROADMAP: don't drop, don't crash, display
verbatim.

The first sync has no token, so the homeserver answers at once, but
building an answer with every room can take it minutes on a large
account: its request is allowed 10 minutes (the SDK times a sync out
30 seconds after its long poll, and the first sync's long poll is set to
that).

uplink keeps where it synced to (`account.sync_state`) and names the
token in every sync; the SDK's own copy is forgotten when the session is
restored. The SDK skips a response whose `next_batch` is the token it
has, taking it for one it processed; but a first sync that ends where the
last one did (nothing happened since, as after pairing) is not that one,
and has every room.

**Relations.** Each event's relation is stored with it, from its JSON
(V0025): `m.relates_to`'s `rel_type` and `event_id`, a reply's
`m.in_reply_to`, a redaction's `redacts` (in the content from room
version 11, at the top level before), and whether it is redacted. The
timeline folds into a stored event what is of it, as Element shows
them, and does not list them on their own:

- **edits** (`m.replace`, messages by the same sender with
  `m.new_content`): an event carries its latest, by `origin_server_ts`
  then event id; an edit is not edited itself. Its other edits are
  listed by `ListEdits`;
- **reactions** (`m.reaction` with `m.annotation`): an event carries
  them by key, in the order first reacted with, each sender once, with
  the reaction's event (redacting it takes the reaction back). A custom
  reaction (MSC4027) has an image's `mxc:` URI for its key, and is named
  by the first `com.beeper.reaction.shortcode` its reactions give;
- **redactions**: the event redacted is redacted in storage too, by the
  room version's rules (ruma's, the SDK's fallback version if it does
  not know it; an encrypted event's payload, which may not be canonical
  JSON, loses its content), with `unsigned.redacted_because`, as the
  homeserver would serve it. Redacted relations stay folded: a
  redacted edit or reaction no longer counts. A reaction that came
  redacted (and so no longer says what it was of) is not listed either.

Relations of events not stored are listed, as their raw JSON, since
nothing is dropped. A reply carries the event it answers, if stored,
with its latest edit, for the reply to show. A sync that adds or
redacts relations names the events they change as `TimelineChanged`,
which clients load again (`ListRoomEvents`). Pages count only the
events listed; so does the unread count, which skips redacted messages
too.

**Threads.** A message of a thread (`m.thread`) whose root is stored is
the thread's, not the main timeline's (`thread_root` names the root):
the thread lists it (`ListThread { room, root }`: the root, and its
messages in timeline order, and its read marker, §12.15), and pages do
not count it; the unread count does only if the thread is followed
(MSC4306: a thread not followed is no activity), after both the room's
read marker and the thread's. The root sums its thread up (`thread`: how many messages,
and the latest, as a reply shows what it answers). A thread message's
fallback reply (`is_falling_back`, to the thread's latest, for clients
that do not know threads) is no reply; a reply within the thread is.
Of a thread whose root is not stored (not yet fetched), messages are
listed in the main timeline, marked as of a thread; once the root is
stored, `TimelineChanged` names them, and clients find them the
thread's. A thread's root changes (`TimelineChanged`) as messages are
added to the thread, and as its latest is edited or redacted.

**Following threads.** As Slack's, a thread the user follows notifies
of its replies, and one they do not follow does not, but of mentions:
by MSC4306's thread subscriptions, which the homeserver keeps and its
push rules act on (§9.5), where it has them (it advertises
`org.matrix.msc4306` in `/versions`, which the SDK caches a day, so
it is asked anew as uplink starts; else threads cannot be followed,
and notify as the push rules alone say, as before). Following a thread
is desired state (§6.6), a field of each thread by its root (V0080
`matrix_thread_follow`; a thread of no row is not followed), pushed as
a manual subscription (`PUT
/_matrix/client/unstable/io.element.msc4306/rooms/{room}/thread/{root}/subscription`)
or none (`DELETE`), and read back by `GET`, a thread at a time. A
message's root lists whether its thread is followed (`followed`, as
asked for), a thread not yet started too. The user follows one:

- **by writing in it**, as MSC4306 prescribes: a message sent to a
  thread (a file in reply to one of its messages too) follows it, once
  the homeserver accepted it, by the op that sent it (§6.7), which the
  outbox lists it under. Undoing the send does not unfollow, as
  deleting one's reply in Slack does not;
- **by starting it**, so that a thread others start by replying to the
  user's message is followed: every message the user sends to a
  room's main timeline (not an edit, a reaction, a redaction or a
  change of state) follows the thread it would be the root of, alike,
  at one request more per message. MSC4306 says a client subscribes
  only for what it sends itself, as it sends it: what the user sends
  from another client (a bridged network's own app, through the
  bridge's double puppeting) follows nothing, unless that client does;
- **by being mentioned in it**: a message of a thread not followed that
  notifies and highlights (§9.5: of a thread not followed, only
  mentions and keywords notify, and they highlight), news (§12.15) and not from the account, nor from a sender it ignores
  or that is banned, follows its thread automatically (MSC4306's
  `automatic`, naming the message), which the homeserver skips if the
  user unfollowed the thread after the message came
  (`IO.ELEMENT.MSC4306.M_CONFLICTING_UNSUBSCRIPTION`): it stays
  unfollowed, as the user asked. Not an op: what the homeserver has
  then is observed (`matrix.follows_seen`);
- **by hand**: "Follow thread" or "Unfollow thread" in the thread's
  panel and in a message's menu, and `f` on its line (§12.5)
  (`SetFollowed { room, root, followed }`, `matrix.set_follows`,
  undoable). Unfollowing is Slack's "Don't notify me about replies":
  the thread's messages stored stop notifying (`notify` cleared, but
  of those that highlight), so what stood of them is let go (§12.16).
  Following notifies of what comes after, not of what came.

Threads followed before uplink did are the homeserver's; uplink follows
none of the past by itself (no message sent or mention is news then).

**HTML.** A message's HTML `formatted_body` (and its latest edit's) is
listed sanitized, as mail's is (§8.9), by the server: the tags and
attributes the Matrix spec suggests clients show, and no others; links
open in a new tab; a code block keeps only its `language-*` class; a
reply's fallback (`mx-reply`) is dropped, as the client shows the reply
itself. Images show the homeserver's media only (`mxc:`), as the server
serves them (§9.8); nothing remote loads. The HTML is in the app's page,
not a frame: what keeps it there is the sanitizing, and the page's CSP
(§13.1). Of uplink's own URLs, it has only the event's media's, of
well-formed `mxc:` URIs (a server name and an id of the spec's
characters; not `.` or `..` for a server name, which ruma takes, as of
DNS's characters): a path the browser takes as it is. Otherwise
dot-segments, which it resolves (`%2e` too), would reach anything of
uplink's, its fetches of mail's remote images most of all: a message
would have the server fetch whatever it names as it is shown. The
client builds the paths of the media events send, of avatars and of
previews' images so too. `html/hostile.rs` checks it against hostile
messages, and the `e2e` test in Chromium and Firefox.

The timeline is ordered by `pos`, not by id: ids are in the order
events were stored, and events fetched later may be earlier. A synced
event comes 2^20 after the room's last; read markers and receipts
compare by position too. A sync whose timeline leaves events out
(`limited`, as the first sync does) records a gap before the first
event it stores; so did V0028, before the first event of each room,
unless it is `m.room.create`. Pages of the timeline list the gaps just
before their events (and after the last, if it is the latest), which
the client shows as rows, and `FillGap` fills: the server asks the
homeserver for the context of the event after the gap, for a token
before it (pagination tokens are not kept), and for the 50 events
before that (`/messages`, lazily loading members, whose events give the
senders' names then). The observation `matrix.filled` stores those not
stored yet, newest first, until one that is, which closes the gap; they
go just before the gap's event, one apart (so no position ever
changes; a gap holds 2^20 - 1 events). A new gap before the oldest
replaces the old, unless the gap closed or the room's start was
reached. The account's own read receipts and fully-read marker, as its
client keeps them, move the markers as a sync's do (§9.5): the events a
sync named them for may not have been stored then, and those fetched
before them are read. It logs `TimelineFilled` (the listed events added, and the
gap left), and `TimelineChanged` of the events they relate to.

**History fetched by itself.** Search finds only what is stored, so
rooms small enough (joined members up to the account's
`history_members`, §3.2: direct chats and groups) have their gaps filled
by a task by the sync task's side, page by page (1.5 seconds apart,
sparing the homeserver, as Element's crawler pauses), until the room's
start or as far back as its history visibility lets the account see:
the latest history first, of whichever room (the gap whose event after
it is the latest), as mail's first listing goes newest first. Spaces
are not, and neither are rooms not joined. Larger rooms, of mostly
others' history and large (public ones: millions of events), keep what
is synced and scrolled to. A gap whose filling fails is left for ten
minutes, while the others are filled. Filled history is not news: a
room's activity is its latest event (§12.15), and fetched events neither
notify nor highlight (§9.5). (Planned: for large rooms, the history
around the account's own messages, `/messages` filtered by sender,
which needs gaps bounded on both sides; and a room's own choice of how
much.)

How much is stored shows, as it is what search finds. A listed room
says it (`Room::history`): `whole`; or, of a room with gaps, `fetching`
or `partial` (too large to be fetched whole), with `since`, the time of
the event just after its latest gap, since which all of it is stored,
and of one being fetched, `created`, when it was created (its
`m.room.create`'s time, which sync records from the client's state,
V0056: `matrix_room.created`), how far back fetching it goes. The nav
says of a synced account whose rooms are being fetched, as of mail's
first listing, "(syncing, 43%)": of the time from the oldest one's
creation to now, how much is fetched, back to the latest `since` of
them (the latest history is fetched first, so every one is stored since
then); not linear, as rooms are of different times and paces, and
jumping to the end of a room whose history visibility hides its start;
99% at most until done, and without a percentage while no creation is
known. Its tooltip says how many rooms are left, and since when all are
stored. A search's
`Items` name the rooms whose messages it looked through (those their
own terms leave undecided) of which not the whole history is stored
(`partial_rooms`), which the list says under it, once all is loaded:
"Only stored history is searched, and not all of 2 rooms is.", which
unfolds into each room's `since`; a room's own search (§12.11) says,
after its last result, what of the room is stored.
Events that arrive undecryptable are decrypted once their keys come
(the observation `matrix.decrypted`, which updates the stored event in
place, logging a `TimelineChanged` of it and of what it relates to, as
it may turn out an edit or a reaction, no longer listed). A task by the
sync task's side retries: the events of a Megolm session when the SDK
receives its key (from another device, an import or the key backup);
every event stored undecryptable on start, when the key backup becomes
usable (as on recovering, §9.4), and when the SDK's key stream lags;
and the events a sync records undecryptable, as soon as it is
recorded. A failed decryption has the SDK look in the key backup
(`BackupDownloadStrategy::AfterDecryptionFailure`), if the device has
the backup's key. Events redacted meanwhile stay as they are.

### 9.3 Sending

`matrix.send` (`SendMatrixMessage { room, key, content }`) queues a send
in `matrix_send`, wanted (§6.7). `key` is the client's for the send (a
UUID, unique since V0058): asked again with it, as a request resent on a
new connection is (§12.3), the op is answered by the entry that queued
it, and not applied again (`uplink_tx_log::Repeated`). A send queued anew
by an undo has none. Its content (`MatrixContent`, stored as
JSON since V0026) is one of:

- **text**, in a `format` (V0061; `markdown` said Markdown or plain
  before, and V0030 marked the earlier sends Markdown). In Markdown: sent
  as `m.text` (or `m.emote`, for `/me`) with the plain body, and, if
  Markdown formats it, `formatted_body` in HTML (ruma's CommonMark, as
  Element does). Its links to users
  (`[name](https://matrix.to/#/@user:server)`, which Element shows as
  pills) mention them: the plain body has their names, and
  `m.mentions.user_ids` the users (intentional mentions; `{}` with
  none). Plain (`/plain`), it is sent as it is, mentioning no one by
  links. HTML (`/html`), it is the `formatted_body` as it is, its plain
  body the HTML as Markdown (htmd's), which mentions as Markdown does.
  Either way, `@room` as a word of its own (not of a user id,
  `@room:server`) mentions the whole room (`m.mentions.room`), which
  notifies its members as its power levels let the account. It may reply to
  a stored event (`m.in_reply_to`, without the fallback quote, which the
  spec no longer asks for), mentioning its sender, or edit one of the
  account's own messages (`m.replace`, with `m.new_content`, which
  mentions whom it does, and, for clients that do not know edits, the
  new content with `* ` before its body and its HTML, as Element marks
  it; the edit itself mentions no one anew). It may be of a
  thread (`thread`: the root, a stored event of no thread; not an
  edit): `m.thread`, replying to the root or a message of the thread if
  it does, else to the thread's latest message as a fallback
  (`is_falling_back`), as the spec asks;
- a **reaction** to a stored event (`m.reaction`, `m.annotation`); one
  with an image's `mxc:` URI (MSC4027) may name it by a `shortcode`
  (`com.beeper.reaction.shortcode`), as the web client does with those
  others reacted with;
- a **redaction** of a stored event not yet redacted (deleting a
  message, or taking a reaction back), through the redaction endpoint,
  which is deduplicated by transaction id too;
- a **file**, uploaded first to uplink's blob store (`POST /api/blobs`,
  as drafts' are, §7.4) with its name and MIME type: the SDK's
  `send_attachment` uploads it (encrypted, in an encrypted room) and
  sends it as `m.image`, `m.video`, `m.audio` or `m.file`, by its type,
  with an optional reply and thread, with the same thread fallback as
  text. An optional caption has a body and format, rendered with the
  same formatting and mentions as text. With a caption, the event's
  `body` is the caption and `filename` names the file. A retry uploads
  it again (only the event is deduplicated), which leaves the earlier
  upload unused;
- the room's **name** or **topic** (`m.room.name`, `m.room.topic`; empty
  takes it away), as state events. Setting state is idempotent, so a
  retry is safe;
- a change to a **member**: inviting, kicking (of one invited, revoking
  the invitation), banning or unbanning a user, with a reason (but an
  invitation), through the membership endpoints. These say no event id:
  sent, the send is synced at once (V0029 allows a sent send without
  one), and the membership event shows when synced. They have no
  transaction id, so after an interrupted send that went out, the retry
  may be refused as made already.

Whether the account may make a change to the room is the homeserver's to
say: a refusal needs a decision, as any.

Events are named by their Matrix ids, and must be stored in the room.
The web client shows it at once at the end of the room's timeline, as
the tab's own (`Timeline.local`), going out, and sends it after what it
sent before; once a load of the room's sends reflects the entry that
queued it (`as_of`), the server's shows instead, or the event synced
back. One the server refused (the room left, say) says why, with Retry
(the same key) and Dismiss; until the server has it, a reaction going out
can't be taken back by toggling it. The room's timeline shows it at the
end, with its state (`ListTimeline`), until it is synced back, and the
outbox lists it with the account's. Cancelling it (its undo, or
`CancelMatrixSend`) drops it while queued or refused; once claimed, it
makes it unwanted, settled by the outcome. The sending loop claims a
message (`sending`, so that a cancel knows it can no longer be fulfilled
at once) and sends it with transaction id `uplink-<id>`:

- accepted: `sent`, with its event id; `synced` once that event is synced
  (or at once, if sync delivered it first). If it was cancelled
  meanwhile, it is taken back (below);
- refused (4xx other than 429): `refused`, with the homeserver's reason;
  it needs a decision, and cancelling drops it. Cancelled meanwhile, it
  is dropped at once;
- anything else, including a send interrupted by a restart: queued
  again and retried with backoff — the homeserver deduplicates the
  transaction id, so a retry cannot duplicate the message. Cancelled
  meanwhile, it is dropped instead.

Cancelled once sent (as undoing it usually is, there being no send
delay), a send is taken back as nearly as Matrix allows
(`MatrixContent::retractable`), however long ago it was sent: a message,
a reply, a file or a reaction is redacted (others may have read it, or
been notified, and the room shows it deleted); an edit is redacted, which
shows the message as it was before it. The sending loop does it as it sends,
after the queued messages: it claims the send (`taking_back`), sends
what takes it back with transaction id `uplink-<id>-back`, and marks it
`taken_back`, reconciled. Failing for a passing reason, or interrupted,
it is tried again; refused, the send is `sent` again with the reason, and
needs a decision, as does one that can't be taken back: a deletion, or,
not yet, a name, a topic or a change to a member. Keeping it sent
(`KeepMatrixSent`, or undoing the cancel) resolves it. Undoing the cancel
before the take-back is claimed wants it sent again, which it is; once
claimed or done, it sends the message anew, as a send of its own (another
event, notifying again): the taken-back row stays, so that it knows what
to send.

### 9.4 Cross-signing pairing

`uplink matrix pair --account ID` (run as the service user) logs in with
the account's password as a new device ("uplink (ID)"), checks that the
homeserver logged in the configured mxid (it may spell it otherwise, in
another case), syncs once without rooms to upload the device's keys
(quickly, however many rooms the account has), and seals the session. A
pairing that fails before that logs its device out and removes the
account's state directory, so that it can be retried. It then asks for
the account's recovery key or Secret Storage passphrase: with it,
matrix-sdk's `Recovery::recover` imports the cross-signing keys (and the
key backup key) from Secret Storage, so the device signs itself and the
account's other devices trust it; left empty, the device stays
unverified. Typed at a terminal, both are read without echo; otherwise
a line each from standard input, for scripts. A running uplink picks
the paired account up within a minute (its sync task retries restoring
the session with backoff). To pair again, delete the account's state
directory: its stores belong to the old device.

Pairing is a CLI flow because it creates the device, once. What follows
is the SPA's, on an account's Security page (§12.12), answered by the
account's client and not logged (they are the account's state, not
uplink's): `GetMatrixSecurity` (uplink's device, whether the account's
cross-signing signed it, whether it has the cross-signing keys, the key
backup's and recovery's state, and the account's devices with their
trust); `RecoverMatrix`, which unlocks Secret Storage as pairing does,
for a device paired without; `ImportRoomKeys` of an export (an uploaded
blob) another client made, with its passphrase, answering how many
keys were new; and exporting the device's room keys, encrypted with a
passphrase, over HTTP (`POST /api/matrix/:account/room-keys`, the
passphrase as the body, as a download: a POST, as it reads a secret).
The sync task watches the backup's, recovery's, devices' and
identities' streams, and pushes `SecurityChanged` notices (§5.5).

A device paired without the recovery key verifies itself with another
of the account's devices, by comparing emoji (SAS), as Element does:
`VerifyMatrixDevice` asks a device, or every device of the account
(whichever answers), and `AnswerVerification` accepts one asked of
uplink, confirms that the emoji match or says they do not, or cancels.
Only verifications with the account's own devices are answered:
requests of other users are ignored. The verifications are the SDK's;
the account's entry in `Clients` keeps their requests (those ended are
dropped when another begins), listed in `MatrixSecurity`. Each is
watched while it lasts: comparing starts once a request is ready, a
comparison the other device starts is accepted, and every change pushes
a `SecurityChanged` notice. Once done, a device with the cross-signing
keys signs uplink's, and the SDK asks it for the account's secrets,
which a verified device gives.

### 9.5 Rooms list / unread counts

- A room's unread count is computed locally: messages (and undecryptable
  events, which nearly always are messages) from others after the read
  marker, or after the account's own latest message of the main
  timeline, which reads what it answers (as Element counts it), and
  news (§12.15): the history stored of before uplink synced the account
  is no more unread than it notifies (by the conditions queries find
  messages by, §8.7: `rooms::message`, `rooms::after`; `is:new` is
  after the fully-read marker alike), counted up to 1,000
  (`ROOM_UNREAD_COUNTED`; shown as `999+`): an exact count walks every
  one, tens of thousands in a busy room never read, on each list of
  rooms. Nor is a room walked whose newest event is not news (by the
  index of its events' times): it has none unread, however much history
  is after its marker. The homeserver's notification counts are not used, since they
  could not follow an undo. Of those, of the main timeline and threads,
  a room counts those that notify (`notifying`), by the account's
  push rules as its client evaluates them on sync (the SDK's push
  actions, of an encrypted event once decrypted, also late; V0032:
  `matrix_event.notify`, `highlight`; events stored before are
  neither; V0085: those that notify are found by their own index, as
  V0059's are of those that highlight); and, of those after the fully-read
  marker, those that highlight (mention the account, or a keyword:
  `mentions`, §12.15). But a thread's message: the SDK evaluates the rules of
  thread subscriptions (MSC4306, §9.2:
  `.io.element.msc4306.rule.unsubscribed_thread`, which mutes a thread
  not followed but for mentions, before a room's rules;
  `.io.element.msc4306.rule.subscribed_thread`, which notifies of one
  followed, the room's rules notwithstanding) knowing no thread
  followed, so uplink evaluates them again, of each thread as it has
  it (`follows::Evaluator`): of a sync's, as the homeserver says when
  its message comes (`GET`, a request per thread of the sync's
  messages), unless uplink's own opinion of it is pending, which
  stands; of a gap filled or a message decrypted late, as uplink last
  had it. The SDK's own threading support is left off: under sync v2 its
  store of subscriptions is never caught up, so it would ask the
  homeserver of every thread message it evaluates, filling a gap
  too. A homeserver may advertise thread subscriptions yet send no
  `postcontent` rules (one did): the rules uplink evaluates by then have
  the default ones it lacks (`follows::thread_context`; once per
  account, a warning says so), those it sent kept as sent, disabled
  too; else a thread's message would notify as the room's rules say,
  followed or not. And a mention, which follows a thread not followed
  (§9.2), is a message that notifies, as MSC4306 has it, *and*
  highlights: by the default rules, whatever notifies in a thread not
  followed highlights (`m.mentions`, the account's name, `@room`, a
  keyword as clients set them), so this departs from MSC4306's wording
  only where rules before `postcontent` notify of more (an `override`
  of the user's or a homeserver's that notifies of a room's every
  message), which would otherwise follow every thread of the room on
  its first reply. Such a message still notifies. Only news notifies or highlights: what was sent once uplink
  began to sync the account (`account.news_since`, §12.15), found by
  position after the marker (its index), the time only checked: since
  news began is most of a room, as it is used. The
  history a first sync, a gap's filling or decryption stores, however
  late, is neither, though the push rules evaluate it as any; V0060
  cleared it of what was stored before. The nav does not count them as
  Element does: a room is bold while unread, and its mark (§12.14)
  counts its messages that notify only while it is in a `count`
  bucket.
- **Browser notifications** are of the home buckets that notify
  (§12.16): of a room's messages that the bucket's query matches, as
  messages, and of its invitation. An invited room has one message: the
  invitation, the stripped `m.room.member` event of the account that
  sync gives (the SDK's `invite_details`), its sender the inviter,
  stored apart from the room's events (V0068 `matrix_invitation`), as
  it has no event id. It has no `ts` (stripped state has none), so it
  is positioned by when it was stored, seen by its own watermark, and is news unless the
  account's first sync stored it. The
  default buckets ask the push rules (`is:notifying`) of every message
  but mentions, so what the push rules mute does not notify, and what
  they notify of is in a bucket that notifies. A thread's messages are
  not unread (as the room's unread count, by the read marker of the
  main timeline, as uplink's receipts are unthreaded), so a thread's are
  in a bucket by the fully-read marker, which passes them as catching up
  does, as mentions are: those of threads followed that notify are
  Urgent (`is:followed is:notifying is:new`), as being addressed, as
  Slack's; of a thread not followed, only mentions notify. A bridged DM, which they
  take for a group chat (the bridge bot, its puppet and the user), is
  to be told to notify by a room rule, for every client alike.
- The read marker is desired state (§6.6). Showing a room, in a visible
  tab, marks it read up to the latest message from others wholly on
  screen (`MarkRoomRead`, quietly: no notice, and as shown, §12.15). The
  sending loop pushes an `m.read` receipt for it. The fully-read marker
  (§12.15) is kept and pushed alike, as `m.fully_read`.
  Receipts only move forward, so undoing a mark-read moves the marker
  back in uplink only.
- The account's own receipts from other devices move the marker forward,
  when past the latest receipt uplink sent or saw (so the echo of its own
  receipt does not undo an undo).
- A thread has a read marker of its own (MSC3771 threaded receipts,
  V0081 `matrix_thread_read`, by room and root), kept, pushed and moved
  by the account's own receipts alike: `MarkThreadRead { room, root,
  event, shown }` (`matrix.mark_thread_read`, of a message of the
  thread) sets it; the sending loop pushes an `m.read` receipt with the
  root as `thread_id`; the account's own receipts with a `thread_id`
  (synced, or of the threads a gap's page holds) move it, and only it:
  those unthreaded or of the main timeline (`main`) are the room's, as
  before. Its undo moves it back in uplink only. A thread's message
  counts (unread, notifying, mentioning) only while after
  its thread's marker as well as the room's: so the room's unthreaded
  receipt, which reads every thread before it as MSC3771 has it, still
  reads them, and what was read before threads had markers (V0081 gave
  none) stays read.
- Spaces nest the rooms they list (by `m.space.child` events with
  `via`), as Element shows them: a joined space has its joined subspaces,
  in its `order` (those without one last, then by room id), then its
  rooms, by activity; at the top are the spaces in no other, in the
  user's order, then the rooms in no space. A room may be in several
  spaces. Spaces that are only in each other go at the top; a space is
  never nested in itself. `m.space.parent` is not used: a child's claim to
  a parent is not the parent's listing. Spaces are not links, as their
  overview is deferred; an invited space is a room to join.
- The user's order of the top-level spaces is MSC3230's, as Element keeps
  it: each space's `org.matrix.msc3230.space_order` room account data
  holds an `order` (a string of `\x20`–`\x7E`, at most 50 long; others
  are ignored). Spaces with one go first, by it, character by character;
  then those without; ties by room id. It is desired state (§6.6):
  dragging a top-level space in the nav dispatches `OrderSpaces`, a list
  of `{ space, from, to }`, which the client computes as MSC3230
  recommends, changing as few spaces as it can: the space moved takes an
  order between its new neighbours' (as base-95 numbers, the shorter
  padded with spaces), and those before it without one take one too;
  where none fits between, its neighbours move as well. A space whose
  order is no longer `from` makes it a conflict; its inverse swaps `from`
  and `to`. Each space's order is a field (§6.6.1), V0070:
  `matrix_room.space_order_field`, reconciled as tags are (below): seen
  as a sync response's account data has it, or read back (`GET
  .../account_data/org.matrix.msc3230.space_order`, none if not found);
  set by the sender loop (no order is empty content), a refusal waiting
  in the outbox for a decision (undoing the op).
- Avatars: a room's `m.room.avatar`, or of a direct chat without one, the
  other user's, as the SDK's store has them when the room is synced (so a
  change to `m.direct` shows when the room next changes). The server
  serves a 64 px square thumbnail of a room's current avatar at
  `/api/rooms/:room/avatar/:server/:media` (the path names the
  `mxc://` URI, so it is cached for good), fetched by the account's
  client, through the SDK's media cache, as authenticated media; only
  PNG, JPEG, GIF and WebP, by their signatures. A room without one, or
  whose thumbnail fails, shows its name's first letter on one of six
  colours, by its id, as Element does.
- Bridges: a bridged room's avatar has a badge of its network, as
  SchildiChat's room list does: the icon of the bridge's protocol
  (`protocol.avatar_url` of its `m.bridge` state, else of
  `uk.half-shot.bridge`, as bridges still send it; the first, by state
  key, whose protocol has an id and an `mxc://` icon), titled by the
  protocol's display name, else its id. The room's avatar path serves
  that icon too (as the room's current images are all it serves). A
  bridge without an icon has no badge, nor one whose icon is the room's
  avatar (as of the space a mautrix bridge gathers a login's rooms in).
- Notification sound: Element's per-room custom sound, in
  `im.vector.web.settings` room account data. Of `notificationSound`
  (`{ url, name, type, size }`), uplink takes `url` if it is a string
  beginning `mxc://`, as Element does. It is Element's alone: no spec
  or MSC defines it, and Cinny, Nheko and Element X do not read it.
  Uplink has no way to set it, so it is observed state (§6.6), stored
  in `matrix_room.sound` (V0087) as each sync tells it: all on the
  first sync, then only changes. V0087 syncs Matrix accounts afresh to
  read sounds already set. The setting may also be account-wide, but
  Element sets it only per room, so uplink reads the room setting.
  `Room.sound` and the room's `Unseen` messages carry it. An
  invitation's sync carries no account data and its notification
  uses uplink's sound.
- Others' read receipts are the SDK's, as its store keeps them:
  `ListReceipts` gives each joined member's (but the account's; those
  the client knows, as members are lazily loaded) latest `m.read`
  receipt, unthreaded or else of the main timeline, for stored events.
  Clients show a member on the last listed event at or before it, as
  Element does. `SetTyping` records whether the account is typing in
  the room, and answers at once; a task per room sends the homeserver
  the latest wanted, each time it changes, so a stop never overtakes the
  start before it (§5.6). A failure is logged, not answered: typing is of
  the moment. The SDK makes the notice last 4 s: the web client renews it
  every 3 s while text is typed, and stops it when the box is emptied or
  sent.
- `ListMembers` lists the room's members as the account's client has
  them (loading them all first, as sync loads them lazily): joined,
  invited, asking to join, left or banned, with their power levels (none
  for a creator of a room of version 12, above any), whether the
  account may kick and ban each (its power is above theirs, and the
  room's levels allow), and whether it may invite and change the name
  and the topic. It is not logged; clients load it again as events
  arrive.
- **Tags**: a room's `m.tag` room account data, as Element keeps it:
  `m.favourite`, `m.lowpriority`, and the user's own, `u.` and a name
  (others' tags, as other clients may set, are kept and may be removed,
  not added). Each tag of a room is a field (§6.6.1), as Matrix sets and
  removes them one by one. V0069: `matrix_room_tag.field`, the field as
  JSON, with `desired`, `desired_by` (the opinion) and `decision`
  generated from it; a tag of no row is as `matrix_room.tags_known_at`
  says of all those: neither had nor asked for, known so since then.
  Observed are `m.tag` as a sync response has it (all of it, on the
  first sync; else only if it changed), not the client's store, and as
  read back (`GET .../tags`). `ModifyRoomTags { rooms, add, remove }` applies
  `SetRoomTags`, a list of `{ room, tag, desired }`, skipping those in
  effect so its inverse reverts exactly them; tagging a room a favourite
  untags it of low priority, and the other way, as Element and the SDK
  do (implied changes undescribed). The sender loop claims the tags
  wanted, in one entry, sets and removes each (`PUT`/`DELETE
  .../tags/{tag}`, without an order), recording each outcome as it ends,
  then reads back the rooms whose tags are to be confirmed, until none
  is left; it records pushes in flight as of unknown outcome when it
  starts, and expires those unknown long enough. A refusal, or a tag not
  kept, waits in the outbox, listed by op, for a decision (undoing the
  op). `Room.tags` lists those shown (as asked), sorted.
- **Pinned events**: whether an event is pinned is a field (§6.6.1) of
  the room's set `m.room.pinned_events`, keyed by the event, V0075:
  `matrix_room_pin.field`, with its place in the list as last observed
  (`pos`); an event of no row is as `matrix_room.pins_known_at` says of
  all those: neither pinned nor asked to be. Observed are the list as
  the client has it after each sync, and as read back (`GET
  .../state/m.room.pinned_events`, none being an empty list). Whether
  the account may pin is the room's power levels' (of a room invited
  to, the default levels'), V0033: `may_pin`. `SetPinned { room, event,
  pinned }` applies `SetPins`, a list of `{ room, event, pinned }`,
  skipping those in effect; only a stored event that is not deleted is
  pinned, any is unpinned. Matrix writes the list whole, so the sender
  loop claims the pins wanted and writes, per room, every event's pin
  as last pushed, else as observed (§6.6.1, sets): those of the
  homeserver in its order, then those pinned since, in the order
  asked. So a pin pushed and not yet synced back is not lost to the
  next, nor another member's pin seen. Each pin pushed records the
  write's outcome; the room is read back until confirmed. A refusal, or
  a pin not kept, waits in the outbox, listed by op, for a decision.
  `Room.pinned` lists those shown (as asked), in that order;
  `ListPinned` gives those stored. V0075 made the pins and unpins
  queued as sends (and their recorded ops) opinions of these.
- A room is recorded when a sync brings state changes too, not only
  timeline events, so that a name, avatar or space's children changed in
  a gappy sync are seen.

### 9.6 What we deliberately don't do

- No verifying other users, nor by QR code (§9.4). No setting up
  cross-signing, Secret Storage or a key backup, nor renaming or signing
  out devices: another client does.
- No deleting others' messages: one deletes one's own only (members are
  removed and banned, §12.11).

### 9.7 Joining and leaving

Membership is desired state (§6.6), a field of each room
(`matrix_room.membership_field`, V0071), reconciled by the model.
`ChangeMembership { room, change }` (join an invitation; leave a room,
or decline an invitation) wants joined or left; the account's sender
pushes it by a request of its own (`join_room_by_id`, `leave_room`: not
the SDK's room methods, which need the room in the SDK's store, and the
SDK forgets a room declined) and reads it back by a sync of that room
alone from the start, including rooms left (joined, invited, or left
when absent: plain state requests are forbidden in rooms one is not
in). Sync observes every room's membership as of the request (§6.6.2),
so one older than a push does not undo it. A refused change stays asked
for, and is not asked again: the outbox lists it as needing a decision
(§6.6), which undoing the op makes, keeping the membership as it is (an
op changes one room, so its undo is that decision). Rooms left are not
listed, unless being joined again.

Undo goes back to how the room was, as far as possible: a change nothing
of which was asked of the homeserver is cancelled; else it is reversed
(a joined room is left; a room left is joined again, which the
homeserver refuses unless the room lets one in), after any push in
flight. The inverse decides which when it is applied, since that is
when it is known, and is refused if another membership was asked for
since; its own inverse redoes. `tests/conduit.rs` joins an invitation, undoes
(leaves) and redoes (joins again), and declines another.

Rooms new to uplink are joined at once, as requests of the moment (they
log nothing; sync records the room, and leaving it is the op above):
`CreateMatrixRoom` creates one (named, with a topic, inviting users,
encrypted or not; private, or public under an address), `StartDirectChat`
opens the account's joined direct chat with a user, or creates one
(marked direct in `m.direct`; encrypted if the homeserver lists a device
of theirs to encrypt to, as Element does, so that a bridge's bot, which
has none, can read it), and `JoinMatrixRoom` joins by
address or id. Each answers `MatrixRoomJoined` with the room's Matrix id
once the homeserver has; its refusal (as of an address that does not
exist) is `Invalid`, with its reason. The client opens the room once
sync lists it. Creating a room and starting a chat are not sent again on
a new connection (a second would be made); joining is.
`ResolveRoomAlias { account, alias }` (not logged) answers
`RoomAliasResolved` with the Matrix id of the room an address is of, as
the account's homeserver resolves it; an address that does not exist is
`Invalid`, as above.

### 9.8 Media

The server serves the media events name, fetched by the account's
client through the SDK's media cache (as authenticated media, and
decrypted, of encrypted rooms):

- `/api/rooms/:room/events/:event/media/:server/:media` — the media
  `mxc://server/media`, if the event (or one of its edits) names it: as
  the file it sends (`url`, or an encrypted `file`), its thumbnail
  (`info.thumbnail_url` or `thumbnail_file`), an image of its
  `formatted_body` (custom emoji, inline images), or the image of a
  custom reaction to it (MSC4027). Only those, so that
  the web client cannot have the server fetch whatever it names. Its
  type is the event's `info.mimetype` (a thumbnail's,
  `thumbnail_info.mimetype`); an image named without one is known by its
  signature. Only images the browser decodes (PNG, JPEG, GIF, WebP,
  AVIF; not SVG, a document), video and audio are served `inline`;
  anything else is an `attachment`, named by the event's `filename` or
  `body`. Sandboxed (`Content-Security-Policy: sandbox`, `nosniff`), and
  cached for good: media never change.
- `/api/rooms/:room/events/:event/thumbnail/:server/:media` — the
  homeserver's thumbnail of such media, scaled to fit 800×600, as
  Element asks for: of plain media only, since the homeserver cannot
  see encrypted ones (their senders attach thumbnails of their own).
- `/api/rooms/:room/sound/:server/:media` — the room's current
  notification sound (§9.5). It is plain media, since Element uploads
  it unencrypted. Its signature gives its type: Ogg, WAV, MP3, FLAC,
  MP4 or WebM. Other types are refused. It is sandboxed and cached for
  good.
- `/api/rooms/:room/members/:user/avatar` — a 64 px thumbnail of a
  member's avatar, as the SDK's store has it; cached for an hour, as
  members change their avatars. A member without one is `204 No
  Content`, not an error (which browsers log): the image fails to load,
  and the web UI shows their initial.

**Link previews.** `PreviewUrl { room, event, url }` (not logged) asks
the account's homeserver for its preview of a web page (authenticated
`/preview_url`, which fetches the page and caches it): what the page
says of itself (OpenGraph's title, description and site name, `None` if
neither of the first two), and its image, which the homeserver uploads.
The homeserver's answer is final, an error too: the SDK does not retry
it (it would, for up to a quarter of an hour, of a 5xx). Only of an `http(s)` URL that the message (or one of its edits) has in
its `body` or `formatted_body`, so that the web client cannot have the
homeserver fetch whatever it names; and not in encrypted rooms, as
Element by default, since it would tell the homeserver of the links.
`/api/rooms/:room/events/:event/preview/:server/:media?url=` serves the
homeserver's 800×600 thumbnail of the preview's image, if it is that
URL's preview's (asked anew: the homeserver caches it). The web client
previews, under a message (not a notice, which bots send), up to two of
the links it shows, but those to `matrix.to`: of its HTML, its links'
targets (its `body` may be in a bridged network's markup, as Slack's
`<http://dlang.org|dlang.org>`); else the URLs in its text. A page that
cannot be previewed shows none.

### 9.9 Image packs

Custom emoji come in image packs (MSC2545), as Cinny and other clients
that know them have them: a room's (`im.ponies.room_emotes` state, a
pack by state key), the account's own (`im.ponies.user_emotes` account
data), and the rooms' packs it uses everywhere (`im.ponies.emote_rooms`
account data, by room and state key). A bridge has one for a network's
custom emoji: mautrix-slack's of a workspace, in its space, once asked
for (its `import-image-pack`). Sync records them as the SDK's store has
them, of each the name (`pack.display_name`) and the images usable as
emoji (`usage`, the image's, else the pack's, has `emoticon`, or neither
says) with an `mxc:` URI and a shortcode with no colon or white space,
by shortcode. Not in the log, as events are not: they are stored.

A room offers, as Cinny's: the account's own pack, the room's, those of
the spaces it is in (and of theirs, up, by `m.space.child`), and those
used everywhere, each once, of joined rooms only. `ListImagePacks
{ room }` (not logged) lists them in that order, with their images; a
pack without a name is named after its room, but the account's own.
`/api/rooms/:room/emotes/:server/:media` serves an image of one of them,
as it is (emoji may be animated), if an image the browser decodes (by
its signature); sandboxed and cached as other media (§9.8).

---

## 10. Calendar pipeline

### 10.1 M365 only

- **Transport**: Graph `GET /me/calendarView/delta` of the default
  calendar, with the M365 mail sync's `Graph` (one per account, §8.3) and
  its `Prefer` header, so times are UTC and pages up to 100. The window
  is from 31 days ago to 366 days ahead. A delta link holds its window,
  so once the window's start lags where it would be now by over 7 days
  the calendar is listed anew for the window of now; a 410 for the delta
  link does the same.
- **Polling**: every 5 minutes. A round that finds no changes records
  nothing, keeping the old delta link (good until it changes).
- **Recorded as** a `calendar.observed` log entry (an observation, §6;
  not undoable): the first listing (or a new window's) replaces the
  account's events (those listed again are kept, under their ids, with
  any answer pending, §10.3), later rounds upsert changed instances and
  delete `@removed` ones, and the `calendar_sync` state is written in
  the same transaction. Its `calendar_changed` event tells clients to query again.
- **Recurring events**: a calendar view expands series itself — each
  occurrence is an instance with its own id and `seriesMasterId`, an
  exception (`type: exception`) carries its changes, and cancelled
  occurrences are left out. So uplink stores instances as Graph lists
  them, with no client-side RRULE expansion: the SPEC's earlier plan
  (store masters with `rrule`, expand with the `rrule` JS library) would
  duplicate Graph's expansion and its exceptions handling. Its delta
  sends a series whole whenever any of it changes (as a test tenant
  showed, §15.12): its master (`seriesMaster`) and exceptions in full,
  and its occurrences sparse, with only `id`, `type`, `start`, `end` and
  `seriesMasterId`. So uplink keeps the master (`calendar_series.raw`,
  which says how the series recurs, §10.4) and records each occurrence
  as its master filled in with what is its own, as `/instances` would
  list it (its `lastModifiedDateTime` is its master's, as there). An
  instance of a series sent that is not among what is sent is gone
  (cancelled, or past a shortened end): delta says no more of it. A
  series deleted has its master alone `@removed`, which takes the
  series' instances along. An occurrence sent without its master fails
  the sync.
- **Storage**: the instance's Graph JSON in `calendar_event.raw`, and the
  fields shown in columns (§4.3): among them its status, which the
  week shows (`isCancelled`, `showAs`, `responseStatus.response`;
  V0046). The earlier plan to keep `.ics` files
  is dropped: Graph has no iCalendar export of an event.
- **Query**: `list_events {from, to}` (ms) answers every account's
  events overlapping the range (at most 400 days), by start;
  `get_event {event}` all there is of one, read from its JSON as asked:
  organizer, attendees and their answers, the body (HTML sanitized as
  mail's, §8.9), the online meeting's join URL, its Outlook web link,
  and the JSON itself, for what uplink does not show.

### 10.2 Display

`/calendar/day/<date>`: a day, as a week's column; the calendar opens
in it on a phone (narrower than 700px), which a week's seven columns
would not fit. `/calendar/week/<date>`: the week from Monday, a column a day, all-day
events in a row above the hours, timed events at local times and side
by side where they overlap. A timed event of a day or more is in the all-day
row too, as Outlook has it, with its start on its first day and its end
on its last (`09:00 →`, `→`, `→ 17:00`); one shorter that goes past
midnight is in both days' columns, the second's saying `until` its end. The days' heads and all-day rows line up
across the week (a grid's rows) and stay as the hours scroll; the
hours are ticked in a column on the left; today is tinted, and the
time a line across it. The hours are ticked in the browser's time
zone and, in columns left of it, in those of `calendar.time_zones`
(§3.2), each headed by its label: as Outlook's extra time zones, for
the office's hours and UTC. (A zone's ticks are as of the week's first
day, or today: a change of daylight saving time within the week is not
followed.) Config changes apply at once (`CalendarConfigured`). A week opens at 08:00, this week at an hour
before now. `/calendar/agenda/<date>`: the days with events in the
fortnight from the date. Recurring events are marked ↻, changed
occurrences ↻*. Every account's calendar is in the one view; with several,
each has a colour (its events' edge), named in a legend above it, in
their tooltips and in the event opened. As Outlook shows them, an event cancelled (but still
on the calendar) is struck through, one not yet answered or tentative
hatched, one shown as free hollow; one declined (answered so, or asked
to be) is not listed, as Outlook does not show it, though it can still
be opened by its link. An event is a link:
`/calendar/<view>/<date>/<event>` opens it beside the view (over it,
on a phone), with what `get_event` has, and a button to join its
online meeting; `Esc` closes it. Home's agenda and search's events
link to it so. `n` and `p` open the next and previous event on show
(with none open, the first yet to end, or the last begun); `J` joins
the meeting open, or else, of those not cancelled, the one
on or starting within 10 minutes (the one begun last).

Reminders, as Outlook's: once the browser lets uplink notify (§12.16),
the web client notifies of an event as its reminder falls due
(`reminder` minutes before it, as Graph has it: `isReminderOn`,
`reminderMinutesBeforeStart`), unless it is cancelled or has
begun (a reminder due while no client was open is given on opening one,
if the event is yet to begin). It watches the coming two days' events
(`list_events`), listed anew as the calendar changes and as time
passes. Each event is reminded of once per client, and again only if
it moves; a click opens it. Only while a client is open: the server
does not remind (the Android app, ROADMAP, would). All-day events are on their (UTC) dates, which
are the same days wherever one is; timed events are shown in the
browser's time zone. `j`/`k` move by day, week or fortnight, `t` goes
to today, `d`, `w` and `a` switch views, `g c` goes to the calendar.

### 10.3 Answering meeting requests

An event opened that is a meeting request (the user is not its
organizer, and it is not an appointment) has Outlook's three answers,
Accept, Tentative and Decline, the one given shown pressed. Answering
is `respond_to_event {event, response}`, the op `calendar.respond`:
desired state (§6.6), a field of each event
(`calendar_event.response_field`, V0072), reconciled by the model; the
event shows the answer asked for at once. Its inverse asks for the
answer shown before.

The calendar's sync task is the reconciler: woken by the user's ops
that change a calendar, as well as polling, it claims the answers
wanted (`calendar.answers_claimed`), posts each to Graph (`POST
/me/events/{id}/accept`, `tentativelyAccept` or `decline`, with
`sendResponse: true`, so the organizer is told) and records how it
ended (`calendar.response_given`): given; refused (a 4xx; 404 for an
event gone), when it waits for a decision; not given (never sent, 401
or 429), when it is asked again; or of unknown outcome (a server error,
a connection lost), as Graph's requests that change something tell
(`Failed`). An answer given is read back (`GET
/me/events/{id}?$select=responseStatus`, `calendar.response_read`)
before it is settled; a 404 then is the event gone, and its answer with
it. Each listing observes the answers it has as of its first request
(§6.6.2), so one sent before an answer was given does not undo it. As
the task starts, answers it was giving as the process stopped are of
unknown outcome (`calendar.answers_settled`). A meeting declined leaves
the calendar on show at once (§10.2); Exchange moves it to Deleted
Items, so its read-back takes it off the calendar, with nothing left
to undo.

Graph has no way to take an answer back, only to change it: undoing an
answer already given asks for "not responded", which is refused at once
("an answer given can be changed, not taken back") and resolved by
undoing the undo, or by answering again. Answers pending are listed in
the outbox, apart from the account's mail.

Answering needs the registration's `Calendars.ReadWrite` permission
(§13.3). Not yet: a comment with the answer, answering without telling
the organizer, and proposing a new time.

### 10.4 Creating and editing events

The user's own events (those they organize, or appointments; not
cancelled) can be edited and deleted, and events created, as Outlook's:
its subject, required and optional attendees (address lists as typed,
as a draft's), start and end (or the days of an all-day event), how it
recurs, location, whether it is a Teams meeting, its reminder, how it
shows (busy, free, …) and its description (HTML, edited in TipTap with
the same formatting toolbar and shortcuts as a draft's body). How it recurs is Graph's `patternedRecurrence`: daily,
weekly on chosen days, monthly or yearly on a date or on the first to
fourth or last such weekday, every so many, until further notice, a
date or a number of times. Of a series, an occurrence (its times as
moved, but not how it recurs) or the series as a whole is edited, or
deleted.

`/calendar/<view>/<date>/new` is the form of a new event, from the view
(`c`, or New event): on the date, from the next half hour today (09:00
on another day), for 30 minutes, reminded 15 minutes before.
`…/<event>/edit` edits the event open (`e`, or Edit), and
`…/<event>/edit/series` its series. The form starts from the event as
the calendar has it when opened (later changes do not change what is
typed); moving the start moves the end with it, and a series' pattern
follows its first day. `Ctrl+Enter` saves, `Esc` leaves unsaved. The
event open's Delete (`#`), or Cancel meeting for a meeting with
attendees, deletes it (of a series, the occurrence; or the series, by
its own button); a meeting's cancellation asks first (§6.8).

The requests are `create_event {account, fields, time_zone}`,
`update_event {event, series, fields, edited, time_zone}`, which
changes only the fields `edited` (as the form had them changed), and
`delete_event {event, series}`; `time_zone` is the browser's (IANA),
which Graph is given in Windows' names (CLDR's mapping, generated by
`crates/uplink-calendar/windows_zones.py`) so that a series recurs at
its local times across daylight saving time. They are the ops
`calendar.create_event`, `calendar.update_event` and
`calendar.delete_event`, desired state (§6.6, V0054): what is asked of
an event, or of a series (`calendar_series`, whose master's JSON delta
sends with the series, §10.1), is its `desired`, and an
event's columns are as shown, `desired` over what the provider has, so
the calendar shows it at once. A field edited back to what the provider
has is no longer pending. A series' change shows on its occurrences
but for their times, which follow once Graph has expanded it anew; a
series created shows its first occurrence until then. Undoing a
creation deletes the event (nothing to give, if not yet given); undoing
an edit asks for the fields as they were; undoing a deletion
(`calendar.restore_event`) takes it back if not yet given, and else
creates the event anew (an occurrence comes back as a single event).

The calendar's sync task gives them to Graph, reading each event
written back (Graph answers a write with its times in the zones they
were given in, not in UTC as asked, §15.12), then lists the calendar
again to see what Graph made of them: a creation `POST /me/events`
(attendees told by Graph), an edit `PATCH /me/events/{id}` of the
fields edited, a deletion `DELETE`, or, of a meeting with attendees,
`POST …/cancel`, which tells them. All-day events are given as dates in
UTC; a Teams meeting as `onlineMeetingProvider: teamsForBusiness`.
Each creation has a random `transactionId`: should its outcome be
unknown, a listing that finds an event with it adopts it, and creating
it again gives the one created. A write refused waits for a decision
(undoing it, or changing the event again), and is listed in the
outbox with the answers, as is every write pending (`PendingEventChange`).

---

## 11. TODOs

### 11.1 Local, in the tx log

To-dos live in uplink's `todo` table (§4.3) and change only through ops
(`crates/uplink-todos`), so each change is a log entry with an inverse:
`todo.create` ↔ `todo.delete`, `todo.delete` ↔ `todo.put` (restoring the
row as it was, under its id), and `todo.edit`, which sets one field
(title, notes, due date, done). An edit's inverse carries the value the
edit made and is refused as a conflict if the field has changed since,
like a draft edit's (§7.2), so undo never clobbers a later change.

No `TodoBackend` trait: there is one store. Were a provider's tasks
(Microsoft To Do, say) added, they would sync into this table the way
mail syncs into `message`, with ops queueing the remote changes (§6.6);
an interface over "where to-dos are" would hide exactly that.

Requests: `ListTodos` (open ones first by due date, undated last, then
done ones, most recently done first), `CreateTodo { title, notes, due,
message, room_event }` (titles are non-empty, due dates real dates, the
message, of mail or of a room, must exist, and is one or the other), `EditTodo { todo, edit }`, `DeleteTodo { todo }`.

### 11.2 Flag for follow-up

A message is flagged exactly while it has an open to-do linked to it:
flagging is `todo.create` with `message` set (titled with the subject),
unflagging marks that to-do done. Each is one op, so undoing a flag
removes the to-do and with it the flag, in one gesture, with no
composite op.

The flag is uplink's own: it is not mirrored to Gmail (Gmail has no
flag; a star already means something else) nor, later, to M365's
follow-up flag. Mirroring M365's would be a reconciled desired state
(§6.6) derived from the to-do, if wanted.

A to-do flagged from a message opens it at `/message/:message`, the
message by itself (its entry in each account that has it; the first is
shown), and back is back to where it was opened from.

A room's message is flagged the same (as Slack's "Add to To-Do"), by
`Shift+T` on its line or its menu, in the timeline or a thread: the
to-do has `room_event` set (`Todo::room_event` says its room too), and
is titled by who said it and its first line. Flagged, its line shows
the flag, which links to the to-dos. Its to-do opens the room at it,
`/rooms/:room/at/:event`: the event is asked for by its id
(`ListRoomEvents`), then shown as a search's result is, in its thread or
in the timeline, earlier pages loading until it is there, and its line
has the focus, for the keys to act on it. Ops logged before room
messages were flagged have no `room_event`, and read as none.

---

## 12. Frontend

### 12.1 Stack

- **Preact 10** with `@preact/signals` for reactive state.
- **preact-iso** for routing.
- **Vite 7** dev server / bundler.
- **TypeScript** strict.
- **TipTap** for the compose WYSIWYG: its framework-agnostic core
  (`@tiptap/core`, `@tiptap/starter-kit`) with an email extension set and
  a Preact toolbar. It runs directly in Preact (§15.1).
- **tinykeys** for keyboard shortcuts (Gmail-style `j`/`k`/`gi`/`c`).
- **@tanstack/react-virtual** for virtualized message lists.

No state-management library — `@preact/signals` is the store. No router
beyond preact-iso. No CSS framework — hand-written CSS modules.

### 12.2 Vite config

`web/vite.config.ts`: the dev server (port 5173) proxies `/api`, `/ws`,
`/login` and `/login.css` to the server on `127.0.0.1:8443`, as `uplink
init` configures it (plain HTTP). Its page signs in on uplink's login page
through the proxy: cookies are not of a port, so the one set is sent with
what is proxied. `/login` and `/ws` keep the `Host` (`localhost:5173`),
which the server holds their `Origin` to. The stylesheet is the built
one, embedded in the server.
`vite build` writes to `crates/uplink-server/static/`, which the binary
embeds, with the login page's stylesheet, `src/login.css`, as `login.css`
(the page itself, `web/login.html`, the server embeds as it is); in
production the SPA's WebSocket connects to the same origin.
Vitest runs from the same config (jsdom).

### 12.3 Connection manager

`web/src/connection.ts` — single class wrapping the WebSocket with:

- Exponential reconnect (250 ms, 500, 1 s, 2 s, 4 s, 8 s, capped at 30 s),
  each once `GET /api/session` is answered 204. A 401 says the tab is
  signed out: it goes to `/login?next=` its own path, and connects no more.
  Anything else (a proxy's 502), or no answer, is the server down.
- `visibilitychange` listener that triggers immediate heartbeat on
  visible-after-hidden.
- Outbound message queue, drained on connect.
- Cursor tracking: every received `Entry` updates the local cursor to its
  id; on reconnect, `Hello { since: cursor }` is sent.

### 12.4 Views

```
src/editor/                # shared editor schema, commands, toolbar, and content styles

src/views/
├── App.tsx                # shell: header, nav, routes, notice bar
├── Nav.tsx                # views, mail labels, Matrix rooms, history
├── Home.tsx               # the agenda and the buckets (§12.13)
├── Mail.tsx               # conversation list and conversation view
├── Found.tsx              # a search's rooms, messages, to-dos, events
├── HtmlBody.tsx           # sandboxed HTML mail (§8.9)
├── Icon.tsx               # the Lucide icons used, vendored (ISC)
├── LabelPicker.tsx
├── Compose.tsx            # TipTap-backed, lazily loaded
├── Outgoing.tsx           # drafts and the outbox (§6.6)
├── Room.tsx               # a Matrix room: its timeline (§12.11)
├── RoomEvent.tsx          # an event of the timeline, on a line
├── RoomComposer.tsx       # the box to write to a room, its draft (§7.6)
├── Security.tsx           # a Matrix account's device and keys (§12.12)
├── Todos.tsx              # the to-do list
├── History.tsx            # the outbox, then the user's ops, with Undo
├── Calendar.tsx           # week and agenda (§10.2)
├── SearchBox.tsx
├── NoticeBar.tsx          # the last op, with Undo
└── Help.tsx               # keyboard shortcuts
```

The window's title names what is on show, as Gmail's and Element's do:
the most particular first, then `uplink` (`src/title.ts`). A list is
named with its unread, as Gmail's is, and its account
(`Inbox (3) – alice@gmail.com – uplink`), the Inboxes as one by theirs
(`All inboxes (5)`), a search by its query (`from:bob – Search`); a
conversation by its subject, a room by its name, a draft by its subject
(`… – Draft`); other views by their names in the nav. Until what it
names is loaded, the title is `uplink`.

### 12.5 Keyboard shortcuts

Gmail's scheme. The notable choices we ARE picking:

- `j`/`k` next/prev message (in a message: open the next/prev one).
- `o`/`Enter` open, `x` select, `*a`/`*n` select all / none, `*r`/`*u`
  read / unread, `*s`/`*t` starred / unstarred.
- `[`/`]` archive the open message and open the newer / older one.
- `gi`/`gs`/`gd`/`gt`/`ga` jump to Inbox / Starred / Drafts / Sent / All;
  `gl` to a label, from a filterable picker.
- `Shift+i`/`Shift+u` mark read / unread, `l` label (a filterable picker
  toggling a user label on the selection), `v` move to (a picker of user
  labels and the Inbox: adds the one chosen, and removes the label on
  show if it is a user label or the Inbox, else the Inbox), `+`/`=` and
  `-` mark important / not important.
- `c` compose, `r` reply, `a` reply-all, `f` forward.
- `e` archive, `#` delete, `!` mark as spam, `s` star.
- `/` focus search.
- `?` show shortcut overlay.
- `u` back to list.

The notable choices we are NOT picking:

Implemented: `j k o Enter u x *a *n e s l Shift+i Shift+u gi gs gt gd /
?` (M4), `c r a f` (M6), and in compose `Ctrl+Enter` send, `Esc` close
(the draft stays), and `Ctrl+Shift+0` switch between plain text and HTML.
These compose shortcuts work from within its fields. The following
formatting shortcuts apply to HTML draft bodies and event descriptions.
`Mod` is Ctrl on Linux and Windows and Cmd on macOS.

| Shortcut | Action |
|---|---|
| `Mod+B`, `Mod+I`, `Mod+U` | Bold, italic, underline |
| `Mod+Shift+X` | Strikethrough |
| `Mod+K` | Insert or edit a link |
| `Mod+Shift+7`, `Mod+Shift+8`, `Mod+Shift+9` | Numbered list, bulleted list, quote |
| `Mod+\` | Clear formatting |
| `Mod+Z` | Undo |
| `Mod+Shift+Z`, `Mod+Y` | Redo |
| `Tab`, `Shift+Tab` | Indent, outdent in a list |

`Mod+K` opens the app switcher from other Compose and event fields.
From the body, Escape closes Compose and keeps the draft, or closes the
event editor without saving. If the link dialog is open, the first Escape
closes it and returns focus to the body.

Shortcuts work with the focus in a mail's frame too (on a link clicked), which has no scripts
to pass its keys on: the app listens on the frame's window, of its
origin, and Escape leaves the frame. `gd` goes to
uplink's own drafts; Gmail's DRAFT label is listed as "Gmail drafts".
`ga` goes to All Mail. `#` moves to
Trash and `!` reports spam, or not spam (§8.1; M10). Opening a message marks it read, as Gmail does, without
an undo notice. In a Matrix room, `l` tags it (§9.5), from a picker of
Element's two tags, the user's own of the account's rooms and the room's
others, toggling one; a name typed that no tag has is offered as a new
tag of the user's. In a Matrix room (M7), the message box has the focus, as a chat
app's does, so that keys are text: opening the room (by any means, the
switcher's too) or one of its threads focuses its box, and closing the
thread focuses the room's again; but not where the pointer is a finger
(`pointer: coarse`, a phone), where that would raise the on-screen
keyboard over what one came to read, and chat apps leave it to a tap. In the box `Enter` sends,
`Shift+Enter` breaks the line and `Esc` leaves it (once a reply or edit
is cancelled), for the shortcuts, as vim's normal mode; `i`, `Enter`
and `r` go back to it. Out of the box, `j`/`k` move to a line (from none, to the latest; in a
thread's list, within it), as the mail list's, as do `↓`/`↑`, but that
they go on between the lines and the box below them, as one column:
`↓` from the latest line, or from none, to the box (not `j`, which,
held, would go on to type in it), and `↑` from the box's start (on its
first line, the first `↑` goes there, as the browser's) to the latest
line; in a thread, its own. Keys act on the
line's message, as Slack's do on the one it focuses: `r` replies, `e` edits
one's own, `t` opens its thread or replies in one, at its box; `→`, as
Slack's, its thread (the line's own, at its first message, or, if
already open, where the focus was in it last; with none, the panel open
beside the timeline, where the focus was in it last, but for another
line's thread, which, as Slack's, the thread the line would begin
replaces; else, that thread), and `←`, from within a
panel, goes back to the timeline (where the focus was in it last; else,
from a thread, its root's line, or the latest), so that the two move
between the timeline and the panel open; in a thread, `i`/`Enter` write
in its own box; `+` opens its
reactions (at the first: `←`/`→` move along them, `Enter` takes one,
other keys type one into their box; the focus leaving closes them, and
closed, the line has it back), `p` pins or unpins it, `f` follows or
unfollows its thread (§9.2), and `Delete` (on macOS, the
key so labelled: Backspace, as Apple Mail's; elsewhere, Backspace is
left to the browser, as Back where it is) or `#` delete one's own, once asked (§6.8), as
deleting (by the menu too) cannot be undone once the homeserver has it:
the dialog's Delete has the focus, so `Enter` deletes and `Esc` keeps
it; what its
buttons do, but by keys. `o`/`Enter` (of the main timeline) open its
details beside the timeline: who sent it and when, its type, event id
and encryption, who has read up to it, its reactions, its edits and its
source; while open, they show the line that has the focus, so that
`j`/`k` (or a click) go on to the next, as in an open conversation. The line is the one that has the focus (its
outline shows only when keys put it there), so Tab goes on to its links
and buttons, where the keys still act on it; but Enter and Space, on a
link or button that has the focus, are its own: no window binding takes
them (so `Enter` writes only from no line). Its bindings count only
while the focus is in its list: a component's window bindings may be
scoped so, and of those of the same keys, one scoped where the focus is
fires, as nearer, before the latest component's.
`m` shows the room's info beside it, or hides it; `Shift+T`, on a
message's line, flags it for follow-up, or unflags it (§11.2).
`PageUp`/`PageDown` scroll the timeline a page
(less an eighth), from the box too, as Element's; from a thread's box,
the thread. The room's box unfocused is then the exception
(`Esc`, a click elsewhere on the page). Dialogs opened from the box
(edit history, a menu) close by `Esc` all the same, and a picker
closed gives the focus back to where it was, so that `Ctrl+K Esc` (or
`Ctrl+K` to the room on show) leaves one writing. A view shown has the
focus it takes, or none: going to another drops the focus of a field
outside it, as the search box. Gone back or forward to, a place has the
focus it had when left (a room's box, a line, or nothing), as browsers
give back where a page was scrolled: each history entry is stamped with
a key, and what has the focus kept by key, by its element's id
(`web/src/historyFocus.ts`), for the page's life. The `g` sequences also have
synonyms, `Alt+Shift` and the sequence's second key (`Alt+Shift+H`
home, `Alt+Shift+I` Inbox…), which work from within fields, as all
presses with Ctrl, Cmd or Alt held do: of modifiers, those that
browsers and systems take least. On macOS, where Option types
characters and browsers keep `Cmd+Shift` (Slack's `Cmd+Shift` go-tos
work only in its desktop app), they are `Ctrl+Option` and the key, as
Google Docs' menus, matched by the key's place (`KeyboardEvent.code`),
as Option changes what it types.
M10 added `*r *u *s *t [ ] v + = - gl`.
Above the list, Gmail's toolbar does the same by pointer: a box selecting
all or none (some selected, it selects none), with a menu of which to
select (`*` and a letter's), and, while some are selected, buttons to
archive, report spam (or not spam), delete, mark read or unread, flag,
move and label them, and a menu to star and mark important or not (as
each is not). With every conversation loaded selected and more to load,
it offers, as Gmail does, to select every one the list's query lists,
counted (`CountConversations`) when offered. Actions then apply to all
of them, as the server finds them when it does them (but flagging, which
adds a to-do each, is disabled), and leave
none selected. A search's rooms, to-dos and events (§8.7) have boxes
too, and are selected with the rest (`*r`/`*u` rooms by unread messages,
`*s`/`*t` as Favourite; to-dos and events by neither). With other kinds
among the targets, the keys and the toolbar do only what applies to
every kind among them: mark read and star, of mail and rooms (a room up
to its latest event, as home's `e`, and as Favourite, as home's `s`);
delete, of mail, to-dos and the user's own events (of a series, the
occurrence alone), asking first whenever events are among them, listing
them, since a meeting's attendees are told (§6.8). Every match is not
offered, since the server's ops on every match are of mail. Above a conversation, a toolbar does the same to it, after
a button back to the list, and says where it is in the list (`3 of 50`,
or `of many` while more are to load), with buttons to the newer and the
older one (not on a phone, as Gmail's app has none).
`Shift+t` flags the targets for follow-up, or unflags them (M9; ⚑ marks
flagged messages); `gk` goes to the to-dos, where `j`/`k` move, `a`
focuses the box that adds one, `e` marks done or not, `#` deletes, and
`o`/`Enter` opens a flagged to-do's message, or renames any other (as
double-clicking its title does).
`Ctrl+K` (`Cmd+K` on macOS; not Gmail's) opens the switcher, a
filterable picker of every view the nav links to: the views above the
accounts, each account's labels and All Mail, and the Matrix rooms (not
joined spaces, which show no view). Visiting one by any means records it
(in the browser's `localStorage`, like the nav's folds); the picker lists
the most recently visited first, then the rest in the nav's order, and
the one on show last, so that `Ctrl+K Enter` goes back to the one
before. The filter matches every word typed, in the name or the
account's address. It works from within fields too: window bindings
ignore what is typed into a field, but not presses with Ctrl, Cmd or Alt
held.
In the pickers (`l`, `v`, `gl`, `Ctrl+K`), `Up`/`Down` move by one
option and `PageUp`/`PageDown` by a page (the options in view, less one,
as a native list does), `Enter` chooses and `Esc` closes.

- **`z` rewinds.** Anywhere, `z` undoes the latest op (an undo, it
  redoes). As each undo is itself an op, pressing `z` again would undo
  that undo; instead, the history store keeps where the last press got
  to, and the next goes on to the op before it, passing over what is
  undone, the undos (each of something older, passed over too), and
  what views did by being shown (§12.15: marking seen and read). It
  goes on only while the latest op is the one the last press left at the
  top: anything done since, in any tab, starts afresh from it. Presses
  are handled one after another, each from where the last got to. A
  failed undo is passed over too. Within the history (`g z`), `j`/`k`
  move and `z` undoes, or redoes, the focused entry instead; on a run of
  edits (§7.3), `Enter` or `o` opens or closes it.
- **No `;`/`:`, `m`, `b`, `.`:** uplink has no mute, snooze or "more
  actions" menu. No `n`/`p` (a conversation's next or previous message)
  yet.

- **The arrows move in lists as `j`/`k`**, as Slack's and Discord's do:
  `↓`/`↑` in the mail list, a room's timeline, home, the to-dos and the
  history; not in an open conversation or the calendar,
  where they scroll.
- **`?` shows the shortcuts**: how keys work (what a box keeps, `Esc`,
  sequences), then those the view on show binds ("Here"), then the rest
  ("Elsewhere"), each with the platform's modifiers. Keys reach nothing
  behind it; `Esc` or `?` close it.
- **`Alt+↑`/`Alt+↓` move through the nav** (`Option` on macOS), from
  within fields too, as Element's and Slack's do through rooms: to the
  view linked before or after the one on show, in the nav as shown
  (what a fold hides is passed over), or from its end if none is;
  `Alt+Shift+↑`/`↓` to the nearest with unread (a count, or a bold
  name). They repeat while held.
- **`F6` moves through the regions** of the window, and `Shift+F6`
  back, around, as Slack's sections, from within fields too (a function
  key is no field's own): the search box, the nav, and the view; in a
  room, in place of the view, its timeline, its box and the panel beside
  it (`web/src/regions.ts`). Each says where the focus goes in it: the
  nav, to the link of the view on show; a timeline or a panel, back to
  where the focus was in it last, or else to its latest line, or its
  first control. One that takes no focus (hidden, or empty) is passed
  over. At rest in a room (below), on its messages with none chosen,
  `F6` goes to the first region within the view, `Shift+F6` to the one
  before it. In the nav,
  and in a panel beside a room (`SidePanel`: a thread, a search's
  results, the room's info, a member, a message's details), `j`/`k` and
  the arrows move among its links, lines or controls, `Home`/`End` to
  the first and last, as in a timeline; `Enter` is the control's own. A
  player that has the focus keeps the arrows and Space, to seek and play.
- **`←`/`→` move between the columns** the regions make, as `↑`/`↓`
  within them (a room's lines and its box, below): the nav, the view,
  and the panel beside a room. From a view's list or a room's messages
  (not an open conversation, where they scroll), `←` goes to the nav, at
  the view on show; from it, `→` back into the view (its first region
  that takes the focus, where the focus was in it last). The nav is a
  tree, as ARIA's: on what folds or is folded within (an account, a
  label with labels nested, a space), `→` unfolds it, and once unfolded
  goes on into the view; on a link to another view, opens it, as
  `Enter`; `←` folds it, and once folded, or on what does not fold,
  goes up to what it is within. Narrow, the nav hidden in its drawer,
  `←` does nothing.
- **Something always has the focus**, which rests (`web/src/rest.ts`)
  where the view's keys are: on a view's list as a whole, as Gmail's
  (`List`: mail's, home's, to-dos', history's), whose keys move a cursor
  among its rows (the list names it, `aria-activedescendant`), dimmed
  while the focus is elsewhere; in a room, on its messages with none
  chosen (`j`/`k` choose the latest, `i` writes); else on the view. A
  view shown rests, unless it takes the focus (a room's box); a list
  loaded takes it from the view. What had the focus gone from under it
  (a line deleted), or a click on what takes none, leaves it to the
  page, which browsers do not tell of: the key pressed next is the
  resting element's. Nothing is typed into a checkbox: the shortcuts
  count in one, but Space, which is its own.
- **`Tab` stops once at each part** (`useStops`), as a composite
  widget's (WAI-ARIA), and the keys above move within it: the nav, at
  where the focus was in it last, or else the link of the view on show
  (its folds are among what `j`/`k` move through); a list, and then the
  controls of the cursor's row; a room's messages, at them all with none
  chosen, else at the line chosen, and then what it holds (its sender,
  links, buttons); a thread's, at the line the focus was on, or else the
  latest. The controls of other rows and lines take no `Tab`; nor
  do a room's buttons that load earlier events, or fetch missing ones:
  each does so by coming into view, as the focus would bring it, and
  would move from under it. Toolbars,
  a room's header and the other panels' controls are each their own
  stop. A test walks `Tab` over a mail list and a room, and names every
  stop.
- **What the pointer does, keys do.** The lint (`eslint-plugin-jsx-a11y`,
  its recommended rules) refuses a click handler on what is no control
  (a `div`, a `li`) unless the keys have a way to the same, said where
  it is allowed: a list's row, an option of the list that has the
  focus for it, with its keys (`j`/`k`, `Enter`); a dialog's backdrop (`Backdrop`), which Esc stands for; a
  message's body, whose links and spoilers are the controls (a spoiler
  is a Tab stop, shown by Enter or Space). So a mail's header is a
  button, and in to-dos `F2` edits a title, as a double click does (and
  as `Enter` does, but of one flagged from a message, which it opens).
- **`Esc` goes up**, pressed again and again, to a known place, first
  undoing what was done last: a field leaves itself (once it has
  cancelled what it was doing: a reply, a completion); a reply or an
  edit begun by a key on a line goes back to the line (begun by
  the pointer, the box keeps the focus), and the line replied to or
  edited (by `Up` too) shows, in view, while the box is at it; a
  thread's box leaves itself for the thread's messages, at the latest,
  for `j`/`k` to move through them; from a
  line, it closes a room's panel first (the details `Enter` opened, a
  thread), keeping one's place (from within the panel, for where the
  focus was in the timeline), then leaves the line, as anything else
  that has the focus (a link), for where the focus rests; from there, it
  closes a room's panel (a thread, the info, a search, a message's
  details), marks a room behind read, takes an open conversation back
  to its list, selects none, and else goes home. Dialogs, menus and
  pickers close by it first.

Sequences: all components' window bindings form one keymap with one
pending sequence (`web/src/keymap.ts`), on tinykeys' key parsing and
matching. A first press (`g`) thus keeps a binding of the second (`s`,
star) from firing too, and a sequence that just fired leaves nothing
half-matched behind (tinykeys' own handler does, so `*r` then `*u`
typed within a second lost the second). A sequence begun that waits half a second shows what may follow (a key
each, and what it does) at the foot of the window, as Emacs' which-key
does; shown, it waits for the press as long as it takes, rather than the
second it otherwise does, and Esc (or typing in a field) gives it up.
A held key repeats only `j` and
`k`: other actions, repeated, would act on more than meant (holding `e`
a moment too long would archive several messages).

### 12.6 Client state

`stores/client.ts` holds the tab's stores, which the connection feeds:
`ops.ts` (the ops dispatched from the tab, and the notice of the last one
with its Undo), `mail.ts` and `drafts.ts` (drafts and the outbox, plus
the compose sessions editing drafts in the tab, §7.2); `matrix.ts`, and
in it `roomDrafts.ts` (what is being written to the rooms, and the
sessions editing it, §7.6).

`stores/mail.ts` mirrors accounts, the list on show, and the
conversation open. Responses replace what they cover; log entries apply
on top. This needs no id bookkeeping because the server sends the
entries a response reflects before the response (§5.4). The list is its
subscription's window (§5.7), once the labels are in, which its rows
show: the server's changes apply to it, focus and selection staying on
their rows, and focus moving to the next one if its own left (or the
last). The conversation open stays listed where it was while it leaves
the window (reading it takes it out of an unread search, unstarring out
of the starred). It keeps the scope it last had in the window and leaves
once closed. A list left
stays subscribed to for five minutes, the five left last at most, with
its focus and where it was scrolled: gone back to (from the toolbar, a
key, or the browser's Back), it shows at once, as it is now, where it
was. Where a list is scrolled is kept as its row at the top and how far
below the top that is (`views/listPlace.ts`), so rows that came or went
above it meanwhile do not move it; a conversation closed scrolls its
list back so too. Home's buckets are subscribed to from the first
connection, for the tab's life (§12.13). A
`connection.ts` subscription outlives its sockets: on a new one it is
subscribed to anew, and its listener reset. A query in flight when the
socket drops is sent again on the next connection; an op is failed,
since it may have been applied (the log will show it), except draft
creation and edits, which can't apply twice (§7.2), and Matrix sends,
answered by their first entry if asked again (§9.3). So what one writes
in a room never waits for the server: the box clears at once, and what
is typed next stays in it, however slow the server is to answer, or if
it is unreachable. The last op dispatched from the tab is shown with an Undo button,
unless what it did shows at once where it was done, which is notice
enough: Matrix sends (the room shows them), draft creation and edits,
attaching to a draft, and read receipts. Failures are always shown.
Drafts apply their edits locally and reload on creation and deletion; the
outbox, while shown, reloads on `OutboxChanged`, and the nav's count of it
with it.

Lists are not virtualized yet: pages of 100 load, widening the window,
as the focus or scroll nears the end. `@tanstack/react-virtual`
comes in when lists get long enough to need it.

Tests: vitest + jsdom + `@testing-library/preact`; the connection against
`mock-socket`, the stores, compose sessions and views against an
in-memory stand-in for the server (`web/src/test/server.ts`).

### 12.7 Bundle budget

Target: < 250 KB gzipped JS for first paint. Achievable with Preact + the
listed libs (per the Matrix UI research, the Matrix-relevant external lib
set is ~155 KB gz; mail UI adds ~30 KB; routing/signals are tiny).

TipTap is heavy; we lazy-load `Compose.tsx` only when the user opens a
compose window.

---

### 12.8 Conversations

Actions apply to conversations (§4), from the list and from the
conversation view, to their entries in the list's scope, as Gmail's do:
archive, delete, spam, label, move, mark important and mark read to all
of them; mark unread to the latest. Star: the latest of each without a
star gets one; unstar: every star goes. The server does them
(`ActOnConversations`), so that an action on every match, of which the
client has loaded a page, is the same; which way a toggle goes is the
client's, as its button says: star if not each has one, else unstar;
report spam unless each entry is spam, else not spam. Each message
in the view has a star of its own. A row is unread if any entry is,
names its senders (`me` for the account's identities, §3.2; by first names
if several), counts its messages, and shows the user's labels of any.
The view lists the messages oldest first, the unread ones and the
latest expanded (a header toggles one: a button, which `n` and `p`
move the focus among, as Gmail's, from the message it opened at, so that
`Enter` folds or unfolds the one focused, and `r`, `a` and `f` answer it
rather than the latest; `;` unfolds every message and `:` folds them), scrolled, as Gmail's, to the
first unread, or else the latest (to the subject, if that is the first),
and kept there as they load until the user scrolls, clicks or types;
opening it reads them all, and
replying, forwarding and flagging (`Shift+t`, or unflagging the flagged
ones) take the latest.
A conversation its path opens in a list that does not have it (moved
since, or the list changed) shows still, all of its entries, with a
banner saying it is not in this list; of no place in it, `j` and `k`
have none to go to, and back is the list.

Not only by keyboard (for touch, too), as Gmail has them: below the
conversation, Reply to all, Reply and Forward, on the latest; on an
expanded message, by its date, Reply and a menu (⋮) of Reply, Reply to
all and Forward, on that message; Delete this message and Mark unread
from here (that message and those after it; the conversation is left,
as opening it would read them again); and Report spam, unless it is
spam; and Download message and Show original, the account's own copy as
stored (`GET /api/entries/{entry}/raw`: as `text/plain`, with `nosniff`
and `Content-Security-Policy: sandbox`, downloaded as `<subject>.eml`).
Deleting or reporting one message of several reopens the
conversation by a message that stays, since the path names one of its
entries; the last one leaves it. Escape, or a click elsewhere, closes
the menu.

A message's quote of the mail it answers is folded away, as Gmail's
"•••" does (`web/src/views/quote.ts`): from its first mark on, if only
quote follows it (a quote answered in between stays). A message of
nothing but quote, as one sent just for its attachment, is folded whole,
as Gmail folds it. Marks in HTML: Gmail's `.gmail_quote`, Yahoo's
`.yahoo_quoted`, any `<blockquote>` (with the attribution before it: an
element ending "wrote:", in a few languages, or Thunderbird's
`.moz-cite-prefix`), and Outlook's header of the original
(`#divRplyFwdMsg`, `#appendonsend`, or a top-ruled box starting
"From:", with the `<hr>` above it), from which all the rest goes. In
plain text: a trailing run of `>` lines with its attribution, or
Outlook's `-----Original Message-----` or underscore rule. Forwards
(subject `Fwd:` or `Fw:`) show whole. The HTML is folded in an inert
`<template>`, moving the quote into an element the frame's style hides;
the toggle, below the frame (which runs no scripts), reloads it with the
quote shown, and the frame is fitted to its root's box again.

### 12.9 Look

Gmail's, in light and dark (as the system is). Conversation rows: a
checkbox, a star that toggles Starred (§12.8), the senders and count,
the user's labels, the latest's subject and snippet, a paperclip if
files are attached to any (not inline images), and the date, small. The
rows share their columns (CSS subgrid), so the paperclip's and the
date's are only as wide as what is shown in them, and the subject and
snippet have the rest. Narrow, rows are laid out as a phone app's
(§16.1). Unread rows are bold on a background of
their own; read ones recede, their text dimmer (in the dark theme,
onto the page's near-black). The font is Gmail's (`Google Sans`, else
Roboto, Helvetica, Arial), narrower than most systems' own. No Important markers: Gmail's guesses, which `+` and `-`
still set. In the nav, system labels have Gmail's icons, the user's own
labels and mailboxes a tag, and folders a folder. Going anywhere, by any
means (a link, a shortcut, the switcher), brings the view's link in the
nav into view: the folds over it (its account's section, the labels or
spaces it is nested in) unfold, unless it is in view somewhere already
(a room in several spaces), and the nav scrolls to it; so too when the
narrow window's drawer opens.

### 12.10 Dates and times

One format throughout, `web/src/format.ts`: `YYYY-MM-DD` and 24-hour
`HH:MM`, in the browser's time zone (but queries' days are of UTC,
§8.7). Not the browser locale's
conventions: those come from the OS's regional settings, which Firefox
and glibc read differently (`LC_TIME=en_DK` gives ISO dates in a
terminal, but `10/11/2026, 11.51` in a page), and uplink has one user.
Message lists abbreviate, as Gmail's do: the time for today's mail, the
day and month (`9 Nov`) for this year's, and the date otherwise;
weekday names, in the calendar, are English. A preference can come
later.

### 12.11 Rooms

A room is laid out as Element's IRC layout lays it out: a line per
event, its time (`HH:MM`; the date on hover), its sender (a small avatar
and the name, in the colour Element gives that user id, cut to a column
of its own), and what it says. A line marks each day, and one ("New")
the fully-read marker (§12.15). It opens at its latest message. The header has the
room's avatar, name, topic, its tags (a button that opens `l`'s
picker), member count, whether it is encrypted, and the membership's
buttons.

- **Messages** show as last edited, marked `(edited)`; a click lists the
  edits (`ListEdits`). Their HTML is the server's sanitized
  `formatted_body` (§9.2), with its colours (`data-mx-color`), and
  spoilers revealed on click, code blocks with a button copying their
  text (on hover, at their bottom right, as the line's actions cover its
  top), as Element's; plain text has its URLs linked. Links to
  users and rooms (`matrix.to`, but those to events) show as pills, those
  of plain text named as the room's members and the account's rooms are:
  a click on a user's opens their profile, on a room's the room, if the
  account has it (else matrix.to). A room's address is resolved
  (`ResolveRoomAlias`) once shown, once per address: until it is, the
  pill says the address and opens matrix.to.
  Emotes show as IRC shows them (`* Name waves`), notices dimmed. A
  message the account's push rules highlight (as `RoomEvent::highlight`
  says: mentioning them, by `m.mentions`, their name or `@room`, or a
  keyword), but its own, is highlighted. Images and stickers show
  inline, at the size the event gives within 320×240 (stickers
  128×128), by their thumbnail; a click opens the full one. Video and
  audio play inline; other files are links that download them, with
  their size. A location links to OpenStreetMap. A reply shows what it
  answers above it, a click scrolling to it; a message of a thread
  whose root is not stored is marked so. A thread's root shows, under
  it, how many replies it has and the latest, a click opening the
  thread in a panel beside the timeline (by its route too,
  `/rooms/:room/threads/:root`, at its box), as Element's: the root, the
  thread's messages and those being sent to it, and a box to write to
  it (text and files, with replies within the thread, edits and
  commands, as in the room's box). Any message outside a thread starts
  one by its "Reply in thread" button. While a room shows, the search
  box at the top (which
  `/` focuses) searches it, not mail ("Search Lounge", without the
  query language's help link): its route (`/rooms/:room/search/:words`,
  where a search of everything opens a room found by its messages)
  shows a search of the room's messages (`SearchRoom`, of the query
  language) in the panel, over any other, which closing it shows again:
  the messages found, newest first, by sender and time, with the words
  and phrases sought marked, including those from expanded `bucket:`
  queries. More are available on request. A click shows a message
  in the timeline (loading earlier pages until it is, then scrolling to
  it and highlighting it), or one of a thread in its thread. One panel
  shows at a time: the room's info, a member's profile, a thread, or a
  search. Under the
  header, a room with pinned messages shows one at a time, as Element's
  banner, the latest pinned first ("Pinned message 1 of 2"): a click
  shows it in the timeline, as a search's, and the next; a message's menu
  pins and unpins it, if the room's power levels let the account, and
  follows or unfollows the thread it is the root of, or would be
  ("Follow thread", where the homeserver keeps thread subscriptions,
  §9.2); the thread's panel says, by its header's button, whether it is
  followed ("Following", pressed), and follows or unfollows it. Deleted messages say so, with the reason; undecryptable
  ones too. Any other message type shows its `body`.
- **State events** are summarized after the sender's name ("Alice
  joined", "changed the topic to …"); three or more membership changes
  in a row fold into a line that unfolds. Events uplink does not show
  otherwise show their type and JSON. Any event's JSON shows from its
  menu ("View source").
- **Actions**, on hover, as Element's: react (Element's quick reactions,
  or any typed), reply, edit (the account's own messages of text), and a
  menu of delete (its own) and view source. Reactions show below the
  message, by key with their count, those of the account highlighted; a
  click adds one's own or takes it back. A custom reaction shows its
  image, named by its shortcode, and is added with it. The reaction
  picker, opened by a click, gives the focus to its box, so that what is
  typed searches at once (but for a finger's, as on a phone, which would
  raise the keyboard); closed, but by the focus leaving it, it gives the
  focus back to where it was. It offers, after the quick ones, the
  images of the packs the room offers (§9.9), by pack, as it opens;
  what is typed narrows them to those whose shortcode or description
  (`body`) has it, and a whole `:shortcode:` typed reacts with its
  image.
- **Sends** that change a loaded event — reactions, edits, deletions —
  show on it while they go out (counted, "(saving…)", "Deleting…");
  others, and those needing a decision (refused, sent though
  cancelled), are listed after the timeline with their state and
  buttons (§9.3).
- **Gaps**, where events are missing (§9.2), are rows ("Earlier events
  are missing here") that fetch them as they come into view, or by
  their button; they fill in place, merged by position, and a gap left
  shows where they end, fetching on if it is in view.
- **Earlier pages** of the timeline load as its start ("Load earlier
  events") comes into view, page after page while it stays there. A
  load that brought something looks again; one that failed (the
  homeserver's refusal to fill a gap, say) is not repeated, but left to
  the row's button.
- **Starting a conversation**, from each Matrix account's "Start a
  conversation" in the navigation, as Element's "+": a dialog of three
  tabs, a new room (name, topic, users to invite, public with its
  address, encrypted — by default unless public, as Element), a direct
  chat with a user, or joining a room by address or id (§9.7). It says
  the server's refusal, and opens the room once listed.
- **Room info**, a panel beside the timeline that the member count in
  the header opens, as Element's right panel: the name and topic, a form
  if the account may change either; the room's address
  (`m.room.canonical_alias`, as synced), its id, and a `matrix.to` link
  to it (by its address, else by its id `?via=` the account's
  homeserver), each with a button to copy it; a box to invite a user by
  id; and
  the members (`ListMembers`) by membership (joined, invited, asking to
  join, banned; not those who left), each by power then name, with
  their role (Owner, a creator of a room of version 12; Admin, 100;
  Moderator, 50; else the level, if above 0). A click on one opens their
  profile in the panel, with a button back to the list.
- **A member's profile**, as Element's user info, opens in the panel
  from the room info's list or from a sender in the timeline (or a
  thread): their avatar, name, user id, role and membership (invited,
  asking to join, left, banned); "Message", which opens the account's
  direct chat with them, starting one if there is none (§9.7);
  "Mention", which puts a link mentioning them in the room's box where
  its caret is; and, as the account may, buttons to remove (revoke an
  invitation), ban (also one who left) or unban them, which ask a reason
  first. Each change is a send (§9.3), so undoable.
- **Who is typing** shows above the composer; who has read how far, as
  up to three avatars (and how many more) at the end of a line.
- **The composer** sends Markdown with Enter (Shift+Enter for a new
  line). A message beginning with `/` is a command, as Element's (`//`
  sends one `/`): `/me` (an emote), `/plain` (without Markdown), `/html`
  (HTML, as it is),
  `/shrug`, `/tableflip`, `/unflip` and `/lenny` (plain text before the
  message), `/invite`, `/remove` (`/kick`), `/ban` and `/unban` (with a
  reason, but inviting), `/topic`, `/roomname`, `/join` (`/j`; opens the
  room) and `/leave` (`/part`). An unknown command, or one misused, says
  so above the box, which keeps the text. Else the box clears at once
  (§9.3); `/join` refused says so, giving the command back to the box if
  nothing was written in it since. Completions show above the box
  as one types, as Element's: commands after a leading `/`, joined
  members (but the account) after `@`, by a word of their name or their
  id, inserted as a link that mentions them (then `@room`, from `@r`), and emoji after `:` and two
  characters, by their Slack-style shortcodes (Emojibase's data, loaded
  on first use); a whole `:shortcode:` typed becomes its emoji. Up and
  Down choose, Tab or Enter take one, Escape hides them until the text
  changes. Replying shows what it answers above the
  box; editing fills the box with the message, the draft kept apart, as
  the server makes its text (`EditText`): not from its plain body, which
  is a fallback the sender's client (or bridge) writes as it likes, often
  Markdown that formats as nothing (a Slack bridge's `~~struck ~~rest`),
  but from its HTML (sanitized as §9.2, its media the homeserver's), as
  Markdown that formats as that HTML does (htmd's faithful translation,
  checked by formatting it again and comparing what shows); else as
  `/html` and the HTML. A message without HTML is its body, as `/plain`
  if Markdown would format it; one beginning with `/` gets another. The
  edit is sent as the box's text says (Markdown, `/plain` or `/html`;
  other commands are refused), an action staying one.
  `↑` to the latest line and `e` edit the account's last message, if it
  is the latest (not `↑` alone, as Element's and Slack's, as it would
  edit one far up the room as readily); Escape cancels a reply or edit. `Ctrl+Alt+↑`/`↓`, as Element's, recall into the box
  what the account sent there (its messages of text among those loaded,
  the latest first, each as the text an edit of it would begin from), to
  send again, changed or not; past the latest, what was being written is
  back; typing, or sending, ends the recall. `Ctrl+B`, `Ctrl+I`,
  `Ctrl+Shift+X` and `Ctrl+E` mark what is selected as Markdown's bold,
  italic, struck or code (or unmark it, if so marked), and with nothing
  selected put the caret between the marks; `Ctrl+U` attaches files, as
  the paperclip. Files attached (the paperclip), pasted or dropped on
  the room or thread box are listed above their box. With one file,
  message text, including formatted command output, becomes the file's
  caption. With several files or an emote, the text goes first, then
  the files. Without text, the first file answers the explicit reply,
  if any. Commands that take another action leave the files in the
  draft. The box lists files still uploading and waits for them.
  What is written, what it replies to and the files are the box's
  draft (§7.6): saved as typed, kept on leaving the room, and every
  tab's, each showing what another writes.

### 12.12 Matrix security

Each Matrix account lists a Security page under its header in the nav
(`/matrix/:account/security`): uplink's device, whether it is verified
(and if not, that others may not trust it and that it cannot read what
was sent before it), whether it has the cross-signing keys, the key
backup's and recovery's state; a form to recover with the recovery key
or passphrase, shown while the device is unverified or lacks the
secrets; room keys' import (a file and its passphrase, saying how many
keys were new) and export (a passphrase typed twice, downloaded as
`element-keys-<account>.txt`); and the account's devices, most
recently seen first, with when and where from, and whether each is
verified. It loads again on `SecurityChanged` notices and on reconnect.

While the device is unverified, it offers to verify with another
device, or with a device of the list. A verification shows what it
asks of the user, as Element does: waiting for the other device;
accepting or declining one asked of uplink; the seven emoji with their
names (and the numbers), to say whether they match the other device's;
then that it is done, or why it was cancelled. The nav counts, by the
account's Security item, verifications waiting for the user, so that a
request from another device is seen from any view: every Matrix
account's security is loaded for it.

### 12.13 Home

`/` is home: everything at a glance, of every kind; `g h` goes there
(and `g z` to the history, §6.3). `g i` still goes to the Inbox. Above, the agenda: the events of now through tomorrow, from
`ListEvents`, each a link to its day. Below, a row of the buckets'
names and counts, which scroll to them, and the buckets, configured in
`home` (§3.2), in order. `ListHome` says what they are, how many of
each home shows (`limit`, 20), with
`notifications` (§3.2, the windows' limit and the idle time, §12.16,
§12.15) and `notifying` (of each urgency, its buckets' queries joined,
§12.16), as they are configured together: each bucket's
name, badge, and query less the items of every earlier bucket's
(`(q₃) -has:(q₁) -has:(q₂)`), so an item is in the first bucket that
matches it: `-(q₁)` is of each message, and a room with an unread
message that notifies and one that does not (a bridge bot's notices)
would be in Unread and in Other too. The client
subscribes to each (§5.7), a window of `limit`, or of 500
(`BADGED_WINDOW`, a page's most) for a bucket badged `alert` or `count`,
so rows of mail elsewhere can name it (§12.14). The cap bounds what a
botched import or alert rule costs the client. Rows past it lack the
name. Each subscription uses `unknown: false`:
unlike a search, a label or tag no kind has is false rather than an
error, since the default buckets name Gmail's labels and Element's tags,
which some accounts lack. A bucket's
rows are its items as a search lists them, the most recently active
first (a room's row says, as mail's its subject and snippet, what is
new — `3 new`, `2 mentioning you` — and what calls for the user,
`Bob: Lunch?`, as last edited (`Room.preview`). It shows the newer of
its newest unread notifying message and newest new mention, as
`notifying` and `mentions` count them, so the preview can say why the
room is in Urgent or Important. Otherwise it shows the latest message
of the main timeline or a followed thread, as the unread count does.
A message from a thread has the thread icon (`RoomPreview.thread_root`);
found by its messages, how
many, and the latest of them, as a search of particular messages has them).
Home shows the first `limit` (20) either way, its count saying `20+`
when the window lists more or the query matches more, with a link "Show all"
to the `bucket:Name` search. Its heading links there too, however many
it shows. Mail opens at `/search/bucket:Name/:entry?from=home` with the
query URL-encoded, so `j`
and `k` go through the bucket's mail, and its list is home: back to the
list (`u`, Esc, or once archived) goes home (the search's path marks it
`?from=home`). A room found by particular messages opens the
`bucket:Name` search in that room. A room whose preview is a thread reply
(`RoomPreview.thread_root`) opens that thread, focused on the reply, wherever
its row is listed (home or a result list). Other rooms open at their timelines, a to-do its
message or the to-dos, an event its day. The keys act on any row: `j`/`k`
move the cursor, which stays on its row while home is left and comes
back (a row that goes gives it to the next one shown, or else the last), `o`/Enter open, `e` is done with it (archives mail, marks a room
read up to its latest event, `Room.latest`, or finishes a to-do), `s`
stars mail or favourites a room, and `l` labels mail or tags a room.
Rooms show what is unread, mentions, or an invitation; to-dos past due
show it. The buckets, and the windows of the unseen that notify, are
listings the server keeps (pinned, §5.7) at the sizes the client
subscribes to. The client subscribes from the first connection, on show or not, so home shows at once,
as it is, a tab loaded anew too; `HomeChanged` says they were configured
anew (the server pins them anew), and they are subscribed to anew if
they changed.
The agenda is listed then, as home shows, and as calendars change.

The default buckets (§3.2) go by how the user is reached, not by kind,
mail and rooms alike: Urgent is what is addressed to the user (important
mail to them, mentions, replies in threads they follow, as Slack's,
which interrupt as mentions do, direct messages that notify,
invitations);
Important what else needs them (important mail they are not addressed
in, as a list's or a service's to a group; rooms the push rules notify
of, which for a group chat is the user's own choice; to-dos and events
due, to be done through the day); Unread what is unread in the inbox or
of favourite rooms, to keep up with; Backlog what is starred or to do;
Unsorted what is read in the inbox, but not yet starred or archived, so
the inbox can be kept at zero; Other the rest unread, but of low
priority rooms. They tell mail apart by what every protocol has, the
Inbox and importance (§8.10, §8.13: `$Important`): mail of lists is to
be filed past the Inbox, by the server's filters, rather than told
apart by categories that only Gmail has. Rooms are told apart by the
push rules (`is:notifying`), which the user keeps for every client, and
by Element's tags, `m.favourite` and `m.lowpriority`. A thread's
messages are not unread (the read marker is of the main timeline), so
Urgent finds them, followed or mentioning, as not caught up on
(`is:new`, §12.15): `is:followed is:notifying is:new` rather than
`is:notifying is:new`, which would be of every thread's message where
the homeserver keeps no thread subscriptions, its push rules then
notifying of them all; and `is:notifying` still, so that a room muted
for every client mutes its threads too.

### 12.14 Badges and marks

A bucket of home (§3.2) with a `badge` shows on the app's icon, as
Gmail's, Element's and Discord's do, without their calling for the user
at whatever is unread: by default, Urgent's are counted in red
(`alert`), Important's in the accent colour (`count`), and Unread's
make a dot; Backlog, Unsorted and Other are left for the user to come
to. A count is of all a bucket holds, until its items leave it (read,
done, archived), as Slack's and Discord's counts of mentions stay until
read; a dot is of what a bucket holds that is unseen (§12.15), as what
is merely to be kept up with is news only until looked at. The badge
also says how what comes into the bucket notifies (§12.16), so a bucket
notifies of all it holds, or of none of it. The icon counts the items
of the buckets badged `alert`, up to `99+`, in red at its bottom right;
else those of the buckets badged `count`, in the accent colour; else,
while a bucket badged `dot` holds anything unseen, it has a dot; else
it is the logo alone (`src/favicon.ts`, an SVG of the logo with the
mark over it). The window's title says what is on
show (§12.4), so it counts nothing of the rest.

Every place of the nav has a mark the same way, of the badged buckets'
items in it: a red count of those of `alert` buckets, else a count in
the accent colour of those of `count` buckets, else a dot (in the
accent colour) while one of a `dot` bucket in it is unseen, else
nothing. Home's is the icon's. A place is where the nav links to an
item: a mail conversation is in each of its labels (Inbox and the
others listed, All Mail, and All inboxes for Inbox), a room in its own
link, a to-do in To-dos, an event in Calendar. A label counts its
conversations; a room counts its messages that notify, or 1 if none
does (an invitation, say). A folded space, label or account has the
strongest mark of what it folds: the sum of their counts, else a dot if
any has one, each kind apart.

Besides its mark, a place says what is unread, as it always has, more
quietly: a label its unread conversations, as a grey count (Gmail's);
a room, with unread messages, its name in bold, and no count (the
homeserver's notification counts, which Element shows, are the mark's
now). The place on show has its background only, not bold, so that it
is not taken for unread.

Counts look alike wherever they are (`Badge`): of what needs the user
(an `alert` mark's, mentions), a red pill; of what notifies quietly (a
`count` mark's), a pill in the accent colour; of what is unread, a grey
pill (a
label's, a folded section's, All inboxes'); of how many there are (a
conversation's messages, Drafts, To-dos, a bucket's items), a plain
grey number. A row of mail, at home or in a list, has its messages'
count after its senders, as Gmail's, and how many are unread at the end
of its subject and snippet, apart (as Thunderbird's Total and Unread
columns, and Telegram's chats' pills at their right): unless it is of
one message, whose being unread its bold says. A row of mail in a list
outside home has, just before that count, the name of the `alert` or
`count` bucket holding it, in a pill of its badge's tone (red or the
accent colour), as the nav has a mark beside a label's grey count.
A long name is shortened with an ellipsis, and the tooltip shows its
full name. Only `alert` and `count` buckets are named. Buckets are
exclusive, so a
row names one at most. The client gets the name from home's windows, so
a conversation past the first 500 items of its bucket has no bucket
pill. Home's rows sit under their bucket heading and omit the pill.
A room's row has, at the
end of its preview, its mentions not yet caught up on (`@2`,
red, `Room.mentions`: as Urgent has them), then how many are unread.

The server derives and pushes them (`Badges`, §5.5), as home lists the
buckets (§12.13): the marks of the places, of all of each badged
bucket's items, unlimited. It keeps, in memory, what each badged bucket
holds, item by item (for its `dot`, what is unseen): each conversation
with its account and the labels of its entries, each room with its
messages that notify, each to-do and event; the marks are summed from
them. After log entries (as many as came while it did, at once), it
checks again only the items they name, in one read: of each bucket,
what its query matches among them (of mail, among the conversations of
the entries named), in place of what it held of them. What the log
names otherwise, it checks whole: the events, named only by their
calendar; a bucket's rooms, if its query names a space, which holds
rooms however deeply; and each minute what time alone moves, as windows
do (§5.7: to-dos and events, and mail and rooms of a query bounded by a
time). It derives them anew, each bucket whole, when the buckets are
configured anew, after entries removed, a label list changed or a place
seen (which change what names mean, or what is unseen, across items),
after entries missed, and after a read that failed. It pushes them only
if they differ. The client sums
folded places' marks itself, as the folds are its own.

### 12.15 Seen and read

Two things are tracked of what comes in, as Thunderbird's "new" and
"unread", and Matrix's receipt and fully-read marker, are:

- **Seen**: the user has looked where it is. It is news until then,
  and the `dot` buckets' marks (§12.14) show only what is unseen.
- **Read**: the user has gone through it. Mail is read once opened, as
  before (`is:unread`, the provider's flag); a room's messages are read
  as they are shown on screen (below).

**Seen is of places.** Attending a place (below: a label's or All
inboxes' list, a room, To-dos, Calendar, Home) sees everything in it,
however much is on screen: a new message in a label is seen once
the label is opened, though the message is not. Each place keeps when
it was last seen (desired state uplink alone keeps, §6.6; V0042
`seen`: of each kind, the latest id stored then, as ids are given in
the order things come; what was stored before is seen, as Home's, by
V0045); an item's activity is seen if any place it is
in (§12.14; Home holds whatever its buckets do) was
seen after it was recorded. So a conversation seen in the Inbox is
seen under its other labels too, and a reply to it is news again. Mail
is news only if it reached the provider (its `received_at`) after
uplink began to sync its account (V0053 `account.news_since`): a
listing of the mailbox, which may take days, stores the account's
history with ids as new as any, and that is not news, however late it
is stored. So with a room's messages: those sent (`ts`) before uplink
began to sync the Matrix account, which a first sync and the filling of
gaps store, neither notify nor highlight (§9.5).

**A place is seen while it is attended:** shown in a visible tab of a
focused window, the user having used it (a key, the pointer, a touch)
within 5 minutes (`notifications.idle_minutes`, §3.2), as Slack and
Discord take the user for away after a while of nothing. Visible alone is not enough: a tab left on another
screen, or under another window, is not looked at. The client tells
the server what it attends (`Attend { place }`, `place` none once it
no longer does, of the moment as `SetTyping` is, §5.5: it answers
`Done` and logs nothing), on every change; the connection's end ends
it. The server keeps, in memory, the places attended by any session,
and what is in one is seen, however it came: so what comes while the
user looks is never unseen, not for a moment, and no client, here or
on another device, notifies of it (§12.16). It records the seen as
`MarkSeen { place }` (as shown, below) as attention to a place begins,
and as it ends, as of then, so that the log is not filled with visits;
an attended place's being seen changes what is unseen across items, as
a place seen does (§5.7, §12.14): what `dot` badges hold, derived anew,
and the windows of the unseen; not windows of items. What came while a place was attended,
when the server stopped before attention ended, is unseen again.

A place's watermark is of ids, not of what it held: what was stored
before a place was seen, but came into it after (a filter elsewhere
labelled it, a bucket's query was configured anew), is seen though
never shown there. That is rare, and taken as so.

**Rooms open at their latest message**, as Element's and Discord's do,
for seeing what goes on now and for writing; catching up and mentions
have their own ways in. A room keeps two points, as Matrix does:

- **The read marker** (`read_up_to`, the `m.read` receipt, as before,
  §9.5) follows the latest message from others that has been wholly on
  screen, in a visible tab, as Element's receipt does: not the latest
  event, so that what was never shown stays unread. It only moves
  forward. Opening a room shows its latest messages, so it is read up to
  them, and its name is bold no more.
- **The fully-read marker** (`m.fully_read`, desired state as the read
  marker is, and pushed as room account data) is where catching up has
  got to: it moves forward over what has been on screen without a gap
  after it (as the timeline is scrolled down through, or up through and
  back), or, with the read marker, to the latest when the user is done
  (`Esc` while the bar below shows, "Mark as read" there, or `e` on
  home's room: `MarkRoomRead`'s `fully`), or to a mention jumped to
  (below). V0044
  `matrix_room.fully_read`, `fully_read_pushed`; `MarkFullyRead`,
  `MarkRoomFullyRead`, `CatchUp`, `CatchUpRoom`. The line "New" marks it in the
  timeline (instead of where the unread began when the room was opened):
  where it was as the room was opened, since reading moves the marker,
  but not the line, while the room is on show, as Slack's and Discord's
  lines stay where one began. The user's hand moves both: done with the
  room (`Esc`, "Mark as read"), the line goes, as theirs do; and
  `Shift+U` on a message's line, or "Mark unread from here" in its menu
  (their Alt+click), marks the room unread from it on: both markers go
  back to the message before it (`MarkRoomRead`, not as shown, so `z`
  undoes it; only uplink's, as the homeserver's go forward alone), the
  line is there, and what shows reads it no more until it is marked
  read or the room is opened again, as theirs hold a channel marked
  unread while it is on show.
- **Every room is marked read** by `Shift+Esc`, as Slack's, once asked
  (a dialog, as it is many rooms' doing, each its own entry to undo):
  those not caught up to their latest. Of rooms only: mail's unread is
  the provider's flag. Chrome's own window keeps the key for its task
  manager; an installed or packaged app, and other browsers, leave it to
  the page.

While the fully-read marker is above what is on screen, a bar at the
top says how many messages are after it, with "Jump to first unread"
(`Shift+PageUp`, as Element's) and "Mark as read". A mention of the user
(a message that highlights, §9.5, `RoomEvent.highlight`) after the
fully-read marker counts however the read marker moved: in
`is:mention is:new`, so in Urgent's count, until catching up passes it (no
mark of its own, as Matrix has no receipt of one message and not those
before it: a mention seen out of order counts until what is before it
is caught up on, it is jumped to, or the user is done). The bar says how
many of those loaded there are (`@ 2`), seen or not, as Urgent counts
them, and jumps to the oldest (`Shift+PageDown`), as Telegram's does,
earlier pages loaded until the fully-read marker is, so that it passes
over none. So the user says it is what they came for, not what is
before it: catching up goes to it (`CatchUpRoom`, not as shown, so `z`
undoes it; with the read marker too, if that is behind it), from where
the fully-read marker was as the bar counted: refused if it has moved
since (by another jump, an undo, or another device not yet shown), as
what is after it is what the bar chose of, so that a jump repeated
before the bar catches up does nothing, and none passes over a mention
it did not count. It goes across a gap too, and what is before it is
caught up on unseen, of threads too,
as the room's markers pass them. The line stays where it was.

**A thread is read as it is shown.** Both markers move only as the main
timeline is read, so a thread has its own (MSC3771, §9.5): showing its
panel, in a visible tab, marks it read up to the latest reply from
others wholly on screen (`MarkThreadRead`, quietly, as shown), as the
room's read marker follows its timeline. While replies from others are
after it (and after the room's read marker, and the account's own
latest reply), a bar atop the panel says how many ("2 new replies"),
with "Mark as read", which reads it to its latest, as `Esc` from within
the panel does before it closes it. A thread has no fully-read marker:
its read marker is both, so a reply is unread (`is:unread`, of a thread
followed) and new (`is:new`) until its thread is read past it, or the
room's markers pass it; `is:followed is:notifying is:new` in Urgent is
so let go of by reading the thread, as `is:mention is:new` of the
room's by catching up.

**Showing is not doing.** What a view dispatches by being shown, not by
the user's hand — `MarkSeen`, `MarkRoomRead`, `MarkThreadRead` and the fully-read
marker's moves as messages come on screen, and opening a conversation,
which reads it (`ActOnConversations`) — is logged and undoable as any
op, quietly (no notice, §12.6), but recorded as shown (V0043
`tx_log.shown`, `LogEntry.shown`; the op says, `Op::shown`, and the
requests that may be either carry `shown`): `z` passes over it (§12.5),
as if it were not there, so that seeing what an undo brings back does
not stop the rewinding; and the history (§6.3) lists it dimmed. Its
undo is the user's. `e` on home's room, "Mark as read", or the jump
to a mention, is the user's own.

### 12.16 Notifications

What comes into a bucket is notified of as its badge says
(`Urgency`), as freedesktop's urgencies and Android's channels'
importance tell apart what interrupts from what goes by: of an `alert`
bucket's, as what needs the user, the notification interrupts: it stays
until dismissed (`requireInteraction`) and the page plays uplink's own
sound (`notification.wav`). The notification itself is `silent`, since
uplink, like Element, Cinny and Element X, ships its own sound: the
system's is often none (Firefox on Linux with dunst, for example). Of a
`count` bucket's, it goes by quietly, without a sound. A `dot`
bucket's (Unread), as what is to be kept up with when the user comes to
it, and an unbadged one's (Backlog, Unsorted, Other) are not notified
of. Reminders of events (§10.2) interrupt and sound the same.

Urgency decides whether it sounds, regardless of the push rules'
`sound` tweak. One shown again, as of an edit or a message standing
again, plays none. A sound already playing is allowed to finish, so a
burst sounds once, as Element throttles its own after stacked sounds.
Until the user has interacted with the page, the browser may block
playback and the notification goes without a sound.

A room's message uses the room's own sound if it has one (§9.5).
Urgency still decides whether to sound. If its sound fails to load or
decode, uplink's plays instead, as the notification is to be heard.
Each sound is allowed to finish on its own, so two different ones may
both play.

What is notified of is messages (§5.7): mail's entries, a room's
messages and invitations; to-dos and events have none, so are not
notified of (a meeting request comes as mail). Notifications are
matched as messages, where home lists items, since an item is in a
bucket by any of its messages, but what is news is a message: so
`is:notifying` defers to the push rules (§9.5), while chatter in a room
with a mention is no news to a bucket of `is:mention`. A message is
notified of while it is in a notifying bucket and unseen (§12.15): news
(mail received, a message sent, once uplink began to sync the account;
an invitation not stored by the first sync), and in no place seen or
attended since it was stored. So it stands until it is dealt with,
here or in another client, as Element and Gmail's apps take back their
notifications: read, archived or redacted, which takes it out of the
bucket, or seen; and while the user looks at where it is, it is not
notified of at all, nor on their other devices, as Slack does not
notify the phone while the desktop is in use.

The client subscribes, for each urgency, to the unseen messages of its
buckets (`of: unseen`, §5.7, a window of 100, `notifications.limit`,
§3.2, about the most a desktop shows at once): their queries, each as
home has it (less the items of every earlier bucket), joined by `OR`,
as `ListHome` says them (`notifying`). What the windows hold is what stands:
the server keeps no notifications of its own. The first listing of a
page's windows is what was there before it opened, and is not notified
of, as the badges are what tells of it; after, what is new to a window
is notified of, a message changed (an edit) updates its notification
quietly, and one gone from it closes its notification, as does the
oldest let go of more than the limit. A new connection lists them anew
(§5.7), and what it lists is compared with what the page had: what is
new is notified of, and what is gone closed.

Once the browser lets uplink notify (an item of the nav's views, under
Calendar, asks it to, until it is answered), the web client notifies,
one per conversation or room (`tag`), of its newest message standing:
the sender and subject of mail, with its snippet, the room's name and
the message's sender and text, or the room's name and that it invites
the user. A message after replaces it; the newest's going shows the
next one standing, if any, quietly, or closes it. Each, and each
reminder, carries uplink's icon (`logo-192.png`), as the browser passes
on to a desktop's notifications no more than the title, body and image:
it is what tells them as uplink's. A click opens it: the conversation
in its account's All Mail; or the room at the message, shown and its
line focused, in its thread if of one; or the invited room. Only while a client is open:
the server does not notify (the Android app, ROADMAP, would).

## 13. Authentication & secrets

### 13.1 Browser auth

One user, one password: only its bcrypt hash is configured, in
`server.password_bcrypt`. The browser signs in on a login page, to a
session, which a cookie names.

**Who gets what.** Without a session, only these answer: `GET` and `POST`
`/login`, and `GET` of its stylesheet (`/login.css`), the manifest and the
app's icons (`logo.svg`, `logo-*.png`, `apple-touch-icon.png`), which the
browser also fetches apart from the page (a notification's icon, §12.16).
Those are the repository's, and tell nothing. Of anything else, a `GET` of
one of the SPA's pages (any path but `/ws`, those under `/api/` and
`/assets/`, and the app's files) is answered `303` to `/login?next=` that
path and query; the rest, `/api/*`, `/ws` and the files, `401`, without
`WWW-Authenticate`. The app's page is `Cache-Control: no-store`, so that
going back to it asks again.

**The login page** (`web/login.html`) has a form and no script, posted to
the page's own URL, and a hidden `username` field for password managers.
Its CSP is `default-src 'none'; style-src 'self'; img-src 'self';
manifest-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri
'none'`, and it is `no-store`. `GET /login` sends a signed-in browser on to
`next`.

`POST /login`:

1. Its `Origin` must be at the `Host` asked for, else `403`: only
   uplink's own page logs in.
2. `next` is kept only if it is a path of uplink's own: starting with `/`
   but not `//`, of printable ASCII without `\`. Else `/`.
3. The password is checked by bcrypt, which takes about 200 ms by design,
   one login at a time (on a blocking thread, which keeps the lock though
   the request is dropped). That is the bound on guessing: some 5 a
   second, and a core at most.
4. A wrong one is logged, a warning, `login: wrong password from
   <address>` (the peer's), for `fail2ban`, and answered `401` with the
   page saying so.
5. A right one starts a session, and is answered `303` to `next` with its
   cookie.

**The cookie** is `uplink-session`: 32 random bytes, in base64url;
`Path=/; HttpOnly; SameSite=Lax; Max-Age=34560000` (400 days, as long as
browsers keep one), and `Secure` if the login's `Origin` is of `https`
(uplink's TLS, or a proxy's). `Lax` has a link to uplink from elsewhere
arrive signed in, and keeps the cookie off other sites' requests but
top-level navigations. It is not renewed: whether it still signs in is the
server's to say. Cookies are not of a port, so instances at one host name
share it, and a login to one signs the browser out of the other.

**Sessions** are in `db/sessions.sqlite` (§4.2), so they outlast restarts:
of each, the SHA-256 of the cookie's token (not the token), the SHA-256 of
the `password_bcrypt` it logged in against, when it started and was last
used, and the browser's `User-Agent` and address then. A session is live
if its token's hash is stored, its password is the configured one, and it
was used within 30 days. Use is recorded at most hourly; an open WebSocket
is use. Starting a session deletes those idle too long.

**Logging out**, from the app's account menu (§16.1): `POST /api/logout`
ends the request's session, `POST /api/logout-everywhere` every one, both
answered `204`; the browser then goes to `/login`, its connection ended
first. The cookie is left to it, as it names no session. The WebSockets of
the sessions ended close at once (code 4003, §5.1), which has their tabs
go to the login page by themselves.

**The browsers signed in** are listed by the account menu's dialog:
`GET /api/sessions` answers the live sessions (`BrowserSession`s), the
request's own first and then the last used, each with its id, the
`User-Agent` and address recorded at its login (behind a proxy, the
proxy's address), when it logged in and was last used, and whether it is
the request's; not its token, nor the token's hash. `DELETE
/api/sessions/:id` ends one, as logging out does (`204`, or `404` if no
live session has the id). The request's own may be ended too; the dialog,
asked to, logs out.

**Changing the password** ends every session, whether the server is running
(§3.3), which closes their WebSockets at once (code 4003, §5.1), or not.
bcrypt salts every hash, so hashing the same password anew does too.

A page elsewhere can have the browser send requests to uplink, the cookie
with some of them (a sibling site's, as `SameSite` is of the site), so
those of other sites are refused (403) before the session is asked after:
whatever `Sec-Fetch-Site` says is not `same-origin` or `none` (the user's
own), unless a top-level `GET` navigation (a link to the app or a
download); and a WebSocket whose `Origin` is not at the `Host` asked for,
as Chromium sends no `Sec-Fetch-*` with one (a proxy in front must keep
`Host`). Without those headers, a request is no browser's, or one too old
to send them.
The app's page has a CSP: only its own scripts, styles and images (and
`data:` images and inline styles, for mail, whose frame inherits it),
no `<object>`, `<base>` or form submissions, and no framing by other pages
(`frame-ancestors 'none'`).

No accounts, password reset or rate limits beyond the one login at a time:
the user is the operator, and `fail2ban` on the system handles brute force.

### 13.2 OAuth flow (Gmail)

- Prerequisite: the user creates their own Google Cloud project (Desktop
  app OAuth client, the Gmail and Pub/Sub APIs enabled) and copies
  `client_id` + `client_secret` and the project's id into the YAML. See
  §15.2. The scopes asked for are `gmail.modify` and `pubsub` (§8.1).
  The OAuth consent screen must be set to *In production* (unverified is
  fine for personal use): in *Testing*, Google expires refresh tokens
  after 7 days.
- One-time setup: `uplink oauth init --account=alice-gmail`. The CLI
  prints an authorization URL with PKCE and a loopback redirect
  (`http://127.0.0.1:<port>/`; Google no longer supports copy-paste
  "out-of-band" codes). If the browser is on another machine, the user
  pastes the URL it was redirected to back into the CLI. The CLI exchanges
  the code for refresh+access token, seals the refresh token (see §13.4),
  writes it to `accounts/alice-gmail.token`.
- Runtime: the account's sync task unseals the token with `master_key`
  on each access-token refresh (so a re-authorization takes effect
  without a restart), and re-seals it if Google rotates it. A refused
  refresh (`invalid_grant`) is retried with backoff like any failure
  until the account is authorized again.
- The token requests are a few form POSTs, made directly with `reqwest`
  (no `oauth2` crate). Google's endpoints are configurable per account
  (`endpoints: { auth, token, api, pubsub }`, defaulting to Google's), so tests
  point them at a fake (§15.10).

### 13.3 OAuth flow (M365)

uplink signs in as a public client (no `client_secret`) of an Entra ID
app registration that the user, or their organization's administrator,
makes (README): as with Gmail (§15.2), uplink ships no client of its
own. The flow is Gmail's (§13.2: PKCE, a loopback redirect, the URL
pasted from a browser on another machine), but at the v1 (classic)
endpoint with a `resource=` parameter rather than v2 OIDC with
`scope=`, so the permissions are those configured on the registration
(Graph `Mail.ReadWrite`, `Mail.Send`, `Calendars.ReadWrite`, and
`IMAP.AccessAsUser.All` for an account opted in to IMAP, §8.3) rather
than requested per sign-in:

- `oauth.client_id`: the registration's application id. Required.
- `oauth.authority`: default `https://login.microsoftonline.com/common`;
  a single-tenant registration names its tenant instead.
- Endpoints **v1**: `/oauth2/authorize`, `/oauth2/token` (NOT
  `/oauth2/v2.0/…`).
- Redirect: `http://127.0.0.1:<port>/`, a listener of `uplink oauth
  init`'s on a port of its choosing; the registration lists
  `http://127.0.0.1` as a *Mobile and desktop applications* redirect URI,
  and Entra ID ignores a loopback redirect's port (RFC 8252 §7.3). Not
  `https://login.microsoftonline.com/common/oauth2/nativeclient`, the
  redirect Entra ID offers desktop applications: that page shows the
  code for about a second, warning that the URL is a password, and then
  replaces itself (§15.12).
- Authorize parameters: `response_type=code`, `redirect_uri`,
  `code_challenge` (S256), `state`, `login_hint=<email>`,
  `resource=https://graph.microsoft.com`.
- Token exchange parameters: `grant_type=authorization_code`, `code`,
  `redirect_uri`, `client_id`, `code_verifier`. No `scope`, no
  `resource`.
- Cross-resource refresh: at the v1 endpoint, a refresh token issued
  against one resource can be redeemed for an access token against
  another by re-stating `resource=<target>` on the refresh POST: the
  Inbox's watch (§8.3) gets its token for Exchange's IMAP
  (`https://outlook.office.com`) so, from the one sign-in. A
  registration given the permission after the sign-in needs none anew,
  its consent being the registration's.
- Refresh tokens may or may not rotate per call. Persistence atomically
  replaces the sealed token on every successful refresh (§15.4). The
  account's redemptions for each resource take turns, each reading the
  token the last stored, as a provider may refuse one it has rotated
  (emulate does; Entra does not, so far); and one begun is seen through
  though its caller goes, so a token rotated is not lost.

### 13.4 Sealing OAuth secrets at rest

- `master.key` is 32 random bytes (base64) in the data directory, made
  by whichever command first needs it (`init`, `oauth init`, `matrix
  pair`, `serve` with accounts): mode 0600, written to a temporary file
  and linked into place without replacing one made meanwhile. Its path
  is not configurable: the user found the options for it and the token
  files more to set up than they were worth.
- Token files contain `nonce || chacha20poly1305(master_key, nonce,
  refresh_token)`, with the account id as associated data, so a token
  file opens only for the account it was written for. Written to a
  temporary file (mode 0600) and renamed into place. Library:
  `chacha20poly1305` crate (RustCrypto).
- Why bother, given the trust boundary is server-disk: blast-radius
  reduction. A `cat` of a token file on a debugging session, a misplaced
  backup tarball, a btrfs snapshot copied to a less-secure machine — none
  of these alone yield a working OAuth token. The master.key is one extra
  file the attacker must also exfiltrate (a backup that leaves it out
  leaves the tokens sealed).
- Costs: ~50 LOC. Worth it.
- IMAP, POP3 and JMAP accounts' passwords are sealed the same way
  (`accounts/<id>.password`, by `uplink password --account <id>`,
  which reads it from the terminal or standard input): the server needs
  the password itself to sign in, so it cannot be hashed, and none is
  in the YAML.

### 13.5 Matrix credentials

The session (access token, device id) is sealed with the master key in
the account's directory, `matrix/<id>` under the data directory (§9.1,
§13.4). matrix-rust-sdk's stores there
are encrypted with a passphrase derived from the master key; the crypto
store holds the device's keys and, once paired with the recovery key,
the cross-signing keys. No password is stored anywhere: it is typed
into `uplink matrix pair` once.

### 13.6 TLS

- Optional. Without `server.tls`, uplink serves plain HTTP: the expected
  deployment is behind a reverse proxy that terminates TLS (Caddy), with
  uplink on loopback, which is the default `bind`. The SPA connects its
  WebSocket with `ws:` or `wss:` as the page was loaded.
- `rustls` (via `tokio-rustls`). Loads cert+key from
  `server.tls.cert`/`key` at startup.
- Hot-reload: file watcher fires on cert change, reloads PEM, swaps the
  `Arc<rustls::ServerConfig>` in the listener. New connections use the new
  cert; existing connections continue with the old.
- BYO cert. No ACME in MVP — user can use `certbot` or Caddy as a
  reverse-proxy for cert acquisition if needed.
- Mail servers (§8.10–8.13) are verified as browsers verify sites
  (`rustls-platform-verifier`: the system's roots).

### 13.7 OAuth flow (IMAP, POP3, SMTP and JMAP)

For servers that sign in by XOAUTH2 (or, JMAP's, by a `Bearer` token),
an account's `oauth` names the
provider's client and endpoints (`client_id`, optional `client_secret`,
`auth_url`, `token_url`, `scope`, which must ask for a refresh token,
e.g. `offline_access`). `uplink oauth init --account <id>` runs the
flow Gmail's does (§13.2: PKCE, a loopback redirect on any port, or the
redirected URL pasted), and the refresh token is sealed in
`accounts/<id>.token`; access tokens are refreshed as they expire, and
one the server refuses is refreshed for the next sign-in.

---

## 14. Milestones

Each milestone has an observable "Done when" criterion. The criterion is
what the implement agent should test against. The existing test suite
passing is necessary but not sufficient — new behavior gets new tests.

### M1. Skeleton

- Workspace crates created. `cargo check` and `cargo test` succeed.
- `flake.nix` builds the binary on NixOS.
- Empty axum server binds and serves a "hello" route on TLS.
- Vite SPA serves a "hello" page proxied through the dev server.
- CI: GitHub Actions or local nix flake check runs `cargo test` + `pnpm
  build` on each push.

**Done when:** `nix build` produces a working binary; visiting
`https://localhost:8443/` from a browser shows the placeholder page, behind
basic auth.

### M2. Configuration & inotify reload

- YAML parsing per §3.
- `notify` watcher.
- Section-diff broadcast.
- TLS cert hot reload.

**Done when:** modifying `uplink.yaml`'s `server.tls.cert` and
`accounts[]` triggers visible server-side log entries and the TLS reload
test passes (open a connection, swap cert, open a new connection, observe
the new SAN).

### M3. Storage + tx_log + Undo plumbing

- rusqlite + refinery migrations.
- `tx_log` table + `Op` trait + `dispatch` function.
- One sample op (e.g. `Sample { x: i64 }`) for testing.
- Undo endpoint + Redo (i.e. undo of undo) behavior.
- Broadcast hub (`tokio::sync::broadcast`).
- WebSocket protocol scaffold from §5.

**Done when:** dispatching `Sample`, getting a `tx_log` entry, undoing it,
and undoing the undo all round-trip correctly through SQLite and the
WebSocket. End-to-end Rust integration test that issues `Sample`, asserts
`tx_log` count, calls `Undo`, asserts the row is gone, asserts the WS
echoed both events with monotonic cursors.

### M4. Gmail receive

- Gmail API initial sync + `history.list` polling (§8.1), as push
  notifications tell of changes.
- Message variants + .eml persist + FTS body extract.
- Frontend mail-list view with selection + keyboard nav.
- First real ops: mark read/unread, archive, label — with the Gmail
  reconciler pushing them via the API (§6.6).
- NixOS VM integration test against the Gmail emulator (§15.10).

**Done when**, in the VM test: a message delivered to the emulated Gmail
account appears in the UI's stream within one poll interval; archiving
it in uplink archives it in Gmail, and undoing the archive brings it
back; a label change made on the Gmail side shows up in uplink; FTS
search returns hits across subject/body/from; killing and restarting the
server loses no persisted messages and resumes from the stored
`historyId`.

### M5. M365 receive

- OAuth2 v1 auth-code flow as a public client (no PKCE, `resource=`
  parameter — per §13.3).
- Graph delta sync for mail, polling every 30 s per folder (no push in
  this milestone — see §8.3).
- Same .eml persist + FTS pipeline.

**Done when:** an M365 account, paired via the CLI, streams its messages
into the unified inbox alongside Gmail; the UI cleanly distinguishes
which account each message is from; the delta-link survives restart.

**State:** done against the emulator; not yet against a real tenant
(§15.12). `crates/uplink-email/src/m365/` syncs as §8.3 has it; its
tests (`tests/m365_sync.rs`) and the `integration-m365` VM test run
against emulate's Graph (§15.10): pairing with the real CLI, the
browser's redirect followed back to it, first sync, new mail, archive and undo as moves, a move and a
category made in Outlook, an expired delta link, sending, and a restart
that records nothing. With more than one mail account, `/` is every
account's Inbox as one list (`All inboxes`), each row naming its
account.

### M6. Send + Compose + local Drafts

- TipTap compose UI.
- Local-only drafts as ops (§7).
- Outbox + send delay (§6.7); Gmail API send; Graph sendMail.

**Done when:** composing a reply, switching tabs mid-edit, and having the
draft survive a network drop all work; clicking send actually transmits;
undoing a send within the delay keeps it from going out; the provider's
copy of a sent message shows up within one sync interval as a second
variant of the same logical message.

**State:** done; Graph's two-step send against the emulator only
(§15.12).
"Switching tabs
mid-edit" is covered by the compose session tests (an edit from another
tab while typing, and while an edit is in flight), and by the e2e test,
which writes one draft in two Chromium tabs, both typing at once, as
well as replying and sending.

### M7. Matrix

- Account pair CLI subcommand (Secret Storage import).
- matrix-rust-sdk sync loop.
- Plain-text receive into `matrix_event`.
- Plain-text send through the outbox (§6.7).
- Room list + timeline UI.
- Unknown event types rendered as raw JSON.

**Done when:** sending a `m.text` to a room from uplink appears in
another Matrix client; sending one from the other client appears in
uplink; an unknown
event type (e.g. a sticker received from another client) appears in
uplink's timeline as raw JSON rather than crashing or vanishing.

**State:** done. `crates/uplink-matrix/tests/conduit.rs` runs each test
against its own Conduit, with another matrix-sdk client on the other
side: messages both ways in an encrypted room, an unknown event type
kept as raw JSON, read receipts both ways, resuming after a restart, and
pairing with the recovery key verifying the device. The `e2e` VM test
pairs an account with the real CLI and chats from Chromium.

### M8. Calendar (M365 read-only)

- Graph calendarView delta.
- Instances stored as Graph expands them (§10.1).
- Agenda view + week grid in SPA.

**Done when:** a recurring meeting on the M365 calendar appears in
uplink's day/week views at every occurrence over a 6-month range; a
modified single occurrence (exception) shows the modification, not the
master event.

**State:** done against the emulator (patch `0005`, §15.10); not yet
against a real tenant (§15.12). The Rust tests (`uplink-calendar`'s
`tests/graph.rs`) list a weekly series over the window, with a moved and
a cancelled occurrence; follow changes through the delta link and move
the window as days pass; and list anew on a 410. `integration-m365`
checks the first sync of a series and a single event. The web tests show
a week and an agenda in New York, where local times and UTC dates
differ, and refresh on `calendar_changed`.

### M9. TODOs + flag-for-followup

- TodoBackend trait + local SQLite impl.
- Todo CRUD via dispatch ops.
- "Flag for follow-up" composite op (create todo, set message flag,
  single tx_log entry).
- Todo view in SPA.

**Done when:** flagging a message creates a todo with a link back to the
message; clicking the message link from the todo view opens the message;
undoing the flag removes both the todo and the message flag in one
gesture.

**State:** done, as §11 describes: no trait and no composite op, since
the flag is the open linked to-do. Unit tests cover ordering, undo of
each op (and refusal once changed since) and request checks; the web
tests flag, open and unflag from the keyboard; the `e2e` VM test flags a
message and adds a to-do in Chromium, and checks the rows.

### M10. Polish

- Cross-account FTS5 search UI.
- Transaction log view with Undo buttons.
- Keyboard shortcuts complete.
- Basic theming (light/dark).
- Documentation (README run-from-source guide).

**Done when:** the daily-use loop (read mail, reply, send a Matrix
message, check calendar, mark a todo done) feels usable without thinking;
search returns relevant cross-account hits in < 100 ms; the tx_log view
shows the last 100 user actions with working Undo buttons.

**State:** done (the daily loop's "check calendar" came with M8). Done:
the history view (§6.3);
light and dark themes following the system (`color-scheme`, so native
controls follow too; HTML mail keeps its white paper); `#` and `!` with
Gmail's hiding of Trash and Spam, and All Mail (`ga`) (§8.1); the rest
of Gmail's list shortcuts, with one keymap for sequences (§12.5);
joining and leaving Matrix rooms (§9.7); search and lists under 100 ms
on a 50,000-message mailbox (§8.7); attachments listed and downloaded,
and inline images shown (§8.9); attaching files when composing, and
forwarding them (§7.4); README status. Lists are still not virtualized
(§12.6): pages of 100 load as the focus nears the end, and a few
hundred rows render without trouble; it comes in if that changes.

### Why this ordering

- M3 (tx_log/undo) precedes any data ingest because it's the central
  plumbing every downstream op uses. Building Gmail first and retro-fitting
  undo creates rework.
- Gmail (M4) precedes M365 (M5) because the Gmail API is more straightforward
  than Graph's per-folder delta sync, so we hit fewer category errors at
  the start.
- Send (M6) sits before Matrix (M7) because compose is the most user-
  visible piece of the UI and pulls hard on the draft sync infrastructure,
  validating both before we add a second mode.

---

## 15. Risks & open items

These are decisions deferred or items needing user input.

### 15.1 TipTap under preact/compat

Stack research recommends Preact. TipTap is documented React-first; using
it via `preact/compat` is common but not officially supported. Risks:

- StrictMode incompatibilities (TipTap calls effects assuming single-pass).
- Subtle ref semantics differences breaking floating-menu portals.
- Bundle size from `preact/compat` shimming React APIs.

**Resolved (M6):** none of this applies, because TipTap's core is
framework-agnostic: `new Editor({ element })` in a Preact layout effect,
destroyed on unmount, with no React bindings and no `preact/compat`. It
works in Chromium (e2e test) and under jsdom (view tests). Its bundle
(about 113 kB gzipped, mostly ProseMirror) is a separate chunk loaded
when an editor first opens. The main entry is about 117 kB gzipped.

TipTap's official React UI was evaluated under `preact/compat` in
December 2026. It worked in Chromium, added about 99 kB gzip and
12,500 copied lines, required a separate Vitest optimizer mode, and
mostly offered formats stripped by ammonia. The email editor uses
TipTap core with a Preact toolbar.

### 15.2 Gmail GCP project ownership

The Gmail API requires a Google Cloud project with OAuth client
credentials registered in Google Cloud Console. There is no
fully-decentralised path — OAuth requires a registered client. Two patterns are viable:

1. **BYO (MVP).** The user creates a one-off GCP project (~10 minutes in
   the Cloud Console), enables the Gmail and Pub/Sub APIs, marks it as a
   Desktop/installed app, and pastes `client_id` + `client_secret` and the
   project's id into uplink's YAML. uplink makes what push notifications
   need in the project itself (§8.1): there is no supported API for
   making the OAuth client or the consent screen, so the console visit
   stays, and enabling an API is a click during it. Each install has its
   own OAuth project; the upstream uplink project has zero ongoing
   relationship with Google. This is what we ship in MVP. While the
   consent screen's publishing status is *Testing*, Google expires refresh
   tokens after 7 days; publishing it (no verification is required for a
   client only its owner uses) avoids re-running `uplink oauth init`
   weekly. README.md walks through the setup.
2. **Bundled (roadmap).** Register one GCP project under the uplink
   maintainer, ship `client_id` + `client_secret` with the binary (Google
   tolerates this for installed apps; the secret isn't truly secret). This
   becomes interesting only when uplink is shared beyond a single
   maintainer install, and requires Google's app-verification flow to
   raise the >100-user cap and remove the "unverified app" warning; as
   `gmail.modify` is a restricted scope, that means a yearly security
   assessment (CASA) too. Push notifications do not carry over: the
   topic must be in the client's project, so every user's notifications
   would be published to the maintainer's, and they cannot be told apart
   by subscription (the address is in the message's data, and Pub/Sub
   filters by attributes only), so delivering them would take a relay
   run by the maintainer, which would learn when everyone's mail
   arrives. A bundled client would rather watch by IMAP IDLE on All
   Mail, as Thunderbird's Google sign-in does, as a signal only (the sync
   stays the API's), at the cost of the full `https://mail.google.com/`
   scope. Out of scope for MVP.

**Decision**: BYO-only for MVP. Document in README how to create the GCP
project. Bundled remains an additive future option — the same YAML
config schema covers both.

### 15.3 M365 app registration

The user brings the Entra ID app registration (§13.3), as they bring
Gmail's OAuth client (§15.2). Many organizations let users consent to
an application's delegated mail permissions; others reserve consent to
administrators, and there the user asks one to grant it. **Decision**:
BYO only; everything about the client (`client_id`, `authority`,
`resource`) is configuration, and nothing but the OAuth
module depends on it.

### 15.4 Refresh-token rotation

Microsoft sometimes rotates refresh tokens on every refresh; sometimes
not. Our token-file persistence must atomically replace the token on
every refresh that returns a new one. **Decision**: write
to `tokens.<id>.<random>.tmp` and `rename(2)` over the canonical file.
Acknowledged design; nothing to spike.

### 15.5 SPA-frame auth: the WS upgrade

**Resolved: session cookies (§13.1)**, which the browser sends with the
upgrade, in place of HTTP authentication, which browsers sent with it
unreliably across reloads.

### 15.6 Matrix sliding-sync vs v2 sync

**Resolved (M7): v2 `/sync`.** Every homeserver has it, and Conduit, the
test homeserver, advertises only the simplified sliding sync that
matrix-sdk's sliding sync is moving away from. v2 sync with a filter
(lazy-loaded members, no presence, receipts only) and uplink's own token
(§9.1) is simple and enough for a single user's rooms. Revisit if
initial sync of a large account proves too slow.

### 15.7 Items I didn't spike

The plan rests on these assumptions, which I did not prototype:

- **matrix-rust-sdk send local-echo with transaction IDs**: I assume the
  pattern of "insert pending row, swap on ACK, broadcast update" maps
  cleanly to the SDK's `send_transactional` or `send_with_txn_id` APIs.
  Worth a 1-hour spike at M7 start.
- **`mail-parser` performance on a 1 GB mailbox**: I assume that parsing
  ~1 M messages on first sync, on a modest CPU, completes in minutes
  not hours. Worth a benchmark if it ever feels slow.
- **`refinery` checksum-vs-migration-set behavior**: I assume `refinery`
  refuses startup if a previously applied migration's body has been
  edited. Worth a 30-min check.
- **Graph delta sync stale-token recovery**: when the delta token
  expires (Microsoft holds them ~7 days minimum, often much longer),
  Graph answers 410 Gone, and uplink lists that folder anew (§8.3),
  checking entries it last saw there but did not list. Tested against
  the emulator, which answers 410 for a token it does not know.

### 15.8 Storage capacity planning

Single user, btrfs, 50 GB target horizon. SQLite WAL on btrfs is fine
*provided* we set `nodatacow` on the DB directory (mandatory; CoW + WAL
fragmentation is pathological). `mail/` and `calendar/` should remain CoW
so reflink copies on snapshot don't double storage. Document this in
README install steps.

### 15.9 Irreversible external actions

**Decision** (revised 2026-11-10): sending is desired state like any other
(§6.6, §6.7), reconciled by the same task and shown in the same outbox
as label, membership and receipt changes. Undoing a send is never
refused: before the send is claimed it takes the mail back; afterwards,
if it went out, it is irreconcilable and the user keeps it sent. A retry
after an unknown outcome is made safe by observing the Message-ID in
Sent, or by sending a draft (Gmail, Graph), which sends once only, not by
refusing to retry. (Before: the outbox held sends only,
label changes were pushed unseen, and undo refused a sent mail.)
A Matrix send that went out is taken back by redacting it (§9.3), though
that is best-effort at most (recipients may already have the plaintext,
and the room shows a deletion): an undo the user asks for is done as
nearly as the provider allows, rather than left irreconcilable. (Before:
only a deletion of its own would redact it.)

### 15.10 Test infrastructure

CI runs exactly `nix flake check`. No separate workflow YAML to drift; the
flake is the source of truth.

**Flake checks (each runs independently and parallel-friendly):**

| Check                  | What it runs                                                  |
|------------------------|---------------------------------------------------------------|
| `backend-test`         | `cargo test --workspace`                                      |
| `backend-lint`         | `cargo clippy --workspace -- -D warnings` + `cargo fmt --check` |
| `protocol-ts`          | `web/src/generated/protocol.ts` matches `uplink-protocol`     |
| `frontend-test`        | `pnpm test` (vitest + jsdom + `@testing-library/preact`)      |
| `frontend-lint`        | `pnpm lint` (eslint: typescript-eslint, hooks rules, jsx-a11y) |
| `frontend-build`       | `tsc` + `vite build` (the SPA the binary embeds)              |
| `integration-gmail`    | NixOS VM test: uplink service + Gmail emulator                |
| `integration-m365`     | NixOS VM test: uplink service + Graph fake                    |
| `e2e`                  | NixOS VM test: the web UI in Chromium (Playwright), keyboard-driven, against uplink + Gmail emulator + Conduit, with every view checked at phone widths for sideways scrolling, spilled, cut or overlapping text, named-grid placement, consistent rows and 24 px targets; screenshots in its output |

**Unit / property tests**

- Rust integration tests use a temporary `$DATA` directory + a fresh
  SQLite DB per test. Fixture helper provisions migrations, master key,
  and a stub `Config`.
- `rstest` for parameterized fixtures.
- Op-trait tests assert apply → inverse → apply round-trips for every
  Op variant.
- The reconciliation model (§6.6) is tested apart from any provider, as
  Dropbox tests its sync planner: a simulated provider that lags behind
  its writes, answers out of order, times out (applying the request or
  not), applies a request late, keeps another value than it accepted,
  and has another client change it; random interleavings of these with
  ops and undos, from a seed, reproducible. After each run, with the
  network quiet, every field must be reconciled or need a decision, and
  the provider must have the desired value of each reconciled one; and,
  unless another client wrote since, the user's last change must have
  won, or need the decision the provider's refusal or not keeping it
  calls for. The reconciler that drives the model is simulated so too,
  itself, over a database: with the process stopping mid-push, and the
  sync either taking turns with pushes or long-polling beside them.

**Integration tests (NixOS VM tests, `pkgs.testers.nixosTest`)**

Each runs the full stack as close to production as possible: uplink as a
systemd service with its real config, TLS and data directory, next to
fakes of the providers, driven over the WebSocket protocol by the test
script (e.g. inject a message on the provider side, watch it arrive,
archive it, check the provider's labels, undo). The service comes from
the flake's NixOS module (`nixosModules.default`, `nix/module.nix`), the
same one a deployment uses. The test script's WebSocket client
(`nix/tests/uplink_ws.py`) stands in for the UI; it uses Python
websockets' asyncio client, since the threaded one reads and writes one
TLS connection from two threads, which OpenSSL does not support (a TLS
1.3 session ticket arriving mid-write silently loses the upgrade
request).

- **Gmail:** [vercel-labs/emulate](https://github.com/vercel-labs/emulate)'s
  Google emulator (`packages.emulate`) — stateful Gmail REST plus Google
  OAuth. Spiked 2026-11-08: raw MIME import/get round-trips byte-exact;
  `modify`, `batchModify`, `send`, `labels`, `history` (all four change
  types) behave; the authorization-code flow (with PKCE) can be driven
  unattended by posting its sign-in form, so the test runs the real
  `uplink oauth init`; errors are Google-shaped.
  Gaps are fixed in emulate itself, never worked around in uplink: we
  build it from a pinned upstream commit plus `nix/emulate/patches/`,
  each patch ready to upstream (code, emulate's own tests, docs). The
  patches are exported from the `uplink` branch of a local clone and go
  upstream once uplink's tests have validated them. So far: `0001` adds
  `users.getProfile` (uplink's starting `historyId`) and a
  `gmail_history_limit` seed option under which `history.list` answers
  404 for a `startHistoryId` older than the retained history, so the
  full-resync fallback is testable; `0002` lets a loopback redirect URI
  match a registered one on any port, as Google does for installed apps
  (RFC 8252 §7.3), so `uplink oauth init` can listen on an ephemeral port;
  `0003` accepts multipart uploads (`multipart/related`: JSON metadata,
  then the message), as uplink sends mail (§8.2); `0007` sends as Gmail
  does, under a Message-ID and a Date of its own, a draft as a new
  message of its thread (the draft then gone), and takes a draft's
  multipart upload as its message; `0011` adds Cloud Pub/Sub, as far as
  Gmail's push notifications go (topics with an IAM policy, pull
  subscriptions whose pull waits for a message, acknowledgement), a watch
  refused unless Gmail may publish to its topic, and each change
  published to it; `0012` aborts a request's signal once its client has
  gone, so that a pull abandoned takes no messages.
  uplink's Google endpoints (auth, token, Gmail and Pub/Sub API bases)
  are configurable, defaulting to Google's.
- **Real accounts.** A fake can diverge from the real service in
  minutiae (error handling especially), so the provider-facing tests are
  written once against endpoints passed in, and also run — manually, now
  and then — against a dedicated real test account on the host (needs
  network and credentials, so not part of `nix flake check`). Tests
  arrange provider-side state through the provider's own API (e.g. Gmail
  `messages.import` to deliver mail), which works in both modes, and
  clean up after themselves. Divergences found this way are fixed in the
  fake (upstream) or in uplink.
- **M365 (Graph):** emulate's Microsoft emulator covered OAuth only, so
  patch `0004` adds Graph mail to it: well-known and user folders
  (`mailFolders`, `childFolders`), per-folder `messages/delta` with
  next and delta links, `@removed` entries and 410 for an unknown delta
  token, messages created from MIME, `$value`, `PATCH`, `move` (ids
  immutable), `DELETE`, and `sendMail` (MIME or JSON) delivering to the
  seeded users; and the v1 `/{tenant}/oauth2/authorize` page, which
  uplink's flow uses (§13.3). Without seeded OAuth clients it accepts
  any client id and redirect URI. The Rust
  tests (`tests/m365_sync.rs`) and `integration-m365` run against it,
  arranging the Microsoft side through Graph as a real account's tests
  would; they do not yet run against a real tenant (§15.12).
  Patch `0005` adds the calendar: `events` (create, get, `PATCH`,
  `DELETE`, of a series' occurrences too, which makes them exceptions or
  cancels them), `instances`, `calendarView` and `calendarView/delta`,
  expanding daily, weekly, absolute monthly and yearly patterns, in UTC
  only. Patch `0006` adds the two-step send (§8.4): drafts created from
  MIME (`POST /me/messages`), sent by id (`POST /me/messages/{id}/send`,
  refused for a message no longer a draft), and a folder's messages
  filtered by `internetMessageId`. Patch `0008` keeps a meeting's
  attendees, HTML body, `showAs` and online meeting (`isOnlineMeeting`
  gives it a `joinUrl`), and takes what Graph sets itself of someone
  else's meeting (`organizer`, `responseStatus`, `isCancelled`), so that
  tests and screenshots can seed one; `0009`, events' reminders;
  `0010`, answers to meeting requests (`accept`, `tentativelyAccept`,
  `decline`, which takes the event off the calendar); `0013`, events'
  `lastModifiedDateTime` (by which lists of every kind order them, §8.7); `0014`, times in
  Windows' and IANA's time zones (CLDR's mapping), series expanded in
  theirs across daylight saving time, relative monthly and yearly
  patterns, `transactionId` (creating an event with one again gives the
  event created), and `cancel`; `0015`, calendar view delta sending a
  series whole, as a test tenant showed Graph's does (§15.12): its master
  and exceptions in full, its occurrences sparse, an occurrence gone left
  out, a series deleted its master `@removed`; `0016`, a write of an
  event answering with the times written, in their zones (as Graph
  does, §15.12).
- **IMAP, POP3, SMTP and JMAP:** Stalwart (single-binary Rust mail
  server, from nixpkgs; IMAP, POP3, SMTP and JMAP), a real server rather
  than a fake. The Rust tests (`tests/imap_sync.rs`, `tests/pop3_sync.rs`,
  `tests/jmap_sync.rs`, the server in `tests/common/stalwart.rs`) start
  one per test
  (`UPLINK_STALWART`), its users in its in-memory directory and its TLS
  by a certificate the test makes and trusts, and play other mail
  clients over IMAP: delivering by `APPEND`, flagging, moving and
  expunging; mail uplink sends goes through its SMTP to the other
  user's Inbox; over JMAP, by `Email/import`, `Email/set` and
  `EmailSubmission`, its JMAP on an HTTPS listener whose URLs
  (`http.url`) name `localhost`. Its folders have special-use attributes
  but no Archive,
  which uplink then makes. XOAUTH2 is tested with emulate's Google as
  the OAuth provider: `uplink oauth init`'s flow runs on the account's
  own `oauth` settings, the browser played on emulate's sign-in form,
  and Stalwart, its directory then OpenID's (`oidc`), checks the access
  token uplink signs in with at emulate's userinfo endpoint, making the
  account as it first signs in. POP3 is reached by STLS, so both ways
  of TLS are tested; mail delivered by SMTP has a `Received` header, as
  on port 25 (which, by default, alone adds one).
- **Matrix:** Conduit (single-binary Rust homeserver, from nixpkgs), a
  real homeserver rather than a fake. The Rust tests start one per test
  (`UPLINK_CONDUIT`, set by the dev shell and the checks; in the build
  sandbox, through libredirect, since Conduit insists on reading
  `/etc/resolv.conf`), register users, and play the other side with a
  second matrix-sdk client. Conduit has no thread subscriptions
  (MSC4306), so following threads (§9.2) is tested against Synapse,
  from nixpkgs too, its experimental `msc4306_enabled` on
  (`tests/synapse.rs`, `UPLINK_SYNAPSE`), started the same way; the
  logic around it also without a homeserver (`tests.rs`, `follows`).
  The `e2e` VM runs Conduit's NixOS service.
  No separate `integration-matrix` VM test: the Rust tests cover the
  sync task against the real thing, and `e2e` the deployment.

**Frontend tests**

- Component and store tests are vitest + jsdom with
  `@testing-library/preact`, against an in-memory fake of the server
  (`web/src/test/server.ts`) that, like the real one, delivers an op's
  log entry before its response. Tests find elements by role and
  accessible name, as a user would, not by component structure.
- The `e2e` check drives the real UI in Chromium (Playwright, browsers
  from `playwright-driver.browsers`) against the real server in a VM,
  with the keyboard, and saves screenshots.

### 15.11 M365 push mechanism is a moving target

M365 push is IDLE on the Inbox at Exchange Online's IMAP, waking the
Graph sync (§8.3); real Outlook gets push via MAPI HangingNotification,
which is not offered to others. What was weighed (2026-11-14):

- EWS Streaming Notifications (a long-poll over HTTPS, so no public
  endpoint): the earlier plan, but Exchange Online blocks EWS from
  2026-10-01, in phases, and removes it on 2027-04-01. Off the table.
- Graph change notifications: delivered to a publicly reachable HTTPS
  webhook, or to an Azure Event Hub or Event Grid the user would have to
  pay for and set up; incompatible with the "self-hosted on your laptop"
  baseline. Off the table.
- IMAP IDLE: works with the delegated permission and the sign-in uplink
  already has; tells of the Inbox only (Exchange has no NOTIFY), so
  other folders are polled. Chosen.
- Manual refresh UI. Off the table on principle — the user must never
  see a "refresh" button.

**Risk horizon**: Microsoft may yet switch off IMAP, or OAuth for it,
in Exchange Online, as it did basic authentication, and has not shipped
a Graph-native stream a client can hold. Then M365 push reverts to
polling: the polling code path stays for exactly this reason, and is
what a tenant with IMAP off gets today.

---

### 15.12 Not yet verified against the real services

The M365 side is verified against the emulator (§15.10), and against a
real tenant only as far as the sign-in (§13.3: the authorize URL with
PKCE and the loopback redirect, which Entra ID matches to the
registered `http://127.0.0.1` whatever its port, the code's redemption,
the registration's permissions), a first sync of mail folders and
messages, and the Inbox's watch by IMAP IDLE (§8.3). (The `nativeclient` redirect, before, showed the code for
about a second, warning of phishing, and then replaced its page with
"This is not the right page".) Open until it runs against a real
tenant: the
immutable-id `Prefer` header
together with `odata.maxpagesize`, `$select` on delta queries, whether
Graph's real delta pages report a move as a removal from one folder and
an addition to another (as the emulator does) and flags, importance and
category changes as updates, a draft created from MIME keeping our
Message-ID and its immutable id when sent, what Exchange does with a
From of another address (§8.4), what `send` answers for a
draft already sent or being sent, and the
throttling of polling every folder every 30 s; for the calendar, that
calendar view delta expands series and reports exceptions and cancelled
occurrences as the emulator does, and how long its delta links last. What a test tenant showed (2026-11-14) of calendar view
delta, with a weekly series and probes that tag what they make and
delete it after: a series is sent whole whenever any of it changes,
the series itself, one occurrence of it, or one deleted (its master,
42 fields, and exceptions in full, occurrences with only `id`, `type`,
`start`, `end` and `seriesMasterId`); its master is sent though the
series began before the window; an occurrence deleted is just left out
of the series sent again, with no `@removed` (none came in a further
round either); a series deleted has its master alone `@removed`; and
`/instances` gives every occurrence its master's `lastModifiedDateTime`,
an exception its own (the master's moving with it). The emulator does
as much (patches `0013`, `0015`). uplink's calendar, run against the
tenant (creating a timed event, an all-day one and a weekly series,
editing the event, an occurrence and the series, deleting an
occurrence, undoing that and deleting all), had Graph as it asked,
once a write was read back: Graph gives UTC times (all-day events'
included) as `outlook.timezone="UTC"` asks only in reads, answering a
POST or PATCH with the times written in the zones they were given in
(patch `0016`). A POST retried with its `transactionId` made no second
event. An event created outside the window is `@removed` by the next
delta, and so off uplink's calendar though at the provider. Not run
there: attendees, cancelling, answering (the tenant has one user), and
Teams meetings (its calendar's `allowedOnlineMeetingProviders` is
empty, and Graph then ignores `isOnlineMeeting` without an error). The provider tests are written against endpoints passed in,
so pointing them at a real account is meant to be a configuration step;
unlike Gmail's, they have no switch for one yet.

`UPLINK_TEST_GMAIL_CONFIG` is to run the Gmail tests against a real
account, authorized by hand (Google refuses automated sign-in); it has
never been run, so whether the tests pass, or even work, there is open.
A real account
showed (2026-11-11) that Gmail replaces the Message-ID and Date of mail
it sends, which emulate now does too (§8.2); that a draft sent is a new message, the draft then
404 to sending again, is from others' reports against the real API,
emulated likewise, but not yet seen on a real account. Push notifications
(§8.1) are emulated after Google's documentation; open until they run
against the real services: that the `pubsub` scope suffices for making
the topic, its policy and the subscription in the user's own project,
how long a pull waits for a message, how soon Gmail publishes a change,
and what becomes of an account's watch when another `watch` for the same
user is made from the same project (two uplinks syncing one account).

## 16. UI shell

This section pins the load-bearing UI decisions that the data model
depends on. Detailed view-by-view design happens during the relevant
implementation milestone; this section captures only what the protocol
and stores must know to support.

### 16.1 Layout

Gmail-style two-column shell, with the right column swapping content
based on selection:

```
┌─────────────────┬──────────────────────────────────────────┐
│ Nav tree        │ Content pane                             │
│                 │                                          │
│ ▾ Mail          │  (exactly one of:                        │
│   • Inbox       │    - home / dashboard                    │
│   • Sent        │    - thread list                         │
│   • Drafts      │    - thread view                         │
│   ▾ Labels      │    - compose                             │
│     • work      │    - matrix room timeline                │
│     • personal  │    - matrix space view                   │
│ ▾ Chat          │    - calendar view                       │
│   ▾ #space      │    - todo list view                      │
│     • #room     │  )                                       │
│   • DMs         │                                          │
│ ▾ Calendar      │                                          │
│ ▾ Tasks         │                                          │
└─────────────────┴──────────────────────────────────────────┘
```

Unified nav tree: mail folders/labels, Matrix spaces+rooms (using Matrix
space hierarchy directly), calendars, and the tasks root all live in one
tree. Each top-level subtree is collapsible.

As built: Drafts, Outbox, History, To-dos and Calendar at the top; then
a subtree per mail account and per Matrix account, each folded by its
header (folded, it counts what is unread in it: the Inbox's
conversations, the rooms' messages). An account's labels nest by `/`,
as Gmail's and Microsoft 365's folder paths do, under parents that need
not be labels themselves, each foldable. What is folded is kept in the
browser (`localStorage`): it is the view's, not the mailbox's. A Matrix
account's rooms nest in its spaces (§9.5), each foldable; folded, a
space counts what is unread in its rooms.

The header's end has the account menu: the browsers signed in, and logging
out, here or everywhere, which asks first (§13.1).

Narrow (under 720 px wide, as a phone), the nav is a drawer, opened from
a menu button in the header and closed by going anywhere; message rows
are a phone app's: the sender and date, the subject, the snippet, and
the labels, with the star and paperclip at the right.

### 16.2 Route taxonomy

Routes drive which content view is active. The nav tree is always
visible. Routes (handled by `preact-iso`):

| Route                                  | Content pane                           |
|----------------------------------------|----------------------------------------|
| `/`                                    | Home / dashboard                       |
| `/mail/:account/:label`                | Conversation list (of a label, by provider id, e.g. `INBOX`) |
| `/mail/:account/:label/:entry`         | The entry's conversation               |
| `/all/:account`, `/all/:account/:entry` | All Mail, and a conversation in it     |
| `/search/:terms`                       | Search results                         |
| `/search/:terms/:entry`                | A conversation, within the results     |
| `/help/search`                         | The query language, with examples (§8.7) |
| `/message/:message`                    | A message's conversation (from a to-do) |
| `/compose/:draft`                      | Compose (new or continued draft)       |
| `/drafts`                              | Drafts                                 |
| `/rooms/:room`                         | Room timeline (uplink's room id)       |
| `/rooms/:room/search/:words`           | The timeline, and its messages searched (§12.11) |
| `/rooms/:room/at/:event`               | The timeline, at one of its messages, its line focused (§11.2) |
| `/rooms/:room/threads/:root`           | The timeline, a thread open beside it, at its box (§7.6) |
| `/matrix/:account/space/:space`        | Space overview (deferred)              |
| `/calendar/:view/:date`                | Calendar, `week` or `agenda` (§10.2)   |
| `/todos`                               | Todo list                              |
| `/history`                             | What is not yet at the providers (§6.6), then the user's ops, with Undo (§6.3) |

### 16.3 Nav tree as a WS query

The nav tree is a single subscription on the WS protocol, distinct from
content-pane subscriptions. Nothing folder-specific in the wire shape —
the tree is just one query result, the active content pane is another.
The server pushes `NavTreeDelta` events when accounts come online,
folders change, Matrix spaces are joined/left, etc. No specialness in
the protocol for the nav tree.

### 16.4 Keyboard shortcuts

Hardcoded Gmail-derived bindings for MVP. No user-configurable keymap;
preset support is deferred to roadmap. The bindings are the same on
every platform but for their modifiers: Cmd for Ctrl on macOS
(tinykeys' `$mod`), and `Ctrl+Option` for `Alt+Shift` (§12.5); the help
shows those of the platform. The source of truth is `web/src/keymap.ts`. `tinykeys` is the
implementation library.

### 16.5 Why nav tree + content pane is the right cut for this protocol

The two-pane split (rather than three-pane Gmail with separate thread-
list and reading-pane columns) keeps the WS protocol simple: at any
moment a client has exactly two active queries (nav tree + content), and
the server's delta semantics need to deal with only those two. Thread-
list ↔ thread-view transitions are route changes that swap the content
subscription. A future power-user "open thread in side panel" feature
would add a third subscription — out of scope for MVP.

---

## Appendix A — Crate dependency summary

| Crate                     | Use                                                        |
|---------------------------|------------------------------------------------------------|
| `axum` 0.7                | HTTP + WS server                                           |
| `tokio` (full)            | Runtime                                                    |
| `tower`/`tower-http`      | Middleware (sessions, tracing, static files)               |
| `rustls` + `tokio-rustls` | TLS, with `Arc<ServerConfig>` hot-swap                     |
| `rusqlite`                | SQLite                                                     |
| `refinery`                | Migrations                                                 |
| `serde`/`serde_json`      | Serde                                                      |
| `ts-rs`                   | Rust → TypeScript type codegen                             |
| `mail-parser`             | RFC 5322 + MIME parsing                                    |
| `mail-builder`            | Outbound MIME assembly                                     |
| `ammonia`                 | Server-side HTML sanitizer                                 |
| `reqwest`                 | HTTPS, including the OAuth token requests                  |
| `clap`                    | CLI (`init`, `serve`, `oauth init`, `matrix pair`, …)      |
| `matrix-sdk`              | Matrix client with E2EE                                    |
| `notify`                  | inotify config reload                                      |
| `chacha20poly1305`        | OAuth token sealing                                        |
| `bcrypt`                  | Login password verification                                |
| `rand`                    | Session tokens and sealing nonces                          |
| `ulid`                    | ULID for draft ids                                         |
| `tracing`+`tracing-subscriber` | Structured logging                                    |
| `anyhow`/`thiserror`      | Errors                                                     |
| `rstest`                  | Parameterized tests                                        |

| Web pkg                   | Use                                                        |
|---------------------------|------------------------------------------------------------|
| `preact` + `@preact/signals` | UI + state                                              |
| `preact-iso`              | Router                                                     |
| `@preact/preset-vite`     | Vite plugin                                                |
| `typescript`              | TS                                                         |
| `tinykeys`                | Keyboard shortcuts                                         |
| `@tanstack/react-virtual` | List virtualization                                        |
| `@tiptap/core` + `@tiptap/starter-kit` | WYSIWYG compose (lazy-loaded)             |
| `@tiptap/extension-link` | Link editing and automatic linking                         |
| `vitest` + `@testing-library/preact` | Tests                                           |

---

## Appendix B — Code review checklist

For every PR:

- [ ] New mutating code paths go through the `tx_log` dispatcher.
- [ ] New ops have an inverse, an `apply` that is atomic, and a `describe`.
- [ ] Mass ops produce *one* tx_log entry, not N.
- [ ] No `.eml` file is mutated or deleted by the application.
- [ ] No defensive `if account is None` / `if message is None` branches
  protecting against impossible states. Fail-fast at the boundary instead.
- [ ] No new state stores. If you're tempted, ask why.
- [ ] WebSocket events carry a cursor.
- [ ] Wire-type changes are made in `uplink-protocol` and the generated
  `protocol.ts` is checked in.
- [ ] `cargo fmt`, `cargo clippy -- -D warnings`, `pnpm typecheck`.
- [ ] New behavior is testable; new tests assert observable outcomes,
  not implementation.

---

*End of document.*
