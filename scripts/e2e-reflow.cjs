/* Reflow / OCR end-to-end check:
 * first-run dialog, detection, job progress, reflow reading, search,
 * bookmarks, original comparison, artifact persistence, EPUB pieces,
 * cleanup and book deletion.
 */
const { app } = require('electron')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { writeReflowFallbackPdf } = require('./make-vector-pdf.cjs')

const projectDir = path.join(__dirname, '..')
const shotsDir = path.join(projectDir, 'docs', 'screenshots', 'v0.6-reflow')
const userData = process.env.E2E_REFLOW_DIR || path.join(os.tmpdir(), 'jingyu-e2e-reflow')
const realPdfPath =
  process.env.E2E_PDF ||
  '/Users/zhou/book/毛泽东书信、言论选（苏联解密档案部分）_毛泽东_zhelper-search.pdf'
const fixturePdfPath = path.join(os.tmpdir(), 'jingyu-e2e-reflow-fallback.pdf')
const sampleMode = (process.env.E2E_REFLOW_SAMPLE || 'auto').toLowerCase()

function resolvePdf() {
  if (sampleMode === 'fixture') {
    writeReflowFallbackPdf(fixturePdfPath)
    console.log(`[e2e-reflow] using generated fixture PDF: ${fixturePdfPath}`)
    return { pdfPath: fixturePdfPath, generated: true }
  }
  if (fs.existsSync(realPdfPath)) {
    return { pdfPath: realPdfPath, generated: false }
  }
  console.log(
    `[e2e-reflow] SKIP real PDF sample (not found: ${realPdfPath}); falling back to generated fixture PDF`
  )
  writeReflowFallbackPdf(fixturePdfPath)
  return { pdfPath: fixturePdfPath, generated: true }
}

const { pdfPath, generated: generatedPdf } = resolvePdf()

if (fs.existsSync(userData)) fs.rmSync(userData, { recursive: true, force: true })
fs.mkdirSync(userData, { recursive: true })
fs.mkdirSync(shotsDir, { recursive: true })
app.setPath('userData', userData)

