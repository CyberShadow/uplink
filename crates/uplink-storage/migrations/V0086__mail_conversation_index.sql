-- Each conversation's labels, in FTS5 indexes, so that a list finds the
-- conversations with all of its labels newest first, however many of
-- the mailbox's have each (SPEC §8.7): FTS5 intersects their lists of
-- rows, and reads them by rowid either way, as far as a page.
--
-- A row is a conversation (an entry's thread, or the entry alone) as a
-- scope has it: its entries in it, their labels (desired) its tokens,
-- `l<id>`, with `a<hex of its account>` and `all`; its rowid, its newest
-- entry's, as lists order them (`received_at` by the second, then the
-- entry): `received_at / 1000 * 2^30 + id`. Of the normal scope
-- (`mail_conversation_kept`: its entries in neither Trash nor Spam), of
-- `in:anywhere` (`mail_conversation_anywhere`: all), and of Trash and of
-- Spam (`mail_conversation_trash`, `mail_conversation_spam`: those with
-- its account's label). The tokens are of the labels some entry has, not
-- all of them one: a list checks its whole condition, of each entry, of
-- the rows they find.

CREATE VIRTUAL TABLE mail_conversation_kept USING fts5(
  tokens, content = '', contentless_delete = 1, detail = none);
CREATE VIRTUAL TABLE mail_conversation_anywhere USING fts5(
  tokens, content = '', contentless_delete = 1, detail = none);
CREATE VIRTUAL TABLE mail_conversation_trash USING fts5(
  tokens, content = '', contentless_delete = 1, detail = none);
CREATE VIRTUAL TABLE mail_conversation_spam USING fts5(
  tokens, content = '', contentless_delete = 1, detail = none);

-- The rows, by index (`kind`: 'kept', 'anywhere', 'TRASH', 'SPAM'), a
-- conversation's at most one in each, with their tokens (each followed
-- by a space, as is a space before the first): what the indexes hold,
-- kept by changing these. Of a list of Trash and Spam both, which of a
-- conversation's rows is its newest.
CREATE TABLE mail_conversation_row (
  account_id   TEXT NOT NULL,
  conversation TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN ('kept', 'anywhere', 'TRASH', 'SPAM')),
  key          INTEGER NOT NULL,
  tokens       TEXT NOT NULL,
  PRIMARY KEY (account_id, conversation, kind),
  UNIQUE (kind, key)
) WITHOUT ROWID;

-- The indexes as the rows are.
CREATE TRIGGER mail_conversation_row_added AFTER INSERT ON mail_conversation_row BEGIN
  INSERT INTO mail_conversation_kept (rowid, tokens)
  SELECT NEW.key, NEW.tokens WHERE NEW.kind = 'kept';
  INSERT INTO mail_conversation_anywhere (rowid, tokens)
  SELECT NEW.key, NEW.tokens WHERE NEW.kind = 'anywhere';
  INSERT INTO mail_conversation_trash (rowid, tokens)
  SELECT NEW.key, NEW.tokens WHERE NEW.kind = 'TRASH';
  INSERT INTO mail_conversation_spam (rowid, tokens)
  SELECT NEW.key, NEW.tokens WHERE NEW.kind = 'SPAM';
END;
CREATE TRIGGER mail_conversation_row_removed AFTER DELETE ON mail_conversation_row BEGIN
  DELETE FROM mail_conversation_kept WHERE OLD.kind = 'kept' AND rowid = OLD.key;
  DELETE FROM mail_conversation_anywhere WHERE OLD.kind = 'anywhere' AND rowid = OLD.key;
  DELETE FROM mail_conversation_trash WHERE OLD.kind = 'TRASH' AND rowid = OLD.key;
  DELETE FROM mail_conversation_spam WHERE OLD.kind = 'SPAM' AND rowid = OLD.key;
END;
CREATE TRIGGER mail_conversation_row_changed AFTER UPDATE ON mail_conversation_row BEGIN
  DELETE FROM mail_conversation_kept WHERE OLD.kind = 'kept' AND rowid = OLD.key;
  DELETE FROM mail_conversation_anywhere WHERE OLD.kind = 'anywhere' AND rowid = OLD.key;
  DELETE FROM mail_conversation_trash WHERE OLD.kind = 'TRASH' AND rowid = OLD.key;
  DELETE FROM mail_conversation_spam WHERE OLD.kind = 'SPAM' AND rowid = OLD.key;
  INSERT INTO mail_conversation_kept (rowid, tokens)
  SELECT NEW.key, NEW.tokens WHERE NEW.kind = 'kept';
  INSERT INTO mail_conversation_anywhere (rowid, tokens)
  SELECT NEW.key, NEW.tokens WHERE NEW.kind = 'anywhere';
  INSERT INTO mail_conversation_trash (rowid, tokens)
  SELECT NEW.key, NEW.tokens WHERE NEW.kind = 'TRASH';
  INSERT INTO mail_conversation_spam (rowid, tokens)
  SELECT NEW.key, NEW.tokens WHERE NEW.kind = 'SPAM';
