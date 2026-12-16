ALTER TABLE users ADD COLUMN nickname TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN status TEXT CHECK (length(status) BETWEEN 1 AND 80);
ALTER TABLE users ADD COLUMN bio TEXT CHECK (length(bio) BETWEEN 1 AND 500);
ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member'));
ALTER TABLE users ADD COLUMN avatar_id TEXT;
ALTER TABLE users ADD COLUMN avatar_png BLOB CHECK (
    (avatar_id IS NULL AND avatar_png IS NULL)
    OR (avatar_id IS NOT NULL AND avatar_png IS NOT NULL AND length(avatar_png) BETWEEN 1 AND 4194304)
);

WITH legacy_names AS MATERIALIZED (
    SELECT lower(display_name) AS candidate_name
    FROM users
    GROUP BY lower(display_name)
    HAVING count(*) = 1
        AND length(candidate_name) BETWEEN 3 AND 32
        AND candidate_name NOT GLOB '*[^a-z0-9_]*'
        AND candidate_name NOT IN (SELECT replace(id, '-', '') FROM users)
)
UPDATE users
SET nickname = CASE
    WHEN lower(display_name) IN (SELECT candidate_name FROM legacy_names) THEN lower(display_name)
    ELSE replace(id, '-', '')
END;

CREATE UNIQUE INDEX users_nickname ON users(nickname);
CREATE UNIQUE INDEX users_avatar_id ON users(avatar_id) WHERE avatar_id IS NOT NULL;

CREATE TRIGGER users_require_nickname BEFORE INSERT ON users
WHEN length(NEW.nickname) NOT BETWEEN 3 AND 32 OR NEW.nickname GLOB '*[^a-z0-9_]*'
BEGIN
    SELECT RAISE(ABORT, 'invalid nickname');
END;

CREATE TRIGGER users_keep_nickname BEFORE UPDATE OF nickname ON users
WHEN NEW.nickname != OLD.nickname
BEGIN
    SELECT RAISE(ABORT, 'nickname is immutable');
END;
