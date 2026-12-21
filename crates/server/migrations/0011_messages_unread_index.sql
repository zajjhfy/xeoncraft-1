CREATE INDEX idx_messages_unread
    ON messages (channel_id, seq, author_id)
    WHERE is_pin_notice = 0;
