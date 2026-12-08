<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import AppIcon from '../common/AppIcon.vue'
import BrandMark from '../common/BrandMark.vue'
import { useLibraryStore } from '../../stores/library'
import { useSettingsStore } from '../../stores/settings'
import { useChatStore } from '../../stores/chat'
import { useUiStore } from '../../stores/ui'
import { useConversationActions } from '../../composables/useConversationActions'
import { useConversationMenu } from '../../composables/useConversationMenu'
import { COPY } from '@shared/copy'
import {
  DEFAULT_SIDEBAR_WIDTH,
  MAX_SIDEBAR_WIDTH,
  MIN_SIDEBAR_WIDTH
} from '@shared/constants'
import type { Conversation } from '@shared/types'

const library = useLibraryStore()
const settings = useSettingsStore()
const chat = useChatStore()
const ui = useUiStore()
const actions = useConversationActions()
const menu = useConversationMenu()

const searchOpen = ref(false)
const query = ref('')
const searchInput = ref<HTMLInputElement>()
const projectsAnchor = ref<HTMLElement>()

const width = ref(settings.settings.sidebarWidth || DEFAULT_SIDEBAR_WIDTH)
watch(
  () => settings.settings.sidebarWidth,
  (value) => {
    width.value = value || DEFAULT_SIDEBAR_WIDTH
  }
)

const collapsed = computed(() => settings.settings.sidebarCollapsed)

const RAIL_WIDTH = 57
const MIN_MAIN_WIDTH = 420
const windowWidth = ref(window.innerWidth)
const panelWidth = computed(() =>
  clamped(Math.min(width.value, windowWidth.value - RAIL_WIDTH - MIN_MAIN_WIDTH))
)

function onWindowResize(): void {
  windowWidth.value = window.innerWidth
}

function byUpdated(a: Conversation, b: Conversation): number {
  return b.updatedAt - a.updatedAt
}

const activeItems = computed(() => library.conversations.filter((c) => !c.archived))
const pinnedItems = computed(() => activeItems.value.filter((c) => c.pinned).sort(byUpdated))
const projectGroups = computed(() =>
  library.projects.map((project) => ({
    project,
    items: activeItems.value
      .filter((c) => !c.pinned && c.projectId === project.id)
      .sort(byUpdated)
  }))
)
const recentItems = computed(() =>
  activeItems.value.filter((c) => !c.pinned && !c.projectId).sort(byUpdated)
)
const archivedItems = computed(() =>
  library.conversations.filter((c) => c.archived).sort(byUpdated)
)
const pinned = computed(() => settings.settings.pinnedOpen)
const projectsOpen = computed(() => settings.settings.projectsOpen)
const recentOpen = computed(() => settings.settings.recentOpen)
const archivedOpen = computed(() => settings.settings.archivedOpen)

const searchResults = computed(() => {
  const q = query.value.trim().toLowerCase()
  if (!q) return []
  return library.conversations
    .filter(
      (c) => c.title.toLowerCase().includes(q) || c.bookTitle.toLowerCase().includes(q)
    )
    .sort(byUpdated)
})

const showSearch = computed(() => searchOpen.value && query.value.trim().length > 0)

async function toggleSearch(): Promise<void> {
  if (collapsed.value) {
    await settings.update({ sidebarCollapsed: false })
  }
  searchOpen.value = !searchOpen.value
  if (searchOpen.value) {
    await nextTick()
    searchInput.value?.focus()
  } else {
    query.value = ''
  }
}

function openSearchFromEvent(): void {
  void (async () => {
    if (collapsed.value) await settings.update({ sidebarCollapsed: false })
    searchOpen.value = true
    await nextTick()
    searchInput.value?.focus()
  })()
}

function collapse(): void {
  void settings.update({ sidebarCollapsed: true })
}

function toggleSection(key: 'pinnedOpen' | 'projectsOpen' | 'recentOpen' | 'archivedOpen'): void {
  void settings.update({ [key]: !settings.settings[key] })
}

