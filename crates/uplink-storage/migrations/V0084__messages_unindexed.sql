-- The messages whose attachments are not yet indexed (of those stored
-- before V0014), which startup indexes, found by their own index: once
-- indexed, there are none, and startup does not scan every message to
-- find so.
CREATE INDEX message_attachments_unindexed ON message(id) WHERE has_attachments IS NULL;
