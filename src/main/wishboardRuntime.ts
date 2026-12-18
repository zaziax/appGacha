import { BrowserWindow, WebContentsView, ipcMain, session, type IpcMainInvokeEvent } from 'electron'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { BoardModule, BoardData, BoardViewRect, BoardRow } from '../shared/wishboard'
import { validateBoardData } from './wishboardStore'
import { abortable, waitForRuntime, runRuntimeScenarios, type RuntimeScenario } from './runtimeScenarios'

export interface ModuleSnapshot extends BoardData { inputs: Record<string, BoardRow[]>; lang: 'zh' | 'en' }
interface ModuleInstance {
  cellId: string
  version: number
  view: WebContentsView
  ready: boolean
  error: string
  snapshot: () => ModuleSnapshot
  commit: (revision: unknown, value: unknown) => ModuleSnapshot
  dispose: () => void
}
const instances = new Map<number, ModuleInstance>()
let onChanged: () => void = () => {}
export function onBoardRuntimeChanged(callback: () => void): void { onChanged = callback }

const shellCss = `:root{color-scheme:light;--bg:#fffdf9;--text:#5c4033;--muted:#8b7355;--accent:#d9534f;--border:#e4d8cb}*{box-sizing:border-box}body{margin:0;padding:12px;background:var(--bg);color:var(--text);font:14px/1.5 system-ui,'Microsoft YaHei',sans-serif;overflow:auto}button,input,select,textarea{font:inherit}button{cursor:pointer}input,select,textarea{max-width:100%}svg,canvas,img{max-width:100%}button:focus-visible,input:focus-visible,select:focus-visible,textarea:focus-visible{outline:2px solid var(--accent);outline-offset:2px}`

/** All module capabilities resolve identity from the registered WebContents and main frame. */
function caller(event: IpcMainInvokeEvent): ModuleInstance {
  const instance = instances.get(event.sender.id)
  if (!instance || event.senderFrame !== event.sender.mainFrame) throw new Error('wishboard.callerInvalid')
  const url = new URL(event.senderFrame.url)
  if (url.protocol !== 'board-module:' || url.hostname !== instance.cellId) throw new Error('wishboard.callerInvalid')
  return instance
}

export function registerBoardRuntimeChannels(): void {
  const handle = (name: string, fn: (instance: ModuleInstance, ...args: unknown[]) => unknown) => {
    ipcMain.handle('board-module:' + name, (event, ...args: unknown[]) => {
      try { return { ok: true, value: fn(caller(event), ...args) } }
      catch (error) { return { ok: false, error: (error as Error).message } }
    })
  }
  handle('snapshot', instance => instance.snapshot())
  handle('commit', (instance, revision, value) => instance.commit(revision, value))
  handle('ready', instance => { instance.ready = true; onChanged() })
  handle('error', (instance, message) => {
    instance.error = String(message).slice(0, 1500)
    onChanged()
  })
}

