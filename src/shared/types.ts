export type BookFormat = 'epub' | 'txt' | 'mobi' | 'azw3' | 'pdf'
export type PdfViewMode = 'scroll' | 'single'
export type PdfZoomMode = 'fit-width' | 'fit-page' | 'manual'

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
}

export interface PdfBookmark {
  id: string
  page: number
  offset: number
  label: string
  createdAt: number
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
    touch(id: string): Promise<void>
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
  settings: {
    get(): Promise<Settings>
    update(patch: SettingsPatch): Promise<Settings>
    pendingHistoryMigration(): Promise<boolean>
    completeHistoryMigration(accept: boolean): Promise<HistoryMigrationResult>
  }
}
