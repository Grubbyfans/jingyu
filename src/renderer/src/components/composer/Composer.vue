<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import AppIcon from '../common/AppIcon.vue'
import ChapterPanel from '../chat/ChapterPanel.vue'
import { useChatStore } from '../../stores/chat'
import { useLibraryStore } from '../../stores/library'
import { useSettingsStore } from '../../stores/settings'
import { useTocStore } from '../../stores/toc'
import { useUiStore } from '../../stores/ui'
import { useConversationActions } from '../../composables/useConversationActions'
import { COPY } from '@shared/copy'
import { RESPONSE_STYLES, SPEED_PRESETS } from '@shared/constants'
import type { TocEntry } from '@shared/types'
import type { MenuItem } from '../../stores/ui'

const chat = useChatStore()
const library = useLibraryStore()
const settings = useSettingsStore()
const toc = useTocStore()
const ui = useUiStore()
const actions = useConversationActions()

const props = defineProps<{ reading?: boolean }>()

const draft = ref('')
const drafts = reactive<Record<string, string>>({})
const textarea = ref<HTMLTextAreaElement>()
const composing = ref(false)
const outputOpen = ref(false)
const outputBtn = ref<HTMLButtonElement>()
const outputPanel = ref<HTMLElement>()
const outputStyle = ref({ left: '0px', top: '0px' })
const quickChunk = ref(String(settings.settings.chunkSize))
const quickSpeed = ref(String(settings.settings.customSpeed))
const tocOpen = ref(false)
const tocBtn = ref<HTMLButtonElement>()
const tocLayer = ref<HTMLElement>()

watch(
  () => settings.settings.chunkSize,
  (value) => {
    quickChunk.value = String(value)
  }
)
watch(
  () => settings.settings.customSpeed,
  (value) => {
    quickSpeed.value = String(value)
  }
)

const busy = computed(() => chat.status !== 'idle')
const conv = computed(() => library.activeConversation)
const isDraft = computed(() => library.isDraft)
const isPdf = computed(() => conv.value?.bookFormat === 'pdf')
const canAct = computed(() => !!conv.value && !isPdf.value)
const bookEnd = computed(() => chat.bookEnd && canAct.value)
const currentProject = computed(() => library.currentProject)
const placeholder = computed(() => {
  if (props.reading) return COPY.reading.composerPlaceholder
  if (isPdf.value) return COPY.pdf.chatUnavailable
  return COPY.composer.placeholder
})

const sendTip = computed(() => {
  if (isPdf.value) return COPY.pdf.chatUnavailable
  if (isDraft.value) return COPY.composer.draftSendHint
  return bookEnd.value ? COPY.composer.bookEnd : COPY.composer.sendTip
})

function resize(): void {
  const el = textarea.value
  if (!el) return
  el.style.height = 'auto'
  const next = Math.min(200, Math.max(26, el.scrollHeight))
  el.style.height = `${next}px`
  el.style.overflowY = el.scrollHeight > 200 ? 'auto' : 'hidden'
}

function saveDraft(): void {
  if (library.isDraft) {
    library.setDraftText(draft.value)
    return
  }
  const id = library.activeConversationId
  if (id) drafts[id] = draft.value
}

function focus(): void {
  textarea.value?.focus()
}

function handleInput(): void {
  saveDraft()
  resize()
}

async function submit(allowEmpty: boolean): Promise<void> {
  if (props.reading) return
  if (isPdf.value) {
    ui.toast(COPY.pdf.chatUnavailable)
    return
  }
  if (chat.status !== 'idle') return
  if (isDraft.value) {
    ui.toast(COPY.composer.draftSendHint)
    return
  }
  if (!canAct.value) {
    ui.toast(COPY.composer.noConversationTip)
    return
  }
  if (chat.bookEnd) {
    ui.toast(COPY.composer.bookEnd)
    return
  }
  const text = draft.value.trim()
  if (!text && !allowEmpty) return
  if (text) {
    draft.value = ''
    saveDraft()
    await nextTick()
    resize()
  }
  await chat.send(text, allowEmpty && !text)
  focus()
}

