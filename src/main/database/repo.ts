import { randomUUID } from 'crypto'
import type {
  Book,
  BookFormat,
  ChapterMeta,
  ChatMessage,
  Conversation,
  HistoryPage,
  MessageStatus,
  PdfBookmark,
  PdfProgress,
  PdfViewMode,
  PdfZoomMode,
  Project,
  RegenerateRange,
  RemoveTurnResult,
  Settings,
  UndoResult
} from '@shared/types'
import {
  DEFAULT_BACKUP_RETENTION,
  DEFAULT_HISTORY_RETENTION,
  DEFAULT_SETTINGS,
  HISTORY_RETENTION_OPTIONS,
  SETTINGS_VERSION,
  normalizeAppDisplayName
} from '@shared/constants'
import { isTocPageTitle } from '@shared/toc'
import { getDb, getMeta, setMeta } from './db'

interface BookRow {
  id: string
  title: string
  author: string | null
  format: string
  file_path: string
  file_hash: string
  encoding: string | null
  original_filename: string
  file_size: number
  imported_at: number
  chapter_count: number
  total_chars: number
  page_count: number
  encrypted: number
  thumbnail_path: string | null
}

interface ProjectRow {
  id: string
  name: string
  sort_order: number
  created_at: number
  updated_at: number
  conversation_count: number
}

interface ConversationRow {
  id: string
  book_id: string
  title: string
  chapter_index: number
  char_offset: number
  created_at: number
  updated_at: number
  pinned: number
  project_id: string | null
  archived: number
  sort_order: number
  book_title: string
  book_format: string
  book_page_count: number
  total_chapters: number
  total_chars: number
  before_chars: number
  current_len: number
  pdf_page: number
  pdf_offset: number
  pdf_view_mode: string
  pdf_zoom: string
  pdf_scale: number
  pdf_invert: number
  pdf_bookmarks: string
  reading_mode: string
  reflow_chapter: number
  reflow_offset: number
  reflow_low_conf: number
}

interface MessageRow {
  seq: number
  id: string
  conversation_id: string
  role: string
  content: string
  chapter_title: string | null
  chapter_index: number | null
  start_offset: number | null
  end_offset: number | null
  status: string
  turn_id: string | null
  turn_start_chapter: number | null
  turn_start_offset: number | null
  created_at: number
}

const BOOK_COLUMNS = `
  b.id, b.title, b.author, b.format, b.file_path, b.file_hash, b.encoding,
  b.original_filename, b.file_size, b.imported_at,
  b.page_count, b.encrypted, b.thumbnail_path,
  (SELECT COUNT(*) FROM chapters c WHERE c.book_id = b.id) AS chapter_count,
  (SELECT COALESCE(SUM(length), 0) FROM chapters c WHERE c.book_id = b.id) AS total_chars
`

const CONVERSATION_SELECT = `
  SELECT cv.id, cv.book_id, cv.title, cv.chapter_index, cv.char_offset,
         cv.created_at, cv.updated_at, cv.pinned, cv.project_id, cv.archived, cv.sort_order,
         cv.pdf_page, cv.pdf_offset, cv.pdf_view_mode, cv.pdf_zoom, cv.pdf_scale, cv.pdf_invert,
         cv.pdf_bookmarks, cv.reading_mode, cv.reflow_chapter, cv.reflow_offset, cv.reflow_low_conf,
         b.title AS book_title, b.format AS book_format, b.page_count AS book_page_count,
         (SELECT COUNT(*) FROM chapters c WHERE c.book_id = cv.book_id) AS total_chapters,
         (SELECT COALESCE(SUM(length), 0) FROM chapters c WHERE c.book_id = cv.book_id) AS total_chars,
         (SELECT COALESCE(SUM(length), 0) FROM chapters c WHERE c.book_id = cv.book_id AND c.idx < cv.chapter_index) AS before_chars,
         (SELECT COALESCE(length, 0) FROM chapters c WHERE c.book_id = cv.book_id AND c.idx = cv.chapter_index) AS current_len
  FROM conversations cv
  JOIN books b ON b.id = cv.book_id
`

function mapBook(row: BookRow): Book {
  return {
    id: row.id,
    title: row.title,
    author: row.author,
    format: row.format as BookFormat,
    filePath: row.file_path,
    fileHash: row.file_hash,
    encoding: row.encoding,
    originalFilename: row.original_filename,
    fileSize: row.file_size,
    importedAt: row.imported_at,
    chapterCount: row.chapter_count,
    totalChars: row.total_chars,
    pageCount: row.page_count,
    encrypted: row.encrypted === 1,
    hasThumbnail: !!row.thumbnail_path
  }
}

function mapProject(row: ProjectRow): Project {
  return {
    id: row.id,
    name: row.name,
    sortOrder: row.sort_order,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    conversationCount: row.conversation_count
  }
}

function mapPdfBookmarks(raw: string, pages: number): PdfBookmark[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw || '[]')
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []
  const out: PdfBookmark[] = []
  for (const item of parsed) {
    if (!item || typeof item !== 'object') continue
    const value = item as Record<string, unknown>
    const page = Number(value.page)
    const offset = Number(value.offset)
    if (!Number.isFinite(page) || !Number.isFinite(offset)) continue
    out.push({
      id: typeof value.id === 'string' && value.id ? value.id : randomUUID(),
      page: Math.max(0, Math.min(Math.floor(page), Math.max(pages - 1, 0))),
      offset: Math.max(0, Math.min(offset, 0.9999)),
      label:
        typeof value.label === 'string' && value.label.trim()
          ? value.label.trim().slice(0, 120)
          : `第 ${Math.max(1, Math.floor(page) + 1)} 页`,
      createdAt: Number.isFinite(Number(value.createdAt)) ? Number(value.createdAt) : Date.now(),
      ...(Number.isFinite(Number(value.reflowChapter))
        ? { reflowChapter: Math.max(0, Math.floor(Number(value.reflowChapter))) }
        : {}),
      ...(Number.isFinite(Number(value.reflowOffset))
        ? { reflowOffset: Math.max(0, Math.min(Number(value.reflowOffset), 0.9999)) }
        : {})
    })
  }
  return out.slice(0, 200)
}

