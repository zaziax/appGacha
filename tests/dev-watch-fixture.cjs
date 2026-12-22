const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const { createInterface } = require('node:readline')
const { once } = require('node:events')

module.exports = async function devWatch({ auth, root, delivery, cases, endpoint, service, call, BrowserWindow }) {
  const work = path.join(root, 'dev-watch')
  fs.cpSync(delivery, work, { recursive: true })
  const agent = auth.create('Watch test', true)
  const file = path.join(work, 'assets/keys.js')
  const source = fs.readFileSync(file, 'utf8')
  const edited = n => source + '\nconsole.log("save-' + n + '"); await egg.storage.set("score", 1);'
  fs.writeFileSync(file, edited(0))
  const child = spawn(process.execPath, [path.join(root, 'cli.cjs'), 'dev', work, '--scenarios', cases], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', APPGACHA_MCP_TOKEN: agent.token, APPGACHA_MCP_ENDPOINT_FILE: endpoint },
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  })
  const exit = once(child, 'exit')
  const events = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  let error = ''
  child.stderr.on('data', chunk => { error += chunk })
  async function next(type) {
    const event = await events.next()
    assert.equal(event.done, false, error || 'CLI stopped watching')
    const row = JSON.parse(event.value)
    assert.equal(row.event, type, JSON.stringify(row).slice(0, 700))
    return row
  }
  try {
    const durations = []
    let draft, session
    for (let i = 0; i <= 10; i++) {
      const begin = Date.now()
      if (i) {
        if (i === 2) fs.writeFileSync(file, 'throw new Error("partial save")')
        fs.writeFileSync(file, edited(i))
      }
      const saved = await next('submitted')
      if (i === 0) draft = saved.draft_id
      assert.equal(saved.draft_id, draft)
      assert.equal(saved.revision, i + 1)
      const preview = await next('preview')
      if (i) durations.push(Date.now() - begin)
      assert.equal(preview.result.ok, true, JSON.stringify(preview.result))
      const state = await next('logs')
      assert.ok(state.result.logs.some(line => line.message === 'save-' + i), JSON.stringify(state.result))
      assert.ok(!state.result.logs.some(line => line.message === 'partial save'))
      assert.equal(BrowserWindow.getAllWindows().length, 1)
      if (session) assert.throws(() => service.devLogs(agent.id, draft, session), /closed or replaced/)
      session = preview.result.session_id
    }
    console.log('PASS Dev Mode: 10/10 watch reloads in ms ' + JSON.stringify(durations))
    assert.equal(service.list(agent.id)[0].previewOpen, true)
    assert.equal(fs.existsSync(path.join(root, 'drafts', draft, 'source/data')), false)
    assert.throws(() => service.install(agent.id, draft, 11), /successful check/)
    await assert.rejects(call('dev_logs', { draft_id: draft, session_id: session }), /closed or replaced/)
    const view = BrowserWindow.getAllWindows()[0]
    assert.match(view.getTitle(), /AppGacha DEV/)
    await view.webContents.executeJavaScript('console.warn("late-warning")')
    assert.ok(service.devLogs(agent.id, draft, session).logs.some(line => line.message === 'late-warning'))
    const snapshot = await service.devSnapshot(agent.id, draft, session)
    assert.ok(Buffer.from(snapshot.png, 'base64').length > 100)
    fs.writeFileSync(file, source + '\nthrow Error("intentional-error")')
    await next('submitted')
    assert.equal((await next('preview')).result.ok, false)
    const failed = await next('logs')
    assert.match(JSON.stringify(failed.result.diagnostics), /intentional-error/)
    fs.writeFileSync(file, edited('fixed'))
    await next('submitted')
    const fixed = await next('preview')
    assert.equal(fixed.result.ok, true)
    assert.match(JSON.stringify((await next('logs')).result.logs), /save-fixed/)
    if (process.platform === 'win32') service.closeDev(agent.id, draft, fixed.result.session_id)
    else child.kill('SIGINT')
    await next('stopped')
    assert.equal((await exit)[0], 0, error)
    assert.equal(BrowserWindow.getAllWindows().length, 0)
    assert.equal(service.list(agent.id).length, 1)
    assert.equal(service.list(agent.id)[0].previewOpen, undefined)
    service.discard(draft)
    console.log('PASS Dev Mode: private logs, live screenshot, failed script, repair and cleanup without installation')
  } finally {
    if (child.exitCode === null) child.kill()
    service.stop(agent.id)
    auth.revoke(agent.id)
  }
}