async function stop(): Promise<void> {
  await chat.stop()
  focus()
}

async function addFile(): Promise<void> {
  await actions.importViaDialog()
}

async function addFileToDraft(): Promise<void> {
  await actions.importAndAttachDraft()
}

function openOutput(): void {
  closeOutputPanel()
  ui.openSettings('output')
}

function openAbout(): void {
  ui.openSettings('about')
}

function docMenu(event: MouseEvent): void {
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
  if (isDraft.value) {
    if (library.books.length === 0) {
      void addFileToDraft()
      return
    }
    const pick: MenuItem[] = [{ section: COPY.composer.chooseBook }]
    for (const book of library.books) {
      pick.push({
        label: book.title,
        icon: book.format !== 'txt' ? 'bookOpen' : 'fileText',
        hint: book.format.toUpperCase(),
        action: () => {
          void actions.selectBookForDraft(book.id)
        }
      })
    }
    pick.push({ divider: true })
    pick.push({
      label: COPY.composer.addBook,
      icon: 'filePlus',
      action: () => {
        void addFileToDraft()
      }
    })
    pick.push({
      label: COPY.composer.manageDocuments,
      icon: 'book',
      action: () => ui.openSettings('documents')
    })
    ui.openMenu(rect.left, rect.bottom + 6, pick)
    return
  }
  const current = conv.value
  ui.openMenu(rect.left, rect.bottom + 6, [
    { section: current?.bookTitle ?? COPY.composer.document },
    {
      label: COPY.composer.manageDocuments,
      icon: 'book',
      action: () => ui.openSettings('documents')
    }
  ])
}

async function setProject(projectId: string | null): Promise<void> {
  if (library.isDraft) {
    library.setDraftProject(projectId)
    library.setContextProject(projectId)
    return
  }
  const current = conv.value
  if (current) await actions.moveToProject(current, projectId)
}

function projectMenu(event: MouseEvent): void {
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
  const currentId = currentProject.value?.id ?? null
  const items: MenuItem[] = [{ section: COPY.composer.project }]
  items.push({
    label: COPY.composer.noProject,
    icon: 'folder',
    checked: currentId === null,
    action: () => {
      void setProject(null)
    }
  })
  for (const project of library.projects) {
    items.push({
      label: project.name,
      icon: 'project',
      checked: currentId === project.id,
      action: () => {
        void setProject(project.id)
      }
    })
  }
  items.push({ divider: true })
  items.push({
    label: COPY.sidebar.newProject,
    icon: 'folderPlus',
    action: () => {
      void (async () => {
        const project = await actions.createProject()
        if (project) await setProject(project.id)
      })()
    }
  })
  ui.openMenu(rect.left, rect.bottom + 6, items)
}

function positionOutput(): void {
  const button = outputBtn.value
  const panel = outputPanel.value
  if (!button || !panel) return
  const rect = button.getBoundingClientRect()
  const width = panel.offsetWidth
  const height = panel.offsetHeight
  const edge = 8
  const left = Math.max(edge, Math.min(rect.left, window.innerWidth - width - edge))
  const above = rect.top - height - 8
  const top = above >= edge ? above : Math.min(window.innerHeight - height - edge, rect.bottom + 8)
  outputStyle.value = { left: `${left}px`, top: `${Math.max(edge, top)}px` }
}

function onOutputPointerDown(event: PointerEvent): void {
  const target = event.target as Node
  if (outputPanel.value?.contains(target) || outputBtn.value?.contains(target)) return
  closeOutputPanel()
}

function onOutputKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Escape') return
  event.preventDefault()
  event.stopPropagation()
  closeOutputPanel(true)
}

function onOutputViewport(): void {
  if (outputOpen.value) positionOutput()
}

function bindOutputListeners(): void {
  document.addEventListener('pointerdown', onOutputPointerDown, true)
  document.addEventListener('keydown', onOutputKeydown, true)
  window.addEventListener('resize', onOutputViewport)
}

