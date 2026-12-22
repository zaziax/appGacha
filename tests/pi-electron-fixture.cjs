const { app, protocol } = require('electron')
const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')
const os = require('node:os')
const assert = require('node:assert/strict')

const root = path.resolve(process.env.APPGACHA_PI_TEST_ROOT || '')
if (app.isPackaged || path.dirname(root) !== path.resolve(os.tmpdir()) || !path.basename(root).startsWith('appgacha-pi-test-')) {
  throw new Error('An isolated Pi test directory is required')
}
for (const name of ['userData', 'sessionData', 'logs', 'crashDumps']) {
  fs.mkdirSync(path.join(root, name))
  app.setPath(name, path.join(root, name))
}
app.setAppPath(root)
app.disableHardwareAcceleration()
protocol.registerSchemesAsPrivileged([{ scheme: 'egg', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } }])
app.on('window-all-closed', () => {})
const settings = (file, body) => fs.writeFileSync(path.join(root, 'userData', file), JSON.stringify(body))
const scenario = value => ({ name: 'Tap the wooden fish', steps: [
  { action: 'click', selector: '#tap' },
  { action: 'assert', selector: '#count', property: 'text', equals: value }
] })
const plan = ['set_plan', { summary: 'Build a tap counter', files: ['scene/counter.js'], outcomes: ['Tapping updates the counter'] }]
const finish = ['finish', { summary: 'Counter verified' }]
const requests = []
const ids = new Set()
let failure
let golden = false

// Local OpenAI-compatible SSE endpoint. Use real host routing and framing for both channels.
const server = http.createServer(async (req, res) => {
  try {
    if (req.url === '/proxy/client-config') {
      res.setHeader('Content-Type', 'application/json')
      return res.end(JSON.stringify({ enabled: true, default_model: 'proxy-fixture' }))
    }
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks))
    const index = requests.length
    requests.push(req.url)
    assert.equal(body.stream, true)
    if (!golden) assert.ok(['focus_context', 'probe_egg'].every(name => body.tools.some(t => t.function.name === name)))
    assert.ok(body.tools.every(t => !['bash', 'shell', 'exec'].includes(t.function.name)))
    assert.ok(body.messages.every(m => !('_tool' in m)))
    if (index < 2) {
      assert.equal(req.url, '/v1/chat/completions')
      assert.equal(req.headers.authorization, 'Bearer direct-fixture')
      assert.equal(body.model, 'direct-fixture')
      assert.equal(body.request_id, undefined)
    } else {
      assert.equal(req.url, '/proxy/chat')
      assert.equal(req.headers.authorization, 'Bearer proxy-fixture')
      assert.equal(body.model, 'proxy-fixture')
      assert.equal(body.purpose, 'app_build')
      assert.ok(body.request_id && !ids.has(body.request_id))
      ids.add(body.request_id)
    }
    let tools
    if (index === 0) {
      assert.doesNotMatch(body.messages[0].content, /app-shell|declare const egg|base\.css/)
      tools = [['read_guide', { topic: 'api' }],
        ['edit_file', { path: 'manifest.json', old_text: '未命名扭蛋', new_text: 'Wooden fish' }],
        ['write_file', { path: 'index.html', content: '<!doctype html><html><body><button id="tap">Tap</button><p id="count">0</p><script type="module" src="scene/counter.js"></script></body></html>' }],
        ['write_file', { path: 'scene/counter.js', content: "let n=0; document.querySelector('#tap').onclick=()=>{ document.querySelector('#count').textContent=String(++n) }" }],
        ['probe_egg', { setup: 'window.beforeEntry = !document.querySelector("#tap")', script: `
          document.querySelector('#tap').click()
          await new Promise(r=>setTimeout(r,25))
          return [window.beforeEntry, document.querySelector('#count').textContent, typeof require, typeof process]
        ` }],
        ['check_egg', { scenarios: [scenario('1')] }]]
      if (golden) tools.splice(4, 1)
    } else if (index === 1) {
      assert.equal(body.messages.filter(m => m.role === 'tool').length, golden ? 5 : 6)
      assert.ok(body.messages.some(m => m.role === 'tool' && m.content.includes('declare const egg')))
      if (!golden) {
        const probe = JSON.parse(body.messages.find(m => m.tool_call_id === 'call_0_4').content)
        assert.equal(probe.verified, false)
        assert.deepEqual(probe.probe, [true, '1', 'undefined', 'undefined'], JSON.stringify(probe))
      }
      const checked = body.messages.find(m => m.tool_call_id === (golden ? 'call_0_4' : 'call_0_5'))
      assert.ok(JSON.parse(checked.content).initialLayout.viewportWidth > 0)
      tools = [finish]
    } else if (index === 2) {
      tools = [['edit_file', { path: 'scene/counter.js', old_text: 'String(++n)', new_text: 'String(n+=2)' }]]
    } else if (index === 3) {
      res.writeHead(402, { 'Content-Type': 'application/json' })
      return res.end('{"error":"not enough credits"}')
    } else if (index === 4) {
      assert.ok(body.messages.some(m => m.role === 'tool' && m.tool_call_id === 'call_2_0'))
      tools = [plan, ['check_egg', { scenarios: [scenario('2')] }], finish]
    } else {
      throw new Error('Unexpected extra provider request')
    }
    const tool_calls = tools.map(([name, args], i) => ({
      index: i, id: 'call_' + index + '_' + i, type: 'function', function: { name, arguments: JSON.stringify(args) }
    }))
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { tool_calls }, finish_reason: 'tool_calls' }] }) + '\n\n')
    res.end('data: {"choices":[],"usage":{"prompt_tokens":50,"completion_tokens":25,"total_tokens":75}}\n\ndata: [DONE]\n\n')
  } catch (error) {
    failure ??= error
    res.writeHead(500)
    res.end()
  }
})

