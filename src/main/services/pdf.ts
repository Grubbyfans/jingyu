import { app } from 'electron'
import { existsSync, mkdirSync } from 'fs'
import { open, readFile, stat as statFile, writeFile } from 'fs/promises'
import { extname, join, resolve, sep } from 'path'
import type { Book, Conversation, PdfBookmark, PdfFileInfo, PdfProgress } from '@shared/types'
import { PDF_MAX_RANGE_BYTES } from '@shared/constants'
import * as repo from '../database/repo'
import { booksDir } from './library'

function pdfBook(bookId: string): Book {
  const book = repo.getBook(bookId)
  if (!book) throw new Error('书籍不存在')
  if (book.format !== 'pdf') throw new Error('该文档不是 PDF')
  const root = resolve(booksDir())
  const file = resolve(book.filePath)
  if (file !== root && !file.startsWith(root + sep)) {
    throw new Error('PDF 路径不在书库目录内，已拒绝访问')
  }
  if (!existsSync(file)) throw new Error('PDF 文件丢失或已被移动')
  return { ...book, filePath: file }
}

function coversDir(): string {
  const dir = join(app.getPath('userData'), 'covers')
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  return dir
}

export function syncPdfMeta(bookId: string, pageCount: number, encrypted: boolean): Book {
  pdfBook(bookId)
  repo.updateBookPdfMeta(bookId, pageCount, encrypted)
  const book = repo.getBook(bookId)
  if (!book) throw new Error('书籍不存在')
  return book
}

export async function getPdfInfo(bookId: string): Promise<PdfFileInfo> {
  const book = pdfBook(bookId)
  const stat = await statFile(book.filePath)
  return {
    size: stat.size,
    pageCount: book.pageCount,
    encrypted: book.encrypted
  }
}

export async function readPdfRange(
  bookId: string,
  begin: number,
  end: number
): Promise<Uint8Array> {
  const book = pdfBook(bookId)
  const handle = await open(book.filePath, 'r')
  try {
    const { size } = await handle.stat()
    const start = Math.max(0, Math.floor(Number(begin) || 0))
    const stop = Math.min(size, Math.floor(Number(end) || 0))
    if (start >= size || stop <= start) return new Uint8Array(0)
    if (stop - start > PDF_MAX_RANGE_BYTES) {
      throw new Error('PDF 单次读取范围过大')
    }
    const buffer = Buffer.alloc(stop - start)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start)
    return new Uint8Array(buffer.buffer, buffer.byteOffset, bytesRead)
  } finally {
    await handle.close()
  }
}

export function savePdfProgress(conversationId: string, progress: PdfProgress): Conversation {
  const conversation = repo.getConversation(conversationId)
  if (conversation.bookFormat !== 'pdf') throw new Error('该会话不是 PDF 阅读会话')
  return repo.updatePdfProgress(conversationId, progress)
}

export function savePdfBookmarks(
  conversationId: string,
  bookmarks: PdfBookmark[]
): Conversation {
  const conversation = repo.getConversation(conversationId)
  if (conversation.bookFormat !== 'pdf') throw new Error('该会话不是 PDF 阅读会话')
  return repo.updatePdfBookmarks(conversationId, bookmarks)
}

export async function savePdfThumbnail(bookId: string, dataUrl: string): Promise<void> {
  const book = pdfBook(bookId)
  const match = /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/=\s]+)$/.exec(dataUrl)
  if (!match) throw new Error('缩略图格式无效')
  const ext = match[1] === 'jpeg' ? '.jpg' : '.png'
  const payload = match[2].replace(/\s+/g, '')
  if (payload.length > 3 * 1024 * 1024) throw new Error('缩略图体积过大')
  const file = join(coversDir(), `${book.id}${ext}`)
  await writeFile(file, Buffer.from(payload, 'base64'))
  repo.setBookThumbnail(bookId, file)
}

export async function getPdfThumbnail(bookId: string): Promise<string | null> {
  const book = repo.getBook(bookId)
  if (!book) return null
  const file = repo.getBookThumbnail(bookId)
  if (!file || !existsSync(file)) {
    if (file) repo.setBookThumbnail(bookId, null)
    return null
  }
  const ext = extname(file).toLowerCase()
  const mime = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : 'image/png'
  try {
    const data = await readFile(file)
    return `data:${mime};base64,${data.toString('base64')}`
  } catch {
    return null
  }
}
