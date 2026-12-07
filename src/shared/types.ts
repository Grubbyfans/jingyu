export type BookFormat = 'epub' | 'txt'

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
}

export interface ChapterMeta {
  bookId: string
  index: number
  title: string
  length: number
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
}

export type SettingsPatch = Partial<Settings>

export interface ImportResult {
  book: Book
  conversation: Conversation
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
}

export interface UndoResult {
  message: ChatMessage
  conversation: Conversation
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
  deletedConversations: number
}

export interface ReparseResult {
  book: Book
  resetConversations: number
  chapters: ChapterMeta[]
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
    deleteBook(bookId: string, deleteConversations: boolean): Promise<DeleteBookResult>
    chapters(bookId: string): Promise<ChapterMeta[]>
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
    create(bookId: string, title?: string): Promise<Conversation>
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
    regenerateRange(messageId: string): Promise<RegenerateRange>
    undoLast(conversationId: string, messageId: string): Promise<UndoResult>
  }
  settings: {
    get(): Promise<Settings>
    update(patch: SettingsPatch): Promise<Settings>
  }
}
