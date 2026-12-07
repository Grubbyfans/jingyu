import fs from 'fs'
import { parseTxt, detectEncoding } from '../src/main/parsers/txt'
import { parseEpub } from '../src/main/parsers/epub'
import { sliceChunk, computeChunkEnd } from '../src/shared/reader'

const dir = '/tmp/jingyu-samples'
let failures = 0

function check(name: string, ok: boolean, detail = '') {
  if (ok) {
    console.log(`  ok  ${name}`)
  } else {
    failures++
    console.log(`FAIL  ${name} ${detail}`)
  }
}

function testTxt(file: string, expectEncodingHint: string) {
  console.log(`TXT ${file}`)
  const buf = fs.readFileSync(dir + '/' + file)
  const detected = detectEncoding(buf)
  check('detect encoding', !!detected, detected)
  const book = parseTxt(buf, '山中记', expectEncodingHint)
  check('chapter count = 3', book.chapters.length === 3, String(book.chapters.length))
  check(
    'chapter titles',
    book.chapters.map((c) => c.title).join('|').includes('第一章') &&
      book.chapters[2].title.includes('第三章'),
    book.chapters.map((c) => c.title).join('|')
  )
  const total = book.chapters.reduce((n, c) => n + c.content.length, 0)
  check('total chars > 800', total > 800, String(total))
  check('no file heading leakage', !book.chapters[0].content.startsWith('第一章'), JSON.stringify(book.chapters[0].content.slice(0, 20)))
  return book
}

async function main() {
  const utf8Book = testTxt('山中记-utf8.txt', 'utf8')
  const gbkBook = testTxt('山中记-gbk.txt', 'gb18030')
  check(
    'gbk text equals utf8 text',
    gbkBook.chapters[0].content === utf8Book.chapters[0].content &&
      gbkBook.chapters[1].content === utf8Book.chapters[1].content,
    ''
  )

  console.log('EPUB')
  const epubBuf = fs.readFileSync(dir + '/山中记.epub')
  const epubBook = await parseEpub(epubBuf, 'fallback')
  check('title from metadata', epubBook.title === '山中记', epubBook.title)
  check('author from metadata', epubBook.author === '测试作者', String(epubBook.author))
  check('epub chapter count = 3', epubBook.chapters.length === 3, String(epubBook.chapters.length))
  check(
    'epub toc titles',
    epubBook.chapters.every((c, i) => c.title.includes('第' + '一二三'[i] + '章')),
    epubBook.chapters.map((c) => c.title).join('|')
  )
  const all = epubBook.chapters.map((c) => c.content).join('\n')
  check('script stripped', !all.includes('alert('), '')
  check('css not in text', !all.includes('font-family'), '')
  check('paragraph content kept', all.includes('见字如面'), '')
  check('no duplicate heading line', !epubBook.chapters[0].content.startsWith('第一章'), JSON.stringify(epubBook.chapters[0].content.slice(0, 24)))

  console.log('READER')
  const text = utf8Book.chapters[0].content
  for (const target of [120, 300, 500, 900]) {
    let offset = 0
    let pieces = ''
    let guard = 0
    let maxLen = 0
    let wordSplit = false
    while (offset < text.length && guard++ < 500) {
      const s = sliceChunk(text, offset, target)
      checkEnd: {
        if (s.endOffset <= s.startOffset) {
          check(`progress target=${target}`, false, `stuck at ${offset}`)
          break
        }
      }
      const len = s.text.length
      maxLen = Math.max(maxLen, len)
      if (s.endOffset < text.length) {
        const prev = text[s.endOffset - 1]
        const next = text[s.endOffset]
        if (/[A-Za-z0-9]/.test(prev) && /[A-Za-z0-9]/.test(next)) wordSplit = true
      }
      pieces += s.text
      offset = s.endOffset
    }
    check(`target=${target} covers all text`, offset === text.length, `${offset}/${text.length}`)
    check(`target=${target} concat equals source`, pieces === text, `len ${pieces.length} vs ${text.length}`)
    check(`target=${target} no word split`, !wordSplit, '')
    check(`target=${target} chunk size bounded`, maxLen <= target + 4, `max ${maxLen}`)
  }
  const off = 200
  check('deterministic', computeChunkEnd(text, off, 300) === computeChunkEnd(text, off, 300), '')

  console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURES`)
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
