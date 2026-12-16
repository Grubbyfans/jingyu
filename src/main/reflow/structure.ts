import type { ReflowBlock, ReflowPageImage, ReflowPageRecord } from '@shared/types'
import { REFLOW_LOW_CONFIDENCE } from '@shared/constants'

export interface OutlineAnchor {
  title: string
  page: number
  level?: number
}

export interface RecoveredChapter {
  index: number
  title: string
  level: number
  startPage: number
  endPage: number
  blocks: ReflowBlock[]
  chars: number
}

interface Line {
  text: string
  x: number
  y: number
  width: number
  height: number
  size: number
  confidence?: number | null
  column?: number
}

const CHAPTER_RE = /^第[0-9０-９一二三四五六七八九十百千零〇两]+[章回篇卷部集]/
const SECTION_RE = /^第[0-9０-９一二三四五六七八九十百千零〇两]+(?:小节|节)/
const SPECIAL_HEADING_RE = /^(序言?|前言|后记|附录|跋|引言|导言|结语|致谢)(\s|$|[：:])/
const ENGLISH_CHAPTER_RE = /^(chapter|part|section)\s+[0-9ivxlcdm]+/i
const TERMINAL_RE = /[。！？!?…；;：:”』」）).]$/
const HEADING_END_RE = /[。！？!?；;…]$/
const BULLET_RE = /^[·•●▪■□◆\-—*]\s*/
const NUMBERED_ITEM_RE = /^(?:\d{1,3}|[一二三四五六七八九十]{1,3})[.．、)）]\s*/
const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/
const TOC_LEADER_RE = /(?:[.．…·。_\-]\s*){2,}\s*\d{1,4}\s*$/
const TOC_ELLIPSIS_RE = /…{1,}\s*\d{1,4}\s*$/
const TOC_TITLE_RE = /^(目录|目\s*录|contents|table\s+of\s+contents)$/i
const MARGIN_PUNCT_RE = /[\s\u00a0\u3000·•\-—–_|~|[\]()（）]/g

export interface StructureStats {
  headings: number
  paragraphs: number
  images: number
  missing: number
  filteredMargins: number
  tocPages: number
}

function normalizeKey(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\s\u00a0\u3000]+/g, '')
    .replace(/\d+/g, '#')
    .replace(/[·•\-—–_|]/g, '')
}

function isMarginLine(line: Line): boolean {
  return line.y < 0.085 || line.y + line.height > 0.925
}

function isExtremeMargin(line: Line): boolean {
  return line.y < 0.055 || line.y + line.height > 0.95
}

function isPageNumberText(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed || trimmed.length > 24) return false
  const compact = trimmed.replace(MARGIN_PUNCT_RE, '')
  if (!compact) return false
  if (/^\d{1,4}$/.test(compact)) return true
  if (/^[ivxlcdm]{1,7}$/i.test(compact)) return true
  if (/^\d{1,4}页$/.test(compact)) return true
  if (/^第\d{1,4}页?$/.test(compact)) return true
  if (/^第[0-9一二三四五六七八九十百千零〇两]{1,6}页$/.test(compact)) return true
  return false
}

function isPageRefLine(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed || trimmed.length > 24) return false
  if (/第\s*\d{1,4}\s*页/.test(trimmed)) return true
  if (/第\s*[0-9一二三四五六七八九十百千零〇两]+\s*[卷册部集篇]/.test(trimmed) && /第\s*\d{1,4}\s*页/.test(trimmed)) {
    return true
  }
  return false
}

function isTocLine(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed || trimmed.length < 4) return false
  if (TOC_LEADER_RE.test(trimmed) || TOC_ELLIPSIS_RE.test(trimmed)) return true
  if (/^.{2,50}\s+\d{1,4}$/.test(trimmed) && !HEADING_END_RE.test(trimmed)) return true
  return false
}

