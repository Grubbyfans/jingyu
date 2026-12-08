import type { TocEntry } from './types'

/** 目录页 / 目录文档标题（EPUB 导航页等）。 */
const TOC_PAGE_TITLE = /^(目\s*录|目\s*次|contents?|table\s*of\s*contents?|toc)$/i

export function isTocPageTitle(title: string | null | undefined): boolean {
  if (!title) return false
  return TOC_PAGE_TITLE.test(title.replace(/\s+/g, ' ').trim())
}

const CN_DIGIT: Record<string, number> = {
  零: 0,
  '〇': 0,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9
}

const CN_UNIT: Record<string, number> = { 十: 10, 百: 100, 千: 1000 }

export function cnNumberToInt(raw: string): number | null {
  if (!raw) return null
  let total = 0
  let section = 0
  let digit = 0
  let matched = false
  for (const ch of raw) {
    if (ch === '零' || ch === '〇') continue
    if (ch === '万') {
      total += (section + digit) * 10000
      section = 0
      digit = 0
      matched = true
      continue
    }
    const d = CN_DIGIT[ch]
    if (d !== undefined) {
      digit = d
      matched = true
      continue
    }
    const u = CN_UNIT[ch]
    if (u !== undefined) {
      section += (digit || 1) * u
      digit = 0
      matched = true
      continue
    }
    return null
  }
  if (!matched) return null
  return total + section + digit
}

const ROMAN: Array<[number, string]> = [
  [1000, 'M'],
  [900, 'CM'],
  [500, 'D'],
  [400, 'CD'],
  [100, 'C'],
  [90, 'XC'],
  [50, 'L'],
  [40, 'XL'],
  [10, 'X'],
  [9, 'IX'],
  [5, 'V'],
  [4, 'IV'],
  [1, 'I']
]

function romanToInt(value: string): number | null {
  let rest = value.toUpperCase()
  if (!/^[IVXLCDM]+$/.test(rest)) return null
  let total = 0
  for (const [n, sym] of ROMAN) {
    while (rest.startsWith(sym)) {
      total += n
      rest = rest.slice(sym.length)
    }
  }
  return rest ? null : total
}

/**
 * 从章节标题解析章节编号：
 * 第108章 / 第一百零八章 / Chapter 12 / Part IV。
 */
export function parseChapterNumber(title: string): number | null {
  const text = title.trim()
  let match = /^第\s*([0-9]+)\s*[章节回节卷部篇集]/.exec(text)
  if (match) return Number.parseInt(match[1], 10)
  match = /^第\s*([零〇一二三四五六七八九十百千万两]+)\s*[章节回节卷部篇集]/.exec(text)
  if (match) return cnNumberToInt(match[1])
  match = /^(?:chapter|part|book)\s+([0-9]+)\b/i.exec(text)
  if (match) return Number.parseInt(match[1], 10)
  match = /^(?:chapter|part|book)\s+([ivxlcdm]+)\b/i.exec(text)
  if (match) return romanToInt(match[1])
  return null
}

function compact(value: string): string {
  return value.replace(/\s+/g, '').toLowerCase()
}

/**
 * 目录搜索：支持标题模糊匹配、章节编号（阿拉伯 / 中文 / 罗马数字）与序号匹配。
 */
export function matchesTocQuery(entry: TocEntry, query: string, ordinal?: number): boolean {
  const raw = query.trim()
  if (!raw) return true
  const q = compact(raw)
  const title = compact(entry.title)
  if (title.includes(q)) return true
  const pureNumber = /^[0-9]+$/.test(q)
  const qNum = pureNumber ? Number.parseInt(q, 10) : parseChapterNumber(raw)
  if (qNum == null) return false
  if (pureNumber && ordinal != null && ordinal === qNum) return true
  return parseChapterNumber(entry.title) === qNum
}

/**
 * 找到当前阅读位置对应的目录项在目录数组中的下标。
 * 目录顺序通常是正文顺序；若当前位置早于首项或晚于末项，则分别落到首 / 末项。
 */
export function findActiveTocIndex(
  entries: TocEntry[],
  chapterIndex: number,
  charOffset: number
): number {
  let first = -1
  let best = -1
  let bestChapter = -1
  let bestOffset = -1
  let last = -1
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]
    if (entry.chapterIndex == null) continue
    if (first < 0) first = i
    last = i
    if (
      entry.chapterIndex < chapterIndex ||
      (entry.chapterIndex === chapterIndex && entry.charOffset <= Math.max(0, charOffset))
    ) {
      if (
        entry.chapterIndex > bestChapter ||
        (entry.chapterIndex === bestChapter && entry.charOffset >= bestOffset)
      ) {
        best = i
        bestChapter = entry.chapterIndex
        bestOffset = entry.charOffset
      }
    }
  }
  if (best >= 0) return best
  if (first >= 0) return first
  return last
}
