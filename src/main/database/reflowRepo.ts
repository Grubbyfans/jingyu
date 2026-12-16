import { getDb } from './db'
import type {
  ReflowChapterMeta,
  ReflowJob,
  ReflowJobStatus,
  ReflowPagePlan,
  ReflowPageRecord,
  ReadingMode
} from '@shared/types'

interface PageRow {
  book_id: string
  page: number
  source: string
  text: string
  lines: string
  images: string
  confidence: number | null
  low_conf: number
  error: string | null
  engine: string
  processed_at: number
}

interface PlanRow {
  book_id: string
  page: number
  needs_ocr: number
  text_chars: number
  has_images: number
  detected_at: number
}

interface JobRow {
  id: string
  book_id: string
  status: string
  range_start: number
  range_end: number
  cursor: number
  total: number
  processed: number
  ocr_pages: number
  failed_pages: number
  low_conf_pages: number
  error: string | null
  version: string | null
  created_at: number
  updated_at: number
}

interface ArtifactRow {
  book_id: string
  version: string
  status: string
  dir: string
  pages: number
  chapters: number
  chars: number
  bytes: number
  ocr_pages: number
  text_pages: number
  failed_pages: number
  low_conf_pages: number
  range_start: number
  range_end: number
  source_size: number
  source_mtime: number
  manifest: string
  active: number
  created_at: number
}

interface ChapterRow {
  book_id: string
  version: string
  idx: number
  title: string
  start_page: number
  end_page: number
  chars: number
  content: string
}

export interface ReflowArtifact {
  bookId: string
  version: string
  status: string
  dir: string
  pages: number
  chapters: number
  chars: number
  bytes: number
  ocrPages: number
  textPages: number
  failedPages: number
  lowConfPages: number
  rangeStart: number
  rangeEnd: number
  sourceSize: number
  sourceMtime: number
  manifest: Record<string, unknown>
  active: boolean
  createdAt: number
}

function parseJson<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

export function mapPage(row: PageRow): ReflowPageRecord {
  return {
    page: row.page,
    source: row.source === 'ocr' ? 'ocr' : row.source === 'failed' ? 'failed' : 'text',
    text: row.text,
    lines: parseJson(row.lines, []),
    images: parseJson(row.images, []),
    confidence: row.confidence,
    lowConfidence: row.low_conf === 1,
    error: row.error,
    engine: row.engine
  }
}

