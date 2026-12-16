import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type { CommitParams, JingyuApi, JumpParams, SettingsPatch } from '@shared/types'

const api: JingyuApi = {
  info: () => ipcRenderer.invoke('app:info'),
  app: {
    openDataDir: () => ipcRenderer.invoke('app:openDataDir')
  },
  files: {
    getPath: (file: unknown) => {
      try {
        return webUtils.getPathForFile(
          file as Parameters<typeof webUtils.getPathForFile>[0]
        )
      } catch {
        return ''
      }
    }
  },
  dialog: {
    openBooks: () => ipcRenderer.invoke('dialog:openBooks')
  },
  library: {
    list: () => ipcRenderer.invoke('library:list'),
    get: (bookId) => ipcRenderer.invoke('library:get', bookId),
    importPaths: (paths) => ipcRenderer.invoke('library:import', paths),
    reparseEncoding: (bookId, encoding) =>
      ipcRenderer.invoke('library:reparseEncoding', bookId, encoding),
    deleteBook: (bookId) => ipcRenderer.invoke('library:delete', bookId),
    chapters: (bookId) => ipcRenderer.invoke('library:chapters', bookId),
    toc: (bookId) => ipcRenderer.invoke('library:toc', bookId)
  },
  projects: {
    list: () => ipcRenderer.invoke('projects:list'),
    create: (name) => ipcRenderer.invoke('projects:create', name),
    rename: (id, name) => ipcRenderer.invoke('projects:rename', id, name),
    remove: (id) => ipcRenderer.invoke('projects:remove', id),
    move: (id, delta) => ipcRenderer.invoke('projects:move', id, delta)
  },
  conversations: {
    list: () => ipcRenderer.invoke('conversations:list'),
    get: (id) => ipcRenderer.invoke('conversations:get', id),
    create: (bookId, title, projectId) =>
      ipcRenderer.invoke('conversations:create', bookId, title, projectId),
    rename: (id, title) => ipcRenderer.invoke('conversations:rename', id, title),
    remove: (id) => ipcRenderer.invoke('conversations:remove', id),
    clearMessages: (id) => ipcRenderer.invoke('conversations:clearMessages', id),
    startOver: (id) => ipcRenderer.invoke('conversations:startOver', id),
    jumpToChapter: (id, chapterIndex) =>
      ipcRenderer.invoke('conversations:jumpToChapter', id, chapterIndex),
    setPinned: (id, pinned) => ipcRenderer.invoke('conversations:setPinned', id, pinned),
    setArchived: (id, archived) =>
      ipcRenderer.invoke('conversations:setArchived', id, archived),
    moveToProject: (id, projectId) =>
      ipcRenderer.invoke('conversations:moveToProject', id, projectId)
  },
  chat: {
    history: (conversationId, beforeSeq, limit) =>
      ipcRenderer.invoke('chat:history', conversationId, beforeSeq, limit),
    addUserMessage: (conversationId, content) =>
      ipcRenderer.invoke('chat:addUserMessage', conversationId, content),
    acquireChunk: (conversationId) => ipcRenderer.invoke('chat:acquireChunk', conversationId),
    commit: (params: CommitParams) => ipcRenderer.invoke('chat:commit', params),
    jumpToChapter: (params: JumpParams) => ipcRenderer.invoke('chat:jumpToChapter', params),
    regenerateRange: (messageId) => ipcRenderer.invoke('chat:regenerateRange', messageId),
    undoLast: (conversationId, messageId) =>
      ipcRenderer.invoke('chat:undoLast', conversationId, messageId),
    removeTurn: (conversationId, turnId) =>
      ipcRenderer.invoke('chat:removeTurn', conversationId, turnId)
  },
  reader: {
    chapter: (conversationId, chapterIndex, direction) =>
      ipcRenderer.invoke('reader:chapter', conversationId, chapterIndex, direction),
    saveProgress: (conversationId, chapterIndex, charOffset) =>
      ipcRenderer.invoke('reader:saveProgress', conversationId, chapterIndex, charOffset)
  },
  pdf: {
    info: (bookId) => ipcRenderer.invoke('pdf:info', bookId),
    syncMeta: (bookId, pageCount, encrypted) =>
      ipcRenderer.invoke('pdf:syncMeta', bookId, pageCount, encrypted),
    range: (bookId, begin, end) => ipcRenderer.invoke('pdf:range', bookId, begin, end),
    saveProgress: (conversationId, progress) =>
      ipcRenderer.invoke('pdf:saveProgress', conversationId, progress),
    saveBookmarks: (conversationId, bookmarks) =>
      ipcRenderer.invoke('pdf:saveBookmarks', conversationId, bookmarks),
    thumbnail: (bookId) => ipcRenderer.invoke('pdf:thumbnail', bookId),
    saveThumbnail: (bookId, dataUrl) =>
      ipcRenderer.invoke('pdf:saveThumbnail', bookId, dataUrl)
  },
  reflow: {
    status: (bookId) => ipcRenderer.invoke('reflow:status', bookId),
    detect: (bookId, range) => ipcRenderer.invoke('reflow:detect', bookId, range),
    estimate: (bookId, range) => ipcRenderer.invoke('reflow:estimate', bookId, range),
    start: (bookId, options) => ipcRenderer.invoke('reflow:start', bookId, options),
    pause: (bookId) => ipcRenderer.invoke('reflow:pause', bookId),
    resume: (bookId) => ipcRenderer.invoke('reflow:resume', bookId),
    cancel: (bookId) => ipcRenderer.invoke('reflow:cancel', bookId),
    retry: (bookId) => ipcRenderer.invoke('reflow:retry', bookId),
    retryPages: (bookId, pages) => ipcRenderer.invoke('reflow:retryPages', bookId, pages),
    regenerate: (bookId, options) => ipcRenderer.invoke('reflow:regenerate', bookId, options),
    job: (bookId) => ipcRenderer.invoke('reflow:job', bookId),
    chapters: (bookId) => ipcRenderer.invoke('reflow:chapters', bookId),
    chapter: (bookId, index) => ipcRenderer.invoke('reflow:chapter', bookId, index),
    image: (bookId, imageId) => ipcRenderer.invoke('reflow:image', bookId, imageId),
    locate: (bookId, page, offset) => ipcRenderer.invoke('reflow:locate', bookId, page, offset),
    original: (bookId, chapterIndex, charOffset) =>
      ipcRenderer.invoke('reflow:original', bookId, chapterIndex, charOffset),
    saveProgress: (conversationId, progress) =>
      ipcRenderer.invoke('reflow:saveProgress', conversationId, progress),
    search: (bookId, query) => ipcRenderer.invoke('reflow:search', bookId, query),
    exportEpub: (bookId) => ipcRenderer.invoke('reflow:exportEpub', bookId),
    cleanupOcr: (bookId) => ipcRenderer.invoke('reflow:cleanupOcr', bookId),
    cleanupArtifacts: (bookId) => ipcRenderer.invoke('reflow:cleanupArtifacts', bookId),
    info: (bookId) => ipcRenderer.invoke('reflow:info', bookId),
    onProgress: (callback) => {
      const listener = (_event: unknown, status: Parameters<typeof callback>[0]): void => callback(status)
      ipcRenderer.on('reflow:progress', listener)
      return () => ipcRenderer.removeListener('reflow:progress', listener)
    },
    onDetect: (callback) => {
      const listener = (_event: unknown, progress: Parameters<typeof callback>[0]): void =>
        callback(progress)
      ipcRenderer.on('reflow:detect', listener)
      return () => ipcRenderer.removeListener('reflow:detect', listener)
    }
  },
  database: {
    state: () => ipcRenderer.invoke('database:state'),
    createBackup: () => ipcRenderer.invoke('database:createBackup'),
    restoreBackup: (id) => ipcRenderer.invoke('database:restoreBackup', id),
    deleteBackup: (id) => ipcRenderer.invoke('database:deleteBackup', id),
    cleanupPreview: (keep) => ipcRenderer.invoke('database:cleanupPreview', keep),
    cleanup: (keep) => ipcRenderer.invoke('database:cleanup', keep)
  },
  settings: {
    get: () => ipcRenderer.invoke('settings:get'),
    update: (patch: SettingsPatch) => ipcRenderer.invoke('settings:update', patch),
    pendingHistoryMigration: () => ipcRenderer.invoke('settings:pendingHistoryMigration'),
    completeHistoryMigration: (accept) =>
      ipcRenderer.invoke('settings:completeHistoryMigration', accept)
  }
}

contextBridge.exposeInMainWorld('api', api)
