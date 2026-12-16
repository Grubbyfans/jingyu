import fs from 'fs'
import os from 'os'
import path from 'path'
import Database from 'better-sqlite3'
import {
  MIGRATIONS,
  SCHEMA_VERSION,
  initDatabase,
  getDb,
  getDatabaseFile,
  getSchemaVersion,
  getMeta,
  validateBackupFile,
  createBackup,
  listBackups,
  listBackupState,
  previewBackupCleanup,
  cleanupBackups,
  deleteBackup,
  restoreBackup,
  closeDatabase
} from '../src/main/database/db'
import type { Migration } from '../src/main/database/db'

let failures = 0

function check(name: string, ok: boolean, detail = ''): void {
  if (ok) {
    console.log(`  ok  ${name}`)
  } else {
    failures++
    console.log(`FAIL  ${name}${detail ? ` :: ${detail}` : ''}`)
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'jingyu-selftest-db-'))
}

function removeDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
}

function createLegacyDatabase(file: string): void {
  const db = new Database(file)
  db.exec(`
    CREATE TABLE books (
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
    CREATE TABLE chapters (
      book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      idx INTEGER NOT NULL,
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      length INTEGER NOT NULL,
      PRIMARY KEY (book_id, idx)
    );
    CREATE TABLE conversations (
      id TEXT PRIMARY KEY,
      book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      chapter_index INTEGER NOT NULL DEFAULT 0,
      char_offset INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE messages (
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
    CREATE TABLE settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `)
  db.prepare(
    `INSERT INTO books (id, title, author, format, file_path, file_hash, encoding, original_filename, file_size, imported_at)
     VALUES ('book-1', '旧书样本', '旧作者', 'txt', '/tmp/old.txt', 'hash-old', 'utf-8', 'old.txt', 1234, 1700000000000)`
  ).run()
  db.prepare(
    `INSERT INTO chapters (book_id, idx, title, content, length) VALUES ('book-1', 0, '第一章', '第一章 正文', 7)`
  ).run()
  db.prepare(
    `INSERT INTO conversations (id, book_id, title, chapter_index, char_offset, created_at, updated_at)
     VALUES ('conv-1', 'book-1', '旧会话', 0, 3, 1700000001000, 1700000002000)`
  ).run()
  db.prepare(
    `INSERT INTO messages (id, conversation_id, role, content, chapter_title, chapter_index, start_offset, end_offset, status, created_at)
     VALUES ('msg-1', 'conv-1', 'user', '用户旧消息', '第一章', 0, 0, 5, 'done', 1700000001500)`
  ).run()
  db.prepare(
    `INSERT INTO messages (id, conversation_id, role, content, chapter_title, chapter_index, start_offset, end_offset, status, created_at)
     VALUES ('msg-2', 'conv-1', 'assistant', '助手旧回复', '第一章', 0, 5, 7, 'done', 1700000001600)`
  ).run()
  db.prepare(
    `INSERT INTO settings (key, value) VALUES ('app', '{"fontSize":21,"theme":"dark","backupRetention":3}')`
  ).run()
  db.pragma('user_version = 0')
  db.close()
}

