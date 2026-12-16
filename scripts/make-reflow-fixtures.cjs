/* 生成 PDF 重排回归样本集（确定性、无版权内容）。
 * 用法：node scripts/make-reflow-fixtures.cjs [输出目录]
 * 仅使用标准 Type1 字体与基础绘图指令；扫描页由本地画布渲染为 JPEG 后嵌入 PDF。
 */
const fs = require('fs')
const path = require('path')
const zlib = require('zlib')

const FIXTURE_VERSION = 'reflow-fixtures-v1'
const PAGE_WIDTH = 612
const PAGE_HEIGHT = 792

function escPdf(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)')
}

function text(x, y, size, value) {
  return `BT /F1 ${size} Tf ${x} ${y} Td (${escPdf(value)}) Tj ET`
}

function paragraph(x, y, lines, size = 11, leading = 16) {
  return lines.map((line, index) => text(x, y - index * leading, size, line)).join('\n')
}

function circle(cx, cy, r) {
  const k = 0.5523 * r
  return [
    `${cx + r} ${cy} m`,
    `${cx + r} ${cy + k} ${cx + k} ${cy + r} ${cx} ${cy + r} c`,
    `${cx - k} ${cy + r} ${cx - r} ${cy + k} ${cx - r} ${cy} c`,
    `${cx - r} ${cy - k} ${cx - k} ${cy - r} ${cx} ${cy - r} c`,
    `${cx + k} ${cy - r} ${cx + r} ${cy - k} ${cx + r} ${cy} c`,
    'f'
  ].join(' ')
}

/** 带方向标记的矢量插图：左上角红色块，右下角蓝色块，其余为灰绿柱状图。 */
function markerFigure(baseX, baseY) {
  const parts = []
  parts.push('q 0.12 0.35 0.75 rg')
  parts.push(`${baseX + 10} ${baseY + 20} 60 110 re f`)
  parts.push(`${baseX + 90} ${baseY + 45} 60 85 re f`)
  parts.push(`${baseX + 170} ${baseY + 15} 60 115 re f`)
  parts.push('Q')
  parts.push('q 0.92 0.55 0.12 rg')
  parts.push(circle(baseX + 125, baseY + 150, 36))
  parts.push('Q')
  parts.push('q 0.9 0.08 0.08 rg')
  parts.push(`${baseX + 12} ${baseY + 170} 64 34 re f`)
  parts.push('Q')
  parts.push('q 0.1 0.1 0.1 RG 2 w')
  parts.push(`${baseX} ${baseY} m ${baseX + 250} ${baseY} l S`)
  parts.push(`${baseX} ${baseY} m ${baseX} ${baseY + 220} l S`)
  parts.push(`${baseX} ${baseY + 220} m ${baseX + 250} ${baseY + 220} l S`)
  parts.push(`${baseX + 250} ${baseY} m ${baseX + 250} ${baseY + 220} l S`)
  parts.push(`${baseX} ${baseY + 120} m ${baseX + 250} ${baseY + 120} l S`)
  parts.push('Q')
  parts.push('q 0.1 0.5 0.2 rg')
  parts.push(`${baseX + 25} ${baseY + 80} 200 10 re f`)
  parts.push(`${baseX + 25} ${baseY + 55} 150 10 re f`)
  parts.push(`${baseX + 25} ${baseY + 30} 180 10 re f`)
  parts.push('Q')
  return parts.join('\n')
}

function scaledMarkerFigure(baseX, baseY, scale) {
  return `q ${scale} 0 0 ${scale} ${baseX} ${baseY} cm\n${markerFigure(0, 0)}\nQ`
}

function tableFigure(x, y, rows, cols, cellW, cellH, startRow = 1) {
  const parts = []
  parts.push('q 0.8 0.8 0.85 RG 0.8 w')
  for (let r = 0; r <= rows; r++) {
    parts.push(`${x} ${y + r * cellH} m ${x + cols * cellW} ${y + r * cellH} l S`)
  }
  for (let c = 0; c <= cols; c++) {
    parts.push(`${x + c * cellW} ${y} m ${x + c * cellW} ${y + rows * cellH} l S`)
  }
  parts.push('Q')
  const labels = []
  let counter = (startRow - 1) * cols + 1
  parts.push('q 0.55 0.55 0.6 RG 0.6 w')
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      parts.push(`${x + c * cellW + 2} ${y + r * cellH + 2} ${cellW - 4} ${cellH - 4} re S`)
      labels.push(
        text(
          x + c * cellW + 8,
          y + (rows - r) * cellH - cellH + 12,
          9,
          `R${startRow + r}C${c + 1}=${counter++}`
        )
      )
    }
  }
  parts.push('Q')
  return { draw: parts.join('\n') + '\n' + labels.join('\n'), lastRow: startRow + rows - 1 }
}

