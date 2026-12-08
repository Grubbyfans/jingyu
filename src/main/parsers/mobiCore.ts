/**
 * MOBI / KF8(AZW3) 解析核心，改编自 foliate-js 的 mobi.js。
 *
 * 来源：https://github.com/johnfactotum/foliate-js/blob/78914aef4466eb960965702401634c2cb348e9b1/mobi.js
 * 许可证：MIT（Copyright (c) 2022 John Factotum，见 docs/third-party/foliate-js-LICENSE.txt）
 * 原始 mobi.js SHA-256：016526df13a9f11ee6671a8c74346e1cf41fe6bdfe50165fdcbf744f015694f3
 *
 * 本地改造：移除 DOMParser / XMLSerializer / Blob / URL 等浏览器依赖，
 * 改为在 Node worker 中同步解析 PDB 记录与 KF8 骨架/片段，直接输出带锚点的 HTML 字符串，
 * 由上层用 cheerio 提取正文。解压与目录索引算法保持与上游一致。
 */
import iconv from 'iconv-lite'

const PDB_HEADER = {
  type: [60, 4, 'string'],
  creator: [64, 4, 'string'],
  numRecords: [76, 2, 'uint']
} as const

const PALMDOC_HEADER = {
  compression: [0, 2, 'uint'],
  numTextRecords: [8, 2, 'uint'],
  recordSize: [10, 2, 'uint'],
  encryption: [12, 2, 'uint']
} as const

const MOBI_HEADER = {
  magic: [16, 4, 'string'],
  length: [20, 4, 'uint'],
  type: [24, 4, 'uint'],
  encoding: [28, 4, 'uint'],
  uid: [32, 4, 'uint'],
  version: [36, 4, 'uint'],
  titleOffset: [84, 4, 'uint'],
  titleLength: [88, 4, 'uint'],
  localeRegion: [94, 1, 'uint'],
  localeLanguage: [95, 1, 'uint'],
  resourceStart: [108, 4, 'uint'],
  huffcdic: [112, 4, 'uint'],
  numHuffcdic: [116, 4, 'uint'],
  exthFlag: [128, 4, 'uint'],
  trailingFlags: [240, 4, 'uint'],
  indx: [244, 4, 'uint']
} as const

const KF8_HEADER = {
  resourceStart: [108, 4, 'uint'],
  fdst: [192, 4, 'uint'],
  numFdst: [196, 4, 'uint'],
  frag: [248, 4, 'uint'],
  skel: [252, 4, 'uint'],
  guide: [260, 4, 'uint']
} as const

const INDX_HEADER = {
  magic: [0, 4, 'string'],
  length: [4, 4, 'uint'],
  type: [8, 4, 'uint'],
  idxt: [20, 4, 'uint'],
  numRecords: [24, 4, 'uint'],
  encoding: [28, 4, 'uint'],
  language: [32, 4, 'uint'],
  total: [36, 4, 'uint'],
  ordt: [40, 4, 'uint'],
  ligt: [44, 4, 'uint'],
  numLigt: [48, 4, 'uint'],
  numCncx: [52, 4, 'uint']
} as const

const TAGX_HEADER = {
  magic: [0, 4, 'string'],
  length: [4, 4, 'uint'],
  numControlBytes: [8, 4, 'uint']
} as const

const HUFF_HEADER = {
  magic: [0, 4, 'string'],
  offset1: [8, 4, 'uint'],
  offset2: [12, 4, 'uint']
} as const

const CDIC_HEADER = {
  magic: [0, 4, 'string'],
  length: [4, 4, 'uint'],
  numEntries: [8, 4, 'uint'],
  codeLength: [12, 4, 'uint']
} as const

const EXTH_HEADER = {
  magic: [0, 4, 'string'],
  length: [4, 4, 'uint'],
  count: [8, 4, 'uint']
} as const

const EXTH_TYPES: Record<number, { name: string; kind: 'string' | 'uint'; many?: boolean }> = {
  100: { name: 'creator', kind: 'string', many: true },
  103: { name: 'description', kind: 'string' },
  105: { name: 'subject', kind: 'string', many: true },
  121: { name: 'boundary', kind: 'uint' },
  201: { name: 'coverOffset', kind: 'uint' },
  202: { name: 'thumbnailOffset', kind: 'uint' },
  503: { name: 'title', kind: 'string' },
  524: { name: 'language', kind: 'string', many: true }
}

