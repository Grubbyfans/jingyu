import { app } from 'electron'
import { createHash } from 'crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, unlinkSync } from 'fs'
import { basename, extname, join } from 'path'
import type { Book, BookDetail, Conversation, ImportResponse, ImportResult, ReparseResult } from '@shared/types'
import { MAX_IMPORT_FILE_MB } from '@shared/constants'
import { parseBookFile } from '../parsers'
import { parseTxt } from '../parsers/txt'
import * as repo from '../database/repo'

export function booksDir(): string {
  const dir = join(app.getPath('userData'), 'books')
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  return dir
}

function fallbackTitle(filePath: string): string {
  return basename(filePath, extname(filePath)).trim() || '未命名书籍'
}

function ensureConversation(book: Book): Conversation {
  const existing = repo.getLatestConversationForBook(book.id)
  if (existing) return existing
  const settings = repo.readSettings()
  const title = (book.title || settings.defaultConversationTitle || '新阅读会话').slice(0, 80)
  return repo.createConversation(book.id, title)
}

export async function importOne(filePath: string): Promise<ImportResult> {
  const ext = extname(filePath).toLowerCase()
  if (ext !== '.epub' && ext !== '.txt') {
    throw new Error('仅支持 EPUB 和 TXT 格式')
  }
  if (!existsSync(filePath)) throw new Error('文件不存在或已被移动')
  const stat = statSync(filePath)
  if (!stat.isFile()) throw new Error('所选路径不是文件')
  if (stat.size === 0) throw new Error('空白书籍：文件内容为空')
  if (stat.size > MAX_IMPORT_FILE_MB * 1024 * 1024) {
    throw new Error(`文件过大（超过 ${MAX_IMPORT_FILE_MB} MB）`)
  }

  const buffer = readFileSync(filePath)
  const hash = createHash('sha256').update(buffer).digest('hex')

  const existing = repo.getBookByHash(hash)
  if (existing) {
    return { book: existing, conversation: ensureConversation(existing), duplicate: true }
  }

  let parsed
  try {
    parsed = await parseBookFile(filePath, buffer, fallbackTitle(filePath))
  } catch (error) {
    throw new Error(`解析失败：${(error as Error).message}`)
  }

  const totalChars = parsed.chapters.reduce((sum, c) => sum + c.content.trim().length, 0)
  if (parsed.chapters.length === 0 || totalChars === 0) {
    throw new Error('空白书籍：未解析到任何正文内容')
  }

  const dest = join(booksDir(), `${hash}${ext}`)
  if (!existsSync(dest)) copyFileSync(filePath, dest)

  const book = repo.insertBookWithChapters(
    {
      title: parsed.title || fallbackTitle(filePath),
      author: parsed.author,
      format: parsed.format,
      filePath: dest,
      fileHash: hash,
      encoding: parsed.encoding,
      originalFilename: basename(filePath),
      fileSize: stat.size
    },
    parsed.chapters
  )

  return { book, conversation: ensureConversation(book), duplicate: false }
}

export async function importBooks(paths: string[]): Promise<ImportResponse> {
  const results: ImportResult[] = []
  const failures: { path: string; message: string }[] = []
  for (const filePath of paths) {
    try {
      results.push(await importOne(filePath))
    } catch (error) {
      failures.push({ path: filePath, message: (error as Error).message })
    }
  }
  return { results, failures }
}

export function listBooks(): Book[] {
  return repo.listBooks()
}

export function getBookDetail(bookId: string): BookDetail {
  const book = repo.getBook(bookId)
  if (!book) throw new Error('书籍不存在')
  return {
    ...book,
    chapters: repo.getChapterMetas(bookId),
    conversations: repo.listConversations().filter((c) => c.bookId === bookId)
  }
}

export function reparseEncoding(bookId: string, encoding: string): ReparseResult {
  const book = repo.getBook(bookId)
  if (!book) throw new Error('书籍不存在')
  if (book.format !== 'txt') throw new Error('仅 TXT 书籍支持重新选择编码')
  if (!existsSync(book.filePath)) throw new Error('书籍文件丢失，无法重新解析')

  const buffer = readFileSync(book.filePath)
  const parsed = parseTxt(buffer, book.title, encoding)
  const totalChars = parsed.chapters.reduce((sum, c) => sum + c.content.trim().length, 0)
  if (parsed.chapters.length === 0 || totalChars === 0) {
    throw new Error('使用该编码未解析到正文，请尝试其他编码')
  }
  const reset = repo.replaceChapters(bookId, parsed.chapters)
  repo.updateBookEncoding(bookId, parsed.encoding)
  const refreshed = repo.getBook(bookId)
  if (!refreshed) throw new Error('书籍更新失败')
  return {
    book: refreshed,
    resetConversations: reset,
    chapters: repo.getChapterMetas(bookId)
  }
}

export function deleteBook(
  bookId: string,
  deleteConversations: boolean
): { deletedConversations: number } {
  const book = repo.getBook(bookId)
  if (!book) throw new Error('书籍不存在')
  const count = repo.countConversationsByBook(bookId)
  if (count > 0 && !deleteConversations) {
    throw new Error(`该书籍存在 ${count} 个关联会话，请确认后删除`)
  }
  const deletedConversations = repo.deleteBook(bookId)
  try {
    if (existsSync(book.filePath)) unlinkSync(book.filePath)
  } catch {
    /* 文件可能已被外部删除，忽略 */
  }
  return { deletedConversations }
}
