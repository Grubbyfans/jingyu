export type BookFormat = 'epub' | 'txt' | 'mobi' | 'azw3' | 'pdf'
export type PdfViewMode = 'scroll' | 'single'
export type PdfZoomMode = 'fit-width' | 'fit-page' | 'manual'
export type ReadingMode = 'original' | 'reflow'
export type ReflowRangeKind = 'all' | 'from-current' | 'range'
export type ReflowJobStatus =
  | 'queued'
  | 'running'
  | 'paused'
  | 'completed'
  | 'partial'
  | 'failed'
  | 'canceled'
export type ReflowPageSource = 'text' | 'ocr' | 'failed'

export interface Book {
  id: string
  title: string
  author: string | null
  format: BookFormat
  filePath: string
  fileHash: string
  encoding: string | null
  originalFilename: string
  fileSize: number
  importedAt: number
  chapterCount: number
  totalChars: number
  /** PDF 页数；其他格式为 0 */
  pageCount: number
  /** PDF 是否受密码保护 */
  encrypted: boolean
  /** 是否已生成首页缩略图 */
  hasThumbnail: boolean
}

export interface ChapterMeta {
  bookId: string
  index: number
  title: string
  length: number
}

export interface TocEntry {
  /** 目录内顺序（从 0 开始） */
  index: number
  title: string
  /** 层级，0 为顶层（卷 / 篇 / 章） */
  level: number
  /** 目标章节索引；null 表示仅分组标题（卷名等）不可点击 */
  chapterIndex: number | null
  /** 目标章节正文内的字符偏移 */
  charOffset: number
}

export interface Project {
  id: string
  name: string
  sortOrder: number
  createdAt: number
  updatedAt: number
  conversationCount: number
}

export interface Conversation {
  id: string
  bookId: string
  title: string
  chapterIndex: number
  charOffset: number
  createdAt: number
  updatedAt: number
  pinned: boolean
  projectId: string | null
  archived: boolean
  sortOrder: number
  bookTitle: string
  bookFormat: BookFormat
  totalChapters: number
  totalChars: number
  progress: number
  /** PDF 当前页（从 0 开始） */
  pdfPage: number
  /** PDF 页内相对偏移（0–1） */
  pdfOffset: number
  pdfViewMode: PdfViewMode
  pdfZoom: PdfZoomMode
  pdfScale: number
  pdfInvert: boolean
  pdfBookmarks: PdfBookmark[]
  /** 上次有效阅读模式，首次打开为 original */
  readingMode: ReadingMode
  /** 重排阅读位置：章节索引 / 章节内字符偏移 */
  reflowChapter: number
  reflowOffset: number
  /** 重排模式是否显示低置信度标记，默认关闭 */
  reflowLowConfidence: boolean
}

export interface PdfBookmark {
  id: string
  page: number
  offset: number
  label: string
  createdAt: number
  /** 重排模式书签额外记录正文位置，便于双向定位 */
  reflowChapter?: number
  reflowOffset?: number
}

export interface ReflowRange {
  kind: ReflowRangeKind
  /** 指定范围时的起始页（从 0 开始，含） */
  startPage?: number
  /** 指定范围时的结束页（从 0 开始，含） */
  endPage?: number
}

export interface ReflowBlock {
  type: 'heading' | 'paragraph' | 'image' | 'missing' | 'formula' | 'table'
  /** 段落 / 标题 / 缺失提示文本 */
  text?: string
  /** 标题层级，1 为最高 */
  level?: number
  /** 来源 PDF 页码（从 0 开始） */
  page: number
  /** 归一化区域 [x, y, width, height]，取值 0–1 */
  bbox?: [number, number, number, number]
  /** 产物内图片标识 */
  imageId?: string
  width?: number
  height?: number
  /** OCR 平均置信度（0–1） */
  confidence?: number
  lowConfidence?: boolean
  /** 正文内低置信度字符区间 [start, end] */
  lowSpans?: [number, number][]
  /** 缺失原因 */
  reason?: string
}

export interface ReflowChapterMeta {
  index: number
  title: string
  /** 目录层级，旧产物缺失时按 1 处理 */
  level?: number
  startPage: number
  endPage: number
  chars: number
}

export interface ReflowChapterContent extends ReflowChapterMeta {
  blocks: ReflowBlock[]
  totalChapters: number
}

export interface ReflowPageImage {
  id: string
  page: number
  role: 'image' | 'formula' | 'table'
  /** 归一化区域 */
  x: number
  y: number
  width: number
  height: number
  widthPx: number
  heightPx: number
  file: string
}

