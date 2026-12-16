<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import AppIcon from '../common/AppIcon.vue'
import MessageItem from './MessageItem.vue'
import EmptyState from './EmptyState.vue'
import { useLibraryStore } from '../../stores/library'
import { useChatStore } from '../../stores/chat'
import { useReadingStore } from '../../stores/reading'
import { useUiStore } from '../../stores/ui'
import { useConversationActions } from '../../composables/useConversationActions'
import { COPY } from '@shared/copy'
import type { ChatMessage } from '@shared/types'
import type { MenuItem } from '../../stores/ui'

const library = useLibraryStore()
const chat = useChatStore()
const reading = useReadingStore()
const ui = useUiStore()
const actions = useConversationActions()

const isPdf = computed(() => library.activeConversation?.bookFormat === 'pdf')

async function startReading(): Promise<void> {
  const conversation = library.activeConversation
  if (!conversation) return
  if (chat.isBusy) await chat.stop()
  await reading.enter(conversation)
}

const scroller = ref<HTMLElement>()
const follow = ref(true)
let lastTop = 0
let programmatic = false
let prevCount = 0
const resizeObserver = new ResizeObserver(() => {
  if (follow.value) nextTick(scrollToBottom)
})

const hasConversation = computed(() => !!library.activeConversation)

function draftPickBook(event: MouseEvent): void {
  if (library.books.length === 0) {
    void actions.importAndAttachDraft()
    return
  }
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
  const items: MenuItem[] = [{ section: COPY.chat.draftPickBook }]
  for (const book of library.books) {
    items.push({
      label: book.title,
      icon: book.format !== 'txt' ? 'bookOpen' : 'fileText',
      hint: book.format.toUpperCase(),
      action: () => {
        void actions.selectBookForDraft(book.id)
      }
    })
  }
  items.push({ divider: true })
  items.push({
    label: COPY.chat.draftImportBook,
    icon: 'filePlus',
    action: () => {
      void actions.importAndAttachDraft()
    }
  })
  ui.openMenu(rect.left, rect.bottom + 6, items)
}

const showStart = computed(
  () =>
    hasConversation.value &&
    chat.loaded &&
    chat.messages.length === 0 &&
    !chat.live &&
    chat.status === 'idle' &&
    !chat.bookEnd
)

const visibleMessages = computed(() =>
  chat.regeneratingId
    ? chat.messages.filter((message) => message.id !== chat.regeneratingId)
    : chat.messages
)

type Row =
  | { type: 'divider'; key: string; label: string }
  | { type: 'msg'; key: string; msg: ChatMessage }

const rows = computed<Row[]>(() => {
  const out: Row[] = []
  let prev: ChatMessage | null = null
  for (const msg of visibleMessages.value) {
    const showDivider =
      !prev ||
      msg.createdAt - prev.createdAt > 10 * 60 * 1000 ||
      new Date(msg.createdAt).toDateString() !== new Date(prev.createdAt).toDateString()
    if (showDivider) {
      out.push({ type: 'divider', key: `d-${msg.id}`, label: formatStamp(msg.createdAt) })
    }
    out.push({ type: 'msg', key: msg.id, msg })
    prev = msg
  }
  return out
})

const latestAssistantId = computed(() => {
  const latest = chat.latestMessage
  return latest?.role === 'assistant' ? latest.id : null
})

const showBack = computed(
  () => hasConversation.value && !follow.value && (chat.messages.length > 0 || !!chat.live)
)

function formatStamp(ts: number): string {
  const d = new Date(ts)
  const now = new Date()
  const pad = (n: number): string => String(n).padStart(2, '0')
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`
  const dayDiff = Math.floor(
    (new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime() -
      new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()) /
      86400000
  )
  if (dayDiff === 0) return `${COPY.chat.today} ${time}`
  if (dayDiff === 1) return `${COPY.chat.yesterday} ${time}`
  if (d.getFullYear() === now.getFullYear()) {
    return `${d.getMonth() + 1}月${d.getDate()}日 ${time}`
  }
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`
}

function scrollToBottom(): void {
  const el = scroller.value
  if (!el) return
  programmatic = true
  el.scrollTop = el.scrollHeight
  lastTop = el.scrollTop
  requestAnimationFrame(() => {
    programmatic = false
  })
}

function maybeScroll(): void {
  if (!follow.value) return
  nextTick(scrollToBottom)
}

function handleScroll(): void {
  const el = scroller.value
  if (!el) return
  const top = el.scrollTop
  const near = el.scrollHeight - top - el.clientHeight < 120
  if (!programmatic && top < lastTop - 2) follow.value = false
  if (near) follow.value = true
  lastTop = top
}