function buildPdf(options) {
  const { pages = [], outlines = [] } = options
  const objects = []
  const push = (body) => {
    objects.push(body)
    return objects.length
  }
  const allocate = () => push(null)
  const fontId = push(
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'
  )

  const pageIds = []
  for (const page of pages) {
    const xObjects = []
    for (let i = 0; i < (page.images || []).length; i++) {
      const image = page.images[i]
      const name = image.name || `Im${i + 1}`
      const filter = image.filter || 'DCTDecode'
      const dict = `<< /Type /XObject /Subtype /Image /Width ${image.width} /Height ${image.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /${filter} /Length ${image.data.length} >>`
      const id = push({
        binary: Buffer.concat([
          Buffer.from(`${dict}\nstream\n`, 'latin1'),
          image.data,
          Buffer.from('\nendstream', 'latin1')
        ])
      })
      xObjects.push({ name, id })
    }
    let contentId
    if (page.brokenContent) {
      const raw = Buffer.from(page.brokenContent, 'latin1')
      contentId = push(
        `<< /Length ${raw.length} /Filter /FlateDecode >>\nstream\n${page.brokenContent}\nendstream`
      )
    } else {
      const content = page.content || ''
      contentId = push(
        `<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}\nendstream`
      )
    }
    const resourceParts = [`/Font << /F1 ${fontId} 0 R >>`]
    if (xObjects.length > 0) {
      resourceParts.push(
        `/XObject << ${xObjects.map((item) => `/${item.name} ${item.id} 0 R`).join(' ')} >>`
      )
    }
    const extras = [
      `/MediaBox [0 0 ${page.width || PAGE_WIDTH} ${page.height || PAGE_HEIGHT}]`,
      page.rotate ? `/Rotate ${page.rotate}` : '',
      page.crop ? `/CropBox [${page.crop.join(' ')}]` : ''
    ]
      .filter(Boolean)
      .join(' ')
    const pageId = push(
      `<< /Type /Page /Parent @PAGES@ /Resources << ${resourceParts.join(' ')} >> ${extras} /Contents ${contentId} 0 R >>`
    )
    pageIds.push(pageId)
  }

  let outlineRootId = null
  if (outlines.length > 0) {
    outlineRootId = allocate()
    let totalCount = 0
    const buildLevel = (nodes, parentId) => {
      const entries = nodes.map((node) => {
        const id = allocate()
        totalCount++
        return { id, node }
      })
      let firstId = null
      let lastId = null
      for (let i = 0; i < entries.length; i++) {
        const { id, node } = entries[i]
        const prev = entries[i - 1]?.id
        const next = entries[i + 1]?.id
        let childFirst = null
        let childLast = null
        let childCount = 0
        if (Array.isArray(node.items) && node.items.length > 0) {
          const before = totalCount
          const built = buildLevel(node.items, id)
          childFirst = built.firstId
          childLast = built.lastId
          childCount = totalCount - before
        }
        const parts = [
          `/Title (${escPdf(node.title)})`,
          `/Parent ${parentId} 0 R`
        ]
        if (prev) parts.push(`/Prev ${prev} 0 R`)
        if (next) parts.push(`/Next ${next} 0 R`)
        if (childFirst) {
          parts.push(`/First ${childFirst} 0 R`)
          parts.push(`/Last ${childLast} 0 R`)
          parts.push(`/Count ${childCount}`)
        }
        if (Number.isInteger(node.page) && pageIds[node.page]) {
          parts.push(`/Dest [${pageIds[node.page]} 0 R /Fit]`)
        }
        objects[id - 1] = `<< ${parts.join(' ')} >>`
        if (!firstId) firstId = id
        lastId = id
      }
      return { firstId, lastId }
    }
    const built = buildLevel(outlines, outlineRootId)
    objects[outlineRootId - 1] = `<< /Type /Outlines /First ${built.firstId} 0 R /Last ${built.lastId} 0 R /Count ${totalCount} >>`
  }

  const pagesId = push(
    `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`
  )
  for (let i = 0; i < objects.length; i++) {
    if (typeof objects[i] === 'string' && objects[i].includes('@PAGES@')) {
      objects[i] = objects[i].replace('@PAGES@', `${pagesId} 0 R`)
    }
  }
  const catalogExtras = outlineRootId ? ` /Outlines ${outlineRootId} 0 R` : ''
  const catalogId = push(`<< /Type /Catalog /Pages ${pagesId} 0 R${catalogExtras} >>`)

  const chunks = [Buffer.from('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n', 'latin1')]
  const offsets = [0]
  let size = chunks[0].length
  for (let i = 0; i < objects.length; i++) {
    offsets.push(size)
    const body = objects[i]
    const buffer =
      typeof body === 'string'
        ? Buffer.from(`${i + 1} 0 obj\n${body}\nendobj\n`, 'latin1')
        : Buffer.concat([
            Buffer.from(`${i + 1} 0 obj\n`, 'latin1'),
            body.binary,
            Buffer.from('\nendobj\n', 'latin1')
          ])
    chunks.push(buffer)
    size += buffer.length
  }
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (let i = 1; i <= objects.length; i++) {
    xref += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`
  }
  chunks.push(Buffer.from(xref, 'latin1'))
  chunks.push(
    Buffer.from(
      `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${size}\n%%EOF\n`,
      'latin1'
    )
  )
  return Buffer.concat(chunks)
}

function jpegBytes(buffer) {
  return buffer
}

function scannedPageJpeg(lines) {
  const { createCanvas } = require('@napi-rs/canvas')
  const width = 1024
  const height = 1325
  const canvas = createCanvas(width, height)
  const ctx = canvas.getContext('2d')
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, width, height)
  ctx.fillStyle = '#111111'
  ctx.textBaseline = 'middle'
  let y = 190
  lines.forEach((line, index) => {
    const size = index === 0 ? 62 : 56
    ctx.font = `bold ${size}px "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif`
    ctx.fillText(line, 92, y)
    y += index === 0 ? 150 : 130
  })
  return jpegBytes(canvas.toBuffer('image/jpeg', 92))
}

