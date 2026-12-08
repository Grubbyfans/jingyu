import { posix } from 'path'
import JSZip from 'jszip'
import * as cheerio from 'cheerio'
import type { ParsedBook, ParsedChapter, ParsedTocEntry } from './types'
import { isTocPageTitle } from '@shared/toc'

interface ManifestItem {
  id: string
  href: string
  mediaType: string
  properties: string
}

interface RawTocNode {
  title: string
  href: string | null
  level: number
  children: RawTocNode[]
}

interface ExtractedChapter {
  paragraphs: string[]
  heading: string | null
  firstIsHeading: boolean
  anchors: Map<string, number>
  docTitle: string
  linkCount: number
}

const BLOCK_TAGS = new Set([
  'P',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'LI',
  'PRE',
  'BLOCKQUOTE',
  'DD',
  'DT',
  'FIGCAPTION'
])

const SKIP_TAGS = new Set([
  'SCRIPT',
  'STYLE',
  'NOSCRIPT',
  'SVG',
  'IMG',
  'IFRAME',
  'OBJECT',
  'EMBED',
  'AUDIO',
  'VIDEO',
  'HEAD'
])

function loadXml(html: string): cheerio.CheerioAPI {
  return cheerio.load(html.replace(/^\uFEFF/, ''), { xmlMode: true })
}

function dirOf(p: string): string {
  const i = p.lastIndexOf('/')
  return i >= 0 ? p.slice(0, i) : ''
}