export interface ReflowPageRecord {
  page: number
  source: ReflowPageSource
  text: string
  /** 逐行原始文本及归一化坐标 */
  lines: {
    text: string
    x: number
    y: number
    width: number
    height: number
    size: number
    confidence?: number | null
  }[]
  images: ReflowPageImage[]
  confidence: number | null
  lowConfidence: boolean
  error: string | null
  engine: string
}

export interface ReflowPagePlan {
  page: number
  needsOcr: boolean
  textChars: number
  hasImages: boolean
  detectedAt: number
}

/** 需要由隐藏渲染窗口栅格化的页面区域（矢量插图、公式、复杂表格） */
export interface ReflowVisualRequest {
  role: 'image' | 'formula' | 'table'
  /** 归一化区域 [x, y, width, height]，基于 Viewport（已包含页面旋转与 CropBox） */
  region: [number, number, number, number]
  /** 公式与表格使用 PNG 保证文字清晰，照片类使用 JPEG */
  format: 'png' | 'jpeg'
  /** 期望输出宽度（像素），渲染器会按页面尺寸与画布上限修正 */
  targetWidth: number
  /** 已由该区域图片覆盖的正文行索引，渲染成功后从正文中移除，避免重复 */
  lineIndexes?: number[]
}

export interface ReflowDetection {
  bookId: string
  pages: number
  textPages: number
  ocrPages: number
  failedPages: number
  rangeStart: number
  rangeEnd: number
  estimatedBytes: number
  detectedAt: number
}

export interface ReflowJob {
  id: string
  bookId: string
  status: ReflowJobStatus
  rangeStart: number
  rangeEnd: number
  cursor: number
  total: number
  processed: number
  ocrPages: number
  failedPages: number
  lowConfPages: number
  error: string | null
  version: string | null
  /** 局部重试时的目标页集合（从 0 开始，升序去重）；null 表示按范围完整处理 */
  targetPages: number[] | null
  createdAt: number
  updatedAt: number
}

export interface ReflowStatus {
  bookId: string
  hasArtifact: boolean
  version: string | null
  stale: boolean
  rangeStart: number
  rangeEnd: number
  pages: number
  chapters: number
  chars: number
  bytes: number
  ocrPages: number
  textPages: number
  failedPages: number
  lowConfPages: number
  hasOcrData: boolean
  ocrBytes: number
  sourceSize: number
  sourceMtime: number
  artifactAt: number
  job: ReflowJob | null
  lastError: string | null
}

export interface ReflowEstimate {
  bookId: string
  rangeStart: number
  rangeEnd: number
  pages: number
  textPages: number
  ocrPages: number
  failedPages: number
  estimatedBytes: number
  freeBytes: number
  requiredBytes: number
  enough: boolean
  detected: boolean
  detection: ReflowDetection | null
}

export interface ReflowStartOptions {
  range: ReflowRange
  /** 忽略已有文本层，强制全部页面 OCR */
  forceOcr?: boolean
}

export interface ReflowAnchor {
  chapterIndex: number
  charOffset: number
  page: number
  offset: number
}

export interface ReflowSearchHit {
  chapterIndex: number
  title: string
  offset: number
  snippet: string
  page: number
}

export interface ReflowDetectProgress {
  bookId: string
  done: number
  total: number
}

export interface ReflowProgress {
  mode: ReadingMode
  chapterIndex: number
  charOffset: number
  page: number
  offset: number
  lowConfidence?: boolean
}

export interface PdfProgress {
  page: number
  offset: number
  viewMode: PdfViewMode
  zoom: PdfZoomMode
  scale: number
  invert: boolean
}

export interface PdfFileInfo {
  size: number
  pageCount: number
  encrypted: boolean
}

export interface PdfOutlineEntry {
  title: string
  level: number
  /** 目标页（从 0 开始）；null 表示仅分组标题 */
  pageIndex: number | null
}

export type MessageRole = 'user' | 'assistant'
export type MessageStatus = 'complete' | 'stopped'

export interface ChatMessage {
  id: string
  conversationId: string
  role: MessageRole
  content: string
  chapterTitle: string | null
  chapterIndex: number | null
  startOffset: number | null
  endOffset: number | null
  status: MessageStatus
  createdAt: number
  seq: number
  /** 同一次交互（用户请求 + 助手输出）共享的轮次标识 */
  turnId: string | null
  /** 该轮开始前的阅读位置，用于撤回时精确恢复 */
  turnStartChapter: number | null
  turnStartOffset: number | null
}

export interface Chunk {
  chapterIndex: number
  startOffset: number
  endOffset: number
  text: string
  chapterTitle: string
  firstInChapter: boolean
  bookEnd: boolean
  totalChapters: number
}

export type ReaderDirection = 'forward' | 'backward'

export interface ReaderChapter {
  index: number
  title: string
  content: string
  totalChapters: number
}

export interface BookDetail extends Book {
  chapters: ChapterMeta[]
  conversations: Conversation[]
}