function detectTocPages(pages: ReflowPageRecord[]): Set<number> {
  const toc = new Set<number>()
  const lineCounts = new Map<number, number>()
  for (const page of pages) {
    const lines = page.lines.map((line) => line.text.trim()).filter(Boolean)
    lineCounts.set(page.page, lines.length)
    if (lines.length === 0) continue
    const tocLines = lines.filter(isTocLine).length
    const hasTitle = lines.some((line) => TOC_TITLE_RE.test(line.trim()))
    if (tocLines >= 4 || (tocLines >= 2 && (hasTitle || tocLines / lines.length >= 0.4))) {
      toc.add(page.page)
    }
  }
  // 目录续页通常条目更少，但紧邻已识别的目录页
  for (const page of pages) {
    if (toc.has(page.page)) continue
    const prev = page.page - 1
    if (!toc.has(prev)) continue
    const lines = page.lines.map((line) => line.text.trim()).filter(Boolean)
    const tocLines = lines.filter(isTocLine).length
    if (tocLines >= 2) toc.add(page.page)
  }
  if (toc.size >= pages.length && pages.length > 0) return new Set()
  return toc
}

/** 页眉页脚与页码过滤：只处理页边区域，保守避免误删正文。 */
function detectMargins(pages: ReflowPageRecord[], tocPages: Set<number>): Map<number, Set<number>> {
  const drop = new Map<number, Set<number>>()
  const counts = new Map<string, Set<number>>()
  const pageCount = pages.length
  const dropLine = (page: number, index: number): void => {
    let set = drop.get(page)
    if (!set) {
      set = new Set()
      drop.set(page, set)
    }
    set.add(index)
  }
  for (const page of pages) {
    if (tocPages.has(page.page)) continue
    page.lines.forEach((line, index) => {
      if (!isMarginLine(line)) return
      const text = line.text.trim()
      if (!text) return
      if (isPageNumberText(text) || isPageRefLine(text)) {
        dropLine(page.page, index)
        return
      }
      const key = normalizeKey(text)
      if (key.length < 2) return
      if (!counts.has(key)) counts.set(key, new Set())
      counts.get(key)!.add(page.page)
    })
  }
  const repeatLimit =
    pageCount >= 8 ? Math.max(3, Math.ceil(pageCount * 0.1)) : pageCount >= 2 ? 2 : 99
  for (const page of pages) {
    if (tocPages.has(page.page)) continue
    page.lines.forEach((line, index) => {
      if (!isMarginLine(line)) return
      const text = line.text.trim()
      if (!text) return
      if (isPageNumberText(text) || isPageRefLine(text)) {
        dropLine(page.page, index)
        return
      }
      const seen = counts.get(normalizeKey(text))
      if (!seen) return
      const limit = isExtremeMargin(line) ? Math.min(repeatLimit, 3) : repeatLimit
      if (seen.size >= Math.max(2, limit)) dropLine(page.page, index)
    })
  }
  return drop
}

function median(values: number[]): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]
}

