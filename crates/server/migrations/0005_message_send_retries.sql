ALTER TABLE messages ADD COLUMN original_body_hash BLOB;

CREATE TABLE deleted_message_attempts (
    channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    author_id TEXT NOT NULL REFERENCES users(id),
    client_message_id TEXT NOT NULL,
    PRIMARY KEY (channel_id, author_id, client_message_id)
);
