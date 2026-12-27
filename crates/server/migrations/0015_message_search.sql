CREATE VIRTUAL TABLE messages_fts USING fts5(
    body, content = 'messages', content_rowid = 'rowid', tokenize = 'trigram case_sensitive 0'
);

CREATE TRIGGER messages_fts_insert
AFTER INSERT ON messages WHEN NEW.is_pin_notice = 0
BEGIN
    INSERT INTO messages_fts(rowid, body) VALUES (NEW.rowid, NEW.body);
END;

CREATE TRIGGER messages_fts_update
AFTER UPDATE OF body, is_pin_notice ON messages
BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, body)
        SELECT 'delete', OLD.rowid, OLD.body WHERE OLD.is_pin_notice = 0;
    INSERT INTO messages_fts(rowid, body)
        SELECT NEW.rowid, NEW.body WHERE NEW.is_pin_notice = 0;
END;

CREATE TRIGGER messages_fts_delete
AFTER DELETE ON messages WHEN OLD.is_pin_notice = 0
BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, body) VALUES ('delete', OLD.rowid, OLD.body);
END;

INSERT INTO messages_fts(rowid, body)
    SELECT rowid, body FROM messages WHERE is_pin_notice = 0;

CREATE INDEX idx_messages_search_created
    ON messages(created_at DESC, seq DESC, id DESC) WHERE is_pin_notice = 0;
CREATE INDEX idx_messages_search_author
    ON messages(author_id, created_at DESC, seq DESC, id DESC) WHERE is_pin_notice = 0;
CREATE INDEX idx_messages_search_channel
    ON messages(channel_id, created_at DESC, seq DESC, id DESC) WHERE is_pin_notice = 0;