function mapConversation(row: ConversationRow): Conversation {
  const format = row.book_format as BookFormat
  const isPdf = format === 'pdf'
  const pages = row.book_page_count || 0
  const pdfPage = Math.max(0, Math.min(row.pdf_page || 0, Math.max(pages - 1, 0)))
  const pdfOffset = Math.max(0, Math.min(row.pdf_offset || 0, 0.9999))
  const total = row.total_chars || 0
  const current = Math.min(row.char_offset || 0, row.current_len || 0)
  const textProgress =
    total > 0 ? Math.max(0, Math.min(1, (row.before_chars + current) / total)) : 0
  const progress = isPdf
    ? pages > 0
      ? Math.max(0, Math.min(1, (pdfPage + pdfOffset) / pages))
      : 0
    : textProgress
  return {
    id: row.id,
    bookId: row.book_id,
    title: row.title,
    chapterIndex: row.chapter_index,
    charOffset: row.char_offset,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    pinned: row.pinned === 1,
    projectId: row.project_id,
    archived: row.archived === 1,
    sortOrder: row.sort_order,
    bookTitle: row.book_title,
    bookFormat: format,
    totalChapters: isPdf ? pages : row.total_chapters,
    totalChars: total,
    progress,
    pdfPage: isPdf ? pdfPage : 0,
    pdfOffset: isPdf ? pdfOffset : 0,
    pdfViewMode: (row.pdf_view_mode === 'single' ? 'single' : 'scroll') as PdfViewMode,
    pdfZoom: (
      row.pdf_zoom === 'fit-page' || row.pdf_zoom === 'manual' ? row.pdf_zoom : 'fit-width'
    ) as PdfZoomMode,
    pdfScale: Number.isFinite(row.pdf_scale) && row.pdf_scale > 0 ? row.pdf_scale : 1,
    pdfInvert: row.pdf_invert === 1,
    pdfBookmarks: isPdf ? mapPdfBookmarks(row.pdf_bookmarks, pages) : [],
    readingMode: isPdf && row.reading_mode === 'reflow' ? 'reflow' : 'original',
    reflowChapter: Math.max(0, row.reflow_chapter || 0),
    reflowOffset: Math.max(0, Math.min(row.reflow_offset || 0, 0.9999)),
    reflowLowConfidence: row.reflow_low_conf === 1
  }
}

function mapMessage(row: MessageRow): ChatMessage {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    role: row.role as ChatMessage['role'],
    content: row.content,
    chapterTitle: row.chapter_title,
    chapterIndex: row.chapter_index,
    startOffset: row.start_offset,
    endOffset: row.end_offset,
    status: row.status as MessageStatus,
    turnId: row.turn_id,
    turnStartChapter: row.turn_start_chapter,
    turnStartOffset: row.turn_start_offset,
    createdAt: row.created_at,
    seq: row.seq
  }
}

/* ------------------------------- books ------------------------------- */

export function listBooks(): Book[] {
  const rows = getDb()
    .prepare(`SELECT ${BOOK_COLUMNS} FROM books b ORDER BY b.imported_at DESC`)
    .all() as BookRow[]
  return rows.map(mapBook)
}

export function getBook(id: string): Book | null {
  const row = getDb()
    .prepare(`SELECT ${BOOK_COLUMNS} FROM books b WHERE b.id = ?`)
    .get(id) as BookRow | undefined
  return row ? mapBook(row) : null
}

export function getBookByHash(hash: string): Book | null {
  const row = getDb()
    .prepare(`SELECT ${BOOK_COLUMNS} FROM books b WHERE b.file_hash = ?`)
    .get(hash) as BookRow | undefined
  return row ? mapBook(row) : null
}

export interface ChapterInput {
  title: string
  content: string
}

export interface TocInput {
  title: string
  level: number
  chapterIndex: number | null
  charOffset: number
}

function insertTocEntries(bookId: string, entries: TocInput[]): void {
  if (entries.length === 0) return
  const insert = getDb().prepare(
    `INSERT INTO toc_entries (book_id, idx, title, level, chapter_index, char_offset)
     VALUES (?, ?, ?, ?, ?, ?)`
  )
  entries.forEach((entry, index) => {
    insert.run(bookId, index, entry.title, entry.level, entry.chapterIndex, entry.charOffset)
  })
}

