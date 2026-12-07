import { app, BrowserWindow, dialog } from 'electron'
import { join } from 'path'
import { initDatabase, closeDatabase } from './database/db'
import { readSettings } from './database/repo'
import { registerIpc } from './ipc'
import { createMainWindow, applyThemeSource } from './window'

app.setName('JingYu')
if (process.platform === 'win32') {
  app.setAppUserModelId('com.jingyu.reader')
}

const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    const win = BrowserWindow.getAllWindows()[0]
    if (win) {
      if (win.isMinimized()) win.restore()
      win.focus()
    }
  })

  app.whenReady().then(() => {
    try {
      initDatabase(join(app.getPath('userData'), 'jingyu.db'))
    } catch (error) {
      dialog.showErrorBox(
        '数据库初始化失败',
        `JingYu 无法初始化本地数据库，应用即将退出。\n\n${(error as Error).message}`
      )
      app.quit()
      return
    }

    try {
      applyThemeSource(readSettings().theme)
    } catch {
      /* 使用系统默认主题 */
    }

    registerIpc()
    createMainWindow()

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createMainWindow()
    })
  })
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

app.on('before-quit', () => {
  closeDatabase()
})
