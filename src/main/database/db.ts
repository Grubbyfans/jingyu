import { existsSync, mkdirSync } from 'fs'
import { dirname } from 'path'
import Database from 'better-sqlite3'

const SCHEMA = `
CREATE TABLE IF NOT EXISTS books (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  author TEXT,
  format TEXT NOT NULL,
  file_path TEXT NOT NULL,
  file_hash TEXT NOT NULL UNIQUE,
  encoding TEXT,
  original_filename TEXT NOT NULL,
  file_size INTEGER NOT NULL,
  imported_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS chapters (
  book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  idx INTEGER NOT NULL,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  length INTEGER NOT NULL,
  PRIMARY KEY (book_id, idx)
);

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  chapter_index INTEGER NOT NULL DEFAULT 0,
  char_offset INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  pinned INTEGER NOT NULL DEFAULT 0,
  project_id TEXT,
  archived INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  chapter_title TEXT,
  chapter_index INTEGER,
  start_offset INTEGER,
  end_offset INTEGER,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(conversation_id);
CREATE INDEX IF NOT EXISTS idx_conversations_book ON conversations(book_id);
CREATE INDEX IF NOT EXISTS idx_conversations_project ON conversations(project_id);
CREATE INDEX IF NOT EXISTS idx_conversations_updated ON conversations(updated_at);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`

interface ColumnInfo {
  name: string
}

function ensureColumn(
  instance: Database.Database,
  table: string,
  column: string,
  definition: string
): void {
  const columns = instance.prepare(`PRAGMA table_info(${table})`).all() as ColumnInfo[]
  if (!columns.some((item) => item.name === column)) {
    instance.exec(`ALTER TABLE ${table} ADD COLUMN ${definition}`)
  }
}

/* 兼容 V0.1 数据库：按需补齐项目分组与会话状态列。 */
function migrate(instance: Database.Database): void {
  ensureColumn(instance, 'conversations', 'pinned', 'pinned INTEGER NOT NULL DEFAULT 0')
  ensureColumn(instance, 'conversations', 'project_id', 'project_id TEXT')
  ensureColumn(instance, 'conversations', 'archived', 'archived INTEGER NOT NULL DEFAULT 0')
  ensureColumn(instance, 'conversations', 'sort_order', 'sort_order INTEGER NOT NULL DEFAULT 0')
  instance.exec('CREATE INDEX IF NOT EXISTS idx_conversations_project ON conversations(project_id)')
}

let db: Database.Database | null = null

export function initDatabase(file: string): Database.Database {
  const dir = dirname(file)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  const instance = new Database(file)
  instance.pragma('journal_mode = WAL')
  instance.pragma('foreign_keys = ON')
  instance.exec(SCHEMA)
  migrate(instance)
  db = instance
  return instance
}

export function getDb(): Database.Database {
  if (!db) throw new Error('数据库尚未初始化')
  return db
}

export function closeDatabase(): void {
  if (db) {
    try {
      db.close()
    } catch {
      /* ignore */
    }
    db = null
  }
}
