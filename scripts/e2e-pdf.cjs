/* PDF reading end-to-end check: import metadata, continuous/single modes,
 * page jump, zoom, keyboard, progress persistence and thumbnail generation.
 */
const { app } = require('electron')
const fs = require('fs')
const os = require('os')
const path = require('path')

const projectDir = path.join(__dirname, '..')
const shotsDir = path.join(projectDir, 'docs', 'screenshots', 'v0.5-pdf')
const userData = process.env.E2E_DIR || path.join(os.tmpdir(), 'jingyu-e2e-pdf')
const pdfPath =
  process.env.E2E_PDF ||
  '/Users/zhou/book/毛泽东书信、言论选（苏联解密档案部分）_毛泽东_zhelper-search.pdf'

if (!fs.existsSync(pdfPath)) {
  console.log('SKIP PDF E2E: 缺少外部 PDF 样本，未执行原版阅读回归：')
  console.log(`  - ${pdfPath}`)
  console.log('可通过 E2E_PDF 环境变量指定本地 PDF 路径后重新运行。')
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

async function shot(win, name) {
  const image = await win.webContents.capturePage()
  const file = path.join(shotsDir, `${name}.png`)
  fs.writeFileSync(file, image.toPNG())
  console.log(`  png ${name}.png`)
}

function setValueExpr(selector, value) {
  return `(()=>{
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return false;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`
}

function submitEnterExpr(selector) {
  return `(()=>{
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return false;
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    return true;
  })()`
}

async function conversation(win, id) {
  return js(win, `window.api.conversations.get(${JSON.stringify(id)})`)
}

async function main(win) {
  win.setSize(1280, 900)
  win.focus()
  await waitFor(win, '!!document.querySelector(".composer-input")', 20000, 'composer mounted')
  await sleep(500)

  if (!fs.existsSync(pdfPath)) throw new Error(`missing test pdf: ${pdfPath}`)
  const imported = await js(
    win,
    `window.api.library.importPaths(${JSON.stringify([pdfPath])})`
  )
  check('import pdf', imported.results.length === 1, JSON.stringify(imported.failures))
  if (!imported.results.length) throw new Error('pdf import failed')
  const book = imported.results[0].book
  console.log(`  book ${book.id} pages=${book.pageCount} encrypted=${book.encrypted} size=${book.fileSize}`)
  check('pdf format', book.format === 'pdf', book.format)
  check('pdf page count', book.pageCount > 0, String(book.pageCount))
  check('pdf metadata title', /毛泽东/.test(book.title), book.title)
  check('pdf not encrypted', book.encrypted === false, String(book.encrypted))
  check('pdf has no text chapters', book.chapterCount === 0, String(book.chapterCount))

  const conv = await js(
    win,
    `window.api.conversations.create(${JSON.stringify(book.id)}, 'PDF 测试会话')`
  )
  check('conversation uses page total', conv.totalChapters === book.pageCount, `${conv.totalChapters}/${book.pageCount}`)
  check('conversation starts page 1', conv.pdfPage === 0, String(conv.pdfPage))

  await js(win, `window.api.settings.update({ lastConversationId: ${JSON.stringify(conv.id)}, theme: 'light' })`)
  await win.webContents.reload()
  await waitFor(win, '!!document.querySelector(".composer-input")', 20000, 'reload composer')
  await waitFor(win, '!!document.querySelector("[data-pdf-start]")', 20000, 'pdf start card')
  const composer = await js(
    win,
    `(()=>{const t=document.querySelector('.composer-input'); const b=document.querySelector('[data-send]'); return {disabled:t?t.disabled:null, placeholder:t?t.placeholder:null, sendDisabled:b?b.disabled:null}})()`
  )
  check('pdf chat disabled', composer.disabled === true && composer.sendDisabled === true, JSON.stringify(composer))
  await shot(win, 'pdf-chat-start')

  const openStarted = Date.now()
  await js(win, `document.querySelector('[data-pdf-start]').click()`)
  await waitFor(win, `!!document.querySelector('[data-pdf-reader]')`, 15000, 'pdf reader mounted')
  await waitFor(win, `!!document.querySelector('.pdf-toolbar')`, 20000, 'pdf toolbar')
  await waitFor(
    win,
    `document.querySelector('.pt-total')?.textContent.includes(${JSON.stringify(String(book.pageCount))})`,
    15000,
    'toolbar total'
  )
  check('reader error gate absent', await js(win, `!document.querySelector('.pdf-error')`), '')
  const initial = await js(
    win,
    `(()=>{const s=document.querySelector('.pdf-scroller'); const shell=document.querySelector('.pdf-page-shell[data-page="0"]'); return {single:!!document.querySelector('.pdf-scroller.single'), total:document.querySelector('.pt-total')?.textContent.trim(), page:document.querySelector('[data-pdf-page-input]')?.value, zoom:document.querySelector('.pt-zoom')?.textContent, scrollTop:s?s.scrollTop:null, shellState:shell?shell.dataset.state:null, viewport:s?{w:s.clientWidth,h:s.clientHeight}:null}})()`
  )
  check('default continuous mode', initial.single === false, JSON.stringify(initial))
  check('default page 1', initial.page === '1', initial.page)
  check('toolbar page total', initial.total === `/ ${book.pageCount}`, initial.total)
  check('fit-width zoom percent', /^\d+%$/.test(initial.zoom || ''), initial.zoom)
  await waitFor(win, `document.querySelector('.pdf-page-shell[data-page="0"]')?.dataset.state === 'ready'`, 30000, 'first page rendered')
  const firstScreenMs = Date.now() - openStarted
  check('first screen ready', firstScreenMs < 30000, `${firstScreenMs} ms`)
  await sleep(400)
  await shot(win, 'pdf-continuous-first')

  const thumb = await js(win, `window.api.pdf.thumbnail(${JSON.stringify(book.id)})`)
  check('thumbnail generated', typeof thumb === 'string' && thumb.startsWith('data:image/'), thumb ? thumb.slice(0, 22) : 'null')
  const booksAfterThumb = await js(win, `window.api.library.list()`)
  const stored = booksAfterThumb.find((item) => item.id === book.id)
  check('thumbnail persisted on book', stored?.hasThumbnail === true, String(stored?.hasThumbnail))

  const targetPage = Math.min(100, book.pageCount)
  await js(win, setValueExpr('[data-pdf-page-input]', String(targetPage)))
  await js(win, submitEnterExpr('[data-pdf-page-input]'))
  await waitFor(
    win,
    `document.querySelector('[data-pdf-page-input]')?.value === ${JSON.stringify(String(targetPage))}`,
    12000,
    'page input jump'
  )
  await waitFor(
    win,
    `document.querySelector('.pdf-page-shell[data-page="${targetPage - 1}"]')?.dataset.state === 'ready'`,
    30000,
    'target page rendered'
  )
  await sleep(400)
  const jumped = await js(
    win,
    `(()=>{const s=document.querySelector('.pdf-scroller'); const shell=document.querySelector('.pdf-page-shell[data-page="${targetPage - 1}"]'); const r=shell?shell.getBoundingClientRect():null; const sr=s?s.getBoundingClientRect():null; return {page:document.querySelector('[data-pdf-page-input]')?.value, visible:r&&sr?r.bottom>sr.top&&r.top<sr.bottom:false, scrollTop:s?s.scrollTop:null}})()`
  )
  check('jump page visible', jumped.page === String(targetPage) && jumped.visible, JSON.stringify(jumped))
  await waitFor(
    win,
    `document.querySelector('.pdf-page-shell[data-page="${targetPage - 1}"]')?.dataset.text === 'ready'`,
    30000,
    'target page text layer'
  )
  const selection = await js(
    win,
    `(()=>{
      const layer=document.querySelector('.pdf-page-shell[data-page="${targetPage - 1}"] .pdf-text-layer');
      if(!layer) return {spans:0,text:''};
      const spans=layer.querySelectorAll('span');
      const range=document.createRange();
      range.selectNodeContents(layer);
      const sel=window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      const text=sel.toString();
      sel.removeAllRanges();
      const reader=document.querySelector('[data-pdf-reader]');
      return {spans:spans.length,text:text.slice(0,80),selectable:getComputedStyle(layer).userSelect,copy:reader?.dataset.pdfCopy,cls:reader?.className};
    })()`
  )
  check(
    'text layer selectable',
    selection.spans > 0 && selection.text.replace(/\s/g, '').length > 10,
    JSON.stringify(selection)
  )
  await shot(win, 'pdf-jump-100')

  await js(win, `document.querySelector('[data-pdf-outline]').click()`)
  await waitFor(win, `!!document.querySelector('[data-pdf-panel]')`, 5000, 'outline panel')
  await waitFor(win, `document.querySelectorAll('.outline-row').length >= 10`, 8000, 'outline rows')
  const outlineInfo = await js(
    win,
    `(()=>{const rows=[...document.querySelectorAll('.outline-row')]; const tree=document.querySelector('[data-outline-tree]'); return {count:rows.length, titles:rows.slice(0,10).map(r=>r.textContent.trim()), pages:rows.filter(r=>r.querySelector('.outline-page')).length, treeRole:tree?.querySelector('[role="tree"]')?.getAttribute('role')||'', rowRoles:rows.every(r=>r.getAttribute('role')==='treeitem'), levels:[...new Set(rows.map(r=>Number(r.getAttribute('aria-level'))))], search:!!document.querySelector('[data-outline-search]'), storageKey:tree?.dataset.outlineStorageKey||'', current:document.querySelectorAll('.outline-label.current').length}})()`
  )
  check('outline loaded', outlineInfo.count >= 10 && outlineInfo.pages >= 10, JSON.stringify(outlineInfo))
  check(
    'outline shared tree semantics and current item',
    outlineInfo.treeRole === 'tree' &&
      outlineInfo.rowRoles &&
      outlineInfo.search &&
      outlineInfo.levels.length >= 2 &&
      outlineInfo.current >= 1,
    JSON.stringify({
      treeRole: outlineInfo.treeRole,
      rowRoles: outlineInfo.rowRoles,
      levels: outlineInfo.levels,
      search: outlineInfo.search,
      current: outlineInfo.current
    })
  )
  check(
    'outline storage key scoped to pdf book',
    outlineInfo.storageKey === `jingyu.outline.v1:pdf:${book.id}`,
    outlineInfo.storageKey
  )
  const expandedBefore = outlineInfo.count
  const toggleExpr = `(()=>{const row=[...document.querySelectorAll('.outline-row')].find(r=>r.textContent.includes('正文')); const b=row?.querySelector('button.outline-toggle'); if(!b) return false; b.click(); return true})()`
  await js(win, toggleExpr)
  await sleep(300)
  const collapsedCount = await js(win, `document.querySelectorAll('.outline-row').length`)
  await js(win, toggleExpr)
  await sleep(300)
  const expandedAfter = await js(win, `document.querySelectorAll('.outline-row').length`)
  check(
    'outline expands children',
    collapsedCount < expandedBefore && expandedAfter === expandedBefore,
    `${expandedBefore} -> ${collapsedCount} -> ${expandedAfter}`
  )
  const spaceToggleExpr = `(()=>{const row=[...document.querySelectorAll('.outline-row')].find(r=>r.textContent.includes('正文')); const b=row?.querySelector('button.outline-toggle'); if(!b) return false; b.focus(); b.dispatchEvent(new KeyboardEvent('keydown',{key:' ',bubbles:true,cancelable:true})); return true})()`
  await js(win, spaceToggleExpr)
  await sleep(200)
  const spaceCollapsed = await js(win, `document.querySelectorAll('.outline-row').length`)
  await js(win, spaceToggleExpr)
  await sleep(200)
  const spaceExpanded = await js(win, `document.querySelectorAll('.outline-row').length`)
  check(
    'outline toggle keyboard space',
    spaceCollapsed === collapsedCount && spaceExpanded === expandedBefore,
    `${spaceCollapsed} -> ${spaceExpanded}`
  )

  const pickCollapsibleNonAncestorExpr = `(()=>{const rows=[...document.querySelectorAll('.outline-row')]; const curIdx=rows.findIndex(r=>r.querySelector('.outline-label.current')); const ancestors=new Set(); if(curIdx>=0){let min=99; for(let i=curIdx-1;i>=0;i--){const lv=Number(rows[i].getAttribute('aria-level'))||1; if(lv<min){ancestors.add(rows[i].dataset.outlineId); min=lv; if(lv===1) break;}}} const row=rows.find(r=>r.querySelector('button.outline-toggle')&&!ancestors.has(r.dataset.outlineId)&&!r.querySelector('.outline-label.current')); if(!row) return null; const id=row.dataset.outlineId; const label=row.querySelector('.outline-label')?.textContent?.replace(/\\s+/g,' ').trim()||''; row.querySelector('button.outline-toggle').click(); return {id,label};})()`
  const persistedPick = await js(win, pickCollapsibleNonAncestorExpr)
  check('outline collapse branch picked', !!persistedPick, JSON.stringify(persistedPick))
  await sleep(200)
  const persistedCount = await js(win, `document.querySelectorAll('.outline-row').length`)
  check('outline branch collapsed', persistedCount < expandedBefore, `${expandedBefore} -> ${persistedCount}`)
  await js(win, `document.querySelector('.pp-close').click()`)
  await waitFor(win, `!document.querySelector('[data-pdf-panel]')`, 5000, 'outline panel closed after collapse')
  await js(win, `document.querySelector('[data-pdf-outline]').click()`)
  await waitFor(win, `document.querySelectorAll('.outline-row').length === ${persistedCount}`, 5000, 'outline collapse reopened')
  const persistedState = await js(
    win,
    `(()=>{const row=[...document.querySelectorAll('.outline-row')].find(r=>r.dataset.outlineId===${JSON.stringify(persistedPick?.id)}); return {exists:!!row, expanded:row?.querySelector('button.outline-toggle')?.getAttribute('aria-expanded')||'', count:document.querySelectorAll('.outline-row').length, current:document.querySelectorAll('.outline-label.current').length}})()`
  )
  check(
    'outline collapsed state persists panel reopen',
    persistedState.exists && persistedState.expanded === 'false' && persistedState.count === persistedCount && persistedState.current >= 1,
    JSON.stringify(persistedState)
  )

  await js(win, setValueExpr('[data-outline-search]', '不存在的目录项-测试'))
  await waitFor(win, `!!document.querySelector('[data-outline-search-empty]')`, 5000, 'outline search empty')
  const searchEmptyText = await js(win, `document.querySelector('[data-outline-search-empty]')?.textContent.trim()||''`)
  check('outline search empty state', /没有匹配/.test(searchEmptyText), searchEmptyText)
  await js(win, `document.querySelector('[data-outline-search-clear]').click()`)
  await waitFor(win, `document.querySelectorAll('.outline-row').length === ${persistedCount}`, 5000, 'outline clear search restores fold')
  check('outline clear search restores collapsed rows', true, String(persistedCount))

  await js(win, setValueExpr('[data-outline-search]', '附录：本书档案资料来源'))
  await waitFor(
    win,
    `(()=>{const rows=[...document.querySelectorAll('.outline-row')]; return rows.length>0 && rows.length<${persistedCount} && rows.some(r=>r.textContent.includes('附录：本书档案资料来源'))})()`,
    5000,
    'outline search filter'
  )
  const filteredInfo = await js(
    win,
    `(()=>{const rows=[...document.querySelectorAll('.outline-row')]; return {count:rows.length, includesOther:rows.some(r=>r.textContent.includes('封面'))}})()`
  )
  check(
    'outline search keeps hits and ancestors',
    filteredInfo.count >= 1 && filteredInfo.count < persistedCount && !filteredInfo.includesOther,
    JSON.stringify(filteredInfo)
  )
  const keyboardJumped = await js(
    win,
    `(()=>{const label=[...document.querySelectorAll('.outline-label')].find(b=>b.textContent.includes('附录：本书档案资料来源')); if(!label) return false; label.focus(); label.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true})); return true})()`
  )
  check('outline keyboard enter activated', keyboardJumped, '')
  await waitFor(
    win,
    `document.querySelector('[data-pdf-page-input]')?.value === '578'`,
    12000,
    'outline keyboard destination page'
  )
  const currentAfterJump = await js(
    win,
    `(()=>{const label=document.querySelector('.outline-label.current'); if(!label) return null; return {text:label.textContent.trim(), aria:label.closest('.outline-row')?.getAttribute('aria-current')||''}})()`
  )
  check(
    'outline current item highlighted after search jump',
    !!currentAfterJump &&
      currentAfterJump.text.includes('附录：本书档案资料来源') &&
      currentAfterJump.aria === 'true',
    JSON.stringify(currentAfterJump)
  )
  await js(win, `document.querySelector('[data-outline-search-clear]').click()`)
  await waitFor(
    win,
    `!!document.querySelector('[data-outline-search]') && !document.querySelector('[data-outline-search-clear]')`,
    5000,
    'outline search cleared after jump'
  )
  const jumpedOutline = await js(
    win,
    `(()=>{const label=[...document.querySelectorAll('.outline-label')].find(b=>b.textContent.includes('附录：本书档案资料来源')); if(!label) return false; label.click(); return true})()`
  )
  check('outline jump clicked', jumpedOutline, '')
  await waitFor(
    win,
    `document.querySelector('[data-pdf-page-input]')?.value === '578'`,
    12000,
    'outline destination page'
  )
  check('outline internal destination', true, '578')
  await js(win, `document.querySelector('.pp-close').click()`)
  await waitFor(win, `!document.querySelector('[data-pdf-panel]')`, 5000, 'outline panel closed')

  await js(win, `document.querySelector('[data-pdf-search]').click()`)
  await waitFor(win, `!!document.querySelector('[data-pdf-search-input]')`, 5000, 'search panel')
  await js(win, setValueExpr('[data-pdf-search-input]', '毛泽东'))
  await waitFor(
    win,
    `(()=>{const t=document.querySelector('.pp-search-status')?.textContent||''; return /处匹配|没有找到|扫描件/.test(t)})()`,
    90000,
    'search complete'
  )
  const searchInfo = await js(
    win,
    `(()=>{const panel=document.querySelector('.pdf-panel');const rows=[...panel.querySelectorAll('.hit-row')];return {rows:rows.length,total:panel.querySelector('.pp-search-status').textContent.trim(),first:rows[0]?.textContent.trim(),page:document.querySelector('[data-pdf-page-input]')?.value}})()`
  )
  check('search finds text', searchInfo.rows > 0, JSON.stringify(searchInfo))
  check('search jumps to hit', searchInfo.page !== '578', searchInfo.page)
  await waitFor(
    win,
    `document.querySelectorAll('.pdf-search-hit').length > 0`,
    15000,
    'search highlight'
  )
  check('search highlight painted', true, '')
  await shot(win, 'pdf-search')

  await js(win, setValueExpr('[data-pdf-search-input]', 'zzzz-not-found-123'))
  await waitFor(
    win,
    `/没有找到|扫描件/.test(document.querySelector('.pp-search-status')?.textContent||'')`,
    90000,
    'empty search complete'
  )
  const emptySearch = await js(win, `document.querySelector('.pp-search-status').textContent.trim()`)
  check('search empty state', /没有找到/.test(emptySearch), emptySearch)

  await js(
    win,
    `document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`
  )
  await waitFor(win, `!document.querySelector('[data-pdf-panel]')`, 5000, 'escape closes panel')
  check('escape keeps reader open', await js(win, `!!document.querySelector('[data-pdf-reader]')`), '')

  await js(win, `document.querySelector('[data-pdf-bookmarks]').click()`)
  await waitFor(win, `!!document.querySelector('[data-pdf-add-bookmark]')`, 5000, 'bookmark panel')
  await js(win, `document.querySelector('[data-pdf-add-bookmark]').click()`)
  await waitFor(win, `document.querySelectorAll('.bookmark-row').length === 1`, 8000, 'bookmark added')
  await sleep(400)
  const bookmarkPage = await js(win, `document.querySelector('[data-pdf-page-input]').value`)
  const convWithBookmark = await conversation(win, conv.id)
  check(
    'bookmark persisted',
    convWithBookmark.pdfBookmarks.length === 1 &&
      convWithBookmark.pdfBookmarks[0].page === Number(bookmarkPage) - 1,
    JSON.stringify(convWithBookmark.pdfBookmarks)
  )
  await js(win, setValueExpr('[data-pdf-page-input]', '200'))
  await js(win, submitEnterExpr('[data-pdf-page-input]'))
  await waitFor(win, `document.querySelector('[data-pdf-page-input]')?.value === '200'`, 10000, 'bookmark away')
  await js(win, `document.querySelector('.bookmark-label').click()`)
  await waitFor(
    win,
    `document.querySelector('[data-pdf-page-input]')?.value === ${JSON.stringify(bookmarkPage)}`,
    10000,
    'bookmark jump back'
  )
  check('bookmark jumps back', true, bookmarkPage)
  await js(win, `document.querySelector('.bookmark-del').click()`)
  await waitFor(win, `document.querySelectorAll('.bookmark-row').length === 0`, 8000, 'bookmark removed')
  await sleep(400)
  const convNoBookmark = await conversation(win, conv.id)
  check('bookmark removed persisted', convNoBookmark.pdfBookmarks.length === 0, '')
  await js(win, `document.querySelector('.pp-close').click()`)

  await js(win, setValueExpr('[data-pdf-page-input]', String(targetPage)))
  await js(win, submitEnterExpr('[data-pdf-page-input]'))
  await waitFor(
    win,
    `document.querySelector('[data-pdf-page-input]')?.value === ${JSON.stringify(String(targetPage))}`,
    12000,
    'return to target page'
  )

  await js(win, `document.querySelector('[data-pdf-next]').click()`)
  await waitFor(
    win,
    `document.querySelector('[data-pdf-page-input]')?.value === ${JSON.stringify(String(targetPage + 1))}`,
    12000,
    'next page'
  )
  check('next page works', true, String(targetPage + 1))

  await js(win, `document.querySelector('[data-pdf-mode="single"]').click()`)
  await waitFor(win, `!!document.querySelector('.pdf-scroller.single')`, 8000, 'single mode')
  await waitFor(
    win,
    `document.querySelector('.pdf-single .pdf-page-shell[data-page="${targetPage}"]')?.dataset.state === 'ready'`,
    30000,
    'single page rendered'
  )
  check('single mode has one shell', await js(win, `document.querySelectorAll('.pdf-page-shell').length === 1`), '')
  await sleep(300)
  await shot(win, 'pdf-single-mode')

  const zoomBefore = await js(win, `document.querySelector('.pt-zoom')?.textContent`)
  await js(win, `document.querySelector('button[aria-label="放大"]').click()`)
  await waitFor(
    win,
    `document.querySelector('.pt-zoom')?.textContent !== ${JSON.stringify(zoomBefore)}`,
    8000,
    'zoom in'
  )
  const zoomAfter = await js(win, `document.querySelector('.pt-zoom')?.textContent`)
  check('zoom in changes scale', zoomAfter !== zoomBefore, `${zoomBefore} -> ${zoomAfter}`)
  await waitFor(
    win,
    `document.querySelector('.pdf-single .pdf-page-shell')?.dataset.text === 'ready'`,
    20000,
    'zoomed text layer'
  )
  const aligned = await js(
    win,
    `(()=>{const s=document.querySelector('.pdf-single .pdf-page-shell');const c=s.querySelector('.pdf-canvas');const t=s.querySelector('.pdf-text-layer');const cr=c.getBoundingClientRect();const tr=t.getBoundingClientRect();const range=document.createRange();range.selectNodeContents(t);const sel=window.getSelection();sel.removeAllRanges();sel.addRange(range);const text=sel.toString();sel.removeAllRanges();return {dw:Math.abs(cr.width-tr.width),dh:Math.abs(cr.height-tr.height),select:getComputedStyle(t).userSelect,text:text.replace(/\\s/g,'').length}})()`
  )
  check(
    'text layer aligns and selects after zoom',
    aligned.dw < 2 && aligned.dh < 2 && aligned.select === 'text' && aligned.text > 10,
    JSON.stringify(aligned)
  )

  await js(win, `document.querySelector('button[aria-label="适应宽度"]').click()`)
  await waitFor(
    win,
    `document.querySelector('button[aria-label="适应宽度"]')?.classList.contains('on')`,
    8000,
    'fit width selected'
  )
  await waitFor(
    win,
    `document.querySelector('.pdf-single .pdf-page-shell')?.dataset.state === 'ready'`,
    30000,
    'fit width rendered'
  )
  check('fit width restores scale', true, '')

  await waitFor(
    win,
    `!document.querySelector('.pdf-gate')`,
    8000,
    'reader not loading'
  )
  await js(win, `document.querySelector('[data-pdf-invert]').click()`)
  await waitFor(win, `!!document.querySelector('.pdf-reader.pdf-invert')`, 5000, 'invert applied')
  check('invert toggles reader class', true, '')

  await js(
    win,
    `document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))`
  )
  await waitFor(
    win,
    `document.querySelector('[data-pdf-page-input]')?.value === ${JSON.stringify(String(targetPage + 2))}`,
    12000,
    'keyboard next'
  )
  check('keyboard right arrow', true, String(targetPage + 2))

  const pid = win.webContents.getOSProcessId()
  const memory = app.getAppMetrics().find((metric) => metric.pid === pid)
  console.log(`  memory ${JSON.stringify(memory?.memory ?? null)}`)
  await sleep(800)
  await js(win, `document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`)
  await waitFor(win, `!document.querySelector('[data-pdf-reader]')`, 8000, 'leave reader')
  await sleep(800)
  const saved = await conversation(win, conv.id)
  check(
    'progress saved on exit',
    saved.pdfPage === targetPage + 1 && saved.pdfViewMode === 'single' && saved.pdfInvert === true,
    `page=${saved.pdfPage} mode=${saved.pdfViewMode} invert=${saved.pdfInvert} offset=${saved.pdfOffset}`
  )
  check(
    'progress percent updated',
    Math.abs(saved.progress - (saved.pdfPage + saved.pdfOffset) / book.pageCount) < 0.001,
    String(saved.progress)
  )

  await waitFor(win, '!!document.querySelector("[data-pdf-start]")', 10000, 'start card after exit')
  await js(win, `document.querySelector('[data-pdf-start]').click()`)
  await waitFor(win, `!!document.querySelector('.pdf-toolbar')`, 20000, 'reopen reader')
  const restored = await js(
    win,
    `(()=>({page:document.querySelector('[data-pdf-page-input]')?.value, single:!!document.querySelector('.pdf-scroller.single'), invert:!!document.querySelector('.pdf-reader.pdf-invert')}))()`
  )
  check(
    'progress restored on reopen',
    restored.page === String(targetPage + 2) && restored.single === true && restored.invert === true,
    JSON.stringify(restored)
  )
  await waitFor(
    win,
    `document.querySelector('.pdf-single .pdf-page-shell')?.dataset.state === 'ready'`,
    30000,
    'restored page rendered'
  )
  await sleep(300)
  await shot(win, 'pdf-reopen-restored')

  const lastPage = book.pageCount
  await js(win, setValueExpr('[data-pdf-page-input]', String(lastPage)))
  await js(win, submitEnterExpr('[data-pdf-page-input]'))
  await waitFor(
    win,
    `document.querySelector('[data-pdf-page-input]')?.value === ${JSON.stringify(String(lastPage))}`,
    12000,
    'last page jump'
  )
  await waitFor(
    win,
    `document.querySelector('.pdf-single .pdf-page-shell')?.dataset.state === 'ready'`,
    30000,
    'last page rendered'
  )
  check('last page renders', true, String(lastPage))
  await sleep(300)
  await shot(win, 'pdf-last-page')

  await js(win, setValueExpr('[data-pdf-page-input]', '1'))
  await js(win, submitEnterExpr('[data-pdf-page-input]'))
  await waitFor(
    win,
    `document.querySelector('[data-pdf-page-input]')?.value === '1'`,
    12000,
    'restart outline page one'
  )
  await waitFor(
    win,
    `document.querySelector('.pdf-single .pdf-page-shell[data-page="0"]')?.dataset.state === 'ready'`,
    30000,
    'restart outline page one rendered'
  )
  await waitFor(
    win,
    `window.api.conversations.get(${JSON.stringify(conv.id)}).then(c=>c.pdfPage===0)`,
    5000,
    'page one progress saved'
  )
  await js(win, `document.querySelector('[data-pdf-outline]').click()`)
  await waitFor(win, `!!document.querySelector('[data-pdf-panel]')`, 5000, 'restart outline panel')
  await waitFor(win, `document.querySelectorAll('.outline-row').length >= 10`, 8000, 'restart outline rows')
  const restartPick = await js(win, pickCollapsibleNonAncestorExpr)
  check('restart outline branch picked', !!restartPick, JSON.stringify(restartPick))
  await sleep(200)
  const restartCount = await js(win, `document.querySelectorAll('.outline-row').length`)
  check('restart outline branch collapsed', restartCount < expandedBefore, `${expandedBefore} -> ${restartCount}`)
  await js(win, `document.querySelector('.pp-close').click()`)
  await waitFor(win, `!document.querySelector('[data-pdf-panel]')`, 5000, 'restart outline closed')

  await js(win, `window.api.settings.update({ theme: 'dark' })`)
  await win.webContents.reload()
  await waitFor(win, '!!document.querySelector(".composer-input")', 20000, 'dark reload')
  await waitFor(win, '!!document.querySelector("[data-pdf-start]")', 20000, 'dark start card')
  await js(win, `document.querySelector('[data-pdf-start]').click()`)
  await waitFor(win, `!!document.querySelector('.pdf-toolbar')`, 20000, 'dark reader')
  await waitFor(
    win,
    `document.querySelector('.pdf-single .pdf-page-shell')?.dataset.state === 'ready'`,
    30000,
    'dark page rendered'
  )
  await js(win, `document.querySelector('[data-pdf-outline]').click()`)
  await waitFor(win, `!!document.querySelector('[data-pdf-panel]')`, 5000, 'dark outline panel')
  await waitFor(
    win,
    `document.querySelectorAll('.outline-row').length === ${restartCount}`,
    8000,
    'dark outline persisted rows'
  )
  const restartState = await js(
    win,
    `(()=>{const row=[...document.querySelectorAll('.outline-row')].find(r=>r.dataset.outlineId===${JSON.stringify(restartPick?.id)}); return {exists:!!row, expanded:row?.querySelector('button.outline-toggle')?.getAttribute('aria-expanded')||'', count:document.querySelectorAll('.outline-row').length, stored:localStorage.getItem(${JSON.stringify('jingyu.outline.v1:pdf:' + book.id)})||''}})()`
  )
  check(
    'outline collapse persists across app reload',
    restartState.exists &&
      restartState.expanded === 'false' &&
      restartState.count === restartCount &&
      restartState.stored.includes(restartPick?.id),
    JSON.stringify(restartState)
  )
  await js(win, `document.querySelector('.pp-close').click()`)
  await waitFor(win, `!document.querySelector('[data-pdf-panel]')`, 5000, 'dark outline closed')
  await sleep(300)
  await shot(win, 'pdf-dark')

  const failed = results.filter((r) => !r.ok)
  console.log(`\n${failed.length === 0 ? 'PDF E2E ALL PASS' : `${failed.length} PDF E2E FAILURES`}`)
  console.log(JSON.stringify({ userData, shotsDir, bookId: book.id, conversationId: conv.id, total: results.length, failed: failed.length }))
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
      console.error('PDF E2E ERROR', error)
      try {
        await shot(win, 'pdf-e2e-failure')
      } catch {
        /* ignore */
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