export function insertBookWithChapters(
  meta: {
    title: string
    author: string | null
    format: BookFormat
    filePath: string
    fileHash: string
    encoding: string | null
    originalFilename: string
    fileSize: number
    pageCount?: number
    encrypted?: boolean
    thumbnailPath?: string | null
  },
  chapters: ChapterInput[],
  toc: TocInput[] = []
): Book {
  const db = getDb()
  const id = randomUUID()
  const now = Date.now()
  const insertBook = db.prepare(
    `INSERT INTO books (id, title, author, format, file_path, file_hash, encoding, original_filename,
       file_size, imported_at, page_count, encrypted, thumbnail_path)
     VALUES (@id, @title, @author, @format, @filePath, @fileHash, @encoding, @originalFilename,
       @fileSize, @importedAt, @pageCount, @encrypted, @thumbnailPath)`
  )
  const insertChapter = db.prepare(
    `INSERT INTO chapters (book_id, idx, title, content, length) VALUES (?, ?, ?, ?, ?)`
  )
  const tx = db.transaction(() => {
    insertBook.run({
      id,
      title: meta.title,
      author: meta.author,
      format: meta.format,
      filePath: meta.filePath,
      fileHash: meta.fileHash,
      encoding: meta.encoding,
      originalFilename: meta.originalFilename,
      fileSize: meta.fileSize,
      importedAt: now,
      pageCount: meta.pageCount ?? 0,
      encrypted: meta.encrypted ? 1 : 0,
      thumbnailPath: meta.thumbnailPath ?? null
    })
    chapters.forEach((chapter, index) => {
      insertChapter.run(id, index, chapter.title, chapter.content, chapter.content.length)
    })
    insertTocEntries(id, toc)
  })
  tx()
  const book = getBook(id)
  if (!book) throw new Error('书籍保存失败')
  return book
}

export function updateBookEncoding(id: string, encoding: string | null): void {
  getDb().prepare('UPDATE books SET encoding = ? WHERE id = ?').run(encoding, id)
}

export function updateBookPdfMeta(id: string, pageCount: number, encrypted: boolean): void {
  getDb()
    .prepare('UPDATE books SET page_count = ?, encrypted = ? WHERE id = ?')
    .run(Math.max(0, Math.floor(pageCount) || 0), encrypted ? 1 : 0, id)
}

export function setBookThumbnail(id: string, thumbnailPath: string | null): void {
  getDb().prepare('UPDATE books SET thumbnail_path = ? WHERE id = ?').run(thumbnailPath, id)
}

export function getBookThumbnail(id: string): string | null {
  const row = getDb()
    .prepare('SELECT thumbnail_path FROM books WHERE id = ?')
    .get(id) as { thumbnail_path: string | null } | undefined
  return row?.thumbnail_path ?? null
}

export interface ReparseOutcome {
  affectedConversations: number
  clearedMessages: number
}

export function replaceChapters(
  bookId: string,
  chapters: ChapterInput[],
  toc: TocInput[] = []
): ReparseOutcome {
  const db = getDb()
  const oldChapters = db
    .prepare('SELECT idx, title FROM chapters WHERE book_id = ? ORDER BY idx ASC')
    .all(bookId) as { idx: number; title: string }[]
  const conversations = db
    .prepare('SELECT id, chapter_index, char_offset FROM conversations WHERE book_id = ?')
    .all(bookId) as { id: string; chapter_index: number; char_offset: number }[]

  const identical =
    oldChapters.length === chapters.length &&
    oldChapters.every((old, i) => old.title === chapters[i].title)

  const mapping = new Map<number, number>()
  if (!identical) {
    const byTitle = new Map<string, number[]>()
    chapters.forEach((chapter, index) => {
      const list = byTitle.get(chapter.title) ?? []
      list.push(index)
      byTitle.set(chapter.title, list)
    })
    for (const old of oldChapters) {
      const list = byTitle.get(old.title) ?? []
      if (list.length !== 1) {
        throw new Error(`章节「${old.title}」无法可靠映射，已中止重新解析，原有数据保持不变`)
      }
      mapping.set(old.idx, list[0])
    }
  }

  const deleteChapters = db.prepare('DELETE FROM chapters WHERE book_id = ?')
  const insertChapter = db.prepare(
    'INSERT INTO chapters (book_id, idx, title, content, length) VALUES (?, ?, ?, ?, ?)'
  )
  const clearMessages = db.prepare('DELETE FROM messages WHERE conversation_id = ?')
  const setPosition = db.prepare(
    'UPDATE conversations SET chapter_index = ?, char_offset = ?, updated_at = ? WHERE id = ?'
  )
  const tx = db.transaction(() => {
    deleteChapters.run(bookId)
    db.prepare('DELETE FROM toc_entries WHERE book_id = ?').run(bookId)
    chapters.forEach((chapter, index) => {
      insertChapter.run(bookId, index, chapter.title, chapter.content, chapter.content.length)
    })
    insertTocEntries(bookId, toc)
    const now = Date.now()
    let cleared = 0
    for (const conv of conversations) {
      const target = identical
        ? Math.min(Math.max(conv.chapter_index, 0), Math.max(chapters.length - 1, 0))
        : mapping.get(conv.chapter_index)
      if (target == null || !chapters[target]) throw new Error('关联会话的阅读位置无法映射')
      const offset = Math.min(Math.max(conv.char_offset, 0), chapters[target].content.length)
      setPosition.run(target, offset, now, conv.id)
      if (!identical) {
        clearMessages.run(conv.id)
        cleared += 1
      }
    }
    return cleared
  })
  const clearedMessages = tx()
  return { affectedConversations: conversations.length, clearedMessages }
}

export function deleteBook(bookId: string): number {
  const db = getDb()
  const count = db
    .prepare('SELECT COUNT(*) AS n FROM conversations WHERE book_id = ?')
    .get(bookId) as { n: number }
  db.prepare('DELETE FROM books WHERE id = ?').run(bookId)
  return count?.n ?? 0
}

export function getChapterMetas(bookId: string): ChapterMeta[] {
  const rows = getDb()
    .prepare('SELECT idx, title, length FROM chapters WHERE book_id = ? ORDER BY idx ASC')
    .all(bookId) as { idx: number; title: string; length: number }[]
  return rows.map((r) => ({ bookId, index: r.idx, title: r.title, length: r.length }))
}

