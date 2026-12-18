const path = require('node:path')
const http = require('node:http')
const assert = require('node:assert/strict')

// Two seconds of PCM silence. No public services, tokens, real feeds or audible playback.
function wave() {
  const wav = Buffer.alloc(32044)
  wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28)
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34)
  wav.write('data', 36); wav.writeUInt32LE(32000, 40)
  return wav
}

module.exports = async function podcast(root, runtime) {
  const archive = path.join(root, 'Airpost.gacha')
  const dest = path.join(root, 'airpost')
  await runtime.packGacha(path.resolve(__dirname, '../examples/podcast/app'), archive, { includeData: false })
  await runtime.unpackGacha(archive, dest)
  assert.deepEqual(runtime.validateEgg(dest), [])
  const preview = await runtime.testEgg(dest, { screenshotTo: path.join(root, 'airpost.png') })
  assert.equal(preview.ok, true, JSON.stringify(preview))
  const server = http.createServer((req, res) => {
    if (req.url === '/episode.wav') {
      res.setHeader('Content-Type', 'audio/wav')
      return res.end(wave())
    }
    res.end('<rss><channel><title>Test FM</title><item><title>Offline</title><enclosure url="/episode.wav"/></item></channel></rss>')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const ctx = runtime.registerEgg(dest)
  let win
  const run = source => win.webContents.executeJavaScript(source, true)
  const open = async () => {
    win = runtime.createEggWindow(ctx, { deferLoad: true, show: false })
    win.webContents.setAudioMuted(true)
    win.isVisible = () => true
    await win.loadURL('egg://' + ctx.eggId + '/index.html')
  }
  const until = async condition => {
    for (let i = 0; i < 100; i++) {
      if (await run(condition)) return
      await new Promise(resolve => setTimeout(resolve, 60))
    }
    throw new Error(condition + ': ' + await run("document.body.innerText"))
  }
  try {
    await open()
    await until("document.querySelector('#rss').placeholder.length > 0")
    await run("document.querySelector('#rss').value = 'http://127.0.0.1:" + server.address().port + "/feed'; document.querySelector('#subscribe').click()")
    await until("document.querySelector('li b')?.textContent === 'Offline'")
    await run("document.querySelector('li button').click()")
    await until("!!document.querySelector('li button.ready')")
    win.destroy()
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    await open()
    await until("!!document.querySelector('li button.ready')")
    await run("document.querySelector('li button').click()")
    await until("document.querySelector('audio').currentTime > 0")
    const range = await run(`fetch(document.querySelector('audio').src, {headers:{Range:'bytes=4-11'}})
      .then(async r=>[r.status, r.headers.get('content-range'), (await r.arrayBuffer()).byteLength])`)
    assert.deepEqual(range, [206, 'bytes 4-11/32044', 8])
    await run("document.querySelector('audio').currentTime = 1.5")
    await until("document.querySelector('audio').currentTime >= 1.5 && !document.querySelector('audio').seeking")
    console.log('PASS Airpost: subscribe, download, close server and app, reopen, offline playback and seek')
  } finally {
    if (server.listening) server.close()
    if (win && !win.isDestroyed()) win.destroy()
  }
}
