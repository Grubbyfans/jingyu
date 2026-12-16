<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import Sidebar from './components/sidebar/Sidebar.vue'
import TopBar from './components/shell/TopBar.vue'
import ChatView from './components/chat/ChatView.vue'
import ReadingView from './components/reading/ReadingView.vue'
import PdfReader from './components/reading/PdfReader.vue'
import ReflowView from './components/reading/ReflowView.vue'
import Composer from './components/composer/Composer.vue'
import SettingsModal from './components/settings/SettingsModal.vue'
import AppIcon from './components/common/AppIcon.vue'
import BrandMark from './components/common/BrandMark.vue'
import { useSettingsStore } from './stores/settings'
import { useLibraryStore } from './stores/library'
import { useChatStore } from './stores/chat'
import { useReadingStore } from './stores/reading'
import { useUiStore } from './stores/ui'
import { useConversationActions } from './composables/useConversationActions'
import { COPY } from '@shared/copy'
import type { MenuItem } from './stores/ui'

const settings = useSettingsStore()
const library = useLibraryStore()
const chat = useChatStore()
const reading = useReadingStore()
const ui = useUiStore()
const actions = useConversationActions()

const platform = ref<string>('darwin')
const dragging = ref(false)
let dragDepth = 0

const promptValue = ref('')
const promptInput = ref<HTMLInputElement>()

const shellStyle = computed(() => ({
  '--msg-font-size': `${settings.settings.fontSize}px`,
  '--msg-line-height': String(settings.settings.lineHeight),
  '--content-max': settings.contentMaxCss,
  '--composer-max': settings.composerMaxCss,
  '--top-space': '52px'
}))

const menuStyle = computed(() => {
  const width = 248
  let height = 10
  for (const item of ui.menu.items) {
    if (item.divider) height += 11
    else if (item.section) height += 26
    else height += 30
  }
  const maxHeight = (window.innerHeight || 800) - 24
  const finalHeight = Math.min(height, maxHeight)
  const left = Math.max(8, Math.min(ui.menu.x, (window.innerWidth || 1200) - width - 8))
  const top = Math.max(8, Math.min(ui.menu.y, (window.innerHeight || 800) - finalHeight - 8))
  return {
    left: `${left}px`,
    top: `${top}px`,
    width: `${width}px`,
    maxHeight: `${maxHeight}px`
  }
})

function runMenuItem(item: MenuItem): void {
  if (item.disabled) return
  ui.closeMenu()
  item.action?.()
}

function onKeydown(event: KeyboardEvent): void {
  const mod = event.metaKey || event.ctrlKey
  if (event.key === 'Escape') {
    if (ui.menu.open) {
      ui.closeMenu()
      return
    }
    if (ui.confirmState) {
      ui.resolveConfirm(false)
      return
    }
    if (ui.promptState) {
      ui.resolvePrompt(null)
      return
    }
    if (ui.settingsOpen) {
      ui.closeSettings()
      return
    }
    if (reading.open) {
      void reading.leave()
      return
    }
    if (chat.status !== 'idle') {
      void chat.stop()
    }
    return
  }
  if (mod && event.key === ',') {
    event.preventDefault()
    if (!ui.settingsOpen) ui.openSettings()
    return
  }
  if (mod && !event.shiftKey && (event.key === 'f' || event.key === 'k')) {
    event.preventDefault()
    window.dispatchEvent(new CustomEvent('jingyu:search'))
  }
}

function onDragEnter(event: DragEvent): void {
  if (!event.dataTransfer) return
  const hasFiles = Array.from(event.dataTransfer.types || []).includes('Files')
  if (!hasFiles) return
  event.preventDefault()
  dragDepth++
  dragging.value = true
}

function onDragOver(event: DragEvent): void {
  if (!event.dataTransfer) return
  if (Array.from(event.dataTransfer.types || []).includes('Files')) {
    event.preventDefault()
    event.dataTransfer.dropEffect = 'copy'
  }
}

function onDragLeave(): void {
  dragDepth = Math.max(0, dragDepth - 1)
  if (dragDepth === 0) dragging.value = false
}

