import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'fs'
import { basename, dirname, join } from 'path'
import { randomUUID } from 'crypto'
import Database from 'better-sqlite3'
import type {
  DatabaseBackup,
  DatabaseBackupSource,
  DatabaseBackupState,
  DatabaseCleanupPreview,
  DatabaseCleanupResult,
  DatabaseRestoreResult
} from '@shared/types'
import { DEFAULT_BACKUP_RETENTION } from '@shared/constants'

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

export interface Migration {
  version: number
  name: string
  up: (instance: Database.Database) => void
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

  if (exists.n === 0) {
    const count = messages.length
    instance
      .prepare(`INSERT INTO meta (key, value) VALUES ('history_migration', ?)`)
      .run(count > 0 ? 'pending' : 'done')
  }
}

export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: 'baseline-schema-and-legacy-compat',
    up(instance) {
      instance.exec(SCHEMA)
      /* 兼容 V0.1 数据库：按需补齐项目分组、会话状态与轮次列。 */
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
  }
]

export const SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version

let db: Database.Database | null = null
let dbFile: string | null = null

export interface InitDatabaseOptions {
  /** 测试时可注入额外的迁移步骤，以验证失败回滚。 */
  migrations?: Migration[]
  /** 迁移成功后是否自动按保留策略清理旧备份。 */
  pruneBackups?: boolean
}

function pendingMigrations(current: number, migrations: Migration[]): Migration[] {
  const sorted = [...migrations].sort((a, b) => a.version - b.version)
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].version <= sorted[i - 1].version) {
      throw new Error('数据库迁移版本定义重复或乱序')
    }
  }
  const target = sorted.length > 0 ? sorted[sorted.length - 1].version : 0
  if (current > target) {
    throw new Error(`数据库版本 v${current} 高于当前应用支持的 v${target}，请升级应用后再打开。`)
  }
  const pending = sorted.filter((item) => item.version > current)
  if (pending.length > 0 && pending[0].version !== current + 1) {
    throw new Error(`缺少从 v${current} 升级到 v${pending[0].version - 1} 的数据库迁移步骤`)
  }
  return pending
}

function getSchemaVersionFrom(instance: Database.Database): number {
  const value = instance.pragma('user_version', { simple: true })
  return typeof value === 'number' ? value : Number(value ?? 0)
}

export async function initDatabase(
  file: string,
  options: InitDatabaseOptions = {}
): Promise<Database.Database> {
  const dir = dirname(file)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  let existed = false
  try {
    existed = existsSync(file) && statSync(file).size > 0
  } catch {
    existed = false
  }

  let instance: Database.Database | null = null
  try {
    instance = new Database(file)
    const current = getSchemaVersionFrom(instance)
    const migrations = options.migrations ?? MIGRATIONS
    const pending = pendingMigrations(current, migrations)
    let migrationBackupPath: string | null = null
    if (pending.length > 0) {
      if (existed) {
        const backup = await writeBackupFile(instance, file, 'auto-migration', current)
        migrationBackupPath = backup.path
      }
      const targetVersion = pending[pending.length - 1].version
      try {
        const run = instance.transaction(() => {
          for (const migration of pending) {
            migration.up(instance!)
            instance!.exec(`PRAGMA user_version = ${migration.version}`)
          }
          instance!.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
          instance!
            .prepare(
              `INSERT INTO meta (key, value) VALUES ('schema_version', ?)
               ON CONFLICT(key) DO UPDATE SET value = excluded.value`
            )
            .run(String(targetVersion))
        })
        run()
      } catch (error) {
        const message = (error as Error).message || '未知错误'
        throw new Error(
          `数据库迁移失败（v${current} → v${targetVersion}）${
            migrationBackupPath ? `，已保留迁移前备份：${migrationBackupPath}` : ''
          }：${message}`
        )
      }
    }
    instance.pragma('foreign_keys = ON')
    instance.pragma('journal_mode = WAL')
    const opened = instance
    if (db && db !== opened) {
      try {
        db.close()
      } catch {
        /* ignore */
      }
    }
    db = opened
    dbFile = file
    instance = null
    if (pending.length > 0 && existed && options.pruneBackups !== false) {
      pruneBackupsForFile(file, readBackupRetention(opened))
    }
    return opened
  } catch (error) {
    if (instance) {
      try {
        instance.close()
      } catch {
        /* ignore */
      }
    }
    throw error
  }
}

