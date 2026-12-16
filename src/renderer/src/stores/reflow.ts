import { defineStore } from 'pinia'
import { reactive, ref } from 'vue'
import type {
  ReflowChapterContent,
  ReflowChapterMeta,
  ReflowDetection,
  ReflowEstimate,
  ReflowJob,
  ReflowRange,
  ReflowStartOptions,
  ReflowStatus
} from '@shared/types'

export const useReflowStore = defineStore('reflow', () => {
  const statuses = reactive(new Map<string, ReflowStatus>())
  const chapters = reactive(new Map<string, ReflowChapterMeta[]>())
  const chapterCache = reactive(new Map<string, ReflowChapterContent>())
  const detection = reactive(new Map<string, ReflowDetection>())
  const detecting = reactive(new Map<string, boolean>())
  const detectProgress = reactive(new Map<string, { done: number; total: number }>())
  const imageCache = new Map<string, Promise<string | null>>()
  let subscribed = false

  function subscribe(): void {
    if (subscribed) return
    subscribed = true
    window.api.reflow.onProgress((status) => {
      statuses.set(status.bookId, status)
    })
    window.api.reflow.onDetect((progress) => {
      detectProgress.set(progress.bookId, { done: progress.done, total: progress.total })
    })
  }

  function status(bookId: string | null | undefined): ReflowStatus | null {
    if (!bookId) return null
    return statuses.get(bookId) ?? null
  }

  async function refreshStatus(bookId: string): Promise<ReflowStatus> {
    subscribe()
    const value = await window.api.reflow.status(bookId)
    statuses.set(bookId, value)
    return value
  }

  async function detect(bookId: string, range: ReflowRange): Promise<ReflowDetection> {
    subscribe()
    detecting.set(bookId, true)
    detectProgress.set(bookId, { done: 0, total: 0 })
    try {
      const result = await window.api.reflow.detect(bookId, range)
      detection.set(bookId, result)
      return result
    } finally {
      detecting.set(bookId, false)
    }
  }

  async function estimate(bookId: string, range: ReflowRange): Promise<ReflowEstimate> {
    return window.api.reflow.estimate(bookId, range)
  }

  async function start(bookId: string, options: ReflowStartOptions): Promise<ReflowJob> {
    const job = await window.api.reflow.start(bookId, options)
    await refreshStatus(bookId)
    return job
  }

  async function regenerate(bookId: string, options: ReflowStartOptions): Promise<ReflowJob> {
    const job = await window.api.reflow.regenerate(bookId, options)
    await refreshStatus(bookId)
    return job
  }

  async function pause(bookId: string): Promise<void> {
    await window.api.reflow.pause(bookId)
    await refreshStatus(bookId)
  }

  async function resume(bookId: string): Promise<void> {
    await window.api.reflow.resume(bookId)
    await refreshStatus(bookId)
  }

  async function cancel(bookId: string): Promise<void> {
    await window.api.reflow.cancel(bookId)
    await refreshStatus(bookId)
  }

  async function retry(bookId: string): Promise<void> {
    await window.api.reflow.retry(bookId)
    await refreshStatus(bookId)
  }

  async function retryPages(bookId: string, pages?: number[]): Promise<ReflowJob | null> {
    const job = await window.api.reflow.retryPages(bookId, pages)
    await refreshStatus(bookId)
    return job
  }

  function invalidateContent(bookId: string): void {
    chapters.delete(bookId)
    for (const key of Array.from(chapterCache.keys())) {
      if (key.startsWith(`${bookId}:`)) chapterCache.delete(key)
    }
    for (const key of Array.from(imageCache.keys())) {
      if (key.startsWith(`${bookId}:`)) imageCache.delete(key)
    }
  }

  async function loadChapters(bookId: string): Promise<ReflowChapterMeta[]> {
    const list = await window.api.reflow.chapters(bookId)
    chapters.set(bookId, list)
    return list
  }

  async function loadChapter(bookId: string, index: number): Promise<ReflowChapterContent | null> {
    const key = `${bookId}:${index}`
    const cached = chapterCache.get(key)
    if (cached) return cached
    const chapter = await window.api.reflow.chapter(bookId, index)
    if (chapter) chapterCache.set(key, chapter)
    return chapter
  }

  async function loadImage(bookId: string, imageId: string): Promise<string | null> {
    const key = `${bookId}:${imageId}`
    const cached = imageCache.get(key)
    if (cached) return cached
    const promise = window.api.reflow.image(bookId, imageId)
    imageCache.set(key, promise)
    const value = await promise
    if (!value) imageCache.delete(key)
    return value
  }

  async function locate(
    bookId: string,
    page: number,
    offset: number
  ): Promise<{ chapterIndex: number; charOffset: number; page: number; offset: number }> {
    return window.api.reflow.locate(bookId, page, offset)
  }

  async function original(
    bookId: string,
    chapterIndex: number,
    charOffset: number
  ): Promise<{ chapterIndex: number; charOffset: number; page: number; offset: number }> {
    return window.api.reflow.original(bookId, chapterIndex, charOffset)
  }

  function invalidate(bookId: string): void {
    statuses.delete(bookId)
    chapters.delete(bookId)
    detection.delete(bookId)
    for (const key of Array.from(chapterCache.keys())) {
      if (key.startsWith(`${bookId}:`)) chapterCache.delete(key)
    }
    for (const key of Array.from(imageCache.keys())) {
      if (key.startsWith(`${bookId}:`)) imageCache.delete(key)
    }
  }

  function clearAll(): void {
    statuses.clear()
    chapters.clear()
    chapterCache.clear()
    detection.clear()
    detecting.clear()
    detectProgress.clear()
    imageCache.clear()
  }

  return {
    statuses,
    chapters,
    chapterCache,
    detection,
    detecting,
    detectProgress,
    subscribe,
    status,
    refreshStatus,
    detect,
    estimate,
    start,
    regenerate,
    pause,
    resume,
    cancel,
    retry,
    retryPages,
    invalidateContent,
    loadChapters,
    loadChapter,
    loadImage,
    locate,
    original,
    invalidate,
    clearAll
  }
})