export function getChapter(
  bookId: string,
  index: number
): { title: string; content: string; length: number } | null {
  const row = getDb()
    .prepare('SELECT title, content, length FROM chapters WHERE book_id = ? AND idx = ?')
    .get(bookId, index) as { title: string; content: string; length: number } | undefined
  return row ?? null
}

export function getChapterCount(bookId: string): number {
  const row = getDb()
    .prepare('SELECT COUNT(*) AS n FROM chapters WHERE book_id = ?')
    .get(bookId) as { n: number }
  return row?.n ?? 0
}

export interface StoredTocEntry extends TocInput {
  index: number
}

export function getStoredToc(bookId: string): StoredTocEntry[] {
  const rows = getDb()
    .prepare(
      `SELECT idx, title, level, chapter_index, char_offset
       FROM toc_entries WHERE book_id = ? ORDER BY idx ASC`
    )
    .all(bookId) as {
    idx: number
    title: string
    level: number
    chapter_index: number | null
    char_offset: number
  }[]
  return rows.map((row) => ({
    index: row.idx,
    title: row.title,
    level: row.level,
    chapterIndex: row.chapter_index,
    charOffset: row.char_offset
  }))
}

/* ------------------------------ projects ------------------------------ */

const PROJECT_SELECT = `
  SELECT p.id, p.name, p.sort_order, p.created_at, p.updated_at,
         (SELECT COUNT(*) FROM conversations c WHERE c.project_id = p.id AND c.archived = 0) AS conversation_count
  FROM projects p
`

export function listProjects(): Project[] {
  const rows = getDb()
    .prepare(`${PROJECT_SELECT} ORDER BY p.sort_order ASC, p.created_at ASC`)
    .all() as ProjectRow[]
  return rows.map(mapProject)
}

export function getProject(id: string): Project | null {
  const row = getDb().prepare(`${PROJECT_SELECT} WHERE p.id = ?`).get(id) as ProjectRow | undefined
  return row ? mapProject(row) : null
}

export function createProject(name: string): Project {
  const db = getDb()
  const value = name.trim()
  if (!value) throw new Error('项目名称不能为空')
  const id = randomUUID()
  const now = Date.now()
  const next = db.prepare('SELECT COALESCE(MAX(sort_order), -1) + 1 AS n FROM projects').get() as {
    n: number
  }
  db.prepare(
    `INSERT INTO projects (id, name, sort_order, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?)`
  ).run(id, value.slice(0, 80), next.n, now, now)
  const project = getProject(id)
  if (!project) throw new Error('项目创建失败')
  return project
}

export function renameProject(id: string, name: string): Project {
  const value = name.trim()
  if (!value) throw new Error('项目名称不能为空')
  getDb()
    .prepare('UPDATE projects SET name = ?, updated_at = ? WHERE id = ?')
    .run(value.slice(0, 80), Date.now(), id)
  const project = getProject(id)
  if (!project) throw new Error('项目不存在')
  return project
}

export function deleteProject(id: string): void {
  const db = getDb()
  const tx = db.transaction(() => {
    db.prepare('UPDATE conversations SET project_id = NULL WHERE project_id = ?').run(id)
    db.prepare('DELETE FROM projects WHERE id = ?').run(id)
  })
  tx()
}

export function moveProject(id: string, delta: number): Project[] {
  const db = getDb()
  const current = db.prepare('SELECT id, sort_order FROM projects WHERE id = ?').get(id) as
    | { id: string; sort_order: number }
    | undefined
  if (!current) return listProjects()
  const neighbor =
    delta < 0
      ? (db
          .prepare(
            'SELECT id, sort_order FROM projects WHERE sort_order < ? ORDER BY sort_order DESC LIMIT 1'
          )
          .get(current.sort_order) as { id: string; sort_order: number } | undefined)
      : (db
          .prepare(
            'SELECT id, sort_order FROM projects WHERE sort_order > ? ORDER BY sort_order ASC LIMIT 1'
          )
          .get(current.sort_order) as { id: string; sort_order: number } | undefined)
  if (!neighbor) return listProjects()
  const tx = db.transaction(() => {
    db.prepare('UPDATE projects SET sort_order = ? WHERE id = ?').run(
      neighbor.sort_order,
      current.id
    )
    db.prepare('UPDATE projects SET sort_order = ? WHERE id = ?').run(
      current.sort_order,
      neighbor.id
    )
  })
  tx()
  return listProjects()
}

/* --------------------------- conversations --------------------------- */

export function listConversations(): Conversation[] {
  const rows = getDb()
    .prepare(`${CONVERSATION_SELECT} ORDER BY cv.updated_at DESC`)
    .all() as ConversationRow[]
  return rows.map(mapConversation)
}

export function listConversationsByBook(bookId: string): Conversation[] {
  const rows = getDb()
    .prepare(`${CONVERSATION_SELECT} WHERE cv.book_id = ? ORDER BY cv.updated_at DESC`)
    .all(bookId) as ConversationRow[]
  return rows.map(mapConversation)
}

export function getConversation(id: string): Conversation {
  const row = getDb()
    .prepare(`${CONVERSATION_SELECT} WHERE cv.id = ?`)
    .get(id) as ConversationRow | undefined
  if (!row) throw new Error('会话不存在或已被删除')
  return mapConversation(row)
}

function initialChapterIndex(bookId: string, format: BookFormat): number {
  const rows = getDb()
    .prepare('SELECT idx, title, length FROM chapters WHERE book_id = ? ORDER BY idx ASC')
    .all(bookId) as { idx: number; title: string; length: number }[]
  const skipTocPages = format !== 'txt'
  const found = rows.find(
    (row) => row.length > 0 && !(skipTocPages && isTocPageTitle(row.title))
  )
  return found ? found.idx : 0
}

