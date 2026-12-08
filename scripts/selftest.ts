import fs from 'fs'
import { parseTxt, detectEncoding, matchChapterHeading } from '../src/main/parsers/txt'
import { parseEpub } from '../src/main/parsers/epub'
import { parseMobi } from '../src/main/parsers/mobi'
import { sliceChunk, computeChunkEnd } from '../src/shared/reader'
import { findActiveTocIndex, matchesTocQuery } from '../src/shared/toc'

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

function testMobiSamples() {
  const dir = '/Users/zhou/book'
  const samples = [
    {
      file: '唐诗三百首_顾青编注_zhelper-search.mobi',
      format: 'mobi' as const,
      author: '顾青编注',
      minChapters: 100,
      nested: true
    },
    {
      file: '亵渎_烟雨江南.mobi',
      format: 'mobi' as const,
      author: '烟雨江南',
      minChapters: 200,
      nested: false
    },
    {
      file: '万历十五年_黄仁宇_zhelper-search (1).azw3',
      format: 'azw3' as const,
      author: '黄仁宇',
      minChapters: 10,
      nested: false
    },
    {
      file: '诛仙_萧鼎_zhelper-search.azw3',
      format: 'azw3' as const,
      author: '萧鼎',
      minChapters: 100,
      nested: false
    }
  ]
  const available = samples.filter((sample) => fs.existsSync(dir + '/' + sample.file))
  if (available.length === 0) {
    console.log('MOBI / AZW3 (skipped: samples not found)')
    return
  }
  for (const sample of available) {
    console.log('MOBI / AZW3 ' + sample.file)
    const buf = fs.readFileSync(dir + '/' + sample.file)
    const started = Date.now()
    const book = parseMobi(buf, 'fallback', sample.format)
    const total = book.chapters.reduce((n, c) => n + c.content.length, 0)
    check('title', !!book.title.trim(), book.title)
    check('author', book.author === sample.author, String(book.author))
    check(
      `chapters >= ${sample.minChapters}`,
      book.chapters.length >= sample.minChapters,
      String(book.chapters.length)
    )
    check('has text', total > 1000, String(total))
    check('toc not empty', book.toc.length > 0, String(book.toc.length))
    const resolved = book.toc.filter((entry) => entry.chapterIndex != null)
    check(
      'toc mostly resolved',
      resolved.length >= Math.ceil(book.toc.length * 0.9),
      `${resolved.length}/${book.toc.length}`
    )
    const repl = book.chapters.reduce(
      (n, c) => n + (c.content.match(/\uFFFD/g) || []).length,
      0
    )
    check('no replacement chars', repl === 0, String(repl))
    check(
      'text has no html tags',
      !book.chapters.some((c) => /<(p|div|span|a)[\s>]/i.test(c.content)),
      ''
    )
    let empty = 0
    const sampled = resolved.slice(0, 200)
    for (const entry of sampled) {
      const chapter = book.chapters[entry.chapterIndex as number]
      if (!chapter || !chapter.content.slice(entry.charOffset, entry.charOffset + 8).trim()) empty++
    }
    check(
      'jump targets have text',
      empty <= Math.max(1, Math.floor(sampled.length * 0.02)),
      `${empty}/${sampled.length}`
    )
    if (sample.nested) {
      const maxLevel = Math.max(...book.toc.map((entry) => entry.level))
      check('nested toc levels', maxLevel >= 2, String(maxLevel))
    }
    check('parse under 30s', Date.now() - started < 30000, `${Date.now() - started}ms`)
  }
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

  console.log('EPUB MULTI-LEVEL TOC / ANCHORS')
  const multiBuf = fs.readFileSync(dir + '/多级目录.epub')
  const multi = await parseEpub(multiBuf, 'fallback')
  check('multi chapter count = 2', multi.chapters.length === 2, String(multi.chapters.length))
  check('nav page skipped', !multi.chapters.some((c) => c.content.includes('条目 1')), '')
  check('multi toc size = 4', multi.toc.length === 4, String(multi.toc.length))
  check(
    'multi toc levels',
    multi.toc.map((e) => e.level).join(',') === '0,1,1,0',
    multi.toc.map((e) => e.level).join(',')
  )
  check('volume entry maps chapter 0', multi.toc[0]?.chapterIndex === 0, String(multi.toc[0]?.chapterIndex))
  check('second chapter anchor offset > 0', (multi.toc[2]?.charOffset ?? 0) > 0, String(multi.toc[2]?.charOffset))
  check('chapter 1 title from toc', multi.chapters[0].title === '第一卷 山', multi.chapters[0].title)
  check('chapter 2 title from toc', multi.chapters[1].title === '第三章 归', multi.chapters[1].title)
  check(
    'heading removed from final chapter',
    !multi.chapters[1].content.startsWith('第三章'),
    JSON.stringify(multi.chapters[1].content.slice(0, 24))
  )
  const anchorOffset = multi.toc[2]?.charOffset ?? 0
  check(
    'anchor offset points at chapter heading',
    multi.chapters[0].content.slice(anchorOffset).startsWith('第二章 光'),
    JSON.stringify(multi.chapters[0].content.slice(anchorOffset, anchorOffset + 20))
  )
  check(
    'active toc before second heading',
    findActiveTocIndex(multi.toc, 0, Math.max(0, anchorOffset - 2)) === 1,
    String(findActiveTocIndex(multi.toc, 0, Math.max(0, anchorOffset - 2)))
  )
  check(
    'active toc after second heading',
    findActiveTocIndex(multi.toc, 0, anchorOffset) === 2,
    String(findActiveTocIndex(multi.toc, 0, anchorOffset))
  )
  check('search by number', matchesTocQuery(multi.toc[2], '第二章') && matchesTocQuery(multi.toc[2], '2'), '')
  check(
    'search 第100章 ignores ordinal-only match',
    matchesTocQuery({ index: 100, title: '第100章 赤龙', level: 0, chapterIndex: 100, charOffset: 0 }, '第100章', 101) &&
      !matchesTocQuery({ index: 99, title: '第099章 物以类聚', level: 0, chapterIndex: 99, charOffset: 0 }, '第100章', 100),
    ''
  )

  console.log('TXT HEADINGS')
  const accept: Array<[string, boolean]> = [
    ['第一章 入山', false],
    ['第1章 夜雨', false],
    ['第一百零八章 归人', false],
    ['第十节 山雨', false],
    ['第一卷 风起', true],
    ['序章', false],
    ['楔子', false],
    ['番外 一', false],
    ['后记', false],
    ['Chapter 12 The Road', false]
  ]
  for (const [line, isVolume] of accept) {
    const info = matchChapterHeading(line)
    check(`accept heading: ${line}`, !!info && info.volume === isVolume, JSON.stringify(info))
  }
  const reject = [
    '第三百回合时，石昊摆腿横扫，将对手逼退。',
    '第三回，石昊闭关未出。',
    '第四回、第五回……',
    '他翻到第一百零八章，又合上了书。',
    '第一章讲述了少年离开故乡的故事，篇幅很长',
    '这是一段普通的正文，不应该被识别成章节标题。'
  ]
  for (const line of reject) {
    check(`reject prose: ${line.slice(0, 12)}`, matchChapterHeading(line) === null, '')
  }

  console.log('TXT VIRTUAL CHAPTERS')
  const para = (i: number): string =>
    `清晨的风从山谷里吹过来，带着松针和湿土的气味。这是第${i}个普通的早晨，远处传来几声鸟鸣，路上的行人还没有出现。`
  const longText = Array.from({ length: 260 }, (_, i) => para(i)).join('\n\n')
  const virtual = parseTxt(Buffer.from(longText, 'utf8'), '无标题长文')
  check('virtual chapter count > 1', virtual.chapters.length > 1, String(virtual.chapters.length))
  check(
    'virtual chapters near target size',
    virtual.chapters.slice(0, -1).every((c) => c.content.length >= 2700 && c.content.length <= 5300),
    virtual.chapters.map((c) => c.content.length).join(',')
  )
  check('virtual boundary at paragraph end', virtual.chapters[0].content.endsWith('。'), virtual.chapters[0].content.slice(-12))
  check(
    'virtual toc matches chapters',
    virtual.toc.length === virtual.chapters.length &&
      virtual.toc.every((e, i) => e.chapterIndex === i && e.charOffset === 0),
    ''
  )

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

  testMobiSamples()

  console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURES`)
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