function handleWheel(event: WheelEvent): void {
  if (event.deltaY < 0) follow.value = false
}

function jumpToBottom(): void {
  follow.value = true
  scrollToBottom()
}

async function regenerate(message: ChatMessage): Promise<void> {
  if (chat.isBusy) return
  await actions.regenerateMessage(message)
}

async function undo(message: ChatMessage): Promise<void> {
  if (chat.isBusy) return
  const ok = await ui.confirm({
    title: COPY.chat.undoConfirmTitle,
    message: COPY.chat.undoConfirmMessage,
    confirmText: COPY.chat.undo,
    danger: true
  })
  if (!ok) return
  await actions.undoMessage(message)
}

watch(
  () => chat.conversationId,
  () => {
    follow.value = true
    prevCount = 0
    nextTick(scrollToBottom)
  }
)

watch(
  () => chat.messages.length,
  (count) => {
    if (count > prevCount) {
      const last = chat.messages[chat.messages.length - 1]
      if (last?.role === 'user') follow.value = true
    }
    prevCount = count
    maybeScroll()
  }
)

watch(
  () => chat.live?.text,
  () => maybeScroll()
)

watch(
  () => chat.status,
  (value) => {
    if (value === 'thinking') {
      follow.value = true
      maybeScroll()
      return
    }
    maybeScroll()
  }
)

watch(
  () => [chat.bookEnd, chat.regeneratingId] as const,
  () => maybeScroll()
)

watch(
  scroller,
  (el) => {
    resizeObserver.disconnect()
    if (el) resizeObserver.observe(el)
  },
  { flush: 'post' }
)

onMounted(() => {
  if (scroller.value) resizeObserver.observe(scroller.value)
  nextTick(scrollToBottom)
})

onBeforeUnmount(() => {
  resizeObserver.disconnect()
})
</script>

<template>
  <div class="chat-view">
    <div v-if="library.isDraft" class="empty-wrap">
      <div class="draft-state">
        <div class="conv-start-mark">
          <AppIcon name="pencil" :size="22" />
        </div>
        <h2 class="conv-start-title">{{ COPY.chat.draftTitle }}</h2>
        <p class="conv-start-sub">{{ COPY.chat.draftSub }}</p>
        <div class="draft-actions">
          <button class="btn primary" @click="draftPickBook">
            <AppIcon name="bookOpen" :size="16" />
            {{ COPY.chat.draftPickBook }}
          </button>
          <button class="btn" @click="actions.importAndAttachDraft()">
            <AppIcon name="filePlus" :size="15" />
            {{ COPY.chat.draftImportBook }}
          </button>
        </div>
        <p v-if="library.currentProject" class="draft-project">
          {{ COPY.chat.draftProjectHint }} · {{ library.currentProject.name }}
        </p>
      </div>
    </div>

    <div v-else-if="!hasConversation" class="empty-wrap">
      <EmptyState />
    </div>

    <div v-else class="stage">
      <div v-if="showStart && isPdf" class="conv-start">
        <div class="conv-start-mark">
          <AppIcon name="fileText" :size="22" />
        </div>
        <h2 class="conv-start-title">{{ COPY.pdf.readTitle }}</h2>
        <p class="conv-start-sub">{{ COPY.pdf.readSub }}</p>
        <button class="btn primary" data-pdf-start @click="startReading">
          <AppIcon name="bookOpen" :size="16" />
          {{ COPY.pdf.startReading }}
        </button>
      </div>
      <div v-else-if="showStart" class="conv-start">
        <div class="conv-start-mark">
          <AppIcon name="bookOpen" :size="22" />
        </div>
        <h2 class="conv-start-title">{{ COPY.chat.startTitle }}</h2>
        <p class="conv-start-sub">{{ COPY.chat.startSub }}</p>
      </div>

      <div
        ref="scroller"
        class="scroller scroll-thin"
        data-chat-scroller
        @scroll="handleScroll"
        @wheel="handleWheel"
      >
        <div class="thread">
          <template v-for="row in rows" :key="row.key">
            <div v-if="row.type === 'divider'" class="time-divider">
              <span>{{ row.label }}</span>
            </div>
            <MessageItem
              v-else
              :role="row.msg.role"
              :content="row.msg.content"
              :chapter-title="row.msg.chapterTitle"
              :stopped="row.msg.status === 'stopped'"
              :latest="row.msg.id === latestAssistantId"
              :busy="chat.isBusy"
              @regenerate="regenerate(row.msg)"
              @undo="undo(row.msg)"
            />
          </template>

          <div v-if="chat.status === 'thinking'" class="thinking">
            <span class="dot" />
            <span class="dot" />
            <span class="dot" />
            <span class="thinking-label">{{ COPY.chat.thinking }}</span>
          </div>

          <MessageItem
            v-if="chat.live"
            role="assistant"
            :content="chat.live.text"
            :chapter-title="chat.live.chapterTitle"
            :streaming="chat.live.streaming"
            :regenerating="!!chat.regeneratingId"
          />

          <div v-if="chat.bookEnd" class="end-notice">
            <AppIcon name="check" :size="14" />
            <span>{{ COPY.chat.bookEnd }}</span>
          </div>

          <div class="thread-bottom" />
        </div>
      </div>

      <transition name="fade">
        <button
          v-if="showBack"
          class="scroll-down"
          :aria-label="COPY.chat.backToBottom"
          v-tip="COPY.chat.backToBottom"
          data-back-to-bottom
          @click="jumpToBottom"
        >
          <AppIcon name="chevronDown" :size="18" />
        </button>
      </transition>
    </div>
  </div>