const CODEPAGE_LABEL: Record<number, string> = {
  65001: 'utf8',
  1252: 'windows-1252',
  1251: 'windows-1251',
  1250: 'windows-1250',
  936: 'gbk',
  54936: 'gb18030',
  950: 'big5',
  932: 'shift_jis',
  949: 'euc-kr',
  874: 'windows-874',
  1256: 'windows-1256'
}

const MAX_TEXT_BYTES = 512 * 1024 * 1024

function isUtf8Encoding(codepage: number): boolean {
  return codepage === 65001 || !CODEPAGE_LABEL[codepage]
}

export type MobiKind = 'kf8' | 'mobi6'

export interface MobiTocEntry {
  title: string
  level: number
  /** 定位锚点 id；正文中找不到该锚点时上层应回退或禁用该目录项 */
  anchorId: string | null
}

export interface MobiParseResult {
  kind: MobiKind
  title: string | null
  author: string | null
  /** 解码后的 HTML（已插入 <a id="..."> 定位锚点） */
  sections: string[]
  /** 预置跳过的 section（如 MOBI6 的 guide 目录页） */
  skipSections: Set<number>
  toc: MobiTocEntry[]
}

type StructDef = Record<string, readonly [number, number, string]>

function readUint(buf: Buffer, offset: number, length: number): number {
  if (offset < 0 || offset + length > buf.length) throw new Error('文件结构越界')
  if (length === 1) return buf[offset]
  if (length === 2) return buf.readUInt16BE(offset)
  if (length === 4) return buf.readUInt32BE(offset)
  let value = 0
  for (let i = 0; i < length; i++) value = value * 256 + buf[offset + i]
  return value
}

function readStruct(def: StructDef, buf: Buffer): Record<string, any> {
  const out: Record<string, any> = {}
  for (const [key, [start, len, type]] of Object.entries(def)) {
    out[key] =
      type === 'string'
        ? buf.toString('latin1', start, Math.min(start + len, buf.length))
        : readUint(buf, start, len)
  }
  return out
}

function readUintAt(buf: Uint8Array | Buffer, offset: number, length: number): number {
  let value = 0
  for (let i = 0; i < length; i++) value = value * 256 + (buf[offset + i] ?? 0)
  return value
}

function getVarLen(byteArray: Uint8Array, i = 0): { value: number; length: number } {
  let value = 0
  let length = 0
  for (const byte of byteArray.subarray(i, i + 4)) {
    value = ((value << 7) | (byte & 0b1111111)) >>> 0
    length++
    if (byte & 0b10000000) break
  }
  return { value, length }
}

function getVarLenFromEnd(byteArray: Uint8Array): number {
  let value = 0
  for (const byte of byteArray.subarray(Math.max(0, byteArray.length - 4))) {
    if (byte & 0b10000000) value = 0
    value = ((value << 7) | (byte & 0b1111111)) >>> 0
  }
  return value
}

function countBitsSet(x: number): number {
  let count = 0
  for (; x > 0; x = x >> 1) if ((x & 1) === 1) count++
  return count
}

function countUnsetEnd(x: number): number {
  let count = 0
  while ((x & 1) === 0) {
    x = x >> 1
    count++
  }
  return count
}

function decodeBytes(bytes: Uint8Array | Buffer, codepage: number): string {  const buffer = Buffer.isBuffer(bytes)
    ? bytes
    : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const label = CODEPAGE_LABEL[codepage]
  if (!label || label === 'utf8') return buffer.toString('utf8')
  try {
    return iconv.decode(buffer, label)
  } catch {
    return buffer.toString('utf8')
  }
}

function unescapeHtml(text: string): string {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
}

function decompressPalmDOC(array: Uint8Array): Uint8Array {
  const output: number[] = []
  for (let i = 0; i < array.length; i++) {
    const byte = array[i]
    if (byte === 0) output.push(0)
    else if (byte <= 8) {
      for (const x of array.subarray(i + 1, (i += byte) + 1)) output.push(x)
    } else if (byte <= 0b01111111) output.push(byte)
    else if (byte <= 0b10111111) {
      const bytes = (byte << 8) | array[i++ + 1]
      const distance = (bytes & 0b0011111111111111) >>> 3
      const length = (bytes & 0b111) + 3
      if (distance <= 0 || distance > output.length) throw new Error('PalmDOC 解压异常')
      for (let j = 0; j < length; j++) output.push(output[output.length - distance])
    } else output.push(32, byte ^ 0b10000000)
  }
  return Uint8Array.from(output)
}

