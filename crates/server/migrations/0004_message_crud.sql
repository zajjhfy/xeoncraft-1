ALTER TABLE messages ADD COLUMN edited_at INTEGER;
ALTER TABLE messages ADD COLUMN pinned_at INTEGER;
ALTER TABLE messages ADD COLUMN pinned_by TEXT REFERENCES users(id);
ALTER TABLE messages ADD COLUMN reply_to_id TEXT;

CREATE INDEX idx_messages_channel_pinned
    ON messages (channel_id, pinned_at DESC, seq DESC)
    WHERE pinned_at IS NOT NULL;

CREATE TRIGGER messages_pin_consistency_insert
BEFORE INSERT ON messages
WHEN (NEW.pinned_at IS NULL) != (NEW.pinned_by IS NULL)
BEGIN
    SELECT RAISE(ABORT, 'pinned_at and pinned_by must both be set or both be null');
END;

CREATE TRIGGER messages_pin_consistency_update
BEFORE UPDATE ON messages
WHEN (NEW.pinned_at IS NULL) != (NEW.pinned_by IS NULL)
BEGIN
    SELECT RAISE(ABORT, 'pinned_at and pinned_by must both be set or both be null');
END;
