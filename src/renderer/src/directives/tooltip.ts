import type { Directive } from 'vue'

const DELAY = 420
let el: HTMLDivElement | null = null
let timer: number | null = null
let active: HTMLElement | null = null

function ensureEl(): HTMLDivElement {
  if (!el) {
    el = document.createElement('div')
    el.className = 'app-tooltip'
    document.body.appendChild(el)
  }
  return el
}

function clearTimer(): void {
  if (timer !== null) {
    window.clearTimeout(timer)
    timer = null
  }
}

function hide(): void {
  clearTimer()
  active = null
  if (el) el.classList.remove('show')
}

function place(target: HTMLElement, text: string): void {
  const tip = ensureEl()
  tip.textContent = text
  tip.classList.add('show')
  const rect = target.getBoundingClientRect()
  const tipRect = tip.getBoundingClientRect()
  let left = rect.left + rect.width / 2 - tipRect.width / 2
  left = Math.max(8, Math.min(left, window.innerWidth - tipRect.width - 8))
  const above = rect.top - tipRect.height - 8
  const top = above >= 8 ? above : Math.min(rect.bottom + 8, window.innerHeight - tipRect.height - 8)
  tip.style.left = `${Math.round(left)}px`
  tip.style.top = `${Math.round(top)}px`
}

function schedule(target: HTMLElement, text: string): void {
  clearTimer()
  active = target
  timer = window.setTimeout(() => {
    if (active === target && target.isConnected) place(target, text)
  }, DELAY)
}

function bind(el: HTMLElement): void {
  const state = { text: '' }
  ;(el as HTMLElement & { __tip?: { text: string; cleanup: () => void } }).__tip = {
    text: '',
    cleanup: () => undefined
  }
  const enter = (): void => {
    const current = (el as HTMLElement & { __tip?: { text: string } }).__tip
    if (current?.text) schedule(el, current.text)
  }
  const leave = (): void => hide()
  const press = (): void => hide()
  const scroll = (): void => hide()
  el.addEventListener('mouseenter', enter)
  el.addEventListener('mouseleave', leave)
  el.addEventListener('focus', enter)
  el.addEventListener('blur', leave)
  el.addEventListener('mousedown', press)
  window.addEventListener('scroll', scroll, true)
  const holder = el as HTMLElement & { __tip?: { text: string; cleanup: () => void } }
  holder.__tip = {
    text: state.text,
    cleanup: () => {
      el.removeEventListener('mouseenter', enter)
      el.removeEventListener('mouseleave', leave)
      el.removeEventListener('focus', enter)
      el.removeEventListener('blur', leave)
      el.removeEventListener('mousedown', press)
      window.removeEventListener('scroll', scroll, true)
      if (active === el) hide()
    }
  }
}

export const vTip: Directive<HTMLElement, string | null | undefined> = {
  mounted(el, binding) {
    bind(el)
    const holder = el as HTMLElement & { __tip?: { text: string } }
    if (holder.__tip) holder.__tip.text = binding.value ?? ''
  },
  updated(el, binding) {
    const holder = el as HTMLElement & { __tip?: { text: string } }
    if (holder.__tip) holder.__tip.text = binding.value ?? ''
    if (active === el && !binding.value) hide()
  },
  unmounted(el) {
    const holder = el as HTMLElement & { __tip?: { cleanup: () => void } }
    holder.__tip?.cleanup()
    if (active === el) hide()
  }
}
