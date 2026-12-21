CREATE TABLE message_images_new (
    id TEXT PRIMARY KEY NOT NULL,
    message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    position INTEGER NOT NULL CHECK (position BETWEEN 0 AND 9),
    mime TEXT NOT NULL CHECK (mime IN ('image/png', 'image/jpeg', 'image/gif', 'image/webp')),
    width INTEGER NOT NULL CHECK (width BETWEEN 1 AND 8192),
    height INTEGER NOT NULL CHECK (height BETWEEN 1 AND 8192),
    contents BLOB CHECK (contents IS NULL OR length(contents) BETWEEN 1 AND 8388608),
    UNIQUE (message_id, position)
);

INSERT INTO message_images_new (id, message_id, position, mime, width, height, contents)
SELECT id, message_id, position, mime, width, height, contents
FROM message_images;

DROP TABLE message_images;
ALTER TABLE message_images_new RENAME TO message_images;
