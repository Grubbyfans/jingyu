import type { Chunk, CommitParams, CommitResult } from '@shared/types'
import { sliceChunk } from '@shared/reader'
import { isTocPageTitle } from '@shared/toc'
import * as repo from '../database/repo'

export function acquireChunk(conversationId: string): Chunk {
  const conversation = repo.getConversation(conversationId)
  const settings = repo.readSettings()
  const totalChapters = repo.getChapterCount(conversation.bookId)
  const skipTocPages = conversation.bookFormat === 'epub'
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
