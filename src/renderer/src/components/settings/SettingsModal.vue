<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import AppIcon from '../common/AppIcon.vue'
import BrandMark from '../common/BrandMark.vue'
import { useSettingsStore } from '../../stores/settings'
import { useLibraryStore } from '../../stores/library'
import { useChatStore } from '../../stores/chat'
import { useReflowStore } from '../../stores/reflow'
import { useReadingStore } from '../../stores/reading'
import { useUiStore } from '../../stores/ui'
import { useConversationActions } from '../../composables/useConversationActions'
import ReflowDialog from '../reading/ReflowDialog.vue'
import ReflowJobPanel from '../reading/ReflowJobPanel.vue'
import { COPY } from '@shared/copy'
import {
  APP_NAME,
  BACKUP_RETENTION_OPTIONS,
  CONTENT_WIDTHS,
  DEFAULT_SETTINGS,
  HISTORY_RETENTION_OPTIONS,
  MAX_APP_DISPLAY_NAME,
  RESPONSE_STYLES,
  SPEED_PRESETS,
  TXT_ENCODINGS,
  normalizeAppDisplayName
} from '@shared/constants'
import type {
  AppInfo,
  BookDetail,
  ContentWidth,
  Conversation,
  DatabaseBackup,
  DatabaseBackupState,
  ReflowStatus,
  SettingsTab,
  ThemeMode
} from '@shared/types'
import type { MenuItem } from '../../stores/ui'
import { formatBytes } from '../../utils/format'

const settings = useSettingsStore()
const library = useLibraryStore()
const chat = useChatStore()
const reflow = useReflowStore()
const reading = useReadingStore()
const ui = useUiStore()
const actions = useConversationActions()

const reflowStatuses = reactive<Record<string, ReflowStatus>>({})
const backupState = ref<DatabaseBackupState | null>(null)
const backupBusy = ref<'create' | 'restore' | 'delete' | 'cleanup' | null>(null)
const backupReloading = ref(false)
const reflowDialog = ref<{
  bookId: string
  pageCount: number
  currentPage: number
  mode: 'first' | 'regenerate' | 'reocr'
} | null>(null)
const reflowPanelBook = ref<string | null>(null)

const tabs: { key: SettingsTab; label: string; icon: string }[] = [
  { key: 'general', label: COPY.settings.tabs.general, icon: 'sliders' },
  { key: 'appearance', label: COPY.settings.tabs.appearance, icon: 'sun' },
  { key: 'output', label: COPY.settings.tabs.output, icon: 'zap' },
  { key: 'documents', label: COPY.settings.tabs.documents, icon: 'book' },
  { key: 'shortcuts', label: COPY.settings.tabs.shortcuts, icon: 'keyboard' },
  { key: 'about', label: COPY.settings.tabs.about, icon: 'info' }
]

const info = ref<AppInfo | null>(null)
const displayNameText = ref(settings.appDisplayName)
const nameFocused = ref(false)
const titleText = ref(settings.settings.defaultConversationTitle)
const promptText = ref(settings.settings.defaultPrompt)
const chunkInput = ref(String(settings.settings.chunkSize))
const speedInput = ref(String(settings.settings.customSpeed))
const fontLocal = ref(settings.settings.fontSize)
const lineLocal = ref(settings.settings.lineHeight)

const details = reactive<Record<string, BookDetail>>({})
const loadingBook = reactive<Record<string, boolean>>({})
const covers = reactive<Record<string, string>>({})
const expanded = ref<string[]>([])
const chaptersOpen = ref<string[]>([])

const pdfCoverKeys = computed(() =>
  library.books
    .filter((book) => book.format === 'pdf' && book.hasThumbnail)
    .map((book) => book.id)
    .join(',')
)

watch(
  [() => ui.settingsTab, pdfCoverKeys],
  () => {
    if (ui.settingsTab === 'documents') {
      void loadCovers()
      void loadBackups()
    }
  },
  { immediate: true }
)

function backupErrorMessage(error: unknown): string {
  const raw = (error as Error).message || String(error)
  return raw.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '')
}

async function loadBackups(): Promise<void> {
  try {
    backupState.value = await window.api.database.state()
  } catch (error) {
    ui.toast(backupErrorMessage(error), 'error', 5200)
  }
}

async function createDatabaseBackup(): Promise<void> {
  if (backupBusy.value) return
  backupBusy.value = 'create'
  try {
    await window.api.database.createBackup()
    await loadBackups()
    ui.toast(COPY.settings.database.createDone, 'success')
  } catch (error) {
    ui.toast(`${COPY.settings.database.createFailed}：${backupErrorMessage(error)}`, 'error', 5200)
  } finally {
    backupBusy.value = null
  }
}

async function restoreDatabaseBackup(backup: DatabaseBackup): Promise<void> {
  if (backupBusy.value) return
  const ok = await ui.confirm({
    title: COPY.settings.database.restoreTitle,
    message: COPY.settings.database.restoreMessage(
      formatDateTime(backup.createdAt),
      formatSize(backup.size)
    ),
    confirmText: COPY.settings.database.restoreConfirm,
    danger: true
  })
  if (!ok) return
  backupBusy.value = 'restore'
  backupReloading.value = true
  try {
    await window.api.database.restoreBackup(backup.id)
    ui.toast(COPY.settings.database.restoreDone, 'success', 4200)
    window.setTimeout(() => {
      window.location.reload()
    }, 700)
  } catch (error) {
    backupBusy.value = null
    backupReloading.value = false
    ui.toast(`${COPY.settings.database.restoreFailed}：${backupErrorMessage(error)}`, 'error', 6500)
  }
}

async function deleteDatabaseBackup(backup: DatabaseBackup): Promise<void> {
  if (backupBusy.value) return
  const ok = await ui.confirm({
    title: COPY.settings.database.deleteTitle,
    message: COPY.settings.database.deleteMessage(formatDateTime(backup.createdAt)),
    confirmText: COPY.settings.database.deleteConfirm,
    danger: true
  })
  if (!ok) return
  backupBusy.value = 'delete'
  try {
    await window.api.database.deleteBackup(backup.id)
    await loadBackups()
    ui.toast(COPY.settings.database.deleted, 'success')
  } catch (error) {
    ui.toast(`${COPY.settings.database.deleteFailed}：${backupErrorMessage(error)}`, 'error', 5200)
  } finally {
    backupBusy.value = null
  }
}

async function cleanupDatabaseBackups(): Promise<void> {
  if (backupBusy.value) return
  try {
    const preview = await window.api.database.cleanupPreview(settings.settings.backupRetention)
    if (preview.removable.length === 0) {
      ui.toast(COPY.settings.database.cleanupNone)
      return
    }
    const ok = await ui.confirm({
      title: COPY.settings.database.cleanupTitle,
      message: COPY.settings.database.cleanupMessage(
        preview.removable.length,
        formatSize(preview.removableBytes),
        preview.keep
      ),
      confirmText: COPY.settings.database.cleanupConfirm,
      danger: true
    })
    if (!ok) return
    backupBusy.value = 'cleanup'
    const result = await window.api.database.cleanup(settings.settings.backupRetention)
    await loadBackups()
    ui.toast(
      COPY.settings.database.cleanupDone(result.removed.length, formatSize(result.freedBytes)),
      'success',
      4200
    )
  } catch (error) {
    ui.toast(`${COPY.settings.database.cleanupFailed}：${backupErrorMessage(error)}`, 'error', 5200)
  } finally {
    backupBusy.value = null
  }
}

async function setBackupRetention(keep: number): Promise<void> {
  if (settings.settings.backupRetention === keep) return
  await settings.update({ backupRetention: keep })
  await loadBackups()
}

async function loadCovers(): Promise<void> {
  for (const book of library.books) {
    if (book.format !== 'pdf' || !book.hasThumbnail || covers[book.id]) continue
    try {
      const url = await window.api.pdf.thumbnail(book.id)
      if (url) covers[book.id] = url
    } catch {
      /* thumbnail is optional */
    }
  }
}

