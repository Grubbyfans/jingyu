/* PDF 重排统一回归入口：
 * 自动生成 8 类确定性 fixture，逐类执行重排，检查结构、OCR、图片、EPUB 与失败隔离，
 * 输出量化指标并与 docs/reflow-regression-baseline.json 基线对比。
 *
 * 环境变量：
 *   E2E_REFLOW_FIXTURES_DIR   fixture 输出目录（默认系统临时目录）
 *   E2E_REFLOW_REG_DIR        隔离的 userData 目录
 *   E2E_UPDATE_BASELINE=1     将本轮指标写入基线 JSON
 *   E2E_EPUBCHECK=0           跳过可选 EPUBCheck（未安装时自动跳过）
 *   E2E_KEEP=1                保留临时目录
 */
const { app } = require('electron')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFileSync } = require('child_process')
const JSZip = require('jszip')

const projectDir = path.join(__dirname, '..')
const userData = process.env.E2E_REFLOW_REG_DIR || path.join(os.tmpdir(), 'jingyu-e2e-reflow-regression')
const fixturesDir =
  process.env.E2E_REFLOW_FIXTURES_DIR || path.join(os.tmpdir(), 'jingyu-reflow-fixtures')
const baselinePath = path.join(projectDir, 'docs', 'reflow-regression-baseline.json')
const reportPath =
  process.env.E2E_REPORT_PATH || path.join(fixturesDir, 'reflow-regression-report.json')
const epubcheckBin = findEpubCheck()

function findEpubCheck() {
  if (process.env.E2E_EPUBCHECK === '0') return null
  const candidates = [
    process.env.E2E_EPUBCHECK_BIN,
    '/opt/homebrew/bin/epubcheck',
    '/usr/local/bin/epubcheck'
  ].filter(Boolean)
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate
  }
  return null
}

if (fs.existsSync(userData)) fs.rmSync(userData, { recursive: true, force: true })
fs.mkdirSync(userData, { recursive: true })
app.setPath('userData', userData)

