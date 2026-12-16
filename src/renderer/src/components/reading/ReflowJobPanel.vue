<script setup lang="ts">
import { computed } from 'vue'
import AppIcon from '../common/AppIcon.vue'
import { useReflowStore } from '../../stores/reflow'
import { useUiStore } from '../../stores/ui'
import { COPY } from '@shared/copy'
import type { ReflowStatus } from '@shared/types'

const props = defineProps<{ status: ReflowStatus }>()
const emit = defineEmits<{ close: []; openReading: [] }>()

const reflow = useReflowStore()
const ui = useUiStore()

const job = computed(() => props.status.job)
const total = computed(() => job.value?.total ?? 0)
const done = computed(() => job.value?.processed ?? 0)
const percent = computed(() => (total.value > 0 ? Math.min(100, Math.round((done.value / total.value) * 100)) : 0))
const running = computed(() => job.value?.status === 'running' || job.value?.status === 'queued')
const paused = computed(() => job.value?.status === 'paused')
const failed = computed(() => job.value?.status === 'failed')
const canRetry = computed(
  () => !!job.value && (job.value.failedPages > 0 || failed.value)
)

const statusLabel = computed(() => {
  const value = job.value?.status
  if (!value) return ''
  if (value === 'running') return COPY.reflow.jobRunning
  if (value === 'queued') return COPY.reflow.jobQueued
  if (value === 'paused') return COPY.reflow.jobPaused
  if (value === 'completed') return COPY.reflow.jobCompleted
  if (value === 'partial') return COPY.reflow.jobPartial
  if (value === 'failed') return COPY.reflow.jobFailed
  return COPY.reflow.jobCanceled
})

async function pause(): Promise<void> {
  await reflow.pause(props.status.bookId)
  ui.toast(COPY.reflow.jobPausedToast)
}

async function resume(): Promise<void> {
  await reflow.resume(props.status.bookId)
  ui.toast(COPY.reflow.jobResumedToast)
}

async function cancel(): Promise<void> {
  const ok = await ui.confirm({
    title: COPY.reflow.jobCancel,
    message: COPY.reflow.jobCanceledToast,
    confirmText: COPY.reflow.jobCancel,
    danger: true
  })
  if (!ok) return
  await reflow.cancel(props.status.bookId)
  ui.toast(COPY.reflow.jobCanceledToast)
}

async function retry(): Promise<void> {
  try {
    await reflow.retry(props.status.bookId)
    ui.toast(COPY.reflow.jobStarted, 'success')
  } catch (error) {
    ui.toast((error as Error).message, 'error', 5000)
  }
}

function backToReading(): void {
  if (props.status.hasArtifact) emit('openReading')
  emit('close')
}
</script>

