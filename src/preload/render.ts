/**
 * 隐藏渲染窗口的受限 preload。
 * 仅转发主进程的渲染请求与结果，不暴露任何文件系统或通用 IPC 能力。
 */
import { contextBridge, ipcRenderer } from 'electron'

const REQUEST_CHANNEL = 'pdf-render:request'
const RESPONSE_CHANNEL = 'pdf-render:response'
const READY_CHANNEL = 'pdf-render:ready'

const bridge = {
  onRequest(handler: (message: unknown) => void): void {
    ipcRenderer.on(REQUEST_CHANNEL, (_event, message: unknown) => {
      if (typeof handler === 'function') handler(message)
    })
  },
  respond(message: unknown): void {
    ipcRenderer.send(RESPONSE_CHANNEL, message)
  },
  ready(): void {
    ipcRenderer.send(READY_CHANNEL)
  }
}

contextBridge.exposeInMainWorld('pdfRenderBridge', bridge)
