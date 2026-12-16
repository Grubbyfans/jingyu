import fs from 'fs'
import { parseTxt, detectEncoding, matchChapterHeading } from '../src/main/parsers/txt'
import { parseEpub } from '../src/main/parsers/epub'
import { parseMobi } from '../src/main/parsers/mobi'
import { sliceChunk, computeChunkEnd } from '../src/shared/reader'
import { findActiveTocIndex, matchesTocQuery } from '../src/shared/toc'
import {
  OUTLINE_MAX_LEVEL,
  buildOutlineFromFlat,
  buildOutlineStorageKey,
  collectOutlineIds,
  filterOutlineTree,
  flattenOutlineRows,
  normalizeOutlineLevel,
  normalizeOutlineTree,
  outlineAncestorIds,
  parseOutlineCollapsed,
  serializeOutlineCollapsed,
  type OutlineNode
} from '../src/shared/outline'
import {
  chapterOffsetToAnchor,
  pageToChapterOffset,
  recoverChapters
} from '../src/main/reflow/structure'
import { normalizeReflowText } from '../src/main/reflow/text'
import {
  collectRangePages,
  normalizeRetryPages,
  remainingRetryPages,
  resolveRetryTargets,
  shouldPublishRetry
} from '../src/main/reflow/localRetry'
import { writeArtifact } from '../src/main/reflow/artifact'
import type { ReflowBlock, ReflowPageRecord } from '../src/shared/types'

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


