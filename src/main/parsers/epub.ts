import { posix } from 'path'
import JSZip from 'jszip'
import * as cheerio from 'cheerio'
import type { ParsedBook, ParsedChapter } from './types'

interface ManifestItem {
  href: string
  mediaType: string
  properties: string
}

function loadXml(html: string): cheerio.CheerioAPI {
  return cheerio.load(html.replace(/^\uFEFF/, ''), { xmlMode: true })
}

function dirOf(p: string): string {
  const i = p.lastIndexOf('/')
  return i >= 0 ? p.slice(0, i) : ''
}

function resolvePath(baseDir: string, href: string): string {
  const clean = decodeURIComponent(href.split('#')[0] || '')
  if (!clean) return ''
  if (clean.startsWith('/')) return posix.normalize(clean.slice(1))
  return posix.normalize(posix.join(baseDir, clean))
}

function cleanParagraph(text: string): string {
  return text
    .replace(/[\u00a0\u200b]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function extractChapter(html: string): { paragraphs: string[]; heading: string | null } {
  const $: any = cheerio.load(html.replace(/^\uFEFF/, ''))
  $('script, style, noscript, svg, img, iframe, object, embed, audio, video').remove()
  const body = $('body')
  const root: any = body.length ? body : $.root()

  const selector = 'p, h1, h2, h3, h4, h5, h6, li, pre, blockquote, dd, dt, figcaption'
  const nodes = root.find(selector).toArray()
  const leafNodes = nodes.filter((el: any) => $(el).find(selector).length === 0)

  const paragraphs: string[] = []
  let heading: string | null = null
  for (const el of leafNodes) {
    const tag = (el as any).tagName?.toString().toUpperCase() || ''
    const text = cleanParagraph($(el).text())
    if (!text) continue
    if (!heading && tag.startsWith('H') && text.length <= 60) heading = text
    paragraphs.push(text)
  }

  if (paragraphs.length === 0) {
    const raw = root.text()
    for (const line of raw.split(/\n+/)) {
      const t = cleanParagraph(line)
      if (t) paragraphs.push(t)
    }
  }

  return { paragraphs, heading }
}

async function parseToc(
  zip: JSZip,
  manifest: Map<string, ManifestItem>,
  opfDir: string,
  spineTocId: string | null
): Promise<Map<string, string>> {
  const titleByHref = new Map<string, string>()

  // EPUB2 NCX
  let ncxItem: ManifestItem | null = null
  if (spineTocId) ncxItem = manifest.get(spineTocId) || null
  if (!ncxItem) {
    for (const item of manifest.values()) {
      if (item.mediaType === 'application/x-dtbncx+xml') {
        ncxItem = item
        break
      }
    }
  }
  if (ncxItem) {
    const file = zip.file(resolvePath(opfDir, ncxItem.href))
    if (file) {
      const xml = loadXml(await file.async('string'))
      xml('navPoint').each((_, el) => {
        const label = xml(el).children('navLabel').text().replace(/\s+/g, ' ').trim()
        const src = xml(el).children('content').attr('src')
        if (label && src) {
          const key = resolvePath(opfDir, src)
          if (key && !titleByHref.has(key)) titleByHref.set(key, label)
        }
      })
    }
  }

  // EPUB3 nav document
  for (const item of manifest.values()) {
    if (!item.properties.split(/\s+/).includes('nav')) continue
    const file = zip.file(resolvePath(opfDir, item.href))
    if (!file) continue
    const $ = cheerio.load(await file.async('string'))
    $('nav').each((_, navEl) => {
      const type = $(navEl).attr('epub:type') || $(navEl).attr('role') || ''
      if (type && !/toc/i.test(type)) return
      $(navEl)
        .find('a')
        .each((_i, a) => {
          const label = $(a).text().replace(/\s+/g, ' ').trim()
          const href = $(a).attr('href')
          if (label && href) {
            const key = resolvePath(opfDir, href)
            if (key && !titleByHref.has(key)) titleByHref.set(key, label)
          }
        })
      return false
    })
  }

  return titleByHref
}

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

  const tocMap = await parseToc(zip, manifest, opfDir, spineTocId)

  const chapters: ParsedChapter[] = []
  for (const idref of spineIds) {
    const item = manifest.get(idref)
    if (!item) continue
    if (item.mediaType && !/xhtml|html/i.test(item.mediaType)) continue
    const filePath = resolvePath(opfDir, item.href)
    const file = zip.file(filePath)
    if (!file) continue
    let html: string
    try {
      html = await file.async('string')
    } catch {
      continue
    }
    const { paragraphs, heading } = extractChapter(html)
    if (paragraphs.length === 0) continue

    let chapterTitle = tocMap.get(filePath) || heading || `第 ${chapters.length + 1} 章`
    if (paragraphs.length > 0 && paragraphs[0] === chapterTitle) paragraphs.shift()
    if (paragraphs.length === 0) continue
    chapters.push({ title: chapterTitle, content: paragraphs.join('\n') })
  }

  return {
    title,
    author,
    format: 'epub',
    encoding: null,
    chapters
  }
}