function read32Bits(byteArray: Uint8Array, from: number): bigint {
  const startByte = from >> 3
  const end = from + 32
  const endByte = end >> 3
  let bits = 0n
  for (let i = startByte; i <= endByte; i++) bits = (bits << 8n) | BigInt(byteArray[i] ?? 0)
  return (bits >> (8n - BigInt(end & 7))) & 0xffffffffn
}

type LoadRecord = (index: number) => Buffer

function buildHuffCdicDecompress(
  mobi: { huffcdic: number; numHuffcdic: number },
  loadRecord: LoadRecord
): (input: Uint8Array) => Uint8Array {
  const huffRecord = loadRecord(mobi.huffcdic)
  const { magic, offset1, offset2 } = readStruct(HUFF_HEADER, huffRecord)
  if (magic !== 'HUFF') throw new Error('文件损坏：HUFF 记录无效')

  const table1 = Array.from({ length: 256 }, (_, i) => offset1 + i * 4)
    .map((offset) => readUint(huffRecord, offset, 4))
    .map((x) => [x & 0b10000000, x & 0b11111, x >>> 8] as const)

  const table2: Array<[number, number] | null> = [null]
  for (let i = 0; i < 32; i++) {
    const offset = offset2 + i * 8
    table2.push([readUint(huffRecord, offset, 4), readUint(huffRecord, offset + 4, 4)])
  }

  const dictionary: Array<[Uint8Array, boolean]> = []
  for (let i = 1; i < mobi.numHuffcdic; i++) {
    const record = loadRecord(mobi.huffcdic + i)
    const cdic = readStruct(CDIC_HEADER, record)
    if (cdic.magic !== 'CDIC') throw new Error('文件损坏：CDIC 记录无效')
    const n = Math.min(1 << cdic.codeLength, cdic.numEntries - dictionary.length)
    const buffer = record.subarray(cdic.length)
    for (let k = 0; k < n; k++) {
      const offset = readUintAt(buffer, k * 2, 2)
      const x = readUintAt(buffer, offset, 2)
      const length = x & 0x7fff
      const decompressed = (x & 0x8000) !== 0
      dictionary.push([new Uint8Array(buffer.subarray(offset + 2, offset + 2 + length)), decompressed])
    }
  }

  const decompress = (byteArray: Uint8Array): Uint8Array => {
    const chunks: Uint8Array[] = []
    let total = 0
    const bitLength = byteArray.byteLength * 8
    for (let i = 0; i < bitLength;) {
      const bits = Number(read32Bits(byteArray, i))
      let [found, codeLength, value] = table1[bits >>> 24]
      if (!found) {
        while (bits >>> (32 - codeLength) < (table2[codeLength]?.[0] ?? 0)) codeLength += 1
        value = table2[codeLength]?.[1] ?? 0
      }
      if ((i += codeLength) > bitLength) break

      const code = value - (bits >>> (32 - codeLength))
      let entry = dictionary[code]
      if (!entry) break
      let [result, decompressed] = entry
      if (!decompressed) {
        result = decompress(result)
        entry[0] = result
        entry[1] = true
      }
      chunks.push(result)
      total += result.length
      if (total > MAX_TEXT_BYTES) throw new Error('文件解压后过大')
    }
    const out = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      out.set(chunk, offset)
      offset += chunk.length
    }
    return out
  }
  return decompress
}

interface IndexTableEntry {
  name: string
  tagMap: Record<number, number[]>
}

