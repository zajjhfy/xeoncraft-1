CREATE TABLE messages (
    id TEXT PRIMARY KEY NOT NULL,
    channel_id TEXT NOT NULL REFERENCES channels(id),
    author_id TEXT NOT NULL REFERENCES users(id),
    client_message_id TEXT NOT NULL,
    seq INTEGER NOT NULL CHECK (seq > 0),
    body TEXT NOT NULL CHECK (length(CAST(body AS BLOB)) BETWEEN 1 AND 4000),
    created_at INTEGER NOT NULL,
    UNIQUE (channel_id, seq),
    UNIQUE (channel_id, author_id, client_message_id)
);

CREATE TRIGGER messages_require_text_channel
BEFORE INSERT ON messages
WHEN (SELECT kind FROM channels WHERE id = NEW.channel_id) = 'voice'
BEGIN
    SELECT RAISE(ABORT, 'messages require a text channel');
END;