END;

-- What is added only adds: an entry, its newest key; a label not Trash
-- or Spam, its token. So mail synced costs a row's change, not a look
-- through its conversation. Anything else (an entry, or a label of it,
-- taken away; an entry's thread or time changed; Trash or Spam, which
-- take it from the kept) indexes its conversation again.

-- Conversations to index again: an entry's thread, or (of none) the
-- entry alone. Inserting one does it (and removes it).
CREATE TABLE mail_conversation_reindex (
  account_id TEXT NOT NULL,
  thread_id  TEXT,
  entry      INTEGER NOT NULL
);

-- A conversation's entries as it is indexed, by the index of each:
-- scratch, empty between statements.
CREATE TABLE mail_conversation_member (
  entry       INTEGER NOT NULL,
  received_at INTEGER NOT NULL,
  kind        TEXT NOT NULL
);

-- Of the conversation being indexed, the labels of its entries in each
-- index, as tokens.
CREATE VIEW mail_conversation_member_labels AS
SELECT m.kind, group_concat(DISTINCT 'l' || el.label) AS labels
FROM mail_conversation_member m JOIN entry_label el ON el.entry = m.entry AND el.desired
GROUP BY m.kind;

CREATE TRIGGER reindex_conversation AFTER INSERT ON mail_conversation_reindex BEGIN
  DELETE FROM mail_conversation_row
  WHERE account_id = NEW.account_id
    AND conversation = coalesce(NEW.thread_id, '#' || NEW.entry);

  -- Its entries, anywhere; those in neither Trash nor Spam; and those in
  -- each.
  INSERT INTO mail_conversation_member (entry, received_at, kind)
  SELECT id, received_at, 'anywhere' FROM mail_entry
  WHERE account_id = NEW.account_id AND thread_id = NEW.thread_id
  UNION ALL
  SELECT id, received_at, 'anywhere' FROM mail_entry
  WHERE NEW.thread_id IS NULL AND id = NEW.entry AND thread_id IS NULL;
  INSERT INTO mail_conversation_member (entry, received_at, kind)
  SELECT m.entry, m.received_at, 'kept' FROM mail_conversation_member m
  WHERE NOT EXISTS (SELECT 1 FROM entry_label el JOIN label l ON l.id = el.label
                    WHERE el.entry = m.entry AND el.desired
                      AND l.external_id IN ('TRASH', 'SPAM'));
  INSERT INTO mail_conversation_member (entry, received_at, kind)
  SELECT m.entry, m.received_at, l.external_id FROM mail_conversation_member m
  JOIN entry_label el ON el.entry = m.entry AND el.desired
  JOIN label l ON l.id = el.label
  WHERE m.kind = 'anywhere' AND l.external_id IN ('TRASH', 'SPAM');

  INSERT INTO mail_conversation_row (account_id, conversation, kind, key, tokens)
  SELECT NEW.account_id, coalesce(NEW.thread_id, '#' || NEW.entry), k.kind, k.key,
         ' all a' || hex(NEW.account_id) || ' '
           || coalesce(replace(t.labels, ',', ' ') || ' ', '')
  FROM (SELECT kind, max(received_at / 1000 * 1073741824 + entry) AS key
        FROM mail_conversation_member GROUP BY kind) k
  LEFT JOIN mail_conversation_member_labels t ON t.kind = k.kind;

  DELETE FROM mail_conversation_member;
  DELETE FROM mail_conversation_reindex WHERE rowid = NEW.rowid;
END;

-- An entry, as it comes: of no label yet, so of the kept and anywhere.
-- The key holds the entry in 30 bits, the second in the rest.
CREATE TRIGGER mail_entry_indexed AFTER INSERT ON mail_entry BEGIN
  SELECT RAISE(ABORT, 'an entry beyond what the conversation index keys')
  WHERE NEW.id >= 1073741824 OR abs(NEW.received_at / 1000) >= 8589934592;
  INSERT INTO mail_conversation_row (account_id, conversation, kind, key, tokens)
  SELECT NEW.account_id, coalesce(NEW.thread_id, '#' || NEW.id), kind.value,
         NEW.received_at / 1000 * 1073741824 + NEW.id, ' all a' || hex(NEW.account_id) || ' '
  FROM json_each('["kept", "anywhere"]') kind WHERE 1
  ON CONFLICT (account_id, conversation, kind) DO UPDATE SET key = excluded.key
  WHERE excluded.key > key;