function getIndexData(
  indxIndex: number,
  loadRecord: LoadRecord
): { table: IndexTableEntry[]; cncx: Record<number, string> } {
  const indxRecord = loadRecord(indxIndex)
  const indx = readStruct(INDX_HEADER, indxRecord)
  if (indx.magic !== 'INDX') throw new Error('文件损坏：INDX 记录无效')
  const decoder = (buffer: Buffer): string =>
    decodeBytes(buffer, indx.encoding)

  const tagxBuffer = indxRecord.subarray(indx.length)
  const tagx = readStruct(TAGX_HEADER, tagxBuffer)
  if (tagx.magic !== 'TAGX') throw new Error('文件损坏：TAGX 段无效')
  const numTags = (tagx.length - 12) / 4
  const tagTable = Array.from(
    { length: numTags },
    (_, i) => new Uint8Array(tagxBuffer.subarray(12 + i * 4, 12 + i * 4 + 4))
  )

  const cncx: Record<number, string> = {}
  let cncxRecordOffset = 0
  for (let i = 0; i < indx.numCncx; i++) {
    const record = loadRecord(indxIndex + indx.numRecords + i + 1)
    const array = new Uint8Array(record.buffer, record.byteOffset, record.byteLength)
    for (let pos = 0; pos < array.byteLength;) {
      const index = pos
      const { value, length } = getVarLen(array, pos)
      pos += length
      cncx[cncxRecordOffset + index] = decoder(record.subarray(pos, pos + value))
      pos += value
    }
    cncxRecordOffset += 0x10000
  }

  const table: IndexTableEntry[] = []
  for (let i = 0; i < indx.numRecords; i++) {
    const record = loadRecord(indxIndex + 1 + i)
    const array = new Uint8Array(record.buffer, record.byteOffset, record.byteLength)
    const sub = readStruct(INDX_HEADER, record)
    if (sub.magic !== 'INDX') throw new Error('文件损坏：INDX 子记录无效')
    for (let j = 0; j < sub.numRecords; j++) {
      const offsetOffset = sub.idxt + 4 + 2 * j
      const offset = readUint(record, offsetOffset, 2)
      const length = readUint(record, offset, 1)
      const name = record.toString('latin1', offset + 1, offset + 1 + length)

      const tags: Array<[number, number | null, number | null, number]> = []
      const startPos = offset + 1 + length
      let controlByteIndex = 0
      let pos = startPos + tagx.numControlBytes
      for (const entry of tagTable) {
        const tag = entry[0]
        const numValues = entry[1]
        const mask = entry[2]
        const end = entry[3]
        if (end & 1) {
          controlByteIndex++
          continue
        }
        const controlOffset = startPos + controlByteIndex
        const value = readUint(record, controlOffset, 1) & mask
        if (value === mask) {
          if (countBitsSet(mask) > 1) {
            const read = getVarLen(array, pos)
            tags.push([tag, null, read.value, numValues])
            pos += read.length
          } else tags.push([tag, 1, null, numValues])
        } else tags.push([tag, value >> countUnsetEnd(mask), null, numValues])
      }

      const tagMap: Record<number, number[]> = {}
      for (const [tag, valueCount, valueBytes, numValues] of tags) {
        const values: number[] = []
        if (valueCount != null) {
          for (let k = 0; k < valueCount * numValues; k++) {
            const read = getVarLen(array, pos)
            values.push(read.value)
            pos += read.length
          }
        } else if (valueBytes != null) {
          let count = 0
          while (count < valueBytes) {
            const read = getVarLen(array, pos)
            values.push(read.value)
            pos += read.length
            count += read.length
          }
        }
        tagMap[tag] = values
      }
      table.push({ name, tagMap })
    }
  }
  return { table, cncx }
}

type NcxPos =
  | { kind: 'kf8'; fid: number; off: number }
  | { kind: 'filepos'; value: number }

interface NcxNode {
  index: number
  label: string
  pos: NcxPos | null
  children: NcxNode[]
}

function readNcxTree(
  indxIndex: number,
  loadRecord: LoadRecord,
  kind: MobiKind
): NcxNode[] {
  const { table, cncx } = getIndexData(indxIndex, loadRecord)
  interface RawItem {
    index: number
    label: string
    pos: NcxPos | null
    parent?: number
    firstChild?: number
    headingLevel: number
  }
  const items: RawItem[] = table.map(({ tagMap }, index) => {
    let pos: NcxPos | null = null
    if (kind === 'kf8') {
      const value = tagMap[6]
      if (value && value.length >= 2) pos = { kind: 'kf8', fid: value[0], off: value[1] }
    } else {
      const value = tagMap[1]?.[0]
      if (value != null && value < 0xffffffff) pos = { kind: 'filepos', value }
    }
    return {
      index,
      label: cncx[tagMap[3]?.[0] ?? -1] ?? '',
      pos,
      parent: tagMap[21]?.[0],
      firstChild: tagMap[22]?.[0],
      headingLevel: tagMap[4]?.[0] ?? 0
    }
  })

  const build = (item: RawItem): NcxNode => {
    const children: NcxNode[] = []
    if (item.firstChild != null) {
      for (const child of items) {
        if (child.parent === item.index) children.push(build(child))
      }
    }
    return {
      index: item.index,
      label: unescapeHtml(item.label ?? ''),
      pos: item.pos,
      children
    }
  }
  return items.filter((item) => item.headingLevel === 0 && item.parent == null).map(build)
}