function decodePart(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

function splitHref(href: string): { path: string; hash: string } {
  const hashIndex = href.indexOf('#')
  const rawPath = hashIndex >= 0 ? href.slice(0, hashIndex) : href
  const rawHash = hashIndex >= 0 ? href.slice(hashIndex + 1) : ''
  const queryIndex = rawPath.indexOf('?')
  const path = queryIndex >= 0 ? rawPath.slice(0, queryIndex) : rawPath
  return { path: decodePart(path), hash: decodePart(rawHash) }
}

function resolvePath(baseDir: string, rawPath: string): string {
  const clean = rawPath.trim()
  if (!clean) return ''
  if (clean.startsWith('/')) return posix.normalize(clean.slice(1))
  return posix.normalize(posix.join(baseDir, clean))
}

function cleanText(text: string): string {
  return text
    .replace(/[\u00a0\u200b]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function cleanLabel(text: string): string {
  return cleanText(text)
}

function registerAnchor(anchors: Map<string, number>, el: any, at: number): void {
  const id = el?.attribs?.id
  if (id && !anchors.has(id)) anchors.set(id, at)
  const name = el?.attribs?.name
  if (name && !anchors.has(name)) anchors.set(name, at)
}

function collectDescendantAnchors(
  anchors: Map<string, number>,
  el: any,
  at: number
): void {
  for (const child of el?.children || []) {
    if (child?.type !== 'tag') continue
    registerAnchor(anchors, child, at)
    collectDescendantAnchors(anchors, child, at)
  }
}

function hasBlockDescendant(el: any): boolean {
  for (const child of el?.children || []) {
    if (child?.type !== 'tag') continue
    const tag = String(child.tagName || '').toUpperCase()
    if (BLOCK_TAGS.has(tag) || hasBlockDescendant(child)) return true
  }
  return false
}

/**
 * 提取一个 XHTML 文档的正文段落，并记录锚点 → 正文字符偏移。
 * 偏移量以最终段落以 \n 拼接后的字符串为准。
 */
function extractChapter(html: string): ExtractedChapter {
  const $: any = cheerio.load(html.replace(/^\uFEFF/, ''))
  const docTitle = cleanText($('title').first().text())
  const linkCount = $('a[href]').length

  $('script, style, noscript, svg, img, iframe, object, embed, audio, video').remove()
  const body = $('body')
  const root: any = body.length ? body.get(0) : $.root().get(0)

  const paragraphs: string[] = []
  const anchors = new Map<string, number>()
  let offset = 0
  let heading: string | null = null
  let firstIsHeading = false

  const walk = (el: any): void => {
    if (!el || el.type !== 'tag') return
    const tag = String(el.tagName || '').toUpperCase()
    if (SKIP_TAGS.has(tag)) return

    registerAnchor(anchors, el, offset)

    if (tag.startsWith('H') && !hasBlockDescendant(el)) {
      const text = cleanText($(el).text())
      if (!text) return
      collectDescendantAnchors(anchors, el, offset)
      if (!heading && text.length <= 60) heading = text
      if (paragraphs.length === 0) firstIsHeading = true
      paragraphs.push(text)
      offset += text.length + 1
      return
    }

    let buffer = ''
    let bufferStart = offset
    const flush = (): void => {
      const text = cleanText(buffer)
      buffer = ''
      if (!text) return
      paragraphs.push(text)
      offset += text.length + 1
      bufferStart = offset
    }

    for (const child of el.children || []) {
      if (child.type === 'text') {
        if (!buffer) bufferStart = offset
        buffer += child.data || ''
        continue
      }
      if (child.type !== 'tag') continue
      const childTag = String(child.tagName || '').toUpperCase()
      if (SKIP_TAGS.has(childTag)) continue
      if (BLOCK_TAGS.has(childTag) || hasBlockDescendant(child)) {
        flush()
        walk(child)
        continue
      }
      if (!buffer) bufferStart = offset
      registerAnchor(anchors, child, bufferStart)
      collectDescendantAnchors(anchors, child, bufferStart)
      buffer += $(child).text()
    }
    flush()
  }

  if (body.length) {
    walk(root)
  } else {
    for (const child of root.children || []) {
      if (child.type === 'tag') walk(child)
    }
  }

  if (paragraphs.length === 0) {
    const source: any = body.length ? body : $.root()
    for (const line of source.text().split(/\n+/)) {
      const t = cleanText(line)
      if (t) paragraphs.push(t)
    }
  }

  return { paragraphs, heading, firstIsHeading, anchors, docTitle, linkCount }
}

function trimFirstParagraph(
  paragraphs: string[],
  anchors: Map<string, number>,
  length: number
): void {
  const shift = length + 1
  for (const [key, value] of anchors) {
    anchors.set(key, Math.max(0, value - shift))
  }
}

function isNavItem(item: ManifestItem): boolean {
  if (item.properties.split(/\s+/).includes('nav')) return true
  return /x-dtbncx\+xml/i.test(item.mediaType)
}

/* ----------------------------- 目录解析 ----------------------------- */

function parseNavDoc(html: string): RawTocNode[] {
  const $: any = cheerio.load(html.replace(/^\uFEFF/, ''))
  let navEl: any = null
  $('nav').each((_: number, el: any) => {
    const type = String($(el).attr('epub:type') || $(el).attr('role') || '').toLowerCase()
    if (/toc|doc-toc/.test(type)) {
      navEl = el
      return false
    }
    return undefined
  })
  if (!navEl) navEl = $('nav').get(0) || null
  if (!navEl) {
    // 没有 nav 元素时退回文档中的目录链接
    const out: RawTocNode[] = []
    $('a').each((_: number, a: any) => {
      const title = cleanLabel($(a).text())
      const href = $(a).attr('href') || null
      if (title && href) out.push({ title, href, level: 0, children: [] })
    })
    return out
  }

  const out: RawTocNode[] = []
  const walkList = (listEl: any, level: number, target: RawTocNode[]): void => {
    if (!listEl) return
    $(listEl)
      .children('li')
      .each((_: number, li: any) => {
        const anchor = $(li).children('a').first()
        const span = $(li).children('span').first()
        const labelEl = anchor.length ? anchor : span
        const title = cleanLabel(labelEl.text())
        const href = anchor.length ? anchor.attr('href') || null : null
        const node: RawTocNode = { title, href, level, children: [] }
        if (title) target.push(node)
        const sub = $(li).children('ol, ul').first()
        if (sub.length) walkList(sub.get(0), level + 1, node.children)
      })
  }

  const top = $(navEl).find('ol, ul').first()
  if (top.length) {
    walkList(top.get(0), 0, out)
    return out
  }

  $(navEl)
    .find('a')
    .each((_: number, a: any) => {
      const title = cleanLabel($(a).text())
      const href = $(a).attr('href') || null
      if (title && href) out.push({ title, href, level: 0, children: [] })
    })
  return out
}

function parseNcx(xmlText: string): RawTocNode[] {
  const xml: any = loadXml(xmlText)
  const out: RawTocNode[] = []
  const walkPoint = (el: any, level: number, target: RawTocNode[]): void => {
    const title = cleanLabel(xml(el).children('navLabel').first().text())
    const href = xml(el).children('content').first().attr('src') || null
    const node: RawTocNode = { title, href, level, children: [] }
    if (title) target.push(node)
    const childTarget = title ? node.children : target
    xml(el)
      .children('navPoint')
      .each((_: number, child: any) => walkPoint(child, title ? level + 1 : level, childTarget))
  }
  xml('navMap')
    .children('navPoint')
    .each((_: number, el: any) => walkPoint(el, 0, out))
  return out
}

function flattenNodes(nodes: RawTocNode[]): RawTocNode[] {
  const out: RawTocNode[] = []
  const visit = (list: RawTocNode[]): void => {
    for (const node of list) {
      out.push(node)
      visit(node.children)
    }
  }
  visit(nodes)
  return out
}

/* ----------------------------- EPUB 解析 ----------------------------- */

export async function parseEpub(buf: Buffer, fallbackTitle: string): Promise<ParsedBook> {
  let zip: JSZip
  try {
    zip = await JSZip.loadAsync(buf)
  } catch {
    throw new Error('EPUB 文件损坏，无法解压')
  }

  const containerFile = zip.file('META-INF/container.xml')
  if (!containerFile) throw new Error('EPUB 结构损坏：缺少 container.xml')
  const container = loadXml(await containerFile.async('string'))
  const rootfile = container('rootfile').attr('full-path')
  if (!rootfile) throw new Error('EPUB 结构损坏：找不到 OPF 描述文件')

  const opfPath = posix.normalize(rootfile)
  const opfDir = dirOf(opfPath)
  const opfFile = zip.file(opfPath)
  if (!opfFile) throw new Error('EPUB 结构损坏：OPF 文件缺失')
  const $opf = loadXml(await opfFile.async('string'))

  const readMeta = (tag: string): string => {
    let value = ''
    $opf('metadata')
      .children()
      .each((_, el: any) => {
        if (el.name === tag) {
          const t = $opf(el).text().replace(/\s+/g, ' ').trim()
          if (t && !value) value = t
        }
      })
    return value
  }

  const title = readMeta('dc:title') || fallbackTitle
  const author = readMeta('dc:creator') || null

  const manifest = new Map<string, ManifestItem>()
  $opf('manifest > item').each((_, el) => {
    const id = $opf(el).attr('id')
    const href = $opf(el).attr('href')
    if (!id || !href) return
    manifest.set(id, {
      id,
      href,
      mediaType: $opf(el).attr('media-type') || '',
      properties: $opf(el).attr('properties') || ''
    })
  })

  const spineTocId = $opf('spine').attr('toc') || null
  const spineIds: string[] = []
  $opf('spine > itemref').each((_, el) => {
    const idref = $opf(el).attr('idref')
    if (idref) spineIds.push(idref)
  })
  if (spineIds.length === 0) throw new Error('EPUB 结构损坏：书脊为空')

  const navPaths = new Set<string>()
  let navItem: ManifestItem | null = null
  let ncxItem: ManifestItem | null = null
  if (spineTocId && manifest.get(spineTocId)) ncxItem = manifest.get(spineTocId) || null
  for (const item of manifest.values()) {
    if (item.properties.split(/\s+/).includes('nav')) {
      navPaths.add(resolvePath(opfDir, splitHref(item.href).path))
      if (!navItem) navItem = item
    }
    if (/x-dtbncx\+xml/i.test(item.mediaType)) {
      navPaths.add(resolvePath(opfDir, splitHref(item.href).path))
      if (!ncxItem) ncxItem = item
    }
  }

  let tocNodes: RawTocNode[] = []
  if (navItem) {
    const file = zip.file(resolvePath(opfDir, splitHref(navItem.href).path))
    if (file) tocNodes = parseNavDoc(await file.async('string'))
  }
  if (tocNodes.length === 0 && ncxItem) {
    const file = zip.file(resolvePath(opfDir, splitHref(ncxItem.href).path))
    if (file) tocNodes = parseNcx(await file.async('string'))
  }
  const flatNodes = flattenNodes(tocNodes)

  const tocTitleByPath = new Map<string, string>()
  for (const node of flatNodes) {
    if (!node.href || !node.title) continue
    const path = resolvePath(opfDir, splitHref(node.href).path)
    if (path && !tocTitleByPath.has(path)) tocTitleByPath.set(path, node.title)
  }

  const chapters: ParsedChapter[] = []
  const chapterByPath = new Map<string, { index: number; anchors: Map<string, number>; length: number }>()

  for (const idref of spineIds) {
    const item = manifest.get(idref)
    if (!item) continue
    if (item.mediaType && !/xhtml|html/i.test(item.mediaType)) continue
    if (isNavItem(item)) continue
    const filePath = resolvePath(opfDir, splitHref(item.href).path)
    if (navPaths.has(filePath)) continue
    const file = zip.file(filePath)
    if (!file) continue
    let html: string
    try {
      html = await file.async('string')
    } catch {
      continue
    }

    const extracted = extractChapter(html)
    if (extracted.paragraphs.length === 0) continue
    // 目录页 / 导航页不进入正文
    if (
      extracted.linkCount >= 8 &&
      (isTocPageTitle(extracted.docTitle) || isTocPageTitle(extracted.heading))
    ) {
      continue
    }

    const paragraphs = extracted.paragraphs
    const anchors = extracted.anchors
    if (extracted.firstIsHeading && paragraphs.length > 0) {
      const removed = paragraphs.shift()
      if (removed != null) trimFirstParagraph(paragraphs, anchors, removed.length)
    }
    if (paragraphs.length === 0) continue

    let chapterTitle = tocTitleByPath.get(filePath) || extracted.heading || `第 ${chapters.length + 1} 章`
    if (paragraphs[0] === chapterTitle) {
      const removed = paragraphs.shift()
      if (removed != null) trimFirstParagraph(paragraphs, anchors, removed.length)
    }
    if (paragraphs.length === 0) continue

    chapters.push({ title: chapterTitle, content: paragraphs.join('\n') })
    chapterByPath.set(filePath, {
      index: chapters.length - 1,
      anchors,
      length: paragraphs.join('\n').length
    })
  }

  const toc: ParsedTocEntry[] = []
  const mapNodes = (nodes: RawTocNode[]): void => {
    for (const node of nodes) {
      let entry: ParsedTocEntry | null = null
      if (node.href) {
        const { path, hash } = splitHref(node.href)
        const full = resolvePath(opfDir, path)
        const chapter = chapterByPath.get(full)
        if (chapter) {
          const offset = hash ? chapter.anchors.get(hash) ?? 0 : 0
          entry = {
            title: node.title,
            level: node.level,
            chapterIndex: chapter.index,
            charOffset: Math.max(0, Math.min(offset, chapter.length))
          }
        }
      }
      if (entry) {
        toc.push(entry)
      } else if (node.children.length > 0 && node.title) {
        toc.push({ title: node.title, level: node.level, chapterIndex: null, charOffset: 0 })
      }
      mapNodes(node.children)
    }
  }
  mapNodes(tocNodes)

  // 调整跨文件章节 / 文件起始处即接续上一章的章节标题
  for (const chapter of chapterByPath.values()) {
    let firstEntry: ParsedTocEntry | null = null
    for (const entry of toc) {
      if (entry.chapterIndex === chapter.index) {
        firstEntry = entry
        break
      }
    }
    if (!firstEntry) continue
    if (firstEntry.charOffset > 0) {
      const position = toc.indexOf(firstEntry)
      let previous: ParsedTocEntry | null = null
      for (let i = position - 1; i >= 0; i--) {
        if (toc[i].chapterIndex != null) {
          previous = toc[i]
          break
        }
      }
      const current = chapters[chapter.index]
      if (current && previous) {
        current.title = `${previous.title}（续）`
      }
    } else {
      const current = chapters[chapter.index]
      if (current) current.title = firstEntry.title
    }
  }

  if (toc.filter((entry) => entry.chapterIndex != null).length === 0) {
    toc.length = 0
    chapters.forEach((chapter, index) => {
      toc.push({ title: chapter.title, level: 0, chapterIndex: index, charOffset: 0 })
    })
  }

  return {
    title,
    author,
    format: 'epub',
    encoding: null,
    chapters,
    toc
  }
}