END;

-- A label, as it is added to an entry: Trash or Spam index its
-- conversation again; another, its token, to its rows of the indexes the
-- entry is in.
CREATE TABLE mail_conversation_labelled (
  entry INTEGER NOT NULL,
  label INTEGER NOT NULL
);
CREATE TRIGGER mail_conversation_label_added AFTER INSERT ON mail_conversation_labelled BEGIN
  INSERT INTO mail_conversation_reindex
  SELECT e.account_id, e.thread_id, e.id FROM mail_entry e JOIN label l ON l.id = NEW.label
  WHERE e.id = NEW.entry AND l.external_id IN ('TRASH', 'SPAM');
  UPDATE mail_conversation_row SET tokens = tokens || 'l' || NEW.label || ' '
  WHERE account_id = (SELECT account_id FROM mail_entry WHERE id = NEW.entry)
    AND conversation = (SELECT coalesce(thread_id, '#' || id) FROM mail_entry
                        WHERE id = NEW.entry)
    AND instr(tokens, ' l' || NEW.label || ' ') = 0
    AND (SELECT external_id FROM label WHERE id = NEW.label) NOT IN ('TRASH', 'SPAM')
    AND CASE kind
          WHEN 'anywhere' THEN 1
          -- In neither Trash nor Spam, or in this one.
          WHEN 'kept' THEN NOT EXISTS (
            SELECT 1 FROM entry_label el JOIN label l ON l.id = el.label
            WHERE el.entry = NEW.entry AND el.desired AND l.external_id IN ('TRASH', 'SPAM'))
          ELSE EXISTS (
            SELECT 1 FROM entry_label el JOIN label l ON l.id = el.label
            WHERE el.entry = NEW.entry AND el.desired
              AND l.external_id = mail_conversation_row.kind)
        END;
  DELETE FROM mail_conversation_labelled WHERE rowid = NEW.rowid;
END;

-- What changes a conversation's rows: its entries, their labels, and
-- their times. (A label's removal removes its entries' rows, which
-- index them again.)
CREATE TRIGGER mail_entry_unindexed AFTER DELETE ON mail_entry BEGIN
  INSERT INTO mail_conversation_reindex VALUES (OLD.account_id, OLD.thread_id, OLD.id);
END;
CREATE TRIGGER mail_entry_reindexed AFTER UPDATE OF thread_id, received_at ON mail_entry
WHEN OLD.thread_id IS NOT NEW.thread_id OR OLD.received_at != NEW.received_at BEGIN
  INSERT INTO mail_conversation_reindex VALUES (OLD.account_id, OLD.thread_id, OLD.id);
  INSERT INTO mail_conversation_reindex
  SELECT NEW.account_id, NEW.thread_id, NEW.id
  WHERE OLD.thread_id IS NOT NEW.thread_id;
END;
CREATE TRIGGER entry_label_indexed AFTER INSERT ON entry_label WHEN NEW.desired BEGIN
  INSERT INTO mail_conversation_labelled VALUES (NEW.entry, NEW.label);
END;
CREATE TRIGGER entry_label_reindexed AFTER UPDATE OF desired ON entry_label
WHEN OLD.desired IS NOT NEW.desired BEGIN
  INSERT INTO mail_conversation_labelled SELECT NEW.entry, NEW.label WHERE NEW.desired;
  INSERT INTO mail_conversation_reindex
  SELECT account_id, thread_id, id FROM mail_entry WHERE id = NEW.entry AND NOT NEW.desired;
END;
CREATE TRIGGER entry_label_unindexed AFTER DELETE ON entry_label WHEN OLD.desired BEGIN
  INSERT INTO mail_conversation_reindex
  SELECT account_id, thread_id, id FROM mail_entry WHERE id = OLD.entry;
END;

-- The mailboxes as they are: each conversation once.
INSERT INTO mail_conversation_reindex
SELECT account_id, thread_id, min(id) FROM mail_entry
WHERE thread_id IS NOT NULL GROUP BY account_id, thread_id
UNION ALL
SELECT account_id, NULL, id FROM mail_entry WHERE thread_id IS NULL;
