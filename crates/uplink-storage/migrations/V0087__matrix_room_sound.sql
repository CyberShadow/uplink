-- Element's notification sound for a room, from notificationSound.url
-- (mxc://) in im.vector.web.settings room account data. It plays for the
-- room's interrupting notifications (SPEC §9.5, §12.16).

ALTER TABLE matrix_room ADD COLUMN sound TEXT;

-- Sync afresh to read sounds already set on rooms.
UPDATE account SET sync_state = NULL WHERE kind = 'matrix';