export function createConversation(
  bookId: string,
  title: string,
  projectId: string | null = null
): Conversation {
  const db = getDb()
  const book = db.prepare('SELECT format FROM books WHERE id = ?').get(bookId) as
    | { format: string }
    | undefined
  if (!book) throw new Error('书籍不存在')
  if (projectId && !getProject(projectId)) throw new Error('项目不存在')
  const id = randomUUID()
  const now = Date.now()
  const chapterIndex = initialChapterIndex(bookId, book.format as BookFormat)
  db.prepare(
    `INSERT INTO conversations (id, book_id, title, chapter_index, char_offset, created_at, updated_at, project_id)
     VALUES (?, ?, ?, ?, 0, ?, ?, ?)`
  ).run(id, bookId, title, chapterIndex, now, now, projectId)
  return getConversation(id)
}

export function renameConversation(id: string, title: string): Conversation {
  getDb()
    .prepare('UPDATE conversations SET title = ?, updated_at = ? WHERE id = ?')
    .run(title, Date.now(), id)
  return getConversation(id)
}

export function deleteConversation(id: string): void {
  getDb().prepare('DELETE FROM conversations WHERE id = ?').run(id)
}

export function setConversationPinned(id: string, pinned: boolean): Conversation {
  getDb()
    .prepare('UPDATE conversations SET pinned = ? WHERE id = ?')
    .run(pinned ? 1 : 0, id)
  return getConversation(id)
}

export function setConversationArchived(id: string, archived: boolean): Conversation {
  getDb()
    .prepare('UPDATE conversations SET archived = ? WHERE id = ?')
    .run(archived ? 1 : 0, id)
  return getConversation(id)
}

export function moveConversationToProject(id: string, projectId: string | null): Conversation {
  const conv = getConversation(id)
  const target = projectId || null
  if (conv.projectId === target) return conv
  if (target && !getProject(target)) throw new Error('项目不存在')
  getDb()
    .prepare('UPDATE conversations SET project_id = ?, updated_at = ? WHERE id = ?')
    .run(target, Date.now(), id)
  return getConversation(id)
}

export function updateConversationProgress(
  id: string,
  chapterIndex: number,
  charOffset: number
): Conversation {
  getDb()
    .prepare('UPDATE conversations SET chapter_index = ?, char_offset = ?, updated_at = ? WHERE id = ?')
    .run(chapterIndex, charOffset, Date.now(), id)
  return getConversation(id)
}

export function updatePdfProgress(id: string, progress: PdfProgress): Conversation {
  const row = getDb()
    .prepare(
      `SELECT b.page_count FROM conversations cv JOIN books b ON b.id = cv.book_id
       WHERE cv.id = ?`
    )
    .get(id) as { page_count: number } | undefined
  if (!row) throw new Error('会话不存在或已被删除')
  const pages = Math.max(1, row.page_count || 0)
  const page = Math.max(0, Math.min(Math.floor(progress.page) || 0, pages - 1))
  const offset = Math.max(0, Math.min(Number(progress.offset) || 0, 0.9999))
  const viewMode: PdfViewMode = progress.viewMode === 'single' ? 'single' : 'scroll'
  const zoom: PdfZoomMode =
    progress.zoom === 'fit-page' || progress.zoom === 'manual' ? progress.zoom : 'fit-width'
  const scale = Number.isFinite(progress.scale)
    ? Math.max(0.1, Math.min(progress.scale, 10))
    : 1
  getDb()
    .prepare(
      `UPDATE conversations SET pdf_page = ?, pdf_offset = ?, pdf_view_mode = ?, pdf_zoom = ?,
         pdf_scale = ?, pdf_invert = ?, updated_at = ? WHERE id = ?`
    )
    .run(page, offset, viewMode, zoom, scale, progress.invert ? 1 : 0, Date.now(), id)
  return getConversation(id)
}

export function updatePdfBookmarks(id: string, bookmarks: PdfBookmark[]): Conversation {
  const row = getDb()
    .prepare(
      `SELECT b.page_count, b.format FROM conversations cv JOIN books b ON b.id = cv.book_id
       WHERE cv.id = ?`
    )
    .get(id) as { page_count: number; format: string } | undefined
  if (!row) throw new Error('会话不存在或已被删除')
  if (row.format !== 'pdf') throw new Error('仅 PDF 会话支持书签')
  const sanitized = mapPdfBookmarks(JSON.stringify(bookmarks), Math.max(1, row.page_count || 0))
  getDb()
    .prepare('UPDATE conversations SET pdf_bookmarks = ?, updated_at = ? WHERE id = ?')
    .run(JSON.stringify(sanitized), Date.now(), id)
  return getConversation(id)
}

export function clearConversationMessages(id: string): void {
  const db = getDb()
  const tx = db.transaction(() => {
    db.prepare('DELETE FROM messages WHERE conversation_id = ?').run(id)
    db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(Date.now(), id)
  })
  tx()
}

export function resetConversation(id: string): Conversation {
  const db = getDb()
  const conv = getConversation(id)
  const now = Date.now()
  const chapterIndex = initialChapterIndex(conv.bookId, conv.bookFormat)
  const tx = db.transaction(() => {
    db.prepare('DELETE FROM messages WHERE conversation_id = ?').run(id)
    db.prepare(
      `UPDATE conversations SET chapter_index = ?, char_offset = 0, pdf_page = 0, pdf_offset = 0,
         updated_at = ? WHERE id = ?`
    ).run(chapterIndex, now, id)
  })
  tx()
  return getConversation(id)
}

