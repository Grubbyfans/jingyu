<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import AppIcon from '../common/AppIcon.vue'
import { useReflowStore } from '../../stores/reflow'
import { useUiStore } from '../../stores/ui'
import { COPY } from '@shared/copy'
import { formatBytes } from '../../utils/format'
import type { ReflowEstimate, ReflowRange, ReflowRangeKind } from '@shared/types'

const props = defineProps<{
  bookId: string
  pageCount: number
  currentPage: number
  mode: 'first' | 'regenerate' | 'reocr'
}>()

const emit = defineEmits<{ close: []; started: [] }>()

const reflow = useReflowStore()
const ui = useUiStore()

const rangeKind = ref<ReflowRangeKind>('all')
const startPage = ref(Math.max(1, props.currentPage + 1))
const endPage = ref(Math.max(1, props.pageCount))
const estimate = ref<ReflowEstimate | null>(null)
const busy = ref(false)
const error = ref<string | null>(null)
let token = 0
let timer: number | null = null

const range = computed<ReflowRange>(() => {
  if (rangeKind.value === 'all') return { kind: 'all' }
  if (rangeKind.value === 'from-current') {
    return { kind: 'from-current', startPage: startPage.value - 1 }
  }
  return {
    kind: 'range',
    startPage: startPage.value - 1,
    endPage: endPage.value - 1
  }
})

const detecting = computed(() => reflow.detecting.get(props.bookId) === true)
const detectInfo = computed(() => reflow.detectProgress.get(props.bookId) ?? { done: 0, total: 0 })
const detectPercent = computed(() => {
  const total = detectInfo.value.total
  if (!detecting.value || total <= 0) return 0
  return Math.min(99, Math.round((detectInfo.value.done / total) * 100))
})

const pageTotal = computed(() => {
  const value = estimate.value
  if (!value) return 0
  return value.pages
})

const title = computed(() => {
  if (props.mode === 'reocr') return '重新识别文字'
  if (props.mode === 'regenerate') return '重新生成重排'
  return COPY.reflow.generateTitle
})

const startLabel = computed(() => {
  if (props.mode === 'reocr') return '开始重新识别'
  const value = estimate.value
  if (value && value.detected && value.ocrPages > 0) return COPY.reflow.startOcr
  return COPY.reflow.start
})

const diskWarning = computed(() => {
  const value = estimate.value
  if (!value || !value.detected) return ''
  if (value.enough) return ''
  return COPY.reflow.diskInsufficient
    .replace('{need}', formatBytes(value.requiredBytes))
    .replace('{free}', formatBytes(value.freeBytes))
})

function scheduleDetect(): void {
  if (timer !== null) window.clearTimeout(timer)
  timer = window.setTimeout(() => {
    timer = null
    void runDetect()
  }, 260)
}

async function runDetect(): Promise<void> {
  const current = ++token
  error.value = null
  estimate.value = null
  try {
    await reflow.detect(props.bookId, range.value)
    if (current !== token) return
    const result = await reflow.estimate(props.bookId, range.value)
    if (current !== token) return
    estimate.value = result
  } catch (err) {
    if (current !== token) return
    error.value = (err as Error).message || COPY.reflow.detectFailed
  }
}

watch([rangeKind, startPage, endPage], () => {
  if (rangeKind.value === 'range' && startPage.value > endPage.value) {
    endPage.value = startPage.value
  }
  scheduleDetect()
})

async function start(): Promise<void> {
  if (busy.value) return
  if (range.value.kind === 'range' && startPage.value > endPage.value) {
    error.value = COPY.reflow.rangeInvalid
    return
  }
  busy.value = true
  error.value = null
  try {
    if (props.mode === 'reocr') {
      await window.api.reflow.cleanupOcr(props.bookId)
    }
    await reflow.start(props.bookId, { range: range.value, forceOcr: props.mode === 'reocr' })
    ui.toast(COPY.reflow.jobStarted, 'success')
    emit('started')
  } catch (err) {
    const message = (err as Error).message || COPY.reflow.startFailed
    error.value = message
    ui.toast(message, 'error', 5200)
  } finally {
    busy.value = false
  }
}

onMounted(() => {
  scheduleDetect()
})

onUnmounted(() => {
  token++
  if (timer !== null) window.clearTimeout(timer)
})
</script>

