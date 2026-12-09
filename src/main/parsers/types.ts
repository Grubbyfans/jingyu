import type { BookFormat } from '@shared/types'

export interface ParsedChapter {
  title: string
  /** 自然段以 \n 分隔 */
  content: string
}

export interface ParsedTocEntry {
  title: string
  /** 层级，0 为顶层 */
  level: number
  /** 目标章节索引；null 表示仅分组标题 */
  chapterIndex: number | null
  /** 目标章节正文内偏移 */
  charOffset: number
}

export interface ParsedBook {
  title: string
  author: string | null
  format: BookFormat
  encoding: string | null
  chapters: ParsedChapter[]
  toc: ParsedTocEntry[]
  /** PDF 页数 */
  pageCount?: number
  /** PDF 是否受密码保护 */
  encrypted?: boolean
}
