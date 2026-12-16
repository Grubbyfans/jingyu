/* 两阶段运行重排崩溃恢复 E2E：
 * 1) start 阶段启动任务并在处理若干页后强杀主进程；
 * 2) resume 阶段复用同一隔离数据目录，验证任务自动恢复。
 * 退出时清理临时数据目录（设置 E2E_KEEP=1 可保留用于排查）。
 */
const { spawnSync } = require('child_process')
const fs = require('fs')
const os = require('os')
const path = require('path')

const projectDir = path.join(__dirname, '..')
const electron = require('electron')
const script = path.join(__dirname, 'e2e-reflow-crash.cjs')
const userData =
  process.env.E2E_REFLOW_CRASH_DIR || path.join(os.tmpdir(), 'jingyu-e2e-reflow-crash')
const fixturePdfPath = path.join(os.tmpdir(), 'jingyu-e2e-reflow-crash-fallback.pdf')

function cleanup() {
  if (process.env.E2E_KEEP === '1') return
  try {
    fs.rmSync(userData, { recursive: true, force: true })
    fs.rmSync(fixturePdfPath, { force: true })
  } catch {
    /* ignore */
  }
}

function run(phase) {
  const result = spawnSync(electron, [script], {
    stdio: 'inherit',
    env: { ...process.env, CRASH_PHASE: phase, E2E_REFLOW_CRASH_DIR: userData }
  })
  if (result.error) throw result.error
  return result
}

cleanup()
let code = 1
try {
  const start = run('start')
  const killed = start.signal === 'SIGKILL' || start.status === null
  if (!killed) {
    console.error('REFLOW CRASH E2E FAIL: start phase did not crash as expected', {
      status: start.status,
      signal: start.signal
    })
  } else {
    console.log('[reflow-crash] start phase killed as expected; resuming')
    const resume = run('resume')
    code = resume.status === 0 ? 0 : 1
  }
} catch (error) {
  console.error('REFLOW CRASH E2E ERROR', error)
  code = 1
}
cleanup()
process.exit(code)
