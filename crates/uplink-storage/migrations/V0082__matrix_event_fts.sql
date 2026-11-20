-- Room messages are searched by a full-text index, as mail is (SPEC
-- §8.7): matching their text with `LIKE` read every message stored.

-- An event's text, as its words are searched: an edit's, its new text;
-- any other's, its body; of one redacted, none.
CREATE VIEW matrix_event_text AS
SELECT id,
       CASE WHEN rel_type = 'm.replace'
            THEN json_extract(raw_json, '$.content."m.new_content".body')
            ELSE body END AS text
FROM matrix_event
WHERE NOT redacted;

-- One row per event with text (rowid = matrix_event.id). Contentless: the
-- text is the event's; only which events have the words is kept.
-- Tokenized, and short prefixes indexed, as mail's (V0009).
CREATE VIRTUAL TABLE matrix_event_fts USING fts5(
  text,
  content = '',
  contentless_delete = 1,
  tokenize = 'unicode61 remove_diacritics 2',
  prefix = '1 2 3'
);

-- Kept as events change, whatever writes: stored, decrypted late, or
-- redacted.
CREATE TRIGGER matrix_event_fts_insert AFTER INSERT ON matrix_event BEGIN
  INSERT INTO matrix_event_fts (rowid, text)
    SELECT id, text FROM matrix_event_text WHERE id = new.id AND text IS NOT NULL;
END;

CREATE TRIGGER matrix_event_fts_update
AFTER UPDATE OF body, raw_json, rel_type, redacted ON matrix_event BEGIN
  DELETE FROM matrix_event_fts WHERE rowid = old.id;
  INSERT INTO matrix_event_fts (rowid, text)
    SELECT id, text FROM matrix_event_text WHERE id = new.id AND text IS NOT NULL;
END;

CREATE TRIGGER matrix_event_fts_delete AFTER DELETE ON matrix_event BEGIN
  DELETE FROM matrix_event_fts WHERE rowid = old.id;
END;

INSERT INTO matrix_event_fts (rowid, text)
  SELECT id, text FROM matrix_event_text WHERE text IS NOT NULL;
