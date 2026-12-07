import { extname } from 'path'
import type { ParsedBook } from './types'
import { parseTxt } from './txt'
import { parseEpub } from './epub'

export async function parseBookFile(
  filePath: string,
  buffer: Buffer,
  fallbackTitle: string,
  encoding?: string
): Promise<ParsedBook> {
  const ext = extname(filePath).toLowerCase()
  if (ext === '.epub') {
    return parseEpub(buffer, fallbackTitle)
  }
  if (ext === '.txt') {
    return parseTxt(buffer, fallbackTitle, encoding)
  }
  throw new Error(`暂不支持的文件格式：${ext || '未知'}（仅支持 EPUB、TXT）`)
}

export type { ParsedBook, ParsedChapter } from './types'
