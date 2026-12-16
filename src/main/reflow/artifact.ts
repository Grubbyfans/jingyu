import { createHash, randomUUID } from 'crypto'
import { promises as fs } from 'fs'
import { join } from 'path'
import JSZip from 'jszip'
import type {
  ReflowBlock,
  ReflowChapterMeta,
  ReflowPageRecord,
  ReflowPageImage
} from '@shared/types'
import { REFLOW_ALGORITHM_VERSION, REFLOW_OCR_DPI } from '@shared/constants'

export interface ArtifactChapter {
  index: number
  title: string
  level?: number
  startPage: number
  endPage: number
  chars: number
  blocks: ReflowBlock[]
}

export interface WriteArtifactInput {
  bookId: string
  version: string
  dir: string
  title: string
  author: string | null
  chapters: ArtifactChapter[]
  pages: ReflowPageRecord[]
  images: ReflowPageImage[]
  rangeStart: number
  rangeEnd: number
  sourceSize: number
  sourceMtime: number
  stats: {
    pages: number
    chapters: number
    chars: number
    ocrPages: number
    textPages: number
    failedPages: number
    lowConfPages: number
  }
  engine: string
}

export interface BlockMapEntry {
  type: ReflowBlock['type']
  page: number
  offset: number
  length: number
  bbox?: [number, number, number, number]
  imageId?: string
}