const themes: { key: ThemeMode; label: string; icon: string }[] = [
  { key: 'system', label: COPY.settings.appearance.themeSystem, icon: 'monitor' },
  { key: 'light', label: COPY.settings.appearance.themeLight, icon: 'sun' },
  { key: 'dark', label: COPY.settings.appearance.themeDark, icon: 'moon' }
]

const currentTab = computed(() => tabs.find((item) => item.key === ui.settingsTab) ?? tabs[0])
const currentStyle = computed(
  () => RESPONSE_STYLES.find((style) => style.size === settings.settings.chunkSize) ?? null
)
const previewStyle = computed(() => ({
  fontSize: `${fontLocal.value}px`,
  lineHeight: String(lineLocal.value)
}))
const modKey = computed(() => (info.value?.platform === 'darwin' ? '⌘' : 'Ctrl'))

const shortcutGroups = computed(() => [
  {
    title: '输入',
    rows: [
      { label: COPY.settings.shortcuts.send, keys: ['Enter'] },
      { label: COPY.settings.shortcuts.newline, keys: ['Shift', 'Enter'] },
      { label: COPY.settings.shortcuts.continue, keys: ['Ctrl / ⌘', 'Enter'] },
      { label: COPY.settings.shortcuts.stop, keys: ['Esc'] }
    ]
  },
  {
    title: '导航',
    rows: [
      { label: COPY.settings.shortcuts.settings, keys: [modKey.value, ','] },
      { label: COPY.settings.shortcuts.search, keys: [modKey.value, 'F / K'] },
      { label: COPY.settings.shortcuts.close, keys: ['Esc'] }
    ]
  }
])

const platformLabel = computed(() => {
  switch (info.value?.platform) {
    case 'darwin':
      return 'macOS'
    case 'win32':
      return 'Windows'
    case 'linux':
      return 'Linux'
    default:
      return COPY.common.unknown
  }
})

let nameTimer: number | null = null

watch(
  () => settings.appDisplayName,
  (value) => {
    if (!nameFocused.value) displayNameText.value = value
  }
)
watch(
  () => settings.settings.defaultConversationTitle,
  (value) => {
    titleText.value = value
  }
)
watch(
  () => settings.settings.defaultPrompt,
  (value) => {
    promptText.value = value
  }
)
watch(
  () => settings.settings.chunkSize,
  (value) => {
    chunkInput.value = String(value)
  }
)
watch(
  () => settings.settings.customSpeed,
  (value) => {
    speedInput.value = String(value)
  }
)
watch(
  () => settings.settings.fontSize,
  (value) => {
    fontLocal.value = value
  }
)
watch(
  () => settings.settings.lineHeight,
  (value) => {
    lineLocal.value = value
  }
)

onMounted(async () => {
  try {
    info.value = await window.api.info()
  } catch {
    /* ignore */
  }
})

onBeforeUnmount(() => {
  if (nameTimer !== null) window.clearTimeout(nameTimer)
})

function clearNameTimer(): void {
  if (nameTimer !== null) {
    window.clearTimeout(nameTimer)
    nameTimer = null
  }
}

function focusDisplayName(): void {
  nameFocused.value = true
}

function onDisplayNameInput(event: Event): void {
  const input = event.target as HTMLInputElement
  const value = Array.from(input.value).slice(0, MAX_APP_DISPLAY_NAME).join('')
  if (input.value !== value) input.value = value
  displayNameText.value = value
  clearNameTimer()
  const next = value.trim()
  if (!next) return
  nameTimer = window.setTimeout(() => {
    nameTimer = null
    void settings.update({ appDisplayName: next })
  }, 180)
}

function commitDisplayName(): void {
  clearNameTimer()
  nameFocused.value = false
  const value = normalizeAppDisplayName(displayNameText.value)
  displayNameText.value = value
  void settings.update({ appDisplayName: value })
}

function resetDisplayName(): void {
  clearNameTimer()
  nameFocused.value = false
  displayNameText.value = APP_NAME
  void settings.update({ appDisplayName: APP_NAME })
}

function close(): void {
  ui.closeSettings()
}

function setTab(tab: SettingsTab): void {
  ui.settingsTab = tab
}

async function setTheme(theme: ThemeMode): Promise<void> {
  await settings.update({ theme })
}

async function commitTitle(): Promise<void> {
  const value = titleText.value.trim() || DEFAULT_SETTINGS.defaultConversationTitle
  titleText.value = value
  await settings.update({ defaultConversationTitle: value })
}

async function commitPrompt(): Promise<void> {
  const value = promptText.value.trim() || DEFAULT_SETTINGS.defaultPrompt
  promptText.value = value
  await settings.update({ defaultPrompt: value })
}

async function setChunk(size: number): Promise<void> {
  await settings.update({ chunkSize: size })
}

async function commitChunk(): Promise<void> {
  const n = Math.round(Number(chunkInput.value))
  if (!Number.isFinite(n)) {
    chunkInput.value = String(settings.settings.chunkSize)
    return
  }
  const clamped = Math.max(100, Math.min(5000, n))
  chunkInput.value = String(clamped)
  await settings.update({ chunkSize: clamped })
}

async function setSpeed(key: string): Promise<void> {
  await settings.update({ outputSpeed: key as never })
}

async function commitSpeed(): Promise<void> {
  const n = Math.round(Number(speedInput.value))
  if (!Number.isFinite(n)) {
    speedInput.value = String(settings.settings.customSpeed)
    return
  }
  const clamped = Math.max(5, Math.min(600, n))
  speedInput.value = String(clamped)
  await settings.update({ customSpeed: clamped })
}

async function toggleThinking(): Promise<void> {
  await settings.update({ thinkingDelay: !settings.settings.thinkingDelay })
}

async function setRetention(turns: number): Promise<void> {
  const current = settings.settings.historyRetentionTurns
  if (turns === current) return
  if (turns < current) {
    const ok = await ui.confirm({
      title: COPY.settings.output.historyDecreaseTitle,
      message: COPY.settings.output.historyDecreaseMessage(turns),
      confirmText: COPY.settings.output.historyDecreaseConfirm
    })
    if (!ok) return
  }
  await settings.update({ historyRetentionTurns: turns })
  const active = library.activeConversation
  if (active) {
    if (chat.isBusy) await chat.stop()
    await actions.openConversation(active.id)
  }
  if (turns < current) ui.toast(COPY.settings.output.historyTrimmed, 'success')
}

function setFont(value: number): void {
  fontLocal.value = value
  void settings.update({ fontSize: value })
}

function setLine(value: number): void {
  lineLocal.value = value
  void settings.update({ lineHeight: value })
}

async function setContentWidth(contentWidth: ContentWidth): Promise<void> {
  await settings.setContentWidth(contentWidth)
}

async function resetSidebar(): Promise<void> {
  await settings.update({ sidebarWidth: 256 })
  ui.toast(COPY.settings.general.resetSidebarDone, 'success')
}

async function copyDataDir(): Promise<void> {
  if (!info.value?.dataDir) return
  try {
    await navigator.clipboard.writeText(info.value.dataDir)
    ui.toast(COPY.settings.general.copied, 'success', 1600)
  } catch {
    ui.toast(COPY.chat.copyFailed, 'error', 1600)
  }
}

async function openDataDir(): Promise<void> {
  try {
    await window.api.app.openDataDir()
  } catch (error) {
    ui.toast((error as Error).message, 'error')
  }
}

async function ensureDetail(bookId: string, force = false): Promise<void> {
  if (loadingBook[bookId]) return
  if (details[bookId] && !force) return
  loadingBook[bookId] = true
  try {
    details[bookId] = await window.api.library.get(bookId)
  } catch (error) {
    ui.toast((error as Error).message, 'error')
  } finally {
    loadingBook[bookId] = false
  }
}

async function toggleExpand(bookId: string): Promise<void> {
  if (expanded.value.includes(bookId)) {
    expanded.value = expanded.value.filter((id) => id !== bookId)
    return
  }
  expanded.value = [...expanded.value, bookId]
  await ensureDetail(bookId)
  const book = library.books.find((item) => item.id === bookId)
  if (book?.format === 'pdf') {
    try {
      await refreshReflow(bookId)
    } catch {
      /* 状态读取失败不阻断书籍管理 */
    }
  }
}

