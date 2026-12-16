/* OCR 任务崩溃恢复验证：
 * 第一阶段启动任务并在处理若干页后强杀主进程；
 * 第二阶段复用同一 userData 启动，验证任务自动恢复并保留已提交页面。
 */
const { app } = require('electron')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { writeReflowFallbackPdf } = require('./make-vector-pdf.cjs')

const projectDir = path.join(__dirname, '..')
const userData =
  process.env.E2E_REFLOW_CRASH_DIR || path.join(os.tmpdir(), 'jingyu-e2e-reflow-crash')
const realPdfPath =
  process.env.E2E_PDF ||
  '/Users/zhou/book/毛泽东书信、言论选（苏联解密档案部分）_毛泽东_zhelper-search.pdf'
const fixturePdfPath = path.join(os.tmpdir(), 'jingyu-e2e-reflow-crash-fallback.pdf')
const phase = process.env.CRASH_PHASE === 'resume' ? 'resume' : 'start'

function resolvePdf() {
  if ((process.env.E2E_REFLOW_SAMPLE || 'auto').toLowerCase() === 'fixture') {
    writeReflowFallbackPdf(fixturePdfPath)
    return { pdfPath: fixturePdfPath, generated: true }
  }
  if (fs.existsSync(realPdfPath)) return { pdfPath: realPdfPath, generated: false }
  console.log(
    `[e2e-reflow-crash] SKIP real PDF sample (not found: ${realPdfPath}); using generated fixture PDF`
  )
  writeReflowFallbackPdf(fixturePdfPath)
  return { pdfPath: fixturePdfPath, generated: true }
}

const { pdfPath, generated: generatedPdf } = resolvePdf()

if (phase === 'start' && fs.existsSync(userData)) fs.rmSync(userData, { recursive: true, force: true })
fs.mkdirSync(userData, { recursive: true })
app.setPath('userData', userData)

function cleanup() {
  if (phase !== 'resume' || process.env.E2E_KEEP === '1') return
  try {
    fs.rmSync(userData, { recursive: true, force: true })
    if (generatedPdf) fs.rmSync(fixturePdfPath, { force: true })
  } catch {
    /* ignore */
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function js(win, code) {
  return win.webContents.executeJavaScript(code, true)
}

async function status(win, bookId) {
  return js(win, `window.api.reflow.status(${JSON.stringify(bookId)})`)
}

async function waitFor(win, expr, timeout, label) {
  const started = Date.now()
  let last = null
  while (Date.now() - started < timeout) {
    try {
      last = await js(win, expr)
      if (last) return last
    } catch (error) {
      last = String(error)
    }
    await sleep(200)
  }
  throw new Error(`timeout waiting: ${label} (last=${JSON.stringify(last)})`)
}

async function main(win) {
  await waitFor(win, '!!document.querySelector(".composer-input")', 30000, 'app mounted')
  const imported = await js(win, `window.api.library.importPaths(${JSON.stringify([pdfPath])})`)
  const book = imported?.results?.[0]?.book
  if (!book) throw new Error('import failed: ' + JSON.stringify(imported?.failures))

  if (phase === 'start') {
    await js(win, `window.api.reflow.detect(${JSON.stringify(book.id)}, {kind:'range',startPage:20,endPage:29})`)
    await js(
      win,
      `window.api.reflow.start(${JSON.stringify(book.id)}, {range:{kind:'range',startPage:20,endPage:29},forceOcr:true})`
    )
    let st = null
    for (let i = 0; i < 300; i++) {
      st = await status(win, book.id)
      if ((st?.job?.processed ?? 0) >= 1) break
      await sleep(400)
    }
    console.log('CRASH before kill', JSON.stringify({ status: st?.job?.status, processed: st?.job?.processed, pages: st?.pages }))
    if ((st?.job?.processed ?? 0) < 1) throw new Error('no page processed before crash')
    console.log('CRASH killing main process')
    process.kill(process.pid, 'SIGKILL')
    return 0
  }

  const initial = await status(win, book.id)
  console.log('CRASH resume initial', JSON.stringify({ status: initial?.job?.status, processed: initial?.job?.processed, pages: initial?.pages }))
  let final = initial
  for (let i = 0; i < 900; i++) {
    final = await status(win, book.id)
    const job = final?.job
    if (job && ['completed', 'partial', 'failed', 'canceled'].includes(job.status)) break
    await sleep(400)
  }
  const job = final?.job
  const ok = job && ['completed', 'partial'].includes(job.status) && final.pages > 0
  console.log(`CRASH resume result ${ok ? 'PASS' : 'FAIL'}`, JSON.stringify({ status: job?.status, processed: job?.processed, failed: job?.failedPages, pages: final?.pages, bytes: final?.bytes }))
  return ok ? 0 : 1
}

let started = false
app.on('browser-window-created', (_event, win) => {
  if (started) return
  started = true
  win.webContents.once('did-finish-load', async () => {
    let code = 1
    try {
      code = await main(win)
    } catch (error) {
      console.error('CRASH E2E ERROR', error)
    }
    if (code === 0 && phase === 'resume') {
      setTimeout(() => {
        cleanup()
        app.exit(0)
      }, 500)
    } else if (code !== 0) {
      setTimeout(() => {
        cleanup()
        app.exit(1)
      }, 500)
    }
  })
})

process.on('uncaughtException', (error) => {
  console.error('UNCAUGHT', error)
  cleanup()
  app.exit(1)
})

require(path.join(projectDir, 'out', 'main', 'index.js'))
