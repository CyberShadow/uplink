-- Of a room, its messages not redacted, by position: its latest one in
-- the main timeline, its preview (SPEC §9.5), found without walking the
-- redactions and redacted messages after it, of a room cleared of them
-- tens of thousands. Of just what that asks (`redacted = 0`, where
-- other queries say `NOT redacted`), so that no other query takes it for
-- its own: not one finding few messages by a sparser index, or by their
-- times.
CREATE INDEX matrix_event_previews ON matrix_event(room, pos)
  WHERE type IN ('m.room.message', 'm.room.encrypted') AND redacted = 0;