function flattenNcx(roots: NcxNode[]): Array<{ node: NcxNode; level: number }> {
  const out: Array<{ node: NcxNode; level: number }> = []
  const walk = (nodes: NcxNode[], level: number): void => {
    for (const node of nodes) {
      out.push({ node, level })
      walk(node.children, level + 1)
    }
  }
  walk(roots, 0)
  return out
}

export interface MobiHeaders {
  compression: number
  numTextRecords: number
  encoding: number
  version: number
  trailingFlags: number
  indx: number
  huffcdic: number
  numHuffcdic: number
  resourceStart: number
  titleBytes: Buffer
  title: string | null
  author: string | null
  boundary: number | null
  kf8: { fdst: number; numFdst: number; frag: number; skel: number; guide: number } | null
}

interface PDBRecordTable {
  numRecords: number
  offsets: Array<[number, number]>
}

function parsePdb(buffer: Buffer): PDBRecordTable {
  if (buffer.length < 86) throw new Error('不是有效的 MOBI/AZW3 文件')
  const pdb = readStruct(PDB_HEADER, buffer)
  const numRecords = pdb.numRecords as number
  if (numRecords <= 0 || 78 + numRecords * 8 > buffer.length) {
    throw new Error('文件损坏：记录表不完整')
  }
  const offsets: Array<[number, number]> = []
  for (let i = 0; i < numRecords; i++) {
    const start = buffer.readUInt32BE(78 + i * 8)
    const end = i + 1 < numRecords ? buffer.readUInt32BE(78 + (i + 1) * 8) : buffer.length
    if (start > end || end > buffer.length) throw new Error('文件损坏：记录偏移异常')
    offsets.push([start, end])
  }
  return { numRecords, offsets }
}

function readExth(
  buffer: Buffer,
  encoding: number
): { title?: string; creator?: string[]; boundary?: number } | null {
  if (buffer.length < 12) return null
  const { magic, count } = readStruct(EXTH_HEADER, buffer)
  if (magic !== 'EXTH') return null
  const result: { title?: string; creator?: string[]; boundary?: number } = {}
  let offset = 12
  for (let i = 0; i < count; i++) {
    if (offset + 8 > buffer.length) break
    const type = buffer.readUInt32BE(offset)
    const length = buffer.readUInt32BE(offset + 4)
    if (length < 8 || offset + length > buffer.length) break
    const def = EXTH_TYPES[type]
    if (def) {
      const data = buffer.subarray(offset + 8, offset + length)
      const value =
        def.kind === 'uint'
          ? data.length >= 4
            ? data.readUInt32BE(0)
            : 0
          : unescapeHtml(decodeBytes(data, encoding))
      if (def.name === 'creator') {
        result.creator ??= []
        result.creator.push(value as string)
      } else if (def.name === 'title') result.title = value as string
      else if (def.name === 'boundary') result.boundary = value as number
    }
    offset += length
  }
  return result
}

function readHeaders(record0: Buffer): MobiHeaders {
  const palmdoc = readStruct(PALMDOC_HEADER, record0)
  const mobi = readStruct(MOBI_HEADER, record0)
  if (mobi.magic !== 'MOBI') throw new Error('不是有效的 MOBI/AZW3 文件')
  const encoding = mobi.encoding as number
  const titleBytes = record0.subarray(
    Math.min(mobi.titleOffset, record0.length),
    Math.min(mobi.titleOffset + mobi.titleLength, record0.length)
  )
  const exth = mobi.exthFlag & 0b01000000 ? readExth(record0.subarray(mobi.length + 16), encoding) : null
  const kf8 = mobi.version >= 8 ? readStruct(KF8_HEADER, record0) : null
  const title = exth?.title || decodeBytes(titleBytes, encoding).trim() || null
  return {
    compression: palmdoc.compression,
    numTextRecords: palmdoc.numTextRecords,
    encoding,
    version: mobi.version,
    trailingFlags: mobi.trailingFlags,
    indx: mobi.indx,
    huffcdic: mobi.huffcdic,
    numHuffcdic: mobi.numHuffcdic,
    resourceStart: mobi.resourceStart,
    titleBytes,
    title: title ? unescapeHtml(title) : null,
    author: exth?.creator?.[0] ?? null,
    boundary: exth?.boundary ?? null,
    kf8: kf8
      ? {
          fdst: kf8.fdst,
          numFdst: kf8.numFdst,
          frag: kf8.frag,
          skel: kf8.skel,
          guide: kf8.guide
        }
      : null
  }
}