<template>
  <Teleport to="body">
    <div class="reflow-overlay" @mousedown.self="emit('close')">
      <div class="reflow-card" role="dialog" aria-modal="true" @mousedown.stop>
        <div class="rf-head">
          <div>
            <div class="rf-title">{{ title }}</div>
            <div class="rf-sub">{{ COPY.reflow.generateSub }}</div>
          </div>
          <button class="rf-close" :aria-label="COPY.reflow.close" @click="emit('close')">
            <AppIcon name="close" :size="15" />
          </button>
        </div>

        <div class="rf-section">
          <div class="rf-label">{{ COPY.reflow.rangeLabel }}</div>
          <div class="rf-seg">
            <button
              class="rf-seg-btn"
              :class="{ on: rangeKind === 'all' }"
              data-reflow-range="all"
              @click="rangeKind = 'all'"
            >
              {{ COPY.reflow.rangeAll }}
            </button>
            <button
              class="rf-seg-btn"
              :class="{ on: rangeKind === 'from-current' }"
              data-reflow-range="current"
              @click="rangeKind = 'from-current'"
            >
              {{ COPY.reflow.rangeFromCurrent }}
            </button>
            <button
              class="rf-seg-btn"
              :class="{ on: rangeKind === 'range' }"
              data-reflow-range="custom"
              @click="rangeKind = 'range'"
            >
              {{ COPY.reflow.rangeCustom }}
            </button>
          </div>

          <div v-if="rangeKind !== 'all'" class="rf-pages">
            <label class="rf-page-field">
              <span>{{ COPY.reflow.fromPage }}</span>
              <input
                v-model.number="startPage"
                class="rf-input"
                type="number"
                min="1"
                :max="pageCount"
                data-reflow-start
              />
            </label>
            <label v-if="rangeKind === 'range'" class="rf-page-field">
              <span>{{ COPY.reflow.toPage }}</span>
              <input
                v-model.number="endPage"
                class="rf-input"
                type="number"
                min="1"
                :max="pageCount"
                data-reflow-end
              />
            </label>
            <span class="rf-page-total">/ {{ pageCount }}</span>
          </div>
        </div>

        <div class="rf-stats">
          <div class="rf-stat">
            <span>{{ COPY.reflow.totalPages }}</span>
            <strong v-if="estimate">{{ pageTotal }} {{ COPY.reflow.dataPages }}</strong>
            <strong v-else class="pending">{{ COPY.reflow.pendingDetect }}</strong>
          </div>
          <div class="rf-stat">
            <span>{{ COPY.reflow.textPages }}</span>
            <strong v-if="estimate?.detected">{{ estimate.textPages }}</strong>
            <strong v-else class="pending">{{ COPY.reflow.pendingDetect }}</strong>
          </div>
          <div class="rf-stat">
            <span>{{ COPY.reflow.ocrPages }}</span>
            <strong v-if="estimate?.detected">{{ estimate.ocrPages }}</strong>
            <strong v-else class="pending">{{ COPY.reflow.pendingDetect }}</strong>
          </div>
          <div class="rf-stat">
            <span>{{ COPY.reflow.estimatedSize }}</span>
            <strong v-if="estimate?.detected">{{ formatBytes(estimate.estimatedBytes) }}</strong>
            <strong v-else class="pending">{{ COPY.reflow.pendingDetect }}</strong>
          </div>
          <div class="rf-stat">
            <span>{{ COPY.reflow.diskFree }}</span>
            <strong>{{ estimate ? formatBytes(estimate.freeBytes) : COPY.reflow.pendingDetect }}</strong>
          </div>
        </div>

        <div v-if="detecting" class="rf-detect">
          <div class="rf-detect-line">
            <span>{{ COPY.reflow.detecting }}</span>
            <span v-if="detectInfo.total > 0">{{ detectPercent }}%</span>
          </div>
          <div class="rf-progress"><span :style="{ width: `${detectPercent}%` }" /></div>
        </div>

        <div v-if="diskWarning" class="rf-warning">{{ diskWarning }}</div>
        <div v-else-if="estimate?.detected" class="rf-disk-ok">
          {{ COPY.reflow.diskEnough }} · {{ formatBytes(estimate.requiredBytes) }}
        </div>
        <div v-if="error" class="rf-error">{{ error }}</div>

        <div class="rf-actions">
          <button class="btn" @click="emit('close')">{{ COPY.reflow.cancel }}</button>
          <button
            class="btn primary"
            :disabled="busy || detecting || !estimate || !estimate.detected || !estimate.enough"
            data-reflow-start-submit
            @click="start"
          >
            {{ busy ? COPY.reflow.detecting : startLabel }}
          </button>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.reflow-overlay {
  position: fixed;
  inset: 0;
  z-index: var(--z-dialog);
  background: var(--bg-overlay);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  animation: rf-fade 140ms var(--ease);
}
.reflow-card {
  width: min(520px, 100%);
  max-height: min(86vh, 720px);
  overflow-y: auto;
  background: var(--bg-elevated);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-lg);
  padding: 20px;
  animation: rf-pop 160ms var(--ease);
}
.rf-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}
.rf-title {
  font-size: var(--text-md);
  font-weight: 620;
  color: var(--text-primary);
}
.rf-sub {
  margin-top: 6px;
  font-size: var(--text-xs);
  line-height: 1.65;
  color: var(--text-secondary);
}
.rf-close {
  width: 26px;
  height: 26px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 7px;
  color: var(--text-tertiary);
}
.rf-close:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}
.rf-section {
  margin-top: 18px;
}
.rf-label {
  font-size: var(--text-xs);
  color: var(--text-tertiary);
  margin-bottom: 8px;
}
.rf-seg {
  display: inline-flex;
  padding: 3px;
  gap: 2px;
  background: var(--bg-subtle);
  border-radius: 9px;
}
.rf-seg-btn {
  height: 28px;
  padding: 0 14px;
  border-radius: 7px;
  font-size: var(--text-xs);
  color: var(--text-secondary);
}
.rf-seg-btn:hover {
  color: var(--text-primary);
}
.rf-seg-btn.on {
  background: var(--bg-elevated);
  color: var(--text-primary);
  box-shadow: var(--shadow-sm);
}
.rf-pages {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-top: 12px;
}
.rf-page-field {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: var(--text-xs);
  color: var(--text-secondary);
}
.rf-input {
  width: 84px;
  height: 30px;
  padding: 0 9px;
  border-radius: 7px;
  border: 1px solid var(--border);
  background: var(--bg-input);
  color: var(--text-primary);
  font-size: var(--text-sm);
}
.rf-page-total {
  font-size: var(--text-xs);
  color: var(--text-tertiary);
}
.rf-stats {
  margin-top: 18px;
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px 14px;
  padding: 12px 14px;
  border-radius: var(--radius-md);
  background: var(--bg-subtle);
}
.rf-stat {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  font-size: var(--text-xs);
  color: var(--text-secondary);
}
.rf-stat strong {
  font-weight: 600;
  color: var(--text-primary);
}
.rf-stat .pending {
  color: var(--text-tertiary);
  font-weight: 500;
}
.rf-detect {
  margin-top: 12px;
}
.rf-detect-line {
  display: flex;
  justify-content: space-between;
  font-size: var(--text-2xs);
  color: var(--text-tertiary);
  margin-bottom: 6px;
}
.rf-progress {
  height: 4px;
  border-radius: 4px;
  background: var(--bg-subtle);
  overflow: hidden;
}
.rf-progress span {
  display: block;
  height: 100%;
  background: var(--accent);
  transition: width 160ms linear;
}
.rf-warning {
  margin-top: 12px;
  padding: 9px 12px;
  border-radius: var(--radius-md);
  background: var(--danger-soft);
  color: var(--danger);
  font-size: var(--text-xs);
  line-height: 1.6;
}
.rf-disk-ok {
  margin-top: 10px;
  font-size: var(--text-2xs);
  color: var(--text-tertiary);
}
.rf-error {
  margin-top: 10px;
  padding: 9px 12px;
  border-radius: var(--radius-md);
  background: var(--danger-soft);
  color: var(--danger);
  font-size: var(--text-xs);
  line-height: 1.6;
  word-break: break-word;
}
.rf-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 20px;
}
@keyframes rf-fade {
  from {
    opacity: 0;
  }
  to {
    opacity: 1;
  }
}
@keyframes rf-pop {
  from {
    opacity: 0;
    transform: translateY(6px) scale(0.99);
  }
  to {
    opacity: 1;
    transform: none;
  }
}
</style>
