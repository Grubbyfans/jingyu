<script setup lang="ts">
import { computed } from 'vue'
import AppIcon from '../common/AppIcon.vue'
import { useUiStore } from '../../stores/ui'
import { COPY } from '@shared/copy'

const props = defineProps<{
  role: 'user' | 'assistant'
  content: string
  chapterTitle?: string | null
  streaming?: boolean
  stopped?: boolean
  latest?: boolean
  regenerating?: boolean
  busy?: boolean
}>()

const emit = defineEmits<{
  (event: 'regenerate'): void
  (event: 'undo'): void
}>()

const ui = useUiStore()

const paragraphs = computed(() =>
  props.content
    .split('\n')
    .map((p) => p.replace(/[ \t\u3000]+$/g, '').trim())
    .filter((p) => p.length > 0)
)

const canUndo = computed(
  () => props.role === 'assistant' && props.latest && !props.streaming && !props.regenerating && !props.busy
)

async function copy(): Promise<void> {
  if (!props.content) return
  try {
    await navigator.clipboard.writeText(props.content)
    ui.toast(COPY.chat.copied, 'success', 1500)
  } catch {
    ui.toast(COPY.chat.copyFailed, 'error', 1800)
  }
}
</script>

<template>
  <div
    class="msg"
    :class="[role, { latest, streaming }]"
    :data-message-id="role"
  >
    <div class="msg-body">
      <template v-if="role === 'user'">
        <div class="bubble">{{ content }}</div>
      </template>
      <template v-else>
        <div class="assistant">
          <div v-if="chapterTitle && !streaming" class="chapter-title">{{ chapterTitle }}</div>
          <p v-for="(p, i) in paragraphs" :key="i" class="para">
            {{ p }}<span
              v-if="streaming && i === paragraphs.length - 1"
              class="caret"
              aria-hidden="true"
            />
          </p>
          <span v-if="streaming && paragraphs.length === 0" class="caret" aria-hidden="true" />
          <span v-if="stopped && !streaming" class="stopped">{{ COPY.chat.stopped }}</span>
        </div>
      </template>
    </div>

    <div v-if="!streaming && content" class="msg-tools" :class="role">
      <button class="tool" :aria-label="COPY.chat.copy" v-tip="COPY.chat.copy" @click="copy">
        <AppIcon name="copy" :size="14" />
      </button>
      <button
        v-if="role === 'assistant' && !regenerating"
        class="tool"
        :disabled="busy"
        :aria-label="COPY.chat.regenerate"
        v-tip="COPY.chat.regenerate"
        @click="emit('regenerate')"
      >
        <AppIcon name="refresh" :size="14" />
      </button>
      <button
        v-if="canUndo"
        class="tool"
        :aria-label="COPY.chat.undo"
        v-tip="COPY.chat.undo"
        @click="emit('undo')"
      >
        <AppIcon name="rotate" :size="14" />
      </button>
    </div>
  </div>
</template>

<style scoped>
.msg {
  display: flex;
  flex-direction: column;
  width: 100%;
  position: relative;
}
.msg.user {
  align-items: flex-end;
  margin: 22px 0 4px;
}
.msg.assistant {
  align-items: flex-start;
  margin: 4px 0 24px;
}
.msg-body {
  max-width: 100%;
  min-width: 0;
}
.msg.user .msg-body {
  max-width: 80%;
}
.bubble {
  padding: 9px 15px;
  border-radius: 18px 18px 6px 18px;
  background: var(--bg-user-bubble);
  color: var(--text-primary);
  font-size: var(--msg-font-size, 15px);
  line-height: 1.62;
  white-space: pre-wrap;
  word-break: break-word;
  user-select: text;
}
.assistant {
  width: 100%;
  color: var(--text-primary);
}
.chapter-title {
  font-size: var(--text-xs);
  font-weight: 600;
  letter-spacing: 0.2px;
  color: var(--text-tertiary);
  margin-bottom: 8px;
  user-select: text;
}
.para {
  margin: 0 0 0.78em;
  font-size: var(--msg-font-size, 15px);
  line-height: var(--msg-line-height, 1.75);
  color: var(--text-primary);
  white-space: pre-wrap;
  word-break: break-word;
  user-select: text;
}
.para:last-of-type {
  margin-bottom: 0;
}
.caret {
  display: inline-block;
  width: 2px;
  height: 1.02em;
  margin-left: 2px;
  vertical-align: -0.16em;
  background: var(--accent);
  border-radius: 1px;
  animation: blink 1s steps(2, start) infinite;
}
@keyframes blink {
  0%,
  50% {
    opacity: 1;
  }
  50.01%,
  100% {
    opacity: 0;
  }
}
.stopped {
  display: block;
  margin-top: 8px;
  font-size: var(--text-2xs);
  color: var(--text-tertiary);
}
.msg-tools {
  display: flex;
  align-items: center;
  gap: 2px;
  height: 26px;
  margin-top: 3px;
  opacity: 0;
  transform: translateY(-1px);
  transition: opacity var(--dur-fast) var(--ease), transform var(--dur-fast) var(--ease);
  pointer-events: none;
}
.msg.user .msg-tools {
  justify-content: flex-end;
  margin-top: 4px;
}
.msg:hover .msg-tools,
.msg:focus-within .msg-tools {
  opacity: 1;
  transform: none;
  pointer-events: auto;
}
.tool {
  width: 26px;
  height: 26px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 7px;
  color: var(--text-tertiary);
  transition: background var(--dur-fast) var(--ease), color var(--dur-fast) var(--ease);
}
.tool:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}
.tool:disabled {
  opacity: 0.35;
  cursor: default;
}
.tool:disabled:hover {
  background: transparent;
  color: var(--text-tertiary);
}
</style>
