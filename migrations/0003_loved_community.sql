CREATE TABLE IF NOT EXISTS loved_posts (
 id TEXT PRIMARY KEY, author_telegram_id TEXT NOT NULL,
 text TEXT NOT NULL CHECK(length(text) BETWEEN 1 AND 1000),
 visibility TEXT NOT NULL CHECK(visibility IN ('anonymous','open')),
 status TEXT NOT NULL DEFAULT 'published' CHECK(status IN ('published','deleted')),
 created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_loved_posts_public ON loved_posts(status, created_at DESC);
CREATE TABLE IF NOT EXISTS loved_replies (
 id TEXT PRIMARY KEY, post_id TEXT NOT NULL, author_telegram_id TEXT NOT NULL,
 text TEXT NOT NULL CHECK(length(text) BETWEEN 1 AND 1000),
 visibility TEXT NOT NULL CHECK(visibility IN ('anonymous','open')),
 status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','published','rejected')),
 created_at INTEGER NOT NULL, reviewed_at INTEGER,
 FOREIGN KEY(post_id) REFERENCES loved_posts(id)
);
CREATE INDEX IF NOT EXISTS idx_loved_replies_queue ON loved_replies(status, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_loved_replies_post ON loved_replies(post_id, status, created_at ASC);
