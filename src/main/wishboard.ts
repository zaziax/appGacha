import { app, type BrowserWindow } from 'electron'
import path from 'node:path'
import type { BoardBuild, BoardBuildProgress, BoardViewRect, WishboardState } from '../shared/wishboard'
import { handle } from './channels/ipc'
import { WishboardStore, boardInputs, boardCandidateData, validateBoardGraph } from './wishboardStore'
import { createBoardInstance, notifyBoardInputs, validViewRects, verifyBoardModule, onBoardRuntimeChanged, registerBoardRuntimeChannels, type BoardRuntimeInstance, type ModuleSnapshot } from './wishboardRuntime'
import { generateBoardModule } from './wishboardGenerate'
import { sendToShelf } from './shelfWindow'
import { getLang } from './i18n'
import { isGachaBusy } from './pipeline'
import { setExternalBuildActive } from './buildActivity'
import { HttpError } from './fcStream'
import fs from 'node:fs'
import { logLine } from './log'

let host: BrowserWindow | null = null
let visible = false
let requested: BoardViewRect[] = []
let build: BoardBuild | null = null
let controller: AbortController | null = null
let runtimeLanguage: 'en' | 'zh' | null = null
const live = new Map<string, BoardRuntimeInstance>()
const attached = new Set<string>()
const awake = new Set<string>()
const store = () => new WishboardStore(path.join(app.getPath('userData'), 'wishboard.json'))
let notificationTimer: ReturnType<typeof setTimeout> | undefined
let progressSentAt = 0

function recordBuild(next: BoardBuild): void {
  if (!next.running && next.activity && next.activities?.at(-1)?.activity !== next.activity) {
    next.activities = [...(next.activities ?? []), { at: next.finishedAt ?? Date.now(), activity: next.activity, attempt: next.attempt }].slice(-12)
  }
  build = next
  const file = path.join(app.getPath('userData'), 'wishboard-build.json')
  try {
    fs.writeFileSync(file + '.tmp', JSON.stringify({ ...next, updatedAt: new Date().toISOString() }), 'utf8')
    fs.renameSync(file + '.tmp', file)
  } catch (error) { logLine('[wishboard] could not save build status', (error as Error).message) }
  logLine('[wishboard] build', next)
}

