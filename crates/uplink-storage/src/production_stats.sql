-- The planner's statistics of a database in use (sqlite_stat1, as
-- `PRAGMA optimize` gathers them), its rows rounded: what the scan guard
-- (`uplink_storage::guard`) plans statements by, so that it plans them as
-- they would be planned in use, not as of a test's few rows. Of
-- uplink's own database, 2026-11-21; again, as tables grow or indexes
-- are added, by:
--   sqlite3 -readonly <data_dir>/db/uplink.sqlite \
--     "SELECT tbl, idx, stat FROM sqlite_stat1 ORDER BY tbl, idx" \
--   | python3 crates/uplink-storage/production_stats.py
INSERT INTO sqlite_stat1 VALUES ('account', 'sqlite_autoindex_account_1', '3 1');
INSERT INTO sqlite_stat1 VALUES ('counted_label', 'counted_label', '1300000 2 1');
INSERT INTO sqlite_stat1 VALUES ('counted_label', 'counted_label_by_label', '1300000 501');
INSERT INTO sqlite_stat1 VALUES ('draft', 'sqlite_autoindex_draft_1', '1 1');
INSERT INTO sqlite_stat1 VALUES ('entry_label', 'entry_label_by_label', '1300000 1001 1');
INSERT INTO sqlite_stat1 VALUES ('entry_label', 'entry_label_reconciling', '0 0');
INSERT INTO sqlite_stat1 VALUES ('entry_label', 'sqlite_autoindex_entry_label_1', '1300000 2 1');
INSERT INTO sqlite_stat1 VALUES ('image_rule', 'image_rule', '3 3 1');
INSERT INTO sqlite_stat1 VALUES ('label', 'sqlite_autoindex_label_1', '26 26 1');
INSERT INTO sqlite_stat1 VALUES ('label_conversation', 'label_conversation', '530000 501 1');
INSERT INTO sqlite_stat1 VALUES ('mail_conversation_row', 'mail_conversation_row', '440000 439200 3 1');
INSERT INTO sqlite_stat1 VALUES ('mail_conversation_row', 'sqlite_autoindex_mail_conversation_row_2', '440000 109800 1');
INSERT INTO sqlite_stat1 VALUES ('mail_entry', 'mail_entry_by_account_received', '540000 1001 1 1');
INSERT INTO sqlite_stat1 VALUES ('mail_entry', 'mail_entry_by_message', '540000 1');
INSERT INTO sqlite_stat1 VALUES ('mail_entry', 'mail_entry_by_received', '540000 1 1');
INSERT INTO sqlite_stat1 VALUES ('mail_entry', 'mail_entry_by_thread', '540000 1001 3 1 1');
INSERT INTO sqlite_stat1 VALUES ('mail_entry', 'sqlite_autoindex_mail_entry_1', '540000 1001 1');
INSERT INTO sqlite_stat1 VALUES ('mail_send', 'mail_send_due', '0 0 0');
INSERT INTO sqlite_stat1 VALUES ('mail_send', 'mail_send_unreconciled', '0 0');
INSERT INTO sqlite_stat1 VALUES ('mail_send', 'sqlite_autoindex_mail_send_1', '4 1');
INSERT INTO sqlite_stat1 VALUES ('matrix_draft', 'matrix_draft_box', '1 1 1');
INSERT INTO sqlite_stat1 VALUES ('matrix_event', 'matrix_event_by_pos', '7100000 38 1');
INSERT INTO sqlite_stat1 VALUES ('matrix_event', 'matrix_event_by_room', '7100000 38 1');
INSERT INTO sqlite_stat1 VALUES ('matrix_event', 'matrix_event_by_ts', '7100000 38 1');
INSERT INTO sqlite_stat1 VALUES ('matrix_event', 'matrix_event_highlights', '60 12 1');
INSERT INTO sqlite_stat1 VALUES ('matrix_event', 'matrix_event_member_names', '2100000 24 4 1');
INSERT INTO sqlite_stat1 VALUES ('matrix_event', 'matrix_event_messages_by_sender', '3800000 36 8 1');
INSERT INTO sqlite_stat1 VALUES ('matrix_event', 'matrix_event_redactions', '64000 14 1');
INSERT INTO sqlite_stat1 VALUES ('matrix_event', 'matrix_event_relations', '42000 46 2');
INSERT INTO sqlite_stat1 VALUES ('matrix_event', 'matrix_event_replies', '25000 46 2');
INSERT INTO sqlite_stat1 VALUES ('matrix_event', 'matrix_event_thread_by_sender', '4900 167 9 4 1');
INSERT INTO sqlite_stat1 VALUES ('matrix_event', 'matrix_event_undecryptable', '120 16');
INSERT INTO sqlite_stat1 VALUES ('matrix_event', 'matrix_event_unnamed', '77000 501 2 1');
INSERT INTO sqlite_stat1 VALUES ('matrix_event', 'sqlite_autoindex_matrix_event_1', '7100000 38 1');
INSERT INTO sqlite_stat1 VALUES ('matrix_event_fts_config', 'matrix_event_fts_config', '1 1');
INSERT INTO sqlite_stat1 VALUES ('matrix_event_fts_idx', 'matrix_event_fts_idx', '47000 667 1');
INSERT INTO sqlite_stat1 VALUES ('matrix_gap', 'matrix_gap_by_room', '1100 1');
INSERT INTO sqlite_stat1 VALUES ('matrix_gap', 'sqlite_autoindex_matrix_gap_1', '1100 1');
INSERT INTO sqlite_stat1 VALUES ('matrix_image_pack', 'matrix_image_pack_account', '150 76');
INSERT INTO sqlite_stat1 VALUES ('matrix_image_pack', 'sqlite_autoindex_matrix_image_pack_1', '150 1 1');
INSERT INTO sqlite_stat1 VALUES ('matrix_pack_image', 'matrix_pack_image_url', '9600 20');
INSERT INTO sqlite_stat1 VALUES ('matrix_pack_image', 'sqlite_autoindex_matrix_pack_image_1', '9600 51 1');
INSERT INTO sqlite_stat1 VALUES ('matrix_room', 'sqlite_autoindex_matrix_room_1', '1300 519 1');
INSERT INTO sqlite_stat1 VALUES ('matrix_room_pin', 'matrix_room_pin_pending', '0 0');
INSERT INTO sqlite_stat1 VALUES ('matrix_room_pin', 'sqlite_autoindex_matrix_room_pin_1', '1500 334 1');
INSERT INTO sqlite_stat1 VALUES ('matrix_room_tag', 'matrix_room_tag_pending', '0 0');
INSERT INTO sqlite_stat1 VALUES ('matrix_room_tag', 'sqlite_autoindex_matrix_room_tag_1', '15 1 1');
INSERT INTO sqlite_stat1 VALUES ('matrix_send', 'matrix_send_key', '220 21');
INSERT INTO sqlite_stat1 VALUES ('matrix_send', 'matrix_send_unreconciled', '0 0');
INSERT INTO sqlite_stat1 VALUES ('matrix_space_child', 'sqlite_autoindex_matrix_space_child_1', '1400 20 1');
INSERT INTO sqlite_stat1 VALUES ('message', 'sqlite_autoindex_message_1', '540000 1');
INSERT INTO sqlite_stat1 VALUES ('message_fts_config', 'message_fts_config', '1 1');
INSERT INTO sqlite_stat1 VALUES ('message_fts_idx', 'message_fts_idx', '48000 1001 1');
INSERT INTO sqlite_stat1 VALUES ('message_variant', 'message_variant_by_message', '540000 1');
INSERT INTO sqlite_stat1 VALUES ('message_variant', 'sqlite_autoindex_message_variant_1', '540000 1');
INSERT INTO sqlite_stat1 VALUES ('refinery_schema_history', 'sqlite_autoindex_refinery_schema_history_1', '59 1');
INSERT INTO sqlite_stat1 VALUES ('seen', 'seen', '8 1');
INSERT INTO sqlite_stat1 VALUES ('tx_log', 'tx_log_by_ts', '53000 1');
INSERT INTO sqlite_stat1 VALUES ('tx_log', 'tx_log_user_ops', '2900 1');
-- Of an index not yet in use, as it would be.
INSERT INTO sqlite_stat1 VALUES ('message', 'message_attachments_unindexed', '1 1');
INSERT INTO sqlite_stat1 VALUES ('matrix_event', 'matrix_event_notifying', '860 3 1');
INSERT INTO sqlite_stat1 VALUES ('matrix_event', 'matrix_event_previews', '3800000 36 1');
