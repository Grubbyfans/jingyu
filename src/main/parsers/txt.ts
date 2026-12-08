import chardet from 'chardet'
import iconv from 'iconv-lite'
import type { ParsedBook, ParsedChapter, ParsedTocEntry } from './types'

export interface TxtDecodeResult {
  text: string
  encoding: string
}

const ICONV_LABEL: Record<string, string> = {
  utf8: 'utf8',
  'utf8-bom': 'utf8',
  gbk: 'gbk',
  gb18030: 'gb18030',
  utf16le: 'utf16-le',
  utf16be: 'utf16-be',
  big5: 'big5'
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

function countReplacement(text: string): number {
  let n = 0
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 0xfffd) n++
  }
  return n
}

function decodeWith(buf: Buffer, key: string): string {
  const label = ICONV_LABEL[key]
  if (!label) return ''
  let source = buf
  if (key === 'utf8-bom') {
    if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) source = buf.subarray(3)
  }
  if (key === 'utf16le') {
    if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) source = buf.subarray(2)
  }
  if (key === 'utf16be') {
    if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) source = buf.subarray(2)
  }
  try {
    return stripBom(iconv.decode(source, label))
  } catch {
    return ''
  }
}

function mapDetected(name: string | null | undefined): string | null {
  if (!name) return null
  const n = name.toUpperCase()
  if (n.includes('UTF-8') || n === 'ASCII') return 'utf8'
  if (n.includes('UTF-16LE')) return 'utf16le'
  if (n.includes('UTF-16BE')) return 'utf16be'
  if (n.includes('GB') || n.includes('EUC-CN')) return 'gb18030'
  if (n.includes('BIG5') || n.includes('BIG-5')) return 'big5'
  return null
}

export function detectEncoding(buf: Buffer): string {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return 'utf8-bom'
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return 'utf16le'
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) return 'utf16be'

  let detected: string | null = null
  try {
    detected = mapDetected(chardet.detect(buf))
  } catch {
    detected = null
  }

  const candidates = [detected, 'utf8', 'gb18030', 'big5', 'utf16le'].filter(
    (v, i, arr): v is string => !!v && arr.indexOf(v) === i
  )
  let best: { text: string; key: string; score: number } | null = null
  for (const key of candidates) {
    const text = decodeWith(buf, key)
    if (!text) continue
    const score = countReplacement(text)
    if (!best || score < best.score) best = { text, key, score }
    if (score === 0) break
  }
  return best ? best.key : 'utf8'
}

export function decodeTxt(buf: Buffer, encoding?: string): TxtDecodeResult {
  const key = encoding && ICONV_LABEL[encoding] ? encoding : detectEncoding(buf)
  let text = decodeWith(buf, key)
  if (!text) {
    text = buf.toString('utf8')
  }
  return { text, encoding: key }
}

/* --------------------------- 章节标题识别 --------------------------- */

const CN_NUMBER = '[0-9零〇一二三四五六七八九十百千万两]+'
const SENTENCE_PUNCT = /[。！？；，、…]/
const VOLUME_UNITS = '卷部篇集'

interface HeadingInfo {
  volume: boolean
  title: string
}

function validHeadingTail(tail: string): boolean {
  if (!tail) return true
  if (Array.from(tail).length > 36) return false
  // 正文句子常见的标点不应当出现在标题里
  if (SENTENCE_PUNCT.test(tail)) return false
  if (/https?:\/\/|www\./i.test(tail)) return false
  // 标题中引用其他章节通常是正文
  if (new RegExp(`第\\s*${CN_NUMBER}\\s*[章节回]`).test(tail)) return false
  return true
}

/**
 * 识别 TXT 章节标题。
 * 严格排除正文引用：不允许句子标点，且避免把「第三百回合时…」识别为章节。
 */