export function createBoardInstance(
  cellId: string, version: number, definition: BoardModule,
  snapshot: () => ModuleSnapshot, commit: ModuleInstance['commit'],
): ModuleInstance {
  const partition = 'wishboard-' + randomUUID()
  const ses = session.fromPartition(partition)
  const origin = 'board-module://' + cellId
  ses.protocol.handle('board-module', request => {
    const url = new URL(request.url)
    if (url.hostname !== cellId) return new Response('Forbidden', { status: 403 })
    const routes: Record<string, [string, string]> = {
      '/index.html': ['text/html; charset=utf-8', '<!doctype html><html lang="' + snapshot().lang + '"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/base.css"><link rel="stylesheet" href="/module.css"><script defer src="/module.js"></script></head><body>' + definition.html + '</body></html>'],
      '/base.css': ['text/css', shellCss], '/module.css': ['text/css', definition.css],
      '/module.js': ['text/javascript', definition.js],
    }
    const asset = Object.hasOwn(routes, url.pathname) ? routes[url.pathname] : undefined
    if (!asset) return new Response('Not found', { status: 404 })
    return new Response(asset[1], { headers: {
      'Content-Type': asset[0], 'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src data:; font-src 'none'; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'",
    } })
  })
  ses.webRequest.onBeforeRequest((details, callback) => {
    const url = URL.parse(details.url)
    callback({ cancel: url?.protocol !== 'board-module:' || url.hostname !== cellId })
  })
  ses.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  const view = new WebContentsView({ webPreferences: {
    sandbox: true, contextIsolation: true, nodeIntegration: false,
    partition, preload: path.join(__dirname, '../preload/wishboard.js'),
  } })
  view.setBorderRadius(9)
  view.setBackgroundColor('#fffdf9')
  view.setVisible(false)
  const contents = view.webContents
  const instance: ModuleInstance = {
    cellId, version, view, snapshot, commit, ready: false, error: '',
    dispose: () => {
      instances.delete(contents.id)
      if (!contents.isDestroyed()) contents.close()
      ses.protocol.unhandle('board-module')
      void ses.clearStorageData().catch(() => {})
    },
  }
  instances.set(contents.id, instance)
  const startup = setTimeout(() => {
    if (!instance.ready && !contents.isDestroyed()) { instance.error = 'wishboard.runtimeFailed'; onChanged() }
  }, 12_000)
  contents.once('destroyed', () => { clearTimeout(startup); instances.delete(contents.id) })
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
  contents.on('will-frame-navigate', event => {
    if (event.url !== origin + '/index.html' || !event.isMainFrame) event.preventDefault()
  })
  contents.on('render-process-gone', () => { instance.error = 'wishboard.runtimeFailed'; onChanged() })
  contents.on('did-fail-load', (_event, code, description, _url, main) => {
    if (main && code !== -3) { instance.error = description; onChanged() }
  })
  void contents.loadURL(origin + '/index.html').catch(error => { instance.error = error.message; onChanged() })
  return instance
}

export function notifyBoardInputs(cellId: string): void {
  for (const instance of instances.values()) {
    if (instance.cellId === cellId && !instance.view.webContents.isDestroyed()) {
      instance.view.webContents.send('board-module:inputs', instance.snapshot().inputs)
    }
  }
}

export async function verifyBoardModule(
  cellId: string, definition: BoardModule, initial: ModuleSnapshot,
  scenarios: RuntimeScenario[], signal: AbortSignal,
): Promise<void> {
  let state = structuredClone(initial)
  const instance = createBoardInstance(cellId, 0, definition, () => state, (revision, value) => {
    if (revision !== state.revision) throw new Error('wishboard.dataConflict')
    validateBoardData(definition, value)
    state = { ...state, state: value.state, outputs: value.outputs, revision: state.revision + 1 }
    return state
  })
  const win = new BrowserWindow({ show: false, width: 640, height: 480, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } })
  win.contentView.addChildView(instance.view)
  instance.view.setVisible(true)
  instance.view.setBounds({ x: 0, y: 0, width: 640, height: 480 })
  const execute = (source: string) => instance.view.webContents.executeJavaScript(source)
  try {
    for (let i = 0; !instance.ready && !instance.error && i < 100; i++) await waitForRuntime(50, signal)
    if (instance.error) throw new Error(instance.error)
    if (!instance.ready) throw new Error('Module did not call board.ready()')
    const results = await abortable(runRuntimeScenarios(scenarios, execute, signal), signal)
    const failure = results.find(result => !result.ok)
    if (failure) throw new Error(failure.error ?? 'Module scenario failed')
    await waitForRuntime(80, signal)
    if (instance.error) throw new Error(instance.error)
  } finally {
    win.contentView.removeChildView(instance.view)
    instance.dispose()
    win.destroy()
  }
}

export type BoardRuntimeInstance = ReturnType<typeof createBoardInstance>
export function validViewRects(value: unknown): value is BoardViewRect[] {
  return Array.isArray(value) && value.length <= 16 && value.every(rect => rect && typeof rect.cellId === 'string' &&
    [rect.x, rect.y, rect.width, rect.height].every(n => typeof n === 'number' && Number.isFinite(n)) &&
    rect.width >= 0 && rect.height >= 0)
}
