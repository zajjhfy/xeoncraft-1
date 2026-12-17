ALTER TABLE messages ADD COLUMN is_pin_notice INTEGER NOT NULL DEFAULT 0
    CHECK (is_pin_notice IN (0, 1) AND (is_pin_notice = 0 OR reply_to_id IS NOT NULL));
