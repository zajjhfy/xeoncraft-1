CREATE TABLE channel_read_states (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    last_read_seq INTEGER NOT NULL DEFAULT 0 CHECK (last_read_seq >= 0),
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, channel_id)
);

CREATE INDEX idx_channel_read_states_channel
    ON channel_read_states (channel_id);

CREATE TRIGGER channel_read_states_require_text_channel
BEFORE INSERT ON channel_read_states
WHEN (SELECT kind FROM channels WHERE id = NEW.channel_id) != 'text'
BEGIN
    SELECT RAISE(ABORT, 'read states require a text channel');
END;

INSERT INTO channel_read_states (user_id, channel_id, last_read_seq, updated_at)
SELECT u.id, c.id, c.last_message_seq, CAST(strftime('%s', 'now') AS INTEGER) * 1000
FROM users AS u
CROSS JOIN channels AS c
WHERE c.kind = 'text' AND c.last_message_seq > 0;
