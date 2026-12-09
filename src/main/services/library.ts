import { app } from 'electron'
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
  unlinkSync
} from 'fs'
import { copyFile } from 'node:fs/promises'
import { basename, extname, join } from 'path'
import type {
  Book,
  BookDetail,
  DeleteBookResult,
  ImportResponse,
  ImportResult,
  ReparseResult,
  TocEntry
} from '@shared/types'
import type { ParsedBook } from '../parsers/types'
import { MAX_IMPORT_FILE_MB } from '@shared/constants'
import { isTocPageTitle } from '@shared/toc'
import { parseTxt } from '../parsers/txt'
import createImportWorker from '../parsers/importWorker?nodeWorker'
import * as repo from '../database/repo'

export function booksDir(): string {
  const dir = join(app.getPath('userData'), 'books')
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  return dir
}

function fallbackTitle(filePath: string): string {
  return basename(filePath, extname(filePath)).trim() || '未命名书籍'
}

type WorkerMessage =
  | { type: 'hashed'; hash: string }
  | { type: 'parsed'; hash: string; parsed: ParsedBook }
  | { type: 'error'; message: string }

interface ImportParseOutcome {
  hash: string
  duplicate: Book | null
  parsed: ParsedBook | null
}

const PARSE_TIMEOUT_MS = 180_000

/**
 * 在 worker 线程中读文件、计算哈希并解析，避免阻塞主进程。
 * 先拿到哈希做重复检测，只有非重复文档才让 worker 继续解析，
 * 避免重复导入大文件时白白解析整本书。
 */
function parseBookInWorker(filePath: string, fallback: string): Promise<ImportParseOutcome> {
  return new Promise((resolve, reject) => {
    const worker = createImportWorker({ workerData: { filePath, fallbackTitle: fallback } })
    let settled = false
    let timer: NodeJS.Timeout | null = null

    const settle = (fn: () => void): void => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      void worker.terminate()
      fn()
    }

    timer = setTimeout(
      () => settle(() => reject(new Error('解析超时，文件可能过大或结构异常'))),
      PARSE_TIMEOUT_MS
    )

    worker.on('message', (message: WorkerMessage) => {
      if (message.type === 'hashed') {
        const existing = repo.getBookByHash(message.hash)
        if (existing) {
          settle(() => resolve({ hash: message.hash, duplicate: existing, parsed: null }))
          return
        }
        worker.postMessage({ type: 'parse' })
      } else if (message.type === 'parsed') {
        settle(() => resolve({ hash: message.hash, duplicate: null, parsed: message.parsed }))
      } else if (message.type === 'error') {
        settle(() => reject(new Error(message.message)))
      }
    })
    worker.on('error', (error) => settle(() => reject(error)))
    worker.on('exit', (code) => {
      if (!settled) {
        settled = true
        reject(new Error(`解析进程异常退出（代码 ${code}）`))
      }
    })
  })
}

function assertPdfHeader(filePath: string): void {
  const fd = openSync(filePath, 'r')
  try {
    const head = Buffer.alloc(5)
    const read = readSync(fd, head, 0, 5, 0)
    if (read !== 5 || head.toString('latin1') !== '%PDF-') {
      throw new Error('不是有效的 PDF 文件（缺少 %PDF- 文件头）')
    }
  } finally {
    closeSync(fd)
  }
}