export type OutputSpeed = 'instant' | 'slow' | 'normal' | 'fast' | 'custom'
export type ThemeMode = 'system' | 'light' | 'dark'
export type ContentWidth = 'compact' | 'standard' | 'wide' | 'auto'
export type SettingsTab =
  | 'general'
  | 'appearance'
  | 'output'
  | 'documents'
  | 'shortcuts'
  | 'about'

export interface WindowBounds {
  x: number
  y: number
  width: number
  height: number
}

export interface Settings {
  theme: ThemeMode
  appDisplayName: string
  chunkSize: number
  outputSpeed: OutputSpeed
  customSpeed: number
  thinkingDelay: boolean
  defaultPrompt: string
  fontSize: number
  lineHeight: number
  contentWidth: ContentWidth
  defaultConversationTitle: string
  sidebarCollapsed: boolean
  sidebarWidth: number
  lastConversationId: string | null
  windowBounds: WindowBounds | null
  hasSeenWelcome: boolean
  pinnedOpen: boolean
  projectsOpen: boolean
  recentOpen: boolean
  archivedOpen: boolean
  collapsedProjects: string[]
  /** 每个聊天保留的最近完整轮数 */
  historyRetentionTurns: number
  /** 自动保留的数据库备份份数 */
  backupRetention: number
  /** 配置结构版本，用于一次性迁移 */
  settingsVersion: number
}

export type SettingsPatch = Partial<Settings>

export interface ImportResult {
  book: Book
  duplicate: boolean
}

export interface ImportFailure {
  path: string
  message: string
}

export interface ImportResponse {
  results: ImportResult[]
  failures: ImportFailure[]
}

export interface HistoryPage {
  messages: ChatMessage[]
  hasMore: boolean
}

export interface CommitParams {
  conversationId: string
  turnId: string
  chapterIndex: number
  startOffset: number
  content: string
  chapterTitle: string | null
  firstInChapter: boolean
  status: MessageStatus
}

export interface CommitResult {
  message: ChatMessage
  conversation: Conversation
  /** 因历史保留上限被清理掉的消息 */
  removedMessageIds: string[]
}

export interface JumpParams {
  conversationId: string
  chapterIndex: number
  charOffset: number
  message: string
}

export interface JumpResult {
  message: ChatMessage
  conversation: Conversation
}

export interface UndoResult {
  message: ChatMessage
  conversation: Conversation
  removedMessageIds: string[]
}

export interface RemoveTurnResult {
  removedMessageIds: string[]
}

export interface RegenerateRange {
  messageId: string
  chapterIndex: number
  startOffset: number
  endOffset: number
  text: string
  chapterTitle: string | null
  firstInChapter: boolean
}

export interface DeleteBookResult {
  deleted: boolean
}

export interface ReparseResult {
  book: Book
  affectedConversations: number
  clearedMessages: number
  chapters: ChapterMeta[]
}

export interface HistoryMigrationResult {
  backupPath: string | null
}

export type DatabaseBackupSource =
  | 'manual'
  | 'auto-migration'
  | 'auto-restore'
  | 'auto-history'
  | 'legacy'

export interface DatabaseBackup {
  id: string
  name: string
  path: string
  createdAt: number
  size: number
  source: DatabaseBackupSource
  schemaVersion: number | null
}

export interface DatabaseBackupState {
  databasePath: string
  schemaVersion: number
  retention: number
  backups: DatabaseBackup[]
  totalBytes: number
}

export interface DatabaseCleanupPreview {
  keep: number
  removable: DatabaseBackup[]
  removableBytes: number
  kept: number
}

export interface DatabaseCleanupResult {
  removed: DatabaseBackup[]
  freedBytes: number
  kept: number
}

export interface DatabaseRestoreResult {
  restoredFrom: DatabaseBackup
  safetyBackup: DatabaseBackup | null
  schemaVersion: number
}

export interface AppInfo {
  platform: 'darwin' | 'win32' | 'linux' | string
  version: string
  dataDir: string
}