function needsSpace(prev: string, next: string): boolean {
  if (!prev || !next) return false
  if (CJK_RE.test(prev) || CJK_RE.test(next)) return false
  return /[A-Za-z0-9,.;:!?)]$/.test(prev) && /^[A-Za-z0-9([]/.test(next)
}

function detectColumnSplit(lines: Line[]): number | null {
  if (lines.length < 4) return null
  let best: { split: number; score: number } | null = null
  for (let split = 0.3; split <= 0.7; split += 0.01) {
    let left = 0
    let right = 0
    let cross = 0
    for (const line of lines) {
      if (line.x + line.width <= split + 0.005) left++
      else if (line.x >= split - 0.005) right++
      else cross++
    }
    if (left < 2 || right < 2) continue
    if (Math.min(left, right) / Math.max(left, right) < 0.25) continue
    if (cross > Math.max(1, Math.floor((left + right) * 0.18))) continue
    const score = Math.min(left, right) - cross * 1.5
    if (!best || score > best.score) best = { split, score }
  }
  if (!best) return null
  const leftEdges = lines
    .filter((line) => line.x + line.width <= best.split + 0.005)
    .map((line) => line.x + line.width)
  const rightStarts = lines
    .filter((line) => line.x >= best.split - 0.005)
    .map((line) => line.x)
  if (leftEdges.length === 0 || rightStarts.length === 0) return best.split
  const leftMax = Math.max(...leftEdges)
  const rightMin = Math.min(...rightStarts)
  // 取两栏之间的空隙中点，避免边界贴近栏边导致个别行被判为跨栏
  return leftMax + 0.005 < rightMin - 0.005 ? (leftMax + rightMin) / 2 : best.split
}

/** 双栏页面按栏重排：跨栏行作为分段边界，栏内自上而下阅读。 */
function orderLines(lines: Line[]): Line[] {
  const split = detectColumnSplit(lines)
  const byY = (a: Line, b: Line): number => a.y - b.y || a.x - b.x
  if (split == null) return [...lines].sort(byY)
  const classify = (line: Line): 'left' | 'right' | 'span' => {
    if (line.x + line.width <= split + 0.005) return 'left'
    if (line.x >= split - 0.005) return 'right'
    return 'span'
  }
  const spanning = lines.filter((line) => classify(line) === 'span').sort(byY)
  const regular = lines.filter((line) => classify(line) !== 'span')
  const bands: Line[][] = Array.from({ length: spanning.length + 1 }, () => [])
  for (const line of regular) {
    let band = 0
    for (const boundary of spanning) {
      if (boundary.y + boundary.height / 2 <= line.y + line.height / 2) band++
      else break
    }
    bands[band].push(line)
  }
  const result: Line[] = []
  for (let i = 0; i < bands.length; i++) {
    const left: Line[] = []
    const right: Line[] = []
    const other: Line[] = []
    for (const line of bands[i]) {
      const side = classify(line)
      if (side === 'left') left.push(line)
      else if (side === 'right') right.push(line)
      else other.push(line)
    }
    left.sort(byY)
    right.sort(byY)
    other.sort(byY)
    result.push(
      ...left.map((line) => ({ ...line, column: 0 })),
      ...right.map((line) => ({ ...line, column: 1 })),
      ...other.map((line) => ({ ...line, column: 2 }))
    )
    if (spanning[i]) result.push({ ...spanning[i], column: -1 })
  }
  return result
}

function headingLevel(line: Line, medianSize: number, pageMedianX: number): number | null {
  const text = line.text.trim()
  if (!text || text.length > 40) return null
  if (isPageNumberText(text) || isPageRefLine(text) || isTocLine(text)) return null
  if (TOC_TITLE_RE.test(text)) return null
  if (HEADING_END_RE.test(text)) return null
  if (/[。！？!?]/.test(text)) return null
  if (/(?:[.．·…_]{2,})\s*\d{0,4}\s*$/.test(text)) return null
  if (text.length > 30 && (CHAPTER_RE.test(text) || SECTION_RE.test(text) || ENGLISH_CHAPTER_RE.test(text))) {
    return null
  }
  if (CHAPTER_RE.test(text) || ENGLISH_CHAPTER_RE.test(text)) {
    if (/[，,；;].{6,}/.test(text)) return null
    return 1
  }
  if (SECTION_RE.test(text)) return 2
  if (SPECIAL_HEADING_RE.test(text)) return 1
  if (text.length > 32) return null
  const numberedItem = NUMBERED_ITEM_RE.test(text)
  const centered =
    line.width > 0 && line.width < 0.62 && Math.abs(line.x + line.width / 2 - 0.5) < 0.09
  const bigger = medianSize > 0 && line.size >= medianSize * 1.12
  const indented = line.x > pageMedianX + 0.06
  if (numberedItem && !bigger) return null
  if (text.length <= 28 && centered && line.width >= 0.06) return 2
  if (text.length <= 32 && bigger && !indented && line.width < 0.72) return 2
  return null
}

interface ParagraphGroup {
  y: number
  lines: Line[]
  heading: boolean
}

function groupParagraphs(
  lines: Line[],
  medianSize: number,
  pageMedianXFor: (line: Line) => number
): ParagraphGroup[] {
  const groups: ParagraphGroup[] = []
  let current: ParagraphGroup | null = null
  for (const line of lines) {
    const text = line.text.trim()
    if (!text) continue
    const heading = headingLevel(line, medianSize, pageMedianXFor(line)) !== null
    if (!current) {
      current = { y: line.y, lines: [line], heading }
      continue
    }
    if (current.heading) {
      // 标题只包含自身，不吞并后续正文行
      groups.push(current)
      current = { y: line.y, lines: [line], heading }
      continue
    }
    const prev = current.lines[current.lines.length - 1]
    const gap = line.y - (prev.y + prev.height)
    const prevTerminal = TERMINAL_RE.test(prev.text.trim())
    const indented = line.x - pageMedianXFor(line) > 0.022
    const shortPrev = prev.width < 0.62
    const breakByGap =
      gap > Math.max(prev.height * 1.15, 0.014) ||
      gap < -Math.min(prev.height, line.height) * 0.5
    const breakByIndent = indented && (prevTerminal || shortPrev)
    if (heading || breakByGap || breakByIndent || BULLET_RE.test(text)) {
      groups.push(current)
      current = { y: line.y, lines: [line], heading }
    } else {
      current.lines.push(line)
    }
  }
  if (current) groups.push(current)
  return groups
}

function buildTextUnit(group: ParagraphGroup, level: number | null): ReflowBlock {
  let text = ''
  const lowSpans: [number, number][] = []
  let confidenceSum = 0
  let confidenceCount = 0
  for (const line of group.lines) {
    const raw = line.text.trim()
    if (!raw) continue
    const separator = needsSpace(text.slice(-1), raw[0]) ? ' ' : ''
    const start = text.length + separator.length
    text += separator + raw
    if (typeof line.confidence === 'number') {
      confidenceSum += line.confidence
      confidenceCount++
      if (line.confidence < REFLOW_LOW_CONFIDENCE) lowSpans.push([start, text.length])
    }
  }
  const first = group.lines[0]
  const last = group.lines[group.lines.length - 1]
  const block: ReflowBlock = {
    type: level !== null ? 'heading' : 'paragraph',
    text,
    page: 0,
    bbox: [first.x, first.y, Math.max(first.width, 0.001), last.y + last.height - first.y]
  }
  if (level !== null) block.level = level
  if (confidenceCount > 0) {
    block.confidence = confidenceSum / confidenceCount
    block.lowConfidence = lowSpans.length > 0
  }
  if (lowSpans.length > 0) block.lowSpans = lowSpans
  return block
}

function mergeImages(pages: ReflowPageRecord[], tocPages: Set<number>): Map<number, ReflowPageImage[]> {
  const map = new Map<number, ReflowPageImage[]>()
  for (const page of pages) {
    if (tocPages.has(page.page)) continue
    if (page.images.length > 0) map.set(page.page, page.images)
  }
  return map
}

function imageBlock(image: ReflowPageImage): ReflowBlock {
  const block: ReflowBlock = {
    type: image.role === 'formula' ? 'formula' : image.role === 'table' ? 'table' : 'image',
    page: image.page,
    imageId: image.id,
    width: image.widthPx,
    height: image.heightPx,
    bbox: [image.x, image.y, image.width, image.height]
  }
  return block
}

function missingBlock(page: number, reason: string): ReflowBlock {
  return { type: 'missing', page, bbox: [0.05, 0.1, 0.9, 0.1], reason }
}

/** 将逐页行数据恢复为章节与正文块（纯函数，便于自动化测试）。 */
export function recoverChapters(
  pages: ReflowPageRecord[],
  outline: OutlineAnchor[] = []
): {
  chapters: RecoveredChapter[]
  stats: StructureStats
} {
  const ordered = [...pages].sort((a, b) => a.page - b.page)
  const tocPages = detectTocPages(ordered)
  const marginDrops = detectMargins(ordered, tocPages)
  const images = mergeImages(ordered, tocPages)
  const units: { page: number; y: number; block: ReflowBlock }[] = []
  const stats: StructureStats = {
    headings: 0,
    paragraphs: 0,
    images: 0,
    missing: 0,
    filteredMargins: 0,
    tocPages: tocPages.size
  }

  for (const page of ordered) {
    if (tocPages.has(page.page)) continue
    const dropped = marginDrops.get(page.page)
    const filteredLines = page.lines.filter((_, index) => !dropped?.has(index))
    const lines = orderLines(filteredLines)
    stats.filteredMargins += page.lines.length - filteredLines.length
    const imageUnits = (images.get(page.page) ?? []).map((image) => ({
      page: page.page,
      y: image.y,
      block: imageBlock(image)
    }))
    if (page.source === 'failed') {
      units.push({
        page: page.page,
        y: 0,
        block: missingBlock(page.page, page.error || '识别失败')
      })
      stats.missing++
      continue
    }
    if (lines.length === 0) {
      units.push(...imageUnits)
      if (imageUnits.length === 0) {
        units.push({ page: page.page, y: 0, block: missingBlock(page.page, 'empty') })
        stats.missing++
      }
      continue
    }
    const sizes = lines.map((line) => line.size).filter((size) => size > 0)
    const medianSize = median(sizes)
    const columnMedians = new Map<number, number>()
    for (const column of [0, 1]) {
      const xs = lines.filter((line) => line.column === column).map((line) => line.x)
      if (xs.length > 0) columnMedians.set(column, median(xs))
    }
    const fallbackMedianX = median(lines.map((line) => line.x))
    const medianXFor = (line: Line): number =>
      line.column != null && columnMedians.has(line.column)
        ? columnMedians.get(line.column)!
        : fallbackMedianX
    const groups = groupParagraphs(lines, medianSize, medianXFor)
    for (const group of groups) {
      const first = group.lines[0]
      const level = headingLevel(first, medianSize, medianXFor(first))
      const block = buildTextUnit(group, level)
      block.page = page.page
      if (level !== null) stats.headings++
      else stats.paragraphs++
      units.push({ page: page.page, y: group.y, block })
    }
    units.push(...imageUnits)
    stats.images += imageUnits.length
    if (page.error) {
      units.push({
        page: page.page,
        y: 0.99,
        block: missingBlock(page.page, page.error)
      })
      stats.missing++
    }
  }

  // 按页内纵坐标排序，同一位置优先文字
  units.sort((a, b) => a.page - b.page || a.y - b.y)

  const blocks: ReflowBlock[] = []
  let lastParagraphPage = -1
  for (const unit of units) {
    const block = unit.block
    const previous = blocks[blocks.length - 1]
    const isContinuation =
      block.type === 'paragraph' &&
      previous?.type === 'paragraph' &&
      lastParagraphPage === unit.page - 1 &&
      !TERMINAL_RE.test((previous.text ?? '').trimEnd()) &&
      !BULLET_RE.test(block.text ?? '')
    if (isContinuation) {
      const joined = previous.text ?? ''
      const separator = needsSpace(joined.slice(-1), (block.text ?? '')[0]) ? ' ' : ''
      const offset = joined.length + separator.length
      previous.text = joined + separator + (block.text ?? '')
      if (block.lowSpans) {
        previous.lowSpans = (previous.lowSpans ?? []).concat(
          block.lowSpans.map(([start, end]) => [start + offset, end + offset] as [number, number])
        )
        previous.lowConfidence = true
      }
      if (block.confidence != null) {
        previous.confidence = previous.confidence
          ? (previous.confidence + block.confidence) / 2
          : block.confidence
      }
    } else {
      blocks.push(block)
    }
    if (block.type === 'paragraph' || block.type === 'heading') lastParagraphPage = unit.page
    else lastParagraphPage = -1
  }

  // 章节切分：优先使用书签目录与一级标题；若都没有则按页数分组
  const starts = new Map<number, { title: string; level: number }>()
  blocks.forEach((block, index) => {
    if (block.type === 'heading' && (block.level ?? 2) === 1 && (block.text ?? '').trim()) {
      starts.set(index, { title: (block.text ?? '').trim(), level: 1 })
    }
  })
  const outlineAnchors = outline
    .filter((anchor) => anchor.title?.trim() && Number.isFinite(anchor.page))
    .map((anchor) => ({
      ...anchor,
      title: anchor.title.trim().slice(0, 120),
      level: Math.min(6, Math.max(1, Math.floor(anchor.level ?? 0) + 1))
    }))
    .filter((anchor) => !TOC_TITLE_RE.test(anchor.title) && !/^目录/.test(anchor.title))
    .sort((a, b) => a.page - b.page || a.level - b.level)
  for (const anchor of outlineAnchors) {
    let index = blocks.findIndex((block) => block.page >= anchor.page)
    if (index < 0) continue
    const samePage = [...starts.keys()].find((key) => blocks[key].page === blocks[index].page)
    if (samePage != null) {
      const existing = starts.get(samePage)!
      if (anchor.level <= existing.level) {
        starts.set(samePage, { title: anchor.title, level: anchor.level })
      }
      continue
    }
    starts.set(index, { title: anchor.title, level: anchor.level })
  }
  const chapterStarts = [...starts.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([index, info]) => ({ index, title: info.title, level: info.level }))

  const chapters: RecoveredChapter[] = []
  if (chapterStarts.length > 0) {
    if (chapterStarts[0].index > 0) {
      chapters.push(makeChapter(blocks.slice(0, chapterStarts[0].index), '开篇'))
    }
    for (let i = 0; i < chapterStarts.length; i++) {
      const start = chapterStarts[i].index
      const end = chapterStarts[i + 1]?.index ?? blocks.length
      const title = chapterStarts[i].title || `第 ${start + 1} 节`
      chapters.push(makeChapter(blocks.slice(start, end), title, chapterStarts[i].level))
    }
  } else {
    const span = 12
    const firstPage = ordered[0]?.page ?? 0
    const lastPage = ordered[ordered.length - 1]?.page ?? 0
    for (let startPage = firstPage; startPage <= lastPage; startPage += span) {
      const endPage = Math.min(lastPage, startPage + span - 1)
      const slice = blocks.filter((block) => block.page >= startPage && block.page <= endPage)
      if (slice.length === 0) continue
      const heading = slice.find((block) => block.type === 'heading')
      const title =
        (heading?.text ?? '').trim() || `第 ${startPage + 1}–${endPage + 1} 页`
      chapters.push(makeChapter(slice, title))
    }
  }

  const finalChapters = chapters.filter((chapter) => chapter.blocks.length > 0)
  finalChapters.forEach((chapter, index) => {
    chapter.index = index
  })
  return { chapters: finalChapters, stats }
}

function makeChapter(blocks: ReflowBlock[], title: string, level = 1): RecoveredChapter {
  let chars = 0
  let startPage = blocks[0]?.page ?? 0
  let endPage = blocks[0]?.page ?? 0
  for (const block of blocks) {
    chars += (block.text ?? '').length
    startPage = Math.min(startPage, block.page)
    endPage = Math.max(endPage, block.page)
  }
  return {
    index: 0,
    title: title.slice(0, 120),
    level: Math.min(6, Math.max(1, level)),
    startPage,
    endPage,
    blocks,
    chars
  }
}

/** 章节内字符偏移 → 原始页与页内偏移，用于双模式定位。 */
export function chapterOffsetToAnchor(
  blocks: ReflowBlock[],
  charOffset: number
): { blockIndex: number; page: number; offset: number } {
  let offset = 0
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]
    const length = (block.text ?? '').length
    if (charOffset <= offset + length) {
      const bbox = block.bbox
      return { blockIndex: i, page: block.page, offset: bbox ? Math.min(bbox[1], 0.95) : 0 }
    }
    offset += length + 1
  }
  const last = blocks[blocks.length - 1]
  return {
    blockIndex: Math.max(0, blocks.length - 1),
    page: last?.page ?? 0,
    offset: last?.bbox ? Math.min(last.bbox[1], 0.95) : 0
  }
}

/** 原始页 → 最近的章节与字符偏移。 */
export function pageToChapterOffset(
  chapters: { index: number; blocks: ReflowBlock[] }[],
  page: number
): { chapterIndex: number; charOffset: number } {
  let best: { chapterIndex: number; charOffset: number; score: number } | null = null
  for (const chapter of chapters) {
    let offset = 0
    for (const block of chapter.blocks) {
      const distance = Math.abs(block.page - page)
      if (!best || distance < best.score) {
        best = { chapterIndex: chapter.index, charOffset: offset, score: distance }
      }
      offset += (block.text ?? '').length + 1
    }
  }
  return best
    ? { chapterIndex: best.chapterIndex, charOffset: best.charOffset }
    : { chapterIndex: 0, charOffset: 0 }
}
