import type { ParsedBook, ParsedChapter, ParsedTocEntry } from './types'
import { isTocPageTitle } from '@shared/toc'
import { cleanText, extractChapter } from './htmlExtract'
import { parseMobiBuffer, type MobiTocEntry } from './mobiCore'
import { buildTextChapters, matchChapterHeading } from './txt'

type MobiFormat = 'mobi' | 'azw3'

interface ResolvedEntry extends MobiTocEntry {
  offset: number | null
}

function titleScore(title: string): number {
  if (!title) return -1
  if (matchChapterHeading(title)) return 3
  if (isTocPageTitle(title)) return 0
  if (/[。！？；]/.test(title)) return 1
  return 2
}

function stripDuplicateTitle(content: string, title: string): string {
  const index = content.indexOf('\n')
  const first = index >= 0 ? content.slice(0, index) : content
  const normalized = cleanText(first)
  const target = cleanText(title)
  if (!target) return content
  if (normalized === target || (normalized.startsWith(target) && normalized.length <= target.length + 8)) {
    return index >= 0 ? content.slice(index + 1) : ''
  }
  return content
}

export function parseMobi(
  buf: Buffer,
  fallbackTitle: string,
  format: MobiFormat
): ParsedBook {
  const core = parseMobiBuffer(buf)
  const title = (core.title && core.title.trim()) || fallbackTitle
  const author = core.author && core.author.trim() ? core.author.trim() : null

  const wanted = new Set<string>()
  for (const entry of core.toc) if (entry.anchorId) wanted.add(entry.anchorId)

  const parts: string[] = []
  let base = 0
  const anchorOffsets = new Map<string, number>()

  for (let i = 0; i < core.sections.length; i++) {
    if (core.skipSections.has(i)) continue
    const html = core.sections[i]
    if (!html.trim()) continue
    const extracted = extractChapter(html, { skipNavBlocks: true })

    const textLength = extracted.paragraphs.reduce((sum, p) => sum + p.length, 0)
    const navLike =
      extracted.paragraphs.length === 0 ||
      (extracted.linkCount >= 8 &&
        (isTocPageTitle(extracted.docTitle) ||
          isTocPageTitle(extracted.heading) ||
          textLength === 0 ||
          extracted.linkTextLength >= textLength * 0.5))

    if (navLike) {
      // 目录页锚点（常见于卷首页）映射到随后正文起点，避免整项失效
      for (const id of extracted.anchors.keys()) {
        if (wanted.has(id) && !anchorOffsets.has(id)) anchorOffsets.set(id, base)
      }
      continue
    }

    const joined = extracted.paragraphs.join('\n')
    if (!joined.trim()) {
      for (const id of extracted.anchors.keys()) {
        if (wanted.has(id) && !anchorOffsets.has(id)) anchorOffsets.set(id, base)
      }
      continue
    }

    for (const [id, local] of extracted.anchors) {
      if (wanted.has(id) && !anchorOffsets.has(id)) anchorOffsets.set(id, base + local)
    }
    parts.push(joined)
    base += joined.length + 1
  }

  core.sections.length = 0
  const globalText = parts.join('\n')
  parts.length = 0
  if (!globalText.trim()) throw new Error('未在文件中找到可阅读正文')

  const entries: ResolvedEntry[] = []
  for (const entry of core.toc) {
    if (!entry.title.trim()) continue
    const offset = entry.anchorId ? anchorOffsets.get(entry.anchorId) ?? null : null
    entries.push({ ...entry, offset })
  }

  // 卷/分组条目若自身无法定位，回退到其第一个可定位的子条目
  for (let i = 0; i < entries.length; i++) {
    if (entries[i].offset != null) continue
    const level = entries[i].level
    for (let j = i + 1; j < entries.length && entries[j].level > level; j++) {
      if (entries[j].offset != null) {
        entries[i].offset = entries[j].offset
        break
      }
    }
  }

  const resolved = entries.filter(
    (entry): entry is ResolvedEntry & { offset: number } =>
      entry.offset != null && entry.offset < globalText.length
  )

  if (resolved.length === 0) {
    const { chapters, toc } = buildTextChapters(globalText, title)
    if (chapters.length === 0) throw new Error('未在文件中找到可阅读正文')
    return { title, author, format, encoding: null, chapters, toc }
  }

  // 同一定位点取层级最深者作为章节标题；同级时优先非目录标题
  const boundaryMap = new Map<number, { title: string; level: number }>()
  for (const entry of resolved) {
    const title = cleanText(entry.title)
    const previous = boundaryMap.get(entry.offset)
    if (!previous) {
      boundaryMap.set(entry.offset, { title, level: entry.level })
      continue
    }
    if (entry.level > previous.level) {
      boundaryMap.set(entry.offset, { title, level: entry.level })
      continue
    }
    if (entry.level === previous.level) {
      const previousScore = titleScore(previous.title)
      const nextScore = titleScore(title)
      if (
        nextScore > previousScore ||
        (nextScore === previousScore && title.length > previous.title.length)
      ) {
        boundaryMap.set(entry.offset, { title, level: entry.level })
      }
    }
  }

  const sorted = [...boundaryMap.keys()].sort((a, b) => a - b)
  const kept: number[] = []
  for (let i = 0; i < sorted.length; i++) {
    const start = sorted[i]
    const end = sorted[i + 1] ?? globalText.length
    if (!globalText.slice(start, end).trim()) continue
    kept.push(start)
  }

  const chapters: ParsedChapter[] = []
  const chapterStarts: number[] = []

  const push = (start: number, end: number, chapterTitle: string): void => {
    const raw = globalText.slice(start, end)
    const leading = raw.length - raw.replace(/^\n+/, '').length
    let content = raw.slice(leading).replace(/\n+$/, '')
    content = stripDuplicateTitle(content, chapterTitle)
    if (!content.trim()) return
    chapters.push({ title: chapterTitle || `第 ${chapters.length + 1} 章`, content })
    chapterStarts.push(start + leading)
  }

  if (kept.length === 0 || kept[0] > 0) {
    push(0, kept[0] ?? globalText.length, '前言')
  }
  for (let i = 0; i < kept.length; i++) {
    const start = kept[i]
    const end = kept[i + 1] ?? globalText.length
    const info = boundaryMap.get(start)
    push(start, end, info?.title ?? `第 ${chapters.length + 1} 章`)
  }

  if (chapters.length === 0) throw new Error('未在文件中找到可阅读正文')

  const locate = (offset: number): { chapterIndex: number; charOffset: number } => {
    let low = 0
    let high = chapterStarts.length - 1
    let found = 0
    while (low <= high) {
      const mid = (low + high) >> 1
      if (chapterStarts[mid] <= offset) {
        found = mid
        low = mid + 1
      } else high = mid - 1
    }
    const charOffset = Math.max(0, Math.min(offset - chapterStarts[found], chapters[found].content.length))
    return { chapterIndex: found, charOffset }
  }

  const toc: ParsedTocEntry[] = entries.map((entry) => {
    if (entry.offset == null || entry.offset >= globalText.length) {
      return { title: entry.title, level: entry.level, chapterIndex: null, charOffset: 0 }
    }
    let { chapterIndex, charOffset } = locate(entry.offset)
    // 定位落在章末时移到下一章开头，避免跳转到空白处
    while (
      chapterIndex + 1 < chapters.length &&
      charOffset >= chapters[chapterIndex].content.length
    ) {
      chapterIndex++
      charOffset = 0
    }
    return { title: entry.title, level: entry.level, chapterIndex, charOffset }
  })

  return { title, author, format, encoding: null, chapters, toc }
}