</template>

<style scoped>
.chat-view {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
  min-width: 0;
  background: var(--bg-main);
}
.empty-wrap {
  flex: 1;
  min-height: 0;
  overflow: hidden;
}
.draft-state {
  height: 100%;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 0 32px 6vh;
  text-align: center;
}
.draft-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 20px;
}
.draft-project {
  margin: 16px 0 0;
  font-size: var(--text-xs);
  color: var(--text-tertiary);
}
.stage {
  position: relative;
  flex: 1;
  min-height: 0;
}
.conv-start {
  position: absolute;
  inset: 0 0 168px;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 0 32px;
  text-align: center;
  pointer-events: none;
}
.conv-start .btn {
  pointer-events: auto;
}
.conv-start-mark {
  width: 48px;
  height: 48px;
  border-radius: 14px;
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--bg-inset);
  border: 1px solid var(--border-subtle);
  color: var(--text-tertiary);
  margin-bottom: 14px;
}
.conv-start-title {
  margin: 0 0 6px;
  font-size: 16px;
  font-weight: 600;
  color: var(--text-primary);
}
.conv-start-sub {
  margin: 0;
  font-size: var(--text-sm);
  line-height: 1.6;
  color: var(--text-tertiary);
}
.scroller {
  height: 100%;
  overflow-y: auto;
  overflow-x: hidden;
}
.thread {
  max-width: var(--content-max);
  margin: 0 auto;
  padding: 16px var(--content-padding-x) 20px;
  min-height: 100%;
}
.load-more {
  display: flex;
  justify-content: center;
  padding: 2px 0 14px;
}
.load-btn {
  font-size: var(--text-xs);
  color: var(--text-tertiary);
  padding: 4px 12px;
  border-radius: var(--radius-pill);
}
.load-btn:hover {
  background: var(--bg-hover);
  color: var(--text-secondary);
}
.load-btn:disabled {
  opacity: 0.6;
  cursor: default;
}
.time-divider {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 18px 0 12px;
  color: var(--text-quaternary);
  font-size: var(--text-2xs);
  letter-spacing: 0.2px;
}
.time-divider::before,
.time-divider::after {
  content: '';
  flex: 1;
  height: 1px;
  background: var(--border-subtle);
}
.thinking {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 6px 2px 24px;
}
.dot {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: var(--text-tertiary);
  animation: bounce 1.2s ease-in-out infinite;
}
.dot:nth-child(2) {
  animation-delay: 0.15s;
}
.dot:nth-child(3) {
  animation-delay: 0.3s;
}
@keyframes bounce {
  0%,
  80%,
  100% {
    opacity: 0.35;
    transform: translateY(0);
  }
  40% {
    opacity: 1;
    transform: translateY(-3px);
  }
}
.thinking-label {
  margin-left: 7px;
  font-size: var(--text-2xs);
  color: var(--text-tertiary);
}
.end-notice {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  margin: 14px auto 4px;
  padding: 6px 14px;
  width: fit-content;
  border-radius: var(--radius-pill);
  background: var(--bg-inset);
  border: 1px solid var(--border-subtle);
  color: var(--text-secondary);
  font-size: var(--text-xs);
}
.thread-bottom {
  height: 6px;
}
.scroll-down {
  position: absolute;
  left: 50%;
  bottom: 14px;
  transform: translateX(-50%);
  width: 34px;
  height: 34px;
  border-radius: 50%;
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--bg-elevated);
  border: 1px solid var(--border);
  color: var(--text-secondary);
  box-shadow: var(--shadow-md);
}
.scroll-down:hover {
  color: var(--text-primary);
  border-color: var(--border-strong);
}
</style>