function unbindOutputListeners(): void {
  document.removeEventListener('pointerdown', onOutputPointerDown, true)
  document.removeEventListener('keydown', onOutputKeydown, true)
  window.removeEventListener('resize', onOutputViewport)
}

async function toggleOutput(): Promise<void> {
  if (outputOpen.value) {
    closeOutputPanel()
    return
  }
  closeToc()
  outputOpen.value = true
  bindOutputListeners()
  await nextTick()
  positionOutput()
  outputPanel.value?.focus()
}

function closeOutputPanel(refocus = false): void {
  if (!outputOpen.value) return
  outputOpen.value = false
  unbindOutputListeners()
  if (refocus) textarea.value?.focus()
}

async function toggleToc(): Promise<void> {
  if (tocOpen.value) {
    closeToc()
    return
  }
  const current = conv.value
  if (!current) return
  closeOutputPanel()
  tocOpen.value = true
  bindTocListeners()
  await toc.load(current.bookId)
}

function closeToc(refocus = false): void {
  if (!tocOpen.value) return
  tocOpen.value = false
  unbindTocListeners()
  if (refocus) textarea.value?.focus()
}

function onTocPointerDown(event: PointerEvent): void {
  const target = event.target as Node
  if (tocLayer.value?.contains(target) || tocBtn.value?.contains(target)) return
  closeToc()
}

function onTocKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Escape') return
  event.preventDefault()
  event.stopPropagation()
  closeToc(true)
}

function bindTocListeners(): void {
  document.addEventListener('pointerdown', onTocPointerDown, true)
  document.addEventListener('keydown', onTocKeydown, true)
}

function unbindTocListeners(): void {
  document.removeEventListener('pointerdown', onTocPointerDown, true)
  document.removeEventListener('keydown', onTocKeydown, true)
}

function retryToc(): void {
  const current = conv.value
  if (current) void toc.load(current.bookId, true)
}

function jumpFromToc(entry: TocEntry): void {
  if (entry.chapterIndex == null) return
  closeToc(true)
  void chat.jumpToChapter({
    chapterIndex: entry.chapterIndex,
    charOffset: entry.charOffset,
    title: entry.title
  })
}

function setQuickLength(size: number): void {
  quickChunk.value = String(size)
  void settings.update({ chunkSize: size })
}

function commitQuickChunk(): void {
  const n = Math.round(Number(quickChunk.value))
  if (!Number.isFinite(n)) {
    quickChunk.value = String(settings.settings.chunkSize)
    return
  }
  const value = Math.max(100, Math.min(5000, n))
  quickChunk.value = String(value)
  void settings.update({ chunkSize: value })
}

function setQuickSpeed(key: string): void {
  void settings.update({ outputSpeed: key as never })
}

function commitQuickSpeed(): void {
  const n = Math.round(Number(quickSpeed.value))
  if (!Number.isFinite(n)) {
    quickSpeed.value = String(settings.settings.customSpeed)
    return
  }
  const value = Math.max(5, Math.min(600, n))
  quickSpeed.value = String(value)
  void settings.update({ customSpeed: value })
}

function quickToggleDelay(): void {
  void settings.update({ thinkingDelay: !settings.settings.thinkingDelay })
}

function moreMenu(event: MouseEvent): void {
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
  const current = conv.value
  const items: MenuItem[] = [
    {
      label: COPY.composer.moreMenu.newConversation,
      icon: 'pencil',
      disabled: !current,
      action: () => {
        if (current) void actions.newConversation(current.bookId, undefined, current.projectId)
      }
    },
    {
      label: COPY.sidebar.rename,
      icon: 'pencil',
      disabled: !current,
      action: () => {
        if (current) void actions.renameConversation(current.id, current.title)
      }
    },
    { divider: true },
    {
      label: COPY.composer.moreMenu.clearHistory,
      icon: 'trash',
      disabled: !current,
      danger: true,
      action: () => {
        if (current) void actions.clearHistory(current.id)
      }
    },
    {
      label: COPY.composer.moreMenu.reset,
      icon: 'rotate',
      disabled: !current,
      action: () => {
        if (current) void actions.restartConversation(current.id)
      }
    },
    { divider: true },
    {
      label: COPY.composer.moreMenu.outputSettings,
      icon: 'sliders',
      shortcut: '⌘,',
      action: openOutput
    },
    {
      label: COPY.composer.moreMenu.shortcuts,
      icon: 'keyboard',
      action: () => ui.openSettings('shortcuts')
    },
    {
      label: COPY.composer.moreMenu.addFile,
      icon: 'filePlus',
      action: () => {
        void addFile()
      }
    }
  ]
  ui.openMenu(rect.left, rect.bottom + 6, items)
}