export function jumpConversationToChapter(id: string, chapterIndex: number): Conversation {
  const db = getDb()
  const now = Date.now()
  const tx = db.transaction(() => {
    db.prepare('DELETE FROM messages WHERE conversation_id = ?').run(id)
    db.prepare(
      'UPDATE conversations SET chapter_index = ?, char_offset = 0, updated_at = ? WHERE id = ?'
    ).run(chapterIndex, now, id)
  })
  tx()
  return getConversation(id)
}

export function jumpConversationKeepHistory(
  conversationId: string,
  chapterIndex: number,
  charOffset: number,
  message: string
): { message: ChatMessage; conversation: Conversation } {
  const db = getDb()
  const conv = db
    .prepare('SELECT book_id, chapter_index, char_offset FROM conversations WHERE id = ?')
    .get(conversationId) as
    | { book_id: string; chapter_index: number; char_offset: number }
    | undefined
  if (!conv) throw new Error('会话不存在或已被删除')
  const chapter = getChapter(conv.book_id, chapterIndex)
  if (!chapter) throw new Error('目标章节不存在')
  const offset = Math.max(0, Math.min(charOffset, chapter.content.length))
  const id = randomUUID()
  const turnId = randomUUID()
  const now = Date.now()
  const tx = db.transaction(() => {
    db.prepare(
      `INSERT INTO messages (id, conversation_id, role, content, status, turn_id,
         turn_start_chapter, turn_start_offset, created_at)
       VALUES (?, ?, 'user', ?, 'complete', ?, ?, ?, ?)`
    ).run(
      id,
      conversationId,
      message,
      turnId,
      conv.chapter_index,
      conv.char_offset,
      now
    )
    db.prepare(
      'UPDATE conversations SET chapter_index = ?, char_offset = ?, updated_at = ? WHERE id = ?'
    ).run(chapterIndex, offset, now, conversationId)
  })
  tx()
  const row = db.prepare(`${MESSAGE_SELECT} WHERE id = ?`).get(id) as MessageRow
  return { message: mapMessage(row), conversation: getConversation(conversationId) }
}

export function countConversationsByBook(bookId: string): number {
  const row = getDb()
    .prepare('SELECT COUNT(*) AS n FROM conversations WHERE book_id = ?')
    .get(bookId) as { n: number }
  return row?.n ?? 0
}

export function getLatestConversationForBook(bookId: string): Conversation | null {
  const row = getDb()
    .prepare(`${CONVERSATION_SELECT} WHERE cv.book_id = ? ORDER BY cv.updated_at DESC LIMIT 1`)
    .get(bookId) as ConversationRow | undefined
  return row ? mapConversation(row) : null
}

/* ------------------------------ messages ------------------------------ */

const MESSAGE_SELECT = `
  SELECT rowid AS seq, id, conversation_id, role, content, chapter_title,
         chapter_index, start_offset, end_offset, status, turn_id,
         turn_start_chapter, turn_start_offset, created_at
  FROM messages
`

/* 历史只保留数据库中现有的消息（写入时即按保留轮数整理），不再无限分页。 */
export function getHistory(
  conversationId: string,
  _beforeSeq: number | null,
  _limit: number
): HistoryPage {
  const rows = getDb()
    .prepare(`${MESSAGE_SELECT} WHERE conversation_id = ? ORDER BY rowid ASC`)
    .all(conversationId) as MessageRow[]
  return { messages: rows.map(mapMessage), hasMore: false }
}

function turnHasAssistant(conversationId: string, turnId: string): boolean {
  const row = getDb()
    .prepare(
      `SELECT COUNT(*) AS n FROM messages
       WHERE conversation_id = ? AND turn_id = ? AND role = 'assistant'`
    )
    .get(conversationId, turnId) as { n: number }
  return (row?.n ?? 0) > 0
}

/* 删除超出保留轮数的完整对话，只整理消息，不改变阅读位置。 */
export function trimConversation(conversationId: string, retention: number): string[] {
  const db = getDb()
  const keep = Math.max(1, retention)
  const kept = db
    .prepare(
      `SELECT turn_id, MIN(rowid) AS first_seq
       FROM messages
       WHERE conversation_id = ? AND turn_id IS NOT NULL AND role = 'assistant'
       GROUP BY turn_id ORDER BY first_seq DESC LIMIT ?`
    )
    .all(conversationId, keep) as { turn_id: string; first_seq: number }[]
  if (kept.length < keep) return []
  const keepIds = new Set(kept.map((item) => item.turn_id))
  const allTurns = db
    .prepare(
      `SELECT DISTINCT turn_id FROM messages
       WHERE conversation_id = ? AND turn_id IS NOT NULL`
    )
    .all(conversationId) as { turn_id: string }[]
  const stale = allTurns
    .map((item) => item.turn_id)
    .filter((turnId) => !keepIds.has(turnId) && turnHasAssistant(conversationId, turnId))
  if (stale.length === 0) return []
  const selectIds = db.prepare(
    'SELECT id FROM messages WHERE conversation_id = ? AND turn_id = ? ORDER BY rowid ASC'
  )
  const remove = db.prepare('DELETE FROM messages WHERE conversation_id = ? AND turn_id = ?')
  const removed: string[] = []
  for (const turnId of stale) {
    const ids = selectIds.all(conversationId, turnId) as { id: string }[]
    for (const row of ids) removed.push(row.id)
    remove.run(conversationId, turnId)
  }
  return removed
}

