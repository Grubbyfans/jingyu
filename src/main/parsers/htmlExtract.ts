import * as cheerio from 'cheerio'

/** 共享的 HTML → 纯文本段落提取，供 EPUB / MOBI / AZW3 解析复用。 */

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

export interface ExtractedChapter {
  paragraphs: string[]
  heading: string | null
  firstIsHeading: boolean
  anchors: Map<string, number>
  docTitle: string
  linkCount: number
  linkTextLength: number
}

export interface ExtractOptions {
  /** 过滤 nav / 长目录列表（用于正文与目录混排的 MOBI section） */
  skipNavBlocks?: boolean
}

export function cleanText(text: string): string {
  return text
    .replace(/[\u00a0\u200b]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export function cleanLabel(text: string): string {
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

function stripNavBlocks($: cheerio.CheerioAPI): void {
  $('nav').remove()
  $('ol, ul').each((_: number, el: any) => {
    const item = $(el)
    const links = item.find('a[href]').length
    if (links < 8) return
    const text = cleanText(item.text())
    const linkText = item
      .find('a[href]')
      .map((__: number, a: any) => cleanText($(a).text()))
      .get()
      .join('')
    // 纯链接列表视为导航目录，整块移除；含较多正文的列表保留
    if (text.length <= linkText.length + 40) item.remove()
  })
}

/**
 * 提取一个 HTML / XHTML 文档的正文段落，并记录锚点 → 正文字符偏移。
 * 偏移量以最终段落以 \n 拼接后的字符串为准。
 */
export function extractChapter(html: string, options: ExtractOptions = {}): ExtractedChapter {
  const $: any = cheerio.load(html.replace(/^\uFEFF/, ''))
  const docTitle = cleanText($('title').first().text())
  const linkCount = $('a[href]').length

  $('script, style, noscript, svg, img, iframe, object, embed, audio, video').remove()
  let linkTextLength = 0
  $('a[href]').each((_: number, el: any) => {
    linkTextLength += cleanText($(el).text()).length
  })
  if (options.skipNavBlocks) stripNavBlocks($)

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

  return { paragraphs, heading, firstIsHeading, anchors, docTitle, linkCount, linkTextLength }
}

/** 删除首段（通常是文档标题）后，将锚点偏移整体前移。 */
export function trimFirstParagraph(
  paragraphs: string[],
  anchors: Map<string, number>,
  length: number
): void {
  void paragraphs
  const shift = length + 1
  for (const [key, value] of anchors) {
    anchors.set(key, Math.max(0, value - shift))
  }
}
