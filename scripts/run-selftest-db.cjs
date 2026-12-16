const { spawnSync } = require('child_process')
const path = require('path')

const electron = require('electron')
const target = path.join(__dirname, '..', 'out', 'selftest-db.cjs')
const result = spawnSync(electron, [target], {
  stdio: 'inherit',
  env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
})
if (result.error) {
  console.error(result.error)
  process.exit(1)
}
process.exit(result.status ?? 1)