function cleanup() {
  if (process.env.E2E_KEEP === '1') return
  try {
    fs.rmSync(userData, { recursive: true, force: true })
    fs.rmSync(fixturesDir, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
}

function generateFixtures() {
  if (fs.existsSync(fixturesDir)) fs.rmSync(fixturesDir, { recursive: true, force: true })
  const generator = path.join(__dirname, 'make-reflow-fixtures.cjs')
  execFileSync(process.env.NODE_BIN || 'node', [generator, fixturesDir], { stdio: 'inherit' })
  return JSON.parse(fs.readFileSync(path.join(fixturesDir, 'manifest.json'), 'utf8'))
}

const manifest = generateFixtures()
const results = []
const categoryMetrics = {}

function check(category, name, ok, detail = '') {
  results.push({ category, name, ok, detail })
  console.log(
    `${ok ? '  ok ' : 'FAIL '} [${category}] ${name}${detail ? ` :: ${detail}` : ''}`
  )
}

function skip(category, name, reason = '') {
  results.push({ category, name, ok: true, skipped: true, detail: reason })
  console.log(`  skip [${category}] ${name}${reason ? ` :: ${reason}` : ''}`)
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
  let red = 0
  let redX = 0
  let redY = 0
  let magenta = 0
  const pixels = image.width * image.height
  for (let y = 0; y < image.height; y++) {
    for (let x = 0; x < image.width; x++) {
      const i = (y * image.width + x) * 4
      const r = data[i]
      const g = data[i + 1]
      const b = data[i + 2]
      const luminance = r * 0.299 + g * 0.587 + b * 0.114
      if (luminance < 244) nonWhite++
      if (r > 170 && r > g + 70 && r > b + 70) {
        red++
        redX += x
        redY += y
      }
      if (r > 170 && b > 170 && g < 110) magenta++
    }
  }
  const redCentroid = red > 0 ? { x: redX / red / image.width, y: redY / red / image.height } : null
  let quadrant = null
  if (redCentroid) {
    const vertical = redCentroid.y < 0.5 ? 'top' : 'bottom'
    const horizontal = redCentroid.x < 0.5 ? 'left' : 'right'
    quadrant = `${vertical}-${horizontal}`
  }
  return {
    width: image.width,
    height: image.height,
    bytes: buffer.length,
    png: buffer[0] === 0x89 && buffer[1] === 0x50,
    jpeg: buffer[0] === 0xff && buffer[1] === 0xd8,
    nonWhiteRatio: nonWhite / pixels,
    redRatio: red / pixels,
    magentaRatio: magenta / pixels,
    redCentroid,
    quadrant
  }
}

async function readArtifact(bookId, version, expectedPages) {
  const dir = path.join(userData, 'reflow', bookId, version)
  const manifestFile = path.join(dir, 'manifest.json')
  const contentFile = path.join(dir, 'content.json')
  const mapFile = path.join(dir, 'map.json')
  const epubFile = path.join(dir, 'book.epub')
  const artifactManifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'))
  const content = JSON.parse(fs.readFileSync(contentFile, 'utf8'))
  const map = JSON.parse(fs.readFileSync(mapFile, 'utf8'))
  const blocks = (content.chapters || []).flatMap((chapter) =>
    (chapter.blocks || []).map((block) => ({ ...block, chapterIndex: chapter.index, chapterTitle: chapter.title }))
  )
  const images = []
  for (const image of artifactManifest.images || []) {
    const file = path.join(dir, 'images', image.file)
    const analysis = fs.existsSync(file) ? await analyzeImage(file) : null
    images.push({ ...image, analysis })
  }
  const imageCount = images.length
  const nonBlank = images.filter(
    (item) =>
      item.analysis &&
      (item.analysis.png || item.analysis.jpeg) &&
      item.analysis.nonWhiteRatio >= 0.002 &&
      item.analysis.width >= 24 &&
      item.analysis.height >= 16 &&
      item.analysis.bytes >= 512
  ).length
  const epubValidation = await validateEpub(epubFile, dir)
  return {
    dir,
    artifactManifest,
    content,
    map,
    blocks,
    images,
    imageNonBlankRate: imageCount > 0 ? nonBlank / imageCount : 1,
    nonBlankImages: nonBlank,
    epubValidation,
    files: {
      manifest: fs.existsSync(manifestFile),
      content: fs.existsSync(contentFile),
      map: fs.existsSync(mapFile),
      epub: fs.existsSync(epubFile)
    },
    expectedPages
  }
}

async function validateEpub(epubFile, artifactDir) {
  const errors = []
  if (!fs.existsSync(epubFile)) {
    return { ok: false, errors: ['book.epub missing'], epubcheck: 'skipped' }
  }
  const buffer = fs.readFileSync(epubFile)
  if (
    buffer.length < 30 ||
    buffer.readUInt32LE(0) !== 0x04034b50 ||
    buffer.readUInt16LE(8) !== 0 ||
    buffer.subarray(30, 38).toString('latin1') !== 'mimetype'
  ) {
    errors.push('mimetype must be first and stored uncompressed')
  }
  let zip = null
  try {
    zip = await JSZip.loadAsync(buffer)
  } catch (error) {
    return { ok: false, errors: [`zip 无法解析: ${error.message}`], epubcheck: 'skipped' }
  }
  const names = new Set(Object.keys(zip.files))
  const readText = async (name) => {
    const entry = zip.files[name]
    if (!entry) return null
    return entry.async('string')
  }
  const requireFile = async (name) => {
    const text = await readText(name)
    if (!text) errors.push(`缺少文件 ${name}`)
    return text
  }
  if ((await readText('mimetype'))?.trim() !== 'application/epub+zip') {
    errors.push('mimetype 内容不正确')
  }
  const container = await requireFile('META-INF/container.xml')
  if (container && !/full-path=["']OEBPS\/content\.opf["']/.test(container)) {
    errors.push('container.xml 未指向 OEBPS/content.opf')
  }
  const opfXml = await requireFile('OEBPS/content.opf')
  if (opfXml) {
    const manifestItems = [...opfXml.matchAll(/<item\b[^>]*>/g)].map((match) => match[0])
    const manifestById = new Map()
    for (const tag of manifestItems) {
      const id = /\bid="([^"]+)"/.exec(tag)?.[1]
      const href = /\bhref="([^"]+)"/.exec(tag)?.[1]
      const mediaType = /\bmedia-type="([^"]+)"/.exec(tag)?.[1]
      if (!id || !href) {
        errors.push(`manifest item 不完整: ${tag}`)
        continue
      }
      manifestById.set(id, { href, mediaType })
      const zipName = `OEBPS/${href.replace(/^\.\//, '')}`
      if (!names.has(zipName)) errors.push(`manifest 引用的文件不存在: ${zipName}`)
    }
    const spineBlock = /<spine\b[^>]*>([\s\S]*?)<\/spine>/.exec(opfXml)?.[1] || ''
    const itemRefs = [...spineBlock.matchAll(/<itemref\b[^>]*\bidref="([^"]+)"/g)].map((m) => m[1])
    if (itemRefs.length === 0) errors.push('spine 为空')
    for (const idref of itemRefs) {
      if (!manifestById.has(idref)) errors.push(`spine 引用的 manifest id 不存在: ${idref}`)
    }
    if (!/<dc:title>/.test(opfXml)) errors.push('缺少 dc:title')
    if (!/<dc:language>/.test(opfXml)) errors.push('缺少 dc:language')
    if (!/<dc:identifier\b/.test(opfXml)) errors.push('缺少 dc:identifier')
    if (!/dcterms:modified/.test(opfXml)) errors.push('缺少 dcterms:modified')
    if (!manifestById.has('nav')) errors.push('缺少 nav 清单项')

    const nav = await requireFile('OEBPS/nav.xhtml')
    if (nav) {
      for (const match of nav.matchAll(/href="([^"]+)"/g)) {
        await validateLink(match[1], names, zip, errors, 'nav.xhtml')
      }
    }
    const ncx = await requireFile('OEBPS/toc.ncx')
    if (ncx) {
      if (!/<navMap>/.test(ncx)) errors.push('toc.ncx 缺少 navMap')
      for (const match of ncx.matchAll(/<content\s+src="([^"]+)"/g)) {
        await validateLink(match[1], names, zip, errors, 'toc.ncx')
      }
    }
    for (const [id, item] of manifestById) {
      if (!item.mediaType?.includes('xhtml')) continue
      if (id === 'nav') continue
      const zipName = `OEBPS/${item.href}`
      const html = await readText(zipName)
      if (!html) continue
      validateXhtml(zipName, html, manifestById, names, zip, errors)
    }
    for (const [id, item] of manifestById) {
      if (!item.mediaType?.startsWith('image/')) continue
      const zipName = `OEBPS/${item.href}`
      const entry = zip.files[zipName]
      if (!entry) continue
      const data = await entry.async('nodebuffer')
      if (data.length < 32) errors.push(`EPUB 图片为空: ${zipName}`)
    }
  }
  const diskImages = fs.existsSync(path.join(artifactDir, 'images'))
    ? fs.readdirSync(path.join(artifactDir, 'images')).filter((name) => /\.(png|jpe?g)$/i.test(name))
    : []
  for (const name of diskImages) {
    if (!names.has(`OEBPS/images/${name}`)) errors.push(`EPUB 缺少图片 OEBPS/images/${name}`)
  }

  let epubcheck = 'skipped'
  if (epubcheckBin) {
    try {
      const output = execFileSync(epubcheckBin, [epubFile], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe']
      })
      epubcheck = /0 errors|No errors/i.test(output) ? 'pass' : 'fail'
      if (epubcheck === 'fail') errors.push(output.split('\n').slice(-2).join(' '))
    } catch (error) {
      epubcheck = 'fail'
      const output = `${error.stdout || ''}${error.stderr || ''}`
      errors.push(output.split('\n').slice(-3).join(' '))
    }
  }
  return { ok: errors.length === 0, errors, epubcheck }
}