function toggleProject(id: string): void {
  const list = settings.settings.collapsedProjects.includes(id)
    ? settings.settings.collapsedProjects.filter((item) => item !== id)
    : [...settings.settings.collapsedProjects, id]
  void settings.update({ collapsedProjects: list })
}

function projectCollapsed(id: string): boolean {
  return settings.settings.collapsedProjects.includes(id)
}

function clamped(value: number): number {
  return Math.max(MIN_SIDEBAR_WIDTH, Math.min(MAX_SIDEBAR_WIDTH, value))
}

let removeResize: (() => void) | null = null

function startResize(event: PointerEvent): void {
  if (collapsed.value) return
  event.preventDefault()
  const startX = event.clientX
  const startWidth = panelWidth.value
  const onMove = (moveEvent: PointerEvent): void => {
    width.value = clamped(startWidth + moveEvent.clientX - startX)
  }
  const onUp = (): void => {
    document.removeEventListener('pointermove', onMove)
    document.removeEventListener('pointerup', onUp)
    removeResize = null
    if (width.value !== settings.settings.sidebarWidth) {
      void settings.update({ sidebarWidth: width.value })
    }
  }
  removeResize = () => {
    document.removeEventListener('pointermove', onMove)
    document.removeEventListener('pointerup', onUp)
  }
  document.body.classList.add('resizing-sidebar')
  document.addEventListener('pointermove', onMove)
  document.addEventListener('pointerup', onUp, { once: true })
}

function resetWidth(): void {
  width.value = DEFAULT_SIDEBAR_WIDTH
  void settings.update({ sidebarWidth: DEFAULT_SIDEBAR_WIDTH })
}

function convMenu(event: MouseEvent, conv: Conversation): void {
  event.preventDefault()
  event.stopPropagation()
  menu.openConversationMenu(event.clientX, event.clientY, conv)
}

function convMore(event: MouseEvent, conv: Conversation): void {
  event.stopPropagation()
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
  menu.openConversationMenu(rect.right + 4, rect.top, conv)
}

function projectMenu(event: MouseEvent, index: number, projectId: string): void {
  event.preventDefault()
  event.stopPropagation()
  const project = library.projects.find((p) => p.id === projectId)
  if (!project) return
  menu.openProjectMenu(event.clientX, event.clientY, project, index)
}

function projectMore(event: MouseEvent, index: number, projectId: string): void {
  event.stopPropagation()
  const project = library.projects.find((p) => p.id === projectId)
  if (!project) return
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
  menu.openProjectMenu(rect.right + 4, rect.top, project, index)
}

async function newChat(): Promise<void> {
  await actions.startDraft()
}

function openHome(): void {
  void actions.openHome()
}

const draggingConvId = ref<string | null>(null)
const dropTarget = ref<string | null>(null)
let expandTimer: number | null = null

function clearExpandTimer(): void {
  if (expandTimer != null) {
    window.clearTimeout(expandTimer)
    expandTimer = null
  }
}

function clearDrop(): void {
  dropTarget.value = null
  clearExpandTimer()
}

function onConvDragStart(event: DragEvent, conv: Conversation): void {
  draggingConvId.value = conv.id
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData('text/plain', conv.id)
  }
}

function onConvDragEnd(): void {
  draggingConvId.value = null
  clearDrop()
}

function onProjectDragOver(event: DragEvent, projectId: string): void {
  if (!draggingConvId.value) return
  event.preventDefault()
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
  dropTarget.value = projectId
  if (projectCollapsed(projectId) && expandTimer == null) {
    expandTimer = window.setTimeout(() => {
      expandTimer = null
      if (projectCollapsed(projectId)) void settings.update({
        collapsedProjects: settings.settings.collapsedProjects.filter((id) => id !== projectId)
      })
    }, 600)
  }
}

function onProjectDragLeave(event: DragEvent, projectId: string): void {
  if (dropTarget.value !== projectId) return
  const el = event.currentTarget as HTMLElement | null
  const next = event.relatedTarget
  if (el && next instanceof Node && el.contains(next)) return
  dropTarget.value = null
  clearExpandTimer()
}

