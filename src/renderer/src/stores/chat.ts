import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import type { ChatMessage, Chunk, Conversation, MessageStatus } from '@shared/types'
import { COPY } from '@shared/copy'
import { useSettingsStore } from './settings'
import { useLibraryStore } from './library'
import { useUiStore } from './ui'

export type ChatStatus = 'idle' | 'thinking' | 'streaming'

export interface LiveMessage {
  chapterTitle: string | null
  text: string
  streaming: boolean
}

type StreamMode = 'append' | 'regenerate'

interface StreamContext {
  token: number
  conversationId: string
  turnId: string
  chunk: Chunk
  codePoints: string[]
  shown: string
  shownCount: number
  cps: number
  last: number
  acc: number
  mode: StreamMode
  messageId?: string
  title?: string | null
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

let runToken = 0
let rafHandle: number | null = null
let streamCtx: StreamContext | null = null
let activeTurn: { conversationId: string; turnId: string } | null = null

function cancelAnimation(): void {
  if (rafHandle !== null) {
    cancelAnimationFrame(rafHandle)
    rafHandle = null
  }
}

export const useChatStore = defineStore('chat', () => {
  const settings = useSettingsStore()
  const library = useLibraryStore()
  const ui = useUiStore()

  const conversationId = ref<string | null>(null)
  const messages = ref<ChatMessage[]>([])
  const hasMore = ref(false)
  const loadingHistory = ref(false)
  const loaded = ref(false)
  const status = ref<ChatStatus>('idle')
  const bookEnd = ref(false)
  const live = ref<LiveMessage | null>(null)
  const regeneratingId = ref<string | null>(null)
  const error = ref<string | null>(null)
  const jumping = ref(false)

  const isBusy = computed(() => status.value !== 'idle')
  const latestMessage = computed<ChatMessage | null>(
    () => messages.value[messages.value.length - 1] ?? null
  )

  function resetState(): void {
    cancelAnimation()
    streamCtx = null
    activeTurn = null
    messages.value = []
    hasMore.value = false
    loadingHistory.value = false
    loaded.value = false
    status.value = 'idle'
    live.value = null
    regeneratingId.value = null
    error.value = null
    jumping.value = false
  }

  async function load(conversation: Conversation): Promise<void> {
    cancelAnimation()
    streamCtx = null
    activeTurn = null
    conversationId.value = conversation.id
    messages.value = []
    hasMore.value = false
    loaded.value = false
    status.value = 'idle'
    live.value = null
    regeneratingId.value = null
    bookEnd.value = conversation.progress >= 0.9999
    error.value = null
    jumping.value = false

    const page = await window.api.chat.history(conversation.id, null, 200)
    messages.value = page.messages
    hasMore.value = false
    loaded.value = true
    void window.api.conversations.touch(conversation.id)
  }

  async function discardTurn(convId: string, turnId: string): Promise<void> {
    try {
      const result = await window.api.chat.removeTurn(convId, turnId)
      if (result.removedMessageIds.length > 0) {
        const removed = new Set(result.removedMessageIds)
        messages.value = messages.value.filter((item) => !removed.has(item.id))
      }
      if (conversationId.value === convId) {
        const conversation = await window.api.conversations.get(convId)
        library.applyConversation(conversation)
        bookEnd.value = conversation.progress >= 0.9999
      }
    } catch {
      /* 草稿轮次清理失败时保留原状，避免误删消息 */
    }
  }

  function clearLocal(): void {
    messages.value = []
    hasMore.value = false
  }

  function startStream(context: StreamContext): void {
    streamCtx = context
    const defaultTitle = context.chunk.firstInChapter ? context.chunk.chapterTitle : null
    live.value = {
      chapterTitle: context.title !== undefined ? context.title : defaultTitle,
      text: '',
      streaming: true
    }
    status.value = 'streaming'

    if (!Number.isFinite(context.cps)) {
      context.shown = context.chunk.text
      context.shownCount = context.codePoints.length
      if (live.value) live.value.text = context.shown
      void finalize('complete')
      return
    }

    context.last = performance.now()
    const frame = (now: number): void => {
      if (!streamCtx || streamCtx.token !== runToken || status.value !== 'streaming') return
      const dt = Math.min(120, Math.max(0, now - streamCtx.last)) / 1000
      streamCtx.last = now
      streamCtx.acc += dt * streamCtx.cps
      const add = Math.floor(streamCtx.acc)
      if (add > 0) {
        streamCtx.acc -= add
        const nextCount = Math.min(streamCtx.codePoints.length, streamCtx.shownCount + add)
        if (nextCount > streamCtx.shownCount) {
          streamCtx.shown += streamCtx.codePoints.slice(streamCtx.shownCount, nextCount).join('')
          streamCtx.shownCount = nextCount
          if (live.value) live.value.text = streamCtx.shown
        }
      }
      if (streamCtx.shownCount >= streamCtx.codePoints.length) {
        void finalize('complete')
        return
      }
      rafHandle = requestAnimationFrame(frame)
    }
    rafHandle = requestAnimationFrame(frame)
  }

  async function finalize(finalStatus: MessageStatus): Promise<void> {
    const context = streamCtx
    if (!context) {
      live.value = null
      regeneratingId.value = null
      return
    }
    streamCtx = null
    cancelAnimation()
    const content = context.shown
    const convId = context.conversationId
    const chunk = context.chunk
    if (live.value) live.value.streaming = false

    if (context.mode === 'regenerate') {
      live.value = null
      regeneratingId.value = null
      status.value = 'idle'
      return
    }

    if (!content) {
      live.value = null
      if (activeTurn?.turnId === context.turnId) activeTurn = null
      await discardTurn(convId, context.turnId)
      status.value = 'idle'
      return
    }

    try {
      const result = await window.api.chat.commit({
        conversationId: convId,
        turnId: context.turnId,
        chapterIndex: chunk.chapterIndex,
        startOffset: chunk.startOffset,
        content,
        chapterTitle: chunk.chapterTitle,
        firstInChapter: chunk.firstInChapter,
        status: finalStatus
      })
      if (activeTurn?.turnId === context.turnId) activeTurn = null
      if (conversationId.value === convId) {
        if (result.removedMessageIds.length > 0) {
          const removed = new Set(result.removedMessageIds)
          messages.value = messages.value.filter((item) => !removed.has(item.id))
        }
        messages.value.push(result.message)
        live.value = null
        bookEnd.value = chunk.bookEnd
        library.applyConversation(result.conversation)
        if (chunk.bookEnd) {
          ui.toast(COPY.chat.bookEnd, 'success')
        }
      }
    } catch (err) {
      live.value = null
      if (activeTurn?.turnId === context.turnId) activeTurn = null
      await discardTurn(convId, context.turnId)
      ui.toast((err as Error).message || '保存阅读进度失败', 'error')
    } finally {
      status.value = 'idle'
    }
  }

  async function send(text: string, isContinue = false): Promise<void> {
    if (status.value !== 'idle') return
    const convId = conversationId.value
    if (!convId) {
      ui.toast(COPY.composer.noConversationTip)
      return
    }
    if (bookEnd.value) {
      ui.toast(COPY.chat.bookEnd)
      return
    }
    let content = (text ?? '').trim()
    if (!content) {
      if (!isContinue) return
      content = settings.settings.defaultPrompt.trim() || '继续'
    }

    const token = ++runToken
    error.value = null
    regeneratingId.value = null
    let turnId: string | null = null

    try {
      const userMessage = await window.api.chat.addUserMessage(convId, content)
      turnId = userMessage.turnId
      if (token !== runToken || conversationId.value !== convId || !turnId) {
        if (turnId) await discardTurn(convId, turnId)
        return
      }
      activeTurn = { conversationId: convId, turnId }
      messages.value.push(userMessage)
      status.value = 'thinking'

      const delay = settings.settings.thinkingDelay ? 360 + Math.random() * 380 : 40
      await sleep(delay)
      if (token !== runToken || conversationId.value !== convId) {
        await discardTurn(convId, turnId)
        return
      }

      const chunk = await window.api.chat.acquireChunk(convId)
      if (token !== runToken || conversationId.value !== convId) {
        await discardTurn(convId, turnId)
        return
      }

      if (chunk.bookEnd && !chunk.text) {
        status.value = 'idle'
        bookEnd.value = true
        activeTurn = null
        await discardTurn(convId, turnId)
        ui.toast(COPY.chat.bookEnd, 'success')
        return
      }

      startStream({
        token,
        conversationId: convId,
        turnId,
        chunk,
        codePoints: Array.from(chunk.text),
        shown: '',
        shownCount: 0,
        cps: settings.resolveCps(),
        last: 0,
        acc: 0,
        mode: 'append'
      })
    } catch (err) {
      status.value = 'idle'
      live.value = null
      error.value = (err as Error).message
      if (activeTurn?.turnId === turnId) activeTurn = null
      if (turnId) await discardTurn(convId, turnId)
      ui.toast((err as Error).message || '获取正文失败', 'error')
    }
  }

  async function haltCurrent(): Promise<void> {
    runToken++
    if (streamCtx) {
      cancelAnimation()
      await finalize('stopped')
      return
    }
    cancelAnimation()
    status.value = 'idle'
    live.value = null
    regeneratingId.value = null
    const turn = activeTurn
    activeTurn = null
    if (turn) await discardTurn(turn.conversationId, turn.turnId)
  }

  async function jumpToChapter(target: {
    chapterIndex: number
    charOffset: number
    title: string
  }): Promise<boolean> {
    const convId = conversationId.value
    if (!convId || jumping.value) return false
    jumping.value = true
    let turnId: string | null = null
    try {
      await haltCurrent()
      if (conversationId.value !== convId) return false
      status.value = 'thinking'

      const result = await window.api.chat.jumpToChapter({
        conversationId: convId,
        chapterIndex: target.chapterIndex,
        charOffset: target.charOffset,
        message: COPY.toc.jumpMessage(target.title)
      })
      if (conversationId.value !== convId) return false
      turnId = result.message.turnId
      if (!turnId) {
        status.value = 'idle'
        return false
      }
      activeTurn = { conversationId: convId, turnId }
      messages.value.push(result.message)
      library.applyConversation(result.conversation)
      bookEnd.value = false

      const token = ++runToken
      const chunk = await window.api.chat.acquireChunk(convId)
      if (token !== runToken || conversationId.value !== convId) {
        await discardTurn(convId, turnId)
        return false
      }
      if (chunk.bookEnd && !chunk.text) {
        status.value = 'idle'
        bookEnd.value = true
        activeTurn = null
        await discardTurn(convId, turnId)
        ui.toast(COPY.chat.bookEnd, 'success')
        return true
      }

      let title: string | null = null
      if (chunk.firstInChapter) {
        const head = chunk.text.trimStart()
        const repeats = !!chunk.chapterTitle && head.startsWith(chunk.chapterTitle)
        const repeatsTarget = head.startsWith(target.title)
        title = repeats || repeatsTarget ? null : chunk.chapterTitle
      }

      startStream({
        token,
        conversationId: convId,
        turnId,
        chunk,
        codePoints: Array.from(chunk.text),
        shown: '',
        shownCount: 0,
        cps: settings.resolveCps(),
        last: 0,
        acc: 0,
        mode: 'append',
        title
      })
      return true
    } catch (err) {
      status.value = 'idle'
      live.value = null
      if (turnId) {
        if (activeTurn?.turnId === turnId) activeTurn = null
        await discardTurn(convId, turnId)
      }
      ui.toast((err as Error).message || COPY.toc.jumpFailed, 'error')
      return false
    } finally {
      jumping.value = false
    }
  }

  async function regenerate(message: ChatMessage): Promise<void> {
    if (status.value !== 'idle' || !conversationId.value) return
    if (message.role !== 'assistant' || message.conversationId !== conversationId.value) return
    const convId = conversationId.value
    const token = ++runToken
    error.value = null
    try {
      const range = await window.api.chat.regenerateRange(message.id)
      if (token !== runToken || conversationId.value !== convId) return
      regeneratingId.value = message.id
      startStream({
        token,
        conversationId: convId,
        turnId: '',
        chunk: {
          chapterIndex: range.chapterIndex,
          startOffset: range.startOffset,
          endOffset: range.endOffset,
          text: range.text,
          chapterTitle: range.chapterTitle ?? '',
          firstInChapter: !!range.chapterTitle,
          bookEnd: bookEnd.value,
          totalChapters: library.activeConversation?.totalChapters ?? 0
        },
        codePoints: Array.from(range.text),
        shown: '',
        shownCount: 0,
        cps: settings.resolveCps(),
        last: 0,
        acc: 0,
        mode: 'regenerate',
        messageId: message.id
      })
    } catch (err) {
      status.value = 'idle'
      regeneratingId.value = null
      live.value = null
      ui.toast((err as Error).message || COPY.chat.regenerateFailed, 'error')
    }
  }

  async function undoLast(message: ChatMessage): Promise<boolean> {
    if (status.value !== 'idle' || !conversationId.value) return false
    if (latestMessage.value?.id !== message.id || message.role !== 'assistant') return false
    try {
      const result = await window.api.chat.undoLast(conversationId.value, message.id)
      const removed = new Set(result.removedMessageIds)
      messages.value = messages.value.filter((item) => !removed.has(item.id))
      library.applyConversation(result.conversation)
      bookEnd.value = result.conversation.progress >= 0.9999
      return true
    } catch (err) {
      ui.toast((err as Error).message, 'error')
      return false
    }
  }

  async function stop(): Promise<void> {
    if (jumping.value) return
    if (status.value === 'thinking') {
      runToken++
      status.value = 'idle'
      regeneratingId.value = null
      live.value = null
      const turn = activeTurn
      activeTurn = null
      if (turn) await discardTurn(turn.conversationId, turn.turnId)
      return
    }
    if (status.value === 'streaming') {
      if (!streamCtx) return
      await finalize('stopped')
    }
  }

  return {
    conversationId,
    messages,
    hasMore,
    loadingHistory,
    loaded,
    status,
    bookEnd,
    live,
    regeneratingId,
    error,
    jumping,
    isBusy,
    latestMessage,
    load,
    clearLocal,
    send,
    jumpToChapter,
    regenerate,
    undoLast,
    stop,
    resetState
  }
})