function toggleChapters(bookId: string): void {
  chaptersOpen.value = chaptersOpen.value.includes(bookId)
    ? chaptersOpen.value.filter((id) => id !== bookId)
    : [...chaptersOpen.value, bookId]
}

async function refreshReflow(bookId: string): Promise<ReflowStatus> {
  const status = await reflow.refreshStatus(bookId)
  reflowStatuses[bookId] = status
  return status
}

function reflowHint(status: ReflowStatus): string {
  if (status.job && (status.job.status === 'running' || status.job.status === 'queued')) {
    const percent = status.job.total > 0 ? Math.round((status.job.processed / status.job.total) * 100) : 0
    return `${percent}%`
  }
  if (status.hasArtifact) {
    return `${status.pages} ${COPY.reflow.dataPages} · ${formatBytes(status.bytes + status.ocrBytes)}`
  }
  if (status.stale) return COPY.reflow.statusStale
  return COPY.reflow.noArtifact
}

function reflowStatusText(bookId: string): string {
  const status = reflowStatuses[bookId]
  if (!status) return COPY.reflow.pendingDetect
  if (status.job && (status.job.status === 'running' || status.job.status === 'queued')) {
    const percent = status.job.total > 0 ? Math.round((status.job.processed / status.job.total) * 100) : 0
    return `${COPY.reflow.jobRunning} ${percent}%`
  }
  if (status.stale) return COPY.reflow.statusStale
  if (status.hasArtifact) {
    return `${COPY.reflow.statusReady} · ${status.pages} ${COPY.reflow.dataPages} · ${formatBytes(status.bytes)}`
  }
  if (status.hasOcrData) return `${COPY.reflow.dataOcrSize} ${formatBytes(status.ocrBytes)}`
  return COPY.reflow.noArtifact
}

function openReflowDialog(bookId: string, mode: 'first' | 'regenerate' | 'reocr'): void {
  const book = library.books.find((item) => item.id === bookId)
  if (!book) return
  const conversation = targetConversation(bookId)
  reflowDialog.value = {
    bookId,
    pageCount: book.pageCount,
    currentPage: conversation?.pdfPage ?? 0,
    mode
  }
}

async function openReflowMenu(event: MouseEvent, bookId: string): Promise<void> {
  const anchor = event.currentTarget as HTMLElement | null
  const rect = anchor?.getBoundingClientRect()
  let status: ReflowStatus
  try {
    status = await refreshReflow(bookId)
  } catch (error) {
    ui.toast((error as Error).message, 'error')
    return
  }
  const active = !!status.job && (status.job.status === 'running' || status.job.status === 'queued')
  const items: MenuItem[] = [
    { section: COPY.reflow.dataTitle },
    {
      label: COPY.reflow.moreGenerate,
      icon: 'layers',
      disabled: status.hasArtifact || active,
      hint: reflowHint(status),
      action: () => openReflowDialog(bookId, 'first')
    },
    {
      label: COPY.reflow.jobDetail,
      icon: 'clock',
      disabled: !status.job,
      hint: status.job ? COPY.reflow.jobProgress(status.job.processed, status.job.total) : '',
      action: () => {
        reflowPanelBook.value = bookId
      }
    },
    {
      label: COPY.reflow.moreOcr,
      icon: 'refresh',
      disabled: active,
      action: () => openReflowDialog(bookId, 'reocr')
    },
    {
      label: COPY.reflow.moreRegenerate,
      icon: 'rotate',
      disabled: active || (!status.hasArtifact && !status.hasOcrData),
      action: () => openReflowDialog(bookId, 'regenerate')
    },
    { divider: true },
    {
      label: COPY.reflow.moreExport,
      icon: 'download',
      disabled: !status.hasArtifact,
      action: () => void exportReflowEpub(bookId)
    },
    {
      label: COPY.reflow.moreCleanOcr,
      icon: 'trash',
      disabled: !status.hasOcrData || active,
      hint: formatBytes(status.ocrBytes),
      action: () => void cleanupReflowOcr(bookId)
    },
    {
      label: COPY.reflow.moreCleanArtifacts,
      icon: 'trash',
      danger: true,
      disabled: !status.hasArtifact || active,
      hint: formatBytes(status.bytes),
      action: () => void cleanupReflowArtifacts(bookId)
    }
  ]
  if (rect) ui.openMenu(rect.left, rect.bottom + 4, items)
  else ui.openMenu(16, 120, items)
}

async function exportReflowEpub(bookId: string): Promise<void> {
  const status = reflowStatuses[bookId] ?? (await refreshReflow(bookId))
  const book = library.books.find((item) => item.id === bookId)
  if (book && (status.rangeStart > 0 || status.rangeEnd < book.pageCount - 1)) {
    const ok = await ui.confirm({
      title: COPY.reflow.exportTitle,
      message: COPY.reflow.exportPartial,
      confirmText: COPY.reflow.moreExport
    })
    if (!ok) return
  }
  try {
    const result = await window.api.reflow.exportEpub(bookId)
    if (!result.path) {
      ui.toast(COPY.reflow.exportCanceled)
      return
    }
    ui.toast(COPY.reflow.exportDone(result.path), 'success', 6500)
  } catch (error) {
    ui.toast((error as Error).message, 'error', 5200)
  }
}

async function cleanupReflowOcr(bookId: string): Promise<void> {
  const status = reflowStatuses[bookId] ?? (await refreshReflow(bookId))
  const ok = await ui.confirm({
    title: COPY.reflow.cleanupOcrTitle,
    message: COPY.reflow.cleanupOcrMessage(formatBytes(status.ocrBytes)),
    confirmText: COPY.reflow.moreCleanOcr,
    danger: true
  })
  if (!ok) return
  try {
    await window.api.reflow.cleanupOcr(bookId)
    await refreshReflow(bookId)
    ui.toast(COPY.reflow.cleanupDone, 'success')
  } catch (error) {
    ui.toast((error as Error).message, 'error', 5200)
  }
}

async function syncAfterArtifactsCleanup(bookId: string): Promise<void> {
  if (!reading.open || reading.bookId !== bookId || reading.mode !== 'reflow') return
  const conv =
    library.conversations.find((item) => item.id === reading.conversationId) ??
    (library.activeConversation?.bookId === bookId ? library.activeConversation : null)
  if (!conv) {
    await reading.leave()
    return
  }
  const switched = await reading.switchMode('original', {
    chapterIndex: conv.reflowChapter,
    charOffset: conv.reflowOffset,
    page: conv.pdfPage,
    offset: conv.pdfOffset
  })
  if (!switched) await reading.leave()
}

async function cleanupReflowArtifacts(bookId: string): Promise<void> {
  const status = reflowStatuses[bookId] ?? (await refreshReflow(bookId))
  const ok = await ui.confirm({
    title: COPY.reflow.cleanupArtifactsTitle,
    message: COPY.reflow.cleanupArtifactsMessage(formatBytes(status.bytes)),
    confirmText: COPY.reflow.moreCleanArtifacts,
    danger: true
  })
  if (!ok) return
  try {
    await window.api.reflow.cleanupArtifacts(bookId)
    try {
      await library.refreshConversations()
    } catch {
      /* 列表刷新失败不阻断退出重排视图 */
    }
    reflow.invalidate(bookId)
    await refreshReflow(bookId)
    await syncAfterArtifactsCleanup(bookId)
    await ensureDetail(bookId, true)
    ui.toast(COPY.reflow.cleanupArtifactsDone, 'success')
  } catch (error) {
    ui.toast((error as Error).message, 'error', 5200)
  }
}

function targetConversation(bookId: string): Conversation | null {
  if (library.activeConversation?.bookId === bookId) return library.activeConversation
  const list = details[bookId]?.conversations ?? []
  return [...list].sort((a, b) => b.updatedAt - a.updatedAt)[0] ?? null
}

async function openLatest(bookId: string): Promise<void> {
  const conv = targetConversation(bookId)
  if (!conv) {
    ui.toast(COPY.settings.documents.noConversation)
    return
  }
  await actions.openConversation(conv.id)
  close()
}

