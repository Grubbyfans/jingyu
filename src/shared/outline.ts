export const OUTLINE_MAX_LEVEL = 6
export const OUTLINE_STATE_VERSION = 1

export interface OutlineNode {
  id: string
  title: string
  /** 1-based display depth, normalized to 1..OUTLINE_MAX_LEVEL */
  level: number
  pageLabel?: string
  disabled?: boolean
  children: OutlineNode[]
}

export interface OutlineInputNode {
  id: string
  title: string
  pageLabel?: string
  disabled?: boolean
  children?: OutlineInputNode[]
}

export interface FlatOutlineEntry {
  id: string
  title: string
  level?: number | null
  pageLabel?: string
  disabled?: boolean
}

export interface OutlineRow {
  node: OutlineNode
  /** 0-based depth, matching node.level - 1 */
  depth: number
  hasChildren: boolean
  collapsed: boolean
}

export function normalizeOutlineLevel(value: unknown): number {
  const numeric = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(numeric)) return 1
  const level = Math.floor(numeric)
  if (level < 1) return 1
  return Math.min(OUTLINE_MAX_LEVEL, level)
}

function makeNode(
  entry: Pick<OutlineInputNode, 'id' | 'title' | 'pageLabel' | 'disabled'>,
  level: number
): OutlineNode {
  return {
    id: entry.id,
    title: entry.title,
    level,
    pageLabel: entry.pageLabel,
    disabled: entry.disabled,
    children: []
  }
}

/**
 * Build a tree from an ordered flat outline list. Missing/invalid levels
 * default to 1, levels deeper than OUTLINE_MAX_LEVEL are capped, and skipped
 * levels attach to the nearest legal ancestor (1 -> 3 becomes depth 2).
 */
export function buildOutlineFromFlat(entries: readonly FlatOutlineEntry[]): OutlineNode[] {
  const roots: OutlineNode[] = []
  const stack: OutlineNode[] = []
  for (const entry of entries) {
    const requested = normalizeOutlineLevel(entry.level)
    const depth = Math.min(requested, stack.length + 1, OUTLINE_MAX_LEVEL)
    stack.length = depth - 1
    const node = makeNode(entry, depth)
    const parent = depth > 1 ? stack[depth - 2] : null
    if (parent) parent.children.push(node)
    else roots.push(node)
    stack.push(node)
  }
  return roots
}

/**
 * Normalize a nested outline tree (e.g. PDF.js getOutline) into the shared
 * shape. Depth is capped at OUTLINE_MAX_LEVEL; deeper children are flattened
 * as siblings at the maximum level instead of producing invalid depths.
 */
export function normalizeOutlineTree(input: readonly OutlineInputNode[]): OutlineNode[] {
  const roots: OutlineNode[] = []
  const seen = new Set<OutlineInputNode>()
  const walk = (
    items: readonly OutlineInputNode[],
    level: number,
    target: OutlineNode[]
  ): void => {
    const depth = Math.min(level, OUTLINE_MAX_LEVEL)
    for (const item of items) {
      if (seen.has(item)) continue
      seen.add(item)
      const node = makeNode(item, depth)
      target.push(node)
      if (!item.children?.length) continue
      if (depth < OUTLINE_MAX_LEVEL) {
        walk(item.children, depth + 1, node.children)
      } else {
        walk(item.children, depth, target)
      }
    }
  }
  walk(input, 1, roots)
  return roots
}

export function flattenOutlineRows(
  nodes: readonly OutlineNode[],
  collapsed: ReadonlySet<string>
): OutlineRow[] {
  const rows: OutlineRow[] = []
  const walk = (items: readonly OutlineNode[]): void => {
    for (const node of items) {
      const hasChildren = node.children.length > 0
      const isCollapsed = hasChildren && collapsed.has(node.id)
      rows.push({ node, depth: Math.max(0, node.level - 1), hasChildren, collapsed: isCollapsed })
      if (hasChildren && !isCollapsed) walk(node.children)
    }
  }
  walk(nodes)
  return rows
}

export function filterOutlineTree(
  nodes: readonly OutlineNode[],
  query: string
): OutlineNode[] {
  const keyword = query.trim().toLocaleLowerCase()
  if (!keyword) return nodes as OutlineNode[]
  const walk = (items: readonly OutlineNode[]): OutlineNode[] => {
    const matched: OutlineNode[] = []
    for (const node of items) {
      const selfMatch = node.title.toLocaleLowerCase().includes(keyword)
      const children = walk(node.children)
      if (!selfMatch && children.length === 0) continue
      matched.push({ ...node, children })
    }
    return matched
  }
  return walk(nodes)
}

export function outlineAncestorIds(nodes: readonly OutlineNode[], id: string): string[] {
  const path: string[] = []
  const walk = (items: readonly OutlineNode[], ancestors: string[]): boolean => {
    for (const node of items) {
      if (node.id === id) {
        path.push(...ancestors)
        return true
      }
      if (node.children.length > 0 && walk(node.children, [...ancestors, node.id])) return true
    }
    return false
  }
  walk(nodes, [])
  return path
}

export function collectOutlineIds(nodes: readonly OutlineNode[]): Set<string> {
  const ids = new Set<string>()
  const walk = (items: readonly OutlineNode[]): void => {
    for (const node of items) {
      ids.add(node.id)
      if (node.children.length > 0) walk(node.children)
    }
  }
  walk(nodes)
  return ids
}

export function buildOutlineStorageKey(
  kind: 'pdf' | 'reflow',
  bookId: string,
  artifactVersion?: string | null
): string {
  const book = encodeURIComponent(bookId)
  if (kind === 'pdf') return `jingyu.outline.v${OUTLINE_STATE_VERSION}:pdf:${book}`
  const version = encodeURIComponent(artifactVersion || 'none')
  return `jingyu.outline.v${OUTLINE_STATE_VERSION}:reflow:${book}:${version}`
}

export function serializeOutlineCollapsed(collapsed: Iterable<string>): string {
  const ids = Array.from(new Set(collapsed)).sort()
  return JSON.stringify({ version: OUTLINE_STATE_VERSION, collapsed: ids })
}

export function parseOutlineCollapsed(raw: string | null | undefined): string[] {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object') return []
    const record = parsed as { version?: unknown; collapsed?: unknown }
    if (record.version !== OUTLINE_STATE_VERSION || !Array.isArray(record.collapsed)) return []
    const result: string[] = []
    const seen = new Set<string>()
    for (const item of record.collapsed) {
      if (typeof item !== 'string' || !item || seen.has(item)) continue
      seen.add(item)
      result.push(item)
      if (result.length >= 20000) break
    }
    return result
  } catch {
    return []
  }
}
