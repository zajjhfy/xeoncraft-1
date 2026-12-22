-- Change the role constraint without rebuilding the parent of all history tables.
ALTER TABLE users ADD COLUMN new_role TEXT NOT NULL DEFAULT 'member'
    CHECK (new_role IN ('member', 'admin', 'founder'));
UPDATE users SET new_role = CASE nickname
    WHEN 'zajjhfy' THEN 'founder'
    WHEN 'mcdead' THEN 'admin'
    ELSE role END;
ALTER TABLE users DROP COLUMN role;
ALTER TABLE users RENAME COLUMN new_role TO role;
ALTER TABLE users ADD COLUMN deleted_at INTEGER;
ALTER TABLE invite_codes ADD COLUMN created_by TEXT REFERENCES users(id);

DROP TRIGGER users_keep_nickname;
CREATE TRIGGER users_keep_nickname BEFORE UPDATE OF nickname ON users
WHEN NEW.nickname != OLD.nickname AND NEW.deleted_at IS NULL
BEGIN
    SELECT RAISE(ABORT, 'nickname is immutable');
END;

CREATE TRIGGER keep_last_founder BEFORE UPDATE OF role, deleted_at ON users
WHEN OLD.role = 'founder' AND (NEW.role != 'founder' OR NEW.deleted_at IS NOT NULL)
    AND NOT EXISTS (SELECT 1 FROM users WHERE role = 'founder' AND id != OLD.id AND deleted_at IS NULL)
BEGIN
    SELECT RAISE(ABORT, 'cannot demote the last founder');
END;
CREATE TRIGGER keep_last_founder_account BEFORE DELETE ON users
WHEN OLD.role = 'founder' AND NOT EXISTS (
    SELECT 1 FROM users WHERE role = 'founder' AND id != OLD.id AND deleted_at IS NULL
)
BEGIN
    SELECT RAISE(ABORT, 'cannot delete the last founder');
END;

CREATE TRIGGER require_active_login_target BEFORE INSERT ON invite_codes
WHEN EXISTS (SELECT 1 FROM users WHERE id = NEW.target_user_id AND deleted_at IS NOT NULL)
BEGIN
    SELECT RAISE(ABORT, 'account deleted');
END;
