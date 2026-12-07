import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type { CommitParams, JingyuApi, SettingsPatch } from '@shared/types'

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
    deleteBook: (bookId, deleteConversations) =>
      ipcRenderer.invoke('library:delete', bookId, deleteConversations),
    chapters: (bookId) => ipcRenderer.invoke('library:chapters', bookId)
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
    create: (bookId, title) => ipcRenderer.invoke('conversations:create', bookId, title),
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
    regenerateRange: (messageId) => ipcRenderer.invoke('chat:regenerateRange', messageId),
    undoLast: (conversationId, messageId) =>
      ipcRenderer.invoke('chat:undoLast', conversationId, messageId)
  },
  settings: {
    get: () => ipcRenderer.invoke('settings:get'),
    update: (patch: SettingsPatch) => ipcRenderer.invoke('settings:update', patch)
  }
}

contextBridge.exposeInMainWorld('api', api)