async function testLegacyMigration(): Promise<void> {
  console.log('legacy migration + auto backup')
  const dir = tempDir()
  try {
    const file = path.join(dir, 'jingyu.db')
    createLegacyDatabase(file)
    const db = await initDatabase(file)
    check('schema version =', SCHEMA_VERSION === 1 && getSchemaVersion() === 1, String(getSchemaVersion()))
    check('meta schema_version', getMeta('schema_version') === String(SCHEMA_VERSION))
    check('database file recorded', getDatabaseFile() === file)
    const book = db.prepare('SELECT title FROM books WHERE id = ?').get('book-1') as { title: string }
    check('book data preserved', book?.title === '旧书样本')
    const conv = db
      .prepare('SELECT title, chapter_index, char_offset, pinned, pdf_page FROM conversations WHERE id = ?')
      .get('conv-1') as { title: string; chapter_index: number; char_offset: number; pinned: number; pdf_page: number }
    check(
      'conversation position preserved',
      conv?.title === '旧会话' && conv.chapter_index === 0 && conv.char_offset === 3 && conv.pinned === 0 && conv.pdf_page === 0
    )
    const messages = db
      .prepare('SELECT id, turn_id, turn_start_chapter, turn_start_offset FROM messages ORDER BY rowid')
      .all() as { id: string; turn_id: string | null; turn_start_chapter: number | null; turn_start_offset: number | null }[]
    check('legacy messages migrated turns', messages.length === 2 && messages.every((m) => !!m.turn_id) && messages[0].turn_id === messages[1].turn_id)
    const app = JSON.parse(
      (db.prepare("SELECT value FROM settings WHERE key = 'app'").get() as { value: string }).value
    ) as { fontSize: number; theme: string; backupRetention: number }
    check('settings preserved', app.fontSize === 21 && app.theme === 'dark' && app.backupRetention === 3)
    const backups = listBackups()
    check('migration backup created', backups.length === 1 && backups[0].source === 'auto-migration', JSON.stringify(backups.map((b) => b.source)))
    check('migration backup version 0', backups[0]?.schemaVersion === 0)
    const validation = validateBackupFile(backups[0].path)
    check('migration backup valid', validation.schemaVersion === 0 && validation.tables.includes('books'))
    closeDatabase()
    check('schema version survives reopen', (await initDatabase(file), getSchemaVersion() === SCHEMA_VERSION))
    check('reopen does not create another backup', listBackups().length === 1)
    closeDatabase()
  } finally {
    removeDir(dir)
  }
}

