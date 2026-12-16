import type { ContentWidth, OutputSpeed, Settings } from './types'

export const APP_NAME = 'JingYu'
export const APP_VERSION = '0.1.0'
export const APP_ID = 'com.jingyu.reader'
export const APP_DATA_DIR = 'JingYu'
export const MAX_APP_DISPLAY_NAME = 20

export function normalizeAppDisplayName(value: unknown): string {
  const raw = typeof value === 'string' ? value.trim() : ''
  const name = Array.from(raw).slice(0, MAX_APP_DISPLAY_NAME).join('')
  return name || APP_NAME
}

export const CHUNK_SIZE_OPTIONS = [200, 300, 500, 800, 1000, 1500] as const
export const DEFAULT_CHUNK_SIZE = 500

export interface SpeedPreset {
  key: OutputSpeed
  label: string
  /** characters per second */
  cps: number | null
  hint: string
}

export const SPEED_PRESETS: SpeedPreset[] = [
  { key: 'instant', label: '瞬时', cps: null, hint: '一次显示全部' },
  { key: 'slow', label: '慢速', cps: 22, hint: '约 22 字/秒' },
  { key: 'normal', label: '标准', cps: 65, hint: '约 65 字/秒' },
  { key: 'fast', label: '快速', cps: 140, hint: '约 140 字/秒' },
  { key: 'custom', label: '自定义', cps: null, hint: '在输出设置中调整' }
]

export interface ResponseStyle {
  key: 'concise' | 'standard' | 'detailed'
  label: string
  size: number
  hint: string
}

export const RESPONSE_STYLES: ResponseStyle[] = [
  { key: 'concise', label: '精简', size: 300, hint: '约 300 字 / 次' },
  { key: 'standard', label: '标准', size: 500, hint: '约 500 字 / 次' },
  { key: 'detailed', label: '详尽', size: 900, hint: '约 900 字 / 次' }
]

export interface ContentWidthOption {
  key: ContentWidth
  label: string
  px: number | null
}

export const CONTENT_WIDTHS: ContentWidthOption[] = [
  { key: 'compact', label: '紧凑', px: 620 },
  { key: 'standard', label: '标准', px: 780 },
  { key: 'wide', label: '宽屏', px: 960 },
  { key: 'auto', label: '自动适应', px: null }
]

/** 2: 默认正文宽度由固定的“标准”改为“自动适应”，旧配置在读取时迁移 */
export const SETTINGS_VERSION = 2

export const TXT_ENCODINGS = [
  { key: 'utf8', label: 'UTF-8' },
  { key: 'utf8-bom', label: 'UTF-8 BOM' },
  { key: 'gbk', label: 'GBK' },
  { key: 'gb18030', label: 'GB18030' },
  { key: 'utf16le', label: 'UTF-16 LE' },
  { key: 'utf16be', label: 'UTF-16 BE' },
  { key: 'big5', label: 'Big5' }
]

export const HISTORY_RETENTION_OPTIONS = [5, 10, 20, 50] as const
export const DEFAULT_HISTORY_RETENTION = 10
export const BACKUP_RETENTION_OPTIONS = [3, 5, 10, 20] as const
export const DEFAULT_BACKUP_RETENTION = 5

export const DEFAULT_SETTINGS: Settings = {
  theme: 'system',
  appDisplayName: APP_NAME,
  chunkSize: DEFAULT_CHUNK_SIZE,
  outputSpeed: 'normal',
  customSpeed: 90,
  thinkingDelay: true,
  defaultPrompt: '继续',
  fontSize: 15,
  lineHeight: 1.75,
  contentWidth: 'auto',
  defaultConversationTitle: '新会话',
  sidebarCollapsed: false,
  sidebarWidth: 256,
  lastConversationId: null,
  windowBounds: null,
  hasSeenWelcome: false,
  historyRetentionTurns: DEFAULT_HISTORY_RETENTION,
  backupRetention: DEFAULT_BACKUP_RETENTION,
  pinnedOpen: true,
  projectsOpen: true,
  recentOpen: true,
  archivedOpen: false,
  collapsedProjects: [],
  settingsVersion: SETTINGS_VERSION
}

export const MAX_IMPORT_FILE_MB = 200

export const PDF_MIN_SCALE = 0.3
export const PDF_MAX_SCALE = 5
export const PDF_DPR_CAP = 2
export const PDF_MAX_CANVAS_PIXELS = 16_000_000
export const PDF_RANGE_CHUNK = 262144
export const PDF_MAX_RANGE_BYTES = 32 * 1024 * 1024
export const PDF_THUMBNAIL_WIDTH = 240

/** 重排与 OCR 参数：默认 200 DPI、CPU 推理、单任务单页处理 */
export const REFLOW_ALGORITHM_VERSION = 'reflow-3'
export const REFLOW_TEXT_ENGINE = 'pdfjs-text-v2'
export const REFLOW_OCR_ENGINE = 'ppocr-v6-small'
export const REFLOW_OCR_ENGINE_TAG = 'ppocr-v6-small@200dpi-v2'
export const REFLOW_OCR_DPI = 200
export const REFLOW_IMAGE_DPI = 130
export const REFLOW_LOW_CONFIDENCE = 0.75
export const REFLOW_MAX_PAGE_IMAGES = 3
export const REFLOW_WORKER_RESTART_PAGES = 120
export const REFLOW_MAX_CONSECUTIVE_FAILURES = 15
/** 每页临时文件与数据库写入的安全余量 */
export const REFLOW_DISK_MARGIN_BYTES = 30 * 1024 * 1024
export const OCR_PAGE_ESTIMATE_BYTES = 240 * 1024
export const REFLOW_PAGE_ESTIMATE_BYTES = 90 * 1024
/** 隐藏渲染窗口：请求超时、复用与内存回收 */
export const REFLOW_RENDER_OPEN_TIMEOUT_MS = 60_000
export const REFLOW_REGION_TIMEOUT_MS = 30_000
export const REFLOW_PAGE_RENDER_TIMEOUT_MS = 90_000
export const REFLOW_RENDERER_RECYCLE_RENDERS = 48
export const REFLOW_RENDERER_MEMORY_LIMIT_MB = 640
export const MIN_SIDEBAR_WIDTH = 224
export const MAX_SIDEBAR_WIDTH = 420
export const DEFAULT_SIDEBAR_WIDTH = 256
