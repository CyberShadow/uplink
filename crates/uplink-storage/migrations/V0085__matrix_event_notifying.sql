-- Of a room, its messages that notify after a marker, which a room's
-- count of them and `is:notifying` find: by these, few, not by every
-- event after the marker (of a busy room not read, most of its history).
CREATE INDEX matrix_event_notifying ON matrix_event(room, pos) WHERE notify;
