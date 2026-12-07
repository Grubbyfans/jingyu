import type { BookFormat } from '@shared/types'

export interface ParsedChapter {
  title: string
  /** 自然段以 \n 分隔 */
  content: string
}

export interface ParsedBook {
  title: string
  author: string | null
  format: BookFormat
  encoding: string | null
  chapters: ParsedChapter[]
}