export async function importOne(filePath: string): Promise<ImportResult> {
  const ext = extname(filePath).toLowerCase()
  if (
    ext !== '.epub' &&
    ext !== '.txt' &&
    ext !== '.mobi' &&
    ext !== '.azw3' &&
    ext !== '.pdf'
  ) {
    throw new Error('仅支持 EPUB、TXT、MOBI、AZW3、PDF 格式')
  }
  if (!existsSync(filePath)) throw new Error('文件不存在或已被移动')
  const stat = statSync(filePath)
  if (!stat.isFile()) throw new Error('所选路径不是文件')
  if (stat.size === 0) throw new Error('空白书籍：文件内容为空')
  if (stat.size > MAX_IMPORT_FILE_MB * 1024 * 1024) {
    throw new Error(`文件过大（超过 ${MAX_IMPORT_FILE_MB} MB）`)
  }
  if (ext === '.pdf') assertPdfHeader(filePath)

  const fallback = fallbackTitle(filePath)
  const outcome = await parseBookInWorker(filePath, fallback)
  if (outcome.duplicate) {
    return { book: outcome.duplicate, duplicate: true }
  }
  const parsed = outcome.parsed
  if (!parsed) throw new Error('解析失败：未返回解析结果')

  if (parsed.format === 'pdf') {
    if (!parsed.encrypted && !(parsed.pageCount && parsed.pageCount > 0)) {
      throw new Error('PDF 没有可显示的页面，无法导入')
    }
  } else {
    const totalChars = parsed.chapters.reduce((sum, c) => sum + c.content.trim().length, 0)
    if (parsed.chapters.length === 0 || totalChars === 0) {
      throw new Error('空白书籍：未解析到任何正文内容')
    }
  }

  const dest = join(booksDir(), `${outcome.hash}${ext}`)
  if (!existsSync(dest)) await copyFile(filePath, dest)

  const book = repo.insertBookWithChapters(
    {
      title: parsed.title || fallback,
      author: parsed.author,
      format: parsed.format,
      filePath: dest,
      fileHash: outcome.hash,
      encoding: parsed.encoding,
      originalFilename: basename(filePath),
      fileSize: stat.size,
      pageCount: parsed.pageCount ?? 0,
      encrypted: parsed.encrypted ?? false
    },
    parsed.chapters,
    parsed.toc
  )

  return { book, duplicate: false }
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
    conversations: repo.listConversationsByBook(bookId)
  }
}

const SENTENCE_MARK = /[。！？；，、…]/

function legacyTocTitleValid(format: Book['format'], title: string): boolean {
  const value = title.trim()
  if (!value) return false
  if (format !== 'txt') return !isTocPageTitle(value)
  return value.length <= 60 && !SENTENCE_MARK.test(value)
}

export function getToc(bookId: string): TocEntry[] {
  const book = repo.getBook(bookId)
  if (!book) throw new Error('书籍不存在')
  const stored = repo.getStoredToc(bookId)
  if (stored.length > 0) {
    return stored.map((entry) => ({
      index: entry.index,
      title: entry.title,
      level: entry.level,
      chapterIndex: entry.chapterIndex,
      charOffset: entry.charOffset
    }))
  }
  const chapters = repo.getChapterMetas(bookId)
  const entries: TocEntry[] = []
  for (const chapter of chapters) {
    if (!legacyTocTitleValid(book.format, chapter.title)) continue
    entries.push({
      index: entries.length,
      title: chapter.title,
      level: 0,
      chapterIndex: chapter.index,
      charOffset: 0
    })
  }
  return entries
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
  const outcome = repo.replaceChapters(bookId, parsed.chapters, parsed.toc)
  repo.updateBookEncoding(bookId, parsed.encoding)
  const refreshed = repo.getBook(bookId)
  if (!refreshed) throw new Error('书籍更新失败')
  return {
    book: refreshed,
    affectedConversations: outcome.affectedConversations,
    clearedMessages: outcome.clearedMessages,
    chapters: repo.getChapterMetas(bookId)
  }
}

export function deleteBook(bookId: string): DeleteBookResult {
  const book = repo.getBook(bookId)
  if (!book) throw new Error('书籍不存在')
  const references = repo.listConversationsByBook(bookId)
  if (references.length > 0) {
    const lines = references.slice(0, 20).map((item) => `· ${item.title}`).join('\n')
    throw new Error(
      `还有 ${references.length} 个会话正在使用该文档，无法删除。\n请先删除这些会话或改用其他文档。\n\n${lines}`
    )
  }
  const thumbnail = repo.getBookThumbnail(bookId)
  repo.deleteBook(bookId)
  try {
    if (existsSync(book.filePath)) unlinkSync(book.filePath)
  } catch {
    /* 文件可能已被外部删除，忽略 */
  }
  try {
    if (thumbnail && existsSync(thumbnail)) unlinkSync(thumbnail)
  } catch {
    /* 缩略图可能已被清理，忽略 */
  }
  return { deleted: true }
}