export function getDb(): Database.Database {
  if (!db) throw new Error('数据库尚未初始化')
  return db
}

export function getDatabaseFile(): string | null {
  return dbFile
}

export function getSchemaVersion(): number {
  return db ? getSchemaVersionFrom(db) : 0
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

/* ------------------------------ 备份管理 ------------------------------ */

interface BackupManifestRecord {
  name: string
  createdAt: number
  source: DatabaseBackupSource
  schemaVersion: number | null
}

function backupPrefix(file: string): string {
  return `${basename(file)}.backup-`
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function manifestPath(file: string): string {
  return `${file}.backups.json`
}

function readManifest(file: string): BackupManifestRecord[] {
  try {
    const raw = JSON.parse(readFileSync(manifestPath(file), 'utf8')) as {
      backups?: unknown
    }
    if (!raw || !Array.isArray(raw.backups)) return []
    const records: BackupManifestRecord[] = []
    for (const item of raw.backups as Partial<BackupManifestRecord>[]) {
      if (!item || typeof item.name !== 'string') continue
      if (
        item.source !== 'manual' &&
        item.source !== 'auto-migration' &&
        item.source !== 'auto-restore' &&
        item.source !== 'auto-history'
      ) {
        continue
      }
      records.push({
        name: item.name,
        createdAt: typeof item.createdAt === 'number' ? item.createdAt : Date.now(),
        source: item.source,
        schemaVersion: typeof item.schemaVersion === 'number' ? item.schemaVersion : null
      })
    }
    return records
  } catch {
    return []
  }
}

function writeManifest(file: string, records: BackupManifestRecord[]): void {
  const target = manifestPath(file)
  const temp = `${target}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(temp, JSON.stringify({ version: 1, backups: records }, null, 2))
  renameSync(temp, target)
}

function isAppBackupName(file: string, name: string): boolean {
  if (!name || basename(name) !== name || name.includes('\\')) return false
  const base = escapeRegex(basename(file))
  const pattern = new RegExp(
    `^${base}\\.backup-\\d{8}T\\d{6}(?:\\d{3})?Z?-(?:manual|auto-migration|auto-restore|auto-history)-v\\d+(?:-\\d+)?\\.db$`
  )
  return pattern.test(name)
}

function newBackupName(
  file: string,
  source: DatabaseBackupSource,
  schemaVersion: number | null,
  createdAt: number
): string {
  const base = basename(file)
  const dir = dirname(file)
  const stamp = new Date(createdAt)
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.(\d{3})Z$/, '$1Z')
  const stem = `${base}.backup-${stamp}-${source}-v${schemaVersion ?? 0}`
  let name = `${stem}.db`
  let counter = 1
  while (existsSync(join(dir, name))) {
    name = `${stem}-${counter}.db`
    counter++
  }
  return name
}

function legacyBackupTime(file: string, name: string): number | null {
  const base = escapeRegex(basename(file))
  const match = new RegExp(`^${base}\\.backup-(\\d{4})(\\d{2})(\\d{2})T(\\d{2})(\\d{2})(\\d{2})$`).exec(
    name
  )
  if (!match) return null
  const [, year, month, day, hour, minute, second] = match
  return Date.UTC(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hour),
    Number(minute),
    Number(second)
  )
}

function backupFromStat(
  file: string,
  record: BackupManifestRecord,
  path: string
): DatabaseBackup | null {
  try {
    const stat = statSync(path)
    if (!stat.isFile()) return null
    return {
      id: record.name,
      name: record.name,
      path,
      createdAt: record.createdAt,
      size: stat.size,
      source: record.source,
      schemaVersion: record.schemaVersion
    }
  } catch {
    return null
  }
}

function listBackupsForFile(file: string): DatabaseBackup[] {
  const dir = dirname(file)
  if (!existsSync(dir)) return []
  const result = new Map<string, DatabaseBackup>()
  for (const record of readManifest(file)) {
    if (!isAppBackupName(file, record.name)) continue
    const backup = backupFromStat(file, record, join(dir, record.name))
    if (backup) result.set(backup.id, backup)
  }
  let entries: string[] = []
  try {
    entries = readdirSync(dir)
  } catch {
    entries = []
  }
  for (const entry of entries) {
    if (result.has(entry)) continue
    const createdAt = legacyBackupTime(file, entry)
    if (createdAt == null) continue
    const backup = backupFromStat(
      file,
      { name: entry, createdAt, source: 'legacy', schemaVersion: null },
      join(dir, entry)
    )
    if (backup) result.set(backup.id, backup)
  }
  return [...result.values()].sort(
    (a, b) => b.createdAt - a.createdAt || b.name.localeCompare(a.name)
  )
}

function readBackupRetention(instance: Database.Database): number {
  try {
    const hasTable = instance
      .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'settings'")
      .get()
    if (!hasTable) return DEFAULT_BACKUP_RETENTION
    const row = instance.prepare("SELECT value FROM settings WHERE key = 'app'").get() as
      | { value: string }
      | undefined
    if (!row) return DEFAULT_BACKUP_RETENTION
    const parsed = JSON.parse(row.value) as { backupRetention?: unknown }
    return normalizeKeep(parsed.backupRetention)
  } catch {
    return DEFAULT_BACKUP_RETENTION
  }
}

function normalizeKeep(value: unknown): number {
  const num = Math.round(Number(value))
  if (!Number.isFinite(num)) return DEFAULT_BACKUP_RETENTION
  return Math.max(1, Math.min(100, num))
}

function splitForRetention(
  backups: DatabaseBackup[],
  keepValue: number
): { kept: DatabaseBackup[]; removable: DatabaseBackup[] } {
  const keep = normalizeKeep(keepValue)
  const sorted = [...backups].sort(
    (a, b) => b.createdAt - a.createdAt || b.name.localeCompare(a.name)
  )
  return { kept: sorted.slice(0, keep), removable: sorted.slice(keep) }
}

async function writeBackupFile(
  instance: Database.Database,
  file: string,
  source: DatabaseBackupSource,
  schemaVersion: number | null
): Promise<DatabaseBackup> {
  const dir = dirname(file)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  const createdAt = Date.now()
  const name = newBackupName(file, source, schemaVersion, createdAt)
  const target = join(dir, name)
  await instance.backup(target)
  const stat = statSync(target)
  if (!stat.isFile() || stat.size === 0) {
    throw new Error('数据库备份生成后为空')
  }
  const records = readManifest(file)
  records.push({ name, createdAt, source, schemaVersion })
  writeManifest(file, records)
  return {
    id: name,
    name,
    path: target,
    createdAt,
    size: stat.size,
    source,
    schemaVersion
  }
}

function pruneBackupsForFile(file: string, keepValue: number): DatabaseCleanupResult {
  const backups = listBackupsForFile(file)
  const { kept, removable } = splitForRetention(backups, keepValue)
  const removed: DatabaseBackup[] = []
  let freedBytes = 0
  for (const backup of removable) {
    if (backup.path === file) continue
    try {
      rmSync(backup.path, { force: true })
      removed.push(backup)
      freedBytes += backup.size
    } catch {
      /* 单个文件删除失败不影响其他备份 */
    }
  }
  if (removed.length > 0) {
    const removedNames = new Set(removed.map((item) => item.name))
    const remaining = readManifest(file).filter((item) => !removedNames.has(item.name))
    try {
      writeManifest(file, remaining)
    } catch {
      /* 清理失败不阻断主流程 */
    }
  }
  return { removed, freedBytes, kept: kept.length }
}

export interface BackupValidation {
  schemaVersion: number
  tables: string[]
}

export function validateBackupFile(filePath: string): BackupValidation {
  if (!filePath || !existsSync(filePath)) throw new Error('备份文件不存在')
  try {
    if (!statSync(filePath).isFile()) throw new Error('备份文件不存在')
  } catch {
    throw new Error('备份文件不存在')
  }
  const hadWal = existsSync(`${filePath}-wal`)
  const hadShm = existsSync(`${filePath}-shm`)
  let instance: Database.Database | null = null
  try {
    try {
      instance = new Database(filePath, { readonly: true, fileMustExist: true })
    } catch {
      throw new Error('备份文件不是有效的 SQLite 数据库')
    }
    const integrity = instance.pragma('integrity_check') as { integrity_check: string }[]
    if (
      !Array.isArray(integrity) ||
      integrity.length !== 1 ||
      integrity[0]?.integrity_check !== 'ok'
    ) {
      throw new Error('备份文件完整性校验失败')
    }
    const schemaVersion = getSchemaVersionFrom(instance)
    if (schemaVersion > SCHEMA_VERSION) {
      throw new Error(`备份数据库版本 v${schemaVersion} 高于当前应用支持的 v${SCHEMA_VERSION}`)
    }
    const tables = (
      instance.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
        name: string
      }[]
    ).map((row) => row.name)
    const required = ['books', 'chapters', 'conversations', 'messages', 'settings', 'meta']
    const missing = required.filter((name) => !tables.includes(name))
    if (missing.length > 0) {
      throw new Error(`备份文件缺少关键数据表：${missing.join('、')}`)
    }
    for (const table of required) {
      instance.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()
    }
    return { schemaVersion, tables }
  } catch (error) {
    const err = error as Error & { code?: string }
    const message = err.message || '未知错误'
    if (
      message === '备份文件不存在' ||
      message === '备份文件不是有效的 SQLite 数据库' ||
      message === '备份文件完整性校验失败' ||
      message.startsWith('备份数据库版本') ||
      message.startsWith('备份文件缺少关键数据表')
    ) {
      throw new Error(message)
    }
    if (err.code === 'SQLITE_NOTADB' || /file is not a database/i.test(message)) {
      throw new Error('备份文件不是有效的 SQLite 数据库')
    }
    if (err.code === 'SQLITE_CORRUPT' || /malformed/i.test(message)) {
      throw new Error('备份文件完整性校验失败')
    }
    throw new Error(`备份文件校验失败：${message}`)
  } finally {
    if (instance) {
      try {
        instance.close()
      } catch {
        /* ignore */
      }
    }
    /* 只读校验 WAL 模式备份时 SQLite 可能生成临时 sidecar，不残留到目录中。 */
    if (!hadWal) {
      try {
        rmSync(`${filePath}-wal`, { force: true })
      } catch {
        /* ignore */
      }
    }
    if (!hadShm) {
      try {
        rmSync(`${filePath}-shm`, { force: true })
      } catch {
        /* ignore */
      }
    }
  }
}

export async function createBackup(
  source: DatabaseBackupSource = 'manual',
  options: { prune?: boolean; retention?: number } = {}
): Promise<DatabaseBackup | null> {
  if (!db || !dbFile) throw new Error('数据库尚未初始化')
  const backup = await writeBackupFile(db, dbFile, source, getSchemaVersionFrom(db))
  const retention = options.retention ?? readBackupRetention(db)
  if (options.prune !== false) {
    pruneBackupsForFile(dbFile, retention)
  }
  return listBackupsForFile(dbFile).find((item) => item.id === backup.id) ?? backup
}

export function listBackups(databaseFile?: string | null): DatabaseBackup[] {
  const file = databaseFile ?? dbFile
  if (!file) return []
  return listBackupsForFile(file)
}

export function listBackupState(): DatabaseBackupState {
  if (!dbFile || !db) throw new Error('数据库尚未初始化')
  const backups = listBackupsForFile(dbFile)
  return {
    databasePath: dbFile,
    schemaVersion: getSchemaVersionFrom(db),
    retention: readBackupRetention(db),
    backups,
    totalBytes: backups.reduce((sum, item) => sum + item.size, 0)
  }
}

export function previewBackupCleanup(keep?: number): DatabaseCleanupPreview {
  if (!dbFile || !db) throw new Error('数据库尚未初始化')
  const retention = normalizeKeep(keep ?? readBackupRetention(db))
  const backups = listBackupsForFile(dbFile)
  const { kept, removable } = splitForRetention(backups, retention)
  return {
    keep: retention,
    removable,
    removableBytes: removable.reduce((sum, item) => sum + item.size, 0),
    kept: kept.length
  }
}

export function cleanupBackups(keep?: number): DatabaseCleanupResult {
  if (!dbFile || !db) throw new Error('数据库尚未初始化')
  const retention = normalizeKeep(keep ?? readBackupRetention(db))
  return pruneBackupsForFile(dbFile, retention)
}

export function deleteBackup(id: string): void {
  if (!dbFile) throw new Error('数据库尚未初始化')
  if (!id || typeof id !== 'string') throw new Error('备份不存在')
  const target = listBackupsForFile(dbFile).find((item) => item.id === id)
  if (!target) throw new Error('备份不存在')
  if (target.path === dbFile) throw new Error('不能删除当前数据库')
  rmSync(target.path, { force: true })
  const remaining = readManifest(dbFile).filter((item) => item.name !== id)
  writeManifest(dbFile, remaining)
}

export async function restoreBackup(id: string): Promise<DatabaseRestoreResult> {
  const file = dbFile
  if (!db || !file) throw new Error('数据库尚未初始化')
  if (!id || typeof id !== 'string') throw new Error('备份不存在')
  const list = listBackupsForFile(file)
  const source = list.find((item) => item.id === id)
  if (!source) throw new Error('备份不存在')
  validateBackupFile(source.path)

  const safety = await createBackup('auto-restore', { prune: false })
  if (!safety) throw new Error('恢复前自动备份失败')

  const temp = `${file}.restore-tmp-${randomUUID()}`
  try {
    copyFileSync(source.path, temp)
    validateBackupFile(temp)
  } catch (error) {
    try {
      rmSync(temp, { force: true })
    } catch {
      /* ignore */
    }
    throw new Error(`恢复数据库备份失败：${(error as Error).message}`)
  }

  const rollbackMain = `${file}.restore-old-${randomUUID()}`
  const rollbackWal = `${file}-wal.restore-old-${randomUUID()}`
  const rollbackShm = `${file}-shm.restore-old-${randomUUID()}`
  let movedMain = false
  let movedWal = false
  let movedShm = false
  try {
    closeDatabase()
    if (existsSync(file)) {
      renameSync(file, rollbackMain)
      movedMain = true
    }
    if (existsSync(`${file}-wal`)) {
      renameSync(`${file}-wal`, rollbackWal)
      movedWal = true
    }
    if (existsSync(`${file}-shm`)) {
      renameSync(`${file}-shm`, rollbackShm)
      movedShm = true
    }
    renameSync(temp, file)
    for (const sidecar of [`${temp}-wal`, `${temp}-shm`]) {
      try {
        rmSync(sidecar, { force: true })
      } catch {
        /* ignore */
      }
    }
    const restored = await initDatabase(file, { pruneBackups: false })
    const integrity = restored.pragma('integrity_check') as { integrity_check: string }[]
    if (
      !Array.isArray(integrity) ||
      integrity.length !== 1 ||
      integrity[0]?.integrity_check !== 'ok'
    ) {
      throw new Error('恢复后数据库完整性校验失败')
    }
    for (const old of [rollbackMain, rollbackWal, rollbackShm]) {
      try {
        rmSync(old, { force: true })
      } catch {
        /* ignore */
      }
    }
    const after = listBackupsForFile(file)
    return {
      restoredFrom: after.find((item) => item.id === source.id) ?? source,
      safetyBackup: after.find((item) => item.id === safety.id) ?? safety,
      schemaVersion: getSchemaVersion()
    }
  } catch (error) {
    closeDatabase()
    if (movedMain) {
      try {
        rmSync(file, { force: true })
      } catch {
        /* ignore */
      }
      try {
        rmSync(`${file}-wal`, { force: true })
      } catch {
        /* ignore */
      }
      try {
        rmSync(`${file}-shm`, { force: true })
      } catch {
        /* ignore */
      }
      if (existsSync(rollbackMain)) {
        try {
          renameSync(rollbackMain, file)
        } catch {
          /* ignore */
        }
      }
      if (movedWal && existsSync(rollbackWal)) {
        try {
          renameSync(rollbackWal, `${file}-wal`)
        } catch {
          /* ignore */
        }
      }
      if (movedShm && existsSync(rollbackShm)) {
        try {
          renameSync(rollbackShm, `${file}-shm`)
        } catch {
          /* ignore */
        }
      }
    }
    for (const tempFile of [temp, `${temp}-wal`, `${temp}-shm`]) {
      try {
        rmSync(tempFile, { force: true })
      } catch {
        /* ignore */
      }
    }
    try {
      await initDatabase(file)
    } catch {
      /* 保留原始错误信息 */
    }
    throw new Error(`恢复数据库备份失败，已回退当前数据库：${(error as Error).message}`)
  }
}

export async function backupDatabase(): Promise<string | null> {
  if (!db || !dbFile) return null
  const backup = await createBackup('auto-history', { prune: false })
  return backup?.path ?? null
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
  dbFile = null
}
