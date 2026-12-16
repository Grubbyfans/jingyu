const DIGIT_SPACE_RE = /(\d)\s+(?=\d)/g
const DIGIT_CJK_RE = /(\d)\s+(?=[\u3400-\u9fff])/g
const CJK_DIGIT_RE = /([\u3400-\u9fff])\s+(?=\d)/g
const CJK_CJK_RE = /([\u3400-\u9fff])\s+(?=[\u3400-\u9fff])/g
const CJK_PUNCT_RE = /\s+([，。！？；：、）》」』】])/g
const PUNCT_CJK_RE = /([《「『【（])\s+/g

/**
 * 规范化 PDF / OCR 文本中的伪空格：
 * 数字串、数字与汉字、汉字之间不应出现的空格会被合并，
 * 英文单词之间的空格保持不动。
 */
export function normalizeReflowText(text: string): string {
  let out = text.replace(/[\u00a0\u3000]/g, ' ').replace(/[ \t]+/g, ' ').trim()
  if (!out) return ''
  let previous = ''
  while (previous !== out) {
    previous = out
    out = out.replace(DIGIT_SPACE_RE, '$1')
  }
  out = out
    .replace(DIGIT_CJK_RE, '$1')
    .replace(CJK_DIGIT_RE, '$1')
    .replace(CJK_CJK_RE, '$1')
    .replace(CJK_PUNCT_RE, '$1')
    .replace(PUNCT_CJK_RE, '$1')
  return out.trim()
}
