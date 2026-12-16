import { existsSync, mkdirSync } from 'fs'
import { dirname } from 'path'
import { randomUUID } from 'crypto'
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
  imported_at INTEGER NOT NULL,
  page_count INTEGER NOT NULL DEFAULT 0,
  encrypted INTEGER NOT NULL DEFAULT 0,
  thumbnail_path TEXT
);

CREATE TABLE IF NOT EXISTS chapters (
  book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  idx INTEGER NOT NULL,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  length INTEGER NOT NULL,
  PRIMARY KEY (book_id, idx)
);

CREATE TABLE IF NOT EXISTS toc_entries (
  book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  idx INTEGER NOT NULL,
  title TEXT NOT NULL,
  level INTEGER NOT NULL DEFAULT 0,
  chapter_index INTEGER,
  char_offset INTEGER NOT NULL DEFAULT 0,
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
  sort_order INTEGER NOT NULL DEFAULT 0,
  pdf_page INTEGER NOT NULL DEFAULT 0,
  pdf_offset REAL NOT NULL DEFAULT 0,
  pdf_view_mode TEXT NOT NULL DEFAULT 'scroll',
  pdf_zoom TEXT NOT NULL DEFAULT 'fit-width',
  pdf_scale REAL NOT NULL DEFAULT 1,
  pdf_invert INTEGER NOT NULL DEFAULT 0,
  pdf_bookmarks TEXT NOT NULL DEFAULT '[]'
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
  turn_id TEXT,
  turn_start_chapter INTEGER,
  turn_start_offset INTEGER,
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

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS pdf_text_pages (
  book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  page INTEGER NOT NULL,
  source TEXT NOT NULL,
  text TEXT NOT NULL DEFAULT '',
  lines TEXT NOT NULL DEFAULT '[]',
  images TEXT NOT NULL DEFAULT '[]',
  confidence REAL,
  low_conf INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  engine TEXT NOT NULL,
  processed_at INTEGER NOT NULL,
  PRIMARY KEY (book_id, page)
);

CREATE TABLE IF NOT EXISTS reflow_page_plan (
  book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  page INTEGER NOT NULL,
  needs_ocr INTEGER NOT NULL DEFAULT 0,
  text_chars INTEGER NOT NULL DEFAULT 0,
  has_images INTEGER NOT NULL DEFAULT 0,
  detected_at INTEGER NOT NULL,
  PRIMARY KEY (book_id, page)
);

CREATE TABLE IF NOT EXISTS reflow_jobs (
  id TEXT PRIMARY KEY,
  book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  status TEXT NOT NULL,
  range_start INTEGER NOT NULL,
  range_end INTEGER NOT NULL,
  cursor INTEGER NOT NULL DEFAULT 0,
  total INTEGER NOT NULL,
  processed INTEGER NOT NULL DEFAULT 0,
  ocr_pages INTEGER NOT NULL DEFAULT 0,
  failed_pages INTEGER NOT NULL DEFAULT 0,
  low_conf_pages INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  version TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS reflow_artifacts (
  book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  version TEXT NOT NULL,
  status TEXT NOT NULL,
  dir TEXT NOT NULL,
  pages INTEGER NOT NULL DEFAULT 0,
  chapters INTEGER NOT NULL DEFAULT 0,
  chars INTEGER NOT NULL DEFAULT 0,
  bytes INTEGER NOT NULL DEFAULT 0,
  ocr_pages INTEGER NOT NULL DEFAULT 0,
  text_pages INTEGER NOT NULL DEFAULT 0,
  failed_pages INTEGER NOT NULL DEFAULT 0,
  low_conf_pages INTEGER NOT NULL DEFAULT 0,
  range_start INTEGER NOT NULL DEFAULT 0,
  range_end INTEGER NOT NULL DEFAULT 0,
  source_size INTEGER NOT NULL DEFAULT 0,
  source_mtime INTEGER NOT NULL DEFAULT 0,
  manifest TEXT NOT NULL DEFAULT '{}',
  active INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (book_id, version)
);

CREATE TABLE IF NOT EXISTS reflow_chapters (
  book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  version TEXT NOT NULL,
  idx INTEGER NOT NULL,
  title TEXT NOT NULL,
  start_page INTEGER NOT NULL,
  end_page INTEGER NOT NULL,
  chars INTEGER NOT NULL,
  content TEXT NOT NULL,
  PRIMARY KEY (book_id, version, idx)
);

CREATE INDEX IF NOT EXISTS idx_reflow_jobs_book ON reflow_jobs(book_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_reflow_artifacts_book ON reflow_artifacts(book_id, active);
CREATE INDEX IF NOT EXISTS idx_reflow_chapters_book ON reflow_chapters(book_id, version, idx);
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
  ensureColumn(instance, 'conversations', 'pdf_page', 'pdf_page INTEGER NOT NULL DEFAULT 0')
  ensureColumn(instance, 'conversations', 'pdf_offset', 'pdf_offset REAL NOT NULL DEFAULT 0')
  ensureColumn(
    instance,
    'conversations',
    'pdf_view_mode',
    "pdf_view_mode TEXT NOT NULL DEFAULT 'scroll'"
  )
  ensureColumn(
    instance,
    'conversations',
    'pdf_zoom',
    "pdf_zoom TEXT NOT NULL DEFAULT 'fit-width'"
  )
  ensureColumn(instance, 'conversations', 'pdf_scale', 'pdf_scale REAL NOT NULL DEFAULT 1')
  ensureColumn(instance, 'conversations', 'pdf_invert', 'pdf_invert INTEGER NOT NULL DEFAULT 0')
  ensureColumn(
    instance,
    'conversations',
    'pdf_bookmarks',
    "pdf_bookmarks TEXT NOT NULL DEFAULT '[]'"
  )
  ensureColumn(instance, 'books', 'page_count', 'page_count INTEGER NOT NULL DEFAULT 0')
  ensureColumn(instance, 'books', 'encrypted', 'encrypted INTEGER NOT NULL DEFAULT 0')
  ensureColumn(instance, 'books', 'thumbnail_path', 'thumbnail_path TEXT')
  ensureColumn(
    instance,
    'conversations',
    'reading_mode',
    "reading_mode TEXT NOT NULL DEFAULT 'original'"
  )
  ensureColumn(
    instance,
    'conversations',
    'reflow_chapter',
    'reflow_chapter INTEGER NOT NULL DEFAULT 0'
  )
  ensureColumn(instance, 'conversations', 'reflow_offset', 'reflow_offset REAL NOT NULL DEFAULT 0')
  ensureColumn(
    instance,
    'conversations',
    'reflow_low_conf',
    'reflow_low_conf INTEGER NOT NULL DEFAULT 0'
  )
  instance.exec('CREATE INDEX IF NOT EXISTS idx_conversations_project ON conversations(project_id)')
  instance.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)')

  ensureColumn(instance, 'messages', 'turn_id', 'turn_id TEXT')
  ensureColumn(instance, 'messages', 'turn_start_chapter', 'turn_start_chapter INTEGER')
  ensureColumn(instance, 'messages', 'turn_start_offset', 'turn_start_offset INTEGER')
  instance.exec('CREATE INDEX IF NOT EXISTS idx_messages_turn ON messages(conversation_id, turn_id)')

  migrateTurns(instance)
}

interface TurnRow {
  id: string
  conversation_id: string
  role: string
  chapter_index: number | null
  start_offset: number | null
  end_offset: number | null
  turn_id: string | null
  turn_start_chapter: number | null
  turn_start_offset: number | null
}

/* 为旧消息补齐轮次：每条用户消息与其后第一条回复组成一轮；
 * 连续的助手消息各自开启新的一轮，绝不随意合并。 */
function migrateTurns(instance: Database.Database): void {
  const exists = instance
    .prepare("SELECT COUNT(*) AS n FROM meta WHERE key = 'history_migration'")
    .get() as { n: number }
  const messages = instance
    .prepare(
      `SELECT id, conversation_id, role, chapter_index, start_offset, end_offset,
              turn_id, turn_start_chapter, turn_start_offset
       FROM messages ORDER BY conversation_id ASC, rowid ASC`
    )
    .all() as TurnRow[]
  const update = instance.prepare(
    'UPDATE messages SET turn_id = ?, turn_start_chapter = ?, turn_start_offset = ? WHERE id = ?'
  )
  let lastConv = ''
  let currentTurn: string | null = null
  let anchorChapter = 0
  let anchorOffset = 0
  let posChapter = 0
  let posOffset = 0
  const tx = instance.transaction(() => {
    for (const row of messages) {
      if (row.conversation_id !== lastConv) {
        lastConv = row.conversation_id
        currentTurn = null
        anchorChapter = 0
        anchorOffset = 0
        posChapter = 0
        posOffset = 0
      }
      if (row.role === 'user') {
        if (row.turn_id) {
          currentTurn = row.turn_id
          anchorChapter = row.turn_start_chapter ?? row.chapter_index ?? posChapter
          anchorOffset = row.turn_start_offset ?? row.start_offset ?? posOffset
        } else {
          currentTurn = randomUUID()
          anchorChapter = row.chapter_index ?? posChapter
          anchorOffset = row.start_offset ?? posOffset
          update.run(currentTurn, anchorChapter, anchorOffset, row.id)
        }
      } else {
        if (!row.turn_id) {
          if (!currentTurn) {
            currentTurn = randomUUID()
            anchorChapter = row.chapter_index ?? posChapter
            anchorOffset = row.start_offset ?? posOffset
          }
          update.run(currentTurn, anchorChapter, anchorOffset, row.id)
        }
        currentTurn = null
        if (row.chapter_index != null) {
          posChapter = row.chapter_index
          posOffset = row.end_offset ?? posOffset
        }
      }
    }
  })
  tx()

  if (exists.n === 0) {
    const count = messages.length
    instance
      .prepare(`INSERT INTO meta (key, value) VALUES ('history_migration', ?)`)
      .run(count > 0 ? 'pending' : 'done')
  }
}

let db: Database.Database | null = null
let dbFile: string | null = null

export function initDatabase(file: string): Database.Database {
  const dir = dirname(file)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  const instance = new Database(file)
  instance.pragma('journal_mode = WAL')
  instance.pragma('foreign_keys = ON')
  instance.exec(SCHEMA)
  migrate(instance)
  db = instance
  dbFile = file
  return instance
}

export function getDb(): Database.Database {
  if (!db) throw new Error('数据库尚未初始化')
  return db
}

export function getDatabaseFile(): string | null {
  return dbFile
}

export function getMeta(key: string): string | null {
  const row = getDb().prepare('SELECT value FROM meta WHERE key = ?').get(key) as
    | { value: string }
    | undefined
  return row?.value ?? null
}

export function setMeta(key: string, value: string): void {
  getDb()
    .prepare(
      `INSERT INTO meta (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`
    )
    .run(key, value)
}

export async function backupDatabase(): Promise<string | null> {
  if (!db || !dbFile) return null
  const stamp = new Date()
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\..+$/, '')
  const target = `${dbFile}.backup-${stamp}`
  await db.backup(target)
  return target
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
