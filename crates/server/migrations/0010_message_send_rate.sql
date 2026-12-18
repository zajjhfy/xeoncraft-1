CREATE TABLE message_send_rate (
    channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    author_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    sent_at INTEGER NOT NULL
);

CREATE INDEX idx_message_send_rate_scope ON message_send_rate (channel_id, author_id, sent_at);
CREATE INDEX idx_message_send_rate_expiry ON message_send_rate (sent_at);