export function enforceHistoryRetentionAll(retention?: number): string[] {
  const db = getDb()
  const cap = retention ?? readSettings().historyRetentionTurns
  const conversations = db.prepare('SELECT id FROM conversations').all() as { id: string }[]
  const removed: string[] = []
  const tx = db.transaction(() => {
    for (const conv of conversations) {
      removed.push(...trimConversation(conv.id, cap))
    }
  })
  tx()
  return removed
}

export function isHistoryMigrationPending(): boolean {
  return getMeta('history_migration') === 'pending'
}

export function markHistoryMigrationDone(): void {
  setMeta('history_migration', 'done')
}

export function addUserMessage(conversationId: string, content: string): ChatMessage {
  const db = getDb()
  const conv = db
    .prepare('SELECT chapter_index, char_offset FROM conversations WHERE id = ?')
    .get(conversationId) as { chapter_index: number; char_offset: number } | undefined
  if (!conv) throw new Error('会话不存在或已被删除')
  const id = randomUUID()
  const turnId = randomUUID()
  const now = Date.now()
  db.prepare(
    `INSERT INTO messages (id, conversation_id, role, content, status, turn_id,
       turn_start_chapter, turn_start_offset, created_at)
     VALUES (?, ?, 'user', ?, 'complete', ?, ?, ?, ?)`
  ).run(id, conversationId, content, turnId, conv.chapter_index, conv.char_offset, now)
  db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(now, conversationId)
  const row = db.prepare(`${MESSAGE_SELECT} WHERE id = ?`).get(id) as MessageRow
  return mapMessage(row)
}

export interface AssistantMessageInput {
  conversationId: string
  turnId: string
  content: string
  chapterTitle: string | null
  chapterIndex: number
  startOffset: number
  endOffset: number
  status: MessageStatus
}