function state(): WishboardState {
  const repository = store(), doc = repository.read()
  return {
    config: doc.config, modules: repository.info(doc), build,
    runtime: Object.fromEntries([...live].map(([id, instance]) => [id, { ready: instance.ready, error: instance.error }])),
  }
}
function changed(): void {
  if (notificationTimer) return
  notificationTimer = setTimeout(() => {
    notificationTimer = undefined
    sendToShelf('wishboard:changed', state())
  }, 60)
}
function progress(update: BoardBuildProgress): void {
  if (!build?.running) return
  const now = Date.now()
  const milestone = update.activity && (update.activity !== build.activity || (update.attempt !== undefined && update.attempt !== build.attempt))
  const next = { ...build, ...update, lastActivityAt: now }
  if (milestone) {
    next.activities = [...(build.activities ?? []), { at: now, activity: update.activity!, attempt: next.attempt }].slice(-12)
    recordBuild(next)
  } else {
    build = next
  }
  if (milestone) {
    progressSentAt = now
    changed()
  } else if (now - progressSentAt >= 250) {
    progressSentAt = now
    // Streaming counters do not require re-reading every module and its saved records.
    sendToShelf('wishboard:progress', build)
  }
}
function snapshot(id: string): ModuleSnapshot {
  const doc = store().read()
  if (!doc.modules[id]) throw new Error('wishboard.moduleMissing')
  return { ...doc.data[id], inputs: boardInputs(doc, id), lang: runtimeLanguage ?? getLang() }
}
function publish(id: string, revision: unknown, value: unknown): ModuleSnapshot {
  const before = store().read().data[id]?.revision
  const doc = store().commit(id, revision, value)
  if (before !== doc.data[id]?.revision) {
    for (const [consumer, module] of Object.entries(doc.modules)) {
      if (module.definition.connections.some(connection => connection.sourceCellId === id)) notifyBoardInputs(consumer)
    }
    changed()
  }
  return { ...doc.data[id], inputs: boardInputs(doc, id), lang: runtimeLanguage ?? getLang() }
}
function destroy(id: string): void {
  const instance = live.get(id)
  if (!instance) return
  if (host && !host.isDestroyed() && attached.has(id)) host.contentView.removeChildView(instance.view)
  attached.delete(id)
  awake.delete(id)
  live.delete(id)
  instance.dispose()
}
export function closeWishboardViews(): void {
  for (const id of [...live.keys()]) destroy(id)
}
export function stopWishboard(): void {
  controller?.abort()
  visible = false
  requested = []
  closeWishboardViews()
}
function applyViews(): void {
  if (!host || host.isDestroyed()) return
  const doc = store().read()
  for (const [id, instance] of live) {
    if (!doc.modules[id] || doc.modules[id].version !== instance.version) destroy(id)
  }
  const activePage = doc.config.pages.find(page => page.id === doc.config.active)!
  const allowed = new Set(activePage.cells.map(cell => cell.id))
  const rects = visible && host.isVisible() && !host.isMinimized() ? requested.filter(rect => allowed.has(rect.cellId)) : []
  const [hostWidth, hostHeight] = host.getContentSize()
  const wake: string[] = []
  // Load dependencies first. Their renderers may be detached while serving live output.
  function ensure(id: string): void {
    const module = doc.modules[id]
    if (!module || live.has(id)) return
    for (const connection of module.definition.connections) ensure(connection.sourceCellId)
    const instance = createBoardInstance(id, module.version, module.definition, () => snapshot(id), (revision, value) => publish(id, revision, value))
    live.set(id, instance)
  }
  for (const rect of rects) ensure(rect.cellId)
  for (const [id, instance] of live) {
    const rect = rects.find(rect => rect.cellId === id)
    const valid = rect && rect.x >= 0 && rect.y >= 0 && rect.width >= 30 && rect.height >= 30 &&
      rect.x + rect.width <= hostWidth + 1 && rect.y + rect.height <= hostHeight + 1 && !instance.error
    if (!valid) {
      if (attached.delete(id)) {
        awake.delete(id)
        instance.view.webContents.setBackgroundThrottling(true)
        instance.view.setVisible(false)
        host.contentView.removeChildView(instance.view)
      }
      continue
    }
    instance.view.setBounds({ x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) })
    if (!attached.has(id)) {
      host.contentView.addChildView(instance.view)
      instance.view.setVisible(true)
      attached.add(id)
    }
    if (instance.ready && !awake.has(id)) wake.push(id)
  }
  if (wake.length) {
    // Electron 37 on macOS can leave an embedded surface without a first frame.
    // Reapply its native parent, then wake only the attached renderers.
    host.setContentView(host.contentView)
    for (const id of wake) {
      live.get(id)?.view.webContents.setBackgroundThrottling(false)
      awake.add(id)
    }
  }
}
export function attachWishboardHost(win: BrowserWindow): void {
  host = win
  win.on('show', applyViews)
  win.on('hide', applyViews)
  win.on('minimize', applyViews)
  win.on('restore', applyViews)
  win.webContents.on('did-start-loading', () => { visible = false; requested = []; applyViews() })
  win.on('closed', () => { closeWishboardViews(); host = null; visible = false; requested = [] })
}