async function onDrop(event: DragEvent): Promise<void> {
  const hasFiles = Array.from(event.dataTransfer?.types ?? []).includes('Files')
  dragDepth = 0
  dragging.value = false
  if (!hasFiles) return
  event.preventDefault()
  const files = Array.from(event.dataTransfer?.files ?? [])
  const paths = files.map((file) => window.api.files.getPath(file)).filter((p): p is string => !!p)
  if (paths.length === 0) {
    ui.toast(COPY.common.dragNone, 'error')
    return
  }
  await actions.importPaths(paths)
}

function submitPrompt(): void {
  ui.resolvePrompt(promptValue.value)
}

function cancelPrompt(): void {
  ui.resolvePrompt(null)
}

function onResize(): void {
  if (ui.menu.open) ui.closeMenu()
}

watch(
  () => ui.promptState,
  (state) => {
    if (!state) return
    promptValue.value = state.value
    nextTick(() => {
      promptInput.value?.focus()
      promptInput.value?.select()
    })
  }
)

async function runHistoryMigration(): Promise<void> {
  try {
    const pending = await window.api.settings.pendingHistoryMigration()
    if (!pending) return
    const accept = await ui.confirm({
      title: COPY.dialogs.historyMigrationTitle,
      message: COPY.dialogs.historyMigrationMessage,
      confirmText: COPY.dialogs.historyMigrationAccept,
      cancelText: COPY.dialogs.historyMigrationLater
    })
    const result = await window.api.settings.completeHistoryMigration(accept)
    ui.toast(
      accept
        ? COPY.dialogs.historyMigrationDone(result.backupPath)
        : COPY.dialogs.historyMigrationSkipped,
      accept ? 'success' : 'info',
      accept ? 7200 : undefined
    )
  } catch (error) {
    ui.toast((error as Error).message, 'error', 6000)
  }
}

async function bootstrap(): Promise<void> {
  try {
    const info = await window.api.info()
    platform.value = info.platform
  } catch {
    /* ignore */
  }
  await settings.load()
  await runHistoryMigration()
  await library.refreshAll()
  const last = settings.settings.lastConversationId
  const target = last ? library.conversations.find((c) => c.id === last) : null
  if (target) {
    await actions.openConversation(target.id)
  }
  if (!settings.settings.hasSeenWelcome) {
    void settings.update({ hasSeenWelcome: true })
  }
}

onMounted(() => {
  window.addEventListener('keydown', onKeydown)
  window.addEventListener('resize', onResize)
  window.addEventListener('blur', onResize)
  window.addEventListener('dragenter', onDragEnter)
  window.addEventListener('dragover', onDragOver)
  window.addEventListener('dragleave', onDragLeave)
  window.addEventListener('drop', onDrop)
  void bootstrap()
})

onUnmounted(() => {
  window.removeEventListener('keydown', onKeydown)
  window.removeEventListener('resize', onResize)
  window.removeEventListener('blur', onResize)
  window.removeEventListener('dragenter', onDragEnter)
  window.removeEventListener('dragover', onDragOver)
  window.removeEventListener('dragleave', onDragLeave)
  window.removeEventListener('drop', onDrop)
})
</script>

