import { app, dialog, ipcMain, shell } from 'electron'
import type {
  CommitParams,
  JumpParams,
  PdfBookmark,
  PdfProgress,
  ReaderDirection,
  ReflowProgress,
  ReflowRange,
  ReflowStartOptions,
  SettingsPatch
} from '@shared/types'
import { APP_VERSION, normalizeAppDisplayName } from '@shared/constants'
import { COPY } from '@shared/copy'
import * as database from '../database/db'
import * as repo from '../database/repo'
import * as library from '../services/library'
import * as pdf from '../services/pdf'
import * as reader from '../services/reader'
import * as reflow from '../reflow/service'
import { applyThemeSource, getMainWindow } from '../window'

function titleOrDefault(title: string | undefined): string {
  const settings = repo.readSettings()
  const value = (title ?? settings.defaultConversationTitle ?? '').trim()
  return (value || '新对话').slice(0, 80)
}

export function registerIpc(): void {
  ipcMain.handle('app:info', () => ({
    platform: process.platform,
    version: APP_VERSION,
    dataDir: app.getPath('userData')
  }))

  ipcMain.handle('app:openDataDir', async () => {
    await shell.openPath(app.getPath('userData'))
  })

  ipcMain.handle('dialog:openBooks', async () => {
    const result = await dialog.showOpenDialog({
      title: COPY.composer.attach,
      buttonLabel: COPY.composer.attach,
      properties: ['openFile', 'multiSelections'],
      filters: [
        {
          name: '电子书 (EPUB / TXT / MOBI / AZW3 / PDF)',
          extensions: ['epub', 'txt', 'mobi', 'azw3', 'pdf']
        },
        { name: 'EPUB', extensions: ['epub'] },
        { name: 'TXT', extensions: ['txt'] },
        { name: 'MOBI / AZW3', extensions: ['mobi', 'azw3'] },
        { name: 'PDF', extensions: ['pdf'] }
      ]
    })
    return result.canceled ? [] : result.filePaths
  })

  ipcMain.handle('library:list', () => library.listBooks())
  ipcMain.handle('library:get', (_e, bookId: string) => library.getBookDetail(bookId))
  ipcMain.handle('library:chapters', (_e, bookId: string) => repo.getChapterMetas(bookId))
  ipcMain.handle('library:toc', (_e, bookId: string) => library.getToc(bookId))
  ipcMain.handle('library:import', (_e, paths: string[]) => library.importBooks(paths ?? []))
  ipcMain.handle('library:reparseEncoding', (_e, bookId: string, encoding: string) =>
    library.reparseEncoding(bookId, encoding)
  )
  ipcMain.handle('library:delete', async (_e, bookId: string) => {
    const conversations = repo.listConversationsByBook(bookId)
    if (conversations.length > 0) {
      // 沿用现有会话保护规则：先由 library 抛出明确提示，且不清理任何衍生数据
      return library.deleteBook(bookId)
    }
    await reflow.beforeDeleteBook(bookId)
    return library.deleteBook(bookId)
  })

  ipcMain.handle('pdf:info', (_e, bookId: string) => pdf.getPdfInfo(bookId))
  ipcMain.handle('pdf:syncMeta', (_e, bookId: string, pageCount: number, encrypted: boolean) =>
    pdf.syncPdfMeta(bookId, pageCount, encrypted)
  )
  ipcMain.handle('pdf:range', (_e, bookId: string, begin: number, end: number) =>
    pdf.readPdfRange(bookId, begin, end)
  )
  ipcMain.handle('pdf:saveProgress', (_e, conversationId: string, progress: PdfProgress) =>
    pdf.savePdfProgress(conversationId, progress)
  )
  ipcMain.handle(
    'pdf:saveBookmarks',
    (_e, conversationId: string, bookmarks: PdfBookmark[]) =>
      pdf.savePdfBookmarks(conversationId, Array.isArray(bookmarks) ? bookmarks : [])
  )
  ipcMain.handle('pdf:thumbnail', (_e, bookId: string) => pdf.getPdfThumbnail(bookId))
  ipcMain.handle('pdf:saveThumbnail', (_e, bookId: string, dataUrl: string) =>
    pdf.savePdfThumbnail(bookId, dataUrl)
  )

  ipcMain.handle('database:state', () => database.listBackupState())
  ipcMain.handle('database:createBackup', () => database.createBackup('manual'))
  ipcMain.handle('database:restoreBackup', async (_e, id: string) => {
    if (reflow.hasActiveWork()) throw new Error(COPY.settings.database.restoreBlocked)
    return database.restoreBackup(typeof id === 'string' ? id : '')
  })
  ipcMain.handle('database:deleteBackup', (_e, id: string) =>
    database.deleteBackup(typeof id === 'string' ? id : '')
  )
  ipcMain.handle('database:cleanupPreview', (_e, keep?: number) =>
    database.previewBackupCleanup(typeof keep === 'number' ? keep : undefined)
  )
  ipcMain.handle('database:cleanup', (_e, keep?: number) =>
    database.cleanupBackups(typeof keep === 'number' ? keep : undefined)
  )

  ipcMain.handle('reflow:status', (_e, bookId: string) => reflow.getStatus(bookId))
  ipcMain.handle('reflow:info', (_e, bookId: string) => reflow.getStatus(bookId))
  ipcMain.handle('reflow:detect', (_e, bookId: string, range: ReflowRange) =>
    reflow.detect(bookId, range)
  )
  ipcMain.handle('reflow:estimate', (_e, bookId: string, range: ReflowRange) =>
    reflow.estimate(bookId, range)
  )
  ipcMain.handle('reflow:start', (_e, bookId: string, options: ReflowStartOptions) =>
    reflow.start(bookId, options)
  )
  ipcMain.handle('reflow:pause', (_e, bookId: string) => reflow.pause(bookId))
  ipcMain.handle('reflow:resume', (_e, bookId: string) => reflow.resume(bookId))
  ipcMain.handle('reflow:cancel', (_e, bookId: string) => reflow.cancel(bookId))
  ipcMain.handle('reflow:retry', (_e, bookId: string) => reflow.retry(bookId))
  ipcMain.handle('reflow:retryPages', (_e, bookId: string, pages?: number[]) =>
    reflow.retryPages(bookId, pages)
  )
  ipcMain.handle('reflow:regenerate', (_e, bookId: string, options: ReflowStartOptions) =>
    reflow.regenerate(bookId, options)
  )
  ipcMain.handle('reflow:job', (_e, bookId: string) => reflow.getJob(bookId))
  ipcMain.handle('reflow:chapters', (_e, bookId: string) => reflow.chapters(bookId))
  ipcMain.handle('reflow:chapter', (_e, bookId: string, index: number) =>
    reflow.chapter(bookId, index)
  )
  ipcMain.handle('reflow:image', (_e, bookId: string, imageId: string) =>
    reflow.image(bookId, imageId)
  )
  ipcMain.handle('reflow:locate', (_e, bookId: string, page: number, offset: number) =>
    reflow.locate(bookId, page, offset)
  )
  ipcMain.handle(
    'reflow:original',
    (_e, bookId: string, chapterIndex: number, charOffset: number) =>
      reflow.original(bookId, chapterIndex, charOffset)
  )
  ipcMain.handle(
    'reflow:saveProgress',
    (_e, conversationId: string, progress: ReflowProgress) =>
      reflow.saveProgress(conversationId, progress)
  )
  ipcMain.handle('reflow:search', (_e, bookId: string, query: string) => reflow.search(bookId, query))
  ipcMain.handle('reflow:exportEpub', (_e, bookId: string) => reflow.exportEpub(bookId))
  ipcMain.handle('reflow:cleanupOcr', (_e, bookId: string) => reflow.cleanupOcr(bookId))
  ipcMain.handle('reflow:cleanupArtifacts', (_e, bookId: string) => reflow.cleanupArtifacts(bookId))

  ipcMain.handle('projects:list', () => repo.listProjects())
  ipcMain.handle('projects:create', (_e, name: string) => repo.createProject(name ?? ''))
  ipcMain.handle('projects:rename', (_e, id: string, name: string) =>
    repo.renameProject(id, name ?? '')
  )
  ipcMain.handle('projects:remove', (_e, id: string) => repo.deleteProject(id))
  ipcMain.handle('projects:move', (_e, id: string, delta: number) =>
    repo.moveProject(id, delta)
  )

  ipcMain.handle('conversations:list', () => repo.listConversations())
  ipcMain.handle('conversations:get', (_e, id: string) => repo.getConversation(id))
  ipcMain.handle(
    'conversations:create',
    (_e, bookId: string, title?: string, projectId?: string | null) => {
      const book = repo.getBook(bookId)
      if (!book) throw new Error('书籍不存在')
      return repo.createConversation(
        bookId,
        title?.trim() ? title.trim().slice(0, 80) : titleOrDefault(book.title),
        projectId || null
      )
    }
  )
  ipcMain.handle('conversations:rename', (_e, id: string, title: string) => {
    const value = (title ?? '').trim()
    if (!value) throw new Error('会话名称不能为空')
    return repo.renameConversation(id, value.slice(0, 120))
  })
  ipcMain.handle('conversations:remove', (_e, id: string) => {
    repo.deleteConversation(id)
    const settings = repo.readSettings()
    if (settings.lastConversationId === id) {
      repo.writeSettings({ lastConversationId: null })
    }
  })
  ipcMain.handle('conversations:clearMessages', (_e, id: string) =>
    repo.clearConversationMessages(id)
  )
  ipcMain.handle('conversations:startOver', (_e, id: string) => repo.resetConversation(id))
  ipcMain.handle('conversations:jumpToChapter', (_e, id: string, chapterIndex: number) => {
    const conv = repo.getConversation(id)
    const total = repo.getChapterCount(conv.bookId)
    if (chapterIndex < 0 || chapterIndex >= total) throw new Error('章节不存在')
    return repo.jumpConversationToChapter(id, chapterIndex)
  })
  ipcMain.handle('conversations:setPinned', (_e, id: string, pinned: boolean) =>
    repo.setConversationPinned(id, !!pinned)
  )
  ipcMain.handle('conversations:setArchived', (_e, id: string, archived: boolean) =>
    repo.setConversationArchived(id, !!archived)
  )
  ipcMain.handle('conversations:moveToProject', (_e, id: string, projectId: string | null) =>
    repo.moveConversationToProject(id, projectId || null)
  )

  ipcMain.handle(
    'chat:history',
    (_e, conversationId: string, beforeSeq: number | null, limit: number) =>
      repo.getHistory(conversationId, beforeSeq, limit)
  )
  ipcMain.handle('chat:addUserMessage', (_e, conversationId: string, content: string) => {
    const text = (content ?? '').trim()
    if (!text) throw new Error('消息内容不能为空')
    return repo.addUserMessage(conversationId, text)
  })
  ipcMain.handle('chat:acquireChunk', (_e, conversationId: string) =>
    reader.acquireChunk(conversationId)
  )
  ipcMain.handle('chat:commit', (_e, params: CommitParams) => reader.commitChunk(params))
  ipcMain.handle('chat:jumpToChapter', (_e, params: JumpParams) => {
    if (!params?.conversationId) throw new Error(COPY.toc.jumpFailed)
    const message = (params.message ?? '').trim()
    if (!message) throw new Error(COPY.toc.jumpFailed)
    const conv = repo.getConversation(params.conversationId)
    const chapter = repo.getChapter(conv.bookId, params.chapterIndex)
    if (!chapter) throw new Error(COPY.toc.jumpFailed)
    return repo.jumpConversationKeepHistory(
      params.conversationId,
      params.chapterIndex,
      params.charOffset,
      message.slice(0, 200)
    )
  })
  ipcMain.handle('chat:regenerateRange', (_e, messageId: string) => repo.getRegenerateRange(messageId))
  ipcMain.handle('chat:undoLast', (_e, conversationId: string, messageId: string) =>
    repo.undoLastAssistant(conversationId, messageId)
  )
  ipcMain.handle('chat:removeTurn', (_e, conversationId: string, turnId: string) =>
    repo.removeTurn(conversationId, turnId)
  )

  ipcMain.handle(
    'reader:chapter',
    (_e, conversationId: string, chapterIndex: number, direction: ReaderDirection) =>
      reader.getChapterForReading(conversationId, chapterIndex, direction)
  )
  ipcMain.handle(
    'reader:saveProgress',
    (_e, conversationId: string, chapterIndex: number, charOffset: number) =>
      reader.saveProgress(conversationId, chapterIndex, charOffset)
  )

  ipcMain.handle('settings:get', () => repo.readSettings())
  ipcMain.handle('settings:update', (_e, patch: SettingsPatch) => {
    const nextPatch = patch ? { ...patch } : {}
    if (nextPatch.appDisplayName !== undefined) {
      nextPatch.appDisplayName = normalizeAppDisplayName(nextPatch.appDisplayName)
    }
    const next = repo.writeSettings(nextPatch)
    if (nextPatch.theme) applyThemeSource(next.theme)
    if (nextPatch.appDisplayName) getMainWindow()?.setTitle(nextPatch.appDisplayName)
    return next
  })
  ipcMain.handle('settings:pendingHistoryMigration', () => repo.isHistoryMigrationPending())
  ipcMain.handle('settings:completeHistoryMigration', async (_e, accept: boolean) => {
    if (!repo.isHistoryMigrationPending()) return { backupPath: null }
    if (!accept) {
      repo.markHistoryMigrationDone()
      return { backupPath: null }
    }
    const backupPath = await database.backupDatabase()
    repo.enforceHistoryRetentionAll(repo.readSettings().historyRetentionTurns)
    repo.markHistoryMigrationDone()
    return { backupPath }
  })
}