function onProjectDrop(event: DragEvent, projectId: string): void {
  if (!draggingConvId.value) return
  event.preventDefault()
  const convId = draggingConvId.value
  draggingConvId.value = null
  clearDrop()
  void actions.dropConversationToProject(convId, projectId)
}

function onUngroupedDragOver(event: DragEvent): void {
  if (!draggingConvId.value) return
  event.preventDefault()
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
  dropTarget.value = 'ungrouped'
}

function onUngroupedDragLeave(event: DragEvent): void {
  if (dropTarget.value !== 'ungrouped') return
  const el = event.currentTarget as HTMLElement | null
  const next = event.relatedTarget
  if (el && next instanceof Node && el.contains(next)) return
  dropTarget.value = null
}

function onUngroupedDrop(event: DragEvent): void {
  if (!draggingConvId.value) return
  event.preventDefault()
  const convId = draggingConvId.value
  draggingConvId.value = null
  clearDrop()
  void actions.dropConversationToProject(convId, null)
}

async function railSearch(): Promise<void> {
  if (collapsed.value) await settings.update({ sidebarCollapsed: false })
  await toggleSearch()
}

async function railProjects(): Promise<void> {
  if (collapsed.value) await settings.update({ sidebarCollapsed: false })
  if (!settings.settings.projectsOpen) await settings.update({ projectsOpen: true })
  await nextTick()
  projectsAnchor.value?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
}

function openDocuments(): void {
  ui.openSettings('documents')
}

function openSettings(): void {
  ui.openSettings('general')
}

function importFile(): void {
  void actions.importViaDialog()
}

function brandMenu(event: MouseEvent): void {
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
  ui.openMenu(rect.left, rect.bottom + 6, [
    { section: COPY.app.localLabel },
    {
      label: COPY.settings.title,
      icon: 'sliders',
      action: () => ui.openSettings('general')
    },
    {
      label: COPY.settings.tabs.about,
      icon: 'info',
      action: () => ui.openSettings('about')
    },
    {
      label: COPY.nav.collapseSidebar,
      icon: 'panelLeft',
      action: collapse
    },
    { divider: true },
    {
      label: COPY.composer.attach,
      icon: 'filePlus',
      action: importFile
    }
  ])
}

onMounted(() => {
  window.addEventListener('jingyu:search', openSearchFromEvent)
  window.addEventListener('resize', onWindowResize)
})

onBeforeUnmount(() => {
  window.removeEventListener('jingyu:search', openSearchFromEvent)
  window.removeEventListener('resize', onWindowResize)
  removeResize?.()
  document.body.classList.remove('resizing-sidebar')
})
</script>