export function matchChapterHeading(line: string): HeadingInfo | null {
  const text = line.trim()
  if (!text || text.length > 50) return null

  const numbered = new RegExp(
    `^第\\s*(${CN_NUMBER})\\s*([章节回节${VOLUME_UNITS}])(.*)$`
  ).exec(text)
  if (numbered) {
    const unit = numbered[2]
    const tail = numbered[3]
    // 「第三回合」是常见词，不是章节标题
    if (unit === '回' && tail.startsWith('合')) return null
    if (!validHeadingTail(tail)) return null
    return { volume: VOLUME_UNITS.includes(unit), title: text }
  }

  const special = /^(序章|序言|楔子|前言|引子|后记|尾声|番外|外传|终章|大结局|序)(.*)$/.exec(text)
  if (special) {
    const kind = special[1]
    const tail = special[2]
    // 单独的「序」只有在无后缀或后缀为分隔符时才作为标题，避免「序幕」等误判
    if (kind === '序' && tail && !/^[\s:：\-—·、.．|｜（(【[]/.test(tail)) return null
    if (!validHeadingTail(tail)) return null
    return { volume: false, title: text }
  }

  if (/^(part|book)\s+[0-9ivxlcdm]+\b.*$/i.test(text)) {
    if (SENTENCE_PUNCT.test(text)) return null
    return { volume: true, title: text }
  }
  if (/^chapter\s+[0-9ivxlcdm]+\b.*$/i.test(text)) {
    if (SENTENCE_PUNCT.test(text)) return null
    return { volume: false, title: text }
  }
  if (/^(prologue|epilogue)\b.*$/i.test(text)) {
    if (SENTENCE_PUNCT.test(text)) return null
    return { volume: false, title: text }
  }

  return null
}

function normalizeNewlines(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(/\u0000/g, '')
}

function splitParagraphs(block: string): string[] {
  const hasBlank = /\n[ \t]*\n/.test(block)
  let parts: string[]
  if (hasBlank) {
    parts = block.split(/\n[ \t]*\n+/).map((p) => p.replace(/\n/g, ' '))
  } else {
    parts = block.split('\n')
  }
  return parts
    .map((p) => p.replace(/[ \t\u3000]+/g, ' ').trim())
    .filter((p) => p.length > 0)
}

/* --------------------------- 虚拟章节 --------------------------- */

const VIRTUAL_TARGET = 5000

function adjustSurrogate(text: string, end: number, min: number): number {
  if (end <= min || end >= text.length) return end
  const code = text.charCodeAt(end - 1)
  if (code >= 0xd800 && code <= 0xdbff) return end - 1
  return end
}

function findVirtualBoundary(text: string, start: number): number {
  const hard = Math.min(start + VIRTUAL_TARGET, text.length)
  const min = start + Math.floor(VIRTUAL_TARGET * 0.55)
  // 1) 空行（自然段边界）
  for (let i = Math.min(hard, text.length - 2); i >= min; i--) {
    if (text[i] === '\n' && text[i + 1] === '\n') return i + 2
  }
  // 2) 单换行（段落边界）
  for (let i = hard; i >= min; i--) {
    if (text[i] === '\n') return i + 1
  }
  // 3) 句末标点
  for (let i = hard - 1; i >= min; i--) {
    if (/[。！？!?；;…]/.test(text[i])) return i + 1
  }
  return adjustSurrogate(text, hard, min)
}

function splitVirtualChapters(text: string): string[] {
  const segments: string[] = []
  let start = 0
  let guard = 0
  while (start < text.length && guard++ < 100000) {
    const end = findVirtualBoundary(text, start)
    if (end <= start) break
    segments.push(text.slice(start, end))
    start = end
  }
  return segments
}

function virtualTitle(index: number, total: number, fallbackTitle: string): string {
  if (total <= 1) return fallbackTitle
  return `第 ${index + 1} 节`
}

/* --------------------------- 组装书籍 --------------------------- */

export function buildTextChapters(
  raw: string,
  fallbackTitle: string
): { chapters: ParsedChapter[]; toc: ParsedTocEntry[] } {
  const text = normalizeNewlines(raw)
  const lines = text.split('\n')

  const headings: Array<{ line: number; info: HeadingInfo }> = []
  for (let i = 0; i < lines.length; i++) {
    const info = matchChapterHeading(lines[i])
    if (info) headings.push({ line: i, info })
  }

  if (headings.length === 0) {
    const segments = splitVirtualChapters(text)
    const chapters: ParsedChapter[] = []
    const toc: ParsedTocEntry[] = []
    let ordinal = 0
    for (let i = 0; i < segments.length; i++) {
      const paragraphs = splitParagraphs(segments[i])
      if (paragraphs.length === 0) continue
      const title = virtualTitle(ordinal, segments.length, fallbackTitle)
      chapters.push({ title, content: paragraphs.join('\n') })
      toc.push({ title, level: 0, chapterIndex: chapters.length - 1, charOffset: 0 })
      ordinal++
    }
    return { chapters, toc }
  }

  const chapters: ParsedChapter[] = []
  const toc: ParsedTocEntry[] = []

  const push = (title: string, bodyLines: string[], level: number): boolean => {
    const paragraphs = splitParagraphs(bodyLines.join('\n'))
    if (paragraphs.length === 0) return false
    chapters.push({ title, content: paragraphs.join('\n') })
    toc.push({ title, level, chapterIndex: chapters.length - 1, charOffset: 0 })
    return true
  }

  const first = headings[0].line
  if (first > 0) {
    const preface = lines.slice(0, first)
    if (preface.join('').trim().length > 0) push('前言', preface, 0)
  }

  let inVolume = false
  for (let h = 0; h < headings.length; h++) {
    const { line, info } = headings[h]
    const end = h + 1 < headings.length ? headings[h + 1].line : lines.length
    const body = lines.slice(line + 1, end)
    const isVolume = info.volume
    if (isVolume) inVolume = true
    const level = isVolume ? 0 : inVolume ? 1 : 0
    const pushed = push(info.title, body, level)
    if (!pushed && isVolume) {
      toc.push({ title: info.title, level: 0, chapterIndex: null, charOffset: 0 })
    }
  }

  if (chapters.length === 0) {
    const paragraphs = splitParagraphs(text)
    if (paragraphs.length > 0) {
      chapters.push({ title: fallbackTitle, content: paragraphs.join('\n') })
      toc.push({ title: fallbackTitle, level: 0, chapterIndex: 0, charOffset: 0 })
    }
  }

  return { chapters, toc }
}

export function parseTxt(buf: Buffer, fallbackTitle: string, encoding?: string): ParsedBook {
  const { text, encoding: usedEncoding } = decodeTxt(buf, encoding)
  const { chapters, toc } = buildTextChapters(text, fallbackTitle)
  return {
    title: fallbackTitle,
    author: null,
    format: 'txt',
    encoding: usedEncoding,
    chapters,
    toc
  }
}