app.whenReady().then(async () => {
  const { copyDir } = require('../dist/main/fsutil')
  copyDir(path.resolve(__dirname, '../template'), path.join(root, 'template'))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port
  process.env.APPGACHA_API_BASE = base
  settings('settings.json', { ai: { baseURL: base + '/v1', model: 'direct-fixture', apiKeyPlain: 'direct-fixture' } })
  require('../dist/main/capabilities/index').registerCapabilities()
  const { runGacha, runUpgrade, resumeGacha, loadCheckpoint } = require('../dist/main/pipeline')
  const { getEgg } = require('../dist/main/eggs')
  const progress = []
  const observe = event => progress.push(event)
  const first = await runGacha('Build a wooden fish tap counter', 'en', observe)
  if (failure) throw failure
  assert.equal(first.ok, true, JSON.stringify(first))
  assert.ok(require.cache[require.resolve('../dist/main/piRuntime')])
  assert.equal(first.verification.scenariosPassed, 1)
  assert.equal(requests.length, 2)
  assert.ok(progress.some(e => e.metrics?.turn === 2))
  assert.ok(progress.some(e => e.activity?.type === 'write'))
  const egg = getEgg(first.eggId)
  const source = () => fs.readFileSync(path.join(egg.dir, 'scene/counter.js'), 'utf8')
  assert.match(source(), /\+\+n/)
  console.log('PASS Pi direct channel: multi-file edits, real click, verification, progress and shelf installation')

  settings('settings.json', { ai: { providerId: 'appgacha' } })
  settings('auth.json', { accessTokenPlain: 'proxy-fixture' })
  const pending = await runUpgrade(first.eggId, '每次敲击加两次', 'zh', observe)
  if (failure) throw failure
  assert.equal(pending.error?.key, 'err.insufficientCredits', JSON.stringify(pending))
  assert.equal(requests.length, 4)
  assert.match(source(), /\+\+n/)
  const saved = loadCheckpoint(pending.pendingBuildId)
  assert.equal(saved.totalTokens, 25)
  assert.ok(!JSON.stringify(saved).includes('proxy-fixture'))
  const resumed = await resumeGacha(pending.pendingBuildId, observe)
  if (failure) throw failure
  assert.equal(resumed.ok, true, JSON.stringify(resumed))
  assert.equal(resumed.eggId, first.eggId)
  assert.equal(resumed.verification.scenariosPassed, 1)
  assert.match(source(), /n\+=2/)
  assert.equal(requests.length, 5)
  assert.equal(loadCheckpoint(pending.pendingBuildId), null)
  console.log('PASS Pi proxy channel: authenticated request IDs, HTTP 402 without replay, resume and verified upgrade')

  // Golden reports and probe screenshots must stay outside the developer workspace.
  golden = true
  process.chdir(root)
  settings('settings.json', { ai: { baseURL: base + '/v1', model: 'direct-fixture', apiKeyPlain: 'direct-fixture' } })
  const { runGolden } = require('../dist/main/golden')
  for (const driver of ['pi', 'fc']) {
    requests.length = 0
    process.env.APPGACHA_BUILD_DRIVER = driver
    const report = await runGolden([{
      id: 'counter', name: 'Counter', wish: 'Build a tap counter', category: 'tool', difficulty: 'easy',
      probe: "document.querySelector('#tap').click(); return { pass: document.querySelector('#count').textContent === '1', checks: [] }"
    }])
    if (failure) throw failure
    assert.equal(report.passed, 1, JSON.stringify(report.results[0].error))
    const stats = report.results[0].build
    assert.equal(stats.driver, driver)
    assert.equal(stats.requests, 2)
    assert.equal(stats.reportedInput, 100)
    assert.equal(stats.reportedOutput, 50)
    assert.equal(stats.outputBudgetUsed, 50)
  }
  for (const driver of ['pi', 'fc']) {
    const file = path.join(root, 'dist/golden/report-' + driver + '.json')
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).results[0].build.driver, driver)
  }
  console.log('PASS Pi and FC controlled golden comparison: same scripted turns, click probe, separate usage reports')
}).then(() => app.exit(0), error => { console.error(failure ?? error); app.exit(1) })
