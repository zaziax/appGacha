// Real Electron sessions and IPC with an isolated profile and a local model fixture.
const fs = require('node:fs'), path = require('node:path'), os = require('node:os')
const assert = require('node:assert/strict')
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
async function suite(root) {
  const { app, protocol, webContents } = require('electron')
  app.setPath('userData', path.join(root, 'profile'))
  app.setPath('sessionData', path.join(root, 'session'))
  protocol.registerSchemesAsPrivileged([
    { scheme: 'egg', privileges: { standard: true, secure: true, supportFetchAPI: true } },
    { scheme: 'board-module', privileges: { standard: true, secure: true, supportFetchAPI: true } },
  ])
  await app.whenReady()
  const project = path.resolve(__dirname, '..')
  const { WishboardStore } = require('../dist/main/wishboardStore')
  const { registerShelfChannels, registerWindowControls } = require('../dist/main/shelf')
  const { createShelfWindow, markQuitting } = require('../dist/main/shelfWindow')
  const { attachWishboardHost, registerWishboardChannels, closeWishboardViews, stopWishboard } = require('../dist/main/wishboard')
  const repository = new WishboardStore(path.join(app.getPath('userData'), 'wishboard.json'))
  const initial = repository.read()
  initial.config.pages[0].cells = [
    { id: 'training', x: 0, y: 0, width: 6, height: 5, wish: 'training' },
    { id: 'diet', x: 6, y: 0, width: 6, height: 5, wish: 'diet' },
    { id: 'comparison', x: 0, y: 5, width: 12, height: 7, wish: 'comparison' },
  ]
  repository.configure(initial.config)
  const numberPort = description => ({ description, fields: { date: { type: 'string', description: 'YYYY-MM-DD' }, amount: { type: 'number', description } } })
  function recorder(name, description) {
    return {
      name, inputs: {}, outputs: { records: numberPort(description) }, connections: [],
      html: '<form id="entry"><input id="date" type="date" required><input id="amount" type="number" required><button id="save">Add</button></form><output id="count">0</output>', css: '',
      js: `(async()=>{let s=await board.snapshot();const rows=s.outputs.records;document.querySelector('#count').textContent=String(rows.length);document.querySelector('#entry').onsubmit=async e=>{e.preventDefault();const button=document.querySelector('#save');button.disabled=true;try{const next=[...s.outputs.records,{date:document.querySelector('#date').value,amount:Number(document.querySelector('#amount').value)}];s=await board.commit(s.revision,{state:{records:next},outputs:{records:next}});document.querySelector('#count').textContent=String(next.length)}finally{button.disabled=false}};await board.ready()})()`,
      scenarios: [{ name: 'record persists', steps: [
        { action: 'fill', selector: '#date', value: '2026-11-18' },
        { action: 'fill', selector: '#amount', value: '10' },
        { action: 'click', selector: '#save' }, { action: 'wait', ms: 120 },
        { action: 'assert', selector: '#count', property: 'text', contains: '1' },
      ] }],
    }
  }
  const training = recorder('Training', 'Training load')
  const diet = recorder('Diet', 'Protein in grams')
  const comparison = {
    name: 'Comparison', inputs: { training: numberPort('Training load'), diet: numberPort('Protein in grams') }, outputs: {},
    connections: ['training', 'diet'].map(input => ({ input, sourceCellId: input, output: 'records', mapping: { date: 'date', amount: 'amount' } })),
    html: '<output id="result"></output>', css: '',
    js: `(async()=>{const render=inputs=>{const dates=new Set(inputs.training.map(row=>row.date));const active=inputs.diet.filter(row=>dates.has(row.date)).reduce((sum,row)=>sum+row.amount,0);const rest=inputs.diet.filter(row=>!dates.has(row.date)).reduce((sum,row)=>sum+row.amount,0);document.querySelector('#result').textContent=active+' / '+rest};board.onInputs(render);render((await board.snapshot()).inputs);await board.ready()})()`,
    scenarios: [{ name: 'real summary', steps: [{ action: 'assert', selector: '#result', property: 'text', contains: '/' }] }],
  }
  const catalog = { training, diet, comparison }
  let requestCount = 0
  const trainingLimits = []
  const server = require('node:http').createServer((req, res) => {
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
      const request = JSON.parse(body)
      const prompt = JSON.parse(request.messages[1].content)
      requestCount++
      if (prompt.wish === 'training') {
        trainingLimits.push(request.max_tokens)
        if (trainingLimits.length === 1) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' })
          res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: '{"name":' }, finish_reason: 'length' }] }) + '\n\n')
          res.end('data: [DONE]\n\n')
          return
        }
      }
      let candidate = catalog[prompt.wish]
      if (prompt.wish === 'break') candidate = { ...training, outputs: {} }
      if (prompt.wish === 'slow') return // Cancellation aborts the outstanding socket.
      assert.ok(candidate, 'Unexpected fixture wish')
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      if (prompt.wish === 'training') {
        const text = JSON.stringify(candidate)
        res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: 'fixture reasoning' }, finish_reason: null }] }) + '\n\n')
        setTimeout(() => {
          res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: text.slice(0, 80) }, finish_reason: null }] }) + '\n\n')
          setTimeout(() => {
            res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: text.slice(80) }, finish_reason: 'stop' }] }) + '\n\n')
            res.end('data: [DONE]\n\n')
          }, 1600)
        }, 250)
        return
      }
      res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: JSON.stringify(candidate) }, finish_reason: null }] }) + '\n\n')
      res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) + '\n\n')
      res.end('data: [DONE]\n\n')
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  fs.mkdirSync(app.getPath('userData'), { recursive: true })
  fs.writeFileSync(path.join(app.getPath('userData'), 'settings.json'), JSON.stringify({ ai: { baseURL: 'http://127.0.0.1:' + server.address().port, model: 'fixture', apiKeyPlain: 'fixture' }, app: { lang: 'en' } }))
  fs.writeFileSync(path.join(app.getPath('userData'), 'usage-statistics-notice.txt'), '1')
  process.env.APPGACHA_UI_DEV_URL = require('node:url').pathToFileURL(path.join(root, 'ui/index.html')).href
  require('electron').session.defaultSession.registerPreloadScript({
    type: 'frame', filePath: path.join(project, 'dist/preload/wishboardShelf.js')
  })
  registerShelfChannels(); registerWindowControls(); registerWishboardChannels()
  const win = createShelfWindow({ show: false })
  attachWishboardHost(win)
  const read = expression => win.webContents.executeJavaScript(expression)
  const until = async (condition, label) => {
    for (let i = 0; i < 200; i++) { if (await condition()) return; await wait(40) }
    throw new Error('Timed out: ' + label)
  }
  try {
    await until(async () => !win.webContents.isLoadingMainFrame() && await read('!!window.shelf'), 'host preload')
    await read("localStorage.setItem('appgacha-lang','en')")
    await win.loadURL(process.env.APPGACHA_UI_DEV_URL)
    await until(async () => await read("document.body.textContent.includes('Wishboard')"), 'English navigation')
    await read("[...document.querySelectorAll('button')].find(b=>b.textContent==='Wishboard').click()")
    await until(async () => await read("!!document.querySelector('.wishboard-canvas')"), 'board mounted')
    win.showInactive()
    await read(`document.querySelector('[aria-label="New page"]').click()`)
    await read("(()=>{const input=document.querySelector('.wishboard-dialog input');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'Layout test');input.dispatchEvent(new Event('input',{bubbles:true}))})()")
    await wait(60)
    await read("document.querySelector('.wishboard-dialog form').requestSubmit()")
    await until(async () => await read("!document.querySelector('.wishboard-dialog') && !!document.querySelector('.wishboard-empty')"), 'new page')
    const canvasBox = await read("document.querySelector('.wishboard-canvas').getBoundingClientRect().toJSON()")
    const inputMouse = (type, x, y) => win.webContents.sendInputEvent({ type, x: Math.round(x), y: Math.round(y), button: 'left', clickCount: 1 })
    async function dragMouse(from, to, check) {
      inputMouse('mouseMove', ...from); inputMouse('mouseDown', ...from)
      inputMouse('mouseMove', ...to)
      await wait(80)
      if (check) await check()
      inputMouse('mouseUp', ...to)
      await wait(100)
    }
    await dragMouse([canvasBox.x + 15, canvasBox.y + 15], [canvasBox.x + canvasBox.width * .36, canvasBox.y + canvasBox.height * .36])
    await until(async () => await read("!!document.querySelector('.wishboard-dialog textarea')"), 'drawn cell editor')
    await read("(()=>{const input=document.querySelector('.wishboard-dialog textarea');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(input,'My layout wish');input.dispatchEvent(new Event('input',{bubbles:true}))})()")
    await wait(60)
    await read("[...document.querySelectorAll('.wishboard-dialog button')].find(b=>b.textContent==='Save wish').click()")
    await until(async () => await read("!document.querySelector('.wishboard-dialog') && document.querySelectorAll('.wishboard-cell').length===1"), 'saved drawn cell')
    const firstCell = (await read('window.wishboard.get()')).config.pages.find(page=>page.name==='Layout test').cells[0]
    const grip = await read("document.querySelector('.wishboard-grip').getBoundingClientRect().toJSON()")
    await dragMouse([grip.x + 7, grip.y + 6], [grip.x + 7 + canvasBox.width / 12 * 3, grip.y + 6 + canvasBox.height / 12 * 3])
    await until(async () => {
      const current = (await read('window.wishboard.get()')).config.pages.find(page=>page.name==='Layout test').cells[0]
      return current.x === firstCell.x + 3 && current.y === firstCell.y + 3
    }, 'grid-aligned move')
    const resizer = await read("document.querySelector('.wishboard-resize').getBoundingClientRect().toJSON()")
    await dragMouse([resizer.x + 8, resizer.y + 8], [resizer.x + 8 + canvasBox.width / 12, resizer.y + 8 + canvasBox.height / 12])
    await until(async () => {
      const current = (await read('window.wishboard.get()')).config.pages.find(page=>page.name==='Layout test').cells[0]
      return current.width === firstCell.width + 1 && current.height === firstCell.height + 1
    }, 'grid-aligned resize')
    await read("[...document.querySelectorAll('.wishboard-pages button')].find(b=>b.textContent==='Wishboard').click()")
    await until(async () => await read("document.querySelectorAll('.wishboard-cell').length===3"), 'original page preserved')
    console.log('PASS: real pointer drawing, wish saving, movement, resizing and page switching')
    async function generate(id, wish) {
      await read(`window.wishboard.generate('home',${JSON.stringify(id)},${JSON.stringify(wish)},'en')`)
      if (wish === 'training') {
        await until(async () => await read("!!document.querySelector('.wishboard-cell .wishboard-build-panel')"), 'in-cell build progress')
        assert.ok(await read("!!document.querySelector('[aria-label=\"Wishboard — building a tool\"]')"), 'Navigation lost background build indicator')
        await read("[...document.querySelectorAll('.wishboard-pages button')].find(b=>b.textContent==='Layout test').click()")
        await until(async () => (await read('window.wishboard.get()')).config.active !== 'home', 'navigation during build')
        await read("document.querySelector('.wishboard-progress button').click()")
        await until(async () => await read("!!document.querySelector('.wishboard-dialog .wishboard-build-history')"), 'live progress details')
        await read("[...document.querySelectorAll('.titlebar-nav button')].find(b=>b.textContent==='Machine').click()")
        await until(async () => await read("!document.querySelector('.wishboard-dialog')"), 'progress dialog closes off-page')
        await read("document.querySelector('[aria-label=\"Wishboard — building a tool\"]').click()")
        await read("document.querySelector('.wishboard-progress button').click()")
        await until(async () => await read("!!document.querySelector('.wishboard-dialog')"), 'return to progress')
        await read("[...document.querySelectorAll('.wishboard-dialog button')].find(b=>b.textContent==='Go to this tool').click()")
        await until(async () => (await read('window.wishboard.get()')).config.active === 'home', 'locate generating cell')
        await until(async () => await read("document.querySelector('.wishboard-cell .wishboard-build-meta')?.textContent.includes('Received')"), 'streamed character count')
        if (process.env.APPGACHA_BOARD_SCREENSHOT) fs.writeFileSync(process.env.APPGACHA_BOARD_SCREENSHOT + '.progress.png', (await win.webContents.capturePage()).toPNG())
      }
      await until(async () => !(await read('window.wishboard.get()')).build.running, 'build '+wish)
      const build = (await read('window.wishboard.get()')).build
      assert.equal(build.phase, 'ready', JSON.stringify(build))
      assert.ok(build.startedAt && build.finishedAt >= build.startedAt, 'Build timing missing')
      assert.ok(build.activities.some(entry => entry.activity === 'testing'), 'Interaction check was not reported')
      if (wish === 'training') {
        assert.ok(build.activities.some(entry => entry.activity === 'reasoning'), 'Model reasoning activity missing')
        assert.ok(build.activities.some(entry => entry.activity === 'receiving'), 'Response activity missing')
        assert.ok(build.receivedChars > 0, 'Received character count missing')
        console.log('PASS: live in-cell progress, reasoning and response activity, elapsed timing, background navigation and build details')
      }
    }
    await generate('training', 'training')
    await generate('diet', 'diet')
    await generate('comparison', 'comparison')
    assert.deepEqual(trainingLimits, [16384, 32768], 'Truncated build did not recover with a larger output budget')
    assert.equal(repository.read().data.training.outputs.records.length, 0, 'Verifier wrote into live records')
    assert.equal(repository.read().data.diet.outputs.records.length, 0, 'Verifier wrote into live records')
    console.log('PASS: AI stream, schema/graph validation and real isolated interaction checks; verification data stays private')
    win.showInactive()
    await read("[...document.querySelectorAll('button')].find(b=>b.textContent==='Use board').click()")
    await until(async () => Object.keys((await read('window.wishboard.get()')).runtime).length === 3, 'live modules')
    await until(async () => Object.values((await read('window.wishboard.get()')).runtime).every(item=>item.ready), 'live ready')
    const contents = id => webContents.getAllWebContents().find(wc => wc.getURL()==='board-module://'+id+'/index.html')
    assert.equal(win.contentView.children.length, 3, 'Live views did not attach')
    async function addRecord(id, date, amount) {
      await contents(id).executeJavaScript(`document.querySelector('#date').value=${JSON.stringify(date)};document.querySelector('#amount').value=${JSON.stringify(String(amount))};document.querySelector('#entry').requestSubmit()`)
      await until(() => contents(id).executeJavaScript('!document.querySelector("#save").disabled'), 'record saved')
    }
    await addRecord('training', '2026-11-18', 100)
    await addRecord('diet', '2026-11-18', 40)
    await addRecord('diet', '2026-11-19', 20)
    await until(() => contents('comparison').executeJavaScript("document.querySelector('#result').textContent==='40 / 20'"), 'live training-day comparison')
    await until(async () => await read("!document.querySelector('.wishboard-placeholder')"), 'loading placeholders resolved')
    for (const id of ['training', 'diet', 'comparison']) {
      const screenshot = await contents(id).capturePage(undefined, { stayHidden: false, stayAwake: true })
      assert.equal(screenshot.isEmpty(), false, 'Module surface did not paint: ' + id)
      if (process.env.APPGACHA_BOARD_SCREENSHOT && id === 'comparison') fs.writeFileSync(process.env.APPGACHA_BOARD_SCREENSHOT, screenshot.toPNG())
    }
    console.log('PASS: training and diet records drive the connected comparison through real module IPC')
    const unauthorized = await contents('diet').executeJavaScript("window.board.snapshot().then(s=>({sources:Object.keys(s.inputs),state:s.state}))")
    assert.deepEqual(unauthorized.sources, [], 'Producer can see unconnected inputs')
    assert.equal(await contents('diet').executeJavaScript('typeof window.shelf'), 'undefined')
    await read("document.querySelector('.wishboard-cell .wishboard-icon').click()")
    await until(async () => win.contentView.children.length === 0, 'connection inspector avoidance')
    await read("document.querySelector('.wishboard-dialog-close').click()")
    await until(async () => win.contentView.children.length === 3, 'views restored')
    const before = repository.read()
    await read("window.wishboard.generate('home','training','break','en')")
    await until(async () => !(await read('window.wishboard.get()')).build.running, 'failed update')
    assert.equal((await read('window.wishboard.get()')).build.phase, 'failed')
    const savedFailure = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'wishboard-build.json'), 'utf8'))
    assert.equal(savedFailure.phase, 'failed', 'Failure was not persisted')
    assert.ok(savedFailure.error && savedFailure.updatedAt, 'Failure diagnostics were not persisted')
    await until(async () => await read("!!document.querySelector('.wishboard-cell-error')"), 'visible failure message')
    assert.ok(await read("(()=>{const error=document.querySelector('.wishboard-cell-error');return error.previousElementSibling.tagName==='HEADER' && error.getBoundingClientRect().height>0})()"), 'Failure is hidden below tool content')
    assert.deepEqual(repository.read(), before, 'Failed candidate changed existing module/data')
    console.log('PASS: incompatible update preserves previous module, records and connections')
    await read("window.wishboard.generate('home','training','slow','en')")
    await wait(150)
    await read('window.wishboard.cancel()')
    await until(async () => !(await read('window.wishboard.get()')).build.running, 'cancelled update')
    assert.equal((await read('window.wishboard.get()')).build.phase, 'cancelled')
    closeWishboardViews()
    await read("window.wishboard.views([...document.querySelectorAll('[data-board-content]')].map(el=>{const r=el.getBoundingClientRect();return {cellId:el.dataset.boardContent,x:r.x,y:r.y,width:r.width,height:r.height}}),true,'en')")
    await until(async () => Object.values((await read('window.wishboard.get()')).runtime).every(item=>item.ready), 'reopened modules')
    assert.equal(await contents('comparison').executeJavaScript("document.querySelector('#result').textContent"), '40 / 20')
    console.log('PASS: cancellation and reopening preserve saved records and rebuild derived views')
    await read("localStorage.setItem('appgacha-lang','zh')")
    await win.loadURL(process.env.APPGACHA_UI_DEV_URL)
    await until(async () => await read("document.body.textContent.includes('随心看板')"), 'Chinese navigation')
    await read("[...document.querySelectorAll('button')].find(b=>b.textContent==='随心看板').click()")
    await until(async () => await read("document.body.textContent.includes('使用看板')"), 'Chinese controls')
    assert.equal(await read("document.querySelectorAll('.wishboard-cell').length"), 3)
    win.setSize(560, 420)
    await wait(150)
    assert.equal(await read('document.documentElement.scrollWidth>innerWidth'), false)
    if (process.env.APPGACHA_BOARD_SCREENSHOT) {
      const screenshot = await win.webContents.capturePage()
      fs.writeFileSync(process.env.APPGACHA_BOARD_SCREENSHOT + '.layout.png', screenshot.toPNG())
    }
    console.log('PASS: Chinese/English navigation and controls, persisted layout, minimum window width')
    console.log('PASS: fixture requests '+requestCount)
  } finally {
    markQuitting(); stopWishboard(); win.destroy(); server.closeAllConnections(); server.close()
  }
}
async function main() {
  if (process.versions.electron) {
    const root = path.resolve(process.env.APPGACHA_BOARD_TEST_ROOT || '')
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()))
    assert.ok(path.basename(root).startsWith('appgacha-board-test-'))
    try { await suite(root); require('electron').app.exit(0) }
    catch (error) { console.error(error); require('electron').app.exit(1) }
    return
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'appgacha-board-test-'))
  try {
    // Keep the experimental renderer outside dist, including after a failed test.
    const { build } = await import('vite')
    await build({
      configFile: path.resolve(__dirname, '../src/ui/vite.config.ts'),
      mode: 'wishboard', build: { outDir: path.join(root, 'ui') }
    })
    const env = { ...process.env, APPGACHA_BOARD_TEST_ROOT: root }
    delete env.ELECTRON_RUN_AS_NODE
    process.exitCode = await new Promise((resolve, reject) => {
      const child = require('node:child_process').spawn(require('electron'), [__filename], { env, stdio: ['ignore', 'pipe', 'pipe'] })
      child.stdout.on('data', data => process.stdout.write(data)); child.stderr.on('data', data => process.stderr.write(data))
      const timer = setTimeout(() => { child.kill(); reject(new Error('Wishboard tests timed out')) }, 90000)
      child.once('error', reject)
      child.once('exit', code => { clearTimeout(timer); resolve(code ?? 1) })
    })
  } finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 }) }
}
main().catch(error => { console.error(error); process.exitCode = 1 })
