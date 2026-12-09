import { extname } from 'path'
import type { ParsedBook } from './types'
import { parseTxt } from './txt'
import { parseEpub } from './epub'
import { parseMobi } from './mobi'
import { parsePdf } from './pdf'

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
  if (ext === '.mobi' || ext === '.azw3') {
    return parseMobi(buffer, fallbackTitle, ext === '.azw3' ? 'azw3' : 'mobi')
  }
  if (ext === '.pdf') {
    return parsePdf(buffer, fallbackTitle)
  }
  throw new Error(`暂不支持的文件格式：${ext || '未知'}（仅支持 EPUB、TXT、MOBI、AZW3、PDF）`)
}

export type { ParsedBook, ParsedChapter } from './types'
