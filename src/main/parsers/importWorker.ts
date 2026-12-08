/**
 * 书籍导入解析 worker：在独立线程中完成读文件、哈希与解析，
 * 避免大文件解析阻塞 Electron 主进程（窗口无响应）。
 * 先返回哈希供主进程做重复检测，按需收到指令后再解析，避免重复解析整本书。
 */
import { parentPort, workerData } from 'node:worker_threads'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type { ParsedBook } from './types'
import { parseBookFile } from './index'

interface ImportJob {
  filePath: string
  fallbackTitle: string
}

type HostMessage = { type: 'parse' } | { type: 'abort' }

async function run(): Promise<void> {
  const port = parentPort
  if (!port) return
  const { filePath, fallbackTitle } = workerData as ImportJob

  let buffer: Buffer
  try {
    buffer = await readFile(filePath)
  } catch (error) {
    port.postMessage({ type: 'error', message: `读取文件失败：${(error as Error).message}` })
    return
  }

  const hash = createHash('sha256').update(buffer).digest('hex')
  port.postMessage({ type: 'hashed', hash })

  const reply = await new Promise<HostMessage>((resolve) => {
    port.once('message', (message: HostMessage) => resolve(message))
  })
  if (reply.type === 'abort') {
    port.close()
    return
  }

  let parsed: ParsedBook
  try {
    parsed = await parseBookFile(filePath, buffer, fallbackTitle)
  } catch (error) {
    port.postMessage({ type: 'error', message: `解析失败：${(error as Error).message}` })
    return
  }
  port.postMessage({ type: 'parsed', hash, parsed })
}

void run()
