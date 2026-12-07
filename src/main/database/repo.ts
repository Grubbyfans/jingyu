import { randomUUID } from 'crypto'
import type {
  Book,
  BookFormat,
  ChapterMeta,
  ChatMessage,
  Conversation,
  HistoryPage,
  MessageStatus,
  Project,
  RegenerateRange,
  Settings,
  UndoResult
} from '@shared/types'
import { DEFAULT_SETTINGS, normalizeAppDisplayName } from '@shared/constants'
import { getDb } from './db'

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
  total_chapters: number
  total_chars: number
  before_chars: number
  current_len: number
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
  created_at: number
}

const BOOK_COLUMNS = `
  b.id, b.title, b.author, b.format, b.file_path, b.file_hash, b.encoding,
  b.original_filename, b.file_size, b.imported_at,
  (SELECT COUNT(*) FROM chapters c WHERE c.book_id = b.id) AS chapter_count,
  (SELECT COALESCE(SUM(length), 0) FROM chapters c WHERE c.book_id = b.id) AS total_chars
`

const CONVERSATION_SELECT = `
  SELECT cv.id, cv.book_id, cv.title, cv.chapter_index, cv.char_offset,
         cv.created_at, cv.updated_at, cv.pinned, cv.project_id, cv.archived, cv.sort_order,
         b.title AS book_title, b.format AS book_format,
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
    totalChars: row.total_chars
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

function mapConversation(row: ConversationRow): Conversation {
  const total = row.total_chars || 0
  const current = Math.min(row.char_offset || 0, row.current_len || 0)
  const progress = total > 0 ? Math.max(0, Math.min(1, (row.before_chars + current) / total)) : 0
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
    bookFormat: row.book_format as BookFormat,
    totalChapters: row.total_chapters,
    totalChars: total,
    progress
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
  },
  chapters: ChapterInput[]
): Book {
  const db = getDb()
  const id = randomUUID()
  const now = Date.now()
  const insertBook = db.prepare(
    `INSERT INTO books (id, title, author, format, file_path, file_hash, encoding, original_filename, file_size, imported_at)
     VALUES (@id, @title, @author, @format, @filePath, @fileHash, @encoding, @originalFilename, @fileSize, @importedAt)`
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
      importedAt: now
    })
    chapters.forEach((chapter, index) => {
      insertChapter.run(id, index, chapter.title, chapter.content, chapter.content.length)
    })
  })
  tx()
  const book = getBook(id)
  if (!book) throw new Error('书籍保存失败')
  return book
}

export function updateBookEncoding(id: string, encoding: string | null): void {
  getDb().prepare('UPDATE books SET encoding = ? WHERE id = ?').run(encoding, id)
}

export function replaceChapters(bookId: string, chapters: ChapterInput[]): number {
  const db = getDb()
  const conversations = db
    .prepare('SELECT id FROM conversations WHERE book_id = ?')
    .all(bookId) as { id: string }[]
  const deleteChapters = db.prepare('DELETE FROM chapters WHERE book_id = ?')
  const insertChapter = db.prepare(
    'INSERT INTO chapters (book_id, idx, title, content, length) VALUES (?, ?, ?, ?, ?)'
  )
  const clearMessages = db.prepare('DELETE FROM messages WHERE conversation_id = ?')
  const resetPos = db.prepare(
    'UPDATE conversations SET chapter_index = 0, char_offset = 0, updated_at = ? WHERE id = ?'
  )
  const tx = db.transaction(() => {
    deleteChapters.run(bookId)
    chapters.forEach((chapter, index) => {
      insertChapter.run(bookId, index, chapter.title, chapter.content, chapter.content.length)
    })
    const now = Date.now()
    for (const conv of conversations) {
      clearMessages.run(conv.id)
      resetPos.run(now, conv.id)
    }
  })
  tx()
  return conversations.length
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

export function getConversation(id: string): Conversation {
  const row = getDb()
    .prepare(`${CONVERSATION_SELECT} WHERE cv.id = ?`)
    .get(id) as ConversationRow | undefined
  if (!row) throw new Error('会话不存在或已被删除')
  return mapConversation(row)
}

export function createConversation(bookId: string, title: string): Conversation {
  const db = getDb()
  const id = randomUUID()
  const now = Date.now()
  db.prepare(
    `INSERT INTO conversations (id, book_id, title, chapter_index, char_offset, created_at, updated_at)
     VALUES (?, ?, ?, 0, 0, ?, ?)`
  ).run(id, bookId, title, now, now)
  return getConversation(id)
}

export function renameConversation(id: string, title: string): Conversation {
  getDb()
    .prepare('UPDATE conversations SET title = ?, updated_at = ? WHERE id = ?')
    .run(title, Date.now(), id)
  return getConversation(id)
}

export function touchConversation(id: string): void {
  getDb().prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(Date.now(), id)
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
  if (projectId && !getProject(projectId)) throw new Error('项目不存在')
  getDb()
    .prepare('UPDATE conversations SET project_id = ?, archived = 0 WHERE id = ?')
    .run(projectId, id)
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
  const now = Date.now()
  const tx = db.transaction(() => {
    db.prepare('DELETE FROM messages WHERE conversation_id = ?').run(id)
    db.prepare(
      'UPDATE conversations SET chapter_index = 0, char_offset = 0, updated_at = ? WHERE id = ?'
    ).run(now, id)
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
         chapter_index, start_offset, end_offset, status, created_at
  FROM messages
`

