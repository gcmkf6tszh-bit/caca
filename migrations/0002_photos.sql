PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS photos (id TEXT PRIMARY KEY, author_telegram_id TEXT NOT NULL, caption TEXT NOT NULL DEFAULT '', object_key TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'published', created_at INTEGER NOT NULL, FOREIGN KEY(author_telegram_id) REFERENCES profiles(telegram_id));
CREATE INDEX IF NOT EXISTS idx_photos_created ON photos(status, created_at DESC);
CREATE TABLE IF NOT EXISTS photo_likes (photo_id TEXT NOT NULL, telegram_id TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(photo_id, telegram_id), FOREIGN KEY(photo_id) REFERENCES photos(id) ON DELETE CASCADE, FOREIGN KEY(telegram_id) REFERENCES profiles(telegram_id));
CREATE INDEX IF NOT EXISTS idx_photo_likes_photo ON photo_likes(photo_id);
