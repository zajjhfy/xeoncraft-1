CREATE TABLE messages_new (
    id TEXT PRIMARY KEY NOT NULL,
    channel_id TEXT NOT NULL REFERENCES channels(id),
    author_id TEXT NOT NULL REFERENCES users(id),
    client_message_id TEXT NOT NULL,
    seq INTEGER NOT NULL CHECK (seq > 0),
    body TEXT NOT NULL CHECK (length(CAST(body AS BLOB)) <= 4000),
    created_at INTEGER NOT NULL,
    edited_at INTEGER,
    pinned_at INTEGER,
    pinned_by TEXT REFERENCES users(id),
    reply_to_id TEXT,
    original_body_hash BLOB,
    is_pin_notice INTEGER NOT NULL DEFAULT 0
        CHECK (is_pin_notice IN (0, 1) AND (is_pin_notice = 0 OR reply_to_id IS NOT NULL)),
    original_images_hash BLOB,
    revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
    CHECK ((pinned_at IS NULL) = (pinned_by IS NULL)),
    CHECK (length(CAST(body AS BLOB)) > 0 OR original_images_hash IS NOT NULL),
    UNIQUE (channel_id, seq),
    UNIQUE (channel_id, author_id, client_message_id)
);

INSERT INTO messages_new (
    id, channel_id, author_id, client_message_id, seq, body, created_at, edited_at,
    pinned_at, pinned_by, reply_to_id, original_body_hash, is_pin_notice
)
SELECT id, channel_id, author_id, client_message_id, seq, body, created_at, edited_at,
       pinned_at, pinned_by, reply_to_id, original_body_hash, is_pin_notice
FROM messages;

DROP TABLE messages;
ALTER TABLE messages_new RENAME TO messages;

CREATE INDEX idx_messages_channel_pinned
    ON messages (channel_id, pinned_at DESC, seq DESC)
    WHERE pinned_at IS NOT NULL;

CREATE TRIGGER messages_require_text_channel
BEFORE INSERT ON messages
WHEN (SELECT kind FROM channels WHERE id = NEW.channel_id) = 'voice'
BEGIN
    SELECT RAISE(ABORT, 'messages require a text channel');
END;

CREATE TABLE message_images (
    id TEXT PRIMARY KEY NOT NULL,
    message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    position INTEGER NOT NULL CHECK (position BETWEEN 0 AND 9),
    mime TEXT NOT NULL CHECK (mime IN ('image/png', 'image/jpeg', 'image/gif', 'image/webp')),
    width INTEGER NOT NULL CHECK (width BETWEEN 1 AND 8192),
    height INTEGER NOT NULL CHECK (height BETWEEN 1 AND 8192),
    contents BLOB NOT NULL CHECK (length(contents) BETWEEN 1 AND 8388608),
    UNIQUE (message_id, position)
);

CREATE TABLE message_reactions (
    message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    emoji TEXT NOT NULL,
    user_id TEXT NOT NULL REFERENCES users(id),
    PRIMARY KEY (message_id, emoji, user_id)
);