async function restartBook(bookId: string): Promise<void> {
  const conv = targetConversation(bookId)
  if (!conv) {
    ui.toast(COPY.settings.documents.noConversation)
    return
  }
  await actions.restartConversation(conv.id)
  await ensureDetail(bookId, true)
}

async function jumpChapter(bookId: string, chapterIndex: number): Promise<void> {
  const conv = targetConversation(bookId)
  if (!conv) {
    ui.toast(COPY.settings.documents.noConversation)
    return
  }
  const chapterTitle = details[bookId]?.chapters.find((c) => c.index === chapterIndex)?.title
  await actions.jumpToChapter(conv.id, chapterIndex, chapterTitle)
  await ensureDetail(bookId, true)
}

async function deleteBook(bookId: string): Promise<void> {
  const book = library.books.find((b) => b.id === bookId)
  const refs = library.conversations.filter((c) => c.bookId === bookId)
  if (refs.length > 0) {
    const titles = refs.slice(0, 20).map((c) => `· ${c.title}`)
    if (refs.length > 20) titles.push(`· 还有 ${refs.length - 20} 个会话…`)
    await ui.confirm({
      title: COPY.settings.documents.deleteBlockedTitle,
      message: COPY.settings.documents.deleteBlockedMessage(refs.length, titles),
      confirmText: COPY.common.confirm
    })
    return
  }
  const ok = await ui.confirm({
    title: COPY.settings.documents.deleteTitle,
    message: COPY.settings.documents.deleteMessage(book?.title ?? ''),
    confirmText: COPY.common.delete,
    danger: true
  })
  if (!ok) return
  try {
    await library.removeBook(bookId)
  } catch (error) {
    ui.toast((error as Error).message, 'error', 4200)
    await library.refreshAll()
    return
  }
  delete details[bookId]
  expanded.value = expanded.value.filter((id) => id !== bookId)
  if (!library.activeConversationId) {
    chat.resetState()
    const next = library.conversations.find((c) => !c.archived)
    if (next) await actions.openConversation(next.id)
    else await actions.openHome()
  }
  ui.toast(COPY.settings.documents.deleted)
}

function encodingMenu(event: MouseEvent, bookId: string, current: string): void {
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
  const items: MenuItem[] = [{ section: COPY.settings.documents.encoding }]
  for (const enc of TXT_ENCODINGS) {
    items.push({
      label: enc.label,
      checked: enc.key === current,
      action: () => {
        void changeEncoding(bookId, enc.key)
      }
    })
  }
  ui.openMenu(rect.left, rect.bottom + 6, items)
}

async function changeEncoding(bookId: string, encoding: string): Promise<void> {
  const book = library.books.find((b) => b.id === bookId)
  const label = TXT_ENCODINGS.find((e) => e.key === encoding)?.label ?? encoding
  const ok = await ui.confirm({
    title: COPY.settings.documents.encodingTitle,
    message: COPY.settings.documents.encodingMessage(label, book?.title ?? ''),
    confirmText: COPY.settings.documents.encodingConfirm,
    danger: true
  })
  if (!ok) return
  try {
    const res = await window.api.library.reparseEncoding(bookId, encoding)
    const message =
      res.clearedMessages > 0
        ? COPY.settings.documents.changedCleared(res.affectedConversations, res.clearedMessages)
        : COPY.settings.documents.changed(res.affectedConversations)
    ui.toast(message, 'success', 4600)
    await library.refreshAll()
    await ensureDetail(bookId, true)
    const active = library.activeConversation
    if (active && active.bookId === bookId) {
      await actions.openConversation(active.id)
    }
  } catch (error) {
    ui.toast((error as Error).message, 'error')
    await ensureDetail(bookId, true)
  }
}

async function importBook(): Promise<void> {
  await actions.importViaDialog()
  for (const id of expanded.value) {
    await ensureDetail(id, true)
  }
}

