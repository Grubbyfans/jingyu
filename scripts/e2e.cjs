/* End-to-end check for the TOC panel and instant chapter jump.
 * Runs the real Electron app with an isolated userData directory, imports the
 * sample + real books, drives the UI and captures screenshots.
 */
const { app, BrowserWindow } = require('electron')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFileSync } = require('child_process')

const projectDir = path.join(__dirname, '..')
const shotsDir = path.join(projectDir, 'docs', 'screenshots', 'v0.5')
const userData = process.env.E2E_DIR || path.join(os.tmpdir(), 'jingyu-e2e')
const samples = process.env.E2E_SAMPLES || path.join(os.tmpdir(), 'jingyu-samples')
const realEpub =
  process.env.E2E_REAL_EPUB || '/Users/zhou/book/《遮天》（精校版全本） (辰东 [辰东]) (z-lib.org).epub'
const realTxt = process.env.E2E_REAL_TXT || '/Users/zhou/book/《完美世界》作者：辰东.txt'

function ensureSamples() {
  execFileSync(process.env.NODE_BIN || 'node', [path.join(__dirname, 'make-samples.cjs'), samples], {
    stdio: 'inherit'
  })
}

ensureSamples()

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
function skip(name, reason) {
  results.push({ name, ok: true, skipped: true, detail: reason })
  console.log(`  skip ${name} :: ${reason}`)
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
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`
}

function openTocExpr() {
  return `(()=>{const b=document.querySelector('button[aria-label="目录"]'); if(!b||b.disabled) return false; b.click(); return true})()`
}

function clickTocItemExpr(text) {
  return `(()=>{const el=[...document.querySelectorAll('.toc-item')].find(b=>!b.disabled&&b.textContent.includes(${JSON.stringify(text)})); if(!el) return false; el.click(); return true})()`
}

async function history(win, conversationId) {
  return js(
    win,
    `window.api.chat.history(${JSON.stringify(conversationId)}, null, 80)`
  )
}

async function conversation(win, conversationId) {
  return js(win, `window.api.conversations.get(${JSON.stringify(conversationId)})`)
}

async function main(win) {
  win.setSize(1280, 860)
  win.focus()
  await waitFor(win, '!!document.querySelector(".composer-input")', 20000, 'composer mounted')
  await sleep(600)

  const hasRealEpub = fs.existsSync(realEpub)
  const hasRealTxt = fs.existsSync(realTxt)
  const primaryPath = hasRealEpub ? realEpub : path.join(samples, '长卷测试.epub')
  const primaryKeyword = hasRealEpub ? '遮天' : '长卷测试'
  const importPaths = [path.join(samples, '多级目录.epub'), path.join(samples, '山中记.epub'), primaryPath]
  if (hasRealTxt) importPaths.push(realTxt)
  const importResult = await js(
    win,
    `(async()=>{
      const paths = ${JSON.stringify(importPaths)};
      return window.api.library.importPaths(paths);
    })()`
  )
  check('import books', importResult.results.length >= 3, JSON.stringify(importResult.failures))

  const byTitle = {}
  for (const item of importResult.results) byTitle[item.book.title] = item
  const zhe = hasRealEpub ? byTitle['《遮天》（精校版全本）'] : byTitle['长卷测试']
  const multi = byTitle['多级目录']
  const wan = hasRealTxt
    ? Object.values(byTitle).find((item) => item.book.title.includes('完美世界'))
    : null
  if (hasRealEpub) {
    check('遮天 imported', !!zhe, Object.keys(byTitle).join('|'))
  } else {
    skip('遮天 imported', `缺少外部样书 ${realEpub}，改用生成的长卷测试 EPUB`)
  }
  if (hasRealTxt) {
    check('完美世界 imported', !!wan, Object.keys(byTitle).join('|'))
  } else {
    skip('完美世界 imported', `缺少外部样书 ${realTxt}`)
  }
  check('multi-toc imported', !!multi, Object.keys(byTitle).join('|'))
  check('primary book imported', !!zhe, Object.keys(byTitle).join('|'))
  if (!zhe || !multi) throw new Error('missing required books')

  const zheConv = await js(
    win,
    `window.api.conversations.create(${JSON.stringify(zhe.book.id)}, '主测试会话')`
  )
  const multiConv = await js(
    win,
    `window.api.conversations.create(${JSON.stringify(multi.book.id)}, '多级目录会话')`
  )
  check('conversations created', !!zheConv.id && !!multiConv.id, '')
  const project = await js(win, `window.api.projects.create('深读计划')`)
  await js(
    win,
    `window.api.conversations.moveToProject(${JSON.stringify(zheConv.id)}, ${JSON.stringify(project.id)})`
  )

  if (wan) {
    const wanToc = await js(win, `window.api.library.toc(${JSON.stringify(wan.book.id)})`)
    check('完美世界 toc count', wanToc.length === 2012, String(wanToc.length))
    check(
      '完美世界 no prose titles',
      wanToc.every((e) => !/[。！？；，、…]/.test(e.title) && !/回(?=合)/.test(e.title)),
      ''
    )
  } else {
    skip('完美世界 toc count', '缺少外部 TXT 样书')
    skip('完美世界 no prose titles', '缺少外部 TXT 样书')
  }
  const zheToc = await js(win, `window.api.library.toc(${JSON.stringify(zhe.book.id)})`)
  if (hasRealEpub) {
    check('遮天 epub toc count', zheToc.length === 1822, String(zheToc.length))
    check('遮天 toc has no toc page', !zheToc.some((e) => e.title === '目录'), '')
  } else {
    skip('遮天 epub toc count', `使用生成的长卷样本（${zheToc.length} 章）`)
    skip('遮天 toc has no toc page', '使用生成的长卷样本')
  }
  const primaryTocCount = zheToc.length
  check('primary toc count', primaryTocCount >= 300, String(primaryTocCount))

  await js(
    win,
    `window.api.settings.update(${JSON.stringify({
      lastConversationId: zheConv.id,
      theme: 'light',
      chunkSize: 110,
      outputSpeed: 'fast',
      thinkingDelay: false
    })})`
  )
  await win.webContents.reload()
  await waitFor(win, '!!document.querySelector(".composer-input")', 20000, 'reload composer')
  await waitFor(
    win,
    `document.querySelector('.ctx-doc-name') && document.querySelector('.ctx-doc-name').textContent.includes(${JSON.stringify(primaryKeyword)})`,
    20000,
    'primary active'
  )
  await sleep(500)

  check(
    'toc button present',
    await js(win, `!!document.querySelector('button[aria-label="目录"]')`),
    ''
  )

  // First message -> history baseline
  await js(win, setValueExpr('textarea.composer-input', '继续'))
  await js(win, `document.querySelector('[data-send]').click()`)
  await waitFor(win, `!!document.querySelector('.send-btn.stop')`, 5000, 'streaming started')
  await waitFor(win, `!document.querySelector('.send-btn.stop')`, 25000, 'first reply committed')
  const baseline = (await history(win, zheConv.id)).messages
  check('baseline history has assistant', baseline.some((m) => m.role === 'assistant'), String(baseline.length))

  // Panel open + automatic current location
  await js(win, openTocExpr())
  await waitFor(win, `!!document.querySelector('.toc-panel')`, 8000, 'toc panel open')
  await waitFor(win, `document.querySelectorAll('.toc-item').length > 0`, 8000, 'toc items')
  const panelInfo = await js(
    win,
    `(()=>{
      const panel=document.querySelector('.toc-panel');
      const items=[...document.querySelectorAll('.toc-item')];
      return {
        count: document.querySelector('.toc-count')?.textContent,
        page: document.querySelector('.toc-page-info')?.textContent,
        items: items.length,
        current: document.querySelectorAll('.toc-item.current').length,
        currentText: document.querySelector('.toc-item.current')?.textContent,
        height: panel ? panel.getBoundingClientRect().height : 0,
        viewport: window.innerHeight
      };
    })()`
  )
  check('panel chapter count', new RegExp(String(primaryTocCount)).test(panelInfo.count || ''), panelInfo.count)
  check('page size 20', panelInfo.items === 20, String(panelInfo.items))
  check('current chapter highlighted', panelInfo.current === 1, String(panelInfo.currentText))
  check('panel fits viewport', panelInfo.height <= panelInfo.viewport, `${panelInfo.height}/${panelInfo.viewport}`)
  await shot(win, 'toc-panel-light')

  // Search by number
  await js(win, setValueExpr('.toc-search-input', '第100章'))
  await waitFor(
    win,
    `document.querySelector('.toc-count')?.textContent.startsWith('匹配')`,
    5000,
    'search result count'
  )
  const searchInfo = await js(
    win,
    `(()=>({count:document.querySelector('.toc-count')?.textContent, first:document.querySelector('.toc-item')?.textContent}))()`
  )
  check(
    'search by chapter number',
    /^第100章/.test(searchInfo.first || '') && /匹配 1 项/.test(searchInfo.count || ''),
    JSON.stringify(searchInfo)
  )
  await shot(win, 'toc-search-light')
  await js(win, `document.querySelector('.toc-clear').click()`)
  await waitFor(win, `document.querySelector('.toc-count')?.textContent.includes(${JSON.stringify(String(primaryTocCount))})`, 5000, 'search cleared')

  // Pagination + go to page + locate
  await js(win, `document.querySelectorAll('.toc-pg')[1].click()`)
  const page2 = await js(win, `document.querySelector('.toc-page-info')?.textContent`)
  check('next page', /第 2 \//.test(page2 || ''), page2)
  await js(win, setValueExpr('.toc-page-input', '50'))
  await js(win, `document.querySelector('.toc-page-input').dispatchEvent(new Event('change',{bubbles:true}))`)
  const page50 = await js(win, `document.querySelector('.toc-page-info')?.textContent`)
  check('go to page 50', /第 50 \//.test(page50 || ''), page50)
  await js(win, `document.querySelector('.toc-locate').click()`)
  const located = await js(win, `document.querySelector('.toc-page-info')?.textContent`)
  check('locate current chapter page', /第 1 \//.test(located || ''), located)

  // Close behaviors: button toggle, outside click, Esc
  await js(win, `document.querySelector('button[aria-label="目录"]').click()`)
  await waitFor(win, `!document.querySelector('.toc-panel')`, 4000, 'toggle closes')
  await js(win, openTocExpr())
  await waitFor(win, `!!document.querySelector('.toc-panel')`, 4000, 'reopen 1')
  await js(win, `document.querySelector('.chat-view').dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}))`)
  await waitFor(win, `!document.querySelector('.toc-panel')`, 4000, 'outside closes')
  await js(win, openTocExpr())
  await waitFor(win, `!!document.querySelector('.toc-panel')`, 4000, 'reopen 2')
  await js(win, `document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))`)
  await waitFor(win, `!document.querySelector('.toc-panel')`, 4000, 'esc closes')

  // Jump + immediate stream
  await js(win, openTocExpr())
  await waitFor(win, `!!document.querySelector('.toc-panel')`, 5000, 'toc for jump')
  await js(win, setValueExpr('.toc-search-input', '第100章'))
  await waitFor(win, `!!document.querySelector('.toc-item') && !document.querySelector('.toc-item').disabled`, 5000, 'jump item')
  await js(win, clickTocItemExpr('第100章'))
  await waitFor(win, `!document.querySelector('.toc-panel')`, 4000, 'panel closes on jump')
  await waitFor(
    win,
    `[...document.querySelectorAll('.msg.user')].some(m=>m.textContent.includes('跳转至 第100章'))`,
    6000,
    'jump message'
  )
  await waitFor(win, `!!document.querySelector('.send-btn.stop')`, 8000, 'stream starts immediately')
  await sleep(450)
  await shot(win, 'toc-jump-light')
  await waitFor(win, `!document.querySelector('.send-btn.stop')`, 25000, 'jump reply committed')

  const afterJump = await history(win, zheConv.id)
  const zheState = await conversation(win, zheConv.id)
  check('jump message is user message', afterJump.messages.some((m) => m.role === 'user' && m.content.startsWith('跳转至 第100章')), '')
  check('history preserved', afterJump.messages.filter((m) => m.role === 'assistant').length >= 2, String(afterJump.messages.length))
  check('position moved', zheState.chapterIndex === 100 && zheState.charOffset > 0, `${zheState.chapterIndex}/${zheState.charOffset}`)
  check(
    'no duplicate chapter title',
    await js(
      win,
      `(()=>{const msgs=[...document.querySelectorAll('.msg.assistant')]; const last=msgs[msgs.length-1]; if(!last) return false; const title=last.querySelector('.chapter-title')?.textContent||''; const first=last.querySelector('.para')?.textContent||''; return !title || !first.trim().startsWith(title.trim())})()`
    ),
    ''
  )

  // Restart persistence
  await win.webContents.reload()
  await waitFor(win, '!!document.querySelector(".composer-input")', 20000, 'restart composer')
  await waitFor(
    win,
    `document.querySelector('.ctx-doc-name') && document.querySelector('.ctx-doc-name').textContent.includes(${JSON.stringify(primaryKeyword)})`,
    20000,
    'restart active book'
  )
  await sleep(600)
  const restarted = await conversation(win, zheConv.id)
  check('position survives restart', restarted.chapterIndex === 100 && restarted.charOffset > 0, `${restarted.chapterIndex}/${restarted.charOffset}`)
  check(
    'history survives restart',
    await js(win, `[...document.querySelectorAll('.msg.user')].some(m=>m.textContent.includes('跳转至 第100章'))`),
    ''
  )

  // Jump while streaming should commit shown content first
  await js(win, setValueExpr('textarea.composer-input', '继续'))
  await js(win, `document.querySelector('[data-send]').click()`)
  await waitFor(win, `!!document.querySelector('.send-btn.stop')`, 5000, 'streaming for interrupt')
  await waitFor(
    win,
    `(()=>{const list=[...document.querySelectorAll('.msg.assistant .para')]; const last=list[list.length-1]; return last && last.textContent.length>20})()`,
    8000,
    'some text shown'
  )
  await js(win, openTocExpr())
  await waitFor(win, `!!document.querySelector('.toc-panel')`, 5000, 'toc during stream')
  await js(win, setValueExpr('.toc-search-input', '第200章'))
  await waitFor(win, `!!document.querySelector('.toc-item') && !document.querySelector('.toc-item').disabled`, 5000, 'interrupt item')
  await js(win, clickTocItemExpr('第200章'))
  await waitFor(
    win,
    `[...document.querySelectorAll('.msg.user')].some(m=>m.textContent.includes('跳转至 第200章'))`,
    6000,
    'interrupt jump message'
  )
  await waitFor(win, `!!document.querySelector('.send-btn.stop')`, 8000, 'interrupt stream starts')
  await waitFor(win, `!document.querySelector('.send-btn.stop')`, 30000, 'interrupt reply committed')
  const interrupted = await history(win, zheConv.id)
  check('stream stopped and saved', interrupted.messages.some((m) => m.role === 'assistant' && m.status === 'stopped'), '')
  check('jump during stream lands later chapter', (await conversation(win, zheConv.id)).chapterIndex === 200, '')

  // Rapid double click -> one jump message only
  await js(win, openTocExpr())
  await waitFor(win, `!!document.querySelector('.toc-panel')`, 5000, 'toc rapid')
  await js(win, setValueExpr('.toc-search-input', '第300章'))
  await waitFor(win, `!!document.querySelector('.toc-item') && !document.querySelector('.toc-item').disabled`, 5000, 'rapid item')
  await js(
    win,
    `(()=>{const el=[...document.querySelectorAll('.toc-item')].find(b=>!b.disabled&&b.textContent.includes('第300章')); if(!el) return false; const ev=()=>el.dispatchEvent(new MouseEvent('click',{bubbles:true})); ev(); ev(); return true})()`
  )
  await waitFor(
    win,
    `[...document.querySelectorAll('.msg.user')].some(m=>m.textContent.includes('跳转至 第300章'))`,
    6000,
    'rapid jump message'
  )
  await waitFor(win, `!!document.querySelector('.send-btn.stop')`, 8000, 'rapid stream starts')
  await waitFor(win, `!document.querySelector('.send-btn.stop')`, 30000, 'rapid reply committed')
  const rapid = await history(win, zheConv.id)
  check(
    'rapid clicks produce one jump',
    rapid.messages.filter((m) => m.role === 'user' && m.content.startsWith('跳转至 第300章')).length === 1,
    ''
  )
  check('rapid clicks end at last target', (await conversation(win, zheConv.id)).chapterIndex === 300, '')

  // Composer project selector (shares moveToProject)
  await js(win, `document.querySelector('.ctx-doc.project').click()`)
  await waitFor(win, `!!document.querySelector('.ctx-menu')`, 4000, 'project menu open')
  const projectMenuInfo = await js(
    win,
    `(()=>{
      const items=[...document.querySelectorAll('.ctx-menu .menu-item')].map(b=>b.textContent.trim());
      return { items, checked: document.querySelectorAll('.ctx-menu .menu-item.checked').length };
    })()`
  )
  check('project menu lists project', projectMenuInfo.items.some((t) => t.includes('深读计划')), JSON.stringify(projectMenuInfo.items))
  check('project menu marks current', projectMenuInfo.checked >= 1, String(projectMenuInfo.checked))
  await sleep(300)
  await shot(win, 'project-selector-light')
  await js(win, `document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))`)
  await waitFor(win, `!document.querySelector('.ctx-menu')`, 4000, 'project menu closed')

  // Extra turns for retention trimming
  for (let i = 0; i < 2; i++) {
    await js(win, setValueExpr('textarea.composer-input', '继续'))
    await js(win, `document.querySelector('[data-send]').click()`)
    await waitFor(win, `!!document.querySelector('.send-btn.stop')`, 6000, `extra stream ${i}`)
    await waitFor(win, `!document.querySelector('.send-btn.stop')`, 30000, `extra reply ${i}`)
  }
  const beforeTrim = await history(win, zheConv.id)
  const turnsBeforeTrim = beforeTrim.messages.filter((m) => m.role === 'assistant').length
  check('more than five completed turns before trim', turnsBeforeTrim > 5, String(turnsBeforeTrim))

  // History retention setting in Output tab
  await js(win, `window.dispatchEvent(new KeyboardEvent('keydown',{key:',',metaKey:true}))`)
  await waitFor(win, `!!document.querySelector('.settings')`, 6000, 'settings open')
  await js(win, `[...document.querySelectorAll('.nav-item')].find(b=>b.textContent.includes('输出')).click()`)
  await waitFor(win, `!!document.querySelector('.seg button')`, 4000, 'output tab')
  const retentionInfo = await js(
    win,
    `(()=>({labels:[...document.querySelectorAll('.seg button')].map(b=>b.textContent.trim()), on:[...document.querySelectorAll('.seg button.on')].map(b=>b.textContent.trim())}))()`
  )
  check('retention options 5/10/20/50', JSON.stringify(retentionInfo.labels) === JSON.stringify(['5','10','20','50']), JSON.stringify(retentionInfo.labels))
  check('retention default 10', retentionInfo.on[0] === '10', JSON.stringify(retentionInfo.on))
  await sleep(300)
  await shot(win, 'history-retention-light')
  await js(win, `[...document.querySelectorAll('.seg button')].find(b=>b.textContent.trim()==='5').click()`)
  await waitFor(win, `!!document.querySelector('.dialog')`, 4000, 'retention confirm')
  await js(win, `document.querySelector('.dialog-actions .btn.primary').click()`)
  await waitFor(win, `!document.querySelector('.dialog')`, 6000, 'retention confirmed')
  await waitFor(
    win,
    `document.querySelectorAll('.msg.user').length === 5`,
    8000,
    'dom trimmed to 5 turns'
  )
  const afterTrim = await history(win, zheConv.id)
  const trimmedConv = await conversation(win, zheConv.id)
  check('db trimmed to 5 turns', afterTrim.messages.filter((m) => m.role === 'assistant').length === 5, String(afterTrim.messages.length))
  check('trim keeps reading position', trimmedConv.chapterIndex === 300 && trimmedConv.charOffset > 0, `${trimmedConv.chapterIndex}/${trimmedConv.charOffset}`)
  await js(win, `document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))`)
  await waitFor(win, `!document.querySelector('.settings')`, 4000, 'settings closed')

  // Sidebar drag-and-drop into project
  const dragInfo = await js(
    win,
    `(()=>{
      const rows=[...document.querySelectorAll('.conv-row')];
      const src=rows.find(r=>r.textContent.includes('多级目录会话'));
      const target=document.querySelector('.project-row');
      if(!src||!target) return {ok:false};
      window.__e2eDrag = { src, target, dt: new DataTransfer() };
      src.dispatchEvent(new DragEvent('dragstart',{bubbles:true,dataTransfer:window.__e2eDrag.dt}));
      target.dispatchEvent(new DragEvent('dragover',{bubbles:true,cancelable:true,dataTransfer:window.__e2eDrag.dt}));
      return {ok:true};
    })()`
  )
  await sleep(250)
  const dragHighlight = await js(
    win,
    `(()=>{const el=document.querySelector('.project-row.drop-target'); return {highlight:!!el, dragging:document.querySelectorAll('.conv-row.dragging').length}})()`
  )
  check(
    'drag start + target highlight',
    dragInfo.ok && dragHighlight.highlight && dragHighlight.dragging === 1,
    JSON.stringify({ ...dragInfo, ...dragHighlight })
  )
  await sleep(200)
  await waitFor(win, `document.querySelectorAll('.toast').length === 0`, 6000, 'toasts cleared for drag shot')
  await shot(win, 'sidebar-drag-light')
  await js(
    win,
    `(()=>{
      const { src, target, dt } = window.__e2eDrag;
      target.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:dt}));
      src.dispatchEvent(new DragEvent('dragend',{bubbles:true,dataTransfer:dt}));
      delete window.__e2eDrag;
      return true;
    })()`
  )
  await waitFor(
    win,
    `(async()=>{const c=await window.api.conversations.get(${JSON.stringify(multiConv.id)}); return c.projectId===${JSON.stringify(project.id)}})()`,
    6000,
    'drag moved conversation'
  )
  check('drag moved conversation into project', true, '')
  check('drag did not change reading position', (await conversation(win, multiConv.id)).chapterIndex === 0, '')

  // Global new chat draft
  await js(win, `document.querySelector('.new-chat').click()`)
  await waitFor(win, `!!document.querySelector('.draft-state')`, 5000, 'draft state')
  const draftInfo = await js(
    win,
    `(()=>({
      title: document.querySelector('.tb-title')?.textContent,
      sendDisabled: document.querySelector('[data-send]')?.disabled,
      projectHint: document.querySelector('.draft-project')?.textContent || '',
      activeConv: document.querySelectorAll('.conv-row.active').length
    }))()`
  )
  check('new chat opens draft', draftInfo.title === '新聊天', draftInfo.title)
  check('draft send disabled', draftInfo.sendDisabled === true, String(draftInfo.sendDisabled))
  check('draft inherits project', draftInfo.projectHint.includes('深读计划'), draftInfo.projectHint)
  check('draft not a persisted conversation', draftInfo.activeConv === 0, String(draftInfo.activeConv))
  await sleep(300)
  await waitFor(win, `document.querySelectorAll('.toast').length === 0`, 6000, 'toasts cleared for draft shot')
  await shot(win, 'new-chat-light')

  // Attach a book from the draft
  const convCountBefore = (await js(win, `window.api.conversations.list()`)).length
  await js(win, `document.querySelector('.draft-state .btn.primary').click()`)
  await waitFor(win, `!!document.querySelector('.ctx-menu')`, 4000, 'draft book menu')
  await js(
    win,
    `(()=>{const b=[...document.querySelectorAll('.ctx-menu .menu-item')].find(x=>x.textContent.includes(${JSON.stringify(primaryKeyword)})); if(!b) return false; b.click(); return true})()`
  )
  await waitFor(win, `!document.querySelector('.draft-state')`, 8000, 'draft converted')
  await sleep(500)
  const attached = await js(
    win,
    `(async()=>{
      const list = await window.api.conversations.list();
      const fresh = [...list].sort((a,b)=>b.updatedAt-a.updatedAt)[0];
      const h = await window.api.chat.history(fresh.id, null, 80);
      return {
        id: fresh.id,
        count: list.length,
        projectId: fresh.projectId,
        bookTitle: fresh.bookTitle,
        chapterIndex: fresh.chapterIndex,
        messages: h.messages.length,
        sendDisabled: document.querySelector('[data-send]')?.disabled,
        docName: [...document.querySelectorAll('.ctx-doc-name')].map(e=>e.textContent).join('|')
      };
    })()`
  )
  check('draft converts to conversation', attached.count === convCountBefore + 1, `${convCountBefore}->${attached.count}`)
  check('attached book is primary', attached.bookTitle.includes(primaryKeyword), attached.bookTitle)
  check('attached conversation inherits project', attached.projectId === project.id, String(attached.projectId))
  check('attached conversation has independent progress', attached.chapterIndex === 0, String(attached.chapterIndex))
  check('no automatic output after attach', attached.messages === 0, String(attached.messages))
  check('send enabled after attach', attached.sendDisabled === false, String(attached.sendDisabled))

  // Project deletion nullifies projectId but keeps conversations
  const projectLifecycle = await js(
    win,
    `(async()=>{
      const temp = await window.api.projects.create('临时项目');
      await window.api.conversations.moveToProject(${JSON.stringify(attached.id)}, temp.id);
      await window.api.projects.remove(temp.id);
      const conv = await window.api.conversations.get(${JSON.stringify(attached.id)});
      return { exists: !!conv.id, projectId: conv.projectId };
    })()`
  )
  check('project delete keeps conversation', projectLifecycle.exists && projectLifecycle.projectId === null, JSON.stringify(projectLifecycle))

  // Book deletion refused while referenced
  const deleteGuard = await js(
    win,
    `(async()=>{
      try {
        await window.api.library.deleteBook(${JSON.stringify(zhe.book.id)});
        return { refused: false, message: '' };
      } catch (error) {
        return { refused: true, message: String(error && error.message ? error.message : error) };
      }
    })()`
  )
  check('book delete refused with chats', deleteGuard.refused && /会话/.test(deleteGuard.message), deleteGuard.message)


  // Multi-level EPUB with anchors
  await js(win, `window.api.settings.update({ lastConversationId: ${JSON.stringify(multiConv.id)}, theme: 'light' })`)
  await win.webContents.reload()
  await waitFor(win, '!!document.querySelector(".composer-input")', 20000, 'multi reload')
  await waitFor(
    win,
    `document.querySelector('.ctx-doc-name') && document.querySelector('.ctx-doc-name').textContent.includes('多级目录')`,
    20000,
    'multi active'
  )
  await sleep(500)
  await js(win, openTocExpr())
  await waitFor(win, `!!document.querySelector('.toc-panel')`, 5000, 'multi toc')
  const multiInfo = await js(
    win,
    `(()=>({items:document.querySelectorAll('.toc-item').length, indented:[...document.querySelectorAll('.toc-item')].map(b=>parseInt(b.style.paddingLeft)||0)}))()`
  )
  check('multi toc four entries', multiInfo.items === 4, String(multiInfo.items))
  check('multi toc levels indented', multiInfo.indented.filter((n) => n > 10).length === 2, JSON.stringify(multiInfo.indented))
  await sleep(300)
  await shot(win, 'toc-multilevel-light')
  await js(win, setValueExpr('.toc-search-input', '第二章'))
  await waitFor(win, `!!document.querySelector('.toc-item')`, 5000, 'multi search')
  await js(win, clickTocItemExpr('第二章'))
  await waitFor(
    win,
    `[...document.querySelectorAll('.msg.user')].some(m=>m.textContent.includes('跳转至 第二章'))`,
    6000,
    'multi jump message'
  )
  await waitFor(win, `!!document.querySelector('.send-btn.stop')`, 8000, 'multi stream starts')
  await waitFor(win, `!document.querySelector('.send-btn.stop')`, 25000, 'multi jump committed')
  const multiState = await conversation(win, multiConv.id)
  check('epub anchor jump chapter', multiState.chapterIndex === 0, String(multiState.chapterIndex))
  check('epub anchor jump offset > 0', multiState.charOffset > 0, String(multiState.charOffset))
  const multiHistory = await history(win, multiConv.id)
  const lastAssistant = [...multiHistory.messages].reverse().find((m) => m.role === 'assistant')
  check(
    'epub anchor slice starts at heading',
    !!lastAssistant && lastAssistant.content.startsWith('第二章 光'),
    JSON.stringify(lastAssistant ? lastAssistant.content.slice(0, 20) : null)
  )

  // Immersive reading: paragraph progress, continuous scroll, no messages
  await js(
    win,
    `window.api.settings.update({ lastConversationId: ${JSON.stringify(zheConv.id)}, theme: 'light' })`
  )
  await win.webContents.reload()
  await waitFor(win, '!!document.querySelector(".composer-input")', 20000, 'reading reload')
  await waitFor(
    win,
    `document.querySelector('.ctx-doc-name') && document.querySelector('.ctx-doc-name').textContent.includes(${JSON.stringify(primaryKeyword)})`,
    20000,
    'reading active book'
  )
  await sleep(400)
  const beforeReading = await conversation(win, zheConv.id)
  const beforeHistory = await history(win, zheConv.id)
  await js(win, `document.querySelector('[data-reading-toggle]').click()`)
  await waitFor(win, '!!document.querySelector("[data-reading-view]")', 8000, 'reading view mounts')
  const readingState = await waitFor(
    win,
    `(()=>{
      const paras = document.querySelectorAll('.rd-para');
      if (!paras.length) return null;
      return {
        paras: paras.length,
        chapters: document.querySelectorAll('.rd-chapter').length,
        inputDisabled: document.querySelector('.composer-input').disabled,
        sendDisabled: document.querySelector('[data-send]').disabled
      };
    })()`,
    15000,
    'reading content'
  )
  check('reading renders paragraphs', readingState.paras > 0 && readingState.chapters > 0, JSON.stringify(readingState))
  check(
    'reading keeps composer visible but disabled',
    readingState.inputDisabled && readingState.sendDisabled,
    JSON.stringify(readingState)
  )
  await sleep(300)
  const initialVisible = await js(
    win,
    `(()=>{
      const off = ${JSON.stringify(beforeReading.charOffset)};
      const ch = ${JSON.stringify(beforeReading.chapterIndex)};
      let best = null;
      document.querySelectorAll('.rd-para').forEach((p) => {
        const c = Number(p.dataset.chapter);
        const o = Number(p.dataset.off);
        if (c === ch && o <= off && (!best || o > best.o)) best = { el: p, o };
      });
      if (!best) return null;
      const r = best.el.getBoundingClientRect();
      const s = document.querySelector('[data-reading-scroller]').getBoundingClientRect();
      return { top: Math.round(r.top - s.top), off: best.o };
    })()`
  )
  check('reading opens at saved paragraph', !!initialVisible && initialVisible.top <= 160, JSON.stringify(initialVisible))
  await shot(win, 'reading-light')
  await js(
    win,
    `(()=>{const s=document.querySelector('[data-reading-scroller]'); s.scrollTop=s.scrollHeight; return s.scrollTop})()`
  )
  await sleep(1800)
  const afterReading = await conversation(win, zheConv.id)
  check(
    'reading scroll advances paragraph progress',
    afterReading.chapterIndex > beforeReading.chapterIndex ||
      afterReading.charOffset > beforeReading.charOffset,
    `${beforeReading.chapterIndex}/${beforeReading.charOffset} -> ${afterReading.chapterIndex}/${afterReading.charOffset}`
  )
  const afterHistory = await history(win, zheConv.id)
  check(
    'reading adds no messages',
    afterHistory.messages.length === beforeHistory.messages.length,
    `${beforeHistory.messages.length} -> ${afterHistory.messages.length}`
  )
  await js(win, `window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`)
  await waitFor(
    win,
    `!document.querySelector('[data-reading-view]') && !!document.querySelector('.chat-view')`,
    6000,
    'escape leaves reading'
  )
  const reenabled = await js(win, `!document.querySelector('.composer-input').disabled`)
  check('composer re-enabled after reading', reenabled, '')

  // Dark theme screenshot
  await js(win, `window.api.settings.update({ theme: 'dark' })`)
  await win.webContents.reload()
  await waitFor(win, '!!document.querySelector(".composer-input")', 20000, 'dark reload')
  await waitFor(win, `document.documentElement.dataset.theme === 'dark'`, 8000, 'dark theme applied')
  await sleep(500)
  await js(win, openTocExpr())
  await waitFor(win, `!!document.querySelector('.toc-panel')`, 5000, 'dark toc')
  await sleep(400)
  await shot(win, 'toc-panel-dark')

  // Small window
  win.setSize(820, 620)
  await sleep(600)
  const small = await js(
    win,
    `(()=>{const p=document.querySelector('.toc-panel'); const r=p?p.getBoundingClientRect():null; return {height:r?r.height:0, top:r?r.top:0, viewport:window.innerHeight, innerWidth:window.innerWidth}})()`
  )
  check('small window panel fits', small.height > 0 && small.top >= 0 && small.height <= small.viewport, JSON.stringify(small))
  await shot(win, 'toc-min-window-dark')

  const failed = results.filter((r) => !r.ok)
  const skipped = results.filter((r) => r.skipped)
  console.log(`\n${failed.length === 0 ? 'E2E ALL PASS' : `${failed.length} E2E FAILURES`}`)
  console.log(JSON.stringify({ userData, shotsDir, total: results.length, failed: failed.length, skipped: skipped.length }))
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
      console.error('E2E ERROR', error)
      try {
        await shot(win, 'e2e-failure')
      } catch {
        /* ignore */
      }
      code = 1
    }
    setTimeout(() => {
      cleanup()
      app.exit(code === 0 ? 0 : 1)
    }, 400)
  })
})

process.on('uncaughtException', (error) => {
  console.error('UNCAUGHT', error)
  cleanup()
  app.exit(1)
})

require(path.join(projectDir, 'out', 'main', 'index.js'))