function bitmapJpeg() {
  const { createCanvas } = require('@napi-rs/canvas')
  const width = 240
  const height = 160
  const canvas = createCanvas(width, height)
  const ctx = canvas.getContext('2d')
  ctx.fillStyle = '#e9f2ff'
  ctx.fillRect(0, 0, width, height)
  ctx.fillStyle = '#1f5fbf'
  ctx.fillRect(16, 20, 100, 70)
  ctx.fillStyle = '#e08a1e'
  ctx.fillRect(130, 70, 90, 68)
  ctx.fillStyle = '#2e8b57'
  ctx.fillRect(40, 110, 200, 24)
  return jpegBytes(canvas.toBuffer('image/jpeg', 90))
}

function createFixtures(outDir) {
  fs.mkdirSync(outDir, { recursive: true })
  const files = {}

  // 1. 纯文本 + 多级目录 + 多栏阅读顺序
  {
    const page0 = paragraph(72, 720, [
      'The valley wakes slowly under a thin layer of mist.',
      'A narrow path climbs between pine trees and wet stones.',
      'Every turn of the old road is familiar to the traveler.',
      'He stops on the terrace and looks toward the sea of clouds.'
    ])
    const leftLines = [
      'Left column line one describes the trail.',
      'Left column line two names the old gate.',
      'Left column line three mentions the spring.'
    ].map((line, index) => text(50, 700 - index * 24, 11, line))
    const rightLines = [
      'Right column line one follows the ridge.',
      'Right column line two crosses the stream.',
      'Right column line three reaches the village.'
    ].map((line, index) => text(360, 700 - index * 24, 11, line))
    const page1 = [...leftLines, ...rightLines].join('\n')
    const page2 = paragraph(72, 700, [
      'The stream runs beside the path with a steady sound.',
      'Wind moves the grass on both sides of the road.',
      'At dusk the village lights appear one by one.',
      'The traveler rests before the final short climb.'
    ])
    const buffer = buildPdf({
      pages: [
        { content: page0 },
        { content: page1 },
        { content: page2 }
      ],
      outlines: [
        {
          title: 'Volume One Mountain',
          page: 0,
          items: [
            { title: 'Chapter One Morning Mist', page: 1 },
            { title: 'Chapter Two Stream', page: 2 }
          ]
        }
      ]
    })
    const file = path.join(outDir, '01-text-structure.pdf')
    fs.writeFileSync(file, buffer)
    files['text-structure'] = {
      id: 'text-structure',
      name: '纯文本 / 多级目录 / 多栏阅读顺序',
      file: '01-text-structure.pdf',
      pages: 3,
      expect: {
        chapters: 3,
        chapterTitles: ['Volume One Mountain', 'Chapter One Morning Mist', 'Chapter Two Stream'],
        chapterLevels: [1, 2, 2],
        columnOrder: [
          'Left column line one',
          'Left column line two',
          'Left column line three',
          'Right column line one',
          'Right column line two',
          'Right column line three'
        ]
      }
    }
  }

  // 2. 扫描页（无文本层），已知文本用于 OCR CER 与关键词回归
  {
    const page0Lines = [
      '静鱼扫描识别测试',
      '第一页 山谷清晨',
      '雾气沿着山坡缓慢移动',
      '他沿着旧路继续向前',
      '把沿途看见的溪流记在心里'
    ]
    const page1Lines = [
      '第二页 旧信',
      '文字识别准确率回归样本',
      '窗外的风吹动窗帘的一角',
      '旧日的句子重新有了温度'
    ]
    const image0 = scannedPageJpeg(page0Lines)
    const image1 = scannedPageJpeg(page1Lines)
    const buffer = buildPdf({
      pages: [
        {
          content: 'q 612 0 0 792 0 0 cm /Im1 Do Q',
          images: [{ name: 'Im1', data: image0, width: 1024, height: 1325, filter: 'DCTDecode' }]
        },
        {
          content: 'q 612 0 0 792 0 0 cm /Im1 Do Q',
          images: [{ name: 'Im1', data: image1, width: 1024, height: 1325, filter: 'DCTDecode' }]
        }
      ]
    })
    const file = path.join(outDir, '02-scanned-ocr.pdf')
    fs.writeFileSync(file, buffer)
    files['scanned-ocr'] = {
      id: 'scanned-ocr',
      name: '扫描页 OCR 精度',
      file: '02-scanned-ocr.pdf',
      pages: 2,
      expect: {
        ocrPages: 2,
        expectedText: [...page0Lines, ...page1Lines].join(''),
        keywords: ['山谷清晨', '溪流', '旧信', '文字识别', '温度'],
        cerMax: 0.25
      }
    }
  }

  // 3. 公式行 + 复杂表格（含跨页表格）
  {
    const page0 = [
      paragraph(72, 720, [
        'Formula and table benchmark page.',
        'The following lines contain inline expressions that must stay as images.'
      ]),
      text(72, 620, 13, 'x = (a + b) / c - d * e = 42'),
      text(72, 585, 13, 'y = 3 * 7 + 2 = 23'),
      paragraph(72, 520, [
        'Text below the formulas continues in normal paragraphs.',
        'Formula lines should not appear twice in the reflow body.'
      ])
    ].join('\n')
    const table1 = tableFigure(72, 420, 8, 4, 110, 32, 1)
    const page1 = [
      paragraph(72, 750, ['Cross page table part one.']),
      table1.draw,
      text(72, 392, 10, 'Table caption part one for rasterization checks.')
    ].join('\n')
    const table2 = tableFigure(72, 420, 8, 4, 110, 32, 9)
    const page2 = [
      paragraph(72, 750, ['Cross page table part two.']),
      table2.draw,
      text(72, 392, 10, 'Table caption part two for rasterization checks.')
    ].join('\n')
    const buffer = buildPdf({
      pages: [
        { content: page0 },
        { content: page1 },
        { content: page2 }
      ]
    })
    const file = path.join(outDir, '03-formula-table.pdf')
    fs.writeFileSync(file, buffer)
    files['formula-table'] = {
      id: 'formula-table',
      name: '公式行 / 复杂表格 / 跨页表格',
      file: '03-formula-table.pdf',
      pages: 3,
      expect: {
        formulaPages: [0],
        tablePages: [1, 2],
        forbiddenBody: ['= 42', '= 23', 'R1C1', 'R9C1'],
        minTableBBoxWidth: 0.7,
        minTableBBoxHeight: 0.3
      }
    }
  }

  // 4. 矢量插图 / 混合位图 + 矢量 / 图内标注
  {
    const page0 = [
      paragraph(72, 730, ['Vector illustration with an annotation inside the chart.']),
      markerFigure(170, 360),
      text(220, 430, 10, 'Inside Chart Label'),
      paragraph(72, 270, [
        'The caption below the figure remains in the body text.',
        'The label inside the chart must not be duplicated.'
      ])
    ].join('\n')
    const page1Content = [
      paragraph(72, 730, ['Mixed bitmap and vector illustration page.']),
      markerFigure(170, 380),
      text(220, 450, 10, 'Mixed Chart Label'),
      'q 180 0 0 120 360 540 cm /Im1 Do Q',
      paragraph(72, 260, ['A bitmap and vector shapes coexist on this page.'])
    ].join('\n')
    const buffer = buildPdf({
      pages: [
        { content: page0 },
        {
          content: page1Content,
          images: [{ name: 'Im1', data: bitmapJpeg(), width: 240, height: 160, filter: 'DCTDecode' }]
        }
      ]
    })
    const file = path.join(outDir, '04-visuals.pdf')
    fs.writeFileSync(file, buffer)
    files.visuals = {
      id: 'visuals',
      name: '矢量插图 / 混合位图 / 图内标注',
      file: '04-visuals.pdf',
      pages: 2,
      expect: {
        vectorPage: 0,
        mixedPage: 1,
        forbiddenBody: ['Inside Chart Label', 'Mixed Chart Label'],
        requireJpeg: true,
        requirePng: true
      }
    }
  }

  // 5. 页眉页脚 / 页码噪声 / 空白与近空白页
  {
    const header = 'Regression Running Header'
    const bodyLines = [
      [
        'First margin fixture page keeps its body paragraph.',
        'A repeated running header and page number sit in margins.',
        'Those margin lines must be removed from reflow text.'
      ],
      [
        'Second margin fixture page continues the same structure.',
        'The page number changes but still belongs to the margin.',
        'Body text remains stable across the three fixture pages.'
      ],
      [
        'Third margin fixture page carries another paragraph.',
        'Repeated headers should be filtered even without a page number.',
        'The reading order stays clean after margin removal.'
      ]
    ]
    const pages = bodyLines.map((lines, index) => ({
      content: [
        text(72, 768, 10, header),
        paragraph(72, 700, lines),
        text(72, 28, 10, `Page ${index + 1}`)
      ].join('\n')
    }))
    pages.push({ content: '' })
    pages.push({
      content: paragraph(72, 420, [
        'Near blank page keeps one short paragraph for verification.'
      ])
    })
    const buffer = buildPdf({ pages })
    const file = path.join(outDir, '05-margins-blank.pdf')
    fs.writeFileSync(file, buffer)
    files['margins-blank'] = {
      id: 'margins-blank',
      name: '页眉页脚噪声 / 空白页 / 近空白页',
      file: '05-margins-blank.pdf',
      pages: 5,
      expect: {
        header,
        forbiddenBody: ['Regression Running Header', 'Page 1', 'Page 2', 'Page 3'],
        nearBlankPage: 4,
        nearBlankText: 'Near blank page keeps one short paragraph',
        blankPage: 3,
        bodyPhrases: [
          'First margin fixture page',
          'Second margin fixture page',
          'Third margin fixture page'
        ]
      }
    }
  }

  // 6. 旋转（90/180/270）/ CropBox / 不同页面尺寸
  {
    const rotatePage = (rotate) => ({
      content: [
        paragraph(72, 700, [`Rotation fixture with Rotate ${rotate}.`]),
        markerFigure(170, 260)
      ].join('\n'),
      width: 612,
      height: 792,
      rotate
    })
    const crop = [60, 60, 532, 732]
    const cropContent = [
      paragraph(80, 700, ['CropBox fixture page keeps content inside the crop.']),
      markerFigure(180, 360),
      // 该洋红色块位于 CropBox 之外，正确渲染时不应出现在裁剪图中
      'q 1 0 1 rg 180 740 80 12 re f Q'
    ].join('\n')
    const smallContent = [
      paragraph(60, 630, ['Small portrait page fixture.']),
      markerFigure(110, 220)
    ].join('\n')
    const wideContent = [
      paragraph(80, 360, ['Wide landscape page fixture with a chart.']),
      markerFigure(300, 80)
    ].join('\n')
    const buffer = buildPdf({
      pages: [
        rotatePage(90),
        rotatePage(180),
        rotatePage(270),
        { content: cropContent, width: 612, height: 792, crop },
        { content: smallContent, width: 500, height: 700 },
        { content: wideContent, width: 900, height: 400 }
      ]
    })
    const file = path.join(outDir, '06-rotate-crop-size.pdf')
    fs.writeFileSync(file, buffer)
    files['rotate-crop-size'] = {
      id: 'rotate-crop-size',
      name: '旋转页 / CropBox / 不同页面尺寸',
      file: '06-rotate-crop-size.pdf',
      pages: 6,
      expect: {
        rotatePages: [
          { page: 0, rotate: 90, quadrant: 'top-right' },
          { page: 1, rotate: 180, quadrant: 'bottom-right' },
          { page: 2, rotate: 270, quadrant: 'bottom-left' }
        ],
        cropPage: {
          page: 3,
          cropBox: crop,
          forbiddenColor: 'magenta'
        },
        sizePages: [
          { page: 4, width: 500, height: 700, bboxWidth: 262 / 500, bboxHeight: 232 / 700 },
          { page: 5, width: 900, height: 400, bboxWidth: 262 / 900, bboxHeight: 232 / 400 }
        ]
      }
    }
  }

  // 7. 超大页面（验证降采样与清晰度）
  {
    const chartScale = 3.6
    const chartWidth = 250 * chartScale
    const chartHeight = 220 * chartScale
    const buffer = buildPdf({
      pages: [
        {
          content: [
            paragraph(260, 2820, ['Oversized page benchmark paragraph for reflow rendering.'], 48),
            scaledMarkerFigure(620, 980, chartScale)
          ].join('\n'),
          width: 2448,
          height: 3168
        }
      ]
    })
    const file = path.join(outDir, '07-oversized.pdf')
    fs.writeFileSync(file, buffer)
    files.oversized = {
      id: 'oversized',
      name: '超大页面降采样与非空白校验',
      file: '07-oversized.pdf',
      pages: 1,
      expect: {
        maxImageWidth: 1600,
        minImageWidth: 600,
        pageWidth: 2448,
        pageHeight: 3168,
        bboxWidth: chartWidth / 2448,
        bboxHeight: chartHeight / 3168
      }
    }
  }

  // 8. 损坏 PDF + 单页失败（中间页内容流损坏）
  {
    const validPage = (label) =>
      paragraph(72, 700, [
        `Single page failure fixture ${label}.`,
        'This page remains readable around the failed middle page.',
        'Missing page must stay in its original position.'
      ])
    const buffer = buildPdf({
      pages: [
        { content: validPage('first') },
        { brokenContent: 'not-a-valid-zlib-stream' },
        { content: validPage('last') }
      ]
    })
    const file = path.join(outDir, '08-partial-failure.pdf')
    fs.writeFileSync(file, buffer)
    const corruptFile = path.join(outDir, '08-corrupt.pdf')
    fs.writeFileSync(corruptFile, Buffer.from('%PDF-1.4\nthis is not a valid pdf body\n', 'latin1'))
    files['failure-isolation'] = {
      id: 'failure-isolation',
      name: '损坏文件 / 单页失败 / 缺失提示与原页入口',
      file: '08-partial-failure.pdf',
      pages: 3,
      expect: {
        failedPage: 1,
        validPages: [0, 2],
        corruptFile: '08-corrupt.pdf'
      }
    }
  }

  const manifest = {
    fixtureVersion: FIXTURE_VERSION,
    generatedAt: Date.now(),
    directory: outDir,
    categories: Object.values(files)
  }
  fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2))
  return manifest
}

if (require.main === module) {
  const outDir = process.argv[2] || path.join(__dirname, '..', 'fixtures', 'reflow')
  const manifest = createFixtures(outDir)
  console.log(
    JSON.stringify(
      {
        dir: outDir,
        fixtureVersion: manifest.fixtureVersion,
        files: manifest.categories.map((category) => category.file)
      },
      null,
      2
    )
  )
}

module.exports = { createFixtures, buildPdf, bitmapJpeg, FIXTURE_VERSION }
