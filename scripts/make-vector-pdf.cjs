/* 生成确定性 PDF 样本，用于矢量插图 / 公式 / 表格 / 旋转 / CropBox / 混合位图测试。
 * 用法：node scripts/make-vector-pdf.cjs [输出目录]
 * 仅使用标准 Type1 字体与基础绘图指令，不依赖第三方 PDF 库。
 */
const fs = require('fs')
const path = require('path')
const zlib = require('zlib')

const outDir = process.argv[2] || path.join(process.cwd(), 'fixtures')

function esc(text) {
  return String(text).replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)')
}

function text(x, y, size, value) {
  return `BT /F1 ${size} Tf ${x} ${y} Td (${esc(value)}) Tj ET`
}

function paragraph(x, y, lines, size = 11, leading = 16) {
  return lines
    .map((line, index) => text(x, y - index * leading, size, line))
    .join('\n')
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

function vectorFigure(baseX, baseY) {
  const parts = []
  parts.push('q 0.12 0.35 0.75 rg')
  parts.push(`${baseX} ${baseY + 30} 70 90 re f`)
  parts.push(`${baseX + 80} ${baseY + 55} 70 65 re f`)
  parts.push(`${baseX + 160} ${baseY + 15} 70 105 re f`)
  parts.push('Q')
  parts.push('q 0.92 0.55 0.12 rg')
  parts.push(circle(baseX + 115, baseY + 165, 42))
  parts.push('Q')
  parts.push('q 0.15 0.15 0.15 RG 2 w')
  parts.push(`${baseX - 10} ${baseY} m ${baseX + 250} ${baseY} l S`)
  parts.push(`${baseX - 10} ${baseY} m ${baseX - 10} ${baseY + 220} l S`)
  parts.push(`${baseX - 10} ${baseY + 220} m ${baseX + 250} ${baseY + 220} l S`)
  parts.push(`${baseX + 250} ${baseY} m ${baseX + 250} ${baseY + 220} l S`)
  parts.push(`${baseX} ${baseY + 120} m ${baseX + 250} ${baseY + 120} l S`)
  parts.push('Q')
  parts.push('q 0.1 0.5 0.2 rg')
  parts.push(`${baseX + 30} ${baseY + 200} 30 14 re f`)
  parts.push(`${baseX + 110} ${baseY + 185} 30 29 re f`)
  parts.push(`${baseX + 190} ${baseY + 170} 30 44 re f`)
  parts.push('Q')
  return parts.join('\n')
}

function tableFigure(x, y, rows, cols, cellW, cellH) {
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
  let counter = 1
  parts.push('q 0.55 0.55 0.6 RG 0.6 w')
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      // 逐单元格矩形，保证路径数量足以触发表格区域识别
      parts.push(`${x + c * cellW + 2} ${y + r * cellH + 2} ${cellW - 4} ${cellH - 4} re S`)
      labels.push(text(x + c * cellW + 8, y + (rows - r) * cellH - cellH + 12, 9, `R${r + 1}C${c + 1}=${counter++}`))
    }
  }
  parts.push('Q')
  return parts.join('\n') + '\n' + labels.join('\n')
}

/** 生成一张内嵌位图（FlateDecode RGB），用于混合位图与矢量页面 */
function bitmapXObject() {
  const width = 96
  const height = 64
  const raw = Buffer.alloc(width * height * 3)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3
      raw[i] = Math.floor((x / width) * 255)
      raw[i + 1] = Math.floor((y / height) * 255)
      raw[i + 2] = 160
    }
  }
  return {
    dict: `<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /Length ${raw.length} >>`,
    data: zlib.deflateSync(raw),
    width,
    height
  }
}

