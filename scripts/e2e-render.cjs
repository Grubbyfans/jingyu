/* 隐藏渲染窗口专项 E2E：
 * 矢量插图 / 公式 / 表格栅格化，旋转与 CropBox，混合位图，
 * 隐藏窗口异常退出恢复、内存回收、阅读流畅度、EPUB 图片完整性、
 * 损坏 PDF、模型缺失与不可写磁盘回退。
 */
const { app, BrowserWindow } = require('electron')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFileSync } = require('child_process')

const projectDir = path.join(__dirname, '..')
const userData = process.env.E2E_RENDER_DIR || path.join(os.tmpdir(), 'jingyu-e2e-render')
const fixturesDir = process.env.E2E_FIXTURES || path.join(os.tmpdir(), 'jingyu-fixtures')
const modelDir = path.join(projectDir, 'resources', 'models', 'ppocr-v6-small')
const modelBackup = `${modelDir}.e2e-backup`

if (fs.existsSync(userData)) fs.rmSync(userData, { recursive: true, force: true })
fs.mkdirSync(userData, { recursive: true })
app.setPath('userData', userData)

function cleanup() {
  if (process.env.E2E_KEEP === '1') return
  try {
    fs.rmSync(userData, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
}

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
    await sleep(150)
  }
  throw new Error(`timeout waiting: ${label} (last=${JSON.stringify(last)})`)
}

async function status(win, bookId) {
  return js(win, `window.api.reflow.status(${JSON.stringify(bookId)})`)
}

async function waitJob(win, bookId, timeout = 420000) {
  const started = Date.now()
  let last = null
  while (Date.now() - started < timeout) {
    last = await status(win, bookId)
    const job = last?.job
    if (job && ['completed', 'partial', 'failed', 'canceled'].includes(job.status)) return last
    await sleep(500)
  }
  throw new Error(`job timeout: ${JSON.stringify(last)}`)
}

function ensureFixtures() {
  if (!fs.existsSync(path.join(fixturesDir, 'vector-suite.pdf'))) {
    // 注意：Electron 主进程的 process.execPath 是 Electron 本体，
    // 这里必须使用系统 node 生成样本，避免再次启动应用实例
    execFileSync(process.env.NODE_BIN || 'node', [path.join(__dirname, 'make-vector-pdf.cjs'), fixturesDir], {
      stdio: 'inherit'
    })
  }
}

function findHiddenWindow() {
  return BrowserWindow.getAllWindows().find((win) => {
    try {
      return !win.isDestroyed() && win.webContents.getURL().includes('render.html')
    } catch {
      return false
    }
  })
}

let canvasModule = null
function loadCanvas() {
  if (!canvasModule) canvasModule = require('@napi-rs/canvas')
  return canvasModule
}

async function analyzeImage(file) {
  const { loadImage, createCanvas } = loadCanvas()
  const buffer = fs.readFileSync(file)
  const image = await loadImage(buffer)
  const canvas = createCanvas(image.width, image.height)
  const ctx = canvas.getContext('2d')
  ctx.drawImage(image, 0, 0)
  const data = ctx.getImageData(0, 0, image.width, image.height).data
  let nonWhite = 0
  let blue = 0
  for (let i = 0; i < data.length; i += 4) {
    const luminance = data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114
    if (luminance < 244) nonWhite++
    if (data[i + 2] > data[i] + 40 && data[i + 2] > 90) blue++
  }
  const pixels = image.width * image.height
  return {
    width: image.width,
    height: image.height,
    bytes: buffer.length,
    png: buffer[0] === 0x89 && buffer[1] === 0x50,
    jpeg: buffer[0] === 0xff && buffer[1] === 0xd8,
    nonWhiteRatio: nonWhite / pixels,
    blueRatio: blue / pixels
  }
}

async function readManifest(bookId, version) {
  const dir = path.join(userData, 'reflow', bookId, version)
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'))
  return { dir, manifest }
}