<template>
  <div class="app-shell" data-app-shell :style="shellStyle">
    <Sidebar />
    <section class="main">
      <TopBar />
      <PdfReader v-if="reading.open && reading.mode === 'pdf'" />
      <ReflowView v-else-if="reading.open && reading.mode === 'reflow'" />
      <ReadingView v-else-if="reading.open" />
      <ChatView v-else />
      <Composer
        v-if="!(reading.open && (reading.mode === 'pdf' || reading.mode === 'reflow'))"
        :reading="reading.open"
      />
    </section>

    <SettingsModal v-if="ui.settingsOpen" />
  </div>

  <Teleport to="body">
    <div
      v-if="ui.menu.open"
      class="menu-layer"
      @mousedown="ui.closeMenu"
      @contextmenu.prevent="ui.closeMenu"
    >
      <div
        class="ctx-menu scroll-thin"
        :style="menuStyle"
        role="menu"
        @mousedown.stop
        @contextmenu.stop.prevent
      >
        <template v-for="(item, index) in ui.menu.items" :key="index">
          <div v-if="item.divider" class="menu-divider" />
          <div v-else-if="item.section" class="menu-section">{{ item.section }}</div>
          <button
            v-else
            class="menu-item"
            :class="{ danger: item.danger, disabled: item.disabled, checked: item.checked }"
            :disabled="item.disabled"
            role="menuitem"
            @click="runMenuItem(item)"
          >
            <span class="menu-icon-slot">
              <AppIcon v-if="item.checked" name="check" :size="14" />
              <AppIcon v-else-if="item.icon" :name="item.icon" :size="15" />
            </span>
            <span class="menu-label">{{ item.label }}</span>
            <span v-if="item.shortcut" class="menu-extra">{{ item.shortcut }}</span>
            <span v-else-if="item.hint" class="menu-extra">{{ item.hint }}</span>
          </button>
        </template>
      </div>
    </div>
  </Teleport>

  <Teleport to="body">
    <div v-if="ui.confirmState" class="dialog-overlay" @mousedown.self="ui.resolveConfirm(false)">
      <div class="dialog" role="dialog" aria-modal="true">
        <div class="dialog-title">{{ ui.confirmState.title }}</div>
        <div class="dialog-msg">{{ ui.confirmState.message }}</div>
        <div class="dialog-actions">
          <button class="btn" @click="ui.resolveConfirm(false)">
            {{ ui.confirmState.cancelText }}
          </button>
          <button
            class="btn"
            :class="ui.confirmState.danger ? 'danger-solid' : 'primary'"
            @click="ui.resolveConfirm(true)"
          >
            {{ ui.confirmState.confirmText }}
          </button>
        </div>
      </div>
    </div>
  </Teleport>

  <Teleport to="body">
    <div v-if="ui.promptState" class="dialog-overlay" @mousedown.self="cancelPrompt">
      <div class="dialog" role="dialog" aria-modal="true" @mousedown.stop>
        <div class="dialog-title">{{ ui.promptState.title }}</div>
        <div class="prompt-label">{{ ui.promptState.label }}</div>
        <input
          ref="promptInput"
          v-model="promptValue"
          class="field"
          :type="ui.promptState.password ? 'password' : 'text'"
          :placeholder="ui.promptState.placeholder"
          spellcheck="false"
          @keydown.enter="submitPrompt"
          @keydown.esc="cancelPrompt"
        />
        <div class="dialog-actions">
          <button class="btn" @click="cancelPrompt">{{ COPY.common.cancel }}</button>
          <button class="btn primary" @click="submitPrompt">
            {{ ui.promptState.confirmText }}
          </button>
        </div>
      </div>
    </div>
  </Teleport>

  <Teleport to="body">
    <div class="toasts">
      <transition-group name="toast">
        <div v-for="toast in ui.toasts" :key="toast.id" class="toast" :class="toast.kind">
          <span class="toast-dot" />
          <span class="toast-text">{{ toast.message }}</span>
        </div>
      </transition-group>
    </div>
  </Teleport>

  <Teleport to="body">
    <div v-if="dragging" class="drop-overlay">
      <div class="drop-card">
        <BrandMark :size="34" />
        <div class="drop-title">{{ COPY.common.dragTitle }}</div>
        <div class="drop-sub">{{ COPY.common.dragSub }}</div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.app-shell {
  display: flex;
  height: 100%;
  overflow: hidden;
  background: var(--bg-main);
  color: var(--text-primary);
}
.main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  background: var(--bg-main);
}
</style>

