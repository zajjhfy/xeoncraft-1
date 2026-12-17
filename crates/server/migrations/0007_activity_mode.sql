ALTER TABLE users ADD COLUMN activity_mode TEXT NOT NULL DEFAULT 'online'
    CHECK (activity_mode IN ('online', 'invisible', 'do_not_disturb'));