function stripTrailing(bytes: Uint8Array, flags: number): Uint8Array {
  const multibyte = flags & 1
  const count = countBitsSet(flags >>> 1)
  let array = bytes
  for (let i = 0; i < count; i++) {
    if (array.length === 0) break
    const length = getVarLenFromEnd(array)
    if (length <= 0 || length > array.length) break
    array = array.subarray(0, array.length - length)
  }
  if (multibyte && array.length > 0) {
    const length = (array[array.length - 1] & 0b11) + 1
    if (length <= array.length) array = array.subarray(0, array.length - length)
  }
  return array
}

interface MarkerGroup {
  offset: number
  ids: string[]
}

function insertMarkers(bytes: Buffer | Uint8Array, groups: MarkerGroup[], utf8 = false): Buffer {
  if (groups.length === 0) {
    return Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
  }
  const length = bytes.length
  const align = (offset: number): number => {
    let index = Math.max(0, Math.min(length, offset))
    if (!utf8) return index
    // 避免把 <a> 插进 UTF-8 多字节字符中间：后移到下一个字符起始
    while (index < length && (bytes[index] & 0b11000000) === 0b10000000) index++
    return index
  }
  const sorted = [...groups].sort((a, b) => a.offset - b.offset)
  const parts: Buffer[] = []
  let previous = 0
  for (const group of sorted) {
    const offset = Math.max(previous, align(group.offset))
    if (offset > previous) {
      parts.push(Buffer.from(bytes.subarray(previous, offset)))
    }
    for (const id of group.ids) parts.push(Buffer.from(`<a id="${id}"></a>`, 'latin1'))
    previous = offset
  }
  if (previous < length) parts.push(Buffer.from(bytes.subarray(previous)))
  return Buffer.concat(parts)
}

function makeAnchorId(prefix: 'k' | 'm', index: number): string {
  return `jym-${prefix}${index}`
}

export function parseMobiBuffer(buffer: Buffer): MobiParseResult {
  const pdb = parsePdb(buffer)
  const pdbType = buffer.toString('latin1', 60, 68)
  if (pdbType !== 'BOOKMOBI') throw new Error('不是有效的 MOBI/AZW3 文件')

  const record = (index: number): Buffer => {
    const offsets = pdb.offsets[index]
    if (!offsets) throw new Error('文件损坏：记录索引越界')
    return buffer.subarray(offsets[0], offsets[1])
  }

  let base = 0
  let headers = readHeaders(record(0))
  const encrypted = (index: number): boolean =>
    readStruct(PALMDOC_HEADER, record(index)).encryption !== 0
  if (encrypted(0)) throw new Error('该文件受 DRM 保护，暂不支持')

  // combo 文件：EXTH boundary 指向 KF8 头部记录，优先使用 KF8 正文
  if (headers.version < 8 && headers.boundary != null && headers.boundary < 0xffffffff) {
    try {
      const candidate = readHeaders(record(headers.boundary))
      if (candidate.version >= 8) {
        base = headers.boundary
        headers = candidate
      }
    } catch {
      // 候选 KF8 头不可用，保持传统 MOBI
    }
  }
  if (base !== 0 && encrypted(base)) throw new Error('该文件受 DRM 保护，暂不支持')

  const kind: MobiKind = headers.version >= 8 ? 'kf8' : 'mobi6'

  const loadRecord: LoadRecord = (index) => record(index + base)

  let decompress: (input: Uint8Array) => Uint8Array
  if (headers.compression === 1) decompress = (input) => input
  else if (headers.compression === 2) decompress = decompressPalmDOC
  else if (headers.compression === 17480) {
    decompress = buildHuffCdicDecompress(
      { huffcdic: headers.huffcdic, numHuffcdic: headers.numHuffcdic },
      loadRecord
    )
  } else {
    throw new Error('不支持的 MOBI 压缩方式')
  }

  if (headers.numTextRecords <= 0) throw new Error('文件损坏：缺少正文记录')

  const loadText = (index: number): Uint8Array => {
    const raw = loadRecord(index + 1)
    return decompress(
      stripTrailing(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength), headers.trailingFlags)
    )
  }

  const textChunks: Buffer[] = []
  let totalBytes = 0
  for (let i = 0; i < headers.numTextRecords; i++) {
    const chunk = loadText(i)
    totalBytes += chunk.length
    if (totalBytes > MAX_TEXT_BYTES) throw new Error('文件解压后过大，暂不支持')
    textChunks.push(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength))
  }
  const fullText = Buffer.concat(textChunks)

  const result: MobiParseResult =
    kind === 'kf8' ? buildKf8(fullText, headers, loadRecord) : buildMobi6(fullText, headers, loadRecord)

  result.title = headers.title
  result.author = headers.author
  return result
}