<style>
/* 菜单 */
.menu-layer {
  position: fixed;
  inset: 0;
  z-index: var(--z-menu);
}
.ctx-menu {
  position: fixed;
  padding: 5px;
  background: var(--bg-elevated);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  box-shadow: var(--shadow-lg);
  overflow-y: auto;
  animation: ctx-in 120ms var(--ease);
}
@keyframes ctx-in {
  from {
    opacity: 0;
    transform: translateY(-3px) scale(0.995);
  }
  to {
    opacity: 1;
    transform: none;
  }
}
.menu-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  height: 30px;
  padding: 0 9px;
  border-radius: 7px;
  font-size: var(--text-sm);
  color: var(--text-primary);
  text-align: left;
}
.menu-item:hover {
  background: var(--bg-hover);
}
.menu-item.danger {
  color: var(--danger);
}
.menu-item.danger:hover {
  background: var(--danger-soft);
}
.menu-item.disabled {
  opacity: 0.4;
  cursor: not-allowed;
}
.menu-item.disabled:hover {
  background: transparent;
}
.menu-icon-slot {
  width: 16px;
  height: 16px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--text-tertiary);
  flex: none;
}
.menu-item.checked .menu-icon-slot {
  color: var(--accent-text);
}
.menu-item.danger .menu-icon-slot {
  color: var(--danger);
}
.menu-label {
  flex: 1;
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.menu-extra {
  color: var(--text-tertiary);
  font-size: var(--text-2xs);
  flex: none;
}
.menu-divider {
  height: 1px;
  margin: 5px 6px;
  background: var(--border-subtle);
}
.menu-section {
  padding: 6px 9px 4px;
  font-size: var(--text-2xs);
  font-weight: 600;
  color: var(--text-tertiary);
  letter-spacing: 0.3px;
}

/* 对话框 */
.dialog-overlay {
  position: fixed;
  inset: 0;
  z-index: var(--z-dialog);
  background: var(--bg-overlay);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 30px;
  animation: fade 140ms var(--ease);
}
.dialog {
  width: min(430px, 100%);
  background: var(--bg-elevated);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-lg);
  padding: 20px 20px 16px;
  animation: pop-in 160ms var(--ease);
}
.dialog-title {
  font-size: var(--text-md);
  font-weight: 620;
  color: var(--text-primary);
}
.dialog-msg {
  margin-top: 8px;
  font-size: var(--text-sm);
  line-height: 1.7;
  color: var(--text-secondary);
  user-select: text;
  white-space: pre-line;
}
.prompt-label {
  margin-top: 14px;
  margin-bottom: 6px;
  font-size: var(--text-xs);
  color: var(--text-tertiary);
}
.dialog .field {
  margin-top: 10px;
  height: 34px;
}
.dialog-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 20px;
}
.btn.primary {
  background: var(--accent);
  border-color: transparent;
  color: #fff;
}
.btn.primary:hover {
  background: var(--accent-hover);
}
.btn.danger-solid {
  background: var(--danger);
  border-color: transparent;
  color: #fff;
}
.btn.danger-solid:hover {
  filter: brightness(0.95);
}
@keyframes fade {
  from {
    opacity: 0;
  }
  to {
    opacity: 1;
  }
}
@keyframes pop-in {
  from {
    opacity: 0;
    transform: translateY(6px) scale(0.99);
  }
  to {
    opacity: 1;
    transform: none;
  }
}

/* toast */
.toasts {
  position: fixed;
  top: 60px;
  left: 50%;
  transform: translateX(-50%);
  z-index: var(--z-toast);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  pointer-events: none;
}
.toast {
  display: flex;
  align-items: center;
  gap: 8px;
  max-width: 480px;
  padding: 8px 14px;
  border-radius: var(--radius-pill);
  background: var(--bg-tooltip);
  color: var(--text-tooltip);
  font-size: var(--text-xs);
  box-shadow: var(--shadow-md);
}
.toast-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #9aa0a6;
  flex: none;
}
.toast.success .toast-dot {
  background: #57c98a;
}
.toast.error .toast-dot {
  background: #f07a7a;
}
.toast-text {
  white-space: normal;
}
.toast-enter-active,
.toast-leave-active {
  transition: opacity 180ms var(--ease), transform 180ms var(--ease);
}
.toast-enter-from,
.toast-leave-to {
  opacity: 0;
  transform: translateY(-6px);
}

/* drop */
.drop-overlay {
  position: fixed;
  inset: 0;
  z-index: var(--z-drop);
  background: color-mix(in srgb, var(--bg-main) 70%, transparent);
  backdrop-filter: blur(2px);
  display: flex;
  align-items: center;
  justify-content: center;
  pointer-events: none;
}
.drop-card {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  padding: 38px 58px;
  border: 1.5px dashed var(--border-strong);
  border-radius: var(--radius-xl);
  background: var(--bg-elevated);
  color: var(--text-secondary);
  box-shadow: var(--shadow-lg);
}
.drop-title {
  font-size: var(--text-md);
  font-weight: 550;
  color: var(--text-primary);
}
.drop-sub {
  font-size: var(--text-xs);
  color: var(--text-tertiary);
}
</style>
