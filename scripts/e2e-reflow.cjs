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
const { buildPdf, bitmapJpeg } = require('./make-reflow-fixtures.cjs')

const projectDir = path.join(__dirname, '..')
const shotsDir = path.join(projectDir, 'docs', 'screenshots', 'v0.6-reflow')
const userData = process.env.E2E_REFLOW_DIR || path.join(os.tmpdir(), 'jingyu-e2e-reflow')
const realPdfPath =
  process.env.E2E_PDF ||
  '/Users/zhou/book/毛泽东书信、言论选（苏联解密档案部分）_毛泽东_zhelper-search.pdf'
const fixturePdfPath = path.join(os.tmpdir(), 'jingyu-e2e-reflow-fallback.pdf')
const localTempFiles = []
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
    for (const file of localTempFiles) fs.rmSync(file, { force: true })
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

async function collectActiveBlocks(win, bookId) {
  const metas = await js(win, `window.api.reflow.chapters(${JSON.stringify(bookId)})`)
  const blocks = []
  for (const meta of metas) {
    const chapter = await js(
      win,
      `window.api.reflow.chapter(${JSON.stringify(bookId)}, ${JSON.stringify(meta.index)})`
    )
    if (chapter?.blocks) blocks.push(...chapter.blocks)
  }
  return { metas, blocks }
}

function blockSignature(block) {
  return {
    type: block.type,
    page: block.page,
    text: block.text ?? '',
    imageId: block.imageId ?? null
  }
}

function createLocalRetryPdfPair() {
  const imageBytes = bitmapJpeg()
  const textLines = (startY, lines) =>
    lines
      .map((line, index) => `BT /F1 12 Tf 72 ${startY - index * 24} Td (${line}) Tj ET`)
      .join('\n')
  const page0Content = [
    textLines(720, [
      'Local retry opening page zero content.',
      'This stable page must remain unchanged after retry.'
    ]),
    'q 180 0 0 120 72 500 cm /Im1 Do Q'
  ].join('\n')
  const fixedPage1 = [
    textLines(720, [
      'Recovered page one content now readable.',
      'This paragraph returns to its original position.'
    ]),
    'q 180 0 0 120 72 500 cm /Im1 Do Q'
  ].join('\n')
  const brokenBase = 'not-a-valid-zlib-stream'
  // 损坏页对象比普通页多出 /Filter /FlateDecode 共 21 字节，需从内容流补回
  const brokenStreamTarget = fixedPage1.length - 21
  const brokenPage1 =
    brokenBase.length + 2 <= brokenStreamTarget
      ? `${brokenBase}\n%${'x'.repeat(brokenStreamTarget - brokenBase.length - 2)}`
      : brokenBase
  if (brokenPage1.length + 21 !== fixedPage1.length) {
    throw new Error('local retry fixture page 1 lengths differ')
  }
  const page2Content = textLines(720, [
    'Stable page two paragraph remains in place.',
    'Neighbor content must keep its exact wording.'
  ])
  const page3Broken = 'not-a-valid-zlib-stream'
  const page4Content = textLines(720, [
    'Stable page four closing paragraph.',
    'The final page remains readable around the failure.'
  ])
  const build = (fixed) =>
    buildPdf({
      pages: [
        {
          content: page0Content,
          images: [
            { name: 'Im1', data: imageBytes, width: 240, height: 160, filter: 'DCTDecode' }
          ]
        },
        {
          ...(fixed
            ? { content: fixedPage1 }
            : { brokenContent: brokenPage1 }),
          images: [
            { name: 'Im1', data: imageBytes, width: 240, height: 160, filter: 'DCTDecode' }
          ]
        },
        { content: page2Content },
        { brokenContent: page3Broken },
        { content: page4Content }
      ]
    })
  return { broken: build(false), fixed: build(true) }
}

