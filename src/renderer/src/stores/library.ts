import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import type { Book, Conversation, ImportResponse, Project } from '@shared/types'

export interface DraftChat {
  id: string
  projectId: string | null
  text: string
}

let draftSeq = 0
function nextDraftId(): string {
  draftSeq += 1
  return `draft-${Date.now()}-${draftSeq}`
}

export const useLibraryStore = defineStore('library', () => {
  const books = ref<Book[]>([])
  const conversations = ref<Conversation[]>([])
  const projects = ref<Project[]>([])
  const activeConversationId = ref<string | null>(null)
  const draft = ref<DraftChat | null>(null)
  const contextProjectId = ref<string | null>(null)
  const pendingComposerText = ref<string | null>(null)
  const loading = ref(false)

  const activeConversation = computed<Conversation | null>(
    () => conversations.value.find((c) => c.id === activeConversationId.value) ?? null
  )
  const isDraft = computed(() => !!draft.value && !activeConversation.value)
  const activeBook = computed<Book | null>(() => {
    const conv = activeConversation.value
    if (!conv) return null
    return books.value.find((b) => b.id === conv.bookId) ?? null
  })
  const activeProject = computed<Project | null>(() => {
    const conv = activeConversation.value
    if (!conv?.projectId) return null
    return projects.value.find((p) => p.id === conv.projectId) ?? null
  })
  const currentProject = computed<Project | null>(() => {
    if (isDraft.value) {
      const id = draft.value?.projectId
      return id ? (projects.value.find((p) => p.id === id) ?? null) : null
    }
    return activeProject.value
  })
  const lastConversation = computed<Conversation | null>(() => {
    const sorted = [...conversations.value].sort((a, b) => b.updatedAt - a.updatedAt)
    return sorted[0] ?? null
  })

  async function refreshBooks(): Promise<void> {
    books.value = await window.api.library.list()
  }

  async function refreshConversations(): Promise<void> {
    conversations.value = await window.api.conversations.list()
  }

  async function refreshProjects(): Promise<void> {
    projects.value = await window.api.projects.list()
  }

  async function refreshAll(): Promise<void> {
    loading.value = true
    try {
      const [b, c, p] = await Promise.all([
        window.api.library.list(),
        window.api.conversations.list(),
        window.api.projects.list()
      ])
      books.value = b
      conversations.value = c
      projects.value = p
    } finally {
      loading.value = false
    }
  }

  function setActive(id: string | null): void {
    activeConversationId.value = id
    if (id) draft.value = null
  }

  function startDraft(projectId?: string | null): DraftChat {
    activeConversationId.value = null
    const draftChat: DraftChat = {
      id: nextDraftId(),
      projectId: projectId === undefined ? contextProjectId.value : projectId,
      text: ''
    }
    draft.value = draftChat
    return draftChat
  }

  function clearDraft(): void {
    draft.value = null
  }

  function setDraftProject(projectId: string | null): void {
    if (draft.value) draft.value.projectId = projectId
  }

  function setDraftText(text: string): void {
    if (draft.value) draft.value.text = text
  }

  function setContextProject(projectId: string | null): void {
    contextProjectId.value = projectId
  }

  function takePendingText(): string | null {
    const text = pendingComposerText.value
    pendingComposerText.value = null
    return text
  }

  function applyBook(book: Book): void {
    const index = books.value.findIndex((item) => item.id === book.id)
    if (index >= 0) books.value.splice(index, 1, book)
    else books.value.unshift(book)
  }

  function applyConversation(conversation: Conversation): void {
    const index = conversations.value.findIndex((item) => item.id === conversation.id)
    if (index >= 0) conversations.value.splice(index, 1, conversation)
    else conversations.value.unshift(conversation)
  }

  function removeConversationLocal(id: string): void {
    conversations.value = conversations.value.filter((item) => item.id !== id)
    if (activeConversationId.value === id) activeConversationId.value = null
  }

  async function importPaths(paths: string[]): Promise<ImportResponse> {
    const result = await window.api.library.importPaths(paths)
    await refreshAll()
    return result
  }

  async function createConversation(
    bookId: string,
    title?: string,
    projectId?: string | null
  ): Promise<Conversation> {
    const conv = await window.api.conversations.create(bookId, title, projectId)
    await refreshConversations()
    await refreshProjects()
    return conv
  }

  async function renameConversation(id: string, title: string): Promise<Conversation> {
    const conv = await window.api.conversations.rename(id, title)
    applyConversation(conv)
    return conv
  }

  async function removeConversation(id: string): Promise<void> {
    await window.api.conversations.remove(id)
    removeConversationLocal(id)
    await refreshProjects()
  }

  async function clearMessages(id: string): Promise<void> {
    await window.api.conversations.clearMessages(id)
    await refreshConversations()
  }

  async function startOver(id: string): Promise<Conversation> {
    const conv = await window.api.conversations.startOver(id)
    applyConversation(conv)
    return conv
  }

  async function jumpToChapter(id: string, chapterIndex: number): Promise<Conversation> {
    const conv = await window.api.conversations.jumpToChapter(id, chapterIndex)
    applyConversation(conv)
    return conv
  }

  async function removeBook(bookId: string): Promise<void> {
    await window.api.library.deleteBook(bookId)
    if (activeConversation.value?.bookId === bookId) activeConversationId.value = null
    await refreshAll()
  }

  async function createProject(name: string): Promise<Project> {
    const project = await window.api.projects.create(name)
    await refreshProjects()
    return project
  }

  async function renameProject(id: string, name: string): Promise<Project> {
    const project = await window.api.projects.rename(id, name)
    await refreshProjects()
    return project
  }

  async function removeProject(id: string): Promise<void> {
    await window.api.projects.remove(id)
    await refreshAll()
  }

  async function moveProject(id: string, delta: number): Promise<void> {
    projects.value = await window.api.projects.move(id, delta)
  }

  async function setPinned(id: string, pinned: boolean): Promise<Conversation> {
    const conv = await window.api.conversations.setPinned(id, pinned)
    applyConversation(conv)
    return conv
  }

  async function setArchived(id: string, archived: boolean): Promise<Conversation> {
    const conv = await window.api.conversations.setArchived(id, archived)
    applyConversation(conv)
    await refreshProjects()
    return conv
  }

  async function moveConversationToProject(
    id: string,
    projectId: string | null
  ): Promise<Conversation> {
    const conv = await window.api.conversations.moveToProject(id, projectId)
    applyConversation(conv)
    await refreshProjects()
    return conv
  }

  return {
    books,
    conversations,
    projects,
    activeConversationId,
    draft,
    contextProjectId,
    pendingComposerText,
    loading,
    activeConversation,
    isDraft,
    activeBook,
    activeProject,
    currentProject,
    lastConversation,
    refreshBooks,
    refreshConversations,
    refreshProjects,
    refreshAll,
    setActive,
    applyBook,
    applyConversation,
    importPaths,
    createConversation,
    renameConversation,
    removeConversation,
    clearMessages,
    startOver,
    jumpToChapter,
    removeBook,
    createProject,
    renameProject,
    removeProject,
    moveProject,
    setPinned,
    setArchived,
    moveConversationToProject,
    startDraft,
    clearDraft,
    setDraftProject,
    setDraftText,
    setContextProject,
    takePendingText
  }
})