function resolveZipTarget(baseName, href, names) {
  const clean = href.split('#')[0]
  if (!clean) return baseName
  const baseDir = path.posix.dirname(baseName)
  const resolved = path.posix.normalize(path.posix.join(baseDir, clean))
  return names.has(resolved) ? resolved : null
}

/** 校验 nav/toc 链接及带锚点的目标 id 是否存在于对应 XHTML */
async function validateLink(href, names, zip, errors, source) {
  if (/^[a-z]+:/i.test(href)) return
  const target = resolveZipTarget('OEBPS/content.opf', href, names)
  if (!target) {
    errors.push(`${source} 链接目标不存在: ${href}`)
    return
  }
  const hashIndex = href.indexOf('#')
  if (hashIndex < 0) return
  const id = href.slice(hashIndex + 1)
  if (!id) return
  const entry = zip.files[target]
  if (!entry) return
  const html = await entry.async('string')
  if (!new RegExp(`\\bid="${id}"`).test(html)) {
    errors.push(`${source} 锚点不存在: ${href}`)
  }
}


function validateXhtml(zipName, html, manifestById, names, zip, errors) {
  if (!/<\?xml/.test(html) || !/<html\b/.test(html) || !/<\/html>/.test(html)) {
    errors.push(`${zipName} 不是完整的 XHTML`)
  }
  if (!/<body\b/.test(html) || !/<\/body>/.test(html)) {
    errors.push(`${zipName} 缺少 body`)
  }
  if (/&(?!amp;|lt;|gt;|quot;|apos;|#\d+;|#x[0-9a-fA-F]+;)/.test(html)) {
    errors.push(`${zipName} 存在未转义的 &`)
  }
  for (const match of html.matchAll(/<img\b[^>]*\bsrc="([^"]+)"/g)) {
    const target = resolveZipTarget(zipName, match[1], names)
    if (!target) errors.push(`${zipName} 图片引用不存在: ${match[1]}`)
  }
  for (const match of html.matchAll(/<link\b[^>]*\bhref="([^"]+)"/g)) {
    const target = resolveZipTarget(zipName, match[1], names)
    if (!target) errors.push(`${zipName} 资源引用不存在: ${match[1]}`)
  }
  const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]))
  for (const match of html.matchAll(/<a\b[^>]*\bhref="([^"]+)"/g)) {
    const href = match[1]
    if (/^[a-z]+:/i.test(href)) continue
    const target = resolveZipTarget(zipName, href, names)
    if (!target) {
      errors.push(`${zipName} 链接不存在: ${href}`)
      continue
    }
    const hashIndex = href.indexOf('#')
    if (hashIndex >= 0) {
      const id = href.slice(hashIndex + 1)
      if (target === zipName) {
        if (!ids.has(id)) errors.push(`${zipName} 锚点不存在: ${href}`)
      } else {
        const entry = zip.files[target]
        if (!entry) continue
      }
    }
  }
  // manifest 中登记的 xhtml 必须进入 spine（nav 例外），由 OPF 校验覆盖
  void manifestById
}

function normalizeForCer(value) {
  return Array.from(String(value || '').toLowerCase())
    .filter((ch) => /[\u3400-\u9fff a-z0-9]/i.test(ch) && ch.trim())
    .join('')
}

function levenshtein(left, right) {
  const a = Array.from(left)
  const b = Array.from(right)
  const previous = Array.from({ length: b.length + 1 }, (_, index) => index)
  for (let i = 1; i <= a.length; i++) {
    let diagonal = previous[0]
    previous[0] = i
    for (let j = 1; j <= b.length; j++) {
      const saved = previous[j]
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      previous[j] = Math.min(previous[j] + 1, previous[j - 1] + 1, diagonal + cost)
      diagonal = saved
    }
  }
  return previous[b.length]
}

function blockText(blocks, types = ['heading', 'paragraph']) {
  return blocks
    .filter((block) => types.includes(block.type))
    .map((block) => block.text || '')
    .join('\n')
}

function imagesForPage(artifact, page) {
  return artifact.images.filter((image) => image.page === page)
}

function aspectRatio(width, height) {
  return height > 0 ? width / height : 0
}

function near(left, right, tolerance) {
  return Math.abs(left - right) <= tolerance
}

