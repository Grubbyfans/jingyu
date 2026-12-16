const fs = require('fs')
const path = require('path')
const JSZip = require(path.join(__dirname, '..', 'node_modules', 'jszip'))
const iconv = require(path.join(__dirname, '..', 'node_modules', 'iconv-lite'))

const outDir = process.argv[2] || process.env.E2E_SAMPLES || '/tmp/jingyu-samples'
fs.mkdirSync(outDir, { recursive: true })

const chapters = [
  {
    title: '第一章 山中清晨',
    paras: [
      '天还没完全亮，山谷里的雾像一层未醒的棉被，缓慢地铺在溪流上方。远处的松林被风推着，发出细碎而持续的响声。',
      '林间的露水打湿了石阶，一只灰色的鸟停在栏杆上，歪着头打量来人，随后又振翅飞入更深的雾里。',
      '他沿着旧路往上走，鞋底与碎石摩擦，发出有节奏的声响。这条路他已经走了许多年，每一个转弯都熟悉得像掌心的纹路。',
      '在半山腰的平台上，他停下脚步。云海正在脚下缓慢地移动，偶尔有一道阳光穿过云缝，照亮远处一片金黄的草坡。',
      '他忽然想起许多年前的一个清晨，也是这样的雾，也是这样的光。那时他还年轻，以为时间会一直这样缓慢地流下去。',
      'This is a long english paragraph written to check that the chunker never cuts a word in the middle when it has to fall back to a hard character limit because there is no paragraph or sentence boundary inside the selected window of text at all.'
    ]
  },
  {
    title: '第二章 旧信',
    paras: [
      '回到屋里，他从书架最上层取下一个木盒。盒子的边角已经磨得发亮，锁扣却依旧牢固。',
      '里面是一叠用细麻绳捆好的信。纸张泛黄，字迹却清晰，是那种一笔一划都写得很用力的字。',
      '他解开麻绳，抽出最上面的一封。信的开头没有称呼，只有一句简单的话：见字如面。',
      '窗外的风把窗帘吹起一角，阳光落在信纸上，那些旧日的句子便重新有了温度。他一封一封地读，读得很慢。'
    ]
  },
  {
    title: '第三章 归途',
    paras: [
      '午后，雾散了，山的轮廓变得清晰。他锁好门，把木盒放进背包，沿着来时的路往下走。',
      '溪水在石头上撞出白色的水花，声音比清晨更响亮。几只蜻蜓贴着水面飞过，翅膀在阳光里闪了一下。',
      '走到山脚时，他回头看了一眼。那座住了许多年的小屋安静地立在山坡上，像一个不愿被惊醒的梦。',
      '他知道自己还会回来，也许在下一个春天，也许在更晚的时候。但只要路还在，回来就不算太难。'
    ]
  }
]

function toText() {
  const lines = []
  for (const ch of chapters) {
    lines.push(ch.title)
    for (const p of ch.paras) lines.push(p)
  }
  return lines.join('\n') + '\n'
}

const text = toText()
fs.writeFileSync(path.join(outDir, '山中记-utf8.txt'), Buffer.from(text, 'utf8'))
fs.writeFileSync(path.join(outDir, '山中记-gbk.txt'), iconv.encode(text, 'gbk'))

async function makeEpub() {
  const zip = new JSZip()
  zip.file('mimetype', 'application/epub+zip')
  zip.file(
    'META-INF/container.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`
  )
  const items = []
  const spine = []
  const navPoints = []
  chapters.forEach((ch, i) => {
    const id = `ch${i + 1}`
    const href = `text/${id}.xhtml`
    items.push(`<item id="${id}" href="${href}" media-type="application/xhtml+xml"/>`)
    spine.push(`<itemref idref="${id}"/>`)
    navPoints.push(
      `<navPoint id="np${i + 1}" playOrder="${i + 1}"><navLabel><text>${ch.title}</text></navLabel><content src="${href}"/></navPoint>`
    )
    const body = ch.paras.map((p) => `<p>${p}</p>`).join('\n      ')
    zip.file(
      `OEBPS/${href}`,
      `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><head><title>${ch.title}</title><link rel="stylesheet" href="../style.css"/></head>
<body><h2>${ch.title}</h2>
      ${body}
      <script>alert('should not run')</script>
</body></html>`
    )
  })
  zip.file('OEBPS/style.css', 'body{font-family:serif;}')
  zip.file(
    'OEBPS/content.opf',
    `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="2.0" unique-identifier="bid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>山中记</dc:title>
    <dc:creator>测试作者</dc:creator>
    <dc:identifier id="bid">urn:uuid:jingyu-test</dc:identifier>
    <dc:language>zh-CN</dc:language>
  </metadata>
  <manifest>
    ${items.join('\n    ')}
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
  </manifest>
  <spine toc="ncx">
    ${spine.join('\n    ')}
  </spine>
</package>`
  )
  zip.file(
    'OEBPS/toc.ncx',
    `<?xml version="1.0" encoding="UTF-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <head><meta name="dtb:uid" content="urn:uuid:jingyu-test"/></head>
  <docTitle><text>山中记</text></docTitle>
  <navMap>
    ${navPoints.join('\n    ')}
  </navMap>
</ncx>`
  )
  const buf = await zip.generateAsync({ type: 'nodebuffer' })
  fs.writeFileSync(path.join(outDir, '山中记.epub'), buf)
}

