const { app, protocol, BrowserWindow } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const assert = require('node:assert/strict')
// Electron does not initialize NODE_PATH the same way as a plain Node subprocess.
require('node:module').Module._initPaths()

const root = path.resolve(process.env.APPGACHA_RUNTIME_TEST_ROOT || '')
if (path.dirname(root) !== path.resolve(os.tmpdir()) || !path.basename(root).startsWith('appgacha-runtime-integration-')) throw new Error('An isolated integration-test root is required')
for (const name of ['profile', 'session', 'logs', 'crashes']) fs.mkdirSync(path.join(root, name), { recursive: true })
app.setPath('userData', path.join(root, 'profile'))
app.setPath('sessionData', path.join(root, 'session'))
app.setPath('logs', path.join(root, 'logs'))
app.setPath('crashDumps', path.join(root, 'crashes'))
app.setAppPath(root)
// Headless fixture rendering does not need a GPU; the product runtime remains unchanged.
app.disableHardwareAcceleration()
protocol.registerSchemesAsPrivileged([{ scheme: 'egg', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } }])
app.on('window-all-closed', () => {})
let lastTestSession
app.on('browser-window-created', (_event, win) => { lastTestSession = win.webContents.session })

function fixture(name, script, extraHead = '', permissions = []) {
  const dir = path.join(root, `${name}.gacha`)
  fs.mkdirSync(dir)
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ eggId: `fixture-${name}`, name, version: '1.0.0', hostApiVersion: '1', permissions }))
  fs.writeFileSync(path.join(dir, 'index.html'), `<!doctype html><html><head><title>Fixture</title>${extraHead}</head><body><button id="start">Start</button><span id="count">0</span><script type="module" src="app.js"></script></body></html>`)
  fs.writeFileSync(path.join(dir, 'app.js'), script)
  return dir
}

