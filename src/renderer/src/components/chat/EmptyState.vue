<script setup lang="ts">
import { computed } from 'vue'
import BrandMark from '../common/BrandMark.vue'
import AppIcon from '../common/AppIcon.vue'
import { useLibraryStore } from '../../stores/library'
import { useSettingsStore } from '../../stores/settings'
import { useUiStore } from '../../stores/ui'
import { useConversationActions } from '../../composables/useConversationActions'
import { COPY } from '@shared/copy'
import type { Book } from '@shared/types'

const library = useLibraryStore()
const settings = useSettingsStore()
const ui = useUiStore()
const actions = useConversationActions()

const hasBooks = computed(() => library.books.length > 0)

function selectDocument(event: MouseEvent): void {
  if (!hasBooks.value) {
    void addFile()
    return
  }
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
  ui.openMenu(rect.left, rect.bottom + 6, [
    { section: COPY.chat.chooseDocument },
    ...library.books.map((book: Book) => ({
      label: book.title,
      icon: book.format === 'epub' ? 'bookOpen' : 'fileText',
      hint: book.format.toUpperCase(),
      action: () => {
        void actions.selectBookForDraft(book.id)
      }
    })),
    { divider: true },
    {
      label: COPY.chat.addFile,
      icon: 'filePlus',
      action: () => {
        void addFile()
      }
    }
  ])
}

function selectProject(event: MouseEvent): void {
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
  const items: Parameters<typeof ui.openMenu>[2] = [
    { section: COPY.chat.chooseProject }
  ]
  for (const project of library.projects) {
    items.push({
      label: project.name,
      icon: 'folder',
      hint: `${project.conversationCount}`,
      action: () => {
        const conv = library.conversations
          .filter((c) => c.projectId === project.id && !c.archived)
          .sort((a, b) => b.updatedAt - a.updatedAt)[0]
        if (!conv) {
          ui.toast(COPY.sidebar.projectEmpty)
          return
        }
        void actions.openConversation(conv.id)
      }
    })
  }
  items.push({ divider: true })
  items.push({
    label: COPY.sidebar.newProject,
    icon: 'folderPlus',
    action: () => {
      void actions.createProject()
    }
  })
  ui.openMenu(rect.left, rect.bottom + 6, items)
}

async function addFile(): Promise<void> {
  await actions.importViaDialog()
}

function chooseRecent(event: MouseEvent): void {
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
  const recent = [...library.conversations]
    .filter((c) => !c.archived)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, 8)
  ui.openMenu(rect.left, rect.bottom + 6, [
    { section: COPY.sidebar.recent },
    ...recent.map((conv) => ({
      label: conv.title,
      icon: 'bookOpen',
      hint: conv.bookTitle,
      action: () => {
        void actions.openConversation(conv.id)
      }
    }))
  ])
}
</script>

<template>
  <div class="empty">
    <div class="empty-inner">
      <div class="mark">
        <BrandMark :size="44" />
      </div>
      <h1 class="title">{{ settings.appDisplayName }}</h1>
      <p class="sub">{{ COPY.chat.emptySub }}</p>

      <div class="actions">
        <button class="btn primary" @click="actions.startDraft()">
          <AppIcon name="pencil" :size="16" />
          {{ COPY.nav.newConversation }}
        </button>
        <button class="btn" @click="selectDocument">
          <AppIcon :name="hasBooks ? 'bookOpen' : 'filePlus'" :size="15" />
          {{ hasBooks ? COPY.chat.chooseDocument : COPY.chat.addFile }}
        </button>
      </div>

      <div v-if="library.projects.length > 0 || library.conversations.length > 0" class="links">
        <button v-if="library.projects.length > 0" class="link" @click="selectProject">
          <AppIcon name="project" :size="14" />
          {{ COPY.chat.chooseProject }}
        </button>
        <span v-if="library.projects.length > 0 && library.conversations.length > 0" class="dot" />
        <button v-if="library.conversations.length > 0" class="link" @click="chooseRecent">
          <AppIcon name="clock" :size="14" />
          {{ COPY.chat.resumeRecent }}
        </button>
      </div>

      <p class="hint">{{ COPY.app.tagline }}</p>
    </div>
  </div>
</template>

<style scoped>
.empty {
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 0 28px 6vh;
}
.empty-inner {
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  max-width: 420px;
}
.mark {
  width: 68px;
  height: 68px;
  border-radius: 19px;
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--bg-inset);
  border: 1px solid var(--border-subtle);
  color: var(--text-primary);
  margin-bottom: 18px;
}
.title {
  font-size: 23px;
  font-weight: 640;
  letter-spacing: 0.2px;
  margin: 0 0 8px;
  color: var(--text-primary);
  max-width: 100%;
  overflow-wrap: anywhere;
}
.sub {
  font-size: var(--text-base);
  line-height: 1.7;
  color: var(--text-secondary);
  margin: 0 0 22px;
}
.actions {
  display: flex;
  align-items: center;
  gap: 8px;
}
.links {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-top: 18px;
}
.link {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: var(--text-xs);
  color: var(--text-tertiary);
  padding: 3px 2px;
  border-radius: 5px;
}
.link:hover {
  color: var(--text-primary);
}
.dot {
  width: 2px;
  height: 2px;
  border-radius: 50%;
  background: var(--text-quaternary);
}
.hint {
  margin: 34px 0 0;
  font-size: var(--text-2xs);
  color: var(--text-quaternary);
  letter-spacing: 0.2px;
}
</style>
