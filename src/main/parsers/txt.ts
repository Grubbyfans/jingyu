import chardet from 'chardet'
import iconv from 'iconv-lite'
import type { ParsedBook, ParsedChapter } from './types'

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

const CN_HEADING = /^(第[0-9一二三四五六七八九十百千万零〇两]+[章节回卷部篇集]\s*.{0,40}|序章.{0,30}|楔子.{0,30}|前言.{0,30}|引子.{0,30}|后记.{0,30}|尾声.{0,30}|番外.{0,40})$/
const EN_HEADING = /^(chapter\s+[0-9ivxlcdm]+.*|part\s+[0-9ivxlcdm]+.*|prologue.*|epilogue.*|book\s+[0-9ivxlcdm]+.*)$/i

function isHeading(line: string): boolean {
  const t = line.trim()
  if (!t || t.length > 50) return false
  return CN_HEADING.test(t) || EN_HEADING.test(t)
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

function buildChapters(raw: string, fallbackTitle: string): ParsedChapter[] {
  const text = normalizeNewlines(raw)
  const lines = text.split('\n')

  const headingIndexes: number[] = []
  for (let i = 0; i < lines.length; i++) {
    if (isHeading(lines[i])) headingIndexes.push(i)
  }

  const chapters: ParsedChapter[] = []

  const pushChapter = (title: string, bodyLines: string[]): void => {
    const paragraphs = splitParagraphs(bodyLines.join('\n'))
    if (paragraphs.length === 0) return
    chapters.push({ title, content: paragraphs.join('\n') })
  }

  if (headingIndexes.length === 0) {
    pushChapter(fallbackTitle, lines)
  } else {
    const first = headingIndexes[0]
    if (first > 0) {
      const preface = lines.slice(0, first)
      if (preface.join('').trim().length > 0) pushChapter('前言', preface)
    }
    for (let h = 0; h < headingIndexes.length; h++) {
      const start = headingIndexes[h]
      const end = h + 1 < headingIndexes.length ? headingIndexes[h + 1] : lines.length
      const title = lines[start].trim().replace(/[ \t\u3000]+/g, ' ')
      pushChapter(title, lines.slice(start + 1, end))
    }
  }

  return chapters
}

export function parseTxt(buf: Buffer, fallbackTitle: string, encoding?: string): ParsedBook {
  const { text, encoding: usedEncoding } = decodeTxt(buf, encoding)
  const chapters = buildChapters(text, fallbackTitle)
  return {
    title: fallbackTitle,
    author: null,
    format: 'txt',
    encoding: usedEncoding,
    chapters
  }
}
