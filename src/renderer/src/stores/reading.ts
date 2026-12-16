import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import type { Conversation, ReaderChapter, ReflowAnchor } from '@shared/types'
import { COPY } from '@shared/copy'
import { useLibraryStore } from './library'

interface OriginalTarget {
  page: number
  offset: number
  highlight: { x: number; y: number; width: number; height: number } | null
}

interface ReflowTarget {
  chapterIndex: number
  charOffset: number
}

/**
 * 沉浸阅读：当前会话的一种视图，与聊天共享同一条阅读进度
 * （chapterIndex / charOffset 为唯一真相）。连续滚动跨章加载，
 * 滚动时按段落级偏移回写进度，全程不写消息。
 */
export const useReadingStore = defineStore('reading', () => {
  const library = useLibraryStore()

  const open = ref(false)
  const mode = ref<'text' | 'pdf' | 'reflow'>('text')
  const conversationId = ref<string | null>(null)
  const bookId = ref<string | null>(null)
  const chapters = ref<ReaderChapter[]>([])
  const loadingInitial = ref(false)
  const loadingNext = ref(false)
  const loadingPrev = ref(false)
  const reachedStart = ref(false)
  const reachedEnd = ref(false)
  const error = ref<string | null>(null)
  const initialOffset = ref(0)
  const inited = ref(false)
  const originalTarget = ref<OriginalTarget | null>(null)
  const reflowTarget = ref<ReflowTarget | null>(null)
  const reflowReturn = ref<ReflowTarget | null>(null)

  let gen = 0
  let saveTimer: number | null = null
  let pending: { chapterIndex: number; charOffset: number } | null = null
  let lastSaved: { chapterIndex: number; charOffset: number } | null = null

  const totalChapters = computed(
    () => chapters.value[0]?.totalChapters ?? library.activeConversation?.totalChapters ?? 0
  )

  function clearSave(): void {
    if (saveTimer !== null) {
      window.clearTimeout(saveTimer)
      saveTimer = null
    }
    pending = null
    lastSaved = null
  }

  function resetData(): void {
    chapters.value = []
    loadingInitial.value = false
    loadingNext.value = false
    loadingPrev.value = false
    reachedStart.value = false
    reachedEnd.value = false
    error.value = null
    inited.value = false
  }

  async function enter(conversation: Conversation): Promise<void> {
    gen++
    const token = gen
    clearSave()
    resetData()
    conversationId.value = conversation.id
    bookId.value = conversation.bookId
    originalTarget.value = null
    reflowTarget.value = null
    reflowReturn.value = null
    if (conversation.bookFormat === 'pdf') {
      mode.value = 'pdf'
      if (conversation.readingMode === 'reflow') {
        try {
          const status = await window.api.reflow.status(conversation.bookId)
          if (token !== gen) return
          if (status.hasArtifact) mode.value = 'reflow'
        } catch {
          /* 产物不可用时回退原版 */
        }
      }
      if (token !== gen) return
      open.value = true
      inited.value = true
      return
    }
    mode.value = 'text'
    open.value = true
    initialOffset.value = conversation.charOffset
    loadingInitial.value = true
    try {
      const chapter = await window.api.reader.chapter(
        conversation.id,
        conversation.chapterIndex,
        'forward'
      )
      if (token !== gen) return
      if (!chapter) {
        error.value = COPY.reading.empty
        reachedEnd.value = true
        return
      }
      // 起始章节可能因跳过空章/目录页而前移，此时进度归零
      if (chapter.index !== conversation.chapterIndex) initialOffset.value = 0
      chapters.value = [chapter]
      reachedStart.value = chapter.index <= 0
      reachedEnd.value = chapter.index >= chapter.totalChapters - 1
    } catch (err) {
      if (token === gen) error.value = (err as Error).message || COPY.reading.loadFailed
    } finally {
      if (token === gen) {
        loadingInitial.value = false
        inited.value = true
      }
    }
  }

  async function loadNext(): Promise<void> {
    if (!open.value || loadingNext.value || reachedEnd.value) return
    const last = chapters.value[chapters.value.length - 1]
    if (!last || !conversationId.value) return
    const token = gen
    loadingNext.value = true
    try {
      const chapter = await window.api.reader.chapter(
        conversationId.value,
        last.index + 1,
        'forward'
      )
      if (token !== gen) return
      if (!chapter) {
        reachedEnd.value = true
        return
      }
      if (!chapters.value.some((item) => item.index === chapter.index)) {
        chapters.value.push(chapter)
      }
      reachedEnd.value = chapter.index >= chapter.totalChapters - 1
    } catch {
      /* 保留下次滚动重试 */
    } finally {
      if (token === gen) loadingNext.value = false
    }
  }

  async function loadPrev(): Promise<void> {
    if (!open.value || loadingPrev.value || reachedStart.value) return
    const first = chapters.value[0]
    if (!first || !conversationId.value) return
    const token = gen
    loadingPrev.value = true
    try {
      const chapter = await window.api.reader.chapter(
        conversationId.value,
        first.index - 1,
        'backward'
      )
      if (token !== gen) return
      if (!chapter) {
        reachedStart.value = true
        return
      }
      if (!chapters.value.some((item) => item.index === chapter.index)) {
        chapters.value.unshift(chapter)
      }
      reachedStart.value = chapter.index <= 0
    } catch {
      /* 保留下次滚动重试 */
    } finally {
      if (token === gen) loadingPrev.value = false
    }
  }

  function queueSave(chapterIndex: number, charOffset: number): void {
    if (!open.value || !conversationId.value) return
    pending = { chapterIndex, charOffset }
    if (saveTimer !== null) window.clearTimeout(saveTimer)
    saveTimer = window.setTimeout(() => {
      saveTimer = null
      void flush()
    }, 400)
  }

  async function flush(): Promise<void> {
    if (saveTimer !== null) {
      window.clearTimeout(saveTimer)
      saveTimer = null
    }
    const snapshot = pending
    pending = null
    if (!snapshot || !conversationId.value) return
    if (
      lastSaved &&
      lastSaved.chapterIndex === snapshot.chapterIndex &&
      lastSaved.charOffset === snapshot.charOffset
    ) {
      return
    }
    const target = conversationId.value
    try {
      const conversation = await window.api.reader.saveProgress(
        target,
        snapshot.chapterIndex,
        snapshot.charOffset
      )
      lastSaved = snapshot
      library.applyConversation(conversation)
    } catch {
      /* 保存失败不打断阅读，后续滚动会重试 */
    }
  }

  async function saveReflowProgress(
    chapterIndex: number,
    charOffset: number,
    page: number,
    offset: number,
    lowConfidence?: boolean
  ): Promise<void> {
    if (!conversationId.value) return
    try {
      const conversation = await window.api.reflow.saveProgress(conversationId.value, {
        mode: 'reflow',
        chapterIndex,
        charOffset,
        page,
        offset,
        lowConfidence
      })
      library.applyConversation(conversation)
    } catch {
      /* 进度保存失败不打断阅读 */
    }
  }

  async function persistMode(
    next: 'original' | 'reflow',
    anchor: ReflowAnchor
  ): Promise<void> {
    if (!conversationId.value) return
    try {
      const conversation = await window.api.reflow.saveProgress(conversationId.value, {
        mode: next,
        chapterIndex: anchor.chapterIndex,
        charOffset: anchor.charOffset,
        page: anchor.page,
        offset: anchor.offset
      })
      library.applyConversation(conversation)
    } catch {
      /* 模式记录失败不影响当前阅读 */
    }
  }

  async function switchMode(
    next: 'original' | 'reflow',
    anchor: ReflowAnchor
  ): Promise<boolean> {
    if (mode.value === 'text' || mode.value === next) return false
    if (next === 'reflow') {
      reflowTarget.value = { chapterIndex: anchor.chapterIndex, charOffset: anchor.charOffset }
      reflowReturn.value = null
    } else {
      originalTarget.value = { page: anchor.page, offset: anchor.offset, highlight: null }
      reflowReturn.value = null
    }
    mode.value = next === 'reflow' ? 'reflow' : 'pdf'
    await persistMode(next, anchor)
    return true
  }

  /** 从重排进入临时原页对照，保留返回入口且不覆盖重排阅读位置。 */
  function viewOriginal(
    anchor: ReflowAnchor,
    highlight: { x: number; y: number; width: number; height: number } | null,
    current: ReflowTarget
  ): void {
    reflowReturn.value = { ...current }
    originalTarget.value = { page: anchor.page, offset: anchor.offset, highlight }
    mode.value = 'pdf'
  }

  function returnToReflow(): void {
    if (!reflowReturn.value) return
    reflowTarget.value = { ...reflowReturn.value }
    reflowReturn.value = null
    originalTarget.value = null
    mode.value = 'reflow'
  }

  /** 主动结束原页对照：清除返回入口，并把原版记录为上次有效模式。 */
  function endComparison(anchor: ReflowAnchor): void {
    reflowReturn.value = null
    originalTarget.value = null
    void persistMode('original', anchor)
  }

  function clearOriginalTarget(): void {
    originalTarget.value = null
  }

  async function leave(): Promise<void> {
    if (mode.value === 'text') await flush()
    gen++
    open.value = false
    mode.value = 'text'
    conversationId.value = null
    bookId.value = null
    originalTarget.value = null
    reflowTarget.value = null
    reflowReturn.value = null
    clearSave()
    resetData()
  }

  return {
    open,
    mode,
    conversationId,
    bookId,
    chapters,
    loadingInitial,
    loadingNext,
    loadingPrev,
    reachedStart,
    reachedEnd,
    error,
    initialOffset,
    inited,
    totalChapters,
    originalTarget,
    reflowTarget,
    reflowReturn,
    enter,
    leave,
    loadNext,
    loadPrev,
    queueSave,
    flush,
    switchMode,
    viewOriginal,
    returnToReflow,
    endComparison,
    clearOriginalTarget,
    saveReflowProgress
  }
})