async function testLocalRetry(win) {
  console.log('\nLOCAL RETRY E2E')
  const pair = createLocalRetryPdfPair()
  check(
    'local retry fixture broken/fixed byte length equal',
    pair.broken.length === pair.fixed.length,
    `${pair.broken.length} vs ${pair.fixed.length}`
  )
  const brokenPath = path.join(os.tmpdir(), `jingyu-e2e-local-retry-${process.pid}-broken.pdf`)
  const fixedPath = path.join(os.tmpdir(), `jingyu-e2e-local-retry-${process.pid}-fixed.pdf`)
  fs.writeFileSync(brokenPath, pair.broken)
  fs.writeFileSync(fixedPath, pair.fixed)
  localTempFiles.push(brokenPath, fixedPath)

  const imported = await js(win, `window.api.library.importPaths(${JSON.stringify([brokenPath])})`)
  check('local retry pdf imported', imported.results.length === 1, JSON.stringify(imported.failures))
  if (!imported.results.length) return
  const localBook = imported.results[0].book
  const localConv = await js(
    win,
    `window.api.conversations.create(${JSON.stringify(localBook.id)}, '局部重试测试会话')`
  )
  await js(
    win,
    `window.api.settings.update({ lastConversationId: ${JSON.stringify(localConv.id)}, theme: 'light' })`
  )
  await win.webContents.reload()
  await waitFor(win, '!!document.querySelector("[data-pdf-start]")', 20000, 'local pdf start card')
  await js(win, `document.querySelector('[data-pdf-start]').click()`)
  await waitFor(win, '!!document.querySelector("[data-pdf-reader]")', 15000, 'local pdf reader')
  await waitFor(win, '!!document.querySelector(".pdf-page-shell")', 20000, 'local pdf pages')

  await js(
    win,
    `window.api.reflow.start(${JSON.stringify(localBook.id)}, {range:{kind:'range',startPage:0,endPage:4}})`
  )
  const firstDone = await waitJob(win, localBook.id, 180000)
  const firstJob = firstDone.job
  const version0 = firstDone.version
  check(
    'initial job partial with two failed pages',
    firstJob?.status === 'partial' &&
      firstJob?.failedPages === 2 &&
      firstJob?.processed === 5 &&
      firstJob?.total === 5 &&
      firstJob?.targetPages === null,
    JSON.stringify(firstJob)
  )
  check(
    'first artifact published covering full range',
    firstDone.hasArtifact === true && firstDone.pages === 5 && !!version0,
    JSON.stringify({ version: version0, pages: firstDone.pages, stale: firstDone.stale })
  )
  if (!version0) return

  const initial = await collectActiveBlocks(win, localBook.id)
  const initialMissing = initial.blocks.filter((block) => block.type === 'missing')
  check(
    'initial missing blocks keep page order',
    initialMissing.map((block) => block.page).join(',') === '1,3',
    JSON.stringify(initialMissing.map((block) => block.page))
  )

  // 并发互斥：同一本书同时发起局部重试，仅一个任务被接受
  const concurrent = await js(
    win,
    `Promise.allSettled([
      window.api.reflow.retryPages(${JSON.stringify(localBook.id)}, [3]),
      window.api.reflow.retryPages(${JSON.stringify(localBook.id)}, [3])
    ]).then((items) => items.map((item) => item.status === 'fulfilled'
      ? { ok: true, job: item.value }
      : { ok: false, message: String(item.reason?.message || item.reason) }))`
  )
  check(
    'local retry queue is mutually exclusive',
    concurrent.filter((item) => item.ok).length === 1 &&
      concurrent.filter((item) => !item.ok).length === 1,
    JSON.stringify(concurrent.map((item) => (item.ok ? item.job?.id : item.message)).slice(0, 2))
  )
  const failedRetryDone = await waitFor(
    win,
    `(async()=>{const s=await window.api.reflow.status(${JSON.stringify(localBook.id)}); const j=s.job; return j && Array.isArray(j.targetPages) && j.targetPages.join(',') === '3' && j.processed === 1 && ['completed','partial','failed','canceled'].includes(j.status) ? s : null})()`,
    120000,
    'concurrent retry job finished'
  )
  check(
    'still-broken page retry fails without publishing',
    failedRetryDone.job.status === 'failed' &&
      failedRetryDone.job.failedPages === 1 &&
      failedRetryDone.job.total === 1 &&
      failedRetryDone.job.rangeStart === 0 &&
      failedRetryDone.job.rangeEnd === 4 &&
      failedRetryDone.version === version0,
    JSON.stringify(failedRetryDone.job)
  )
  check('failed retry keeps old active version', failedRetryDone.version === version0, failedRetryDone.version)

  // 用同长度同 mtime 的修复副本替换隔离 userData 内的 PDF 副本
  const localBookDetail = await js(win, `window.api.library.get(${JSON.stringify(localBook.id)})`)
  const importedStat = fs.statSync(localBookDetail.filePath)
  check('imported fixture copy matched generated size', importedStat.size === pair.broken.length, `${importedStat.size}`)
  fs.writeFileSync(localBookDetail.filePath, pair.fixed)
  const targetMtime =
    Number.isFinite(firstDone.sourceMtime) && firstDone.sourceMtime > 0
      ? Math.floor(firstDone.sourceMtime)
      : Math.floor(importedStat.mtimeMs)
  let mtimeAttempt = targetMtime
  for (let attempt = 0; attempt < 4; attempt++) {
    fs.utimesSync(localBookDetail.filePath, importedStat.atime, new Date(mtimeAttempt))
    const actual = Math.floor(fs.statSync(localBookDetail.filePath).mtimeMs)
    if (actual === targetMtime) break
    mtimeAttempt += targetMtime - actual
  }
  const beforeUi = await status(win, localBook.id)
  const repairedStat = fs.statSync(localBookDetail.filePath)
  check(
    'repaired source keeps artifact fresh',
    beforeUi.stale === false && beforeUi.version === version0,
    JSON.stringify({
      stale: beforeUi.stale,
      version: beforeUi.version,
      size: repairedStat.size,
      mtime: Math.floor(repairedStat.mtimeMs),
      expected: firstDone.sourceMtime
    })
  )

  const versionDir0 = path.join(userData, 'reflow', localBook.id, version0)
  const manifest0 = JSON.parse(fs.readFileSync(path.join(versionDir0, 'manifest.json'), 'utf8'))
  const page0Images0 = (manifest0.images || []).filter((item) => item.page === 0)
  const page0ImageBytes0 = page0Images0.map((item) =>
    fs.readFileSync(path.join(versionDir0, 'images', path.basename(item.file))).toString('base64')
  )
  check(
    'initial artifact contains page zero image',
    page0Images0.length > 0 && page0ImageBytes0.length === page0Images0.length,
    JSON.stringify(page0Images0.map((item) => item.id))
  )

  // 进入重排阅读，确认缺失块出现
  await js(win, `document.querySelector('[data-reflow-mode="reflow"]')?.click()`)
  await waitFor(win, '!!document.querySelector("[data-reflow-reader]")', 15000, 'local reflow reader')
  await waitFor(win, 'document.querySelectorAll(".rf-missing").length === 2', 20000, 'two missing blocks')
  const missingPagesBefore = await js(
    win,
    `[...document.querySelectorAll('.rf-missing')].map((el) => Number(el.dataset.page))`
  )
  check('reflow shows missing pages 1 and 3', missingPagesBefore.join(',') === '1,3', JSON.stringify(missingPagesBefore))
  const retryButtons = await js(
    win,
    `[...document.querySelectorAll('.rf-missing [data-reflow-retry-page]')].map((btn) => ({page:Number(btn.closest('.rf-missing')?.dataset.page), text:btn.innerText, disabled:btn.disabled}))`
  )
  check(
    'missing blocks expose retry page buttons',
    retryButtons.length === 2 &&
      retryButtons.every((item) => /重试此页/.test(item.text) && item.disabled === false),
    JSON.stringify(retryButtons)
  )

  // 就地重试成功：页面 1 恢复并发布新版本
  const clickedRetry1 = await js(
    win,
    `(()=>{const block=[...document.querySelectorAll('.rf-missing')].find((el)=>Number(el.dataset.page)===1); const btn=block?.querySelector('[data-reflow-retry-page]'); if(!btn) return false; block.scrollIntoView({block:'center'}); btn.click(); return true})()`
  )
  check('click local retry on page 1', clickedRetry1 === true)
  await sleep(250)
  const retry1Status = await waitFor(
    win,
    `(async()=>{const s=await window.api.reflow.status(${JSON.stringify(localBook.id)}); const j=s.job; return j && Array.isArray(j.targetPages) && j.targetPages.join(',') === '1' && j.processed === 1 && ['completed','partial','failed','canceled'].includes(j.status) ? s : null})()`,
    120000,
    'UI local retry page 1 finished'
  )
  const version1 = retry1Status.version
  check(
    'local retry page 1 job completes with target metadata',
    retry1Status.job.status === 'completed' &&
      retry1Status.job.failedPages === 0 &&
      retry1Status.job.total === 1 &&
      retry1Status.job.processed === 1 &&
      retry1Status.job.rangeStart === 0 &&
      retry1Status.job.rangeEnd === 4,
    JSON.stringify(retry1Status.job)
  )
  check(
    'successful local retry publishes new version',
    retry1Status.hasArtifact === true && !!version1 && version1 !== version0,
    `${version0} -> ${version1}`
  )
  await waitFor(
    win,
    `!!document.querySelector('.rf-para') && [...document.querySelectorAll('.rf-para')].some((el)=>el.innerText.includes('Recovered page one content now readable.')) && ![...document.querySelectorAll('.rf-missing')].some((el)=>Number(el.dataset.page)===1)`,
    20000,
    'recovered page 1 rendered in place'
  )
  const domAfterRetry = await js(
    win,
    `(()=>{const reader=document.querySelector('[data-reflow-reader]'); const scroller=reader.querySelector('.rf-scroller'); const units=[...reader.querySelectorAll('.rf-unit')]; const missing=[...reader.querySelectorAll('.rf-missing')].map((el)=>Number(el.dataset.page)); const recovered=[...reader.querySelectorAll('.rf-para')].find((el)=>el.innerText.includes('Recovered page one content now readable.')); const sr=scroller.getBoundingClientRect(); const rr=recovered?.getBoundingClientRect(); return {missing, pageOrder:units.map((el)=>Number(el.dataset.page)), recoveredVisible: !!rr && rr.bottom >= sr.top && rr.top <= sr.bottom, title: reader.querySelector('.rf-chapter-title')?.innerText||''}})()`
  )
  check(
    'page 1 missing block replaced without losing page order',
    domAfterRetry.missing.join(',') === '3' &&
      domAfterRetry.pageOrder.indexOf(1) > domAfterRetry.pageOrder.indexOf(0) &&
      domAfterRetry.pageOrder.indexOf(1) < domAfterRetry.pageOrder.indexOf(2) &&
      domAfterRetry.pageOrder.indexOf(2) < domAfterRetry.pageOrder.indexOf(4),
    JSON.stringify(domAfterRetry)
  )
  check('reading position stays near recovered paragraph', domAfterRetry.recoveredVisible === true, JSON.stringify(domAfterRetry))

  const afterSuccess = await collectActiveBlocks(win, localBook.id)
  const pageSignatures = (blocks, page) =>
    blocks.filter((block) => block.page === page).map(blockSignature)
  check(
    'retry restores only target page content and composes in original position',
    JSON.stringify(pageSignatures(afterSuccess.blocks, 0)) === JSON.stringify(pageSignatures(initial.blocks, 0)) &&
      JSON.stringify(pageSignatures(afterSuccess.blocks, 2)) === JSON.stringify(pageSignatures(initial.blocks, 2)) &&
      JSON.stringify(pageSignatures(afterSuccess.blocks, 4)) === JSON.stringify(pageSignatures(initial.blocks, 4)) &&
      afterSuccess.blocks.some(
        (block) => block.page === 1 && block.type === 'paragraph' && (block.text ?? '').includes('Recovered page one content')
      ) &&
      afterSuccess.blocks.some((block) => block.type === 'missing' && block.page === 3),
    JSON.stringify(afterSuccess.blocks.map(blockSignature))
  )
  check(
    'successful retry keeps chapter structure intact',
    afterSuccess.metas.length === initial.metas.length &&
      afterSuccess.metas.map((meta) => meta.title).join('|') ===
        initial.metas.map((meta) => meta.title).join('|'),
    `${initial.metas.length} -> ${afterSuccess.metas.length}`
  )
  const versionDir1 = path.join(userData, 'reflow', localBook.id, version1)
  const manifest1 = JSON.parse(fs.readFileSync(path.join(versionDir1, 'manifest.json'), 'utf8'))
  const page0Images1 = (manifest1.images || []).filter((item) => item.page === 0)
  const page0ImageBytes1 = page0Images1.map((item) =>
    fs.readFileSync(path.join(versionDir1, 'images', path.basename(item.file))).toString('base64')
  )
  const page1Images1 = (manifest1.images || []).filter((item) => item.page === 1)
  check(
    'non-target page images reused and target page image regenerated',
    JSON.stringify(page0Images0) === JSON.stringify(page0Images1) &&
      JSON.stringify(page0ImageBytes0) === JSON.stringify(page0ImageBytes1) &&
      page1Images1.length > 0 &&
      fs.existsSync(path.join(versionDir1, 'images', path.basename(page1Images1[0].file))) &&
      manifest1.failedPages === 1,
    JSON.stringify({ page0: page0Images1.length, page1: page1Images1.length, failedPages: manifest1.failedPages })
  )
  const retry1JobId = retry1Status.job.id
  const sidecarPath = path.join(userData, 'reflow', localBook.id, '.jobs', `${retry1JobId}.json`)
  const sidecar = fs.existsSync(sidecarPath)
    ? JSON.parse(fs.readFileSync(sidecarPath, 'utf8'))
    : null
  check(
    'local retry target page metadata persisted',
    JSON.stringify(sidecar?.targetPages) === '[1]',
    JSON.stringify(sidecar)
  )

  // 就地重试仍失败：保留旧版本、缺失提示与可重试按钮
  const clickedRetry3 = await js(
    win,
    `(()=>{const block=[...document.querySelectorAll('.rf-missing')].find((el)=>Number(el.dataset.page)===3); const btn=block?.querySelector('[data-reflow-retry-page]'); if(!btn) return false; block.scrollIntoView({block:'center'}); btn.click(); return true})()`
  )
  check('click local retry on broken page 3', clickedRetry3 === true)
  await sleep(250)
  const retry3Status = await waitFor(
    win,
    `(async()=>{const s=await window.api.reflow.status(${JSON.stringify(localBook.id)}); const j=s.job; return j && Array.isArray(j.targetPages) && j.targetPages.join(',') === '3' && j.processed === 1 && ['completed','partial','failed','canceled'].includes(j.status) ? s : null})()`,
    120000,
    'UI local retry page 3 finished'
  )
  check(
    'still-failed local retry reports failure and keeps active version',
    retry3Status.job.status === 'failed' &&
      retry3Status.job.failedPages === 1 &&
      retry3Status.job.total === 1 &&
      retry3Status.job.processed === 1 &&
      !!retry3Status.job.error &&
      retry3Status.version === version1 &&
      retry3Status.hasArtifact === true,
    JSON.stringify({ job: retry3Status.job, version: retry3Status.version })
  )
  await waitFor(
    win,
    `(()=>{const block=[...document.querySelectorAll('.rf-missing')].find((el)=>Number(el.dataset.page)===3); const err=block?.querySelector('[data-reflow-retry-error]'); const btn=block?.querySelector('[data-reflow-retry-page]'); return !!block && !!err && /重试失败/.test(err.innerText) && !!btn && !btn.disabled && /重试此页/.test(btn.innerText)})()`,
    15000,
    'inline retry failure state shown'
  )
  const domAfterFailure = await js(
    win,
    `(()=>{const reader=document.querySelector('[data-reflow-reader]'); const units=[...reader.querySelectorAll('.rf-unit')]; return {missing:[...reader.querySelectorAll('.rf-missing')].map((el)=>Number(el.dataset.page)), pageOrder:units.map((el)=>Number(el.dataset.page)), error:[...reader.querySelectorAll('.rf-missing [data-reflow-retry-error]')].map((el)=>el.innerText), para:[...reader.querySelectorAll('.rf-para')].map((el)=>el.innerText).join('\\n')}})()`
  )
  check(
    'failed retry keeps missing prompt and surrounding content',
    domAfterFailure.missing.join(',') === '3' &&
      domAfterFailure.error.length === 1 &&
      domAfterFailure.pageOrder.indexOf(1) > domAfterFailure.pageOrder.indexOf(0) &&
      domAfterFailure.pageOrder.indexOf(3) > domAfterFailure.pageOrder.indexOf(2) &&
      domAfterFailure.pageOrder.indexOf(4) > domAfterFailure.pageOrder.indexOf(3) &&
      domAfterFailure.para.includes('Recovered page one content now readable.'),
    JSON.stringify(domAfterFailure)
  )
  const afterFailure = await collectActiveBlocks(win, localBook.id)
  check(
    'failed retry leaves artifact content unchanged',
    afterFailure.metas.length === afterSuccess.metas.length &&
      afterFailure.blocks.filter((block) => block.type === 'missing').map((block) => block.page).join(',') === '3' &&
      afterFailure.blocks.some(
        (block) => block.page === 1 && (block.text ?? '').includes('Recovered page one content')
      ),
    JSON.stringify(afterFailure.blocks.map(blockSignature))
  )
  const versionDirAfterFailure = path.join(userData, 'reflow', localBook.id, version1)
  check(
    'failed retry keeps artifact on disk',
    fs.existsSync(path.join(versionDirAfterFailure, 'book.epub')) &&
      fs.existsSync(path.join(versionDirAfterFailure, 'manifest.json')),
    versionDirAfterFailure
  )

  // 清理 OCR / 任务数据也会清理局部重试 sidecar，但不影响产物
  const ocrClean = await js(win, `window.api.reflow.cleanupOcr(${JSON.stringify(localBook.id)})`)
  check(
    'cleanup OCR clears local retry metadata and keeps artifact',
    ocrClean.hasArtifact === true &&
      !fs.existsSync(path.join(userData, 'reflow', localBook.id, '.jobs')),
    JSON.stringify({ hasArtifact: ocrClean.hasArtifact, jobs: fs.existsSync(path.join(userData, 'reflow', localBook.id, '.jobs')) })
  )

  await js(win, `window.api.conversations.remove(${JSON.stringify(localConv.id)})`)
  const deletedLocal = await js(win, `window.api.library.deleteBook(${JSON.stringify(localBook.id)})`)
  check(
    'local retry book cleanup removes reflow data',
    deletedLocal.deleted === true && !fs.existsSync(path.join(userData, 'reflow', localBook.id)),
    JSON.stringify(deletedLocal)
  )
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
  await waitFor(win, '!!document.querySelector("[data-reflow-reader] .rf-unit")', 15000, 'reflow content after return')
  await waitFor(
    win,
    `(()=>{const el=document.querySelector('.rf-position .rf-chapter-label'); return !!el && /\\d+\\s*\\/\\s*\\d+/.test(el.textContent||'')})()`,
    15000,
    'reflow position restored'
  )

  // 3. 目录 / 搜索 / 书签
  await sleep(200)
  await js(win, `document.querySelector('[data-reflow-outline]').click()`)
  await waitFor(win, '!!document.querySelector(".rf-panel")', 5000, 'outline panel')
  await waitFor(win, `document.querySelectorAll('.outline-row').length > 0`, 8000, 'outline rows')
  const outlineInfo = await js(
    win,
    `(()=>{const rows=[...document.querySelectorAll('.outline-row')]; const tree=document.querySelector('[data-outline-tree]'); return {count:rows.length, titles:rows.map(r=>r.querySelector('.outline-title')?.textContent?.trim()||''), current:document.querySelectorAll('.outline-label.current').length, treeRole:tree?.querySelector('[role="tree"]')?.getAttribute('role')||'', rowRoles:rows.every(r=>r.getAttribute('role')==='treeitem'), search:!!document.querySelector('[data-outline-search]'), storageKey:tree?.dataset.outlineStorageKey||''}})()`
  )
  const outline = outlineInfo.count
  check('outline lists chapters', outline > 0, String(outline))
  check(
    'outline shared tree semantics and current item',
    outlineInfo.treeRole === 'tree' &&
      outlineInfo.rowRoles &&
      outlineInfo.search &&
      outlineInfo.current >= 1 &&
      outlineInfo.storageKey ===
        `jingyu.outline.v1:reflow:${encodeURIComponent(book.id)}:${encodeURIComponent(version)}`,
    JSON.stringify({
      treeRole: outlineInfo.treeRole,
      rowRoles: outlineInfo.rowRoles,
      search: outlineInfo.search,
      current: outlineInfo.current,
      storageKey: outlineInfo.storageKey
    })
  )
  await shot(win, 'reflow-outline')
  const uniqueOutlineTitle = await js(
    win,
    `(()=>{const titles=[...document.querySelectorAll('.outline-title')].map(e=>e.textContent.trim()).filter(Boolean); const counts=new Map(); titles.forEach(t=>counts.set(t,(counts.get(t)||0)+1)); return titles.find(t=>counts.get(t)===1 && t.length>=2) || titles[0] || '';})()`
  )
  check('outline search title available', !!uniqueOutlineTitle, uniqueOutlineTitle)
  await js(win, setValueExpr('[data-outline-search]', uniqueOutlineTitle))
  await waitFor(
    win,
    `(()=>{const rows=[...document.querySelectorAll('.outline-row')]; return rows.length>0 && rows.length<=${outline} && rows.some(r=>r.textContent.includes(${JSON.stringify(uniqueOutlineTitle)}))})()`,
    5000,
    'outline search filter'
  )
  const filteredOutline = await js(win, `document.querySelectorAll('.outline-row').length`)
  check(
    'outline search filters chapters',
    filteredOutline > 0 && filteredOutline <= outline,
    `${outline} -> ${filteredOutline}`
  )
  await js(win, setValueExpr('[data-outline-search]', '__reflow_outline_no_match__'))
  await waitFor(win, `!!document.querySelector('[data-outline-search-empty]')`, 5000, 'outline search empty')
  const reflowOutlineEmptyText = await js(
    win,
    `document.querySelector('[data-outline-search-empty]')?.textContent.trim() || ''`
  )
  check('outline search empty state', /没有匹配/.test(reflowOutlineEmptyText), reflowOutlineEmptyText)
  await js(win, `document.querySelector('[data-outline-search-clear]').click()`)
  await waitFor(
    win,
    `document.querySelectorAll('.outline-row').length === ${outline}`,
    5000,
    'outline search cleared'
  )
  check('outline clear restores full list', true, String(outline))
  await js(win, setValueExpr('[data-outline-search]', uniqueOutlineTitle))
  await waitFor(win, `!!document.querySelector('[data-outline-search-clear]')`, 5000, 'outline search again')
  const clickedFiltered = await js(
    win,
    `(()=>{const label=[...document.querySelectorAll('.outline-label')].find(b=>b.textContent.includes(${JSON.stringify(uniqueOutlineTitle)})); if(!label) return false; label.click(); return true})()`
  )
  check('outline filtered hit clicked', clickedFiltered, '')
  await waitFor(win, '!document.querySelector(".rf-panel")', 5000, 'outline closes after jump')
  check('outline jump keeps reflow reader', await js(win, `!!document.querySelector('[data-reflow-reader]')`), '')
  await js(win, `document.querySelector('[data-reflow-outline]').click()`)
  await waitFor(win, `document.querySelectorAll('.outline-row').length === ${outline}`, 5000, 'outline reopened')
  const reopenedSearch = await js(win, `document.querySelector('[data-outline-search]')?.value || ''`)
  check('outline search resets on reopen', reopenedSearch === '', reopenedSearch)
  await js(win, `document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`)
  await waitFor(win, '!document.querySelector(".rf-panel")', 5000, 'outline escape close')
  check('outline escape closes panel', true, '')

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
  await waitFor(
    win,
    `(()=>{const el=document.querySelector('.reflow-book-info'); return !!el && /KB|MB|B/.test(el.innerText)})()`,
    12000,
    'reflow data sizes loaded'
  )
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

  await testLocalRetry(win)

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
