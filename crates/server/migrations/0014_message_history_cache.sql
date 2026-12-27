ALTER TABLE channels ADD COLUMN history_version TEXT NOT NULL DEFAULT '';
ALTER TABLE server_metadata ADD COLUMN message_profile_version TEXT NOT NULL DEFAULT '';

CREATE TRIGGER message_history_updated AFTER UPDATE OF revision ON messages
WHEN NEW.revision IS NOT OLD.revision
BEGIN
    UPDATE channels SET history_version = lower(hex(randomblob(16))) WHERE id = NEW.channel_id;
END;

CREATE TRIGGER message_history_deleted AFTER DELETE ON messages
BEGIN
    UPDATE channels SET history_version = lower(hex(randomblob(16))) WHERE id = OLD.channel_id;
END;

CREATE TRIGGER message_history_profile_updated AFTER UPDATE OF display_name, avatar_id ON users
WHEN NEW.display_name IS NOT OLD.display_name OR NEW.avatar_id IS NOT OLD.avatar_id
BEGIN
    UPDATE server_metadata SET message_profile_version = lower(hex(randomblob(16)));
END;