function makePdf(pages, options = {}) {
  const objects = []
  const push = (body) => {
    objects.push(body)
    return objects.length
  }
  push(null) // 1 catalog
  push(null) // 2 pages
  push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>')

  const pageIds = []
  const image = options.withImage ? bitmapXObject() : null
  let imageId = null
  if (image) {
    const streamLength = image.data.length
    const header = `${image.dict}\nstream\n`
    const footer = '\nendstream'
    imageId = push({
      binary: Buffer.concat([
        Buffer.from(header, 'latin1'),
        image.data,
        Buffer.from(footer, 'latin1')
      ])
    })
    void streamLength
  }

  for (const page of pages) {
    const resources = imageId
      ? `<< /Font << /F1 3 0 R >> /XObject << /Im1 ${imageId} 0 R >> >>`
      : '<< /Font << /F1 3 0 R >> >>'
    let content = page.content
    if (page.useImage) {
      content += `\nq 180 0 0 120 210 400 cm /Im1 Do Q`
    }
    const contentId = push(
      `<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}\nendstream`
    )
    const extras = [
      `/MediaBox [0 0 ${page.width || 612} ${page.height || 792}]`,
      page.rotate ? `/Rotate ${page.rotate}` : '',
      page.crop ? `/CropBox [${page.crop.join(' ')}]` : ''
    ]
      .filter(Boolean)
      .join(' ')
    const pageId = push(
      `<< /Type /Page /Parent 2 0 R /Resources ${resources} ${extras} /Contents ${contentId} 0 R >>`
    )
    pageIds.push(pageId)
  }

  objects[1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`
  objects[0] = '<< /Type /Catalog /Pages 2 0 R >>'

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
      `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${size}\n%%EOF\n`,
      'latin1'
    )
  )
  return Buffer.concat(chunks)
}

function normalPage() {
  return paragraph(72, 720, [
    'JingYu vector rendering fixture.',
    'This page contains body text only and is used as a control sample.',
    'Paragraph line three keeps the text layer usable for reflow.',
    'Paragraph line four ends with a period.'
  ]).concat(
    '\n',
    vectorFigure(180, 380),
    '\n',
    paragraph(72, 260, [
      'The illustration above is drawn with vector operators only.',
      'It must be rasterized by the hidden renderer instead of text extraction.'
    ])
  )
}

function formulaPage() {
  return [
    paragraph(72, 720, [
      'Formula benchmark page for the hidden renderer.',
      'A formula is rendered as a separate image region to preserve symbols.'
    ]),
    text(72, 640, 13, 'x = (a + b) / c - d * e = 42'),
    text(72, 610, 13, 'y = 3 * 7 + 2 = 23'),
    paragraph(72, 540, [
      'Following paragraphs continue normally.',
      'The formula lines should not be duplicated in the reflow body text.'
    ])
  ].join('\n')
}

function tablePage() {
  return [
    paragraph(72, 750, ['Table benchmark page with a grid drawn by vector lines.']),
    tableFigure(72, 420, 8, 4, 110, 32),
    text(72, 392, 10, 'Table caption: numeric grid used for rasterization checks.')
  ].join('\n')
}

function rotatedPage() {
  return [
    paragraph(72, 700, [
      'Rotated page fixture (Rotate 90).',
      'The illustration below must remain complete after rotation.'
    ]),
    vectorFigure(140, 200)
  ].join('\n')
}

function cropPage() {
  return [
    paragraph(80, 700, ['CropBox fixture page.', 'Only the cropped area should be rendered.']),
    vectorFigure(150, 420),
    text(80, 380, 10, 'Content below the illustration stays inside the CropBox.')
  ].join('\n')
}

function mixedPage() {
  return [
    paragraph(72, 700, ['Mixed bitmap and vector illustration page.']),
    vectorFigure(180, 500),
    text(72, 380, 10, 'The embedded bitmap is drawn above the vector figure.')
  ].join('\n')
}

function memoryPage(index) {
  return paragraph(72, 720, [
    `Memory recycle fixture page ${index + 1}.`,
    'Each page carries one vector chart to exercise renderer reuse.',
    'Repeated pages verify the hidden window can be recycled safely.'
  ])
    .concat('\n', vectorFigure(170, 400))
}

function generate() {
  fs.mkdirSync(outDir, { recursive: true })
  const pages = [
    { content: normalPage(), width: 612, height: 792 },
    { content: formulaPage(), width: 612, height: 792 },
    { content: tablePage(), width: 612, height: 792 },
    // 旋转 + 不同页面尺寸，验证坐标映射
    { content: rotatedPage(), width: 500, height: 700, rotate: 90 },
    { content: cropPage(), width: 612, height: 792, crop: [60, 60, 532, 732] },
    { content: mixedPage(), width: 612, height: 792, useImage: true }
  ]
  const main = path.join(outDir, 'vector-suite.pdf')
  fs.writeFileSync(main, makePdf(pages, { withImage: true }))

  const memoryPages = []
  for (let i = 0; i < 56; i++) {
    memoryPages.push({ content: memoryPage(i), width: 612, height: 792 })
  }
  const memory = path.join(outDir, 'vector-many.pdf')
  fs.writeFileSync(memory, makePdf(memoryPages))

  const corrupt = path.join(outDir, 'corrupt.pdf')
  fs.writeFileSync(corrupt, Buffer.from('%PDF-1.4\nthis is not a valid pdf body\n', 'latin1'))

  console.log(JSON.stringify({ dir: outDir, files: [main, memory, corrupt] }, null, 2))
}

function reflowFallbackPages(count = 60) {
  const pages = []
  for (let i = 0; i < count; i++) {
    const parts = []
    if (i % 3 === 0) {
      parts.push(text(72, 695, 18, `Chapter ${Math.floor(i / 3) + 1} Fixture`))
    }
    parts.push(
      paragraph(72, 650, [
        `Sample text for the reflow regression fixture on page ${i + 1}.`,
        'This deterministic paragraph is extracted by the text layer.',
        'It contains ordinary sentences for line grouping checks.',
        'The final line ends with a period.'
      ])
    )
    parts.push(
      paragraph(72, 560, [
        `Second paragraph on fixture page ${i + 1} keeps the reading order clear.`,
        'Words stay inside the page margins and never touch decorations.',
        'Search checks pick a short keyword from the first paragraph.'
      ])
    )
    parts.push(vectorFigure(175, 310))
    parts.push(
      paragraph(72, 230, [
        'The vector chart above must be rasterized as a page image region.',
        'Body text below the chart remains available for reflow reading.',
        'Each page repeats the same structure with a different page number.'
      ])
    )
    pages.push({ content: parts.join('\n'), width: 612, height: 792 })
  }
  return pages
}

function writeReflowFallbackPdf(filePath, count = 60) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, makePdf(reflowFallbackPages(count)))
  return filePath
}

if (require.main === module) generate()

module.exports = { makePdf, generate, reflowFallbackPages, writeReflowFallbackPdf }