async function onKeydown(event: KeyboardEvent): Promise<void> {
  if (props.reading) return
  if (event.isComposing || composing.value) return
  if (event.key === 'Enter') {
    if ((event.metaKey || event.ctrlKey) && !event.shiftKey) {
      event.preventDefault()
      await submit(true)
      return
    }
    if (event.shiftKey) return
    event.preventDefault()
    await submit(false)
    return
  }
  if (event.key === 'Escape') {
    if (chat.status !== 'idle') {
      event.preventDefault()
      event.stopPropagation()
      await stop()
    }
  }
}

function onButton(): void {
  if (props.reading) return
  if (busy.value) {
    void stop()
  } else {
    void submit(false)
  }
}

watch(
  () => props.reading,
  (value) => {
    if (value) {
      closeToc()
      closeOutputPanel()
    }
  }
)

watch(
  () => library.activeConversationId,
  (id, prev) => {
    closeToc()
    closeOutputPanel()
    if (prev) drafts[prev] = draft.value
    const pending = library.takePendingText()
    draft.value = pending ?? (id ? (drafts[id] ?? '') : (library.draft?.text ?? ''))
    nextTick(() => {
      resize()
      if (id || library.draft) focus()
    })
  }
)

watch(
  () => library.draft?.id,
  () => {
    const current = library.draft
    if (!current) return
    closeToc()
    closeOutputPanel()
    draft.value = current.text
    nextTick(() => {
      resize()
      focus()
    })
  }
)

onMounted(() => {
  resize()
})

onBeforeUnmount(() => {
  unbindOutputListeners()
  unbindTocListeners()
})
</script>