async function makeMultiTocEpub() {
  const zip = new JSZip()
  zip.file('mimetype', 'application/epub+zip')
  zip.file(
    'META-INF/container.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`
  )
  zip.file(
    'OEBPS/nav.xhtml',
    `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>目录</title></head>
<body>
  <nav epub:type="toc">
    <h1>目录</h1>
    <ol>
      <li><a href="text/part1.xhtml">第一卷 山</a>
        <ol>
          <li><a href="text/part1.xhtml#ch1">第一章 雾</a></li>
          <li><a href="text/part1.xhtml#ch2">第二章 光</a></li>
        </ol>
      </li>
      <li><a href="text/part2.xhtml#ch3">第三章 归</a></li>
    </ol>
  </nav>
</body></html>`
  )
  const tocLinks = []
  for (let i = 1; i <= 10; i++) {
    tocLinks.push(`<li><a href="text/part${i % 2 === 0 ? 2 : 1}.xhtml">条目 ${i}</a></li>`)
  }
  zip.file(
    'OEBPS/text/toc-page.xhtml',
    `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><head><title>目录</title></head>
<body><h1>目录</h1><ul>${tocLinks.join('')}</ul></body></html>`
  )
  zip.file(
    'OEBPS/text/part1.xhtml',
    `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><head><title>第一卷 山</title></head>
<body>
  <h1>第一卷 山</h1>
  <h2 id="ch1">第一章 雾</h2>
  <p>雾从谷底升起，沿着松林的边缘慢慢铺开。山路上没有人，只有鸟声在树梢间来回。</p>
  <p>他站在石阶前，看见远处的屋脊被雾吞没，又缓缓露出来。</p>
  <h2 id="ch2">第二章 光</h2>
  <p>太阳升高以后，雾散得很快。光落在湿漉漉的瓦片上，亮得有些刺眼。</p>
  <p><span id="note">这一段里有一个行内锚点</span>，用来检查锚点是否会落到段落开头。</p>
</body></html>`
  )
  zip.file(
    'OEBPS/text/part2.xhtml',
    `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><head><title>第三章 归</title></head>
<body>
  <h2 id="ch3">第三章 归</h2>
  <p>傍晚的时候，他沿着原路下山。风从背后吹来，把衣角吹得猎猎作响。</p>
</body></html>`
  )
  zip.file(
    'OEBPS/content.opf',
    `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>多级目录</dc:title>
    <dc:creator>测试作者</dc:creator>
    <dc:identifier id="bid">urn:uuid:jingyu-multitoc</dc:identifier>
    <dc:language>zh-CN</dc:language>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="tocpage" href="text/toc-page.xhtml" media-type="application/xhtml+xml"/>
    <item id="p1" href="text/part1.xhtml" media-type="application/xhtml+xml"/>
    <item id="p2" href="text/part2.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine>
    <itemref idref="tocpage"/>
    <itemref idref="p1"/>
    <itemref idref="p2"/>
  </spine>
</package>`
  )
  const buf = await zip.generateAsync({ type: 'nodebuffer' })
  fs.writeFileSync(path.join(outDir, '多级目录.epub'), buf)
}

async function makeLongEpub() {
  const zip = new JSZip()
  const chapterCount = 999
  zip.file('mimetype', 'application/epub+zip')
  zip.file(
    'META-INF/container.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`
  )
  const items = []
  const spine = []
  const navPoints = []
  const entries = [{ id: 'preface', title: '序', paras: ['故事从一场清晨的薄雾开始。', '山路上没有人，只有风从松林间穿过。', '他把行囊放在石阶旁，抬头望向远处的山脊。'] }]
  for (let n = 1; n <= chapterCount; n++) {
    const paras = []
    for (let p = 1; p <= 8; p++) {
      paras.push(
        `这是长卷第 ${n} 章的第 ${p} 段正文。雾气沿着山坡缓慢移动，远处的树影在光线里轻轻摇晃，他沿着旧路继续向前，把沿途看见的石头、溪流和屋檐都记在心里。`
      )
    }
    entries.push({ id: `ch${n}`, title: `第${n}章 章节${n}`, paras })
  }
  entries.forEach((entry, i) => {
    const href = `text/${entry.id}.xhtml`
    items.push(`<item id="${entry.id}" href="${href}" media-type="application/xhtml+xml"/>`)
    spine.push(`<itemref idref="${entry.id}"/>`)
    navPoints.push(
      `<navPoint id="np${i + 1}" playOrder="${i + 1}"><navLabel><text>${entry.title}</text></navLabel><content src="${href}"/></navPoint>`
    )
    const body = entry.paras.map((p) => `<p>${p}</p>`).join('\n      ')
    zip.file(
      `OEBPS/${href}`,
      `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><head><title>${entry.title}</title></head>
<body><h2>${entry.title}</h2>
      ${body}
</body></html>`
    )
  })
  zip.file(
    'OEBPS/content.opf',
    `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="2.0" unique-identifier="bid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>长卷测试</dc:title>
    <dc:creator>测试作者</dc:creator>
    <dc:identifier id="bid">urn:uuid:jingyu-long</dc:identifier>
    <dc:language>zh-CN</dc:language>
  </metadata>
  <manifest>
    ${items.join('\n    ')}
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
  </manifest>
  <spine toc="ncx">
    ${spine.join('\n    ')}
  </spine>
</package>`
  )
  zip.file(
    'OEBPS/toc.ncx',
    `<?xml version="1.0" encoding="UTF-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <head><meta name="dtb:uid" content="urn:uuid:jingyu-long"/></head>
  <docTitle><text>长卷测试</text></docTitle>
  <navMap>
    ${navPoints.join('\n    ')}
  </navMap>
</ncx>`
  )
  const buf = await zip.generateAsync({ type: 'nodebuffer' })
  fs.writeFileSync(path.join(outDir, '长卷测试.epub'), buf)
}

makeEpub()
  .then(makeMultiTocEpub)
  .then(makeLongEpub)
  .then(() => {
    console.log('samples written to', outDir)
    console.log(fs.readdirSync(outDir))
  })
