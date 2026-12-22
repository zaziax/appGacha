import fs from 'node:fs'
import path from 'node:path'
import { createEggWindow, disposeTestEggSession } from '../eggWindow'
import { registerTestEgg, removeEgg } from '../eggs'
import { createRuntimeFixture } from '../runtimeFixture'
import { RuntimeDiagnostics } from '../runtimeDiagnostics'
import { installRuntimeMonitor } from '../runtimeMonitor'
import { abortable, runRuntimeScenarios, waitForRuntime, type RuntimeScenario } from '../runtimeScenarios'
import { cancelAllForEgg } from '../schedule'

interface Entry { level: string; message: string; line: number; source: string }
export type DevPreview = Awaited<ReturnType<typeof openDevPreview>>

/** This preview is always a new test partition backed by disposable source.
 * It has no handle to a running app, a migration fixture or a user's desktop. */
export async function openDevPreview(dir: string, revision: number, scenarios: RuntimeScenario[], signal: AbortSignal, onClosed: () => void, visible = true) {
  const fixture = createRuntimeFixture(dir, signal, undefined, true)
  let ctx: ReturnType<typeof registerTestEgg> | undefined
  let win: ReturnType<typeof createEggWindow> | undefined
  let detach: (() => void) | undefined
  let idle: NodeJS.Timeout | undefined
  const ended = new AbortController()
  const close = () => {
    if (ended.signal.aborted) return
    ended.abort(new Error('Development preview closed'))
    signal.removeEventListener('abort', close)
    clearTimeout(idle)
    detach?.()
    if (win && !win.isDestroyed()) win.destroy()
    if (ctx) {
      cancelAllForEgg(ctx.eggId)
      removeEgg(ctx.eggId)
    }
    const release = ctx ? disposeTestEggSession(ctx) : Promise.resolve()
    void release.catch(() => {}).then(fixture.dispose).catch(() => console.warn('[dev] Could not clean preview fixture'))
    onClosed()
  }
  const touch = () => {
    clearTimeout(idle)
    idle = setTimeout(close, 20 * 60_000)
    idle.unref()
  }
  try {
    signal.throwIfAborted()
    signal.addEventListener('abort', close, { once: true })
    ctx = registerTestEgg(fixture.dir)
    const origin = 'egg://' + ctx.manifest.eggId
    const optional = fs.existsSync(path.join(dir, 'icon.svg')) ? [] : [origin + '/icon.svg']
    const evidence = new RuntimeDiagnostics(new Set(optional))
    const logs: Entry[] = []
    const title = 'AppGacha DEV · 仅用测试数据 / Test data only · ' + revision + ' · ' + ctx.manifest.name
    win = createEggWindow(ctx, { show: false, deferLoad: true, testMode: true, previewTitle: title })
    win.once('closed', close)
    const contents = win.webContents
    contents.on('will-prevent-unload', e => e.preventDefault())
    contents.on('render-process-gone', close)
    contents.on('console-message', e => {
      if (logs.length >= 100) logs.shift()
      logs.push({ level: e.level, message: e.message.slice(0, 1500), line: e.lineNumber,
        source: e.sourceId.startsWith(origin + '/') ? e.sourceId.slice(origin.length + 1, origin.length + 241) : '' })
    })
    contents.on('preload-error', (_event, _file, error) => evidence.add({ kind: 'preload', source: 'electron', message: error.message }))
    const opening = AbortSignal.any([ended.signal, AbortSignal.timeout(45_000)])
    await abortable(win.loadURL(origin + '/' + fixture.bootstrapFile), opening)
    detach = await installRuntimeMonitor(contents, evidence, opening)
    await abortable(win.loadURL(origin + '/index.html'), opening)
    await waitForRuntime(150, opening)
    const results = await runRuntimeScenarios(scenarios, code => contents.executeJavaScript(code), opening)
    opening.throwIfAborted()
    if (visible) win.showInactive()
    touch()
    return {
      ok: !evidence.items.length && !logs.some(entry => entry.level === 'error') && results.every(s => s.ok),
      results, close,
      read() {
        ended.signal.throwIfAborted()
        touch()
        return { logs: logs.slice(), diagnostics: evidence.items.slice() }
      },
      async capture() {
        touch()
        const image = await abortable(contents.capturePage(), AbortSignal.any([ended.signal, AbortSignal.timeout(5000)]))
        const png = image.toPNG()
        if (!png.length || png.length > 5 * 1024 * 1024) throw new Error('Preview unavailable or too large')
        return { png: png.toString('base64') }
      },
    }
  } catch (error) {
    close()
    throw error
  }
}
