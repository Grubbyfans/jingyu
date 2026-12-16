/* Database migration / backup / restore / cleanup E2E.
 * Runs the real Electron app against an isolated temporary userData directory
 * seeded with a legacy V0.1 database, and never touches real app data.
 */
const { app } = require('electron')
const Database = require('better-sqlite3')
const fs = require('fs')
const os = require('os')
const path = require('path')

const projectDir = path.join(__dirname, '..')
const userData = process.env.E2E_DIR || path.join(os.tmpdir(), 'jingyu-e2e-database')

if (fs.existsSync(userData)) fs.rmSync(userData, { recursive: true, force: true })
fs.mkdirSync(userData, { recursive: true })
app.setPath('userData', userData)

const dbFile = path.join(userData, 'jingyu.db')
const legacyBackupName = 'jingyu.db.backup-20200101T010203'
const userManualName = 'jingyu.db.backup-user-manual'
const notesName = 'backup-notes.txt'

function cleanup() {
  if (process.env.E2E_KEEP === '1') return
  try {
    fs.rmSync(userData, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
}

function seedLegacyDatabase() {
  const db = new Database(dbFile)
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
     VALUES ('legacy-book', '旧库样本', '旧作者', 'txt', '/tmp/legacy.txt', 'legacy-hash', 'utf-8', 'legacy.txt', 2048, 1700000000000)`
  ).run()
  db.prepare(
    `INSERT INTO chapters (book_id, idx, title, content, length)
     VALUES ('legacy-book', 0, '第一章', '第一章 旧库正文内容', 10)`
  ).run()
  db.prepare(
    `INSERT INTO conversations (id, book_id, title, chapter_index, char_offset, created_at, updated_at)
     VALUES ('legacy-conv', 'legacy-book', '旧会话', 0, 3, 1700000001000, 1700000002000)`
  ).run()
  db.prepare(
    `INSERT INTO messages (id, conversation_id, role, content, chapter_title, chapter_index, start_offset, end_offset, status, created_at)
     VALUES ('legacy-msg-1', 'legacy-conv', 'user', '旧提问', '第一章', 0, 0, 5, 'done', 1700000001500)`
  ).run()
  db.prepare(
    `INSERT INTO messages (id, conversation_id, role, content, chapter_title, chapter_index, start_offset, end_offset, status, created_at)
     VALUES ('legacy-msg-2', 'legacy-conv', 'assistant', '旧回复', '第一章', 0, 5, 7, 'done', 1700000001600)`
  ).run()
  db.prepare(
    `INSERT INTO settings (key, value) VALUES ('app', '{"fontSize":19,"theme":"light","backupRetention":3}')`
  ).run()
  db.prepare("INSERT INTO meta (key, value) VALUES ('history_migration', 'done')").run()
  db.pragma('user_version = 0')
  db.close()
  fs.copyFileSync(dbFile, path.join(userData, legacyBackupName))
  fs.writeFileSync(path.join(userData, userManualName), 'user manual backup must stay')
  fs.writeFileSync(path.join(userData, notesName), 'notes must stay')
}

seedLegacyDatabase()

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok, detail })
  console.log(`${ok ? '  ok ' : 'FAIL '} ${name}${detail ? ` :: ${detail}` : ''}`)
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function js(win, code) {
  return win.webContents.executeJavaScript(code, true)
}

async function waitFor(win, expr, timeout = 20000, label = expr) {
  const started = Date.now()
  let last = null
  while (Date.now() - started < timeout) {
    try {
      last = await js(win, expr)
      if (last) return last
    } catch (error) {
      last = String(error)
    }
    await sleep(120)
  }
  throw new Error(`timeout waiting: ${label} (last=${JSON.stringify(last)})`)
}

async function click(win, selector) {
  return js(win, `(()=>{
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return false;
    el.click();
    return true;
  })()`)
}

async function apiState(win) {
  return js(win, 'window.api.database.state()')
}

async function openDocumentsSettings(win) {
  await click(win, '[data-rail="documents"]')
  await waitFor(win, `!!document.querySelector('[data-db-backups]')`, 15000, 'documents settings')
  await waitFor(
    win,
    `document.querySelectorAll('[data-db-backup-row]').length > 0`,
    15000,
    'backup rows loaded'
  )
}

async function main(win) {
  win.setSize(1280, 920)
  win.focus()
  await waitFor(win, `!!document.querySelector('.composer-input')`, 20000, 'composer mounted')
  await sleep(400)

  const books = await js(win, 'window.api.library.list()')
  check('legacy book restored', books.some((book) => book.id === 'legacy-book' && book.title === '旧库样本'))
  const conv = await js(win, "window.api.conversations.get('legacy-conv')")
  check(
    'legacy conversation position preserved',
    conv.title === '旧会话' && conv.chapterIndex === 0 && conv.charOffset === 3,
    JSON.stringify({ title: conv.title, chapterIndex: conv.chapterIndex, charOffset: conv.charOffset })
  )
  const settings0 = await js(win, 'window.api.settings.get()')
  check(
    'legacy settings preserved',
    settings0.fontSize === 19 && settings0.theme === 'light' && settings0.backupRetention === 3,
    JSON.stringify({ fontSize: settings0.fontSize, theme: settings0.theme, retention: settings0.backupRetention })
  )

  await openDocumentsSettings(win)
  const state0 = await apiState(win)
  check(
    'auto migration backup + legacy backup listed',
    state0.schemaVersion === 1 &&
      state0.backups.some((item) => item.source === 'auto-migration') &&
      state0.backups.some((item) => item.source === 'legacy'),
    JSON.stringify(state0.backups.map((item) => `${item.source}:${item.name}`))
  )
  const summaryText = await js(win, `document.querySelector('[data-db-schema-version]')?.innerText || ''`)
  check(
    'settings shows schema, count and size',
    summaryText.includes('v1') && summaryText.includes('备份 2 份') && summaryText.includes('共'),
    summaryText
  )
  const groupText = await js(win, `document.querySelector('[data-db-backups]')?.innerText || ''`)
  check(
    'settings states restore scope',
    groupText.includes('books/') && groupText.includes('reflow/') && groupText.includes('仅备份 jingyu.db')
  )
  const legacyRowText = await js(
    win,
    `document.querySelector('[data-backup-source="legacy"]')?.innerText || ''`
  )
  check('legacy backup row rendered', legacyRowText.includes('旧版本备份') && legacyRowText.includes('旧版本结构'), legacyRowText)

  await click(win, '[data-db-backup-create]')
  await waitFor(
    win,
    `document.querySelectorAll('[data-db-backup-row]').length === 3`,
    15000,
    'manual backup row added'
  )
  const state1 = await apiState(win)
  const manualBackup = state1.backups.find((item) => item.source === 'manual')
  check('manual backup created from UI', !!manualBackup)
  const manualRowText = await js(
    win,
    `document.querySelector('[data-backup-id=${JSON.stringify(manualBackup.id)}]')?.innerText || ''`
  )
  check('manual backup row shows time/size/schema', manualRowText.includes('手动备份') && manualRowText.includes('结构 v1') && /B|KB|MB/.test(manualRowText), manualRowText)

  await js(win, `window.api.settings.update({ fontSize: 17 })`)
  await js(win, `window.api.conversations.rename('legacy-conv', '改名会话')`)
  const mutatedSettings = await js(win, 'window.api.settings.get()')
  const mutatedConv = await js(win, "window.api.conversations.get('legacy-conv')")
  check('data mutated before restore', mutatedSettings.fontSize === 17 && mutatedConv.title === '改名会话')

  await waitFor(win, `!document.querySelector('[data-db-backup-restore]')?.disabled`, 5000, 'restore enabled')
  await click(win, `[data-backup-id=${JSON.stringify(manualBackup.id)}] [data-db-backup-restore]`)
  await waitFor(win, `!!document.querySelector('.dialog')`, 8000, 'restore confirm dialog')
  const restoreDialogText = await js(win, `document.querySelector('.dialog')?.innerText || ''`)
  check(
    'restore confirm states scope and safety backup',
    restoreDialogText.includes('books/') && restoreDialogText.includes('reflow/') && restoreDialogText.includes('恢复前会自动备份'),
    restoreDialogText
  )
  await js(win, 'window.__e2eReloadMarker = 1')
  await click(win, '.dialog .btn.danger-solid')
  await waitFor(
    win,
    `!window.__e2eReloadMarker && !!document.querySelector('.composer-input')`,
    20000,
    'reload after UI restore'
  )
  const restoredSettings = await js(win, 'window.api.settings.get()')
  const restoredConv = await js(win, "window.api.conversations.get('legacy-conv')")
  check('UI restore restored data and settings', restoredSettings.fontSize === 19 && restoredConv.title === '旧会话')
  const state2 = await apiState(win)
  const safetyAfterFirst = state2.backups.find((item) => item.source === 'auto-restore')
  check('pre-restore safety backup created', !!safetyAfterFirst)

  await js(win, 'window.__e2eSafetyReloadMarker = 1')
  const safetyRestore = await js(
    win,
    `window.api.database.restoreBackup(${JSON.stringify(safetyAfterFirst.id)})`
  )
  check('safety backup restorable via API', safetyRestore && safetyRestore.schemaVersion === 1)
  await win.webContents.reload()
  await waitFor(
    win,
    `!window.__e2eSafetyReloadMarker && !!document.querySelector('.composer-input')`,
    20000,
    'reload after safety restore'
  )
  const safetySettings = await js(win, 'window.api.settings.get()')
  const safetyConv = await js(win, "window.api.conversations.get('legacy-conv')")
  check('safety restore returns mutated state', safetySettings.fontSize === 17 && safetyConv.title === '改名会话')

  await sleep(200)
  await openDocumentsSettings(win)
  await waitFor(
    win,
    `document.querySelectorAll('[data-db-backup-row]').length === 5`,
    15000,
    'five backups listed'
  )
  await click(win, '[data-db-retention="5"]')
  await sleep(200)
  await waitFor(
    win,
    `(() => { const el = document.querySelector('[data-db-retention="5"]'); return el && el.classList.contains('on') })()`,
    5000,
    'retention 5 selected'
  )
  const retention5 = await js(win, 'window.api.settings.get()')
  check('retention updated to 5 via UI', retention5.backupRetention === 5)
  await click(win, '[data-db-retention="3"]')
  await sleep(200)
  const retention3 = await js(win, 'window.api.settings.get()')
  check('retention updated to 3 via UI', retention3.backupRetention === 3)

  const beforeCleanup = await apiState(win)
  const removableExpected = beforeCleanup.backups.length - 3
  await waitFor(win, `!document.querySelector('[data-db-backup-cleanup]')?.disabled`, 5000, 'cleanup enabled')
  await click(win, '[data-db-backup-cleanup]')
  await waitFor(win, `!!document.querySelector('.dialog')`, 8000, 'cleanup confirm dialog')
  const cleanupDialogText = await js(win, `document.querySelector('.dialog')?.innerText || ''`)
  check(
    'cleanup confirm shows count, freed size and protections',
    cleanupDialogText.includes(`将删除 ${removableExpected} 份`) &&
      cleanupDialogText.includes('释放约') &&
      cleanupDialogText.includes('保留最近 3 份') &&
      cleanupDialogText.includes('不会删除当前数据库'),
    cleanupDialogText
  )
  await click(win, '.dialog .btn.danger-solid')
  await waitFor(
    win,
    `document.querySelectorAll('[data-db-backup-row]').length === 3`,
    15000,
    'cleanup leaves 3 rows'
  )
  const afterCleanup = await apiState(win)
  check('cleanup keeps newest retention count', afterCleanup.backups.length === 3)
  check('migration backup pruned as oldest', !afterCleanup.backups.some((item) => item.source === 'auto-migration'))
  check('newest manual backup kept', afterCleanup.backups.some((item) => item.id === manualBackup.id))
  check('legacy timestamp backup removed', !fs.existsSync(path.join(userData, legacyBackupName)))
  check('user manual file preserved', fs.existsSync(path.join(userData, userManualName)))
  check('unrelated file preserved', fs.existsSync(path.join(userData, notesName)))

  await waitFor(win, `!document.querySelector('[data-db-backup-create]')?.disabled`, 5000, 'create enabled again')
  await click(win, '[data-db-backup-create]')
  await sleep(400)
  const stateAfterNew = await apiState(win)
  const newest = stateAfterNew.backups[0]
  check('new backup auto-prunes to retention', stateAfterNew.backups.length === 3 && newest.source === 'manual', JSON.stringify(stateAfterNew.backups.map((item) => item.id)))
  fs.writeFileSync(newest.path, 'corrupted backup bytes')

  await waitFor(win, `!document.querySelector('[data-db-backup-restore]')?.disabled`, 5000, 'restore enabled 2')
  await click(win, `[data-backup-id=${JSON.stringify(newest.id)}] [data-db-backup-restore]`)
  await waitFor(win, `!!document.querySelector('.dialog')`, 8000, 'corrupt restore confirm')
  await click(win, '.dialog .btn.danger-solid')
  await waitFor(
    win,
    `Array.from(document.querySelectorAll('.toast')).some((el) => el.innerText.includes('恢复数据库失败'))`,
    12000,
    'corrupt restore error toast'
  )
  const toastText = await js(
    win,
    `Array.from(document.querySelectorAll('.toast')).map((el) => el.innerText).join(' | ')`
  )
  check('corrupt backup rejected with clear toast', toastText.includes('不是有效的 SQLite 数据库'), toastText)
  const afterRejected = await apiState(win)
  const rejectedSettings = await js(win, 'window.api.settings.get()')
  const rejectedConv = await js(win, "window.api.conversations.get('legacy-conv')")
  check('rejected restore keeps current data', rejectedSettings.fontSize === 17 && rejectedConv.title === '改名会话')
  check('rejected restore keeps backup listed', afterRejected.backups.some((item) => item.id === newest.id))

  await waitFor(win, `!document.querySelector('[data-db-backup-delete]')?.disabled`, 5000, 'delete enabled')
  await click(win, `[data-backup-id=${JSON.stringify(newest.id)}] [data-db-backup-delete]`)
  await waitFor(win, `!!document.querySelector('.dialog')`, 8000, 'delete confirm dialog')
  const deleteDialogText = await js(win, `document.querySelector('.dialog')?.innerText || ''`)
  check('delete confirm explains irreversible action', deleteDialogText.includes('不可恢复'), deleteDialogText)
  await click(win, '.dialog .btn.danger-solid')
  await waitFor(
    win,
    `!document.querySelector('[data-backup-id=${JSON.stringify(newest.id)}]')`,
    10000,
    'corrupt backup row removed'
  )
  check('delete removes backup file', !fs.existsSync(newest.path))

  const leftovers = fs.readdirSync(userData).filter((name) => name.includes('.restore-'))
  check('no restore temp leftovers', leftovers.length === 0, leftovers.join(','))
  const verify = new Database(dbFile, { readonly: true })
  const integrity = verify.pragma('integrity_check')
  const version = Number(verify.pragma('user_version', { simple: true }))
  const bookCount = verify.prepare('SELECT COUNT(*) AS n FROM books').get().n
  const messageCount = verify.prepare('SELECT COUNT(*) AS n FROM messages').get().n
  verify.close()
  check(
    'final database integrity and data intact',
    version === 1 && bookCount === 1 && messageCount === 2 && integrity[0]?.integrity_check === 'ok',
    JSON.stringify({ version, bookCount, messageCount, integrity })
  )

  const failed = results.filter((item) => !item.ok)
  console.log(`\n${failed.length === 0 ? 'DATABASE E2E ALL PASS' : `${failed.length} DATABASE E2E FAILURES`}`)
  console.log(JSON.stringify({ userData, total: results.length, failed: failed.length }))
  return failed.length
}

let started = false
app.on('browser-window-created', (_event, win) => {
  if (started) return
  started = true
  win.webContents.once('did-finish-load', async () => {
    let code = 0
    try {
      code = await main(win)
    } catch (error) {
      console.error('DATABASE E2E ERROR', error)
      try {
        const diag = await js(
          win,
          `JSON.stringify({
            toasts: Array.from(document.querySelectorAll('.toast')).map((el) => el.innerText),
            dialogs: Array.from(document.querySelectorAll('.dialog')).map((el) => el.innerText),
            marker: window.__e2eReloadMarker,
            settingsOpen: !!document.querySelector('[data-db-backups]'),
            body: document.body.innerText.slice(0, 500)
          })`
        )
        console.error('DATABASE E2E DIAG', diag)
      } catch (diagError) {
        console.error('DATABASE E2E DIAG ERROR', diagError)
      }
      code = 1
    }
    setTimeout(() => {
      cleanup()
      app.exit(code === 0 ? 0 : 1)
    }, 500)
  })
})

process.on('uncaughtException', (error) => {
  console.error('UNCAUGHT', error)
  cleanup()
  app.exit(1)
})

require(path.join(projectDir, 'out', 'main', 'index.js'))
