import { app, BrowserWindow, nativeTheme, screen, shell } from 'electron'
import { join } from 'path'
import { readSettings, writeSettings } from '../database/repo'
import { normalizeAppDisplayName } from '@shared/constants'
import type { WindowBounds } from '@shared/types'

let mainWindow: BrowserWindow | null = null
let saveTimer: NodeJS.Timeout | null = null

function isValidBounds(bounds: WindowBounds | null): bounds is WindowBounds {
  if (!bounds) return false
  if (bounds.width < 600 || bounds.height < 400) return false
  const displays = screen.getAllDisplays()
  return displays.some((display) => {
    const wa = display.workArea
    return (
      bounds.x + 80 < wa.x + wa.width &&
      bounds.x + bounds.width - 80 > wa.x &&
      bounds.y < wa.y + wa.height &&
      bounds.y + bounds.height - 40 > wa.y
    )
  })
}

function scheduleSaveBounds(window: BrowserWindow): void {
  if (saveTimer) clearTimeout(saveTimer)
  saveTimer = setTimeout(() => {
    if (!window.isDestroyed() && !window.isMaximized() && !window.isMinimized()) {
      writeSettings({ windowBounds: window.getBounds() })
    }
  }, 400)
}

export function getMainWindow(): BrowserWindow | null {
  return mainWindow
}

export function createMainWindow(): BrowserWindow {
  const settings = readSettings()
  const isMac = process.platform === 'darwin'
  const saved = isValidBounds(settings.windowBounds) ? settings.windowBounds : null
  const width = saved ? saved.width : 1200
  const height = saved ? saved.height : 800
  const position = saved ? { x: saved.x, y: saved.y } : {}

  const window = new BrowserWindow({
    ...position,
    width,
    height,
    minWidth: 760,
    minHeight: 520,
    title: normalizeAppDisplayName(settings.appDisplayName),
    show: false,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1c1c1b' : '#f3f3f1',
    titleBarStyle: isMac ? 'hiddenInset' : 'default',
    trafficLightPosition: isMac ? { x: 20, y: 22 } : undefined,
    autoHideMenuBar: !isMac,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      backgroundThrottling: false
    }
  })

  mainWindow = window

  window.on('ready-to-show', () => window.show())
  window.on('resize', () => scheduleSaveBounds(window))
  window.on('move', () => scheduleSaveBounds(window))
  window.on('closed', () => {
    mainWindow = null
  })

  window.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) shell.openExternal(url)
    return { action: 'deny' }
  })
  window.webContents.on('will-navigate', (event, url) => {
    const allowed = process.env['ELECTRON_RENDERER_URL']
    if (allowed && url.startsWith(allowed)) return
    /* 允许恢复数据库后的同页重载，其余外部导航一律拦截。 */
    if (url === window.webContents.getURL()) return
    event.preventDefault()
  })

  if (process.env['ELECTRON_RENDERER_URL']) {
    window.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    window.loadFile(join(__dirname, '../renderer/index.html'))
  }

  return window
}

export function applyThemeSource(theme: 'system' | 'light' | 'dark'): void {
  nativeTheme.themeSource = theme
}

app.on('before-quit', () => {
  if (saveTimer) clearTimeout(saveTimer)
})
