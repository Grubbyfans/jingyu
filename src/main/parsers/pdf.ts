import type { ParsedBook } from './types'

interface PdfDocumentProxy {
  numPages: number
  getMetadata(): Promise<{ info?: { Title?: unknown; Author?: unknown } }>
  destroy(): Promise<void>
}

function cleanMeta(value: unknown): string {
  if (typeof value !== 'string') return ''
  return value.replace(/\s+/g, ' ').trim()
}

function isPasswordError(error: unknown): boolean {
  const err = error as { name?: string; code?: number }
  return err?.name === 'PasswordException' || err?.code === 1 || err?.code === 2
}

export async function parsePdf(buffer: Buffer, fallbackTitle: string): Promise<ParsedBook> {
  const header = buffer.subarray(0, 5).toString('latin1')
  if (header !== '%PDF-') {
    throw new Error('不是有效的 PDF 文件（缺少 %PDF- 文件头）')
  }

  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
  let doc: PdfDocumentProxy
  try {
    doc = (await pdfjs.getDocument({
      data: new Uint8Array(buffer),
      isEvalSupported: false,
      useSystemFonts: true,
      disableFontFace: true,
      verbosity: 0
    }).promise) as unknown as PdfDocumentProxy
  } catch (error) {
    if (isPasswordError(error)) {
      return {
        title: fallbackTitle,
        author: null,
        format: 'pdf',
        encoding: null,
        chapters: [],
        toc: [],
        pageCount: 0,
        encrypted: true
      }
    }
    const message = (error as Error)?.message || ''
    throw new Error(
      /invalid|corrupt|structure|format/i.test(message)
        ? 'PDF 文件已损坏或结构异常'
        : `PDF 解析失败：${message || '未知错误'}`
    )
  }

  try {
    const meta = await doc.getMetadata().catch(() => ({ info: {} }))
    const info = (meta.info ?? {}) as { Title?: unknown; Author?: unknown }
    const title = cleanMeta(info.Title) || fallbackTitle
    const author = cleanMeta(info.Author) || null
    return {
      title,
      author,
      format: 'pdf',
      encoding: null,
      chapters: [],
      toc: [],
      pageCount: doc.numPages,
      encrypted: false
    }
  } finally {
    await doc.destroy().catch(() => undefined)
  }
}
