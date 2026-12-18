// Run the compiled CommonJS Pi bundle in Electron with a disposable profile.
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { spawnSync } = require('node:child_process')
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'appgacha-pi-test-'))
try {
  const env = { ...process.env, APPGACHA_PI_TEST_ROOT: root }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.APPGACHA_BUILD_DRIVER
  const child = spawnSync(require('electron'), [path.join(__dirname, 'pi-electron-fixture.cjs')], {
    stdio: 'inherit', env, timeout: 120000
  })
  if (child.error) throw child.error
  process.exitCode = child.status ?? 1
} finally {
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 })
}