function mapJob(row: JobRow): ReflowJob {
  return {
    id: row.id,
    bookId: row.book_id,
    status: row.status as ReflowJobStatus,
    rangeStart: row.range_start,
    rangeEnd: row.range_end,
    cursor: row.cursor,
    total: row.total,
    processed: row.processed,
    ocrPages: row.ocr_pages,
    failedPages: row.failed_pages,
    lowConfPages: row.low_conf_pages,
    error: row.error,
    version: row.version,
    targetPages: null,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
}

function mapArtifact(row: ArtifactRow): ReflowArtifact {
  return {
    bookId: row.book_id,
    version: row.version,
    status: row.status,
    dir: row.dir,
    pages: row.pages,
    chapters: row.chapters,
    chars: row.chars,
    bytes: row.bytes,
    ocrPages: row.ocr_pages,
    textPages: row.text_pages,
    failedPages: row.failed_pages,
    lowConfPages: row.low_conf_pages,
    rangeStart: row.range_start,
    rangeEnd: row.range_end,
    sourceSize: row.source_size,
    sourceMtime: row.source_mtime,
    manifest: parseJson<Record<string, unknown>>(row.manifest, {}),
    active: row.active === 1,
    createdAt: row.created_at
  }
}

/* ------------------------------ pages ------------------------------ */

export function savePage(bookId: string, record: ReflowPageRecord): void {
  getDb()
    .prepare(
      `INSERT INTO pdf_text_pages
         (book_id, page, source, text, lines, images, confidence, low_conf, error, engine, processed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(book_id, page) DO UPDATE SET
         source = excluded.source,
         text = excluded.text,
         lines = excluded.lines,
         images = excluded.images,
         confidence = excluded.confidence,
         low_conf = excluded.low_conf,
         error = excluded.error,
         engine = excluded.engine,
         processed_at = excluded.processed_at`
    )
    .run(
      bookId,
      record.page,
      record.source,
      record.text,
      JSON.stringify(record.lines ?? []),
      JSON.stringify(record.images ?? []),
      record.confidence,
      record.lowConfidence ? 1 : 0,
      record.error,
      record.engine,
      Date.now()
    )
}

export function getPage(bookId: string, page: number): ReflowPageRecord | null {
  const row = getDb()
    .prepare('SELECT * FROM pdf_text_pages WHERE book_id = ? AND page = ?')
    .get(bookId, page) as PageRow | undefined
  return row ? mapPage(row) : null
}

export function listPages(bookId: string, start: number, end: number): ReflowPageRecord[] {
  const rows = getDb()
    .prepare(
      `SELECT * FROM pdf_text_pages WHERE book_id = ? AND page >= ? AND page <= ? ORDER BY page`
    )
    .all(bookId, start, end) as PageRow[]
  return rows.map(mapPage)
}

export function countPages(bookId: string): number {
  const row = getDb()
    .prepare('SELECT COUNT(*) AS n FROM pdf_text_pages WHERE book_id = ?')
    .get(bookId) as { n: number }
  return row?.n ?? 0
}

export function pageStats(bookId: string): {
  pages: number
  ocr: number
  text: number
  failed: number
  lowConf: number
} {
  const row = getDb()
    .prepare(
      `SELECT COUNT(*) AS pages,
              SUM(CASE WHEN source = 'ocr' THEN 1 ELSE 0 END) AS ocr,
              SUM(CASE WHEN source = 'text' THEN 1 ELSE 0 END) AS text,
              SUM(CASE WHEN source = 'failed' THEN 1 ELSE 0 END) AS failed,
              SUM(CASE WHEN low_conf = 1 THEN 1 ELSE 0 END) AS low_conf
       FROM pdf_text_pages WHERE book_id = ?`
    )
    .get(bookId) as
    | { pages: number; ocr: number | null; text: number | null; failed: number | null; low_conf: number | null }
    | undefined
  return {
    pages: row?.pages ?? 0,
    ocr: row?.ocr ?? 0,
    text: row?.text ?? 0,
    failed: row?.failed ?? 0,
    lowConf: row?.low_conf ?? 0
  }
}

export function pageBytes(bookId: string): number {
  const row = getDb()
    .prepare(
      'SELECT COALESCE(SUM(LENGTH(text) + LENGTH(lines) + LENGTH(images)), 0) AS bytes FROM pdf_text_pages WHERE book_id = ?'
    )
    .get(bookId) as { bytes: number }
  return row?.bytes ?? 0
}

export function clearPages(bookId: string): void {
  const db = getDb()
  const tx = db.transaction(() => {
    db.prepare('DELETE FROM pdf_text_pages WHERE book_id = ?').run(bookId)
    db.prepare('DELETE FROM reflow_page_plan WHERE book_id = ?').run(bookId)
  })
  tx()
}

/* ------------------------------ plans ------------------------------ */

export function savePlan(bookId: string, plan: ReflowPagePlan): void {
  getDb()
    .prepare(
      `INSERT INTO reflow_page_plan (book_id, page, needs_ocr, text_chars, has_images, detected_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(book_id, page) DO UPDATE SET
         needs_ocr = excluded.needs_ocr,
         text_chars = excluded.text_chars,
         has_images = excluded.has_images,
         detected_at = excluded.detected_at`
    )
    .run(bookId, plan.page, plan.needsOcr ? 1 : 0, plan.textChars, plan.hasImages ? 1 : 0, plan.detectedAt)
}

export function getPlan(bookId: string, page: number): ReflowPagePlan | null {
  const row = getDb()
    .prepare('SELECT * FROM reflow_page_plan WHERE book_id = ? AND page = ?')
    .get(bookId, page) as PlanRow | undefined
  if (!row) return null
  return {
    page: row.page,
    needsOcr: row.needs_ocr === 1,
    textChars: row.text_chars,
    hasImages: row.has_images === 1,
    detectedAt: row.detected_at
  }
}

export function planStats(bookId: string, start: number, end: number): {
  pages: number
  ocr: number
  text: number
} {
  const row = getDb()
    .prepare(
      `SELECT COUNT(*) AS pages,
              SUM(CASE WHEN needs_ocr = 1 THEN 1 ELSE 0 END) AS ocr,
              SUM(CASE WHEN needs_ocr = 0 THEN 1 ELSE 0 END) AS text
       FROM reflow_page_plan WHERE book_id = ? AND page >= ? AND page <= ?`
    )
    .get(bookId, start, end) as
    | { pages: number; ocr: number | null; text: number | null }
    | undefined
  return { pages: row?.pages ?? 0, ocr: row?.ocr ?? 0, text: row?.text ?? 0 }
}

/* ------------------------------ jobs ------------------------------ */

export function createJob(job: ReflowJob): void {
  getDb()
    .prepare(
      `INSERT INTO reflow_jobs
        (id, book_id, status, range_start, range_end, cursor, total, processed, ocr_pages,
         failed_pages, low_conf_pages, error, version, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      job.id,
      job.bookId,
      job.status,
      job.rangeStart,
      job.rangeEnd,
      job.cursor,
      job.total,
      job.processed,
      job.ocrPages,
      job.failedPages,
      job.lowConfPages,
      job.error,
      job.version,
      job.createdAt,
      job.updatedAt
    )
}

export function updateJob(job: ReflowJob): void {
  getDb()
    .prepare(
      `UPDATE reflow_jobs SET status = ?, cursor = ?, total = ?, processed = ?, ocr_pages = ?,
         failed_pages = ?, low_conf_pages = ?, error = ?, version = ?, updated_at = ?
       WHERE id = ?`
    )
    .run(
      job.status,
      job.cursor,
      job.total,
      job.processed,
      job.ocrPages,
      job.failedPages,
      job.lowConfPages,
      job.error,
      job.version,
      Date.now(),
      job.id
    )
}

export function getJob(id: string): ReflowJob | null {
  const row = getDb().prepare('SELECT * FROM reflow_jobs WHERE id = ?').get(id) as JobRow | undefined
  return row ? mapJob(row) : null
}

export function getLatestJob(bookId: string): ReflowJob | null {
  const row = getDb()
    .prepare('SELECT * FROM reflow_jobs WHERE book_id = ? ORDER BY updated_at DESC LIMIT 1')
    .get(bookId) as JobRow | undefined
  return row ? mapJob(row) : null
}

export function listUnfinishedJobs(): ReflowJob[] {
  const rows = getDb()
    .prepare(
      "SELECT * FROM reflow_jobs WHERE status IN ('queued', 'running') ORDER BY updated_at ASC"
    )
    .all() as JobRow[]
  return rows.map(mapJob)
}

export function deleteJobs(bookId: string): void {
  getDb().prepare('DELETE FROM reflow_jobs WHERE book_id = ?').run(bookId)
}

/* --------------------------- artifacts --------------------------- */

export function insertArtifact(artifact: ReflowArtifact): void {
  getDb()
    .prepare(
      `INSERT INTO reflow_artifacts
        (book_id, version, status, dir, pages, chapters, chars, bytes, ocr_pages, text_pages,
         failed_pages, low_conf_pages, range_start, range_end, source_size, source_mtime,
         manifest, active, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(book_id, version) DO UPDATE SET
         status = excluded.status, dir = excluded.dir, pages = excluded.pages,
         chapters = excluded.chapters, chars = excluded.chars, bytes = excluded.bytes,
         ocr_pages = excluded.ocr_pages, text_pages = excluded.text_pages,
         failed_pages = excluded.failed_pages, low_conf_pages = excluded.low_conf_pages,
         range_start = excluded.range_start, range_end = excluded.range_end,
         source_size = excluded.source_size, source_mtime = excluded.source_mtime,
         manifest = excluded.manifest, active = excluded.active`
    )
    .run(
      artifact.bookId,
      artifact.version,
      artifact.status,
      artifact.dir,
      artifact.pages,
      artifact.chapters,
      artifact.chars,
      artifact.bytes,
      artifact.ocrPages,
      artifact.textPages,
      artifact.failedPages,
      artifact.lowConfPages,
      artifact.rangeStart,
      artifact.rangeEnd,
      artifact.sourceSize,
      artifact.sourceMtime,
      JSON.stringify(artifact.manifest ?? {}),
      artifact.active ? 1 : 0,
      artifact.createdAt
    )
}

export function listArtifacts(bookId: string): ReflowArtifact[] {
  const rows = getDb()
    .prepare('SELECT * FROM reflow_artifacts WHERE book_id = ? ORDER BY created_at DESC')
    .all(bookId) as ArtifactRow[]
  return rows.map(mapArtifact)
}

export function getActiveArtifact(bookId: string): ReflowArtifact | null {
  const row = getDb()
    .prepare(
      'SELECT * FROM reflow_artifacts WHERE book_id = ? AND active = 1 ORDER BY created_at DESC LIMIT 1'
    )
    .get(bookId) as ArtifactRow | undefined
  return row ? mapArtifact(row) : null
}

export function activateArtifact(bookId: string, version: string): void {
  const db = getDb()
  const tx = db.transaction(() => {
    db.prepare('UPDATE reflow_artifacts SET active = 0 WHERE book_id = ?').run(bookId)
    db.prepare('UPDATE reflow_artifacts SET active = 1 WHERE book_id = ? AND version = ?').run(
      bookId,
      version
    )
  })
  tx()
}

export function deleteArtifact(bookId: string, version: string): void {
  const db = getDb()
  const tx = db.transaction(() => {
    db.prepare('DELETE FROM reflow_artifacts WHERE book_id = ? AND version = ?').run(bookId, version)
    db.prepare('DELETE FROM reflow_chapters WHERE book_id = ? AND version = ?').run(bookId, version)
  })
  tx()
}

export function clearArtifacts(bookId: string): void {
  const db = getDb()
  const tx = db.transaction(() => {
    db.prepare('DELETE FROM reflow_artifacts WHERE book_id = ?').run(bookId)
    db.prepare('DELETE FROM reflow_chapters WHERE book_id = ?').run(bookId)
  })
  tx()
}

/* --------------------------- chapters --------------------------- */

export function saveChapters(
  bookId: string,
  version: string,
  chapters: { index: number; title: string; startPage: number; endPage: number; chars: number; content: string }[]
): void {
  const db = getDb()
  const tx = db.transaction(() => {
    db.prepare('DELETE FROM reflow_chapters WHERE book_id = ? AND version = ?').run(bookId, version)
    const stmt = db.prepare(
      `INSERT INTO reflow_chapters (book_id, version, idx, title, start_page, end_page, chars, content)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    for (const chapter of chapters) {
      stmt.run(
        bookId,
        version,
        chapter.index,
        chapter.title,
        chapter.startPage,
        chapter.endPage,
        chapter.chars,
        chapter.content
      )
    }
  })
  tx()
}

export function listChapters(bookId: string, version: string): ReflowChapterMeta[] {
  const rows = getDb()
    .prepare(
      'SELECT idx, title, start_page, end_page, chars FROM reflow_chapters WHERE book_id = ? AND version = ? ORDER BY idx'
    )
    .all(bookId, version) as ChapterRow[]
  return rows.map((row) => ({
    index: row.idx,
    title: row.title,
    startPage: row.start_page,
    endPage: row.end_page,
    chars: row.chars
  }))
}

export function getChapter(bookId: string, version: string, index: number): ChapterRow | null {
  const row = getDb()
    .prepare(
      'SELECT * FROM reflow_chapters WHERE book_id = ? AND version = ? AND idx = ?'
    )
    .get(bookId, version, index) as ChapterRow | undefined
  return row ?? null
}

export function listChapterRows(bookId: string, version: string): ChapterRow[] {
  return getDb()
    .prepare('SELECT * FROM reflow_chapters WHERE book_id = ? AND version = ? ORDER BY idx')
    .all(bookId, version) as ChapterRow[]
}

/* ------------------------- conversation state ------------------------- */

export function setReadingMode(conversationId: string, mode: ReadingMode): void {
  getDb()
    .prepare('UPDATE conversations SET reading_mode = ?, updated_at = ? WHERE id = ?')
    .run(mode === 'reflow' ? 'reflow' : 'original', Date.now(), conversationId)
}

export function updateReflowProgress(
  conversationId: string,
  value: {
    mode: ReadingMode
    chapterIndex: number
    charOffset: number
    page: number
    offset: number
    lowConfidence?: boolean
  }
): void {
  const db = getDb()
  const current = db
    .prepare('SELECT reflow_low_conf FROM conversations WHERE id = ?')
    .get(conversationId) as { reflow_low_conf: number } | undefined
  if (!current) throw new Error('会话不存在或已被删除')
  const lowConf =
    value.lowConfidence === undefined ? current.reflow_low_conf : value.lowConfidence ? 1 : 0
  db.prepare(
    `UPDATE conversations SET reading_mode = ?, reflow_chapter = ?, reflow_offset = ?,
       reflow_low_conf = ?, pdf_page = ?, pdf_offset = ?, updated_at = ? WHERE id = ?`
  ).run(
    value.mode === 'reflow' ? 'reflow' : 'original',
    Math.max(0, Math.floor(value.chapterIndex) || 0),
    Math.max(0, Math.min(Number(value.charOffset) || 0, 0.9999)),
    lowConf,
    Math.max(0, Math.floor(value.page) || 0),
    Math.max(0, Math.min(Number(value.offset) || 0, 0.9999)),
    Date.now(),
    conversationId
  )
}