<template>
  <div class="composer-wrap">
    <div class="composer-shell">
      <div class="composer" :class="{ busy, 'at-end': bookEnd }">
      <div class="context-row">
        <button class="ctx-place" v-tip="COPY.composer.thisComputerTip" @click="openAbout">
          <AppIcon name="monitor" :size="14" />
          <span>{{ COPY.composer.thisComputer }}</span>
        </button>
        <span class="ctx-sep" />
        <button class="ctx-doc" @click="docMenu">
          <AppIcon :name="conv ? 'bookOpen' : 'filePlus'" :size="14" />
          <span class="ctx-doc-name">{{ conv ? conv.bookTitle : COPY.composer.chooseBook }}</span>
          <AppIcon name="chevronDown" :size="12" class="ctx-chev" />
        </button>
        <button class="ctx-doc project" @click="projectMenu">
          <AppIcon name="folder" :size="14" />
          <span class="ctx-doc-name">{{ currentProject?.name ?? COPY.composer.noProject }}</span>
          <AppIcon name="chevronDown" :size="12" class="ctx-chev" />
        </button>
        <span v-if="isDraft" class="ctx-end">{{ COPY.composer.draftHint }}</span>
        <span v-else-if="bookEnd" class="ctx-end">{{ COPY.composer.bookEnd }}</span>
        <button
          class="icon-btn ctx-more"
          :aria-label="COPY.composer.more"
          v-tip="COPY.composer.more"
          @click="moreMenu"
        >
          <AppIcon name="more" :size="16" />
        </button>
      </div>

      <textarea
        ref="textarea"
        v-model="draft"
        class="composer-input"
        rows="1"
        spellcheck="false"
        :placeholder="placeholder"
        :disabled="reading || isPdf"
        @input="handleInput"
        @keydown="onKeydown"
        @compositionstart="composing = true"
        @compositionend="composing = false"
      />

      <div class="composer-bar">
        <button
          class="round-btn"
          :aria-label="COPY.composer.attach"
          v-tip="COPY.composer.attach"
          @click="addFile"
        >
          <AppIcon name="plus" :size="17" />
        </button>
        <button
          ref="tocBtn"
          class="round-btn"
          :class="{ on: tocOpen }"
          :disabled="!canAct || reading || isPdf"
          :aria-label="COPY.toc.button"
          :aria-expanded="tocOpen"
          v-tip="COPY.toc.button"
          @click="toggleToc"
        >
          <AppIcon name="listTree" :size="16" />
        </button>
        <button
          ref="outputBtn"
          class="output-ctrl"
          :class="{ on: outputOpen }"
          :aria-label="COPY.composer.outputControl"
          :aria-expanded="outputOpen"
          v-tip="COPY.composer.outputControl"
          @click="toggleOutput"
        >
          <AppIcon name="slidersHorizontal" :size="15" />
          <span>{{ settings.responseStyle.label }}</span>
          <AppIcon name="chevronDown" :size="11" class="pill-chev" />
        </button>

        <span class="bar-spacer" />

        <button
          class="send-btn"
          :class="{ stop: busy, disabled: reading || isPdf || (!busy && (!canAct || bookEnd)) }"
          :aria-label="busy ? COPY.composer.stop : COPY.composer.send"
          :title="busy ? COPY.composer.stop : sendTip"
          v-tip="busy ? COPY.composer.stopTip : sendTip"
          :disabled="reading || isPdf || (!busy && (!canAct || bookEnd))"
          data-send
          @click="onButton"
        >
          <AppIcon v-if="busy" name="stop" :size="15" />
          <AppIcon v-else name="arrowUp" :size="17" />
        </button>
      </div>
      </div>

      <div v-if="tocOpen" ref="tocLayer" class="toc-layer">
        <ChapterPanel
          :entries="toc.entries"
          :loading="toc.loading"
          :error="toc.error"
          :active-chapter-index="conv?.chapterIndex ?? 0"
          :active-char-offset="conv?.charOffset ?? 0"
          :total-chapters="conv?.totalChapters ?? 0"
          :jumping="chat.jumping"
          @close="closeToc(true)"
          @retry="retryToc"
          @jump="jumpFromToc"
        />
      </div>
    </div>
  </div>

  <Teleport to="body">
    <div
      v-if="outputOpen"
      ref="outputPanel"
      class="output-pop"
      :style="outputStyle"
      role="dialog"
      tabindex="-1"
      :aria-label="COPY.composer.outputControl"
    >
      <div class="op-head">
        <span class="op-title">{{ COPY.composer.outputControl }}</span>
        <span class="op-sub">{{ settings.responseStyle.label }} · {{ settings.speedLabel }}</span>
      </div>

      <div class="op-section">
        <div class="op-label">{{ COPY.settings.output.length }}</div>
        <div class="op-seg">
          <button
            v-for="style in RESPONSE_STYLES"
            :key="style.key"
            :class="{ on: settings.settings.chunkSize === style.size }"
            @click="setQuickLength(style.size)"
          >
            {{ style.label }}
          </button>
        </div>
        <label class="op-custom">
          <span>{{ COPY.composer.customLength }}</span>
          <input
            v-model="quickChunk"
            class="op-num"
            inputmode="numeric"
            aria-label="自定义字数"
            @change="commitQuickChunk"
            @blur="commitQuickChunk"
            @keydown.enter="($event.target as HTMLInputElement).blur()"
          />
          <span class="op-unit">字</span>
        </label>
      </div>

      <div class="op-section">
        <div class="op-label">{{ COPY.settings.output.speed }}</div>
        <div class="op-seg five">
          <button
            v-for="preset in SPEED_PRESETS"
            :key="preset.key"
            :class="{ on: settings.settings.outputSpeed === preset.key }"
            @click="setQuickSpeed(preset.key)"
          >
            {{ preset.label }}
          </button>
        </div>
        <label v-if="settings.settings.outputSpeed === 'custom'" class="op-custom">
          <span>{{ COPY.settings.output.customSpeed }}</span>
          <input
            v-model="quickSpeed"
            class="op-num"
            inputmode="numeric"
            aria-label="自定义速度"
            @change="commitQuickSpeed"
            @blur="commitQuickSpeed"
            @keydown.enter="($event.target as HTMLInputElement).blur()"
          />
          <span class="op-unit">{{ COPY.composer.customSpeedUnit }}</span>
        </label>
      </div>

      <div class="op-section op-row">
        <span class="op-label">{{ COPY.settings.output.delay }}</span>
        <button
          class="switch"
          :class="{ on: settings.settings.thinkingDelay }"
          role="switch"
          :aria-checked="settings.settings.thinkingDelay"
          :aria-label="COPY.settings.output.delay"
          @click="quickToggleDelay"
        >
          <span class="knob" />
        </button>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.composer-wrap {
  flex: none;
  padding: 6px 0 18px;
  background: var(--bg-main);
}
.composer-shell {
  position: relative;
  width: 92%;
  max-width: var(--composer-max);
  margin: 0 auto;
}
.toc-layer {
  position: absolute;
  left: 0;
  right: 0;
  bottom: calc(100% + 8px);
  z-index: var(--z-menu);
}
.composer {
  background: var(--bg-elevated);
  border: 1px solid var(--border);
  border-radius: var(--radius-2xl);
  box-shadow: var(--shadow-composer);
  transition: border-color var(--dur-fast) var(--ease), box-shadow var(--dur-fast) var(--ease);
}
.composer:focus-within {
  border-color: var(--border-strong);
}
.context-row {
  display: flex;
  align-items: center;
  gap: 2px;
  padding: 7px 8px 0 9px;
  height: 32px;
  min-width: 0;
}
.ctx-place,
.ctx-doc {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 26px;
  padding: 0 7px;
  border-radius: 7px;
  color: var(--text-tertiary);
  font-size: var(--text-xs);
  min-width: 0;
}
.ctx-place:hover,
.ctx-doc:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}
.ctx-place {
  flex: none;
}
.ctx-sep {
  width: 1px;
  height: 12px;
  background: var(--border);
  margin: 0 4px;
  flex: none;
}
.ctx-doc {
  max-width: 42%;
}
.ctx-doc.project {
  color: var(--text-secondary);
}
.ctx-doc-name {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.ctx-chev {
  color: var(--text-quaternary);
  flex: none;
}
.ctx-end {
  flex: none;
  margin-left: 4px;
  font-size: var(--text-2xs);
  color: var(--text-tertiary);
  padding: 2px 7px;
  border-radius: var(--radius-pill);
  background: var(--bg-inset);
}
.ctx-more {
  margin-left: auto;
  width: 26px;
  height: 26px;
  flex: none;
}
.composer-input {
  display: block;
  width: 100%;
  min-height: 26px;
  max-height: 200px;
  padding: 3px 16px 4px;
  border: none;
  outline: none;
  resize: none;
  background: transparent;
  color: var(--text-primary);
  font-size: var(--text-md);
  line-height: 1.55;
  overflow-y: hidden;
  user-select: text;
}
.composer-input::placeholder {
  color: var(--text-quaternary);
}
.composer-input:disabled {
  color: var(--text-tertiary);
  cursor: default;
}
.composer-input:focus-visible {
  box-shadow: none;
}
.composer-bar {
  display: flex;
  align-items: center;
  gap: 3px;
  padding: 4px 9px 9px 12px;
}
.round-btn {
  width: 28px;
  height: 28px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 50%;
  color: var(--text-secondary);
  flex: none;
}
.round-btn:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}
.round-btn.on {
  background: var(--bg-active);
  color: var(--text-primary);
}
.round-btn:disabled {
  opacity: 0.4;
  cursor: default;
}
.round-btn:disabled:hover {
  background: transparent;
  color: var(--text-secondary);
}
.output-ctrl {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 28px;
  padding: 0 8px;
  border-radius: var(--radius-pill);
  font-size: var(--text-xs);
  color: var(--text-secondary);
  white-space: nowrap;
  flex: none;
  transition: background var(--dur-fast) var(--ease), color var(--dur-fast) var(--ease);
}
.output-ctrl:hover,
.output-ctrl.on {
  background: var(--bg-hover);
  color: var(--text-primary);
}
.output-ctrl .app-icon {
  color: var(--text-tertiary);
}
.pill-chev {
  color: var(--text-quaternary);
}
.bar-spacer {
  flex: 1;
}
.send-btn {
  width: 32px;
  height: 32px;
  border-radius: 50%;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: var(--accent);
  color: #fff;
  flex: none;
  margin-left: 6px;
  transition: background var(--dur-fast) var(--ease), transform var(--dur-fast) var(--ease);
}
.send-btn:hover {
  background: var(--accent-hover);
}
.send-btn:active {
  transform: scale(0.95);
}
.send-btn.stop {
  background: var(--text-primary);
  color: var(--bg-main);
}
.send-btn.stop:hover {
  background: var(--text-secondary);
}
.send-btn.disabled {
  background: var(--bg-active);
  color: var(--text-tertiary);
  cursor: not-allowed;
}
.send-btn.disabled:hover {
  background: var(--bg-active);
}