export function insertAssistantAndAdvance(input: AssistantMessageInput): {
  message: ChatMessage
  conversation: Conversation
  removedMessageIds: string[]
} {
  const db = getDb()
  const turn = db
    .prepare(
      `SELECT turn_start_chapter, turn_start_offset FROM messages
       WHERE conversation_id = ? AND turn_id = ? AND role = 'user'
       ORDER BY rowid ASC LIMIT 1`
    )
    .get(input.conversationId, input.turnId) as
    | { turn_start_chapter: number | null; turn_start_offset: number | null }
    | undefined
  if (!turn) throw new Error('本轮对话已失效，无法保存')
  const id = randomUUID()
  const now = Date.now()
  const retention = readSettings().historyRetentionTurns
  const removedMessageIds: string[] = []
  const tx = db.transaction(() => {
    db.prepare(
      `INSERT INTO messages (id, conversation_id, role, content, chapter_title, chapter_index,
        start_offset, end_offset, status, turn_id, turn_start_chapter, turn_start_offset, created_at)
       VALUES (?, ?, 'assistant', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      input.conversationId,
      input.content,
      input.chapterTitle,
      input.chapterIndex,
      input.startOffset,
      input.endOffset,
      input.status,
      input.turnId,
      turn.turn_start_chapter,
      turn.turn_start_offset,
      now
    )
    db.prepare(
      'UPDATE conversations SET chapter_index = ?, char_offset = ?, updated_at = ? WHERE id = ?'
    ).run(input.chapterIndex, input.endOffset, now, input.conversationId)
    removedMessageIds.push(...trimConversation(input.conversationId, retention))
  })
  tx()
  const row = db.prepare(`${MESSAGE_SELECT} WHERE id = ?`).get(id) as MessageRow
  return {
    message: mapMessage(row),
    conversation: getConversation(input.conversationId),
    removedMessageIds
  }
}

export function undoLastAssistant(conversationId: string, messageId: string): UndoResult {
  const db = getDb()
  const latest = db
    .prepare(
      `SELECT rowid AS seq, id, role, turn_id FROM messages
       WHERE conversation_id = ? ORDER BY rowid DESC LIMIT 1`
    )
    .get(conversationId) as
    | { seq: number; id: string; role: string; turn_id: string | null }
    | undefined
  if (!latest) throw new Error('没有可撤回的消息')
  if (latest.id !== messageId) throw new Error('只能撤回最近一轮对话')
  if (latest.role !== 'assistant') throw new Error('只能撤回助手回复')

  const row = db.prepare(`${MESSAGE_SELECT} WHERE id = ?`).get(messageId) as MessageRow

  if (!latest.turn_id) {
    if (row.chapter_index == null || row.start_offset == null) {
      throw new Error('该消息缺少阅读位置，无法撤回')
    }
    const tx = db.transaction(() => {
      db.prepare('DELETE FROM messages WHERE id = ?').run(messageId)
      db.prepare(
        'UPDATE conversations SET chapter_index = ?, char_offset = ?, updated_at = ? WHERE id = ?'
      ).run(row.chapter_index, row.start_offset, Date.now(), conversationId)
    })
    tx()
    return {
      message: mapMessage(row),
      conversation: getConversation(conversationId),
      removedMessageIds: [messageId]
    }
  }

  const turnRows = db
    .prepare(
      `${MESSAGE_SELECT} WHERE conversation_id = ? AND turn_id = ? ORDER BY rowid ASC`
    )
    .all(conversationId, latest.turn_id) as MessageRow[]
  const anchor = turnRows[0]
  if (!anchor || anchor.turn_start_chapter == null || anchor.turn_start_offset == null) {
    throw new Error('这一轮已被整理，无法撤回')
  }
  const removedMessageIds = turnRows.map((item) => item.id)
  const tx = db.transaction(() => {
    db.prepare('DELETE FROM messages WHERE conversation_id = ? AND turn_id = ?').run(
      conversationId,
      latest.turn_id
    )
    db.prepare(
      'UPDATE conversations SET chapter_index = ?, char_offset = ?, updated_at = ? WHERE id = ?'
    ).run(anchor.turn_start_chapter, anchor.turn_start_offset, Date.now(), conversationId)
  })
  tx()
  return {
    message: mapMessage(row),
    conversation: getConversation(conversationId),
    removedMessageIds
  }
}

export function removeTurn(conversationId: string, turnId: string): RemoveTurnResult {
  const db = getDb()
  const rows = db
    .prepare(`${MESSAGE_SELECT} WHERE conversation_id = ? AND turn_id = ? ORDER BY rowid ASC`)
    .all(conversationId, turnId) as MessageRow[]
  if (rows.length === 0) return { removedMessageIds: [] }
  const latest = db
    .prepare('SELECT turn_id FROM messages WHERE conversation_id = ? ORDER BY rowid DESC LIMIT 1')
    .get(conversationId) as { turn_id: string | null } | undefined
  const isLatest = latest?.turn_id === turnId
  const anchor = rows[0]
  const tx = db.transaction(() => {
    db.prepare('DELETE FROM messages WHERE conversation_id = ? AND turn_id = ?').run(
      conversationId,
      turnId
    )
    if (
      isLatest &&
      anchor?.turn_start_chapter != null &&
      anchor?.turn_start_offset != null
    ) {
      db.prepare(
        'UPDATE conversations SET chapter_index = ?, char_offset = ?, updated_at = ? WHERE id = ?'
      ).run(anchor.turn_start_chapter, anchor.turn_start_offset, Date.now(), conversationId)
    }
  })
  tx()
  return { removedMessageIds: rows.map((item) => item.id) }
}

export function getRegenerateRange(messageId: string): RegenerateRange {
  const db = getDb()
  const row = db
    .prepare(
      `SELECT id, conversation_id, role, chapter_title, chapter_index, start_offset, end_offset
       FROM messages WHERE id = ?`
    )
    .get(messageId) as
    | {
        id: string
        conversation_id: string
        role: string
        chapter_title: string | null
        chapter_index: number | null
        start_offset: number | null
        end_offset: number | null
      }
    | undefined
  if (!row) throw new Error('消息不存在')
  if (row.role !== 'assistant') throw new Error('只能重新输出助手回复')
  if (row.chapter_index == null || row.start_offset == null || row.end_offset == null) {
    throw new Error('该消息缺少原文范围')
  }
  const conversation = getConversation(row.conversation_id)
  const chapter = getChapter(conversation.bookId, row.chapter_index)
  if (!chapter) throw new Error('原文章节不存在')
  if (row.end_offset > chapter.content.length || row.start_offset > row.end_offset) {
    throw new Error('原文范围异常')
  }
  const text = chapter.content.slice(row.start_offset, row.end_offset)
  if (!text) throw new Error('原文范围为空')
  return {
    messageId,
    chapterIndex: row.chapter_index,
    startOffset: row.start_offset,
    endOffset: row.end_offset,
    text,
    chapterTitle: row.chapter_title,
    firstInChapter: row.start_offset === 0
  }
}

/* ------------------------------ settings ------------------------------ */

function normalizeRetention(value: unknown): number {
  const num = Number(value)
  return (HISTORY_RETENTION_OPTIONS as readonly number[]).includes(num)
    ? num
    : DEFAULT_HISTORY_RETENTION
}

function normalizeBackupRetention(value: unknown): number {
  const num = Math.round(Number(value))
  if (!Number.isFinite(num)) return DEFAULT_BACKUP_RETENTION
  return Math.max(1, Math.min(100, num))
}

export function readSettings(): Settings {
  const row = getDb().prepare(`SELECT value FROM settings WHERE key = 'app'`).get() as
    | { value: string }
    | undefined
  if (!row) return { ...DEFAULT_SETTINGS }
  try {
    const parsed = JSON.parse(row.value) as Partial<Settings>
    const storedVersion = typeof parsed.settingsVersion === 'number' ? parsed.settingsVersion : 1
    const next: Settings = {
      ...DEFAULT_SETTINGS,
      ...parsed,
      settingsVersion: SETTINGS_VERSION,
      appDisplayName: normalizeAppDisplayName(parsed.appDisplayName),
      historyRetentionTurns: normalizeRetention(parsed.historyRetentionTurns),
      backupRetention: normalizeBackupRetention(parsed.backupRetention)
    }
    // 旧版本默认固定为“标准”，升级后迁移到“自动适应”；显式选择过的档位保持不变
    if (storedVersion < 2 && (!parsed.contentWidth || parsed.contentWidth === 'standard')) {
      next.contentWidth = 'auto'
    }
    return next
  } catch {
    return { ...DEFAULT_SETTINGS }
  }
}

export function writeSettings(patch: Partial<Settings>): Settings {
  const previous = readSettings()
  const next = { ...previous, ...patch }
  next.historyRetentionTurns = normalizeRetention(next.historyRetentionTurns)
  next.backupRetention = normalizeBackupRetention(next.backupRetention)
  const db = getDb()
  const shrink =
    patch.historyRetentionTurns !== undefined &&
    next.historyRetentionTurns < previous.historyRetentionTurns
  const tx = db.transaction(() => {
    db.prepare(
      `INSERT INTO settings (key, value) VALUES ('app', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`
    ).run(JSON.stringify(next))
    if (shrink) enforceHistoryRetentionAll(next.historyRetentionTurns)
  })
  tx()
  return next
}
