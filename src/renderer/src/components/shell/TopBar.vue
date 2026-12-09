<script setup lang="ts">
import { computed } from 'vue'
import AppIcon from '../common/AppIcon.vue'
import { useLibraryStore } from '../../stores/library'
import { useChatStore } from '../../stores/chat'
import { useReadingStore } from '../../stores/reading'
import { useSettingsStore } from '../../stores/settings'
import { useUiStore } from '../../stores/ui'
import { useConversationActions } from '../../composables/useConversationActions'
import { useConversationMenu } from '../../composables/useConversationMenu'
import { COPY } from '@shared/copy'

const library = useLibraryStore()
const chat = useChatStore()
const reading = useReadingStore()
const settings = useSettingsStore()
const ui = useUiStore()
const actions = useConversationActions()
const menu = useConversationMenu()

const collapsed = computed(() => settings.settings.sidebarCollapsed)
const conv = computed(() => library.activeConversation)
const title = computed(() =>
  library.isDraft ? COPY.chat.draftTitle : (conv.value?.title ?? COPY.nav.newConversation)
)
const progressText = computed(() => {
  const current = conv.value
  if (!current) return ''
  const percent = Math.round(current.progress * 100)
  if (current.bookFormat === 'pdf') {
    return COPY.pdf.progress(current.pdfPage + 1, current.totalChapters, percent)
  }
  return COPY.chat.progress(current.chapterIndex + 1, current.totalChapters, percent)
})

const readingAvailable = computed(() => !!conv.value && !library.isDraft)

async function toggleReading(): Promise<void> {
  if (reading.open) {
    await reading.leave()
    return
  }
  const current = conv.value
  if (!current || library.isDraft) return
  if (chat.isBusy) await chat.stop()
  await reading.enter(current)
}

function toggleSidebar(): void {
  void settings.update({ sidebarCollapsed: !collapsed.value })
}

function startSearch(): void {
  window.dispatchEvent(new CustomEvent('jingyu:search'))
}

function openMore(event: MouseEvent): void {
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
  if (conv.value) {
    menu.openConversationMenu(rect.right - 8, rect.bottom + 6, conv.value)
    return
  }
  ui.openMenu(rect.right - 8, rect.bottom + 6, [
    {
      label: COPY.composer.attach,
      icon: 'filePlus',
      action: () => {
        void actions.importViaDialog()
      }
    },
    {
      label: COPY.composer.moreMenu.outputSettings,
      icon: 'sliders',
      action: () => ui.openSettings('output')
    },
    {
      label: COPY.composer.moreMenu.shortcuts,
      icon: 'keyboard',
      action: () => ui.openSettings('shortcuts')
    }
  ])
}
</script>

<template>
  <header class="topbar drag">
    <div class="tb-left no-drag">
      <button
        class="icon-btn"
        :aria-label="collapsed ? COPY.nav.expandSidebar : COPY.nav.collapseSidebar"
        v-tip="collapsed ? COPY.nav.expandSidebar : COPY.nav.collapseSidebar"
        @click="toggleSidebar"
      >
        <AppIcon name="panelLeft" :size="18" />
      </button>
      <div class="tb-title-wrap">
        <div class="tb-title">{{ title }}</div>
        <div v-if="progressText" class="tb-progress">{{ progressText }}</div>
      </div>
    </div>

    <div class="tb-right no-drag">
      <button
        class="icon-btn"
        :aria-label="reading.open ? COPY.reading.backToChat : COPY.reading.enter"
        v-tip="reading.open ? COPY.reading.backToChat : COPY.reading.enter"
        :disabled="!readingAvailable"
        :class="{ on: reading.open }"
        data-reading-toggle
        @click="toggleReading"
      >
        <AppIcon :name="reading.open ? 'chat' : 'bookOpen'" :size="17" />
      </button>
      <button class="icon-btn" :aria-label="COPY.nav.search" v-tip="COPY.nav.search" @click="startSearch">
        <AppIcon name="search" :size="17" />
      </button>
      <button
        class="icon-btn"
        :aria-label="COPY.nav.more"
        v-tip="COPY.nav.more"
        @click="openMore"
      >
        <AppIcon name="more" :size="18" />
      </button>
    </div>
  </header>
</template>

<style scoped>
.topbar {
  height: var(--titlebar-height);
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 0 12px 0 10px;
}
.tb-left {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.tb-title-wrap {
  min-width: 0;
  display: flex;
  align-items: baseline;
  gap: 10px;
}
.tb-title {
  font-size: var(--text-sm);
  font-weight: 550;
  color: var(--text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 44vw;
}
.tb-progress {
  flex: none;
  font-size: var(--text-2xs);
  color: var(--text-tertiary);
  font-variant-numeric: tabular-nums;
}
.tb-right {
  display: flex;
  align-items: center;
  gap: 2px;
  flex: none;
}
.tb-right .icon-btn.on {
  color: var(--accent-text);
  background: var(--bg-active);
}
.tb-right .icon-btn:disabled {
  opacity: 0.35;
  cursor: default;
}
.tb-right .icon-btn:disabled:hover {
  background: transparent;
  color: inherit;
}
</style>