function buildKf8(
  fullText: Buffer,
  headers: MobiHeaders,
  loadRecord: LoadRecord
): MobiParseResult {
  const kf8 = headers.kf8
  if (!kf8) throw new Error('文件损坏：缺少 KF8 头')

  const skelData = getIndexData(kf8.skel, loadRecord)
  const fragData = getIndexData(kf8.frag, loadRecord)
  const skelTable = skelData.table.map(({ name, tagMap }, index) => ({
    index,
    name,
    numFrag: tagMap[1]?.[0] ?? 0,
    offset: tagMap[6]?.[0] ?? 0,
    length: tagMap[6]?.[1] ?? 0
  }))
  const fragTable = fragData.table.map(({ name, tagMap }) => ({
    insertOffset: parseInt(name, 10),
    index: tagMap[4]?.[0] ?? 0,
    offset: tagMap[6]?.[0] ?? 0,
    length: tagMap[6]?.[1] ?? 0
  }))

  interface SectionMeta {
    skel: (typeof skelTable)[number]
    frags: (typeof fragTable)[number][]
    length: number
  }
  const sections: SectionMeta[] = skelTable.reduce<SectionMeta[]>((arr, skel) => {
    const last = arr[arr.length - 1]
    const fragStart = (last as any)?.fragEnd ?? 0
    const fragEnd = fragStart + skel.numFrag
    const frags = fragTable.slice(fragStart, fragEnd)
    const length = skel.length + frags.reduce((sum, frag) => sum + frag.length, 0)
    const section: SectionMeta & { fragEnd: number } = { skel, frags, length, fragEnd }
    arr.push(section)
    return arr
  }, [])

  const toc: MobiTocEntry[] = []
  const offsetsByFid = new Map<number, Map<number, string[]>>()
  let ncxItems: Array<{ node: NcxNode; level: number }> = []
  if (headers.indx < 0xffffffff) {
    try {
      ncxItems = flattenNcx(readNcxTree(headers.indx, loadRecord, 'kf8'))
    } catch {
      ncxItems = []
    }
  }
  ncxItems.forEach(({ node, level }, index) => {
    const anchorId = node.pos ? makeAnchorId('k', index) : null
    toc.push({ title: node.label, level, anchorId })
    if (node.pos && node.pos.kind === 'kf8' && anchorId) {
      let byOff = offsetsByFid.get(node.pos.fid)
      if (!byOff) {
        byOff = new Map()
        offsetsByFid.set(node.pos.fid, byOff)
      }
      const ids = byOff.get(node.pos.off)
      if (ids) ids.push(anchorId)
      else byOff.set(node.pos.off, [anchorId])
    }
  })

  const outputSections: string[] = []
  for (const section of sections) {
    if (section.frags.length === 0) {
      outputSections.push('')
      continue
    }
    const { skel, frags, length } = section
    const raw = fullText.subarray(skel.offset, skel.offset + length)
    let assembled: Buffer = Buffer.from(raw.subarray(0, skel.length))
    const markers: MarkerGroup[] = []
    // 先按原始片段长度拼接，锚点偏移随插入整体平移；
    // 若先插入锚点会改变片段长度，使后续插入点错位并切断多字节字符。
    for (const frag of frags) {
      const insertOffset = frag.insertOffset - skel.offset
      const fragOffset = skel.length + frag.offset
      const fragRaw = Buffer.from(raw.subarray(fragOffset, fragOffset + frag.length))
      const start = Math.max(0, Math.min(assembled.length, insertOffset))
      for (const marker of markers) {
        if (marker.offset >= start) marker.offset += fragRaw.length
      }
      const byOff = offsetsByFid.get(frag.index)
      if (byOff) {
        for (const [off, ids] of byOff) {
          markers.push({ offset: start + Math.min(off, fragRaw.length), ids })
        }
      }
      assembled = Buffer.concat([
        assembled.subarray(0, start),
        fragRaw,
        assembled.subarray(start)
      ])
    }
    if (markers.length > 0) {
      assembled = insertMarkers(assembled, markers, isUtf8Encoding(headers.encoding))
    }
    outputSections.push(decodeBytes(assembled, headers.encoding))
  }

  return {
    kind: 'kf8',
    title: headers.title,
    author: headers.author,
    sections: outputSections,
    skipSections: new Set<number>(),
    toc
  }
}