<template>
  <aside
    class="sidebar"
    :class="{ collapsed }"
    :style="{ '--panel-width': `${panelWidth}px` }"
    data-sidebar
  >
    <div class="rail">
      <div class="rail-top drag" />
      <button
        class="rail-btn"
        :class="{ active: library.isDraft }"
        :aria-label="COPY.nav.newConversation"
        v-tip="COPY.nav.newConversation"
        data-rail="new-chat"
        @click="newChat"
      >
        <AppIcon name="pencil" :size="20" />
      </button>
      <button
        class="rail-btn"
        :class="{ active: !library.activeConversation && !library.isDraft }"
        :aria-label="COPY.nav.home"
        v-tip="COPY.nav.home"
        data-rail="home"
        @click="openHome"
      >
        <AppIcon name="home" :size="20" />
      </button>
      <button
        class="rail-btn"
        :class="{ active: searchOpen }"
        :aria-label="COPY.nav.search"
        v-tip="COPY.nav.search"
        data-rail="search"
        @click="railSearch"
      >
        <AppIcon name="search" :size="20" />
      </button>
      <button
        class="rail-btn"
        :aria-label="COPY.nav.projects"
        v-tip="COPY.nav.projects"
        data-rail="projects"
        @click="railProjects"
      >
        <AppIcon name="project" :size="20" />
      </button>
      <button
        class="rail-btn"
        :aria-label="COPY.nav.documents"
        v-tip="COPY.nav.documents"
        data-rail="documents"
        @click="openDocuments"
      >
        <AppIcon name="book" :size="20" />
      </button>

      <div class="rail-spacer" />

      <button
        class="rail-btn"
        :aria-label="COPY.nav.settings"
        v-tip="COPY.nav.settings"
        data-rail="settings"
        @click="openSettings"
      >
        <AppIcon name="sliders" :size="20" />
      </button>
    </div>

    <div v-if="!collapsed" class="panel">
      <div class="panel-top drag" />
      <header class="panel-head drag">
        <button
          class="brand no-drag"
          :aria-label="settings.appDisplayName"
          v-tip="settings.appDisplayName"
          @click="brandMenu"
        >
          <BrandMark :size="20" class="brand-mark" />
          <span class="brand-name">{{ settings.appDisplayName }}</span>
          <AppIcon name="chevronDown" :size="13" class="brand-chev" />
        </button>
        <div class="head-actions no-drag">
          <button class="icon-btn" :aria-label="COPY.nav.search" v-tip="COPY.nav.search" @click="toggleSearch">
            <AppIcon name="search" :size="17" />
          </button>
          <button
            class="icon-btn"
            :aria-label="COPY.nav.collapseSidebar"
            v-tip="COPY.nav.collapseSidebar"
            @click="collapse"
          >
            <AppIcon name="panelLeft" :size="17" />
          </button>
        </div>
      </header>

      <div v-if="searchOpen" class="search-row">
        <AppIcon name="search" :size="15" class="search-ic" />
        <input
          ref="searchInput"
          v-model="query"
          class="search-input"
          :placeholder="COPY.sidebar.searchPlaceholder"
          spellcheck="false"
          @keydown.esc="toggleSearch"
        />
        <button
          v-if="query"
          class="search-clear"
          :aria-label="COPY.common.close"
          @click="query = ''"
        >
          <AppIcon name="close" :size="13" />
        </button>
      </div>

      <button class="new-chat" :class="{ active: library.isDraft }" @click="newChat">
        <AppIcon name="pencil" :size="17" />
        <span>{{ COPY.sidebar.newChat }}</span>
      </button>

      <div class="list scroll-thin">
        <template v-if="showSearch">
          <div class="section-head static">
            <span class="section-title">搜索结果</span>
            <span class="section-count">{{ searchResults.length }}</span>
          </div>
          <div
            v-for="conv in searchResults"
            :key="conv.id"
            class="conv-row"
            :class="{ active: conv.id === library.activeConversationId, dragging: draggingConvId === conv.id }"
            draggable="true"
            @dragstart="onConvDragStart($event, conv)"
            @dragend="onConvDragEnd"
            @click="actions.openConversation(conv.id)"
            @contextmenu="convMenu($event, conv)"
          >
            <AppIcon name="bookOpen" :size="16" class="conv-icon" />
            <span class="conv-title">{{ conv.title }}</span>
            <span v-if="conv.archived" class="conv-hint">已归档</span>
            <button class="conv-more" :aria-label="COPY.nav.more" @click="convMore($event, conv)">
              <AppIcon name="more" :size="15" />
            </button>
          </div>
          <div v-if="searchResults.length === 0" class="empty-hint">
            {{ COPY.sidebar.noMatch }}
          </div>
        </template>

        <template v-else>
          <div v-if="pinnedItems.length > 0" class="section">
            <div class="section-head">
              <button class="section-main" @click="toggleSection('pinnedOpen')">
                <AppIcon :name="pinned ? 'chevronDown' : 'chevronRight'" :size="12" />
                <span class="section-title">{{ COPY.sidebar.pinned }}</span>
                <span class="section-count">{{ pinnedItems.length }}</span>
              </button>
            </div>
            <template v-if="pinned">
              <div
                v-for="conv in pinnedItems"
                :key="conv.id"
                class="conv-row"
                :class="{ active: conv.id === library.activeConversationId, dragging: draggingConvId === conv.id }"
                draggable="true"
                @dragstart="onConvDragStart($event, conv)"
                @dragend="onConvDragEnd"
                @click="actions.openConversation(conv.id)"
                @contextmenu="convMenu($event, conv)"
              >
                <AppIcon name="pin" :size="15" class="conv-icon" />
                <span class="conv-title">{{ conv.title }}</span>
                <span
                  v-if="chat.isBusy && chat.conversationId === conv.id"
                  class="conv-live"
                />
                <button class="conv-more" :aria-label="COPY.nav.more" @click="convMore($event, conv)">
                  <AppIcon name="more" :size="15" />
                </button>
              </div>
            </template>
          </div>

          <div ref="projectsAnchor" class="section">
            <div class="section-head">
              <button class="section-main" @click="toggleSection('projectsOpen')">
                <AppIcon :name="projectsOpen ? 'chevronDown' : 'chevronRight'" :size="12" />
                <span class="section-title">{{ COPY.sidebar.projects }}</span>
                <span class="section-count">{{ library.projects.length }}</span>
              </button>
              <button
                class="section-action"
                :aria-label="COPY.sidebar.newProject"
                v-tip="COPY.sidebar.newProject"
                @click="actions.createProject()"
              >
                <AppIcon name="plus" :size="14" />
              </button>
            </div>

            <template v-if="projectsOpen">
              <div v-if="library.projects.length === 0" class="project-empty">
                <button class="project-create" @click="actions.createProject()">
                  <AppIcon name="folderPlus" :size="15" />
                  <span>{{ COPY.sidebar.newProject }}</span>
                </button>
              </div>

              <div
                v-for="(group, index) in projectGroups"
                :key="group.project.id"
                class="project"
              >
                <div
                  class="project-row"
                  :class="{ 'drop-target': dropTarget === group.project.id }"
                  @contextmenu="projectMenu($event, index, group.project.id)"
                  @dragover="onProjectDragOver($event, group.project.id)"
                  @dragleave="onProjectDragLeave($event, group.project.id)"
                  @drop="onProjectDrop($event, group.project.id)"
                >
                  <button
                    class="project-main"
                    :aria-expanded="!projectCollapsed(group.project.id)"
                    @click="toggleProject(group.project.id)"
                  >
                    <AppIcon
                      :name="projectCollapsed(group.project.id) ? 'chevronRight' : 'chevronDown'"
                      :size="12"
                    />
                    <AppIcon
                      :name="projectCollapsed(group.project.id) ? 'folder' : 'folder'"
                      :size="15"
                      class="project-icon"
                    />
                    <span class="project-name">{{ group.project.name }}</span>
                    <span class="project-count">{{ group.items.length }}</span>
                  </button>
                  <button
                    class="conv-more"
                    :aria-label="COPY.nav.more"
                    @click="projectMore($event, index, group.project.id)"
                  >
                    <AppIcon name="more" :size="15" />
                  </button>
                </div>

                <template v-if="!projectCollapsed(group.project.id)">
                  <div
                    v-for="conv in group.items"
                    :key="conv.id"
                    class="conv-row indented"
                    :class="{ active: conv.id === library.activeConversationId, dragging: draggingConvId === conv.id }"
                    draggable="true"
                    @dragstart="onConvDragStart($event, conv)"
                    @dragend="onConvDragEnd"
                    @click="actions.openConversation(conv.id)"
                    @contextmenu="convMenu($event, conv)"
                  >
                    <AppIcon name="bookOpen" :size="15" class="conv-icon" />
                    <span class="conv-title">{{ conv.title }}</span>
                    <span
                      v-if="chat.isBusy && chat.conversationId === conv.id"
                      class="conv-live"
                    />
                    <button
                      class="conv-more"
                      :aria-label="COPY.nav.more"
                      @click="convMore($event, conv)"
                    >
                      <AppIcon name="more" :size="15" />
                    </button>
                  </div>
                  <div v-if="group.items.length === 0" class="project-no-conv">
                    {{ COPY.sidebar.projectEmpty }}
                  </div>
                </template>
              </div>
            </template>
          </div>

          <div
            class="section"
            :class="{ 'ungrouped-section': dropTarget === 'ungrouped' }"
            @dragover="onUngroupedDragOver"
            @dragleave="onUngroupedDragLeave"
            @drop="onUngroupedDrop"
          >
            <div class="section-head" :class="{ 'drop-target': dropTarget === 'ungrouped' }">
              <button class="section-main" @click="toggleSection('recentOpen')">
                <AppIcon :name="recentOpen ? 'chevronDown' : 'chevronRight'" :size="12" />
                <span class="section-title">{{ COPY.sidebar.recent }}</span>
                <span class="section-count">{{ recentItems.length }}</span>
              </button>
            </div>
            <template v-if="recentOpen">
              <div
                v-for="conv in recentItems"
                :key="conv.id"
                class="conv-row"
                :class="{ active: conv.id === library.activeConversationId, dragging: draggingConvId === conv.id }"
                draggable="true"
                @dragstart="onConvDragStart($event, conv)"
                @dragend="onConvDragEnd"
                @click="actions.openConversation(conv.id)"
                @contextmenu="convMenu($event, conv)"
              >
                <AppIcon name="bookOpen" :size="16" class="conv-icon" />
                <span class="conv-title">{{ conv.title }}</span>
                <span
                  v-if="chat.isBusy && chat.conversationId === conv.id"
                  class="conv-live"
                />
                <button class="conv-more" :aria-label="COPY.nav.more" @click="convMore($event, conv)">
                  <AppIcon name="more" :size="15" />
                </button>
              </div>
              <div v-if="recentItems.length === 0" class="empty-hint">
                {{ COPY.sidebar.noConversations }}
              </div>
            </template>
          </div>

          <div v-if="archivedItems.length > 0" class="section">
            <div class="section-head">
              <button class="section-main" @click="toggleSection('archivedOpen')">
                <AppIcon :name="archivedOpen ? 'chevronDown' : 'chevronRight'" :size="12" />
                <span class="section-title">{{ COPY.sidebar.archived }}</span>
                <span class="section-count">{{ archivedItems.length }}</span>
              </button>
            </div>
            <template v-if="archivedOpen">
              <div
                v-for="conv in archivedItems"
                :key="conv.id"
                class="conv-row archived"
                :class="{ active: conv.id === library.activeConversationId, dragging: draggingConvId === conv.id }"
                draggable="true"
                @dragstart="onConvDragStart($event, conv)"
                @dragend="onConvDragEnd"
                @click="actions.openConversation(conv.id)"
                @contextmenu="convMenu($event, conv)"
              >
                <AppIcon name="archive" :size="15" class="conv-icon" />
                <span class="conv-title">{{ conv.title }}</span>
                <button class="conv-more" :aria-label="COPY.nav.more" @click="convMore($event, conv)">
                  <AppIcon name="more" :size="15" />
                </button>
              </div>
            </template>
          </div>
        </template>
      </div>

      <footer class="panel-foot">
        <button class="foot-row" @click="importFile">
          <AppIcon name="filePlus" :size="16" />
          <span>{{ COPY.sidebar.importFile }}</span>
          <span class="foot-version">{{ COPY.app.localLabel }}</span>
        </button>
      </footer>

      <div
        class="resizer"
        role="separator"
        aria-orientation="vertical"
        :aria-label="COPY.settings.general.resetSidebar"
        @pointerdown="startResize"
        @dblclick="resetWidth"
      />
    </div>
  </aside>
