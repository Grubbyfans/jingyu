import { defineStore } from 'pinia'
import { reactive, ref } from 'vue'
import type { SettingsTab } from '@shared/types'

export type ToastKind = 'info' | 'success' | 'error'

export interface Toast {
  id: number
  message: string
  kind: ToastKind
}

export interface MenuItem {
  label?: string
  icon?: string
  shortcut?: string
  hint?: string
  section?: string
  danger?: boolean
  disabled?: boolean
  divider?: boolean
  checked?: boolean
  action?: () => void
}

interface ConfirmState {
  title: string
  message: string
  confirmText: string
  cancelText: string
  danger: boolean
  resolve: (ok: boolean) => void
}

interface PromptState {
  title: string
  label: string
  value: string
  placeholder: string
  confirmText: string
  password: boolean
  resolve: (value: string | null) => void
}

export const useUiStore = defineStore('ui', () => {
  const toasts = ref<Toast[]>([])
  const confirmState = ref<ConfirmState | null>(null)
  const promptState = ref<PromptState | null>(null)
  const menu = reactive<{ open: boolean; x: number; y: number; items: MenuItem[] }>({
    open: false,
    x: 0,
    y: 0,
    items: []
  })
  const settingsOpen = ref(false)
  const settingsTab = ref<SettingsTab>('general')

  let toastSeq = 0
  function toast(message: string, kind: ToastKind = 'info', duration = 2800): void {
    const id = ++toastSeq
    toasts.value.push({ id, message, kind })
    window.setTimeout(() => {
      toasts.value = toasts.value.filter((t) => t.id !== id)
    }, duration)
  }

  function confirm(opts: {
    title: string
    message: string
    confirmText?: string
    cancelText?: string
    danger?: boolean
  }): Promise<boolean> {
    return new Promise((resolve) => {
      confirmState.value = {
        title: opts.title,
        message: opts.message,
        confirmText: opts.confirmText ?? '确定',
        cancelText: opts.cancelText ?? '取消',
        danger: opts.danger ?? false,
        resolve
      }
    })
  }

  function resolveConfirm(ok: boolean): void {
    const state = confirmState.value
    confirmState.value = null
    state?.resolve(ok)
  }

  function prompt(opts: {
    title: string
    label: string
    value?: string
    placeholder?: string
    confirmText?: string
    password?: boolean
  }): Promise<string | null> {
    return new Promise((resolve) => {
      promptState.value = {
        title: opts.title,
        label: opts.label,
        value: opts.value ?? '',
        placeholder: opts.placeholder ?? '',
        confirmText: opts.confirmText ?? '保存',
        password: opts.password ?? false,
        resolve
      }
    })
  }

  function resolvePrompt(value: string | null): void {
    const state = promptState.value
    promptState.value = null
    state?.resolve(value)
  }

  function openMenu(x: number, y: number, items: MenuItem[]): void {
    menu.items = items
    menu.x = x
    menu.y = y
    menu.open = true
  }

  function closeMenu(): void {
    menu.open = false
  }

  function openSettings(tab?: SettingsTab): void {
    if (tab) settingsTab.value = tab
    settingsOpen.value = true
  }
  function closeSettings(): void {
    settingsOpen.value = false
  }

  return {
    toasts,
    confirmState,
    promptState,
    menu,
    settingsOpen,
    settingsTab,
    toast,
    confirm,
    resolveConfirm,
    prompt,
    resolvePrompt,
    openMenu,
    closeMenu,
    openSettings,
    closeSettings
  }
})