export function registerWishboardChannels(): void {
  try {
    const previous = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'wishboard-build.json'), 'utf8')) as BoardBuild
    if (typeof previous.cellId === 'string' && typeof previous.pageId === 'string') {
      build = previous.running ? { ...previous, running: false, phase: 'failed', activity: 'failed', finishedAt: previous.lastActivityAt, error: 'wishboard.interrupted' } : previous
    }
  } catch { /* No previous build yet. */ }
  registerBoardRuntimeChannels()
  onBoardRuntimeChanged(() => { applyViews(); changed() })
  handle('wishboard:get', () => state())
  handle('wishboard:activate', pageId => {
    const doc = store().read()
    if (typeof pageId !== 'string' || !doc.config.pages.some(page => page.id === pageId)) throw new Error('wishboard.invalid')
    if (doc.config.active !== pageId) store().configure({ ...doc.config, active: pageId })
    applyViews()
    changed()
    return state()
  })
  handle('wishboard:configure', value => {
    if (controller) throw new Error('wishboard.busy')
    store().configure(value)
    applyViews()
    for (const id of live.keys()) notifyBoardInputs(id)
    changed()
    return state()
  })
  handle('wishboard:views', (value, show, language) => {
    if (!validViewRects(value)) throw new Error('wishboard.invalid')
    const lang = language === 'zh' ? 'zh' : 'en'
    if (runtimeLanguage && runtimeLanguage !== lang) closeWishboardViews()
    runtimeLanguage = lang
    requested = value
    visible = show === true
    applyViews()
  })
  handle('wishboard:reload', id => {
    if (typeof id !== 'string') throw new Error('wishboard.invalid')
    destroy(id)
    applyViews()
    changed()
  })
  handle('wishboard:cancel', () => { controller?.abort() })
  handle('wishboard:generate', (pageId, cellId, wish, language) => {
    if (controller || isGachaBusy()) throw new Error('wishboard.busy')
    const doc = store().read()
    const cell = doc.config.pages.find(page => page.id === pageId)?.cells.find(cell => cell.id === cellId)
    if (!cell) throw new Error('wishboard.cellMissing')
    if (typeof wish !== 'string' || wish.trim().length < 2 || wish.length > 6000) throw new Error('wishboard.wishInvalid')
    const lang = language === 'zh' ? 'zh' : 'en'
    const abort = new AbortController()
    controller = abort
    setExternalBuildActive(true)
    const startedAt = Date.now()
    recordBuild({ pageId: pageId as string, cellId: cell.id, running: true, phase: 'generating', activity: 'connecting', attempt: 1, startedAt, lastActivityAt: startedAt, activities: [{ at: startedAt, activity: 'connecting', attempt: 1 }] })
    changed()
    void (async () => {
      try {
        const candidate = await generateBoardModule(doc, cell, wish, lang, abort.signal, async definition => {
          progress({ phase: 'checking', activity: 'contracts' })
          const testDoc = store().read()
          testDoc.modules[cell.id] = { definition, version: 0 }
          validateBoardGraph(testDoc.modules)
          const data = boardCandidateData(definition, testDoc.data[cell.id])
          progress({ activity: 'testing' })
          await verifyBoardModule(cell.id, definition, { ...data, inputs: boardInputs(testDoc, cell.id), lang }, definition.scenarios, abort.signal)
        }, progress)
        abort.signal.throwIfAborted()
        progress({ phase: 'checking', activity: 'installing' })
        store().install(cell.id, candidate, wish.trim())
        destroy(cell.id)
        applyViews()
        for (const id of live.keys()) notifyBoardInputs(id)
        recordBuild({ ...build!, running: false, phase: 'ready', activity: 'ready', finishedAt: Date.now() })
      } catch (error) {
        let message = (error as Error).message || 'wishboard.generationFailed'
        if (error instanceof HttpError) message = error.status === 402 ? 'wishboard.creditsMissing' : 'wishboard.generationFailed'
        recordBuild({ ...build!, running: false, phase: abort.signal.aborted ? 'cancelled' : 'failed', activity: abort.signal.aborted ? 'cancelled' : 'failed', finishedAt: Date.now(), error: abort.signal.aborted ? undefined : message })
      } finally {
        controller = null
        setExternalBuildActive(false)
        changed()
      }
    })()
    return state()
  })
}