const PAGE_BREAK = /<\s*(?:mbp:)?pagebreak[^>]*>/gi

function buildMobi6(fullText: Buffer, headers: MobiHeaders, loadRecord: LoadRecord): MobiParseResult {
  const latin = fullText.toString('latin1')

  // guide 目录页（仅用于标记跳过与无 NCX 时的回退）
  let guideTocFilepos: number | null = null
  const guideMatch = /<reference[^>]*type="[^"]*\btoc\b[^"]*"[^>]*filepos=["']?(\d+)/i.exec(latin)
  if (guideMatch) guideTocFilepos = Number(guideMatch[1])

  interface TocSource {
    title: string
    level: number
    anchorId: string | null
    position: number | null
  }
  const tocSource: TocSource[] = []
  if (headers.indx < 0xffffffff) {
    try {
      const items = flattenNcx(readNcxTree(headers.indx, loadRecord, 'mobi6'))
      items.forEach(({ node, level }, index) => {
        const anchorId = node.pos && node.pos.kind === 'filepos' ? makeAnchorId('m', index) : null
        tocSource.push({
          title: node.label,
          level,
          anchorId,
          position: node.pos && node.pos.kind === 'filepos' ? node.pos.value : null
        })
      })
    } catch {
      tocSource.length = 0
    }
  }

  if (tocSource.length === 0 && guideTocFilepos != null) {
    const range = locateSection(latin, guideTocFilepos)
    if (range) {
      const html = decodeBytes(fullText.subarray(range[0], range[1]), headers.encoding)
      const linkRegex = /<a[^>]*filepos=["']?(\d+)[^>]*>([\s\S]*?)<\/a>/gi
      let match: RegExpExecArray | null
      let index = 0
      while ((match = linkRegex.exec(html))) {
        const label = unescapeHtml(match[2].replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim())
        const position = Number(match[1])
        if (label && Number.isFinite(position)) {
          tocSource.push({ title: label, level: 0, anchorId: makeAnchorId('m', index), position })
          index++
        }
      }
    }
  }

  const skipSections = new Set<number>()
  if (guideTocFilepos != null) {
    const sectionIndex = sectionIndexAt(latin, guideTocFilepos)
    if (sectionIndex >= 0) skipSections.add(sectionIndex)
  }

  const groups: MarkerGroup[] = []
  const toc: MobiTocEntry[] = []
  for (const item of tocSource) {
    if (item.anchorId && item.position != null) {
      groups.push({ offset: item.position, ids: [item.anchorId] })
    }
    toc.push({ title: item.title, level: item.level, anchorId: item.anchorId })
  }

  const marked = groups.length > 0 ? insertMarkers(fullText, groups, isUtf8Encoding(headers.encoding)) : fullText
  const markedLatin = marked.toString('latin1')
  const ranges = splitRanges(markedLatin, marked.length)
  const sections = ranges.map(([start, end]) => {
    const html = decodeBytes(marked.subarray(start, end), headers.encoding)
    return html.replace(PAGE_BREAK, '')
  })

  return {
    kind: 'mobi6',
    title: headers.title,
    author: headers.author,
    sections,
    skipSections,
    toc
  }
}

/* 目录定位辅助 */

function splitRanges(latin: string, length: number): Array<[number, number]> {
  const starts: number[] = [0]
  PAGE_BREAK.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = PAGE_BREAK.exec(latin))) starts.push(match.index)
  const ranges: Array<[number, number]> = []
  for (let i = 0; i < starts.length; i++) {
    const end = starts[i + 1] ?? length
    if (end > starts[i]) ranges.push([starts[i], end])
  }
  return ranges
}

function locateSection(latin: string, position: number): [number, number] | null {
  const ranges = splitRanges(latin, latin.length)
  for (const range of ranges) {
    if (position >= range[0] && position < range[1]) return range
  }
  return null
}

function sectionIndexAt(latin: string, position: number): number {
  const ranges = splitRanges(latin, latin.length)
  for (let i = 0; i < ranges.length; i++) {
    if (position >= ranges[i][0] && position < ranges[i][1]) return i
  }
  return -1
}