async function testMigrationFailure(): Promise<void> {
  console.log('migration failure rollback')
  const dir = tempDir()
  try {
    const file = path.join(dir, 'jingyu.db')
    createLegacyDatabase(file)
    const before = fs.readFileSync(file)
    const broken: Migration[] = [
      ...MIGRATIONS,
      {
        version: 2,
        name: 'simulated-failure',
        up(instance) {
          instance.exec('CREATE TABLE should_rollback (id TEXT)')
          instance.prepare("UPDATE books SET title = '应被回滚'").run()
          throw new Error('模拟迁移失败')
        }
      }
    ]
    let message = ''
    try {
      await initDatabase(file, { migrations: broken })
    } catch (error) {
      message = (error as Error).message
    }
    check('migration failure throws clear error', message.includes('数据库迁移失败') && message.includes('模拟迁移失败'), message)
    check('failure mentions backup path', message.includes('jingyu.db.backup-'))
    const raw = new Database(file, { readonly: true })
    check('failed migration rollback user_version', Number(raw.pragma('user_version', { simple: true })) === 0)
    check(
      'failed migration rollback schema changes',
      (raw.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'should_rollback'").get() as { n: number }).n === 0
    )
    check('original data unchanged', (raw.prepare('SELECT title FROM books').get() as { title: string }).title === '旧书样本')
    raw.close()
    const backups = listBackups(file)
    check('failed migration keeps usable backup', backups.length === 1 && backups[0].source === 'auto-migration')
    const validated = validateBackupFile(backups[0].path)
    check('failure backup validates', validated.schemaVersion === 0)
    const migrated = await initDatabase(file)
    check('subsequent migration succeeds', getSchemaVersion() === SCHEMA_VERSION)
    check('subsequent migration preserves data', (migrated.prepare('SELECT title FROM books').get() as { title: string }).title === '旧书样本')
    const originalDrift = before.length > 0
    check('fixture had content', originalDrift)
    closeDatabase()
  } finally {
    removeDir(dir)
  }
}

async function testBackupRestoreDelete(): Promise<void> {
  console.log('backup create / restore / validation / delete')
  const dir = tempDir()
  try {
    const file = path.join(dir, 'jingyu.db')
    const db = await initDatabase(file)
    db.prepare(
      `INSERT INTO books (id, title, author, format, file_path, file_hash, original_filename, file_size, imported_at)
       VALUES ('book-a', '原书', '作者', 'txt', '/tmp/a.txt', 'hash-a', 'a.txt', 10, 1)`
    ).run()
    const backup = await createBackup('manual')
    check('manual backup returned', !!backup && backup.source === 'manual' && backup.schemaVersion === SCHEMA_VERSION)
    check('manual backup exists', !!backup && fs.existsSync(backup.path) && backup.size > 0)

    db.prepare("UPDATE books SET title = '修改后' WHERE id = 'book-a'").run()
    db.prepare(
      `INSERT INTO books (id, title, author, format, file_path, file_hash, original_filename, file_size, imported_at)
       VALUES ('book-b', '新增书', '作者', 'txt', '/tmp/b.txt', 'hash-b', 'b.txt', 10, 2)`
    ).run()
    check('mutation applied', (db.prepare("SELECT title FROM books WHERE id = 'book-a'").get() as { title: string }).title === '修改后')

    const restored = await restoreBackup(backup!.id)
    check('restore result version', restored.schemaVersion === SCHEMA_VERSION)
    const db2 = getDb()
    check('restore data matches backup', (db2.prepare("SELECT title FROM books WHERE id = 'book-a'").get() as { title: string }).title === '原书')
    check('restore removes post-backup rows', (db2.prepare('SELECT COUNT(*) AS n FROM books').get() as { n: number }).n === 1)
    check('safety backup created', restored.safetyBackup?.source === 'auto-restore')
    check(
      'integrity after restore',
      ((db2.pragma('integrity_check') as { integrity_check: string }[])[0]?.integrity_check ?? '') === 'ok'
    )
    const safety = listBackups().find((item) => item.id === restored.safetyBackup?.id)
    check('safety backup listed', !!safety)
    const safetyPath = safety!.path

    const reverted = await restoreBackup(safety!.id)
    const db3 = getDb()
    check('safety backup restorable', (db3.prepare("SELECT title FROM books WHERE id = 'book-a'").get() as { title: string }).title === '修改后')
    check('safety restore keeps added row', (db3.prepare('SELECT COUNT(*) AS n FROM books').get() as { n: number }).n === 2)
    check('second safety backup exists', reverted.safetyBackup?.source === 'auto-restore')

    const leftovers = fs.readdirSync(dir).filter((name) => name.includes('.restore-'))
    check('no restore temp leftovers', leftovers.length === 0, leftovers.join(','))
    check('safety backup file still exists', fs.existsSync(safetyPath))

    const state = listBackupState()
    check('state summarizes backups', state.schemaVersion === SCHEMA_VERSION && state.backups.length >= 3 && state.totalBytes > 0)

    const countBeforeInvalid = listBackups().length
    const corrupt = path.join(dir, 'bad-corrupt.db')
    fs.writeFileSync(corrupt, Buffer.from('this is not sqlite at all'))
    let corruptMsg = ''
    try {
      validateBackupFile(corrupt)
    } catch (error) {
      corruptMsg = (error as Error).message
    }
    check('non-sqlite rejected', corruptMsg.includes('不是有效的 SQLite 数据库'), corruptMsg)

    const emptyFile = path.join(dir, 'bad-empty.db')
    const emptyDb = new Database(emptyFile)
    emptyDb.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
    emptyDb.close()
    let missingMsg = ''
    try {
      validateBackupFile(emptyFile)
    } catch (error) {
      missingMsg = (error as Error).message
    }
    check('missing tables rejected', missingMsg.includes('缺少关键数据表'), missingMsg)

    const truncated = path.join(dir, 'bad-truncated.db')
    const validBytes = fs.readFileSync(backup!.path)
    fs.writeFileSync(truncated, validBytes.subarray(0, Math.min(100, validBytes.length)))
    let truncMsg = ''
    try {
      validateBackupFile(truncated)
    } catch (error) {
      truncMsg = (error as Error).message
    }
    check('truncated backup rejected', truncMsg.includes('备份文件'), truncMsg)

    const corruptBackup = await createBackup('manual')
    fs.writeFileSync(corruptBackup!.path, Buffer.from('broken backup'))
    const beforeInvalid = getDb().prepare("SELECT title FROM books WHERE id = 'book-a'").get() as { title: string }
    let restoreMsg = ''
    try {
      await restoreBackup(corruptBackup!.id)
    } catch (error) {
      restoreMsg = (error as Error).message
    }
    check('corrupt backup restore rejected', restoreMsg.includes('不是有效的 SQLite 数据库'), restoreMsg)
    const afterInvalid = getDb().prepare("SELECT title FROM books WHERE id = 'book-a'").get() as { title: string }
    check('rejected restore keeps current data', afterInvalid.title === beforeInvalid.title)
    check('rejected restore keeps backup count', listBackups().length === countBeforeInvalid + 1)

    deleteBackup(corruptBackup!.id)
    check('delete removes corrupted backup', !fs.existsSync(corruptBackup!.path) && !listBackups().some((item) => item.id === corruptBackup!.id))

    const removable = backup!
    deleteBackup(removable.id)
    check('delete removes listed backup', !fs.existsSync(removable.path))
    closeDatabase()
  } finally {
    removeDir(dir)
  }
}

async function testRetentionCleanup(): Promise<void> {
  console.log('retention + cleanup')
  const dir = tempDir()
  try {
    const file = path.join(dir, 'jingyu.db')
    const db = await initDatabase(file)
    const created: string[] = []
    for (let i = 0; i < 6; i++) {
      await sleep(3)
      const backup = await createBackup('manual', { prune: false })
      created.push(backup!.id)
    }
    const legacyName = 'jingyu.db.backup-20200101T010203'
    fs.writeFileSync(path.join(dir, legacyName), fs.readFileSync(path.join(dir, created[0])))
    const userManualName = 'jingyu.db.backup-user-manual'
    fs.writeFileSync(path.join(dir, userManualName), 'user file keep me')
    const unrelatedName = 'backup-notes.txt'
    fs.writeFileSync(path.join(dir, unrelatedName), 'notes')

    const all = listBackups()
    check('legacy timestamp backup listed', all.some((item) => item.name === legacyName && item.source === 'legacy'))
    check('user manual backup not listed', !all.some((item) => item.name === userManualName))

    const preview = previewBackupCleanup(3)
    check('cleanup preview counts removable', preview.keep === 3 && preview.removable.length === all.length - 3 && preview.removableBytes > 0, JSON.stringify({ keep: preview.keep, removable: preview.removable.length, total: all.length }))
    check('cleanup preview keeps newest 3', preview.kept === 3)
    check('cleanup preview includes legacy', preview.removable.some((item) => item.name === legacyName))

    const result = cleanupBackups(3)
    check('cleanup removes expected count', result.removed.length === preview.removable.length && result.freedBytes === preview.removableBytes)
    check('cleanup keeps exactly 3 app backups', listBackups().length === 3)
    check('newest backups preserved', created.slice(-3).every((id) => listBackups().some((item) => item.id === id)))
    check('legacy backup deleted', !fs.existsSync(path.join(dir, legacyName)))
    check('user manual file preserved', fs.readFileSync(path.join(dir, userManualName), 'utf8') === 'user file keep me')
    check('unrelated file preserved', fs.existsSync(path.join(dir, unrelatedName)))
    check('current db preserved', fs.existsSync(file) && getSchemaVersion() === SCHEMA_VERSION)

    const app = db.prepare("SELECT value FROM settings WHERE key = 'app'").get() as { value: string } | undefined
    const settings = app ? (JSON.parse(app.value) as Record<string, unknown>) : {}
    settings.backupRetention = 2
    db.prepare(
      "INSERT INTO settings (key, value) VALUES ('app', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
    ).run(JSON.stringify(settings))
    await sleep(3)
    const auto = await createBackup('manual')
    check('create backup auto-prunes to retention', listBackups().length === 2 && listBackups().some((item) => item.id === auto!.id))
    check('delete refuses unknown id', (() => {
      try {
        deleteBackup('not-exist')
        return false
      } catch (error) {
        return (error as Error).message.includes('备份不存在')
      }
    })())
    closeDatabase()
  } finally {
    removeDir(dir)
  }
}

async function main(): Promise<void> {
  await testLegacyMigration()
  await testMigrationFailure()
  await testBackupRestoreDelete()
  await testRetentionCleanup()
  console.log(failures === 0 ? '\nDB SELFTEST ALL PASS' : `\n${failures} DB SELFTEST FAILURES`)
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((error) => {
  console.error(error)
  try {
    closeDatabase()
  } catch {
    /* ignore */
  }
  process.exit(1)
})