function encodingLabel(key: string | null): string {
  return TXT_ENCODINGS.find((enc) => enc.key === key)?.label ?? 'UTF-8'
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

function formatDate(ts: number): string {
  const d = new Date(ts)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

function formatDateTime(ts: number): string {
  const d = new Date(ts)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${formatDate(ts)} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

function backupTotalLabel(state: DatabaseBackupState): string {
  return `${COPY.settings.database.backups(state.backups.length)} · ${COPY.settings.database.totalSize(
    formatSize(state.totalBytes)
  )}`
}

function formatChars(n: number): string {
  if (n >= 10000) return `${(n / 10000).toFixed(1)} 万字`
  return `${n} 字`
}
</script>

<template>
  <div class="overlay" @mousedown.self="close">
    <div class="settings" role="dialog" aria-label="设置">
      <aside class="nav">
        <div class="nav-head">
          <BrandMark :size="18" />
          <span class="nav-title">{{ COPY.settings.title }}</span>
        </div>
        <button
          v-for="item in tabs"
          :key="item.key"
          class="nav-item"
          :class="{ on: ui.settingsTab === item.key }"
          @click="setTab(item.key)"
        >
          <AppIcon :name="item.icon" :size="16" />
          {{ item.label }}
        </button>
        <div class="nav-spacer" />
        <div class="nav-foot">{{ COPY.app.localLabel }}</div>
      </aside>

      <section class="content">
        <header class="content-head drag">
          <h2>{{ currentTab.label }}</h2>
          <button class="icon-btn no-drag" :aria-label="COPY.settings.close" v-tip="COPY.settings.close" @click="close">
            <AppIcon name="close" :size="17" />
          </button>
        </header>

        <div class="content-body scroll-thin">
          <template v-if="ui.settingsTab === 'general'">
            <div class="group">
              <div class="group-title">{{ COPY.settings.general.basic }}</div>
              <div class="row">
                <div class="row-main">
                  <div class="label">{{ COPY.settings.general.displayName }}</div>
                  <div class="desc">{{ COPY.settings.general.displayNameDesc }}</div>
                </div>
                <div class="row-actions">
                  <input
                    :value="displayNameText"
                    class="field w-220"
                    spellcheck="false"
                    :placeholder="COPY.settings.general.displayNamePlaceholder"
                    @focus="focusDisplayName"
                    @input="onDisplayNameInput"
                    @blur="commitDisplayName"
                    @keydown.enter="($event.target as HTMLInputElement).blur()"
                  />
                  <button class="btn sm" @click="resetDisplayName">
                    {{ COPY.settings.general.restoreDefaultName }}
                  </button>
                </div>
              </div>
              <div class="row">
                <div class="row-main">
                  <div class="label">{{ COPY.settings.general.defaultTitle }}</div>
                  <div class="desc">{{ COPY.settings.general.defaultTitleDesc }}</div>
                </div>
                <input
                  v-model="titleText"
                  class="field w-220"
                  spellcheck="false"
                  @blur="commitTitle"
                  @keydown.enter="($event.target as HTMLInputElement).blur()"
                />
              </div>
              <div class="row">
                <div class="row-main">
                  <div class="label">{{ COPY.settings.general.window }}</div>
                  <div class="desc">{{ COPY.settings.general.windowDesc }}</div>
                </div>
                <span class="plain">{{ COPY.settings.general.autoSaved }}</span>
              </div>
              <div class="row">
                <div class="row-main">
                  <div class="label">{{ COPY.settings.general.resetSidebar }}</div>
                  <div class="desc">拖动侧栏边缘调整宽度，当前 {{ settings.settings.sidebarWidth }}px</div>
                </div>
                <button class="btn sm" @click="resetSidebar">{{ COPY.settings.general.resetSidebar }}</button>
              </div>
            </div>

            <div class="group">
              <div class="group-title">{{ COPY.settings.general.data }}</div>
              <div class="row">
                <div class="row-main">
                  <div class="label">{{ COPY.settings.general.dataDir }}</div>
                  <div class="desc">{{ COPY.settings.general.dataDirDesc }}</div>
                </div>
                <div class="row-actions">
                  <button class="btn sm" @click="copyDataDir">
                    <AppIcon name="copy" :size="14" />
                    {{ COPY.settings.general.copyPath }}
                  </button>
                  <button class="btn sm" @click="openDataDir">
                    <AppIcon name="external" :size="14" />
                    {{ COPY.settings.general.openDir }}
                  </button>
                </div>
              </div>
              <div class="path-box">{{ info?.dataDir ?? COPY.chat.loading }}</div>
              <div class="hint-line">
                {{ COPY.app.dataNotice }}，不影响其他已安装的应用。
              </div>
            </div>
          </template>

          <template v-else-if="ui.settingsTab === 'appearance'">
            <div class="group">
              <div class="group-title">{{ COPY.settings.appearance.theme }}</div>
              <div class="row">
                <div class="row-main">
                  <div class="label">{{ COPY.settings.appearance.themeMode }}</div>
                  <div class="desc">{{ COPY.settings.appearance.themeDesc }}</div>
                </div>
                <div class="seg">
                  <button
                    v-for="theme in themes"
                    :key="theme.key"
                    :class="{ on: settings.settings.theme === theme.key }"
                    @click="setTheme(theme.key)"
                  >
                    {{ theme.label }}
                  </button>
                </div>
              </div>
            </div>

            <div class="group">
              <div class="group-title">{{ COPY.settings.appearance.typography }}</div>
              <div class="row">
                <div class="row-main">
                  <div class="label">{{ COPY.settings.appearance.fontSize }}</div>
                </div>
                <div class="range">
                  <input
                    :value="fontLocal"
                    type="range"
                    min="13"
                    max="20"
                    step="1"
                    @input="setFont(Number(($event.target as HTMLInputElement).value))"
                  />
                  <span class="range-val">{{ fontLocal }}px</span>
                </div>
              </div>
              <div class="row">
                <div class="row-main">
                  <div class="label">{{ COPY.settings.appearance.lineHeight }}</div>
                </div>
                <div class="range">
                  <input
                    :value="lineLocal"
                    type="range"
                    min="1.45"
                    max="2.15"
                    step="0.05"
                    @input="setLine(Number(($event.target as HTMLInputElement).value))"
                  />
                  <span class="range-val">{{ lineLocal.toFixed(2) }}</span>
                </div>
              </div>
              <div class="row">
                <div class="row-main">
                  <div class="label">{{ COPY.settings.appearance.contentWidth }}</div>
                  <div class="desc">{{ COPY.settings.appearance.contentWidthDesc }}</div>
                </div>
                <div class="seg">
                  <button
                    v-for="width in CONTENT_WIDTHS"
                    :key="width.key"
                    :class="{ on: settings.settings.contentWidth === width.key }"
                    @click="setContentWidth(width.key)"
                  >
                    {{ width.label }}
                  </button>
                </div>
              </div>
              <div class="preview-wrap">
                <div class="preview-label">{{ COPY.settings.appearance.preview }}</div>
                <div class="preview" :style="previewStyle">
                  {{ COPY.settings.appearance.previewText }}
                </div>
              </div>
            </div>
          </template>

          <template v-else-if="ui.settingsTab === 'output'">
            <div class="group">
              <div class="group-title">{{ COPY.settings.output.length }}</div>
              <div class="option-grid three">
                <button
                  v-for="style in RESPONSE_STYLES"
                  :key="style.key"
                  class="option-card"
                  :class="{ on: currentStyle?.key === style.key }"
                  @click="setChunk(style.size)"
                >
                  <span class="option-title">{{ style.label }}</span>
                  <span class="option-hint">{{ style.hint }}</span>
                </button>
              </div>
              <div class="row sub">
                <div class="row-main">
                  <div class="label">{{ COPY.settings.output.chunkCustom }}</div>
                  <div class="desc">{{ COPY.settings.output.lengthDesc }}，当前 {{ settings.settings.chunkSize }} 字</div>
                </div>
                <input
                  v-model="chunkInput"
                  class="field num w-112"
                  inputmode="numeric"
                  @change="commitChunk"
                  @blur="commitChunk"
                  @keydown.enter="($event.target as HTMLInputElement).blur()"
                />
              </div>
            </div>

            <div class="group">
              <div class="group-title">{{ COPY.settings.output.speed }}</div>
              <div class="option-grid">
                <button
                  v-for="preset in SPEED_PRESETS"
                  :key="preset.key"
                  class="option-card"
                  :class="{ on: settings.settings.outputSpeed === preset.key }"
                  @click="setSpeed(preset.key)"
                >
                  <span class="option-title">{{ preset.label }}</span>
                  <span class="option-hint">{{ preset.hint }}</span>
                </button>
              </div>
              <div v-if="settings.settings.outputSpeed === 'custom'" class="row sub">
                <div class="row-main">
                  <div class="label">{{ COPY.settings.output.customSpeed }}</div>
                  <div class="desc">{{ COPY.settings.output.customSpeedDesc }}</div>
                </div>
                <input
                  v-model="speedInput"
                  class="field num w-112"
                  inputmode="numeric"
                  @change="commitSpeed"
                  @blur="commitSpeed"
                  @keydown.enter="($event.target as HTMLInputElement).blur()"
                />
              </div>
            </div>

            <div class="group">
              <div class="group-title">{{ COPY.settings.output.history }}</div>
              <div class="row">
                <div class="row-main">
                  <div class="desc">{{ COPY.settings.output.historyDesc }}</div>
                </div>
                <div class="seg">
                  <button
                    v-for="turns in HISTORY_RETENTION_OPTIONS"
                    :key="turns"
                    :class="{ on: settings.settings.historyRetentionTurns === turns }"
                    :title="COPY.settings.output.historyTurns(turns)"
                    @click="setRetention(turns)"
                  >
                    {{ turns }}
                  </button>
                </div>
              </div>
            </div>

            <div class="group">
              <div class="group-title">交互</div>
              <div class="row">
                <div class="row-main">
                  <div class="label">{{ COPY.settings.output.delay }}</div>
                  <div class="desc">{{ COPY.settings.output.delayDesc }}</div>
                </div>
                <button
                  class="switch"
                  :class="{ on: settings.settings.thinkingDelay }"
                  role="switch"
                  :aria-checked="settings.settings.thinkingDelay"
                  @click="toggleThinking"
                >
                  <span class="knob" />
                </button>
              </div>
              <div class="row">
                <div class="row-main">
                  <div class="label">{{ COPY.settings.output.quick }}</div>
                  <div class="desc">{{ COPY.settings.output.quickDesc }}</div>
                </div>
                <input
                  v-model="promptText"
                  class="field w-220"
                  spellcheck="false"
                  @blur="commitPrompt"
                  @keydown.enter="($event.target as HTMLInputElement).blur()"
                />
              </div>
              <div class="hint-line">{{ COPY.settings.output.localOnly }}</div>
            </div>
          </template>

          <template v-else-if="ui.settingsTab === 'documents'">
            <div class="books-head">
              <div class="muted">{{ COPY.settings.documents.count(library.books.length) }}</div>
              <button class="btn" @click="importBook">
                <AppIcon name="plus" :size="15" />
                {{ COPY.settings.documents.add }}
              </button>
            </div>

            <div v-if="library.books.length === 0" class="books-empty">
              {{ COPY.settings.documents.empty }}
            </div>

            <div v-for="book in library.books" :key="book.id" class="book-card">
              <div class="book-head" @click="toggleExpand(book.id)">
                <img
                  v-if="covers[book.id]"
                  class="book-cover"
                  :src="covers[book.id]"
                  alt=""
                />
                <div v-else class="book-badge">{{ book.format.toUpperCase() }}</div>
                <div class="book-info">
                  <div class="book-title">{{ book.title }}</div>
                  <div class="book-meta">
                    {{ book.author || COPY.settings.documents.unknownAuthor }} ·
                    <template v-if="book.format === 'pdf'">
                      {{ COPY.pdf.pageCount(book.pageCount) }}
                    </template>
                    <template v-else>
                      {{ book.chapterCount }} 章 · {{ formatChars(book.totalChars) }}
                    </template>
                    · {{ formatSize(book.fileSize) }} · {{ formatDate(book.importedAt) }}
                  </div>
                </div>
                <div class="book-right">
                  <button
                    class="icon-btn del"
                    :aria-label="COPY.settings.documents.delete"
                    v-tip="COPY.settings.documents.delete"
                    @click.stop="deleteBook(book.id)"
                  >
                    <AppIcon name="trash" :size="16" />
                  </button>
                  <AppIcon
                    :name="expanded.includes(book.id) ? 'chevronDown' : 'chevronRight'"
                    :size="16"
                    class="chev"
                  />
                </div>
              </div>

              <div v-if="expanded.includes(book.id)" class="book-body">
                <div v-if="loadingBook[book.id]" class="book-loading">{{ COPY.chat.loading }}</div>
                <template v-else-if="details[book.id]">
                  <div v-if="book.format === 'pdf'" class="reflow-book-info">
                    <span class="reflow-book-label">{{ COPY.reflow.dataTitle }}</span>
                    <span>{{ reflowStatusText(book.id) }}</span>
                    <span v-if="reflowStatuses[book.id]?.hasOcrData" class="faint">
                      · {{ COPY.reflow.dataOcrSize }} {{ formatBytes(reflowStatuses[book.id].ocrBytes) }}
                    </span>
                  </div>
                  <div class="book-actions">
                    <button class="btn sm" @click="openLatest(book.id)">
                      <AppIcon name="bookOpen" :size="14" />
                      {{ COPY.settings.documents.open }}
                    </button>
                    <button class="btn sm" @click="restartBook(book.id)">
                      <AppIcon name="rotate" :size="14" />
                      {{ COPY.settings.documents.restart }}
                    </button>
                    <button
                      v-if="book.format === 'pdf'"
                      class="btn sm"
                      data-reflow-menu
                      @click.stop="openReflowMenu($event, book.id)"
                    >
                      <AppIcon name="layers" :size="14" />
                      {{ COPY.reflow.dataTitle }}
                      <AppIcon name="chevronDown" :size="12" />
                    </button>
                    <button
                      v-if="book.format !== 'pdf'"
                      class="btn sm"
                      @click="toggleChapters(book.id)"
                    >
                      <AppIcon name="list" :size="14" />
                      {{ COPY.settings.documents.chapters }}
                    </button>
                    <div v-if="book.format === 'txt'" class="encoding">
                      <span class="encoding-label">{{ COPY.settings.documents.encoding }}</span>
                      <button
                        class="select-btn"
                        @click="encodingMenu($event, book.id, book.encoding ?? 'utf8')"
                      >
                        <span>{{ encodingLabel(book.encoding) }}</span>
                        <AppIcon name="chevronDown" :size="13" />
                      </button>
                    </div>
                  </div>

                  <div class="conv-block">
                    <div class="sub-title">
                      {{ COPY.settings.documents.conversations }}
                      <span class="faint">{{ details[book.id].conversations.length }}</span>
                    </div>
                    <div
                      v-if="details[book.id].conversations.length === 0"
                      class="muted small"
                    >
                      {{ COPY.settings.documents.noConversations }}
                    </div>
                    <div
                      v-for="conv in details[book.id].conversations"
                      :key="conv.id"
                      class="conv-item"
                      @click="openLatest(book.id)"
                    >
                      <div class="conv-line">
                        <span class="conv-name">{{ conv.title }}</span>
                        <span class="conv-progress">
                          <template v-if="conv.bookFormat === 'pdf'">
                            {{ COPY.pdf.progress(conv.pdfPage + 1, conv.totalChapters, Math.round(conv.progress * 100)) }}
                          </template>
                          <template v-else>
                            {{ COPY.chat.progress(conv.chapterIndex + 1, conv.totalChapters, Math.round(conv.progress * 100)) }}
                          </template>
                        </span>
                      </div>
                      <div class="progress">
                        <span :style="{ width: `${Math.round(conv.progress * 100)}%` }" />
                      </div>
                    </div>
                  </div>

                  <div
                    v-if="book.format !== 'pdf' && chaptersOpen.includes(book.id)"
                    class="chapter-block"
                  >
                    <div class="sub-title">{{ COPY.settings.documents.chapters }}</div>
                    <div class="chapter-list scroll-thin">
                      <button
                        v-for="chapter in details[book.id].chapters"
                        :key="chapter.index"
                        class="chapter-item"
                        :title="`跳转到「${chapter.title}」`"
                        @click="jumpChapter(book.id, chapter.index)"
                      >
                        <span class="chapter-idx">{{ chapter.index + 1 }}</span>
                        <span class="chapter-name">{{ chapter.title }}</span>
                        <span class="chapter-len">{{ formatChars(chapter.length) }}</span>
                      </button>
                    </div>
                    <div class="hint-line">{{ COPY.settings.documents.chaptersHint }}</div>
                  </div>
                </template>
              </div>
            </div>

            <div class="group db-section" data-db-backups>
              <div class="group-title">{{ COPY.settings.database.title }}</div>
              <div class="db-desc">{{ COPY.settings.database.desc }}</div>
              <div class="row">
                <div class="row-main">
                  <div class="label">{{ COPY.settings.database.retention }}</div>
                  <div class="desc">{{ COPY.settings.database.restoreScope }}</div>
                </div>
                <div class="seg">
                  <button
                    v-for="keep in BACKUP_RETENTION_OPTIONS"
                    :key="keep"
                    :class="{ on: settings.settings.backupRetention === keep }"
                    :data-db-retention="keep"
                    @click="setBackupRetention(keep)"
                  >
                    {{ COPY.settings.database.retentionCount(keep) }}
                  </button>
                </div>
              </div>
              <div class="db-toolbar">
                <div class="db-summary" data-db-schema-version>
                  <span v-if="backupState">
                    {{ COPY.settings.database.schemaVersion(backupState.schemaVersion) }} ·
                    {{ backupTotalLabel(backupState) }}
                  </span>
                  <span v-else>{{ COPY.settings.database.loading }}</span>
                </div>
                <div class="row-actions">
                  <button
                    class="btn sm"
                    data-db-backup-create
                    :disabled="!!backupBusy || backupReloading"
                    @click="createDatabaseBackup"
                  >
                    <AppIcon name="plus" :size="14" />
                    {{
                      backupBusy === 'create'
                        ? COPY.settings.database.creating
                        : COPY.settings.database.create
                    }}
                  </button>
                  <button
                    class="btn sm"
                    data-db-backup-cleanup
                    :disabled="!!backupBusy || backupReloading || !backupState"
                    @click="cleanupDatabaseBackups"
                  >
                    <AppIcon name="trash" :size="14" />
                    {{ COPY.settings.database.cleanup }}
                  </button>
                </div>
              </div>
              <div v-if="!backupState" class="hint-line">{{ COPY.settings.database.loading }}</div>
              <div
                v-else-if="backupState.backups.length === 0"
                class="db-empty"
                data-db-backup-empty
              >
                {{ COPY.settings.database.empty }}
              </div>
              <div v-else class="db-list scroll-thin" data-db-backup-list>
                <div
                  v-for="backup in backupState.backups"
                  :key="backup.id"
                  class="db-item"
                  data-db-backup-row
                  :data-backup-id="backup.id"
                  :data-backup-source="backup.source"
                >
                  <div class="db-info">
                    <div class="db-line">
                      <span class="db-time">{{ formatDateTime(backup.createdAt) }}</span>
                      <span class="db-tag">{{ COPY.settings.database.source[backup.source] }}</span>
                    </div>
                    <div class="db-meta">{{ COPY.settings.database.schemaLabel(backup.schemaVersion) }}</div>
                    <div class="db-path">{{ backup.path }}</div>
                  </div>
                  <div class="db-actions">
                    <span class="db-size">{{ formatSize(backup.size) }}</span>
                    <button
                      class="btn sm"
                      data-db-backup-restore
                      :disabled="!!backupBusy || backupReloading"
                      @click="restoreDatabaseBackup(backup)"
                    >
                      {{
                        backupBusy === 'restore'
                          ? COPY.settings.database.restoring
                          : COPY.settings.database.restore
                      }}
                    </button>
                    <button
                      class="icon-btn del"
                      data-db-backup-delete
                      :aria-label="COPY.settings.database.deleteBackup"
                      v-tip="COPY.settings.database.deleteBackup"
                      :disabled="!!backupBusy || backupReloading"
                      @click="deleteDatabaseBackup(backup)"
                    >
                      <AppIcon name="trash" :size="16" />
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </template>

          <template v-else-if="ui.settingsTab === 'shortcuts'">
            <div v-for="group in shortcutGroups" :key="group.title" class="group">
              <div class="group-title">{{ group.title }}</div>
              <div class="shortcut-table">
                <div v-for="row in group.rows" :key="row.label" class="shortcut-row">
                  <span class="shortcut-label">{{ row.label }}</span>
                  <span class="shortcut-keys">
                    <template v-for="(key, index) in row.keys" :key="key">
                      <span v-if="index > 0" class="plus">+</span>
                      <span class="kbd">{{ key }}</span>
                    </template>
                  </span>
                </div>
              </div>
            </div>
            <div class="hint-line">{{ COPY.settings.shortcuts.hint }}</div>
          </template>

          <template v-else>
            <div class="about-head">
              <div class="about-mark">
                <BrandMark :size="36" />
              </div>
              <div>
                <div class="about-name">{{ settings.appDisplayName }}</div>
                <div class="about-tag">{{ COPY.app.localLabel }} · {{ COPY.app.tagline }}</div>
              </div>
            </div>
            <p class="about-desc">{{ COPY.settings.about.description }}</p>

            <div class="group">
              <div class="row">
                <div class="row-main"><div class="label">{{ COPY.settings.about.version }}</div></div>
                <span class="plain">{{ info?.version ?? COPY.app.version }}</span>
              </div>
              <div class="row">
                <div class="row-main"><div class="label">{{ COPY.settings.about.platform }}</div></div>
                <span class="plain">{{ platformLabel }}</span>
              </div>
              <div class="row">
                <div class="row-main"><div class="label">{{ COPY.settings.about.dataDir }}</div></div>
                <span class="plain path-inline">{{ info?.dataDir ?? COPY.chat.loading }}</span>
              </div>
            </div>

            <div class="security-box">
              <AppIcon name="info" :size="15" />
              <span>{{ COPY.settings.about.security }}</span>
            </div>

            <div class="about-actions">
              <button class="btn" @click="setTab('documents')">
                <AppIcon name="book" :size="15" />
                {{ COPY.settings.about.viewDocuments }}
              </button>
              <button class="btn" @click="setTab('shortcuts')">
                <AppIcon name="keyboard" :size="15" />
                {{ COPY.settings.about.viewShortcuts }}
              </button>
            </div>
          </template>
        </div>
      </section>
    </div>

    <ReflowDialog
      v-if="reflowDialog"
      :book-id="reflowDialog.bookId"
      :page-count="reflowDialog.pageCount"
      :current-page="reflowDialog.currentPage"
      :mode="reflowDialog.mode"
      @close="reflowDialog = null"
      @started="reflowDialog = null"
    />
    <ReflowJobPanel
      v-if="reflowPanelBook && reflowStatuses[reflowPanelBook]"
      :status="reflowStatuses[reflowPanelBook]"
      @close="reflowPanelBook = null"
    />
  </div>
</template>

<style scoped>
.overlay {
  position: fixed;
  inset: 0;
  z-index: 60;
  background: var(--bg-overlay);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 36px;
  animation: overlay-in var(--dur-normal) var(--ease);
}
@keyframes overlay-in {
  from {
    opacity: 0;
  }
  to {
    opacity: 1;
  }
}
.settings {
  width: min(880px, 100%);
  height: min(640px, 100%);
  display: flex;
  background: var(--bg-elevated);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-lg);
  overflow: hidden;
  animation: pop-in var(--dur-normal) var(--ease);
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
.nav {
  width: 190px;
  flex: none;
  background: var(--bg-app);
  border-right: 1px solid var(--border-subtle);
  display: flex;
  flex-direction: column;
  padding: 16px 10px 12px;
  gap: 2px;
}
.nav-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 9px 12px;
  color: var(--text-primary);
}
.nav-title {
  font-size: var(--text-sm);
  font-weight: 620;
}
.nav-item {
  display: flex;
  align-items: center;
  gap: 9px;
  height: 34px;
  padding: 0 10px;
  border-radius: var(--radius-sm);
  font-size: var(--text-sm);
  color: var(--text-secondary);
  text-align: left;
}
.nav-item .app-icon {
  color: var(--text-tertiary);
}
.nav-item:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}
.nav-item:hover .app-icon {
  color: var(--text-secondary);
}
.nav-item.on {
  background: var(--bg-selected);
  color: var(--text-primary);
  font-weight: 550;
}
.nav-item.on .app-icon {
  color: var(--text-primary);
}
.nav-spacer {
  flex: 1;
}
.nav-foot {
  padding: 0 10px;
  font-size: var(--text-2xs);
  color: var(--text-quaternary);
}
.content {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
}
.content-head {
  height: 56px;
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 16px 0 24px;
  border-bottom: 1px solid var(--border-subtle);
}
.content-head h2 {
  font-size: var(--text-md);
  font-weight: 620;
  margin: 0;
}
.content-body {
  flex: 1;
  overflow-y: auto;
  padding: 20px 26px 32px;
}
.group {
  margin-bottom: 26px;
}
.group-title {
  font-size: var(--text-2xs);
  font-weight: 620;
  color: var(--text-tertiary);
  letter-spacing: 0.4px;
  margin-bottom: 8px;
}
.row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 20px;
  padding: 11px 0;
  border-bottom: 1px solid var(--border-subtle);
}
.row:last-child {
  border-bottom: none;
}
.row.sub {
  padding-top: 12px;
}
.row-main {
  min-width: 0;
}
.label {
  font-size: var(--text-sm);
  font-weight: 500;
  color: var(--text-primary);
}
.desc {
  font-size: var(--text-xs);
  color: var(--text-tertiary);
  margin-top: 3px;
  line-height: 1.5;
}
.plain {
  font-size: var(--text-xs);
  color: var(--text-tertiary);
  flex: none;
}
.row-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: none;
}
.w-220 {
  width: 220px;
  flex: none;
}
.w-112 {
  width: 112px;
  flex: none;
}
.num {
  font-variant-numeric: tabular-nums;
}
.path-box {
  margin-top: 8px;
  padding: 9px 11px;
  border-radius: var(--radius-sm);
  background: var(--bg-inset);
  border: 1px solid var(--border-subtle);
  color: var(--text-secondary);
  font-size: var(--text-2xs);
  font-family: var(--font-mono);
  word-break: break-all;
  user-select: text;
}
.hint-line {
  margin-top: 10px;
  font-size: var(--text-xs);
  color: var(--text-tertiary);
  line-height: 1.65;
}
.range input[type='range'] {
  width: 210px;
}
.range-val {
  width: 52px;
  text-align: right;
  font-size: var(--text-xs);
  color: var(--text-secondary);
  font-variant-numeric: tabular-nums;
}
.preview-wrap {
  margin-top: 16px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
  background: var(--bg-inset);
  overflow: hidden;
}
.preview-label {
  padding: 8px 14px 0;
  font-size: var(--text-2xs);
  color: var(--text-quaternary);
  letter-spacing: 0.3px;
}
.preview {
  padding: 10px 14px 18px;
  color: var(--text-primary);
  user-select: none;
}
.option-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(92px, 1fr));
  gap: 8px;
}
.option-grid.three {
  grid-template-columns: repeat(3, 1fr);
}
.option-card {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 3px;
  padding: 10px 12px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border);
  background: var(--bg-control);
  text-align: left;
  transition: border-color var(--dur-fast) var(--ease), background var(--dur-fast) var(--ease);
}
.option-card:hover {
  border-color: var(--border-strong);
  background: var(--bg-control-hover);
}
.option-card.on {
  border-color: var(--accent);
  background: var(--accent-soft);
}
.option-title {
  font-size: var(--text-sm);
  font-weight: 550;
  color: var(--text-primary);
}
.option-hint {
  font-size: var(--text-2xs);
  color: var(--text-tertiary);
}
.books-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 14px;
}
.books-empty {
  padding: 34px 16px;
  text-align: center;
  color: var(--text-tertiary);
  font-size: var(--text-sm);
  border: 1px dashed var(--border);
  border-radius: var(--radius-md);
}
.book-card {
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  margin-bottom: 10px;
  overflow: hidden;
  background: var(--bg-elevated);
}
.book-head {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 12px 14px;
  cursor: default;
}
.book-head:hover {
  background: var(--bg-hover);
}
.book-badge {
  flex: none;
  width: 42px;
  height: 42px;
  border-radius: var(--radius-sm);
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.5px;
  color: var(--text-secondary);
  background: var(--bg-inset);
  border: 1px solid var(--border-subtle);
}
.book-cover {
  flex: none;
  width: 42px;
  height: 42px;
  border-radius: var(--radius-sm);
  object-fit: cover;
  background: var(--bg-inset);
  border: 1px solid var(--border-subtle);
}
.book-info {
  flex: 1;
  min-width: 0;
}
.book-title {
  font-size: var(--text-base);
  font-weight: 550;
  color: var(--text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.book-meta {
  font-size: var(--text-2xs);
  color: var(--text-tertiary);
  margin-top: 3px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.book-right {
  display: flex;
  align-items: center;
  gap: 4px;
  flex: none;
}
.icon-btn.del:hover {
  color: var(--danger);
  background: var(--danger-soft);
}
.chev {
  color: var(--text-tertiary);
}
.book-body {
  border-top: 1px solid var(--border-subtle);
  padding: 12px 14px 16px;
  background: var(--bg-inset);
}
.book-loading {
  color: var(--text-tertiary);
  font-size: var(--text-xs);
  padding: 8px 0;
}
.reflow-book-info {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin-bottom: 10px;
  padding: 8px 10px;
  border-radius: var(--radius-sm);
  background: var(--bg-inset);
  border: 1px solid var(--border-subtle);
  font-size: var(--text-2xs);
  color: var(--text-secondary);
}
.reflow-book-label {
  font-weight: 600;
  color: var(--text-primary);
}
.book-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  margin-bottom: 14px;
}
.encoding {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-left: auto;
}
.encoding-label {
  font-size: var(--text-xs);
  color: var(--text-tertiary);
}
.select-btn {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  height: var(--control-h-sm);
  padding: 0 10px;
  border-radius: var(--control-radius);
  border: 1px solid var(--border);
  background: var(--bg-elevated);
  color: var(--text-primary);
  font-size: var(--text-xs);
}
.select-btn:hover {
  border-color: var(--border-strong);
}
.select-btn .app-icon {
  color: var(--text-tertiary);
}
.sub-title {
  font-size: var(--text-2xs);
  font-weight: 620;
  color: var(--text-secondary);
  margin-bottom: 8px;
  display: flex;
  gap: 8px;
  align-items: baseline;
}
.small {
  font-size: var(--text-xs);
}
.conv-block {
  margin-bottom: 14px;
}
.conv-item {
  padding: 8px 10px;
  border-radius: var(--radius-sm);
  background: var(--bg-elevated);
  border: 1px solid var(--border-subtle);
  margin-bottom: 6px;
}
.conv-item:hover {
  border-color: var(--border-strong);
}
.conv-line {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
.conv-name {
  font-size: var(--text-sm);
  color: var(--text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.conv-progress {
  flex: none;
  font-size: var(--text-2xs);
  color: var(--text-tertiary);
  font-variant-numeric: tabular-nums;
}
.progress {
  margin-top: 7px;
  height: 3px;
  border-radius: 999px;
  background: var(--bg-active);
  overflow: hidden;
}
.progress span {
  display: block;
  height: 100%;
  background: var(--accent);
  border-radius: 999px;
}
.chapter-block {
  margin-top: 4px;
}
.chapter-list {
  max-height: 220px;
  overflow-y: auto;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-sm);
  background: var(--bg-elevated);
}
.chapter-item {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  padding: 7px 10px;
  font-size: var(--text-xs);
  color: var(--text-secondary);
  text-align: left;
  border-bottom: 1px solid var(--border-subtle);
}
.chapter-item:last-child {
  border-bottom: none;
}
.chapter-item:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}
.chapter-idx {
  width: 26px;
  flex: none;
  color: var(--text-tertiary);
  font-variant-numeric: tabular-nums;
}
.chapter-name {
  flex: 1;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.chapter-len {
  flex: none;
  color: var(--text-tertiary);
  font-size: var(--text-2xs);
}
.shortcut-table {
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
  overflow: hidden;
}
.shortcut-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 10px 14px;
  border-bottom: 1px solid var(--border-subtle);
  background: var(--bg-elevated);
}
.shortcut-row:last-child {
  border-bottom: none;
}
.shortcut-label {
  font-size: var(--text-sm);
  color: var(--text-secondary);
}
.shortcut-keys {
  display: flex;
  align-items: center;
  gap: 5px;
}
.plus {
  color: var(--text-quaternary);
  font-size: var(--text-2xs);
}
.about-head {
  display: flex;
  align-items: center;
  gap: 14px;
  margin-bottom: 14px;
}
.about-mark {
  width: 56px;
  height: 56px;
  border-radius: var(--radius-md);
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--bg-inset);
  border: 1px solid var(--border-subtle);
  color: var(--text-primary);
}
.about-name {
  font-size: var(--text-lg);
  font-weight: 640;
}
.about-tag {
  font-size: var(--text-xs);
  color: var(--text-tertiary);
  margin-top: 2px;
}
.about-desc {
  font-size: var(--text-sm);
  line-height: 1.7;
  color: var(--text-secondary);
  margin: 0 0 20px;
}
.path-inline {
  max-width: 320px;
  font-family: var(--font-mono);
  font-size: var(--text-2xs);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.security-box {
  display: flex;
  gap: 9px;
  align-items: flex-start;
  padding: 11px 13px;
  border-radius: var(--radius-sm);
  background: var(--bg-inset);
  border: 1px solid var(--border-subtle);
  color: var(--text-secondary);
  font-size: var(--text-xs);
  line-height: 1.65;
}
.security-box .app-icon {
  color: var(--text-tertiary);
  margin-top: 2px;
}
.about-actions {
  display: flex;
  gap: 8px;
  margin-top: 18px;
}
.db-section {
  margin-top: 28px;
  padding-top: 20px;
  border-top: 1px solid var(--border-subtle);
}
.db-desc {
  font-size: var(--text-xs);
  color: var(--text-tertiary);
  line-height: 1.65;
  margin-bottom: 8px;
}
.db-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin: 12px 0 10px;
  flex-wrap: wrap;
}
.db-summary {
  font-size: var(--text-xs);
  color: var(--text-tertiary);
  font-variant-numeric: tabular-nums;
}
.db-empty {
  padding: 20px 14px;
  text-align: center;
  color: var(--text-tertiary);
  font-size: var(--text-xs);
  border: 1px dashed var(--border);
  border-radius: var(--radius-md);
}
.db-list {
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
  background: var(--bg-elevated);
  max-height: 270px;
  overflow-y: auto;
}
.db-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  padding: 10px 12px;
  border-bottom: 1px solid var(--border-subtle);
}
.db-item:last-child {
  border-bottom: none;
}
.db-info {
  min-width: 0;
  flex: 1;
}
.db-line {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.db-time {
  font-size: var(--text-sm);
  color: var(--text-primary);
  font-variant-numeric: tabular-nums;
}
.db-tag {
  font-size: var(--text-2xs);
  color: var(--text-secondary);
  background: var(--bg-inset);
  border: 1px solid var(--border-subtle);
  border-radius: 999px;
  padding: 2px 7px;
}
.db-meta {
  margin-top: 3px;
  font-size: var(--text-2xs);
  color: var(--text-tertiary);
}
.db-path {
  margin-top: 3px;
  font-size: var(--text-2xs);
  color: var(--text-quaternary);
  font-family: var(--font-mono);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.db-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: none;
}
.db-size {
  font-size: var(--text-2xs);
  color: var(--text-tertiary);
  font-variant-numeric: tabular-nums;
  margin-right: 2px;
}
@media (max-width: 820px) {
  .overlay {
    padding: 20px;
  }
  .nav {
    width: 164px;
  }
  .content-body {
    padding: 18px 20px 28px;
  }
  .w-220 {
    width: 180px;
  }
  .range input[type='range'] {
    width: 160px;
  }
}
</style>
