/**
 * 阅读分段引擎（与 UI 解耦）。
 * 章节内容统一用 "\n" 分隔自然段，偏移量均为章节正文字符串的 UTF-16 下标。
 */

const SENTENCE_CHARS = new Set(['。', '！', '？', '!', '?', '；', ';', '…'])

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}

/**
 * 从 `offset` 开始计算下一段正文的结束位置。
 * 优先级：完整自然段 > 完整句子 > 字符长度（避免截断英文单词 / 代理对）。
 */
export function computeChunkEnd(text: string, offset: number, target: number): number {
  if (offset >= text.length) return text.length
  const remaining = text.length - offset
  if (remaining <= target) return text.length

  const hardMax = Math.min(offset + target, text.length)
  const minPara = offset + Math.floor(target * 0.45)
  const minSent = offset + Math.floor(target * 0.4)

  // 1) 自然段边界（优先保留完整段落，最多容忍目标字数 55% 的段落）
  for (let i = Math.min(hardMax, text.length - 1); i >= minPara; i--) {
    if (text[i] === '\n') {
      let end = i + 1
      while (end < text.length && (text[end] === '\n' || text[end] === '\r')) end++
      return end
    }
  }

  // 2) 句子边界
  for (let i = hardMax - 1; i >= minSent; i--) {
    const ch = text[i]
    if (SENTENCE_CHARS.has(ch)) {
      return i + 1
    }
    if (ch === '.') {
      const next = text[i + 1]
      if (next === undefined || next === ' ' || next === '\n' || next === '\r' || next === '\t') {
        return i + 1
      }
    }
  }

  // 3) 字符长度上限（避免截断代理对与英文单词）
  let end = hardMax
  if (end > offset && isHighSurrogate(text.charCodeAt(end - 1))) end -= 1
  if (
    end < text.length &&
    end > offset &&
    isLowSurrogate(text.charCodeAt(end)) &&
    isHighSurrogate(text.charCodeAt(end - 1))
  ) {
    end -= 1
  }
  if (end > offset && end < text.length) {
    const prev = text[end - 1]
    const next = text[end]
    const wordChar = /[A-Za-z0-9]/
    if (wordChar.test(prev) && wordChar.test(next)) {
      let j = end
      const backLimit = Math.max(offset, end - Math.floor(target * 0.3))
      while (j > backLimit && wordChar.test(text[j - 1])) j--
      if (j > backLimit && j < end) end = j
    }
  }
  return end
}

export interface ChunkSlice {
  startOffset: number
  endOffset: number
  text: string
}

export function sliceChunk(text: string, offset: number, target: number): ChunkSlice {
  const end = computeChunkEnd(text, offset, target)
  return { startOffset: offset, endOffset: end, text: text.slice(offset, end) }
}