.output-pop {
  position: fixed;
  z-index: var(--z-menu);
  width: 304px;
  max-width: calc(100vw - 16px);
  max-height: calc(100vh - 16px);
  overflow-y: auto;
  padding: 11px 12px 10px;
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  background: var(--bg-elevated);
  box-shadow: var(--shadow-lg);
}
.output-pop:focus {
  outline: none;
}
.op-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  padding: 0 2px 8px;
}
.op-title {
  font-size: var(--text-xs);
  font-weight: 600;
  color: var(--text-primary);
}
.op-sub {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--text-2xs);
  color: var(--text-tertiary);
}
.op-section {
  padding: 9px 0;
  border-top: 1px solid var(--border-subtle);
}
.op-section.op-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding-bottom: 3px;
}
.op-label {
  font-size: var(--text-xs);
  font-weight: 500;
  color: var(--text-secondary);
  margin-bottom: 7px;
}
.op-row .op-label {
  margin-bottom: 0;
}
.op-seg {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 2px;
  padding: 2px;
  border-radius: var(--control-radius);
  border: 1px solid var(--border-subtle);
  background: var(--bg-inset);
}
.op-seg.five {
  grid-template-columns: repeat(5, minmax(0, 1fr));
}
.op-seg button {
  height: 26px;
  padding: 0 4px;
  border-radius: 6px;
  color: var(--text-secondary);
  font-size: var(--text-2xs);
  white-space: nowrap;
  transition: background var(--dur-fast) var(--ease), color var(--dur-fast) var(--ease);
}
.op-seg button:hover {
  color: var(--text-primary);
}
.op-seg button.on {
  background: var(--bg-elevated);
  color: var(--text-primary);
  font-weight: 550;
  box-shadow: var(--shadow-xs);
}
.op-custom {
  display: flex;
  align-items: center;
  gap: 7px;
  margin-top: 8px;
  padding: 0 2px;
  font-size: var(--text-2xs);
  color: var(--text-tertiary);
}
.op-num {
  width: 66px;
  height: 26px;
  margin-left: auto;
  padding: 0 8px;
  border-radius: 7px;
  border: 1px solid var(--border);
  background: var(--bg-control);
  color: var(--text-primary);
  font-size: var(--text-xs);
  font-variant-numeric: tabular-nums;
  text-align: right;
  outline: none;
  user-select: text;
}
.op-num:focus {
  border-color: var(--accent);
  box-shadow: var(--focus-ring);
}
.op-unit {
  width: 22px;
  flex: none;
  color: var(--text-quaternary);
}
</style>