export interface ChapterMap {
  index: number
  title: string
  startPage: number
  endPage: number
  chars: number
  blocks: BlockMapEntry[]
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function renderText(block: ReflowBlock): string {
  const text = block.text ?? ''
  if (!block.lowSpans || block.lowSpans.length === 0) return escapeXml(text)
  const spans = [...block.lowSpans].sort((a, b) => a[0] - b[0])
  let html = ''
  let cursor = 0
  for (const [start, end] of spans) {
    const from = Math.max(cursor, Math.min(start, text.length))
    const to = Math.max(from, Math.min(end, text.length))
    if (from > cursor) html += escapeXml(text.slice(cursor, from))
    if (to > from) html += `<span class="low-confidence">${escapeXml(text.slice(from, to))}</span>`
    cursor = to
  }
  if (cursor < text.length) html += escapeXml(text.slice(cursor))
  return html
}

function blockToXhtml(
  block: ReflowBlock,
  imageFiles: Map<string, string>,
  headingId?: string
): string {
  if (block.type === 'heading') {
    const level = Math.min(Math.max(block.level ?? 2, 2), 6)
    const idAttr = headingId ? ` id="${escapeXml(headingId)}"` : ''
    return `<h${level}${idAttr}>${renderText(block)}</h${level}>`
  }
  if (block.type === 'paragraph') {
    return `<p>${renderText(block)}</p>`
  }
  if (block.type === 'image' || block.type === 'formula' || block.type === 'table') {
    if (!block.imageId) return ''
    const label =
      block.type === 'formula'
        ? `第 ${block.page + 1} 页公式区域`
        : block.type === 'table'
          ? `第 ${block.page + 1} 页表格区域`
          : `第 ${block.page + 1} 页插图`
    const file = imageFiles.get(block.imageId) ?? block.imageId
    return `<figure><img src="../images/${escapeXml(file)}" alt="${escapeXml(label)}"/><figcaption>${escapeXml(label)}</figcaption></figure>`
  }
  const reason =
    block.reason === 'empty' ? '该页未提取到可用文字' : '该页未能可靠还原'
  return `<aside class="missing" epub:type="note"><p>${escapeXml(reason)}（第 ${block.page + 1} 页）。正文没有静默丢弃，请查看原始 PDF 页面。</p></aside>`
}

function sameHeading(left: string, right: string): boolean {
  return left.replace(/\s+/g, '') === right.replace(/\s+/g, '')
}

function isDuplicateChapterHeading(chapter: ArtifactChapter, block: ReflowBlock, index: number): boolean {
  if (index !== 0 || block.type !== 'heading') return false
  return sameHeading((block.text ?? '').trim(), chapter.title.trim())
}

function chapterHeadingId(index: number): string {
  return `sec-${index}`
}

function chapterXhtml(chapter: ArtifactChapter, imageFiles: Map<string, string>): string {
  const body = chapter.blocks
    .map((block, index) => {
      if (isDuplicateChapterHeading(chapter, block, index)) return ''
      return blockToXhtml(
        block,
        imageFiles,
        block.type === 'heading' ? chapterHeadingId(index) : undefined
      )
    })
    .filter(Boolean)
    .join('\n')
  return `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="zh-CN">
<head>
<meta charset="utf-8"/>
<title>${escapeXml(chapter.title)}</title>
<link rel="stylesheet" type="text/css" href="../style.css"/>
</head>
<body>
<section epub:type="chapter">
<h1>${escapeXml(chapter.title)}</h1>
${body}
</section>
</body>
</html>`
}

interface NavNode {
  title: string
  href: string
  children: NavNode[]
}

function chapterNavChildren(chapter: ArtifactChapter): NavNode[] {
  const nodes: NavNode[] = []
  const stack: { level: number; node: NavNode }[] = []
  chapter.blocks.forEach((block, index) => {
    if (block.type !== 'heading') return
    const title = (block.text ?? '').trim()
    if (!title || isDuplicateChapterHeading(chapter, block, index)) return
    const level = Math.min(Math.max(block.level ?? 2, 2), 6)
    const node: NavNode = {
      title,
      href: `text/chapter-${chapter.index}.xhtml#${chapterHeadingId(index)}`,
      children: []
    }
    while (stack.length > 0 && stack[stack.length - 1].level >= level) stack.pop()
    if (stack.length > 0) stack[stack.length - 1].node.children.push(node)
    else nodes.push(node)
    stack.push({ level, node })
  })
  return nodes
}

function buildNavTree(chapters: ArtifactChapter[]): NavNode[] {
  const roots: NavNode[] = []
  const stack: { level: number; node: NavNode }[] = []
  for (const chapter of chapters) {
    const title = chapter.title.trim() || `第 ${chapter.index + 1} 章`
    const level = Math.min(Math.max(chapter.level ?? 1, 1), 6)
    const node: NavNode = {
      title,
      href: `text/chapter-${chapter.index}.xhtml`,
      children: chapterNavChildren(chapter)
    }
    while (stack.length > 0 && stack[stack.length - 1].level >= level) stack.pop()
    if (stack.length > 0) stack[stack.length - 1].node.children.push(node)
    else roots.push(node)
    stack.push({ level, node })
  }
  return roots
}

function renderNavList(nodes: NavNode[], indent: string): string {
  const items = nodes
    .map((node) => {
      const link = `<a href="${escapeXml(node.href)}">${escapeXml(node.title)}</a>`
      if (node.children.length === 0) return `${indent}<li>${link}</li>`
      return `${indent}<li>${link}\n${renderNavList(node.children, indent + '  ')}\n${indent}</li>`
    })
    .join('\n')
  return `${indent}<ol>\n${items}\n${indent}</ol>`
}

function navXhtml(title: string, chapters: ArtifactChapter[]): string {
  const tree = buildNavTree(chapters)
  const items = tree.length > 0 ? renderNavList(tree, '') : '<ol></ol>'
  return `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="zh-CN">
<head><meta charset="utf-8"/><title>${escapeXml(title)}</title></head>
<body>
<nav epub:type="toc" id="toc"><h1>目录</h1>
${items}
</nav>
</body>
</html>`
}

function navDepth(nodes: NavNode[]): number {
  let depth = 0
  for (const node of nodes) {
    depth = Math.max(depth, 1 + navDepth(node.children))
  }
  return depth
}

function ncxXml(title: string, identifier: string, chapters: ArtifactChapter[]): string {
  const tree = buildNavTree(chapters)
  let order = 0
  const renderPoints = (nodes: NavNode[], indent: string): string => {
    return nodes
      .map((node) => {
        order++
        const current = order
        const children = node.children.length > 0 ? `\n${renderPoints(node.children, indent + '  ')}\n${indent}` : ''
        return `${indent}<navPoint id="navPoint-${current}" playOrder="${current}"><navLabel><text>${escapeXml(node.title)}</text></navLabel><content src="${escapeXml(node.href)}"/>${children}</navPoint>`
      })
      .join('\n')
  }
  const points = tree.length > 0 ? renderPoints(tree, '    ') : ''
  return `<?xml version="1.0" encoding="utf-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <head>
    <meta name="dtb:uid" content="${escapeXml(identifier)}"/>
    <meta name="dtb:depth" content="${Math.max(1, navDepth(tree))}"/>
    <meta name="dtb:totalPageCount" content="0"/>
    <meta name="dtb:maxPageNumber" content="0"/>
  </head>
  <docTitle><text>${escapeXml(title)}</text></docTitle>
  <navMap>
${points}
  </navMap>
</ncx>`
}

function artifactIdentifier(input: WriteArtifactInput): string {
  return `urn:uuid:${createHash('sha1')
    .update(`${input.bookId}:${input.version}`)
    .digest('hex')
    .replace(/^(.{8})(.{4})(.{4})(.{4})(.{12}).*$/, '$1-$2-$3-$4-$5')}`
}

function contentOpf(
  input: WriteArtifactInput,
  chapters: ArtifactChapter[]
): string {
  const manifest = [
    '<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>',
    '<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>',
    '<item id="css" href="style.css" media-type="text/css"/>',
    ...chapters.map(
      (chapter) =>
        `<item id="ch${chapter.index}" href="text/chapter-${chapter.index}.xhtml" media-type="application/xhtml+xml"/>`
    ),
    ...input.images.map(
      (image) =>
        `<item id="img-${escapeXml(image.id)}" href="images/${escapeXml(image.file)}" media-type="${
          image.file.endsWith('.jpg') || image.file.endsWith('.jpeg') ? 'image/jpeg' : 'image/png'
        }"/>`
    )
  ].join('\n    ')
  const spine = chapters
    .map((chapter) => `<itemref idref="ch${chapter.index}"/>`)
    .join('\n    ')
  const identifier = artifactIdentifier(input)
  const modified = new Date().toISOString().replace(/\.\d+Z$/, 'Z')
  return `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid" xml:lang="zh-CN">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="bookid">${identifier}</dc:identifier>
    <dc:title>${escapeXml(input.title)}</dc:title>
    <dc:language>zh-CN</dc:language>
    ${input.author ? `<dc:creator>${escapeXml(input.author)}</dc:creator>` : ''}
    <meta property="dcterms:modified">${modified}</meta>
    <meta name="generator" content="JingYu Reflow ${REFLOW_ALGORITHM_VERSION}"/>
  </metadata>
  <manifest>
    ${manifest}
  </manifest>
  <spine toc="ncx">
    ${spine}
  </spine>
</package>`
}

const EPUB_STYLE = `body { font-family: serif; line-height: 1.8; margin: 5%; }
h1, h2, h3, h4, h5, h6 { line-height: 1.4; margin: 1.4em 0 0.6em; }
p { margin: 0 0 0.85em; text-indent: 2em; text-align: justify; }
figure { margin: 1.2em 0; text-align: center; }
figure img { max-width: 100%; height: auto; }
figcaption { font-size: 0.85em; color: #666; margin-top: 0.4em; }
aside.missing { border-left: 3px solid #c8a15a; background: #f7f1e3; padding: 0.6em 0.8em; margin: 1em 0; font-size: 0.92em; }
.low-confidence { text-decoration: underline dotted; text-decoration-color: #c07b00; }
`

export function buildChapterMap(chapters: ArtifactChapter[]): ChapterMap[] {
  return chapters.map((chapter) => {
    let offset = 0
    const blocks: BlockMapEntry[] = chapter.blocks.map((block) => {
      const entry: BlockMapEntry = {
        type: block.type,
        page: block.page,
        offset,
        length: (block.text ?? '').length
      }
      if (block.bbox) entry.bbox = block.bbox
      if (block.imageId) entry.imageId = block.imageId
      offset += entry.length + 1
      return entry
    })
    return {
      index: chapter.index,
      title: chapter.title,
      startPage: chapter.startPage,
      endPage: chapter.endPage,
      chars: chapter.chars,
      blocks
    }
  })
}

async function directorySize(dir: string): Promise<number> {
  let total = 0
  const entries = await fs.readdir(dir, { withFileTypes: true })
  for (const entry of entries) {
    const target = join(dir, entry.name)
    if (entry.isDirectory()) total += await directorySize(target)
    else {
      try {
        total += (await fs.stat(target)).size
      } catch {
        /* ignore */
      }
    }
  }
  return total
}

export async function writeArtifact(input: WriteArtifactInput): Promise<{
  bytes: number
  epubPath: string
  mapPath: string
}> {
  const { dir, chapters } = input
  await fs.mkdir(join(dir, 'images'), { recursive: true })

  const map = buildChapterMap(chapters)
  const manifest = {
    bookId: input.bookId,
    version: input.version,
    algorithm: REFLOW_ALGORITHM_VERSION,
    engine: input.engine,
    ocrDpi: REFLOW_OCR_DPI,
    createdAt: Date.now(),
    title: input.title,
    author: input.author,
    pages: input.stats.pages,
    chapters: chapters.length,
    chars: input.stats.chars,
    ocrPages: input.stats.ocrPages,
    textPages: input.stats.textPages,
    failedPages: input.stats.failedPages,
    lowConfPages: input.stats.lowConfPages,
    rangeStart: input.rangeStart,
    rangeEnd: input.rangeEnd,
    sourceSize: input.sourceSize,
    sourceMtime: input.sourceMtime,
    images: input.images
  }

  await fs.writeFile(join(dir, 'content.json'), JSON.stringify({ chapters, images: input.images }))
  await fs.writeFile(join(dir, 'map.json'), JSON.stringify({ version: input.version, chapters: map }))
  await fs.writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2))

  const zip = new JSZip()
  zip.file('mimetype', 'application/epub+zip', { compression: 'STORE' })
  zip.file(
    'META-INF/container.xml',
    `<?xml version="1.0" encoding="utf-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`
  )
  zip.file('OEBPS/content.opf', contentOpf(input, chapters))
  zip.file('OEBPS/nav.xhtml', navXhtml(input.title, chapters))
  zip.file('OEBPS/toc.ncx', ncxXml(input.title, artifactIdentifier(input), chapters))
  zip.file('OEBPS/style.css', EPUB_STYLE)
  const imageFiles = new Map(input.images.map((image) => [image.id, image.file]))
  for (const chapter of chapters) {
    zip.file(`OEBPS/text/chapter-${chapter.index}.xhtml`, chapterXhtml(chapter, imageFiles))
  }
  for (const image of input.images) {
    try {
      const data = await fs.readFile(join(dir, 'images', image.file))
      zip.file(`OEBPS/images/${image.file}`, data)
    } catch {
      /* 缺失图片不阻断导出，正文仍保留提示 */
    }
  }
  const epub = await zip.generateAsync({
    type: 'nodebuffer',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
    mimeType: 'application/epub+zip'
  })
  const epubPath = join(dir, 'book.epub')
  await fs.writeFile(epubPath, epub)

  const bytes = await directorySize(dir)
  return { bytes, epubPath, mapPath: join(dir, 'map.json') }
}

/** 清理临时目录，忽略不存在的情况。 */
export async function removeDir(dir: string): Promise<void> {
  await fs.rm(dir, { recursive: true, force: true })
}

export async function moveDir(from: string, to: string): Promise<void> {
  await fs.rm(to, { recursive: true, force: true })
  await fs.rename(from, to)
}

export function newVersion(): string {
  return `${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`
}
