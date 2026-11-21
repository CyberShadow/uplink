-- Room messages are searched by their sender (`from:`, SPEC §8.7) by the
-- senders whose id or name has the text, and of those, their messages by
-- an index: matching each message's with `LIKE` read every message stored.

-- Every sender of an event stored, by each name it was stored with ('' of
-- none): tens of thousands, of millions of messages. Kept as events are
-- stored or named, whatever writes; not as they are deleted, so that some
-- may have no event left, of which no message is found.
CREATE TABLE matrix_sender (
  sender TEXT NOT NULL,
  name   TEXT NOT NULL,
  PRIMARY KEY (sender, name)
) WITHOUT ROWID;

CREATE TRIGGER matrix_sender_insert AFTER INSERT ON matrix_event BEGIN
  INSERT OR IGNORE INTO matrix_sender (sender, name)
    VALUES (new.sender, coalesce(new.sender_name, ''));
END;

CREATE TRIGGER matrix_sender_update AFTER UPDATE OF sender, sender_name ON matrix_event BEGIN
  INSERT OR IGNORE INTO matrix_sender (sender, name)
    VALUES (new.sender, coalesce(new.sender_name, ''));
END;

INSERT OR IGNORE INTO matrix_sender (sender, name)
  SELECT sender, coalesce(sender_name, '') FROM matrix_event;

-- Of a sender, its messages, room by room. The sender first, so that no
-- query of a room's messages takes it for its own.
CREATE INDEX matrix_event_messages_of_sender ON matrix_event(sender, room)
  WHERE type IN ('m.room.message', 'm.room.encrypted');
