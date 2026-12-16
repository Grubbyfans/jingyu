/* End-to-end check for MOBI / AZW3 import and TOC jump.
 * Runs the real Electron app with an isolated userData directory, imports a
 * MOBI and an AZW3 sample, verifies TOC mapping, jumps via the TOC panel and
 * captures screenshots into docs/screenshots/mobi.
 */
const { app } = require('electron')
const fs = require('fs')
const os = require('os')
const path = require('path')

const projectDir = path.join(__dirname, '..')
const shotsDir = path.join(projectDir, 'docs', 'screenshots', 'mobi')
const userData = process.env.E2E_DIR || path.join(os.tmpdir(), 'jingyu-e2e-mobi')
const mobi =
  process.env.E2E_MOBI || '/Users/zhou/book/唐诗三百首_顾青编注_zhelper-search.mobi'
const azw3 =
  process.env.E2E_AZW3 ||
  '/Users/zhou/book/魔兽世界官方作品全集（剧情小说 编年史 全26册）_公众号：三秋君_zhelper-search.azw3'
const missing = [mobi, azw3].filter((file) => !fs.existsSync(file))

if (missing.length > 0) {
  console.log('SKIP MOBI E2E: 缺少外部 MOBI / AZW3 样书，未执行导入与目录回归：')
  for (const file of missing) console.log(`  - ${file}`)
  console.log('可通过 E2E_MOBI / E2E_AZW3 环境变量指定本地样书路径后重新运行。')
  process.exit(0)
}

if (fs.existsSync(userData)) fs.rmSync(userData, { recursive: true, force: true })
fs.mkdirSync(userData, { recursive: true })
fs.mkdirSync(shotsDir, { recursive: true })
app.setPath('userData', userData)

function cleanup() {
  if (process.env.E2E_KEEP === '1') return
  try {
    fs.rmSync(userData, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const js = (win, code) => win.webContents.executeJavaScript(code, true)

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

async function shot(win, name) {
  const image = await win.webContents.capturePage()
  fs.writeFileSync(path.join(shotsDir, `${name}.png`), image.toPNG())
  console.log(`  png ${name}.png`)
}

async function main(win) {
  win.setSize(1280, 860)
  win.focus()
  await waitFor(win, '!!document.querySelector(".composer-input")', 20000, 'composer')

  const imported = await js(
    win,
    `window.api.library.importPaths(${JSON.stringify([mobi, azw3])})`
  )
  console.log('import', JSON.stringify(imported.failures))
  if (imported.results.length !== 2) throw new Error('import failed')
  const tang = imported.results.find((item) => item.book.format === 'mobi')
  const wow = imported.results.find((item) => item.book.format === 'azw3')
  console.log('books', tang.book.title, tang.book.author, wow.book.title, wow.book.author)

  const toc = await js(win, `window.api.library.toc(${JSON.stringify(tang.book.id)})`)
  const detail = await js(win, `window.api.library.get(${JSON.stringify(tang.book.id)})`)
  console.log('tang toc', toc.length, 'chapters', detail.chapters.length, 'resolved', toc.filter((e) => e.chapterIndex != null).length)
  const wowToc = await js(win, `window.api.library.toc(${JSON.stringify(wow.book.id)})`)
  const wowDetail = await js(win, `window.api.library.get(${JSON.stringify(wow.book.id)})`)
  console.log('wow toc', wowToc.length, 'chapters', wowDetail.chapters.length, 'resolved', wowToc.filter((e) => e.chapterIndex != null).length)

  const conv = await js(
    win,
    `window.api.conversations.create(${JSON.stringify(tang.book.id)}, '唐诗会话')`
  )
  await js(win, `window.api.settings.update({ lastConversationId: ${JSON.stringify(conv.id)} })`)
  await win.webContents.reload()
  await waitFor(win, '!!document.querySelector(".composer-input") && !document.querySelector(".composer-input").disabled', 20000, 'conversation loaded')
  await sleep(800)

  await js(win, `(()=>{const b=document.querySelector('button[aria-label="目录"]'); if(!b||b.disabled) return false; b.click(); return true})()`)
  await waitFor(win, `!!document.querySelector('.toc-panel')`, 8000, 'toc panel')
  await sleep(500)
  const count = await js(win, `document.querySelectorAll('.toc-item').length`)
  const levels = await js(
    win,
    `(()=>{const items=[...document.querySelectorAll('.toc-item')]; return items.slice(0,12).map(el=>el.textContent.trim()).join('|')})()`
  )
  console.log('toc page items', count, levels)
  await shot(win, 'toc-panel-mobi')

  const clicked = await js(
    win,
    `(()=>{const items=[...document.querySelectorAll('.toc-item')].filter(b=>!b.disabled); const el=items[Math.min(4, items.length-1)]; if(!el) return null; const text=el.textContent.trim(); el.click(); return text})()`
  )
  if (!clicked) throw new Error('no enabled toc item')
  console.log('clicked', clicked)
  await waitFor(win, `!document.querySelector('.toc-panel')`, 6000, 'panel closes')
  await sleep(1800)
  await shot(win, 'toc-jump-mobi')

  const state = await js(win, `window.api.conversations.get(${JSON.stringify(conv.id)})`)
  const history = await js(win, `window.api.chat.history(${JSON.stringify(conv.id)}, null, 20)`)
  const jump = history.messages.find((m) => m.role === 'user' && m.content.startsWith('跳转至'))
  console.log('state', state.chapterIndex, state.charOffset, 'jump', jump && jump.content)
  if (!jump) throw new Error('no jump message')
  if (state.chapterIndex < 1) throw new Error('chapter did not advance')

  await js(win, `(()=>{const b=document.querySelector('button[aria-label="目录"]'); if(b) b.click(); return true})()`)
  await waitFor(win, `!!document.querySelector('.toc-panel')`, 8000, 'toc reopen')
  await sleep(400)
  const active = await js(
    win,
    `(()=>{const el=document.querySelector('.toc-item.current'); return el?el.textContent.trim():''})()`
  )
  console.log('active toc items', active)
  await shot(win, 'toc-current-mobi')
  console.log('MOBI E2E PASS')
  return 0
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
      console.error('MOBI E2E ERROR', error)
      code = 1
    }
    setTimeout(() => {
      cleanup()
      app.exit(code)
    }, 500)
  })
})

process.on('uncaughtException', (error) => {
  console.error('UNCAUGHT', error)
  cleanup()
  app.exit(1)
})

require(path.join(projectDir, 'out', 'main', 'index.js'))
