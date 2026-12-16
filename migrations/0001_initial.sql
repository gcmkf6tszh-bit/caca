PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS profiles (
  telegram_id TEXT PRIMARY KEY,
  username TEXT,
  first_name TEXT NOT NULL DEFAULT '',
  last_name TEXT NOT NULL DEFAULT '',
  display_name TEXT,
  photo_url TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS posts (
  id TEXT PRIMARY KEY,
  telegram_message_id INTEGER UNIQUE,
  text TEXT NOT NULL DEFAULT '',
  media_json TEXT,
  telegram_url TEXT,
  published_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_posts_published ON posts(published_at DESC);

CREATE TABLE IF NOT EXISTS questions (
  id TEXT PRIMARY KEY,
  author_telegram_id TEXT NOT NULL,
  text TEXT NOT NULL CHECK(length(text) BETWEEN 1 AND 500),
  status TEXT NOT NULL DEFAULT 'published',
  created_at INTEGER NOT NULL,
  FOREIGN KEY(author_telegram_id) REFERENCES profiles(telegram_id)
);
CREATE INDEX IF NOT EXISTS idx_questions_created ON questions(created_at DESC);

CREATE TABLE IF NOT EXISTS question_replies (
  id TEXT PRIMARY KEY,
  question_id TEXT NOT NULL,
  author_telegram_id TEXT NOT NULL,
  text TEXT NOT NULL CHECK(length(text) BETWEEN 1 AND 500),
  created_at INTEGER NOT NULL,
  FOREIGN KEY(question_id) REFERENCES questions(id) ON DELETE CASCADE,
  FOREIGN KEY(author_telegram_id) REFERENCES profiles(telegram_id)
);
CREATE INDEX IF NOT EXISTS idx_replies_question ON question_replies(question_id, created_at);

CREATE TABLE IF NOT EXISTS ideas (
  id TEXT PRIMARY KEY,
  author_telegram_id TEXT NOT NULL,
  text TEXT NOT NULL CHECK(length(text) BETWEEN 1 AND 400),
  status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL,
  FOREIGN KEY(author_telegram_id) REFERENCES profiles(telegram_id)
);
CREATE INDEX IF NOT EXISTS idx_ideas_created ON ideas(created_at DESC);

CREATE TABLE IF NOT EXISTS polls (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS poll_options (
  id TEXT PRIMARY KEY,
  poll_id TEXT NOT NULL,
  text TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY(poll_id) REFERENCES polls(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS poll_votes (
  poll_id TEXT NOT NULL,
  option_id TEXT NOT NULL,
  telegram_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(poll_id, telegram_id),
  FOREIGN KEY(poll_id) REFERENCES polls(id) ON DELETE CASCADE,
  FOREIGN KEY(option_id) REFERENCES poll_options(id) ON DELETE CASCADE,
  FOREIGN KEY(telegram_id) REFERENCES profiles(telegram_id)
);

CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  starts_at INTEGER,
  location TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'published',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS event_interests (
  event_id TEXT NOT NULL,
  telegram_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(event_id, telegram_id),
  FOREIGN KEY(event_id) REFERENCES events(id) ON DELETE CASCADE,
  FOREIGN KEY(telegram_id) REFERENCES profiles(telegram_id)
);

CREATE TABLE IF NOT EXISTS chat_messages (
  id TEXT PRIMARY KEY,
  author_telegram_id TEXT NOT NULL,
  text TEXT NOT NULL CHECK(length(text) BETWEEN 1 AND 1000),
  created_at INTEGER NOT NULL,
  FOREIGN KEY(author_telegram_id) REFERENCES profiles(telegram_id)
);
CREATE INDEX IF NOT EXISTS idx_chat_created ON chat_messages(created_at DESC);

INSERT OR IGNORE INTO polls (id, title, description, active, created_at)
VALUES ('feature-priority', 'Что добавить в cabot в первую очередь?', 'Выбери вариант — результаты будут общими для всех участников.', 1, unixepoch());

INSERT OR IGNORE INTO poll_options (id, poll_id, text, sort_order) VALUES
('feature-polls', 'feature-priority', 'Больше интерактивных опросов', 1),
('feature-events', 'feature-priority', 'Календарь событий', 2),
('feature-materials', 'feature-priority', 'Подборки и материалы', 3);