async function main(win) {
  console.log('[render-e2e] start')
  ensureFixtures()
  console.log('[render-e2e] fixtures ready')
  win.setSize(1360, 940)
  win.focus()
  await waitFor(win, '!!document.querySelector(".composer-input")', 20000, 'composer mounted')
  console.log('[render-e2e] composer mounted')

  const suitePath = path.join(fixturesDir, 'vector-suite.pdf')
  const manyPath = path.join(fixturesDir, 'vector-many.pdf')
  const corruptPath = path.join(fixturesDir, 'corrupt.pdf')

  const imported = await js(
    win,
    `window.api.library.importPaths(${JSON.stringify([suitePath, manyPath, corruptPath])})`
  )
  const suiteBook = imported.results.find((item) => /vector-suite/.test(item.book.originalFilename))
  const manyBook = imported.results.find((item) => /vector-many/.test(item.book.originalFilename))
  check('import vector fixtures', !!suiteBook && !!manyBook, JSON.stringify(imported.failures.map((f) => f.message)))
  check('suite page count parsed', suiteBook?.book.pageCount === 6, String(suiteBook?.book.pageCount))
  check(
    'corrupt pdf rejected safely',
    imported.failures.some((item) => /vector|corrupt|PDF|无效|损坏/i.test(item.message)),
    JSON.stringify(imported.failures.map((f) => f.message))
  )
  if (!suiteBook || !manyBook) throw new Error('fixture import failed')

  const book = suiteBook.book
  const conv = await js(
    win,
    `window.api.conversations.create(${JSON.stringify(book.id)}, '渲染测试会话')`
  )
  await js(
    win,
    `window.api.settings.update({ lastConversationId: ${JSON.stringify(conv.id)}, theme: 'light' })`
  )

  // 1. 矢量插图 / 公式 / 表格
  await js(
    win,
    `window.api.reflow.start(${JSON.stringify(book.id)}, {range:{kind:'range',startPage:0,endPage:5}})`
  )
  const suiteDone = await waitJob(win, book.id)
  check(
    'vector job finished without page failure',
    suiteDone.job.status === 'completed' && suiteDone.failedPages === 0,
    JSON.stringify({ status: suiteDone.job.status, failed: suiteDone.failedPages, pages: suiteDone.pages })
  )
  check('artifact covers 6 fixture pages', suiteDone.pages === 6, String(suiteDone.pages))

  const { dir: artifactDir, manifest } = await readManifest(book.id, suiteDone.version)
  const images = manifest.images || []
  const roles = images.reduce((map, image) => {
    map[image.role] = (map[image.role] || 0) + 1
    return map
  }, {})
  check(
    'vector illustration image rendered',
    images.some((image) => image.role === 'image' && image.page === 0),
    JSON.stringify(roles)
  )
  check('formula region rendered', (roles.formula || 0) >= 1, JSON.stringify(roles))
  check('table region rendered', (roles.table || 0) >= 1, JSON.stringify(roles))
  check(
    'rotated page rendered',
    images.some((image) => image.page === 3),
    JSON.stringify(images.filter((image) => image.page === 3))
  )
  check(
    'cropbox page rendered',
    images.some((image) => image.page === 4),
    JSON.stringify(images.filter((image) => image.page === 4))
  )
  check(
    'mixed bitmap and vector page rendered',
    images.some((image) => image.page === 5),
    JSON.stringify(images.filter((image) => image.page === 5))
  )

  let blankImages = 0
  const analyses = []
  for (const image of images) {
    const file = path.join(artifactDir, 'images', image.file)
    if (!fs.existsSync(file)) {
      blankImages++
      continue
    }
    const analysis = await analyzeImage(file)
    analyses.push({ page: image.page, role: image.role, ...analysis })
    if (!analysis.png && !analysis.jpeg) blankImages++
    if (analysis.nonWhiteRatio < 0.002 || analysis.width < 24 || analysis.height < 16) blankImages++
    if (analysis.bytes < 1024) blankImages++
  }
  check('all rendered images non-blank', images.length > 0 && blankImages === 0, `${blankImages}/${images.length}`)
  const vectorImage = analyses.find((item) => item.page === 0 && item.role === 'image')
  check(
    'vector illustration contains expected ink',
    !!vectorImage && vectorImage.blueRatio > 0.004,
    JSON.stringify(vectorImage)
  )
  check(
    'unrotated illustration keeps landscape aspect',
    !!vectorImage && vectorImage.width / vectorImage.height > 1.05,
    vectorImage ? `${vectorImage.width}x${vectorImage.height}` : 'none'
  )
  const rotatedImage = analyses.find((item) => item.page === 3)
  check(
    'rotated page swaps aspect ratio',
    !!rotatedImage && rotatedImage.height / rotatedImage.width > 1.05,
    rotatedImage ? `${rotatedImage.width}x${rotatedImage.height}` : 'none'
  )

  const chapterMetas = await js(win, `window.api.reflow.chapters(${JSON.stringify(book.id)})`)
  const allBlocks = []
  for (const meta of chapterMetas || []) {
    const chapter = await js(
      win,
      `window.api.reflow.chapter(${JSON.stringify(book.id)}, ${Number(meta.index)})`
    )
    allBlocks.push(...(chapter?.blocks || []))
  }
  const bodyText = allBlocks
    .filter((block) => block.type === 'paragraph' || block.type === 'heading')
    .map((block) => block.text || '')
    .join('\n')
  check(
    'formula lines not duplicated in body',
    /Formula benchmark page/.test(bodyText) && !/= 42/.test(bodyText) && !/= 23/.test(bodyText),
    bodyText.replace(/\s+/g, ' ').slice(0, 160)
  )
  check('table text replaced by image', !/R1C1/.test(bodyText), bodyText.replace(/\s+/g, ' ').slice(0, 160))
  check(
    'png for text regions and jpeg for photos',
    images.every((image) => (image.role === 'image' ? /\.(png|jpg)$/.test(image.file) : /\.png$/.test(image.file))) &&
      images.some((image) => image.role === 'formula' && /\.png$/.test(image.file)) &&
      images.some((image) => /\.jpg$/.test(image.file)),
    images.map((image) => `${image.role}:${image.file.split('.').pop()}`).join(',')
  )

  // EPUB 图片完整性 + EPUBCheck
  const JSZip = require('jszip')
  const epubPath = path.join(artifactDir, 'book.epub')
  const zip = await JSZip.loadAsync(fs.readFileSync(epubPath))
  const epubImages = Object.keys(zip.files).filter(
    (name) => /^OEBPS\/images\/[^/]+\.(png|jpe?g|gif|svg)$/i.test(name)
  )
  check(
    'epub contains every rendered image',
    epubImages.length === images.length && epubImages.length > 0,
    `${epubImages.length}/${images.length}`
  )
  let epubImageBytes = 0
  for (const name of epubImages) {
    epubImageBytes += (await zip.files[name].async('nodebuffer')).length
  }
  check('epub images are not empty', epubImageBytes > 4096, String(epubImageBytes))
  const chapterFiles = Object.keys(zip.files).filter((name) => /^OEBPS\/text\/chapter-.*\.xhtml$/.test(name))
  const missingRefs = []
  for (const name of chapterFiles) {
    const html = await zip.files[name].async('string')
    const refs = [...html.matchAll(/src="\.\.\/images\/([^"]+)"/g)].map((match) => match[1])
    for (const ref of refs) {
      if (!zip.files[`OEBPS/images/${ref}`]) missingRefs.push(ref)
    }
  }
  check('epub chapter image references resolve', missingRefs.length === 0, missingRefs.join(','))
  try {
    const output = execFileSync('/opt/homebrew/bin/epubcheck', [epubPath], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    })
    check('EPUBCheck passes', /0 errors/.test(output) || /No errors/.test(output), output.split('\n').slice(-2).join(' '))
  } catch (error) {
    const output = `${error.stdout || ''}${error.stderr || ''}`
    check('EPUBCheck passes', false, output.split('\n').slice(-3).join(' '))
  }

  // 2. 隐藏窗口异常退出恢复 + 内存回收 + 阅读流畅度
  const many = manyBook.book
  await js(
    win,
    `window.api.reflow.start(${JSON.stringify(many.id)}, {range:{kind:'range',startPage:0,endPage:55}})`
  )
  const hiddenPids = new Set()
  let maxHiddenMemoryMb = 0
  const latencies = []
  let crashIssued = false
  const startedAt = Date.now()
  let manyStatus = await status(win, many.id)
  while (Date.now() - startedAt < 420000) {
    manyStatus = await status(win, many.id)
    const job = manyStatus.job
    const hidden = findHiddenWindow()
    if (hidden) {
      try {
        const pid = hidden.webContents.getOSProcessId()
        hiddenPids.add(pid)
        const metric = app.getAppMetrics().find((item) => item.pid === pid)
        if (metric) maxHiddenMemoryMb = Math.max(maxHiddenMemoryMb, metric.memory.workingSetSize / 1024)
        if (!crashIssued && hiddenPids.size >= 1) {
          crashIssued = true
          hidden.webContents.forcefullyCrashRenderer()
        }
      } catch {
        /* 窗口可能在回收过程中被销毁 */
      }
    }
    if (job && ['completed', 'partial', 'failed', 'canceled'].includes(job.status)) break
    const t0 = Date.now()
    await js(win, '1 + 1')
    latencies.push(Date.now() - t0)
    await sleep(200)
  }
  check('hidden renderer crash was injected', crashIssued, `pids=${[...hiddenPids].join(',')}`)
  check(
    'job recovered after renderer crash',
    manyStatus.job?.status === 'completed' || manyStatus.job?.status === 'partial',
    JSON.stringify({ status: manyStatus.job?.status, failed: manyStatus.failedPages, pages: manyStatus.pages })
  )
  check(
    'renderer recycled or recreated',
    hiddenPids.size >= 2,
    `distinct renderer pids=${[...hiddenPids].join(',')}`
  )
  check(
    'hidden renderer memory bounded',
    maxHiddenMemoryMb > 0 && maxHiddenMemoryMb < 1536,
    `${maxHiddenMemoryMb.toFixed(0)} MB`
  )
  latencies.sort((a, b) => a - b)
  const medianLatency = latencies[Math.floor(latencies.length / 2)] || 0
  check('reading stays responsive during reflow', latencies.length >= 5 && medianLatency < 300, `median ${medianLatency}ms / ${latencies.length}`)
  await sleep(1500)
  check('hidden renderer released after job', !findHiddenWindow(), 'window closed')

  // 3. 模型缺失：失败隔离且保留上一有效产物
  const beforeModel = await status(win, book.id)
  let modelFailure = null
  try {
    fs.renameSync(modelDir, modelBackup)
    await js(
      win,
      `window.api.reflow.start(${JSON.stringify(book.id)}, {range:{kind:'range',startPage:0,endPage:1},forceOcr:true})`
    )
    const missingModel = await waitJob(win, book.id, 180000)
    modelFailure = missingModel
    check(
      'missing OCR model fails safely',
      missingModel.job.status === 'failed',
      `${missingModel.job.status} :: ${missingModel.job.error || ''}`
    )
    check(
      'previous artifact kept when OCR model missing',
      missingModel.hasArtifact === true && missingModel.version === beforeModel.version,
      `${missingModel.version} vs ${beforeModel.version}`
    )
    check('job failure does not delete OCR pages', missingModel.hasOcrData === true, String(missingModel.hasOcrData))
  } finally {
    if (fs.existsSync(modelBackup)) fs.renameSync(modelBackup, modelDir)
  }
  void modelFailure

  // 4. 不可写磁盘：任务失败但旧版本保留
  const reflowBookDir = path.join(userData, 'reflow', book.id)
  const beforeDisk = await status(win, book.id)
  try {
    fs.chmodSync(reflowBookDir, 0o555)
    await js(
      win,
      `window.api.reflow.start(${JSON.stringify(book.id)}, {range:{kind:'range',startPage:0,endPage:1}})`
   )
    const diskFailure = await waitJob(win, book.id, 180000)
    check('unwritable disk reports failure', diskFailure.job.status === 'failed', String(diskFailure.job?.error || ''))
    const afterDisk = await status(win, book.id)
    check(
      'previous artifact kept when disk unwritable',
      afterDisk.hasArtifact === true && afterDisk.version === beforeDisk.version,
      `${afterDisk.version} vs ${beforeDisk.version}`
    )
  } finally {
    fs.chmodSync(reflowBookDir, 0o755)
  }

  // 5. 加密 PDF 权限保护（模拟数据库加密标记）
  await js(win, `window.api.pdf.syncMeta(${JSON.stringify(book.id)}, 6, true)`)
  const encryptedError = await js(
    win,
    `window.api.reflow.start(${JSON.stringify(book.id)}, {range:{kind:'range',startPage:0,endPage:0}}).then(()=>'').catch(e=>String(e))`
  )
  check('encrypted PDF blocked', /加密/.test(encryptedError), encryptedError.slice(0, 120))
  await js(win, `window.api.pdf.syncMeta(${JSON.stringify(book.id)}, 6, false)`)

  // 清理
  await js(win, `window.api.conversations.remove(${JSON.stringify(conv.id)})`)
  await js(win, `window.api.library.deleteBook(${JSON.stringify(book.id)})`).catch(() => null)
  await js(win, `window.api.library.deleteBook(${JSON.stringify(many.id)})`).catch(() => null)

  const failed = results.filter((item) => !item.ok)
  console.log(`\n${failed.length === 0 ? 'RENDER E2E ALL PASS' : `${failed.length} RENDER E2E FAILURES`}`)
  console.log(
    JSON.stringify({
      userData,
      total: results.length,
      failed: failed.length,
      artifactDir,
      maxHiddenMemoryMb: Number(maxHiddenMemoryMb.toFixed(0))
    })
  )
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
      console.error('RENDER E2E ERROR', error)
      code = 1
    }
    setTimeout(() => {
      cleanup()
      app.exit(code === 0 ? 0 : 1)
    }, 800)
  })
})

process.on('uncaughtException', (error) => {
  console.error('UNCAUGHT', error)
  cleanup()
  app.exit(1)
})

require(path.join(projectDir, 'out', 'main', 'index.js'))
