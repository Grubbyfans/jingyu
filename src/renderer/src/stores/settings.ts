import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import type { ContentWidth, Settings, SettingsPatch, ThemeMode } from '@shared/types'
import {
  CONTENT_WIDTHS,
  DEFAULT_SETTINGS,
  RESPONSE_STYLES,
  normalizeAppDisplayName
} from '@shared/constants'

const SPEED_CPS: Record<string, number> = {
  slow: 22,
  normal: 65,
  fast: 140
}

export const useSettingsStore = defineStore('settings', () => {
  const settings = ref<Settings>({ ...DEFAULT_SETTINGS })
  const loaded = ref(false)
  const systemDark = ref(false)
  let mq: MediaQueryList | null = null

  const effectiveTheme = computed<'light' | 'dark'>(() =>
    settings.value.theme === 'system' ? (systemDark.value ? 'dark' : 'light') : settings.value.theme
  )

  const appDisplayName = computed(() => normalizeAppDisplayName(settings.value.appDisplayName))

  const contentMax = computed<number | null>(() => {
    const item = CONTENT_WIDTHS.find((option) => option.key === settings.value.contentWidth)
    return item?.px ?? null
  })

  const contentMaxCss = computed(() =>
    contentMax.value ? `${contentMax.value}px` : 'min(92%, 1120px)'
  )

  const composerMaxCss = computed(() =>
    contentMax.value ? `${contentMax.value + 8}px` : 'min(92%, 1128px)'
  )

  const responseStyle = computed(() => {
    return (
      RESPONSE_STYLES.find((style) => style.size === settings.value.chunkSize) ?? {
        key: 'custom' as const,
        label: '自定义',
        size: settings.value.chunkSize,
        hint: `约 ${settings.value.chunkSize} 字 / 次`
      }
    )
  })

  const speedLabel = computed(() => {
    if (settings.value.outputSpeed === 'custom') return '自定义'
    const label = { instant: '瞬时', slow: '慢速', normal: '标准', fast: '快速' }[
      settings.value.outputSpeed
    ]
    return label ?? '标准'
  })

  function applyTheme(): void {
    document.documentElement.dataset.theme = effectiveTheme.value
  }

  function applyDocumentTitle(): void {
    document.title = appDisplayName.value
  }

  function bindSystemTheme(): void {
    if (mq) return
    mq = window.matchMedia('(prefers-color-scheme: dark)')
    systemDark.value = mq.matches
    mq.addEventListener('change', (event) => {
      systemDark.value = event.matches
      applyTheme()
    })
  }

  async function load(): Promise<void> {
    bindSystemTheme()
    settings.value = await window.api.settings.get()
    loaded.value = true
    applyTheme()
    applyDocumentTitle()
  }

  async function update(patch: SettingsPatch): Promise<Settings> {
    settings.value = { ...settings.value, ...patch }
    applyTheme()
    applyDocumentTitle()
    settings.value = await window.api.settings.update(patch)
    applyDocumentTitle()
    return settings.value
  }

  function resolveCps(): number {
    if (settings.value.outputSpeed === 'instant') return Infinity
    if (settings.value.outputSpeed === 'custom') {
      return Math.max(5, Math.min(600, settings.value.customSpeed || 90))
    }
    return SPEED_CPS[settings.value.outputSpeed] ?? 65
  }

  function setTheme(theme: ThemeMode): Promise<Settings> {
    return update({ theme })
  }

  function setContentWidth(contentWidth: ContentWidth): Promise<Settings> {
    return update({ contentWidth })
  }

  return {
    settings,
    loaded,
    systemDark,
    effectiveTheme,
    appDisplayName,
    contentMax,
    contentMaxCss,
    composerMaxCss,
    responseStyle,
    speedLabel,
    load,
    update,
    resolveCps,
    setTheme,
    setContentWidth,
    applyTheme
  }
})