async function runCategory(win, category, book) {
  const id = category.id
  const expect = category.expect || {}
  console.log(`\n[category] ${id} · ${category.name} (${category.file})`)
  const started = Date.now()
  const importedStatus = await js(
    win,
    `window.api.reflow.start(${JSON.stringify(book.id)}, {range:{kind:'range',startPage:0,endPage:${category.pages - 1}}})`
  )
  void importedStatus
  const finalStatus = await waitJob(win, book.id)
  const version = finalStatus.version
  check(id, 'job produced artifact version', !!version, JSON.stringify({ status: finalStatus.job?.status, version }))
  if (!version) throw new Error(`${id}: no artifact version (${finalStatus.job?.error})`)
  const artifact = await readArtifact(book.id, version, category.pages)
  const bodyText = blockText(artifact.blocks)
  const allText = artifact.blocks
    .filter((block) => typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')

  check(
    id,
    'files persisted (manifest/content/map/epub)',
    Object.values(artifact.files).every(Boolean),
    JSON.stringify(artifact.files)
  )
  check(
    id,
    'EPUB internal structure passes',
    artifact.epubValidation.ok,
    artifact.epubValidation.errors.slice(0, 3).join(' | ')
  )
  if (artifact.epubValidation.epubcheck === 'skipped') {
    skip(id, 'EPUBCheck (optional tool)', epubcheckBin ? '未执行' : '未安装 EPUBCheck，使用内置结构校验')
  } else {
    check(
      id,
      'EPUBCheck passes (optional tool)',
      artifact.epubValidation.epubcheck === 'pass',
      artifact.epubValidation.errors.slice(-1)[0] || ''
    )
  }
  check(id, 'page count matches fixture', finalStatus.pages === category.pages, `${finalStatus.pages}/${category.pages}`)
  if (artifact.images.length > 0) {
    check(
      id,
      'all rendered images non-blank',
      artifact.imageNonBlankRate === 1,
      `${artifact.nonBlankImages}/${artifact.images.length}`
    )
  }

  if (id === 'text-structure') {
    check(id, 'failed pages = 0', finalStatus.failedPages === 0, String(finalStatus.failedPages))
    const chapters = artifact.content.chapters || []
    check(
      id,
      'multi-level outline chapters recovered',
      chapters.length === expect.chapters &&
        chapters.map((chapter) => chapter.title).join('|') === expect.chapterTitles.join('|'),
      chapters.map((chapter) => `${chapter.title}@${chapter.level ?? 1}`).join(' | ')
    )
    check(
      id,
      'chapter levels preserved',
      chapters.map((chapter) => chapter.level).join(',') === expect.chapterLevels.join(','),
      chapters.map((chapter) => chapter.level).join(',')
    )
    const columnChapter = chapters[1]
    const columnText = blockText(columnChapter?.blocks || [])
    const positions = expect.columnOrder.map((phrase) => columnText.indexOf(phrase))
    const ordered =
      positions.every((value) => value >= 0) &&
      positions.every((value, index) => index === 0 || value > positions[index - 1])
    check(id, 'two-column reading order left before right', ordered, `${positions.join(',')}`)
    check(
      id,
      'plain text remains in body',
      /valley wakes slowly/.test(bodyText) && /stream runs beside/.test(bodyText),
      bodyText.slice(0, 80)
    )
  }

  if (id === 'scanned-ocr') {
    const ocrText = normalizeForCer(blockText(artifact.blocks, ['heading', 'paragraph']))
    const expectedText = normalizeForCer(expect.expectedText)
    const distance = levenshtein(ocrText, expectedText)
    const cer = expectedText.length > 0 ? distance / expectedText.length : 1
    const keywordHits = expect.keywords.filter((keyword) =>
      ocrText.includes(normalizeForCer(keyword))
    )
    const hitRate = keywordHits.length / expect.keywords.length
    check(
      id,
      'scanned pages detected as OCR',
      artifact.artifactManifest.ocrPages === expect.ocrPages &&
        artifact.artifactManifest.textPages === 0,
      JSON.stringify({
        ocrPages: artifact.artifactManifest.ocrPages,
        textPages: artifact.artifactManifest.textPages
      })
    )
    check(
      id,
      'OCR key text hit rate',
      hitRate >= 0.8,
      `${keywordHits.length}/${expect.keywords.length} hits=${keywordHits.join(',')}`
    )
    check(
      id,
      'OCR approximate CER within threshold',
      cer <= expect.cerMax,
      `CER=${cer.toFixed(3)} (<=${expect.cerMax}) chars=${ocrText.length}/${expectedText.length}`
    )
    check(
      id,
      'OCR output has enough characters',
      ocrText.length >= Math.floor(expectedText.length * 0.75),
      `${ocrText.length}/${expectedText.length}`
    )
    categoryMetrics[id].ocrCer = Number(cer.toFixed(4))
    categoryMetrics[id].ocrKeywordHitRate = Number(hitRate.toFixed(4))
    categoryMetrics[id].ocrChars = ocrText.length
    if (hitRate < 1 || cer > 0.12) {
      console.log(`  [${id}] OCR text sample: ${ocrText.slice(0, 120)}`)
    }
  }

  if (id === 'formula-table') {
    check(id, 'failed pages = 0', finalStatus.failedPages === 0, String(finalStatus.failedPages))
    const formulaImages = imagesForPage(artifact, expect.formulaPages[0]).filter(
      (image) => image.role === 'formula'
    )
    check(
      id,
      'formula region rendered as image',
      formulaImages.length >= 1,
      JSON.stringify(formulaImages.map((image) => image.file))
    )
    for (const placeholder of expect.forbiddenBody) {
      check(id, `body text excludes "${placeholder}"`, !allText.includes(placeholder), '')
    }
    for (const page of expect.tablePages) {
      const tables = imagesForPage(artifact, page).filter((image) => image.role === 'table')
      check(id, `table region rendered on page ${page}`, tables.length >= 1, JSON.stringify(tables.map((i) => i.file)))
      const table = tables[0]
      if (table) {
        check(
          id,
          `table crop covers grid on page ${page}`,
          table.width >= expect.minTableBBoxWidth && table.height >= expect.minTableBBoxHeight,
          `bbox=${table.x.toFixed(2)},${table.y.toFixed(2)},${table.width.toFixed(2)},${table.height.toFixed(2)}`
        )
        const bboxPxRatio = (table.width * 612) / (table.height * 792)
        const imageRatio = aspectRatio(table.widthPx, table.heightPx)
        check(
          id,
          `table image aspect matches region on page ${page}`,
          table.analysis && near(imageRatio, bboxPxRatio, 0.18),
          `${imageRatio.toFixed(3)} vs ${bboxPxRatio.toFixed(3)}`
        )
      }
    }
  }

  if (id === 'visuals') {
    check(id, 'failed pages = 0', finalStatus.failedPages === 0, String(finalStatus.failedPages))
    const vectorImages = imagesForPage(artifact, expect.vectorPage).filter(
      (image) => image.role === 'image'
    )
    check(
      id,
      'vector illustration rendered as PNG',
      vectorImages.length >= 1 && vectorImages.every((image) => image.analysis?.png),
      vectorImages.map((image) => `${image.file}:${image.widthPx}x${image.heightPx}`).join(',')
    )
    const mixedImages = imagesForPage(artifact, expect.mixedPage)
    check(
      id,
      'mixed bitmap and vector page rendered',
      mixedImages.length >= 1 && mixedImages.some((image) => image.analysis?.jpeg),
      mixedImages.map((image) => `${image.role}:${image.file.split('.').pop()}`).join(',')
    )
    if (expect.requirePng) {
      const pngImages = artifact.images.filter((image) => image.analysis?.png)
      check(id, 'PNG output present for vector regions', pngImages.length >= 1, `${pngImages.length}`)
    }
    if (expect.requireJpeg) {
      const jpegImages = artifact.images.filter((image) => image.analysis?.jpeg)
      check(id, 'JPEG output present for embedded bitmap', jpegImages.length >= 1, `${jpegImages.length}`)
    }
    for (const label of expect.forbiddenBody) {
      check(id, `in-figure label "${label}" not duplicated`, !allText.includes(label), '')
    }
    check(
      id,
      'caption below figure kept in body',
      /caption below the figure remains/.test(bodyText),
      bodyText.slice(0, 80)
    )
  }

  if (id === 'margins-blank') {
    check(
      id,
      'running header and page numbers filtered',
      expect.forbiddenBody.every((text) => !allText.includes(text)),
      expect.forbiddenBody.filter((text) => allText.includes(text)).join(',')
    )
    check(
      id,
      'body paragraphs preserved across pages',
      expect.bodyPhrases.every((phrase) => bodyText.includes(phrase)),
      expect.bodyPhrases.filter((phrase) => !bodyText.includes(phrase)).join(',')
    )
    const missingBlocks = artifact.blocks.filter((block) => block.type === 'missing')
    const blankMissing = missingBlocks.find((block) => block.page === expect.blankPage)
    check(
      id,
      'blank page keeps missing block with reason',
      !!blankMissing && !!blankMissing.reason,
      JSON.stringify(blankMissing)
    )
    const nearBlankBlocks = artifact.blocks.filter(
      (block) => block.page === expect.nearBlankPage && typeof block.text === 'string'
    )
    check(
      id,
      'near-blank page keeps its short paragraph',
      nearBlankBlocks.some((block) => block.text.includes(expect.nearBlankText)),
      nearBlankBlocks.map((block) => block.text).join(' | ').slice(0, 100)
    )
    const page0Index = artifact.blocks.findIndex((block) => block.page === 0 && block.type === 'paragraph')
    const blankIndex = artifact.blocks.findIndex((block) => block.page === expect.blankPage)
    const nearIndex = artifact.blocks.findIndex((block) => block.page === expect.nearBlankPage)
    check(
      id,
      'blank and near-blank pages stay in original order',
      page0Index >= 0 && blankIndex > page0Index && nearIndex > blankIndex,
      `${page0Index}<${blankIndex}<${nearIndex}`
    )
    check(
      id,
      'only blank page failed',
      finalStatus.failedPages <= 1,
      `failedPages=${finalStatus.failedPages} status=${finalStatus.job?.status}`
    )
  }

  if (id === 'rotate-crop-size') {
    check(id, 'failed pages = 0', finalStatus.failedPages === 0, String(finalStatus.failedPages))
    for (const entry of expect.rotatePages) {
      const images = imagesForPage(artifact, entry.page).filter((image) => image.role === 'image')
      const image = images[0]
      const analysis = image?.analysis
      check(
        id,
        `Rotate ${entry.rotate} page rendered non-blank`,
        !!analysis && analysis.nonWhiteRatio > 0.01,
        analysis ? `${image.widthPx}x${image.heightPx} ink=${analysis.nonWhiteRatio.toFixed(3)}` : 'none'
      )
      const swapped = entry.rotate === 180
        ? aspectRatio(image?.widthPx, image?.heightPx) > 1.05
        : aspectRatio(image?.heightPx, image?.widthPx) > 1.05
      check(
        id,
        `Rotate ${entry.rotate} image aspect matches rotation`,
        !!image && swapped,
        image ? `${image.widthPx}x${image.heightPx}` : 'none'
      )
      check(
        id,
        `Rotate ${entry.rotate} marker orientation ${entry.quadrant}`,
        analysis?.quadrant === entry.quadrant,
        analysis?.quadrant || 'none'
      )
    }
    const cropEntry = expect.cropPage
    const cropImages = imagesForPage(artifact, cropEntry.page).filter(
      (image) => image.role === 'image'
    )
    const cropImage = cropImages[0]
    const cropAnalysis = cropImage?.analysis
    check(
      id,
      'CropBox page rendered non-blank',
      !!cropAnalysis && cropAnalysis.nonWhiteRatio > 0.01,
      cropAnalysis
        ? `${cropImage.widthPx}x${cropImage.heightPx} ink=${cropAnalysis.nonWhiteRatio.toFixed(3)}`
        : 'none'
    )
    check(
      id,
      'content outside CropBox clipped',
      !!cropAnalysis && cropAnalysis.magentaRatio < 0.002,
      cropAnalysis ? `magenta=${cropAnalysis.magentaRatio.toFixed(4)}` : 'none'
    )
    check(
      id,
      'CropBox marker orientation top-left',
      cropAnalysis?.quadrant === 'top-left',
      cropAnalysis?.quadrant || 'none'
    )
    for (const entry of expect.sizePages) {
      const images = imagesForPage(artifact, entry.page).filter((image) => image.role === 'image')
      const image = images[0]
      const analysis = image?.analysis
      check(
        id,
        `page ${entry.page} (${entry.width}x${entry.height}) rendered non-blank`,
        !!analysis && analysis.nonWhiteRatio > 0.01,
        analysis ? `${image.widthPx}x${image.heightPx}` : 'none'
      )
      check(
        id,
        `page ${entry.page} size maps chart coordinates`,
        !!image &&
          near(image.width, entry.bboxWidth, 0.06) &&
          near(image.height, entry.bboxHeight, 0.06) &&
          analysis?.quadrant === 'top-left',
        image
          ? `bbox=${image.width.toFixed(3)}x${image.height.toFixed(3)} quadrant=${analysis?.quadrant}`
          : 'none'
      )
    }
  }

  if (id === 'oversized') {
    check(id, 'failed pages = 0', finalStatus.failedPages === 0, String(finalStatus.failedPages))
    const images = imagesForPage(artifact, 0).filter((image) => image.role === 'image')
    const image = images[0]
    const analysis = image?.analysis
    check(id, 'oversized page chart rendered', !!image, image ? image.file : 'none')
    check(
      id,
      'oversized image downsampled within width cap',
      !!image &&
        image.widthPx >= expect.minImageWidth &&
        image.widthPx <= expect.maxImageWidth &&
        image.widthPx <= 1600,
      image ? `${image.widthPx}x${image.heightPx}` : 'none'
    )
    check(
      id,
      'oversized image non-blank',
      !!analysis && analysis.nonWhiteRatio > 0.01,
      analysis ? analysis.nonWhiteRatio.toFixed(3) : 'none'
    )
    check(
      id,
      'oversized chart aspect and orientation preserved',
      !!image &&
        analysis?.quadrant === 'top-left' &&
        near(aspectRatio(image.widthPx, image.heightPx), 250 / 220, 0.18),
      image
        ? `${aspectRatio(image.widthPx, image.heightPx).toFixed(3)} quadrant=${analysis?.quadrant}`
        : 'none'
    )
    check(
      id,
      'oversized region normalized against large page',
      !!image &&
        near(image.width, expect.bboxWidth, 0.05) &&
        near(image.height, expect.bboxHeight, 0.04),
      image ? `${image.width.toFixed(3)}x${image.height.toFixed(3)}` : 'none'
    )
  }

  if (id === 'failure-isolation') {
    check(
      id,
      'single failed page reported as partial',
      finalStatus.job?.status === 'partial' && finalStatus.failedPages === 1,
      JSON.stringify({ status: finalStatus.job?.status, failedPages: finalStatus.failedPages })
    )
    const missing = artifact.blocks.find(
      (block) => block.type === 'missing' && block.page === expect.failedPage
    )
    check(
      id,
      'failed page keeps missing block in original position',
      !!missing && !!missing.reason,
      JSON.stringify(missing)
    )
    const firstValid = artifact.blocks.find(
      (block) => block.page === expect.validPages[0] && block.type === 'paragraph'
    )
    const lastValid = artifact.blocks.find(
      (block) => block.page === expect.validPages[1] && block.type === 'paragraph'
    )
    const firstIndex = artifact.blocks.findIndex((block) => block.page === expect.validPages[0])
    const missingIndex = artifact.blocks.findIndex(
      (block) => block.type === 'missing' && block.page === expect.failedPage
    )
    const lastIndex = artifact.blocks.findIndex((block) => block.page === expect.validPages[1])
    check(
      id,
      'valid pages around failure remain readable',
      !!firstValid && !!lastValid && firstIndex < missingIndex && missingIndex < lastIndex,
      `${firstIndex}<${missingIndex}<${lastIndex}`
    )
    check(
      id,
      'missing blocks count = 1',
      artifact.blocks.filter((block) => block.type === 'missing').length === 1,
      String(artifact.blocks.filter((block) => block.type === 'missing').length)
    )

    // 失败页单页重跑：任务失败但保留旧产物与旧版本
    const beforeRetry = await status(win, book.id)
    await js(
      win,
      `window.api.reflow.start(${JSON.stringify(book.id)}, {range:{kind:'range',startPage:${expect.failedPage},endPage:${expect.failedPage}}})`
    )
    const retryStatus = await waitJob(win, book.id)
    check(
      id,
      'all-failed job reports failure',
      retryStatus.job?.status === 'failed',
      String(retryStatus.job?.error || '')
    )
    check(
      id,
      'previous artifact kept after failed job',
      retryStatus.hasArtifact === true && retryStatus.version === beforeRetry.version,
      `${retryStatus.version} vs ${beforeRetry.version}`
    )

    // UI：缺失块位于原位置，并可打开原页
    const conv = await js(
      win,
      `window.api.conversations.create(${JSON.stringify(book.id)}, '重排回归失败页会话')`
    )
    await js(
      win,
      `window.api.settings.update({ lastConversationId: ${JSON.stringify(conv.id)}, theme: 'light' })`
    )
    await win.webContents.reload()
    await waitFor(win, '!!document.querySelector(".composer-input")', 20000, 'composer after reload')
    await waitFor(win, '!!document.querySelector("[data-pdf-start]")', 20000, 'pdf start card')
    await js(win, `document.querySelector('[data-pdf-start]').click()`)
    await waitFor(win, '!!document.querySelector("[data-pdf-reader]")', 15000, 'pdf reader')
    await waitFor(win, '!!document.querySelector(\'[data-reflow-mode="reflow"]\')', 15000, 'reflow mode button')
    await js(win, `document.querySelector('[data-reflow-mode="reflow"]').click()`)
    await waitFor(win, '!!document.querySelector("[data-reflow-reader]")', 15000, 'reflow reader')
    await waitFor(win, '!!document.querySelector(".rf-missing")', 15000, 'missing block')
    const missingDom = await js(
      win,
      `(()=>{
        const missing=document.querySelector('.rf-missing');
        const units=[...document.querySelectorAll('.rf-unit')].map((el,index)=>({page:Number(el.dataset.page),missing:el.classList.contains('rf-missing'),index}));
        const missingIndex=units.findIndex((u)=>u.missing);
        const before=units.slice(0,missingIndex).map((u)=>u.page);
        const after=units.slice(missingIndex+1).map((u)=>u.page);
        const btn=missing?.querySelector('button');
        return {
          page:Number(missing?.dataset.page),
          text:missing?.innerText||'',
          button:btn?.innerText||'',
          beforeMax:before.length?Math.max(...before):null,
          afterMin:after.length?Math.min(...after):null
        };
      })()`
    )
    check(
      id,
      'UI missing block sits between readable pages',
      missingDom.page === expect.failedPage &&
        missingDom.beforeMax === expect.validPages[0] &&
        missingDom.afterMin === expect.validPages[1],
      JSON.stringify(missingDom)
    )
    check(
      id,
      'UI missing block shows reason and original-page entry',
      /查看原页/.test(missingDom.button) && missingDom.text.length > 0,
      `${missingDom.button} / ${missingDom.text.replace(/\s+/g, ' ').slice(0, 80)}`
    )
    await js(win, `document.querySelector('.rf-missing button')?.click()`)
    await waitFor(win, '!!document.querySelector("[data-reflow-return]")', 15000, 'return from original page')
    const originalView = await js(
      win,
      `(()=>{const input=document.querySelector('[data-pdf-page-input]'); const btn=document.querySelector('[data-reflow-return]')?.innerText||''; return {page:input?Number(input.value):null,btn}})()`
    )
    check(
      id,
      'UI original page entry opens page after missing block',
      originalView.page === expect.failedPage + 1 && /返回重排位置/.test(originalView.btn),
      JSON.stringify(originalView)
    )
  }

  if (id !== 'failure-isolation' && id !== 'margins-blank') {
    check(
      id,
      'job completed without failed pages',
      finalStatus.job?.status === 'completed' && finalStatus.failedPages === 0,
      JSON.stringify({ status: finalStatus.job?.status, failedPages: finalStatus.failedPages })
    )
  }

  const durationMs = Date.now() - started
  Object.assign(categoryMetrics[id], {
    pages: finalStatus.pages,
    failedPages: finalStatus.failedPages,
    chapters: artifact.artifactManifest.chapters,
    chars: artifact.artifactManifest.chars,
    images: artifact.images.length,
    imageNonBlankRate: Number(artifact.imageNonBlankRate.toFixed(4)),
    epubValid: artifact.epubValidation.ok,
    epubcheck: artifact.epubValidation.epubcheck,
    durationMs
  })
  return { finalStatus, artifact }
}

function compareWithBaseline() {
  if (!fs.existsSync(baselinePath)) {
    if (process.env.E2E_UPDATE_BASELINE === '1') {
      writeBaseline()
    } else {
      console.log('\n[baseline] baseline file not found, skipping comparison')
    }
    return
  }
  if (process.env.E2E_UPDATE_BASELINE === '1') {
    writeBaseline()
    return
  }
  const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'))
  if (baseline.fixtureVersion !== manifest.fixtureVersion) {
    check('baseline', 'fixture version matches baseline', false, `${manifest.fixtureVersion} vs ${baseline.fixtureVersion}`)
    return
  }
  for (const category of manifest.categories) {
    const id = category.id
    const current = categoryMetrics[id] || {}
    const expected = baseline.categories?.[id]
    if (!expected) {
      check('baseline', `[${id}] baseline entry exists`, false, 'missing')
      continue
    }
    check(
      'baseline',
      `[${id}] pages match baseline`,
      current.pages === expected.pages,
      `${current.pages} vs ${expected.pages}`
    )
    check(
      'baseline',
      `[${id}] failed pages match baseline`,
      current.failedPages === expected.failedPages,
      `${current.failedPages} vs ${expected.failedPages}`
    )
    check(
      'baseline',
      `[${id}] image count matches baseline`,
      current.images === expected.images,
      `${current.images} vs ${expected.images}`
    )
    check(
      'baseline',
      `[${id}] image non-blank rate not regressed`,
      current.imageNonBlankRate >= expected.imageNonBlankRate,
      `${current.imageNonBlankRate} vs ${expected.imageNonBlankRate}`
    )
    if (typeof expected.ocrCer === 'number' && typeof current.ocrCer === 'number') {
      check(
        'baseline',
        `[${id}] OCR CER not regressed`,
        current.ocrCer <= expected.ocrCer + 0.05,
        `${current.ocrCer} vs ${expected.ocrCer}`
      )
    }
    if (typeof expected.ocrKeywordHitRate === 'number' && typeof current.ocrKeywordHitRate === 'number') {
      check(
        'baseline',
        `[${id}] OCR keyword hit rate not regressed`,
        current.ocrKeywordHitRate >= expected.ocrKeywordHitRate,
        `${current.ocrKeywordHitRate} vs ${expected.ocrKeywordHitRate}`
      )
    }
  }
}

function writeBaseline() {
  const clean = {}
  for (const category of manifest.categories) {
    const metrics = { ...categoryMetrics[category.id] }
    delete metrics.durationMs
    clean[category.id] = metrics
  }
  const baseline = {
    fixtureVersion: manifest.fixtureVersion,
    generatedBy: 'scripts/e2e-reflow-regression.cjs',
    note: '确定性 PDF fixture 重排回归基线；OCR CER 为字符错误率，越小越好；修改 fixture 时同步更新此文件。',
    categories: clean
  }
  fs.writeFileSync(baselinePath, JSON.stringify(baseline, null, 2) + '\n')
  console.log(`[baseline] updated ${baselinePath}`)
}

async function main(win) {
  console.log(`[reflow-regression] ${manifest.fixtureVersion}`)
  console.log(`[reflow-regression] fixtures: ${fixturesDir}`)
  console.log(
    `[reflow-regression] EPUBCheck: ${epubcheckBin ? epubcheckBin : 'not installed (optional, skipped)'}`
  )
  win.setSize(1360, 940)
  win.focus()
  await waitFor(win, '!!document.querySelector(".composer-input")', 20000, 'composer mounted')

  const importPaths = [
    ...manifest.categories.map((category) => path.join(fixturesDir, category.file)),
    ...manifest.categories
      .filter((category) => category.expect?.corruptFile)
      .map((category) => path.join(fixturesDir, category.expect.corruptFile))
  ]
  const imported = await js(
    win,
    `window.api.library.importPaths(${JSON.stringify(importPaths)})`
  )
  const resultsByFile = new Map()
  for (const item of imported.results || []) {
    resultsByFile.set(item.book.originalFilename, item.book)
  }
  for (const category of manifest.categories) {
    const book = resultsByFile.get(category.file)
    check(category.id, 'fixture imported', !!book, category.file)
    if (!book) throw new Error(`failed to import ${category.file}`)
    categoryMetrics[category.id] = {}
  }
  const corruptCategory = manifest.categories.find((category) => category.expect?.corruptFile)
  if (corruptCategory) {
    const corruptFile = corruptCategory.expect.corruptFile
    const failure = (imported.failures || []).find(
      (item) =>
        String(item.filePath || item.path || item.file || '').includes(corruptFile) ||
        /corrupt/i.test(String(item.message || ''))
    )
    check(
      corruptCategory.id,
      'corrupt PDF rejected safely',
      !!failure && /PDF|无效|损坏|corrupt|header/i.test(String(failure?.message || '')),
      JSON.stringify(imported.failures || [])
    )
  }
  const failedImports = (imported.failures || []).filter(
    (item) => !corruptCategory || !String(item.filePath || item.path || item.file || '').includes(corruptCategory.expect.corruptFile)
  )
  check(
    'import',
    'no unexpected import failures',
    failedImports.length === 0,
    JSON.stringify(failedImports)
  )

  for (const category of manifest.categories) {
    const book = resultsByFile.get(category.file)
    await runCategory(win, category, book)
  }

  compareWithBaseline()

  const report = {
    fixtureVersion: manifest.fixtureVersion,
    total: results.length,
    failed: results.filter((item) => !item.ok).length,
    skipped: results.filter((item) => item.skipped).length,
    epubcheckAvailable: !!epubcheckBin,
    categories: categoryMetrics,
    results
  }
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2))
  const failed = results.filter((item) => !item.ok)
  console.log(`\n${failed.length === 0 ? 'REFLOW REGRESSION ALL PASS' : `${failed.length} REFLOW REGRESSION FAILURES`}`)
  console.log(JSON.stringify({ reportPath, total: report.total, failed: report.failed, skipped: report.skipped }))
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
      console.error('REFLOW REGRESSION ERROR', error)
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
