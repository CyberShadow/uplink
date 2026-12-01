-- Browser sessions (SPEC §13.1): one per login, until the password
-- changes, or idle too long.
CREATE TABLE session (
  -- Never another's again: a WebSocket asks after its session by it.
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  token_hash    BLOB NOT NULL UNIQUE,  -- SHA-256 of the cookie's token
  credential    BLOB NOT NULL,         -- SHA-256 of the server.password_bcrypt it logged in against
  created_at    INTEGER NOT NULL,      -- ms since the epoch, as the wire's timestamps
  last_seen_at  INTEGER NOT NULL,      -- ms; touched at most hourly
  user_agent    TEXT NOT NULL,
  address       TEXT NOT NULL          -- the peer at login (a proxy's, behind one)
);
