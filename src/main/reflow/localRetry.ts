import type { ReflowPageRecord } from '@shared/types'

export function normalizeRetryPages(
  requested: number[] | undefined,
  rangeStart: number,
  rangeEnd: number
): number[] | null {
  if (requested === undefined || requested === null) return null
  if (!Array.isArray(requested)) throw new Error('重试页码无效')
  const unique = new Set<number>()
  for (const raw of requested) {
    const page = Number(raw)
    if (!Number.isInteger(page)) throw new Error('重试页码无效')
    if (page < rangeStart || page > rangeEnd) throw new Error('重试页码超出当前重排范围')
    unique.add(page)
  }
  if (unique.size === 0) return null
  return [...unique].sort((a, b) => a - b)
}

export function collectRangePages(
  pages: ReflowPageRecord[],
  rangeStart: number,
  rangeEnd: number
): ReflowPageRecord[] {
  const byPage = new Map<number, ReflowPageRecord>()
  for (const page of pages) {
    if (page.page < rangeStart || page.page > rangeEnd) continue
    byPage.set(page.page, page)
  }
  const result: ReflowPageRecord[] = []
  for (let page = rangeStart; page <= rangeEnd; page++) {
    const record = byPage.get(page)
    if (!record) throw new Error('逐页数据不完整，请重新生成重排版本')
    result.push(record)
  }
  return result
}

export function resolveRetryTargets(
  pages: ReflowPageRecord[],
  rangeStart: number,
  rangeEnd: number,
  requested?: number[]
): number[] {
  const rangePages = collectRangePages(pages, rangeStart, rangeEnd)
  const normalized = normalizeRetryPages(requested, rangeStart, rangeEnd)
  if (normalized) return normalized
  const failed = rangePages.filter((page) => page.source === 'failed').map((page) => page.page)
  if (failed.length === 0) throw new Error('没有需要重试的失败页')
  return failed.sort((a, b) => a - b)
}

export function remainingRetryPages(targets: number[], processed: number): number[] {
  const done = Math.max(0, Math.min(targets.length, Math.floor(Number(processed) || 0)))
  return targets.slice(done)
}

export function shouldPublishRetry(targetPages: number[], failedPages: number): boolean {
  return targetPages.length > 0 && failedPages === 0
}
