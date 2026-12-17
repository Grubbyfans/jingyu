import { useLibraryStore } from '../stores/library'
import { useChatStore } from '../stores/chat'
import { useReadingStore } from '../stores/reading'
import { useSettingsStore } from '../stores/settings'
import { useUiStore } from '../stores/ui'
import { COPY } from '@shared/copy'
import type { ChatMessage, Conversation, Project } from '@shared/types'

let switchToken = 0
let attachToken = 0

export function useConversationActions() {
  const library = useLibraryStore()
  const chat = useChatStore()
  const reading = useReadingStore()
  const settings = useSettingsStore()
  const ui = useUiStore()

  async function closeReading(): Promise<void> {
    if (reading.open) await reading.leave()
  }

  async function openConversation(id: string): Promise<void> {
    const token = ++switchToken
    if (chat.isBusy) await chat.stop()
    await closeReading()
    if (token !== switchToken) return
    const conversation = await window.api.conversations.get(id)
    if (token !== switchToken) return
    attachToken++
    library.applyConversation(conversation)
    library.setActive(id)
    library.setContextProject(conversation.projectId)
    await chat.load(conversation)
    if (token !== switchToken) return
    if (conversation.bookFormat === 'pdf') {
      await reading.enter(conversation)
      if (token !== switchToken) return
    }
    await settings.update({ lastConversationId: id })
  }

  async function openHome(): Promise<void> {
    switchToken++
    attachToken++
    if (chat.isBusy) await chat.stop()
    await closeReading()
    library.setActive(null)
    library.clearDraft()
    library.setContextProject(null)
    chat.resetState()
    await settings.update({ lastConversationId: null })
  }

  async function startDraft(): Promise<void> {
    switchToken++
    attachToken++
    if (chat.isBusy) await chat.stop()
    await closeReading()
    const projectId = library.currentProject?.id ?? null
    library.startDraft(projectId)
    library.setContextProject(projectId)
    chat.resetState()
    await settings.update({ lastConversationId: null })
  }

  async function newConversation(
    bookId: string,
    title?: string,
    projectId: string | null = null
  ): Promise<void> {
    if (chat.isBusy) await chat.stop()
    const conversation = await library.createConversation(bookId, title, projectId)
    await openConversation(conversation.id)
  }

  async function attachBookToDraft(bookId: string): Promise<void> {
    const current = library.isDraft ? library.draft : library.startDraft()
    if (!current) return
    const token = ++attachToken
    const draftId = current.id
    const projectId = current.projectId
    const text = current.text
    const conversation = await library.createConversation(bookId, undefined, projectId)
    if (token !== attachToken || library.draft?.id !== draftId) {
      await library.removeConversation(conversation.id)
      return
    }
    library.pendingComposerText = text
    await openConversation(conversation.id)
  }

  async function selectBookForDraft(bookId: string): Promise<void> {
    try {
      await attachBookToDraft(bookId)
    } catch (error) {
      ui.toast((error as Error).message, 'error')
    }
  }

  async function importPaths(paths: string[]): Promise<void> {
    if (!paths.length) return
    const result = await library.importPaths(paths)
    for (const failure of result.failures) {
      ui.toast(`${failure.message}`, 'error', 4200)
    }
    if (result.results.length > 0) {
      const duplicates = result.results.filter((r) => r.duplicate).length
      const fresh = result.results.length - duplicates
      if (fresh > 0) ui.toast(COPY.common.importResult(fresh), 'success')
      if (duplicates > 0) ui.toast(COPY.common.duplicate(duplicates), 'info')
    }
  }

  async function importViaDialog(): Promise<void> {
    const paths = await window.api.dialog.openBooks()
    await importPaths(paths)
  }

  async function importIntoTarget(paths: string[]): Promise<void> {
    if (!paths.length) return
    const result = await library.importPaths(paths)
    for (const failure of result.failures) {
      ui.toast(`${failure.message}`, 'error', 4200)
    }
    if (result.results.length === 0) return
    const target = result.results[result.results.length - 1]
    await selectBookForDraft(target.book.id)
  }

  async function importAndAttachDraft(): Promise<void> {
    const paths = await window.api.dialog.openBooks()
    await importIntoTarget(paths)
  }

  async function renameConversation(id: string, currentTitle: string): Promise<void> {
    const title = await ui.prompt({
      title: COPY.dialogs.renameConversationTitle,
      label: COPY.dialogs.conversationName,
      value: currentTitle,
      confirmText: COPY.common.save
    })
    if (title == null) return
    const value = title.trim()
    if (!value) return
    await library.renameConversation(id, value)
  }

  async function deleteConversation(id: string): Promise<void> {
    const conv = library.conversations.find((c) => c.id === id)
    const ok = await ui.confirm({
      title: COPY.dialogs.deleteConversationTitle,
      message: COPY.dialogs.deleteConversationMessage(conv?.title ?? ''),
      confirmText: COPY.common.delete,
      danger: true
    })
    if (!ok) return
    const wasActive = library.activeConversationId === id
    if (wasActive && chat.isBusy) await chat.stop()
    await library.removeConversation(id)
    if (wasActive) {
      chat.resetState()
      const next = library.conversations.find((c) => !c.archived) ?? null
      if (next) await openConversation(next.id)
      else await settings.update({ lastConversationId: null })
    }
    ui.toast(COPY.dialogs.deleted)
  }

  async function clearHistory(id: string): Promise<void> {
    const conv = library.conversations.find((c) => c.id === id)
    const ok = await ui.confirm({
      title: COPY.dialogs.clearHistoryTitle,
      message: COPY.dialogs.clearHistoryMessage(conv?.title ?? ''),
      confirmText: COPY.dialogs.clearHistoryTitle
    })
    if (!ok) return
    if (conv?.id === library.activeConversationId && chat.isBusy) await chat.stop()
    await library.clearMessages(id)
    if (conv?.id === library.activeConversationId) chat.clearLocal()
    ui.toast(COPY.dialogs.clearDone, 'success')
  }

  async function restartConversation(id: string): Promise<void> {
    const ok = await ui.confirm({
      title: COPY.dialogs.resetTitle,
      message: COPY.dialogs.resetMessage,
      confirmText: COPY.dialogs.resetTitle,
      danger: true
    })
    if (!ok) return
    if (id === library.activeConversationId && chat.isBusy) await chat.stop()
    const updated = await library.startOver(id)
    if (id === library.activeConversationId) {
      await chat.load(updated)
    }
    ui.toast(COPY.dialogs.resetDone, 'success')
  }

  async function jumpToChapter(
    id: string,
    chapterIndex: number,
    chapterTitle?: string,
    charOffset = 0
  ): Promise<void> {
    if (id !== library.activeConversationId) {
      await openConversation(id)
    }
    const title = chapterTitle?.trim() || '目标章节'
    await chat.jumpToChapter({ chapterIndex, charOffset, title })
  }

  function openLatestForBook(bookId: string): Promise<void> | void {
    const list = library.conversations
      .filter((c) => c.bookId === bookId && !c.archived)
      .sort((a, b) => b.updatedAt - a.updatedAt)
    const target = list[0]
    if (target) return openConversation(target.id)
    return newConversation(bookId)
  }

  async function togglePin(conv: Conversation): Promise<void> {
    await library.setPinned(conv.id, !conv.pinned)
    ui.toast(conv.pinned ? '已取消置顶' : '已置顶', 'success')
  }

  async function toggleArchive(conv: Conversation): Promise<void> {
    const wasActive = library.activeConversationId === conv.id
    if (wasActive && chat.isBusy) await chat.stop()
    await library.setArchived(conv.id, !conv.archived)
    if (wasActive && !conv.archived) {
      chat.resetState()
      const next = library.conversations.find((c) => !c.archived) ?? null
      if (next) await openConversation(next.id)
      else await settings.update({ lastConversationId: null })
    }
    ui.toast(conv.archived ? '已取消归档' : '已归档', 'success')
  }

  async function moveToProject(conv: Conversation, projectId: string | null): Promise<void> {
    const target = projectId || null
    if (conv.projectId === target) return
    const updated = await library.moveConversationToProject(conv.id, target)
    if (updated.id === library.activeConversationId) {
      library.setContextProject(updated.projectId)
    }
    const name = target ? library.projects.find((p) => p.id === target)?.name : ''
    ui.toast(
      target ? COPY.sidebar.movedToProject(name || '') : COPY.sidebar.movedOutProject,
      'success'
    )
  }

  async function dropConversationToProject(
    conversationId: string,
    projectId: string | null
  ): Promise<void> {
    const conv = library.conversations.find((c) => c.id === conversationId)
    if (!conv) return
    await moveToProject(conv, projectId)
  }

  async function createProject(): Promise<Project | null> {
    const name = await ui.prompt({
      title: COPY.sidebar.newProject,
      label: COPY.sidebar.projectName,
      placeholder: COPY.sidebar.projectPlaceholder,
      confirmText: COPY.common.save
    })
    if (name == null) return null
    const value = name.trim()
    if (!value) return null
    const project = await library.createProject(value)
    await settings.update({ projectsOpen: true })
    return project
  }

  async function createProjectAndMove(conv: Conversation): Promise<void> {
    const project = await createProject()
    if (!project) return
    await moveToProject(conv, project.id)
  }

  async function renameProject(project: Project): Promise<void> {
    const name = await ui.prompt({
      title: COPY.sidebar.renameProject,
      label: COPY.sidebar.projectName,
      value: project.name,
      confirmText: COPY.common.save
    })
    if (name == null) return
    const value = name.trim()
    if (!value) return
    await library.renameProject(project.id, value)
  }

  async function deleteProject(project: Project): Promise<void> {
    const ok = await ui.confirm({
      title: COPY.dialogs.deleteProjectTitle,
      message: COPY.dialogs.deleteProjectMessage(project.name),
      confirmText: COPY.common.delete,
      danger: true
    })
    if (!ok) return
    await library.removeProject(project.id)
    ui.toast(COPY.dialogs.projectDeleted)
  }

  async function regenerateMessage(message: ChatMessage): Promise<void> {
    await chat.regenerate(message)
  }

  async function undoMessage(message: ChatMessage): Promise<void> {
    const ok = await chat.undoLast(message)
    if (ok) ui.toast(COPY.chat.undoDone, 'success')
  }

  return {
    openConversation,
    openHome,
    startDraft,
    newConversation,
    attachBookToDraft,
    selectBookForDraft,
    importPaths,
    importViaDialog,
    importAndAttachDraft,
    renameConversation,
    deleteConversation,
    clearHistory,
    restartConversation,
    jumpToChapter,
    openLatestForBook,
    togglePin,
    toggleArchive,
    moveToProject,
    dropConversationToProject,
    createProject,
    createProjectAndMove,
    renameProject,
    deleteProject,
    regenerateMessage,
    undoMessage
  }
}