<template>
  <Teleport to="body">
    <div class="job-layer" @mousedown.self="emit('close')">
      <div class="job-pop" role="dialog" :aria-label="COPY.reflow.jobDetail" @mousedown.stop>
        <div class="job-head">
          <div class="job-title">{{ COPY.reflow.jobDetail }}</div>
          <button class="job-close" :aria-label="COPY.reflow.close" @click="emit('close')">
            <AppIcon name="close" :size="14" />
          </button>
        </div>

        <template v-if="job">
          <div class="job-state">
            <span class="job-dot" :class="job.status" />
            <span>{{ statusLabel }}</span>
            <span v-if="job.status === 'running' && job.cursor <= job.rangeEnd" class="job-current">
              {{ COPY.reflow.jobCurrent(job.cursor + 1) }}
            </span>
          </div>
          <div class="job-progress">
            <div class="job-progress-line">
              <span>{{ COPY.reflow.jobProgress(done, total) }}</span>
              <span>{{ percent }}%</span>
            </div>
            <div class="job-bar"><span :style="{ width: `${percent}%` }" /></div>
          </div>
          <div v-if="job.targetPages && job.targetPages.length > 0" class="job-targets">
            {{ COPY.reflow.jobLocalRetry(job.targetPages.length) }} · {{ COPY.reflow.jobLocalPages(job.targetPages) }}
          </div>
          <div class="job-metrics">
            <span v-if="job.ocrPages > 0">{{ COPY.reflow.jobOcr(job.ocrPages) }}</span>
            <span v-if="job.failedPages > 0" class="warn">{{ COPY.reflow.jobFailedPages(job.failedPages) }}</span>
            <span v-if="job.lowConfPages > 0">{{ COPY.reflow.jobLowConf(job.lowConfPages) }}</span>
          </div>
          <div v-if="job.error" class="job-error">{{ COPY.reflow.jobError(job.error) }}</div>
          <div class="job-actions">
            <button v-if="running" class="btn sm" @click="pause">{{ COPY.reflow.jobPause }}</button>
            <button v-if="paused" class="btn sm primary" @click="resume">
              {{ COPY.reflow.jobResume }}
            </button>
            <button v-if="running || paused" class="btn sm" @click="cancel">
              {{ COPY.reflow.jobCancel }}
            </button>
            <button v-if="canRetry && !running" class="btn sm" @click="retry">
              {{ COPY.reflow.jobRetry }}
            </button>
          </div>
        </template>
        <div v-else class="job-empty">{{ COPY.reflow.noArtifact }}</div>

        <button v-if="status.hasArtifact" class="job-back" @click="backToReading">
          <AppIcon name="bookOpen" :size="14" />
          {{ COPY.reflow.backReading }}
        </button>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.job-layer {
  position: fixed;
  inset: 0;
  z-index: var(--z-menu);
  background: transparent;
}
.job-pop {
  position: fixed;
  top: 64px;
  left: 84px;
  width: 316px;
  padding: 14px;
  background: var(--bg-elevated);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-lg);
  animation: job-in 140ms var(--ease);
}
.job-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.job-title {
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--text-primary);
}
.job-close {
  width: 24px;
  height: 24px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 6px;
  color: var(--text-tertiary);
}
.job-close:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}
.job-state {
  display: flex;
  align-items: center;
  gap: 7px;
  margin-top: 10px;
  font-size: var(--text-xs);
  color: var(--text-secondary);
}
.job-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--text-tertiary);
}
.job-dot.running {
  background: var(--accent);
  animation: job-pulse 1.2s ease-in-out infinite;
}
.job-dot.paused {
  background: #d9a441;
}
.job-dot.failed {
  background: var(--danger);
}
.job-dot.completed {
  background: #57c98a;
}
.job-dot.partial {
  background: #d9a441;
}
.job-current {
  margin-left: auto;
  font-size: var(--text-2xs);
  color: var(--text-tertiary);
}
.job-progress {
  margin-top: 10px;
}
.job-progress-line {
  display: flex;
  justify-content: space-between;
  font-size: var(--text-2xs);
  color: var(--text-tertiary);
  margin-bottom: 5px;
}
.job-bar {
  height: 4px;
  border-radius: 4px;
  background: var(--bg-subtle);
  overflow: hidden;
}
.job-bar span {
  display: block;
  height: 100%;
  background: var(--accent);
  transition: width 180ms linear;
}
.job-targets {
  margin-top: 10px;
  font-size: var(--text-2xs);
  line-height: 1.6;
  color: var(--text-secondary);
  word-break: break-word;
}
.job-metrics {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  margin-top: 10px;
  font-size: var(--text-2xs);
  color: var(--text-tertiary);
}
.job-metrics .warn {
  color: var(--danger);
}
.job-error {
  margin-top: 10px;
  padding: 8px 10px;
  border-radius: var(--radius-md);
  background: var(--danger-soft);
  color: var(--danger);
  font-size: var(--text-2xs);
  line-height: 1.55;
  word-break: break-word;
}
.job-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 12px;
}
.job-back {
  margin-top: 14px;
  width: 100%;
  height: 32px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  border-radius: var(--radius-md);
  border: 1px solid var(--border);
  background: var(--bg-subtle);
  color: var(--text-secondary);
  font-size: var(--text-xs);
}
.job-back:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}
.job-empty {
  margin-top: 12px;
  font-size: var(--text-xs);
  color: var(--text-tertiary);
}
@keyframes job-in {
  from {
    opacity: 0;
    transform: translateY(-4px);
  }
  to {
    opacity: 1;
    transform: none;
  }
}
@keyframes job-pulse {
  0%,
  100% {
    opacity: 1;
  }
  50% {
    opacity: 0.35;
  }
}
</style>