export interface JingyuApi {
  info(): Promise<AppInfo>
  app: {
    openDataDir(): Promise<void>
  }
  files: {
    getPath(file: unknown): string
  }
  dialog: {
    openBooks(): Promise<string[]>
  }
  library: {
    list(): Promise<Book[]>
    get(bookId: string): Promise<BookDetail>
    importPaths(paths: string[]): Promise<ImportResponse>
    reparseEncoding(bookId: string, encoding: string): Promise<ReparseResult>
    deleteBook(bookId: string): Promise<DeleteBookResult>
    chapters(bookId: string): Promise<ChapterMeta[]>
    toc(bookId: string): Promise<TocEntry[]>
  }
  projects: {
    list(): Promise<Project[]>
    create(name: string): Promise<Project>
    rename(id: string, name: string): Promise<Project>
    remove(id: string): Promise<void>
    move(id: string, delta: number): Promise<Project[]>
  }
  conversations: {
    list(): Promise<Conversation[]>
    get(id: string): Promise<Conversation>
    create(bookId: string, title?: string, projectId?: string | null): Promise<Conversation>
    rename(id: string, title: string): Promise<Conversation>
    remove(id: string): Promise<void>
    clearMessages(id: string): Promise<void>
    startOver(id: string): Promise<Conversation>
    jumpToChapter(id: string, chapterIndex: number): Promise<Conversation>
    setPinned(id: string, pinned: boolean): Promise<Conversation>
    setArchived(id: string, archived: boolean): Promise<Conversation>
    moveToProject(id: string, projectId: string | null): Promise<Conversation>
  }
  chat: {
    history(conversationId: string, beforeSeq: number | null, limit: number): Promise<HistoryPage>
    addUserMessage(conversationId: string, content: string): Promise<ChatMessage>
    acquireChunk(conversationId: string): Promise<Chunk>
    commit(params: CommitParams): Promise<CommitResult>
    jumpToChapter(params: JumpParams): Promise<JumpResult>
    removeTurn(conversationId: string, turnId: string): Promise<RemoveTurnResult>
    regenerateRange(messageId: string): Promise<RegenerateRange>
    undoLast(conversationId: string, messageId: string): Promise<UndoResult>
  }
  reader: {
    chapter(
      conversationId: string,
      chapterIndex: number,
      direction: ReaderDirection
    ): Promise<ReaderChapter | null>
    saveProgress(
      conversationId: string,
      chapterIndex: number,
      charOffset: number
    ): Promise<Conversation>
  }
  pdf: {
    info(bookId: string): Promise<PdfFileInfo>
    syncMeta(bookId: string, pageCount: number, encrypted: boolean): Promise<Book>
    range(bookId: string, begin: number, end: number): Promise<Uint8Array>
    saveProgress(conversationId: string, progress: PdfProgress): Promise<Conversation>
    saveBookmarks(conversationId: string, bookmarks: PdfBookmark[]): Promise<Conversation>
    thumbnail(bookId: string): Promise<string | null>
    saveThumbnail(bookId: string, dataUrl: string): Promise<void>
  }
  reflow: {
    status(bookId: string): Promise<ReflowStatus>
    detect(bookId: string, range: ReflowRange): Promise<ReflowDetection>
    estimate(bookId: string, range: ReflowRange): Promise<ReflowEstimate>
    start(bookId: string, options: ReflowStartOptions): Promise<ReflowJob>
    pause(bookId: string): Promise<ReflowJob | null>
    resume(bookId: string): Promise<ReflowJob | null>
    cancel(bookId: string): Promise<ReflowJob | null>
    retry(bookId: string): Promise<ReflowJob | null>
    retryPages(bookId: string, pages?: number[]): Promise<ReflowJob | null>
    regenerate(bookId: string, options: ReflowStartOptions): Promise<ReflowJob>
    job(bookId: string): Promise<ReflowJob | null>
    chapters(bookId: string): Promise<ReflowChapterMeta[]>
    chapter(bookId: string, index: number): Promise<ReflowChapterContent | null>
    image(bookId: string, imageId: string): Promise<string | null>
    locate(bookId: string, page: number, offset: number): Promise<ReflowAnchor>
    original(bookId: string, chapterIndex: number, charOffset: number): Promise<ReflowAnchor>
    saveProgress(conversationId: string, progress: ReflowProgress): Promise<Conversation>
    search(bookId: string, query: string): Promise<ReflowSearchHit[]>
    exportEpub(bookId: string): Promise<{ path: string | null; pages: number; chapters: number }>
    cleanupOcr(bookId: string): Promise<ReflowStatus>
    cleanupArtifacts(bookId: string): Promise<ReflowStatus>
    info(bookId: string): Promise<ReflowStatus>
    onProgress(callback: (status: ReflowStatus) => void): () => void
    onDetect(callback: (progress: ReflowDetectProgress) => void): () => void
  }
  database: {
    state(): Promise<DatabaseBackupState>
    createBackup(): Promise<DatabaseBackup>
    restoreBackup(id: string): Promise<DatabaseRestoreResult>
    deleteBackup(id: string): Promise<void>
    cleanupPreview(keep?: number): Promise<DatabaseCleanupPreview>
    cleanup(keep?: number): Promise<DatabaseCleanupResult>
  }
  settings: {
    get(): Promise<Settings>
    update(patch: SettingsPatch): Promise<Settings>
    pendingHistoryMigration(): Promise<boolean>
    completeHistoryMigration(accept: boolean): Promise<HistoryMigrationResult>
  }
}
