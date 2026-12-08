import { defineStore } from 'pinia'
import { ref } from 'vue'
import type { TocEntry } from '@shared/types'
import { COPY } from '@shared/copy'

const cache = new Map<string, TocEntry[]>()

export const useTocStore = defineStore('toc', () => {
  const entries = ref<TocEntry[]>([])
  const bookId = ref<string | null>(null)
  const loading = ref(false)
  const error = ref<string | null>(null)
  let loadedBookId: string | null = null

  async function load(id: string, force = false): Promise<void> {
    bookId.value = id
    error.value = null
    if (!force && loadedBookId === id) return
    const cached = cache.get(id)
    if (!force && cached) {
      entries.value = cached
      loadedBookId = id
      loading.value = false
      return
    }
    entries.value = []
    loading.value = true
    try {
      const list = await window.api.library.toc(id)
      cache.set(id, list)
      if (bookId.value === id) {
        entries.value = list
        loadedBookId = id
      }
    } catch (err) {
      if (bookId.value === id) {
        error.value = (err as Error).message || COPY.toc.loadFailed
      }
    } finally {
      if (bookId.value === id) loading.value = false
    }
  }

  function clear(): void {
    bookId.value = null
    entries.value = []
    loading.value = false
    error.value = null
    loadedBookId = null
  }

  function invalidate(id?: string): void {
    if (id) cache.delete(id)
    else cache.clear()
    loadedBookId = null
  }

  return { entries, bookId, loading, error, load, clear, invalidate }
})