app.whenReady().then(async () => {
  const { testEgg, registerCapabilities } = require(path.join(root, 'main/runtime.cjs'))
  registerCapabilities()
  await require('./runtime-backend.cjs')(root, fixture, require(path.join(root, 'main/runtime.cjs')))
  const scenarios = [{ name: 'Button changes count', steps: [
    { action: 'click', selector: '#start' },
    { action: 'assert', selector: '#count', property: 'text', equals: '1' },
    { action: 'assert-change', selector: '#count', property: 'text' }
  ] }]
  const cases = [
    ['module404', "import './missing.js';", {}, false, 'resource'],
    ['exception', "throw new Error('fixture initialization failed');", {}, false, 'exception'],
    ['rejection', "Promise.reject(new Error('fixture initialization rejected'));", {}, false, 'exception|unhandled-rejection'],
    ['csp', '', { head: '<script>window.inlineShouldBeBlocked=true</script>' }, false, 'csp|console'],
    ['healthy', "document.querySelector('#start').addEventListener('click',()=>document.querySelector('#count').textContent='1');", { scenarios }, true],
    ['absolute-self', "import { count } from 'egg://fixture-absolute-self/helper.js'; document.querySelector('#count').textContent=String(count);", {
      files: { 'helper.js': 'export const count = 7;' },
      scenarios: [{ name:'Absolute self import works', steps:[{ action:'assert', selector:'#count', property:'text', equals:'7' }] }]
    }, true],
    ['overflow-feedback', "document.querySelector('#start').style.marginTop='1200px'", {}, true],
    ['ambiguous', "document.querySelector('#start').insertAdjacentHTML('afterend','<button>Other</button>')", {
      scenarios: [{ name: 'Ambiguous selection', steps: [{ action: 'assert', selector: 'button:not(#__egg_titlebar *)', property: 'text', equals: 'Start' }] }]
    }, false, 'scenario'],
    ['dead-control', '', { scenarios }, false, 'scenario']
  ]
  for (const [name, script, options, shouldPass, diagnostic] of cases) {
    const source = fixture(name, script, options.head)
    for (const [file, content] of Object.entries(options.files || {})) fs.writeFileSync(path.join(source, file), content)
    const result = await testEgg(source, options)
    console.log(JSON.stringify({ case: name, ok: result.ok, coverage: result.coverage, diagnostics: result.diagnostics, scenarios: result.scenarios }))
    assert.equal(result.ok, shouldPass, `${name}: ${result.error || JSON.stringify(result.diagnostics)}`)
    assert.equal(result.blank, false, `${name} must have visible static content`)
    if (diagnostic) assert.ok(result.diagnostics.some(item => new RegExp(`^(?:${diagnostic})$`).test(item.kind)), `${name}: diagnostic missing`)
    if (name === 'healthy') assert.equal(result.coverage.scenarios, 'passed')
    if (name === 'overflow-feedback') {
      assert.ok(result.initialLayout.overflowY > 0)
      assert.equal(result.initialLayout.controlsOutsideViewport, 1)
      assert.equal(result.initialLayout.titleBarHeight, 38)
      assert.ok(Object.values(result.initialLayout).every(Number.isFinite))
    }
    if (name === 'ambiguous') {
      assert.match(result.scenarios[0].error, /found 2/)
      assert.equal(result.coverage.startup, 'passed')
      assert.equal(result.coverage.scenarios, 'failed')
    }
    assert.equal(BrowserWindow.getAllWindows().length, 0, `${name}: leaked a window`)
    assert.equal(await lastTestSession.protocol.isProtocolHandled('egg'), false, `${name}: retained test protocol handler`)
  }
  for (const [name, script, ok] of [
    ['free', "document.body.innerHTML='<canvas width=120 height=80></canvas>'; document.querySelector('canvas').getContext('2d').fillRect(15,15,50,50)", true],
    ['transparent', "document.body.innerHTML='<canvas width=120 height=80></canvas>'", false],
    ['clipped', "document.querySelector('button').style='position:absolute; left:-25px'", false],
    ['scroll', "document.body.innerHTML='<div style=\"height:80px;overflow:auto\"><div style=\"height:900px\">🌻</div><button>Go</button></div>'", true],
    ['action', "document.querySelector('button').textContent='🚀 Launch'", false],
    ['picker', "document.querySelector('button').textContent='🌻'; document.querySelector('button').setAttribute('data-emoji-picker','')", true],
  ]) {
    const source = fixture('widget-' + name, script, '<style>body{margin:16px}</style>')
    const file = path.join(source, 'manifest.json')
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file)), window:{type:'widget',width:300,height:200} }))
    const result = await testEgg(source)
    assert.equal(result.ok, ok, name + ': ' + JSON.stringify(result))
    if (name === 'action') assert.ok(result.diagnostics.some(d => d.kind === 'design'))
    if (name === 'transparent') assert.equal(result.blank, true)
    if (name === 'clipped') assert.ok(result.widgetIssues.length)
  }
  console.log('PASS custom widget geometry, empty canvas, scrolling and rendered icon usage')
  const storageSource = fixture('storage-isolation', "await egg.storage.set('count',99); document.querySelector('#count').textContent=String(await egg.storage.get('count'));", '', ['storage'])
  fs.mkdirSync(path.join(storageSource, 'data'))
  fs.writeFileSync(path.join(storageSource, 'data/storage.json'), '{"count":0}')
  const storageResult = await testEgg(storageSource, { scenarios: [{ name: 'Isolated data write works', steps: [{ action:'assert', selector:'#count', property:'text', equals:'99' }] }] })
  assert.equal(storageResult.ok, true, JSON.stringify(storageResult.diagnostics))
  assert.equal(fs.readFileSync(path.join(storageSource, 'data/storage.json'), 'utf8'), '{"count":0}')
  console.log(JSON.stringify({ case: 'source-storage-unchanged', ok: storageResult.ok }))
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 100)
  const cancelled = await testEgg(fixture('cancelled', ''), { signal: controller.signal })
  clearTimeout(timer)
  assert.equal(cancelled.ok, false)
  assert.equal(cancelled.aborted, true)
  assert.equal(BrowserWindow.getAllWindows().length, 0)
  console.log(JSON.stringify({ case: 'cancelled', ok: cancelled.ok, aborted: cancelled.aborted }))
  console.log('PASS: isolated Electron runtime verification (9 cases)')
  app.exit(0)
}).catch(error => { console.error(error); app.exit(1) })
