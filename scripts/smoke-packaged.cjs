const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const release = process.argv[2] ? path.resolve(process.argv[2]) : path.join(__dirname, '..', 'release')
const executables = {
  darwin: 'mac-arm64/AppGacha.app/Contents/MacOS/AppGacha',
  win32: 'win-unpacked/AppGacha.exe',
}

function main() {
  const executable = executables[process.platform]
  if (!executable) throw new Error(`Unsupported smoke platform: ${process.platform}`)

  const resources = process.platform === 'darwin' ? 'mac-arm64/AppGacha.app/Contents/Resources' : 'win-unpacked/resources'
  require('./check-desktop-scope.cjs')(path.join(release, resources, 'app.asar'))
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'appgacha-packaged-smoke-'))
  try {
    const userData = path.join(root, 'profile')
    const egg = path.join(userData, 'eggs', 'release-smoke.gacha')
    fs.mkdirSync(egg, { recursive: true })
    fs.mkdirSync(path.join(root, 'dist'))
    fs.writeFileSync(path.join(egg, 'manifest.json'), JSON.stringify({
      eggId: 'b24e4873-5a3a-4e44-8df8-a3c0fee26290',
      name: 'Release Smoke Test',
      version: '1.0.0',
      hostApiVersion: '1',
      permissions: ['storage', 'db', 'fs', 'schedule'],
    }))
    fs.writeFileSync(path.join(egg, 'index.html'), '<!doctype html><html lang="en"><title>Release Smoke Test</title><body><main>AppGacha</main></body></html>')

    const saved = ['wishboard.json', 'wishboard-build.json'].map(name => path.join(userData, name))
    for (const file of saved) fs.writeFileSync(file, '{"preserve":"local development data"}')
    const original = fs.readdirSync(userData).filter(name => name.startsWith('wishboard')).sort()
    const env = { ...process.env, APPGACHA_TEST_USER_DATA: userData }
    delete env.APPGACHA_UI_DEV_URL
    delete env.ELECTRON_RUN_AS_NODE
    // Windows CI needs software graphics. On macOS, forcing an in-process GPU
    // can terminate Electron 45 in Chrome_InProcGpuThread before the shelf loads.
    const graphics = process.platform === 'win32' ? ['--disable-gpu', '--in-process-gpu', '--enable-unsafe-swiftshader'] : []
    const result = spawnSync(path.join(release, executable), [...graphics, '--smoke'], { cwd: root, env, stdio: 'inherit', timeout: 120_000 })
    if (result.error) throw result.error
    if (result.status !== 0) throw new Error(`Packaged AppGacha smoke test failed (${result.signal ?? result.status})`)
    for (const file of saved) {
      if (fs.readFileSync(file, 'utf8') !== '{"preserve":"local development data"}') throw new Error('Saved board data changed')
    }
    const after = fs.readdirSync(userData).filter(name => name.startsWith('wishboard')).sort()
    if (after.join() !== original.join()) throw new Error('Unexpected board state files after smoke test')
    console.log('PASS: existing Wishboard data left untouched')
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}

try { main() } catch (error) { console.error(error.message); process.exitCode = 1 }
