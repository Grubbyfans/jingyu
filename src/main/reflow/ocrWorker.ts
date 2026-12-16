/**
 * 纯 OCR utilityProcess：只负责 ONNX 推理，不加载 pdf.js。
 * PDF 渲染与文本抽取由 reflowWorker 完成，二者隔离可避免
 * 原生 Canvas / ONNX 在同一进程内长时间交替调用时的不稳定。
 */
import { join } from 'path'

type Port = {
  postMessage: (message: unknown) => void
  on: (event: 'message', listener: (event: { data: unknown }) => void) => void
}

let service: any = null
let modelDir = ''

const port = (process as unknown as { parentPort: Port }).parentPort

function post(id: number, type: string, payload?: unknown): void {
  port?.postMessage({ id, type, payload })
}

function errorText(error: unknown): string {
  return ((error as Error)?.message || String(error)).slice(0, 300)
}

async function ensureService(): Promise<any> {
  if (service) return service
  const module = await import('ppu-paddle-ocr')
  const instance = new module.PaddleOcrService({
    model: {
      detection: join(modelDir, 'det.ort'),
      recognition: join(modelDir, 'rec.ort'),
      charactersDictionary: join(modelDir, 'dict.txt')
    },
    processing: { engine: 'canvas-native' },
    session: { executionProviders: ['cpu'] }
  })
  await instance.initialize()
  service = instance
  return service
}

function toArrayBuffer(value: unknown): ArrayBuffer {
  if (value instanceof ArrayBuffer) return value
  if (ArrayBuffer.isView(value)) {
    const view = value as Uint8Array
    return view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength) as ArrayBuffer
  }
  throw new Error('OCR 输入图片格式无效')
}

async function handle(id: number, type: string, payload: any): Promise<void> {
  if (type === 'init') {
    modelDir = String(payload?.modelDir || '')
    if (!modelDir) throw new Error('OCR 模型目录缺失')
    await ensureService()
    post(id, 'ready', { ok: true })
    return
  }
  if (type === 'recognize') {
    const instance = await ensureService()
    const image = toArrayBuffer(payload?.image)
    const result = await instance.recognize(image, {
      flatten: true,
      minimumConfidence: 0.45,
      strategy: 'per-line'
    })
    const output = {
      text: typeof result?.text === 'string' ? result.text : '',
      confidence: Number(result?.confidence) || 0,
      results: (result?.results ?? []).map((item: any) => ({
        text: String(item.text ?? ''),
        confidence: Number(item.confidence) || 0,
        box: {
          x: Number(item.box?.x) || 0,
          y: Number(item.box?.y) || 0,
          width: Number(item.box?.width) || 0,
          height: Number(item.box?.height) || 0
        }
      }))
    }
    // 200 DPI 整页图像会占用较多原生内存；在 Electron utilityProcess 中
    // 连续复用同一 ONNX 会话会触发原生崩溃。每页处理后销毁会话、
    // 下一页再初始化，进程本身保持存活。
    try {
      instance.destroy?.()
    } catch {
      /* ignore */
    }
    service = null
    post(id, 'result', output)
    return
  }
  if (type === 'close') {
    try {
      service?.destroy?.()
    } catch {
      /* ignore */
    }
    service = null
    post(id, 'ready', { closed: true })
    return
  }
  throw new Error(`未知 OCR 指令：${type}`)
}

port?.on('message', (event) => {
  const message = event.data as { id: number; type: string; payload?: unknown }
  if (!message || typeof message.id !== 'number') return
  void handle(message.id, message.type, message.payload).catch((error) => {
    console.error('[reflow-ocr] error', (error as Error)?.stack || error)
    post(message.id, 'error', { message: errorText(error) })
  })
})