function cleanup() {
  if (process.env.E2E_KEEP === '1') return
  try {
    fs.rmSync(userData, { recursive: true, force: true })
    if (generatedPdf) fs.rmSync(fixturePdfPath, { force: true })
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

async function shot(win, name) {
  if (process.env.E2E_NO_SHOTS === '1') return
  const image = await win.webContents.capturePage()
  const file = path.join(shotsDir, `${name}.png`)
  fs.writeFileSync(file, image.toPNG())
  console.log(`  png ${name}.png`)
}

function setValueExpr(selector, value) {
  return `(()=>{
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return false;
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`
}

function pressEnterExpr(selector) {
  return `(()=>{
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return false;
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    return true;
  })()`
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
    await sleep(600)
  }
  throw new Error(`job timeout: ${JSON.stringify(last)}`)
}

async function main(win) {
  win.setSize(1360, 940)
  win.focus()
  await waitFor(win, '!!document.querySelector(".composer-input")', 20000, 'composer mounted')
  await sleep(400)

  if (!fs.existsSync(pdfPath)) throw new Error(`missing test pdf: ${pdfPath}`)
  const imported = await js(win, `window.api.library.importPaths(${JSON.stringify([pdfPath])})`)
  check('import pdf', imported.results.length === 1, JSON.stringify(imported.failures))
  if (!imported.results.length) throw new Error('pdf import failed')
  const book = imported.results[0].book
  const conv = await js(
    win,
    `window.api.conversations.create(${JSON.stringify(book.id)}, '重排测试会话')`
  )
  await js(
    win,
    `window.api.settings.update({ lastConversationId: ${JSON.stringify(conv.id)}, theme: 'light' })`
  )
  await win.webContents.reload()
  await waitFor(win, '!!document.querySelector("[data-pdf-start]")', 20000, 'pdf start card')
  await js(win, `document.querySelector('[data-pdf-start]').click()`)
  await waitFor(win, '!!document.querySelector("[data-pdf-reader]")', 15000, 'pdf reader')
  await waitFor(win, '!!document.querySelector(".pdf-page-shell")', 20000, 'pdf pages')
  await sleep(900)
  await shot(win, 'reflow-original-toolbar')

  // 1. 首次生成弹窗：选择指定范围，等待真实检测结果
  await js(win, `document.querySelector('[data-reflow-mode="reflow"]').click()`)
  await waitFor(win, '!!document.querySelector(".reflow-card")', 8000, 'reflow dialog')
  await js(win, `document.querySelector('[data-reflow-range="custom"]').click()`)
  await sleep(120)
  await js(win, setValueExpr('[data-reflow-start]', '21'))
  await js(win, setValueExpr('[data-reflow-end]', '23'))
  await waitFor(
    win,
    `(()=>{const card=document.querySelector('.reflow-card'); const b=document.querySelector('[data-reflow-start-submit]'); return !!card && !!b && !b.disabled && !card.innerText.includes('待检测') && !document.querySelector('.rf-detect')})()`,
    420000,
    'detection finished for 3 pages'
  )
  const dialogStats = await js(
    win,
    `(()=>{const card=document.querySelector('.reflow-card'); return {text:card?card.innerText.replace(/\\s+/g,' ').slice(0,420):'',detect:!!document.querySelector('.rf-detect'),disabled:document.querySelector('[data-reflow-start-submit]')?.disabled}})()`
  )
  check('dialog shows real page counts', /3/.test(dialogStats.text) && !dialogStats.detect, dialogStats.text)
  await shot(win, 'reflow-dialog-first-run')

  await js(win, `document.querySelector('[data-reflow-start-submit]').click()`)
  await waitFor(win, '!!document.querySelector(".job-pop")', 12000, 'job panel after start')
  const running = await js(win, `document.querySelector('.job-pop')?.innerText || ''`)
  check('job panel shows progress', /页|%/.test(running), running.replace(/\s+/g, ' ').slice(0, 160))
  await shot(win, 'reflow-job-progress')

  const firstDone = await waitJob(win, book.id)
  check(
    'reflow job finished',
    firstDone.job.status === 'completed' || firstDone.job.status === 'partial',
    firstDone.job.status
  )
  check('artifact available', firstDone.hasArtifact === true, JSON.stringify({ pages: firstDone.pages, chapters: firstDone.chapters }))
  check('artifact covers 3 pages', firstDone.pages === 3, String(firstDone.pages))
  const version = firstDone.version
  if (!version) throw new Error(`no artifact version (job error: ${firstDone.job?.error})`)
  const artifactDir = path.join(userData, 'reflow', book.id, version)
  check('artifact directory persisted', fs.existsSync(artifactDir), artifactDir)
  check('EPUB generated', fs.existsSync(path.join(artifactDir, 'book.epub')), '')
  check('mapping data generated', fs.existsSync(path.join(artifactDir, 'map.json')), '')
  check('manifest generated', fs.existsSync(path.join(artifactDir, 'manifest.json')), '')

  // 2. 进入重排阅读
  await js(win, `document.querySelector('.job-close')?.click()`)
  await js(win, `document.querySelector('[data-reflow-mode="reflow"]').click()`)
  await waitFor(win, '!!document.querySelector("[data-reflow-reader]")', 15000, 'reflow reader')
  await waitFor(
    win,
    `!!document.querySelector('.rf-para, .rf-heading, .rf-missing')`,
    20000,
    'reflow content'
  )
  await sleep(500)
  const content = await js(
    win,
    `(()=>{const reader=document.querySelector('[data-reflow-reader]'); const paras=[...reader.querySelectorAll('.rf-para')]; const blocks=[...reader.querySelectorAll('.rf-unit')]; const images=reader.querySelectorAll('.rf-figure img'); return {paras:paras.length,blocks:blocks.length,images:images.length,missing:reader.querySelectorAll('.rf-missing').length,text:paras[0]?.innerText.slice(0,120)||'',title:reader.querySelector('.rf-chapter-title')?.innerText||''}})()`
  )
  check('reflow content rendered', content.blocks > 0, JSON.stringify(content))
  check('reflow paragraphs restored', content.paras > 0 || content.missing > 0, content.text)
  await shot(win, 'reflow-reader')

  // 4. 查看原页与返回重排位置
  await js(win, `document.querySelector('.rf-para')?.scrollIntoView({block:'center'})`)
  await sleep(900)
  const originalClickable = await js(win, `(()=>{const b=document.querySelector('[data-reflow-view-original]'); return !!b && !b.disabled})()`)
  check('view original available', originalClickable, '')
  await js(win, `document.querySelector('[data-reflow-view-original]').click()`)
  await waitFor(win, '!!document.querySelector("[data-reflow-return]")', 15000, 'return to reflow')
  const compared = await js(
    win,
    `(()=>{const input=document.querySelector('[data-pdf-page-input]'); const highlight=!!document.querySelector('.pdf-region-highlight'); const btn=document.querySelector('[data-reflow-return]')?.innerText||''; return {page:input?Number(input.value):null,highlight,btn}})()`
  )
  check('original page located', compared.page != null && compared.page >= 21 && compared.page <= 23, JSON.stringify(compared))
  check('return entry stays visible', /返回重排位置/.test(compared.btn), compared.btn)
  await sleep(2600)
  await shot(win, 'reflow-original-compare')
  await js(win, `document.querySelector('[data-reflow-return]').click()`)
  await waitFor(win, '!!document.querySelector("[data-reflow-reader]")', 15000, 'back to reflow')


  // 3. 目录 / 搜索 / 书签
  await js(win, `document.querySelector('[data-reflow-outline]').click()`)
  await waitFor(win, '!!document.querySelector(".rf-panel")', 5000, 'outline panel')
  const outline = await js(win, `document.querySelectorAll('.rf-outline-row').length`)
  check('outline lists chapters', outline > 0, String(outline))
  await shot(win, 'reflow-outline')
  await js(win, `document.querySelector('.rf-close').click()`)

  const keyword =
    (await js(
      win,
      `(document.querySelector('.rf-para')?.innerText || '${'的'}')
        .replace(/[^\u4e00-\u9fa5A-Za-z0-9]/g, '')
        .slice(0, 4)`
    )) || '的'
  await js(win, `document.querySelector('[data-reflow-search]').click()`)
  await waitFor(win, '!!document.querySelector(".rf-search-input")', 5000, 'search panel')
  await js(win, setValueExpr('.rf-search-input', keyword))
  await js(win, pressEnterExpr('.rf-search-input'))
  await sleep(600)
  const hits = await js(win, `document.querySelectorAll('.rf-search-hit').length`)
  check('full text search works', hits > 0, `${keyword} -> ${hits}`)
  await shot(win, 'reflow-search')
  if (hits > 0) await js(win, `document.querySelector('.rf-search-hit').click()`)
  await sleep(1800)

  await js(win, `document.querySelector('[data-reflow-bookmarks]').click()`)
  await waitFor(win, '!!document.querySelector(".rf-bookmark-add")', 5000, 'bookmark panel')
  await js(win, `document.querySelector('.rf-bookmark-add').click()`)
  await sleep(1200)
  const bookmarks = await js(win, `document.querySelectorAll('.rf-bookmark-item').length`)
  check('bookmark saved with page anchor', bookmarks > 0, String(bookmarks))
  await shot(win, 'reflow-bookmarks')
  await js(win, `document.querySelector('.rf-close').click()`)
  await sleep(900)
  const convWithBookmark = await js(
    win,
    `window.api.conversations.get(${JSON.stringify(conv.id)})`
  )
  check(
    'bookmark stores reflow target',
    convWithBookmark.pdfBookmarks.length > 0 &&
      convWithBookmark.pdfBookmarks[0].reflowChapter != null,
    JSON.stringify(convWithBookmark.pdfBookmarks.slice(0, 1))
  )

  // 5. 低置信度开关与更多菜单
  await js(win, `document.querySelector('[data-reflow-more]').click()`)
  await waitFor(win, '!!document.querySelector(".rf-pop")', 5000, 'more menu')
  await shot(win, 'reflow-more-menu')
  await js(win, `document.querySelectorAll('.rf-menu-item')[0].click()`)
  await sleep(300)
  await js(win, `document.querySelector('[data-reflow-more]').click()`)
  await sleep(200)
  await js(win, `document.querySelector('[data-reflow-more]').click()`)
  await waitFor(win, '!!document.querySelector(".rf-pop")', 5000, 'more menu reopened')

  // 6. 位置映射（双向）
  const located = await js(
    win,
    `window.api.reflow.locate(${JSON.stringify(book.id)}, 21, 0.2)`
  )
  check(
    'page -> reflow anchor',
    Number.isFinite(located.chapterIndex) && Number.isFinite(located.charOffset),
    JSON.stringify(located)
  )
  const back = await js(
    win,
    `window.api.reflow.original(${JSON.stringify(book.id)}, ${JSON.stringify(located.chapterIndex)}, ${JSON.stringify(located.charOffset)})`
  )
  check('reflow anchor -> page', back.page >= 20 && back.page <= 22, JSON.stringify(back))

  // 7. 书籍管理：重排数据菜单与真实占用
  await js(
    win,
    `(()=>{const items=[...document.querySelectorAll('.rf-menu-item')]; const target=items.find(i=>i.innerText.includes('重排数据')); target?.click(); return !!target})()`
  )
  await waitFor(win, '!!document.querySelector(".settings")', 8000, 'settings opened')
  await waitFor(win, '!!document.querySelector(".book-card")', 8000, 'book card')
  await js(win, `document.querySelector('.book-card .book-head').click()`)
  await waitFor(win, '!!document.querySelector(".reflow-book-info")', 12000, 'reflow data line')
  const bookInfo = await js(win, `document.querySelector('.reflow-book-info').innerText`)
  check('book management shows real sizes', /KB|MB|B/.test(bookInfo), bookInfo.replace(/\s+/g, ' '))
  await js(win, `document.querySelector('[data-reflow-menu]').click()`)
  await waitFor(win, '!!document.querySelector(".ctx-menu")', 5000, 'reflow data menu')
  await sleep(500)
  const menuText = await js(win, `document.querySelector('.ctx-menu').innerText`)
  check(
    'reflow data menu items',
    ['生成重排', '导出 EPUB', '清理 OCR 数据', '清理重排产物'].every((text) => menuText.includes(text)),
    menuText.replace(/\s+/g, ' ').slice(0, 200)
  )
  await sleep(2600)
  await shot(win, 'reflow-book-management')
  await js(win, `document.querySelector('.menu-layer')?.dispatchEvent(new MouseEvent('mousedown',{bubbles:true}))`)
  await js(win, `document.querySelector('.overlay')?.dispatchEvent(new MouseEvent('mousedown',{bubbles:true}))`)
  await sleep(400)

  // 7.5 暂停 / 继续
  await js(
    win,
    `window.api.reflow.start(${JSON.stringify(book.id)}, {range:{kind:'range',startPage:0,endPage:3},forceOcr:true})`
  )
  await sleep(180)
  await js(win, `window.api.reflow.pause(${JSON.stringify(book.id)})`)
  let pausedStatus = await status(win, book.id)
  for (let i = 0; i < 80; i++) {
    const st = pausedStatus.job?.status
    if (!st || st === 'paused' || ['completed', 'partial', 'failed'].includes(st)) break
    await sleep(250)
    pausedStatus = await status(win, book.id)
  }
  check('job pause recorded', pausedStatus.job?.status === 'paused', pausedStatus.job?.status)
  if (pausedStatus.job?.status === 'paused') {
    await js(win, `window.api.reflow.resume(${JSON.stringify(book.id)})`)
    await waitJob(win, book.id, 180000)
    check('job resumed after pause', true, '')
  }

  // 8. 重新生成取消时保留上一有效版本
  const baseline = await status(win, book.id)
  const baselineVersion = baseline.version
  const started = await js(
    win,
    `window.api.reflow.start(${JSON.stringify(book.id)}, {range:{kind:'range',startPage:20,endPage:40},forceOcr:true})`
  )
  check('regenerate job started', started.status === 'queued', started.status)
  await sleep(1200)
  const canceling = await js(win, `window.api.reflow.cancel(${JSON.stringify(book.id)})`)
  check('regenerate cancellation accepted', !!canceling, canceling?.status)
  await waitJob(win, book.id, 180000)
  const afterCancel = await status(win, book.id)
  check('old artifact kept after cancel', afterCancel.hasArtifact === true, afterCancel.version)
  check('active version unchanged', afterCancel.version === baselineVersion, `${afterCancel.version} vs ${baselineVersion}`)

  // 9. 清理 OCR 不影响重排产物
  const cleanedOcr = await js(win, `window.api.reflow.cleanupOcr(${JSON.stringify(book.id)})`)
  check('cleanup OCR keeps artifact', cleanedOcr.hasArtifact === true && cleanedOcr.hasOcrData === false, JSON.stringify(cleanedOcr))
  check(
    'artifact still on disk',
    fs.existsSync(path.join(userData, 'reflow', book.id, afterCancel.version, 'book.epub')),
    ''
  )

  // 10. 清理重排产物映射回原版
  await js(win, `window.api.reflow.saveProgress(${JSON.stringify(conv.id)}, {mode:'reflow', chapterIndex:0, charOffset:0, page:0, offset:0})`)
  const cleanedArtifacts = await js(
    win,
    `window.api.reflow.cleanupArtifacts(${JSON.stringify(book.id)})`
  )
  check('cleanup artifacts done', cleanedArtifacts.hasArtifact === false, JSON.stringify(cleanedArtifacts))
  check('artifact directory removed', !fs.existsSync(path.join(userData, 'reflow', book.id)), '')
  const afterCleanupConv = await js(
    win,
    `window.api.conversations.get(${JSON.stringify(conv.id)})`
  )
  check(
    'reading position mapped back to original',
    afterCleanupConv.readingMode === 'original' && afterCleanupConv.pdfPage < book.pageCount,
    JSON.stringify({ mode: afterCleanupConv.readingMode, page: afterCleanupConv.pdfPage })
  )

  // 11. 删除书籍清理衍生数据（保留会话保护规则）
  const blocked = await js(win, `window.api.library.deleteBook(${JSON.stringify(book.id)}).then(()=>null).catch(e=>String(e))`)
  check('book delete respects conversation protection', /会话/.test(blocked || ''), String(blocked).slice(0, 80))
  await js(win, `window.api.conversations.remove(${JSON.stringify(conv.id)})`)
  const deleted = await js(win, `window.api.library.deleteBook(${JSON.stringify(book.id)})`)
  check('book deleted', deleted.deleted === true, JSON.stringify(deleted))
  check('reflow dir gone', !fs.existsSync(path.join(userData, 'reflow', book.id)), '')

  const failed = results.filter((item) => !item.ok)
  console.log(`\n${failed.length === 0 ? 'REFLOW E2E ALL PASS' : `${failed.length} REFLOW E2E FAILURES`}`)
  console.log(
    JSON.stringify({
      userData,
      shotsDir,
      pdf: generatedPdf ? 'generated-fixture' : 'external-sample',
      bookId: book.id,
      conversationId: conv.id,
      pages: book.pageCount,
      total: results.length,
      failed: failed.length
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
      console.error('REFLOW E2E ERROR', error)
      try {
        await shot(win, 'reflow-e2e-failure')
      } catch {
        /* ignore */
      }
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
