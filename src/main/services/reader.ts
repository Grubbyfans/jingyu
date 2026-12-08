import type {
  Chunk,
  CommitParams,
  CommitResult,
  Conversation,
  ReaderChapter,
  ReaderDirection
} from '@shared/types'
import { sliceChunk } from '@shared/reader'
import { isTocPageTitle } from '@shared/toc'
import * as repo from '../database/repo'

export function acquireChunk(conversationId: string): Chunk {
  const conversation = repo.getConversation(conversationId)
  const settings = repo.readSettings()
  const totalChapters = repo.getChapterCount(conversation.bookId)
  const skipTocPages = conversation.bookFormat !== 'txt'
  let chapterIndex = conversation.chapterIndex
  let offset = conversation.charOffset

  while (chapterIndex < totalChapters) {
    const chapter = repo.getChapter(conversation.bookId, chapterIndex)
    if (!chapter) break
    if (skipTocPages && isTocPageTitle(chapter.title)) {
      chapterIndex += 1
      offset = 0
      continue
    }
    if (offset >= chapter.content.length) {
      chapterIndex += 1
      offset = 0
      continue
    }
    const slice = sliceChunk(chapter.content, offset, settings.chunkSize)
    if (!slice.text) {
      offset = slice.endOffset
      continue
    }
    const isLastChapter = chapterIndex === totalChapters - 1
    const bookEnd = isLastChapter && slice.endOffset >= chapter.content.length
    return {
      chapterIndex,
      startOffset: offset,
      endOffset: slice.endOffset,
      text: slice.text,
      chapterTitle: chapter.title,
      firstInChapter: offset === 0,
      bookEnd,
      totalChapters
    }
  }

  return {
    chapterIndex: Math.min(chapterIndex, Math.max(0, totalChapters - 1)),
    startOffset: 0,
    endOffset: 0,
    text: '',
    chapterTitle: '',
    firstInChapter: false,
    bookEnd: true,
    totalChapters
  }
}

/**
 * 沉浸阅读取章：从 chapterIndex 起按方向跳过空章节与 EPUB 目录页，
 * 返回最近一段可连续阅读的正文。
 */
export function getChapterForReading(
  conversationId: string,
  chapterIndex: number,
  direction: ReaderDirection
): ReaderChapter | null {
  const conversation = repo.getConversation(conversationId)
  const totalChapters = repo.getChapterCount(conversation.bookId)
  const skipTocPages = conversation.bookFormat !== 'txt'
  const step = direction === 'backward' ? -1 : 1
  let i = chapterIndex
  while (i >= 0 && i < totalChapters) {
    const chapter = repo.getChapter(conversation.bookId, i)
    if (chapter && chapter.content.length > 0 && !(skipTocPages && isTocPageTitle(chapter.title))) {
      return { index: i, title: chapter.title, content: chapter.content, totalChapters }
    }
    i += step
  }
  return null
}

/** 沉浸阅读保存进度：只推进阅读位置，不写消息（与聊天提交/跳转区分）。 */
export function saveProgress(
  conversationId: string,
  chapterIndex: number,
  charOffset: number
): Conversation {
  const conversation = repo.getConversation(conversationId)
  const chapter = repo.getChapter(conversation.bookId, chapterIndex)
  if (!chapter) throw new Error('章节不存在，无法保存阅读进度')
  const offset = Math.max(0, Math.min(Math.round(charOffset), chapter.content.length))
  return repo.updateConversationProgress(conversationId, chapterIndex, offset)
}

export function commitChunk(params: CommitParams): CommitResult {
  const content = params.content
  if (!content) throw new Error('正文内容为空，无法保存阅读进度')
  const conversation = repo.getConversation(params.conversationId)
  const chapter = repo.getChapter(conversation.bookId, params.chapterIndex)
  if (!chapter) throw new Error('章节不存在，无法保存阅读进度')

  const endOffset = params.startOffset + content.length
  if (endOffset > chapter.content.length) throw new Error('阅读位置异常，已阻止保存')
  const expected = chapter.content.slice(params.startOffset, endOffset)
  if (expected !== content) throw new Error('正文内容与阅读位置不一致，已阻止保存')

  return repo.insertAssistantAndAdvance({
    conversationId: params.conversationId,
    turnId: params.turnId,
    content,
    chapterTitle: params.firstInChapter ? params.chapterTitle || chapter.title : null,
    chapterIndex: params.chapterIndex,
    startOffset: params.startOffset,
    endOffset,
    status: params.status
  })
}