</template>

<style scoped>
.sidebar {
  display: flex;
  height: 100%;
  flex: none;
  background: var(--bg-sidebar);
  border-right: 1px solid var(--border-subtle);
  position: relative;
  z-index: 5;
}
.rail {
  width: var(--rail-width);
  flex: none;
  display: flex;
  flex-direction: column;
  align-items: center;
  padding-bottom: 10px;
  gap: 2px;
}
.rail-top {
  height: var(--top-space, 52px);
  width: 100%;
  flex: none;
}
.rail-btn {
  width: 38px;
  height: 38px;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--radius-md);
  color: var(--text-secondary);
  transition: background var(--dur-fast) var(--ease), color var(--dur-fast) var(--ease);
}
.rail-btn:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}
.rail-btn.active {
  background: var(--bg-selected);
  color: var(--text-primary);
}
.rail-spacer {
  flex: 1;
}

.panel {
  width: var(--panel-width);
  flex: none;
  display: flex;
  flex-direction: column;
  min-width: 0;
  position: relative;
}
.panel-top {
  height: calc(var(--top-space, 52px) - 6px);
  flex: none;
}
.panel-head {
  height: 38px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 8px 0 10px;
}
.brand {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 3px 6px;
  border-radius: var(--radius-sm);
  color: var(--text-primary);
  min-width: 0;
  flex: 1;
}
.brand:hover {
  background: var(--bg-hover);
}
.brand-mark {
  color: var(--text-primary);
}
.brand-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--text-lg);
  font-weight: 650;
  letter-spacing: 0.1px;
}
.brand-chev {
  color: var(--text-tertiary);
  margin-top: 2px;
  flex: none;
}
.head-actions {
  display: flex;
  gap: 1px;
  flex: none;
}
.search-row {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 2px 10px 6px;
  padding: 0 8px;
  height: 30px;
  border-radius: var(--radius-sm);
  background: var(--bg-inset);
  border: 1px solid var(--border-subtle);
}
.search-row:focus-within {
  border-color: var(--border-strong);
}
.search-ic {
  color: var(--text-tertiary);
}
.search-input {
  flex: 1;
  min-width: 0;
  border: none;
  outline: none;
  background: transparent;
  font-size: var(--text-sm);
  color: var(--text-primary);
  user-select: text;
}
.search-input::placeholder {
  color: var(--text-quaternary);
}
.search-clear {
  width: 18px;
  height: 18px;
  border-radius: 50%;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--text-tertiary);
}
.search-clear:hover {
  background: var(--bg-active);
  color: var(--text-primary);
}
.new-chat {
  display: flex;
  align-items: center;
  gap: 8px;
  height: 34px;
  margin: 2px 8px 4px;
  padding: 0 8px;
  border-radius: var(--radius-sm);
  color: var(--text-primary);
  font-size: var(--text-sm);
  font-weight: 500;
}
.new-chat:hover {
  background: var(--bg-hover);
}
.new-chat.active {
  background: var(--bg-selected);
}
.new-chat .app-icon {
  color: var(--text-secondary);
}
.list {
  flex: 1;
  overflow-y: auto;
  overflow-x: hidden;
  padding: 0 7px 10px;
}
.section {
  margin-bottom: 6px;
}
.section-head {
  display: flex;
  align-items: center;
  gap: 2px;
  padding: 2px 2px 2px 0;
  min-height: 28px;
}
.section-head.static {
  padding-left: 8px;
  gap: 8px;
}
.section-head.drop-target {
  background: var(--accent-soft);
  border-radius: var(--radius-sm);
  outline: 1px solid var(--accent);
  outline-offset: -1px;
}
.section-main {
  flex: 1;
  display: flex;
  align-items: center;
  gap: 6px;
  height: 26px;
  padding: 0 6px;
  border-radius: 6px;
  color: var(--text-tertiary);
  min-width: 0;
}
.section-main:hover {
  color: var(--text-secondary);
}
.section-title {
  font-size: var(--text-2xs);
  font-weight: 620;
  letter-spacing: 0.4px;
  text-transform: uppercase;
  white-space: nowrap;
}
.section-count {
  font-size: var(--text-2xs);
  color: var(--text-quaternary);
  font-variant-numeric: tabular-nums;
}
.section-action {
  width: 22px;
  height: 22px;
  border-radius: 5px;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--text-tertiary);
  flex: none;
  margin-right: 2px;
}
.section-action:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}
.project-empty {
  padding: 2px 6px 6px 10px;
}
.project-create {
  display: flex;
  align-items: center;
  gap: 7px;
  height: 30px;
  padding: 0 8px;
  border-radius: var(--radius-sm);
  color: var(--text-tertiary);
  font-size: var(--text-sm);
  width: 100%;
}
.project-create:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}
.project {
  margin-bottom: 2px;
}
.project-row {
  display: flex;
  align-items: center;
  height: 31px;
  border-radius: var(--radius-sm);
  padding-right: 4px;
}
.project-row:hover {
  background: var(--bg-hover);
}
.project-row.drop-target {
  background: var(--accent-soft);
  outline: 1px solid var(--accent);
  outline-offset: -1px;
}
.project-main {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 6px;
  height: 100%;
  padding: 0 4px 0 8px;
  color: var(--text-secondary);
  text-align: left;
}
.project-icon {
  color: var(--text-tertiary);
}
.project-name {
  flex: 1;
  min-width: 0;
  font-size: var(--text-sm);
  font-weight: 500;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.project-count {
  font-size: var(--text-2xs);
  color: var(--text-quaternary);
  font-variant-numeric: tabular-nums;
  margin-right: 2px;
}
.project:hover .project-count {
  display: none;
}
.project-no-conv {
  padding: 3px 10px 5px 36px;
  font-size: var(--text-xs);
  color: var(--text-quaternary);
}
.conv-row {
  display: flex;
  align-items: center;
  gap: 8px;
  height: 32px;
  padding: 0 4px 0 9px;
  border-radius: var(--radius-sm);
  color: var(--text-secondary);
  cursor: default;
  min-width: 0;
}
.conv-row.indented {
  padding-left: 30px;
}
.conv-row:hover {
  background: var(--bg-hover);
}
.conv-row.active {
  background: var(--bg-selected);
  color: var(--text-primary);
}
.conv-row.archived {
  color: var(--text-tertiary);
}
.conv-row.dragging {
  opacity: 0.45;
}
.conv-icon {
  color: var(--text-tertiary);
  flex: none;
}
.conv-row.active .conv-icon {
  color: var(--text-secondary);
}
.conv-title {
  flex: 1;
  min-width: 0;
  font-size: var(--text-sm);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.conv-row.active .conv-title {
  font-weight: 500;
}
.conv-hint {
  flex: none;
  font-size: var(--text-2xs);
  color: var(--text-quaternary);
}
.conv-more {
  display: none;
  width: 22px;
  height: 22px;
  align-items: center;
  justify-content: center;
  border-radius: 5px;
  color: var(--text-tertiary);
  flex: none;
}
.conv-row:hover .conv-more,
.project-row:hover .conv-more,
.conv-row.active .conv-more {
  display: inline-flex;
}
.conv-more:hover {
  background: var(--bg-active);
  color: var(--text-primary);
}
.conv-live {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--accent);
  flex: none;
  animation: pulse 1.1s ease-in-out infinite;
}
@keyframes pulse {
  0%,
  100% {
    opacity: 0.35;
    transform: scale(0.8);
  }
  50% {
    opacity: 1;
    transform: scale(1);
  }
}
.empty-hint {
  padding: 10px;
  font-size: var(--text-xs);
  color: var(--text-quaternary);
  line-height: 1.6;
}
.panel-foot {
  flex: none;
  padding: 6px 8px 8px;
  border-top: 1px solid var(--border-subtle);
}
.foot-row {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  height: 30px;
  padding: 0 8px;
  border-radius: var(--radius-sm);
  color: var(--text-secondary);
  font-size: var(--text-sm);
}
.foot-row:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}
.foot-version {
  margin-left: auto;
  font-size: var(--text-2xs);
  color: var(--text-quaternary);
}
.resizer {
  position: absolute;
  top: 0;
  right: -3px;
  width: 6px;
  height: 100%;
  cursor: col-resize;
  z-index: 6;
}
.resizer:hover,
.resizer:active {
  background: color-mix(in srgb, var(--accent) 45%, transparent);
}
</style>

<style>
body.resizing-sidebar {
  cursor: col-resize;
}
body.resizing-sidebar * {
  cursor: col-resize !important;
  user-select: none !important;
}
</style>
