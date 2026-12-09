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
    touch: (id) => ipcRenderer.invoke('conversations:touch', id),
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
  settings: {
    get: () => ipcRenderer.invoke('settings:get'),
    update: (patch: SettingsPatch) => ipcRenderer.invoke('settings:update', patch),
    pendingHistoryMigration: () => ipcRenderer.invoke('settings:pendingHistoryMigration'),
    completeHistoryMigration: (accept) =>
      ipcRenderer.invoke('settings:completeHistoryMigration', accept)
  }
}

contextBridge.exposeInMainWorld('api', api)