export function getHistory(
  conversationId: string,
  beforeSeq: number | null,
  limit: number
): HistoryPage {
  const db = getDb()
  const cap = Math.max(1, Math.min(limit, 200))
  const rows = (
    beforeSeq == null
      ? db
          .prepare(`${MESSAGE_SELECT} WHERE conversation_id = ? ORDER BY rowid DESC LIMIT ?`)
          .all(conversationId, cap + 1)
      : db
          .prepare(
            `${MESSAGE_SELECT} WHERE conversation_id = ? AND rowid < ? ORDER BY rowid DESC LIMIT ?`
          )
          .all(conversationId, beforeSeq, cap + 1)
  ) as MessageRow[]
  const hasMore = rows.length > cap
  const page = hasMore ? rows.slice(0, cap) : rows
  page.reverse()
  return { messages: page.map(mapMessage), hasMore }
}

export function addUserMessage(conversationId: string, content: string): ChatMessage {
  const db = getDb()
  const id = randomUUID()
  const now = Date.now()
  db.prepare(
    `INSERT INTO messages (id, conversation_id, role, content, status, created_at)
     VALUES (?, ?, 'user', ?, 'complete', ?)`
  ).run(id, conversationId, content, now)
  db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(now, conversationId)
  const row = db.prepare(`${MESSAGE_SELECT} WHERE id = ?`).get(id) as MessageRow
  return mapMessage(row)
}

export interface AssistantMessageInput {
  conversationId: string
  content: string
  chapterTitle: string | null
  chapterIndex: number
  startOffset: number
  endOffset: number
  status: MessageStatus
}

export function insertAssistantAndAdvance(
  input: AssistantMessageInput
): { message: ChatMessage; conversation: Conversation } {
  const db = getDb()
  const id = randomUUID()
  const now = Date.now()
  const tx = db.transaction(() => {
    db.prepare(
      `INSERT INTO messages (id, conversation_id, role, content, chapter_title, chapter_index,
        start_offset, end_offset, status, created_at)
       VALUES (?, ?, 'assistant', ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      input.conversationId,
      input.content,
      input.chapterTitle,
      input.chapterIndex,
      input.startOffset,
      input.endOffset,
      input.status,
      now
    )
    db.prepare(
      'UPDATE conversations SET chapter_index = ?, char_offset = ?, updated_at = ? WHERE id = ?'
    ).run(input.chapterIndex, input.endOffset, now, input.conversationId)
  })
  tx()
  const row = db.prepare(`${MESSAGE_SELECT} WHERE id = ?`).get(id) as MessageRow
  return { message: mapMessage(row), conversation: getConversation(input.conversationId) }
}

export function undoLastAssistant(conversationId: string, messageId: string): UndoResult {
  const db = getDb()
  const latest = db
    .prepare(
      'SELECT rowid AS seq, id, role, chapter_index, start_offset FROM messages WHERE conversation_id = ? ORDER BY rowid DESC LIMIT 1'
    )
    .get(conversationId) as
    | {
        seq: number
        id: string
        role: string
        chapter_index: number | null
        start_offset: number | null
      }
    | undefined
  if (!latest) throw new Error('没有可撤回的消息')
  if (latest.id !== messageId) throw new Error('只能撤回最近一条回复')
  if (latest.role !== 'assistant') throw new Error('只能撤回助手回复')
  if (latest.chapter_index == null || latest.start_offset == null) {
    throw new Error('该消息缺少阅读位置，无法撤回')
  }
  const row = db.prepare(`${MESSAGE_SELECT} WHERE id = ?`).get(messageId) as MessageRow
  const tx = db.transaction(() => {
    db.prepare('DELETE FROM messages WHERE id = ?').run(messageId)
    db.prepare(
      'UPDATE conversations SET chapter_index = ?, char_offset = ?, updated_at = ? WHERE id = ?'
    ).run(latest.chapter_index, latest.start_offset, Date.now(), conversationId)
  })
  tx()
  return { message: mapMessage(row), conversation: getConversation(conversationId) }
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

export function readSettings(): Settings {
  const row = getDb().prepare(`SELECT value FROM settings WHERE key = 'app'`).get() as
    | { value: string }
    | undefined
  if (!row) return { ...DEFAULT_SETTINGS }
  try {
    const parsed = JSON.parse(row.value) as Partial<Settings>
    return {
      ...DEFAULT_SETTINGS,
      ...parsed,
      appDisplayName: normalizeAppDisplayName(parsed.appDisplayName)
    }
  } catch {
    return { ...DEFAULT_SETTINGS }
  }
}

export function writeSettings(patch: Partial<Settings>): Settings {
  const next = { ...readSettings(), ...patch }
  getDb()
    .prepare(
      `INSERT INTO settings (key, value) VALUES ('app', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`
    )
    .run(JSON.stringify(next))
  return next
}