function testOutline() {
  console.log('OUTLINE')
  check('outline level missing defaults to 1', normalizeOutlineLevel(undefined) === 1 && normalizeOutlineLevel(null) === 1, '')
  check('outline level invalid defaults to 1', normalizeOutlineLevel('abc') === 1 && normalizeOutlineLevel(0) === 1 && normalizeOutlineLevel(-3) === 1, '')
  check('outline level floor and cap', normalizeOutlineLevel(2.9) === 2 && normalizeOutlineLevel(9) === OUTLINE_MAX_LEVEL, '')

  const flat = buildOutlineFromFlat([
    { id: 'a', title: '卷首', pageLabel: '1' },
    { id: 'b', title: '跳级章', level: 3, pageLabel: '5' },
    { id: 'c', title: '第二卷', level: 1 },
    { id: 'd', title: '第二章', level: 2 },
    { id: 'e', title: '跳级节', level: 4 },
    { id: 'f', title: '更深节', level: 6 }
  ])
  check('flat outline roots', flat.map((node) => node.id).join(',') === 'a,c', flat.map((node) => node.id).join(','))
  const b = flat[0].children[0]
  const e = flat[1].children[0].children[0]
  const f = e.children[0]
  check('flat outline skipped level attaches nearest parent', b.level === 2 && b.id === 'b', `${b.id}:${b.level}`)
  check('flat outline deeper skipped levels normalize', e.level === 3 && f.level === 4, `${e.level}/${f.level}`)
  check('flat outline empty and single level', buildOutlineFromFlat([]).length === 0 && buildOutlineFromFlat([{ id: 'x', title: 'X' }, { id: 'y', title: 'Y' }]).every((node) => node.level === 1), '')
  const flatDeep = buildOutlineFromFlat([
    { id: 'l1', title: '1', level: 1 },
    { id: 'l2', title: '2', level: 2 },
    { id: 'l3', title: '3', level: 3 },
    { id: 'l4', title: '4', level: 4 },
    { id: 'l5', title: '5', level: 5 },
    { id: 'l6', title: '6', level: 6 },
    { id: 'l7', title: '7', level: 8 }
  ])
  const deepRows = flattenOutlineRows(flatDeep, new Set())
  check('flat outline max level cap', deepRows.length === 7 && Math.max(...deepRows.map((row) => row.node.level)) === OUTLINE_MAX_LEVEL && deepRows[6].node.level === OUTLINE_MAX_LEVEL, deepRows.map((row) => row.node.level).join(','))

  const nested = normalizeOutlineTree([
    {
      id: 'n1',
      title: 'A',
      children: [{ id: 'n2', title: 'B', children: [{ id: 'n3', title: 'C' }] }]
    },
    { id: 'n4', title: 'D' }
  ])
  check('nested outline levels', nested.length === 2 && nested[0].level === 1 && nested[0].children[0].level === 2 && nested[0].children[0].children[0].level === 3, '')
  const deepNestedInput = {
    id: 'd1',
    title: '1',
    children: undefined as { id: string; title: string; children?: unknown }[] | undefined
  }
  let cursor = deepNestedInput as { id: string; title: string; children?: unknown }
  for (let i = 2; i <= 9; i++) {
    const child = { id: `d${i}`, title: String(i), children: undefined as unknown }
    cursor.children = [child]
    cursor = child as { id: string; title: string; children?: unknown }
  }
  const deepNested = normalizeOutlineTree([deepNestedInput as never])
  const deepFlat = flattenOutlineRows(deepNested, new Set())
  check('nested outline caps depth and flattens extra levels', deepFlat.length === 9 && Math.max(...deepFlat.map((row) => row.node.level)) === OUTLINE_MAX_LEVEL && deepFlat.every((row) => row.node.level <= OUTLINE_MAX_LEVEL), deepFlat.map((row) => row.node.level).join(','))
  const cycle: { id: string; title: string; children?: unknown[] } = { id: 'c1', title: '循环' }
  cycle.children = [cycle]
  const cycleResult = normalizeOutlineTree([cycle as never])
  check('nested outline handles cyclic child references', flattenOutlineRows(cycleResult, new Set()).length === 1, '')

  const tree = makeOutlineFixture()
  const allRows = flattenOutlineRows(tree, new Set())
  check('flatten outline rows', allRows.map((row) => row.node.id).join(',') === 'v1,c1,s1,c2,v2', allRows.map((row) => row.node.id).join(','))
  const collapsedRoot = flattenOutlineRows(tree, new Set(['v1']))
  check('flatten respects collapsed root', collapsedRoot.map((row) => row.node.id).join(',') === 'v1,v2', collapsedRoot.map((row) => row.node.id).join(','))
  const collapsedChild = flattenOutlineRows(tree, new Set(['c1']))
  check('flatten respects nested collapse', collapsedChild.map((row) => row.node.id).join(',') === 'v1,c1,c2,v2' && collapsedChild[1].collapsed, collapsedChild.map((row) => row.node.id).join(','))

  const hit = filterOutlineTree(tree, '第二章')
  check('outline filter keeps hit and ancestor', hit.length === 1 && hit[0].id === 'v1' && hit[0].children.length === 1 && hit[0].children[0].id === 'c2', JSON.stringify(hit))
  const nestedHit = filterOutlineTree(tree, '第一节')
  check('outline filter keeps nested ancestors', nestedHit.length === 1 && nestedHit[0].children[0].children[0].id === 's1', '')
  const selfHit = filterOutlineTree(tree, '第一卷')
  check('outline filter hides nonmatching descendants', selfHit.length === 1 && selfHit[0].id === 'v1' && selfHit[0].children.length === 0, '')
  check('outline filter case insensitive', filterOutlineTree([{ id: 'en', title: 'Chapter One', level: 1, children: [] }], 'chapter').length === 1, '')
  check('outline filter empty and miss', filterOutlineTree(tree, '  ') === tree && filterOutlineTree(tree, '不存在').length === 0, '')
  check('outline ancestors', outlineAncestorIds(tree, 's1').join(',') === 'v1,c1' && outlineAncestorIds(tree, 'c2').join(',') === 'v1' && outlineAncestorIds(tree, 'v1').length === 0 && outlineAncestorIds(tree, 'missing').length === 0, '')
  check('outline collect ids', collectOutlineIds(tree).size === 5, '')

  const pdfKeyRaw = buildOutlineStorageKey('pdf', 'book-1')
  const pdfKeySame = buildOutlineStorageKey('pdf', 'book-1')
  const pdfKeyOther = buildOutlineStorageKey('pdf', 'book-2')
  const reflowV1 = buildOutlineStorageKey('reflow', 'book-1', 'v1')
  const reflowV2 = buildOutlineStorageKey('reflow', 'book-1', 'v2')
  const reflowEmpty = buildOutlineStorageKey('reflow', 'book-1', '')
  check('outline storage key isolates pdf by book', pdfKeyRaw === pdfKeySame && pdfKeyRaw !== pdfKeyOther, pdfKeyRaw)
  check('outline storage key isolates reflow by artifact version', reflowV1 !== reflowV2 && reflowV1 !== reflowEmpty && reflowV1 !== pdfKeyRaw, `${reflowV1} | ${reflowV2}`)

  const serialized = serializeOutlineCollapsed(['b', 'a', 'b'])
  check('outline collapsed serialization roundtrip', parseOutlineCollapsed(serialized).join(',') === 'a,b', serialized)
  check('outline collapsed parse invalid json', parseOutlineCollapsed('{oops').length === 0, '')
  check('outline collapsed parse missing version', parseOutlineCollapsed(JSON.stringify({ collapsed: ['a'] })).length === 0, '')
  check('outline collapsed parse wrong version', parseOutlineCollapsed(JSON.stringify({ version: 2, collapsed: ['a'] })).length === 0, '')
  check('outline collapsed parse bad payload', parseOutlineCollapsed(JSON.stringify({ version: 1, collapsed: 'a' })).length === 0 && parseOutlineCollapsed(null).length === 0, '')
  check('outline collapsed parse filters malformed ids', parseOutlineCollapsed(JSON.stringify({ version: 1, collapsed: ['a', '', 3, null, 'a', 'b'] })).join(',') === 'a,b', '')

  const longEntries = Array.from({ length: 1822 }, (_, index) => ({
    id: `ch-${index}`,
    title: `第 ${index + 1} 章`,
    level: index % 50 === 0 ? 1 : 2
  }))
  const longTree = buildOutlineFromFlat(longEntries)
  const longRows = flattenOutlineRows(longTree, new Set())
  const longHit = filterOutlineTree(longTree, '第 1000 章')
  check('outline long flat tree 1822 nodes', longRows.length === 1822 && longTree.length === 37, `${longRows.length}/${longTree.length}`)
  check('outline long filter narrows', flattenOutlineRows(longHit, new Set()).length === 2 && longHit.length === 1 && longHit[0].children[0]?.title === '第 1000 章', JSON.stringify(longHit.map((node) => [node.id, node.children.length])))
}

