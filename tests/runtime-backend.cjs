const { app, BrowserWindow } = require('electron')
const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')
const assert = require('node:assert/strict')

module.exports = async function backendCases(root, fixture, runtime) {
  const source = fixture('backend', "document.querySelector('#count').textContent = await egg.backend.call('analyze', null, 'simulated')")
  const manifest = path.join(source, 'manifest.json')
  fs.writeFileSync(manifest, JSON.stringify({ ...JSON.parse(fs.readFileSync(manifest)), backend: { entry: 'backend.cjs' } }))
  fs.copyFileSync(path.join(root, 'backend.cjs'), path.join(source, 'backend.cjs'))
  const archive = path.join(root, 'portable.gacha')
  const dest = path.join(root, 'installed')
  await runtime.packGacha(source, archive, { includeData: false })
  await runtime.unpackGacha(archive, dest)
  assert.deepEqual(runtime.validateEgg(dest), [])
  let prompts = 0, allow = false, requests = 0
  const decide = (_event, modal) => {
    if (!modal.isModal()) return
    prompts++
    modal.show = () => {}
    modal.webContents.once('did-finish-load', async () => {
      const selector = allow ? '#allow' : '#deny'
      await modal.webContents.executeJavaScript('document.querySelector("' + selector + '").click()').catch(() => {})
    })
  }
  app.on('browser-window-created', decide)
  const server = http.createServer((_req, res) => { requests++; res.end('items: [4, 7]') })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const url = 'http://127.0.0.1:' + server.address().port
  let win
  try {
    const checked = await runtime.testEgg(dest, { scenarios: [{ name: 'Simulated result', steps: [
      { action:'assert', selector:'#count', property:'text', equals:'simulated' }
    ] }] })
    assert.equal(checked.ok, true, JSON.stringify(checked.diagnostics))
    assert.equal(checked.environment.backend, 'disabled')
    assert.equal(prompts, 0)
    assert.equal(fs.existsSync(path.join(dest, 'data/backend')), false)
    fs.writeFileSync(path.join(dest, 'app.js'), '')
    const ctx = runtime.registerEgg(dest)
    const open = async () => {
      win = runtime.createEggWindow(ctx, { deferLoad: true, show: false })
      await win.loadURL('egg://' + ctx.eggId + '/index.html')
      // Use real renderer + IPC + Node worker but keep integration windows offscreen.
      win.isVisible = () => true
    }
    const run = method => win.webContents.executeJavaScript(`egg.backend.call("${method}", "${url}", "simulated")`)
    await open()
    assert.equal(await win.webContents.executeJavaScript("fetch('./backend.cjs').then(r=>r.status)"), 403)
    await assert.rejects(run('analyze'), /permission denied/)
    await assert.rejects(run('analyze'), /permission denied/)
    assert.equal(prompts, 1)
    assert.equal(requests, 0)
    assert.equal(fs.existsSync(path.join(dest, 'data/backend')), false)
    win.destroy()
    allow = true
    await open()
    const [a, b] = await Promise.all([run('analyze'), run('analyze')])
    assert.deepEqual(a.result, { items: [4, 7] })
    assert.equal(a.clean, true)
    assert.equal(a.pid, b.pid)
    assert.notEqual(a.pid, process.pid)
    assert.equal(prompts, 2)
    assert.equal(requests, 2)
    assert.equal(path.dirname(a.file), path.join(dest, 'data/backend'))
    assert.equal(fs.readFileSync(a.file, 'utf8'), 'items: [4, 7]')
    await assert.rejects(run('toString'), /Unknown backend method/)
    await assert.rejects(run('crash'), /process exited/)
    const restarted = await run('analyze')
    assert.notEqual(restarted.pid, a.pid)
    assert.equal(prompts, 3)
    const host = new BrowserWindow({ show: false })
    host.isVisible = () => true
    try {
      runtime.attachSpaceHost(host)
      runtime.spaceAdd(ctx.eggId)
      runtime.spaceSetBounds({ x: 0, y: 0, width: 520, height: 410 })
      runtime.spaceSetVisible(true)
      const embedded = host.contentView.children[0].webContents
      await require('node:events').once(embedded, 'did-finish-load')
      win.destroy()
      const viaSpace = await embedded.executeJavaScript('egg.backend.call("analyze","' + url + '")')
      assert.equal(viaSpace.pid, restarted.pid, 'last live Space view retains the worker')
      assert.equal(prompts, 3)
      await runtime.closeForReplacement(ctx.eggId)
      assert.ok(embedded.isDestroyed())
      assert.equal(runtime.isEggInSpace(ctx.eggId), true, 'upgrade preserves Space membership')
    } finally { host.destroy() }
    for (let i = 0; i < 40; i++) {
      try { process.kill(restarted.pid, 0) } catch { break }
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    assert.throws(() => process.kill(restarted.pid, 0), /ESRCH/)
    await require('./runtime-podcast.cjs')(root, runtime)
    assert.equal(prompts, 4, 'reopening offline audio must not ask for Node authorization')
    console.log('PASS portable Node app: bundle, archive, isolated preview, deny, approve, RPC, files, HTTP, crash and close')
  } finally {
    app.off('browser-window-created', decide)
    if (win && !win.isDestroyed()) win.destroy()
    server.close()
  }
}