function makeOutlineFixture(): OutlineNode[] {
  return normalizeOutlineTree([
    {
      id: 'v1',
      title: '第一卷',
      children: [
        { id: 'c1', title: '第一章', children: [{ id: 's1', title: '第一节' }] },
        { id: 'c2', title: '第二章' }
      ]
    },
    { id: 'v2', title: '第二卷' }
  ])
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

function makePage(
  page: number,
  body: string[],
  options: { header?: string; source?: 'text' | 'ocr' | 'failed'; error?: string; formula?: boolean } = {}
): ReflowPageRecord {
  const lines: ReflowPageRecord['lines'] = []
  if (options.header) {
    lines.push({ text: options.header, x: 0.3, y: 0.02, width: 0.4, height: 0.018, size: 9 })
  }
  lines.push({
    text: String(page + 1),
    x: 0.48,
    y: 0.955,
    width: 0.04,
    height: 0.018,
    size: 9
  })
  body.forEach((text, index) => {
    const heading = /^第[0-9一二三四五六七八九十百千零〇两]+[章回篇卷部集]\s/.test(text)
    lines.push({
      text,
      x: heading ? 0.35 : 0.1,
      y: 0.16 + index * (heading ? 0.09 : 0.035),
      width: Math.min(0.8, text.length * 0.03),
      height: 0.026,
      size: heading ? 18 : 12,
      confidence: 0.98
    })
  })
  return {
    page,
    source: options.source ?? 'text',
    text: body.join('\n'),
    lines,
    images: options.formula
      ? [
          {
            id: `img-${page}`,
            page,
            role: 'formula' as const,
            x: 0.1,
            y: 0.5,
            width: 0.4,
            height: 0.12,
            widthPx: 640,
            heightPx: 200,
            file: `images/img-${page}.png`
          }
        ]
      : [],
    confidence: options.source === 'ocr' ? 0.92 : null,
    lowConfidence: false,
    error: options.error ?? null,
    engine: options.source === 'ocr' ? 'ppu-paddle-ocr' : 'pdf-text'
  }
}

function testReflowStructure() {
  const pages: ReflowPageRecord[] = []
  for (let page = 0; page < 8; page++) {
    const body =
      page === 2
        ? ['第一章 起点', '第一章的正文内容，用于验证章节识别。']
        : page === 3
          ? ['这是一段跨页的正文，']
          : page === 4
            ? ['它在下一页继续，并在这里结束。']
            : page === 6
              ? ['第二章 终章', '终章正文。']
              : [`第${page + 1}页正文内容，用于验证页眉页脚过滤。`]
    pages.push(
      makePage(page, body, {
        header: '静鱼测试页眉',
        source: page === 7 ? 'failed' : page === 5 ? 'ocr' : 'text',
        error: page === 7 ? '模拟识别失败' : undefined,
        formula: page === 5
      })
    )
  }
  const { chapters, stats } = recoverChapters(pages)
  const allBlocks = chapters.flatMap((chapter) => chapter.blocks)
  const allText = allBlocks.map((block) => block.text ?? '').join('\n')

  check('reflow removes repeated headers', !allText.includes('静鱼测试页眉'), allText.slice(0, 40))
  check(
    'reflow removes page numbers',
    !allBlocks.some((block) => /^\d{1,2}$/.test((block.text ?? '').trim())),
    ''
  )
  check('reflow filters margins', stats.filteredMargins >= 14, String(stats.filteredMargins))
  check('reflow detects chapters', chapters.length >= 3, chapters.map((c) => c.title).join(' | '))
  check(
    'reflow chapter titles',
    chapters.some((c) => c.title.includes('第一章')) && chapters.some((c) => c.title.includes('第二章')),
    chapters.map((c) => c.title).join(' | ')
  )
  check(
    'reflow merges cross-page paragraph',
    allText.includes('这是一段跨页的正文，它在下一页继续，并在这里结束。'),
    allText.slice(0, 120)
  )
  check(
    'reflow keeps formula image block',
    allBlocks.some((block) => block.type === 'formula' && block.imageId === 'img-5'),
    JSON.stringify(allBlocks.filter((b) => b.type === 'formula'))
  )
  const missing = allBlocks.find((block) => block.type === 'missing' && block.page === 7)
  check('reflow keeps failed page as missing block', !!missing && /模拟识别失败/.test(missing.reason ?? ''), JSON.stringify(missing))

  const flat = chapters.map((chapter) => ({ index: chapter.index, blocks: chapter.blocks }))
  const mapped = pageToChapterOffset(flat, 4)
  const targetChapter = chapters.find((chapter) =>
    chapter.blocks.some((block) => block.page === 3 && block.type === 'paragraph')
  )
  check(
    'reflow maps page to chapter offset',
    !!targetChapter && mapped.chapterIndex === targetChapter.index && mapped.charOffset > 0,
    JSON.stringify(mapped) +
      ' / ' +
      chapters.map((c) => c.index + ':' + c.blocks.map((b) => b.page).join(',')).join(' | ')
  )
  const chapter = chapters[mapped.chapterIndex]
  const anchor = chapterOffsetToAnchor(chapter.blocks, mapped.charOffset)
  check('reflow maps offset back to nearby page', anchor.page === 3, JSON.stringify(anchor))

  const empty = recoverChapters([makePage(9, [], { source: 'failed', error: '空页' })])
  check(
    'reflow never silently drops empty page',
    empty.chapters.some((c) => c.blocks.some((b) => b.type === 'missing' && b.page === 9)),
    ''
  )
}

function testReflowLocalRetry() {
  console.log('REFLOW LOCAL RETRY')
  check('normalize retry pages dedupes and sorts', JSON.stringify(normalizeRetryPages([3, 1, 3], 0, 4)) === '[1,3]')
  check('normalize empty selection returns null', normalizeRetryPages([], 0, 4) === null)
  check('normalize absent selection returns null', normalizeRetryPages(undefined, 0, 4) === null)
  let outOfRange = false
  try {
    normalizeRetryPages([5], 0, 4)
  } catch {
    outOfRange = true
  }
  check('normalize rejects out-of-range page', outOfRange)

  const failedPage = (page: number): ReflowPageRecord =>
    makePage(page, [], { source: 'failed', error: `第${page + 1}页失败` })
  const initial = [
    makePage(0, ['开场内容第一页正文。']),
    failedPage(1),
    makePage(2, ['第二页之后的正文内容。']),
    failedPage(3),
    makePage(4, ['结尾正文内容。'])
  ]
  const targets = resolveRetryTargets(initial, 0, 4)
  check('resolve auto selects failed pages', JSON.stringify(targets) === '[1,3]', JSON.stringify(targets))
  const requested = resolveRetryTargets(initial, 0, 4, [2, 1])
  check('resolve honors explicit pages', JSON.stringify(requested) === '[1,2]', JSON.stringify(requested))
  let noFailed = false
  try {
    resolveRetryTargets(initial.filter((page) => page.page !== 1 && page.page !== 3), 0, 4)
  } catch {
    noFailed = true
  }
  check('resolve rejects when no failed pages', noFailed)

  const ordered = collectRangePages([initial[2], initial[0], initial[4], initial[1], initial[3]], 0, 4)
  check('collect range pages sorts by page', ordered.map((page) => page.page).join(',') === '0,1,2,3,4')
  let missingPageError = false
  try {
    collectRangePages(initial.filter((page) => page.page !== 2), 0, 4)
  } catch {
    missingPageError = true
  }
  check('collect range pages rejects incomplete range', missingPageError)

  check(
    'remaining retry pages resumes after processed count',
    JSON.stringify(remainingRetryPages([1, 3, 6], 1)) === '[3,6]',
    JSON.stringify(remainingRetryPages([1, 3, 6], 1))
  )
  check('remaining retry pages clamps processed', remainingRetryPages([1, 3], 9).length === 0)
  check('publish only when every target succeeds', shouldPublishRetry([1], 0) && !shouldPublishRetry([1], 1) && !shouldPublishRetry([], 0))

  const replaced = initial.map((page) =>
    page.page === 1 ? makePage(1, ['第一页恢复后的正文内容。']) : page
  )
  const { chapters } = recoverChapters(collectRangePages(replaced, 0, 4))
  const blocks = chapters.flatMap((chapter) => chapter.blocks)
  const textOrder = blocks.map((block) => block.text ?? '').join('|')
  const openIndex = textOrder.indexOf('开场内容第一页正文。')
  const restoredIndex = textOrder.indexOf('第一页恢复后的正文内容。')
  const secondIndex = textOrder.indexOf('第二页之后的正文内容。')
  const tailIndex = textOrder.indexOf('结尾正文内容。')
  check(
    'restored page appears between neighbors',
    openIndex >= 0 && openIndex < restoredIndex && restoredIndex < secondIndex && secondIndex < tailIndex,
    textOrder
  )
  check(
    'restored page removes its missing block',
    !blocks.some((block) => block.type === 'missing' && block.page === 1),
    JSON.stringify(blocks.filter((block) => block.type === 'missing'))
  )
  check(
    'non-target failed page remains missing',
    blocks.some((block) => block.type === 'missing' && block.page === 3),
    JSON.stringify(blocks.filter((block) => block.type === 'missing'))
  )
  check(
    'non-target pages keep original text',
    blocks.some((block) => (block.text ?? '').includes('开场内容第一页正文。')) &&
      blocks.some((block) => (block.text ?? '').includes('第二页之后的正文内容。')) &&
      blocks.some((block) => (block.text ?? '').includes('结尾正文内容。')),
    textOrder
  )
}

async function testReflowLayoutFixes() {
  console.log('REFLOW LAYOUT FIXES')
  check(
    'normalize spaced digits and CJK',
    normalizeReflowText('194 8年 4 月2 6 日') === '1948年4月26日' &&
      normalizeReflowText('Chapter 12 The Road') === 'Chapter 12 The Road',
    normalizeReflowText('194 8年 4 月2 6 日')
  )
  const line = (
    text: string,
    x: number,
    y: number,
    width: number,
    size = 12
  ): ReflowPageRecord['lines'][number] => ({ text, x, y, width, height: 0.026, size, confidence: 0.98 })
  const pageOf = (
    page: number,
    lines: ReflowPageRecord['lines']
  ): ReflowPageRecord => ({
    page,
    source: 'text',
    text: lines.map((item) => item.text).join('\n'),
    lines,
    images: [],
    confidence: null,
    lowConfidence: false,
    error: null,
    engine: 'pdf-text'
  })
  const marginPages: ReflowPageRecord[] = []
  for (let page = 0; page < 6; page++) {
    marginPages.push(
      pageOf(page, [
        line(`毛泽东书信、言论选 ${2 + page} 6`, 0.3, 0.03, 0.4, 9),
        line(`第 3 卷 第 ${12 + page} 页`, 0.3, 0.045, 0.4, 9),
        line(`第${page + 1}章 正文`, 0.3, 0.15, 0.3, 18),
        line('这是正文内容，用来验证页眉和页码不会混入章节正文。', 0.1, 0.2, 0.8),
        line(`2 ${page + 1}`, 0.47, 0.955, 0.06, 9)
      ])
    )
  }
  const marginResult = recoverChapters(marginPages)
  const marginText = marginResult.chapters
    .flatMap((chapter) => chapter.blocks)
    .map((block) => block.text ?? '')
    .join('\n')
  check(
    'reflow drops spaced page numbers and running headers',
    !/毛泽东书信/.test(marginText) && !/第 3 卷/.test(marginText) && !/\n?2 \d\n?/.test(marginText),
    marginText.slice(0, 120)
  )

  const headingPages = [
    pageOf(0, [
      line('第一章 起点', 0.35, 0.12, 0.3, 18),
      line('紧接着标题的正文行没有缩进，不能被标题吞并。', 0.1, 0.18, 0.8),
      line('这是一段普通的正文内容用于验证不应成为标题', 0.1, 0.22, 0.8),
      line('2．这是编号条目，不应识别为居中小标题', 0.42, 0.26, 0.32),
      line('后续正文继续说明问题。', 0.1, 0.3, 0.8)
    ])
  ]
  const headingResult = recoverChapters(headingPages)
  const headingBlocks = headingResult.chapters.flatMap((chapter) => chapter.blocks)
  check(
    'heading does not swallow following body',
    headingBlocks[0]?.type === 'heading' &&
      headingBlocks[0]?.text === '第一章 起点' &&
      headingBlocks[1]?.type === 'paragraph' &&
      headingBlocks[1]?.text?.startsWith('紧接着标题'),
    JSON.stringify(headingBlocks.map((block) => [block.type, block.text?.slice(0, 16)]))
  )
  check(
    'full-width and numbered lines are not headings',
    headingBlocks.filter((block) => block.type === 'heading').length === 1,
    JSON.stringify(headingBlocks.map((block) => [block.type, block.text?.slice(0, 12)]))
  )

  const tocPages = [
    pageOf(0, [
      line('目录', 0.45, 0.06, 0.1, 20),
      line('第一章 起点 ...... 3', 0.1, 0.12, 0.7),
      line('第二章 终章 ...... 5', 0.1, 0.16, 0.7),
      line('附录：资料 …… 7', 0.1, 0.2, 0.7),
      line('后记 ........ 9', 0.1, 0.24, 0.7)
    ]),
    pageOf(1, [
      line('第一章 起点', 0.35, 0.12, 0.3, 18),
      line('第一章的正文。', 0.1, 0.2, 0.6)
    ]),
    pageOf(2, [
      line('第二章 终章', 0.35, 0.12, 0.3, 18),
      line('第二章的正文。', 0.1, 0.2, 0.6)
    ])
  ]
  const tocResult = recoverChapters(tocPages)
  const tocText = tocResult.chapters
    .flatMap((chapter) => chapter.blocks)
    .map((block) => block.text ?? '')
    .join('\n')
  check('toc page is excluded from body', !/附录|后记|第一章 起点 \.\./.test(tocText), tocText.slice(0, 80))
  check(
    'toc page count reported',
    tocResult.stats.tocPages === 1 && tocResult.chapters.length === 2,
    `${tocResult.stats.tocPages}/${tocResult.chapters.length}`
  )

  const outlinePages = [
    pageOf(0, [line('开场文字，没有显式章节标题。', 0.1, 0.2, 0.7)]),
    pageOf(1, [line('第一段内容继续讲述故事。', 0.1, 0.2, 0.7)]),
    pageOf(2, [line('第二部分的开始，同样没有标题样式。', 0.1, 0.2, 0.7)]),
    pageOf(3, [line('第二部分后续内容。', 0.1, 0.2, 0.7)])
  ]
  const outlineResult = recoverChapters(outlinePages, [
    { title: '前言', page: 0, level: 0 },
    { title: '第二章 远行', page: 2, level: 1 }
  ])
  const columnPages = [
    pageOf(0, [
      line('第一章 两栏', 0.35, 0.08, 0.3, 18),
      line('右栏第一行，内容三。', 0.55, 0.2, 0.35),
      line('左栏第一行，内容一。', 0.08, 0.2, 0.35),
      line('左栏第二行，内容二。', 0.08, 0.24, 0.35),
      line('右栏第二行，内容四。', 0.55, 0.24, 0.35)
    ])
  ]
  const columnResult = recoverChapters(columnPages)
  const columnBlocks = columnResult.chapters.flatMap((chapter) => chapter.blocks)
  const columnText = columnBlocks.map((block) => block.text ?? '').join('|')
  check(
    'two column reading order',
    columnText.indexOf('左栏第一行') < columnText.indexOf('右栏第一行') &&
      columnText.indexOf('左栏第二行') < columnText.indexOf('右栏第一行') &&
      columnBlocks.filter((block) => block.type === 'paragraph').length === 2,
    columnText
  )

  const edgeColumnPages = [
    pageOf(0, [
      line('Left column line one describes the trail.', 0.082, 0.105, 0.312),
      line('Right column line one follows the ridge.', 0.588, 0.105, 0.313),
      line('Left column line two names the old gate.', 0.082, 0.135, 0.322),
      line('Right column line two crosses the stream.', 0.588, 0.135, 0.333),
      line('Left column line three mentions the spring.', 0.082, 0.165, 0.339),
      line('Right column line three reaches the village.', 0.588, 0.165, 0.344)
    ])
  ]
  const edgeColumnBlocks = recoverChapters(edgeColumnPages)
    .chapters.flatMap((chapter) => chapter.blocks)
    .filter((block) => block.type === 'paragraph')
  const edgeColumnText = edgeColumnBlocks.map((block) => block.text ?? '')
  check(
    'column split boundary keeps all left lines before right',
    edgeColumnBlocks.length === 2 &&
      edgeColumnText[0].includes('Left column line three') &&
      edgeColumnText[1].startsWith('Right column line one'),
    edgeColumnText.map((text) => text.slice(0, 24)).join(' || ')
  )

  const periodPages = [
    pageOf(0, [line('First page ends with an English period.', 0.1, 0.2, 0.7)]),
    pageOf(1, [line('Second page starts a new paragraph.', 0.1, 0.2, 0.7)])
  ]
  const periodBlocks = recoverChapters(periodPages)
    .chapters.flatMap((chapter) => chapter.blocks)
    .filter((block) => block.type === 'paragraph')
  check(
    'english period prevents cross-page paragraph merge',
    periodBlocks.length === 2 &&
      periodBlocks[0].page === 0 &&
      periodBlocks[1].page === 1,
    periodBlocks.map((block) => `${block.page}:${(block.text ?? '').slice(0, 16)}`).join(' | ')
  )

  check(
    'outline anchors split chapters',
    outlineResult.chapters.length === 2 &&
      outlineResult.chapters[0].title === '前言' &&
      outlineResult.chapters[1].title === '第二章 远行' &&
      outlineResult.chapters[1].startPage === 2,
    outlineResult.chapters.map((chapter) => `${chapter.title}@${chapter.startPage}`).join(' | ')
  )
  check(
    'outline levels preserved',
    outlineResult.chapters.map((chapter) => chapter.level).join(',') === '1,2',
    outlineResult.chapters.map((chapter) => chapter.level).join(',')
  )

  const artifactDir = fs.mkdtempSync('/tmp/jingyu-artifact-')
  try {
    await writeArtifact({
      bookId: 'selftest',
      version: 'v1',
      dir: artifactDir,
      title: '层级测试',
      author: null,
      pages: [],
      images: [],
      rangeStart: 0,
      rangeEnd: 2,
      sourceSize: 1,
      sourceMtime: 1,
      stats: { pages: 3, chapters: 3, chars: 12, ocrPages: 0, textPages: 3, failedPages: 0, lowConfPages: 0 },
      engine: 'selftest',
      chapters: [
        {
          index: 0,
          title: '第一卷 山',
          level: 1,
          startPage: 0,
          endPage: 0,
          chars: 4,
          blocks: [
            { type: 'heading', text: '第一卷 山', level: 1, page: 0 },
            { type: 'heading', text: '第一章 入山', level: 2, page: 0 },
            { type: 'heading', text: '第一节 清晨', level: 3, page: 0 },
            { type: 'paragraph', text: '正文一。', page: 0 }
          ]
        },
        {
          index: 1,
          title: '第二章 出山',
          level: 2,
          startPage: 1,
          endPage: 1,
          chars: 4,
          blocks: [
            { type: 'heading', text: '第二章 出山', level: 1, page: 1 },
            { type: 'paragraph', text: '正文二。', page: 1 }
          ]
        },
        {
          index: 2,
          title: '第二卷 海',
          level: 1,
          startPage: 2,
          endPage: 2,
          chars: 4,
          blocks: [
            { type: 'heading', text: '第二卷 海', level: 1, page: 2 },
            { type: 'heading', text: '第一节 归海', level: 2, page: 2 },
            { type: 'paragraph', text: '正文三。', page: 2 }
          ]
        }
      ]
    })
    const artifactEpub = fs.readFileSync(`${artifactDir}/book.epub`)
    const parsedArtifact = await parseEpub(artifactEpub, 'fallback')
    check(
      'epub nested toc titles',
      parsedArtifact.toc.map((entry) => entry.title).join('|') ===
        '第一卷 山|第一章 入山|第一节 清晨|第二章 出山|第二卷 海|第一节 归海',
      parsedArtifact.toc.map((entry) => entry.title).join('|')
    )
    check(
      'epub nested toc levels',
      parsedArtifact.toc.map((entry) => entry.level).join(',') === '0,1,2,1,0,1',
      parsedArtifact.toc.map((entry) => entry.level).join(',')
    )
  } finally {
    fs.rmSync(artifactDir, { recursive: true, force: true })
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

  testOutline()
  testMobiSamples()
  testReflowStructure()
  testReflowLocalRetry()
  await testReflowLayoutFixes()

  console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURES`)
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})