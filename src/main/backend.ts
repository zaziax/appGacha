import { utilityProcess, type BrowserWindow } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { BACKEND_ENTRY, BACKEND_MAX_BYTES, isBackendSpec, rpcJson, RPC_MAX_BYTES } from '../shared/backend'
import type { EggContext } from './eggs'
import { trackEggWorker } from './eggWorkers'
import { requestBackendTrust } from './backendTrust'

interface Pending {
  resolve(value: unknown): void
  reject(error: Error): void
  timer: NodeJS.Timeout
}
interface Session {
  prompt: AbortController
  ready: Promise<Electron.UtilityProcess>
  worker?: Electron.UtilityProcess
  pending: Map<number, Pending>
}
const sessions = new Map<EggContext, Session>()
let sequence = 0

function finish(session: Session, reason: string) {
  for (const request of session.pending.values()) {
    clearTimeout(request.timer)
    request.reject(new Error(reason))
  }
  session.pending.clear()
}
export function closeBackend(ctx: EggContext, reason = 'Backend closed') {
  const session = sessions.get(ctx)
  if (!session) return
  sessions.delete(ctx)
  session.prompt.abort()
  finish(session, reason)
  session.worker?.kill()
}
export function closeAllBackends() {
  for (const ctx of sessions.keys()) closeBackend(ctx)
}

async function start(ctx: EggContext, session: Session, win: BrowserWindow) {
  const file = path.join(ctx.dir, BACKEND_ENTRY)
  const stat = fs.lstatSync(file)
  if (!stat.isFile() || stat.size > BACKEND_MAX_BYTES) throw new Error('Invalid backend.cjs')
  const source = fs.readFileSync(file, 'utf8')
  const digest = createHash('sha256').update(source).digest('hex').slice(0, 16)
  const approved = await requestBackendTrust(win, ctx.manifest.name, digest, session.prompt.signal)
  if (!approved) throw new Error('Backend permission denied')
  if (sessions.get(ctx) !== session || win.isDestroyed()) throw new Error('Backend closed')
  const dataDir = path.join(ctx.dir, 'data', 'backend')
  fs.mkdirSync(dataDir, { recursive: true })
  // Do not copy launcher tokens, signing or provider credentials into the child.
  const env: Record<string, string> = {}
  for (const key of ['PATH', 'HOME', 'USERPROFILE', 'SystemRoot', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'TZ']) {
    const value = process.env[key]
    if (value) env[key] = value
  }
  const worker = utilityProcess.fork(path.join(__dirname, 'backendWorker.js'), [], {
    serviceName: 'AppGacha Node', env, cwd: dataDir, stdio: 'ignore',
  })
  trackEggWorker(ctx.eggId, worker)
  session.worker = worker
  worker.on('exit', () => {
    if (sessions.get(ctx) === session) sessions.delete(ctx)
    finish(session, 'Backend process exited')
  })
  worker.on('message', msg => {
    const request = session.pending.get(msg?.id)
    if (!request) return
    session.pending.delete(msg.id)
    clearTimeout(request.timer)
    if (typeof msg.error === 'string') return request.reject(new Error(msg.error.slice(0, 2048)))
    try {
      if (typeof msg.json !== 'string' || Buffer.byteLength(msg.json) > RPC_MAX_BYTES) throw new Error()
      request.resolve(JSON.parse(msg.json))
    } catch { request.reject(new Error('Invalid backend response')) }
  })
  worker.postMessage({ type: 'start', source, context: { appDir: ctx.dir, eggId: ctx.eggId, dataDir } })
  return worker
}

export async function callBackend(ctx: EggContext, win: BrowserWindow, method: unknown, params: unknown, preview?: unknown) {
  if (!isBackendSpec(ctx.manifest.backend)) throw new Error('No Node backend declared')
  if (typeof method !== 'string' || !/^[a-zA-Z][\w]{0,63}$/.test(method) || method === 'constructor') throw new Error('Invalid backend method')
  const input = rpcJson(params)
  if (ctx.testMode || ctx.ephemeral) {
    if (preview === undefined) throw new Error('Backend disabled during verification. Supply preview data.')
    return JSON.parse(rpcJson(preview))
  }
  let session = sessions.get(ctx)
  if (!session) {
    if (!win.isVisible()) throw new Error('Backend unavailable in a hidden window')
    const created: Session = { prompt: new AbortController(), pending: new Map(), ready: Promise.resolve().then(() => start(ctx, created, win)) }
    sessions.set(ctx, created)
    session = created
  }
  // Concurrent requests share one prompt. Denial stays in effect until the last view closes.
  const worker = await session.ready
  if (sessions.get(ctx) !== session) throw new Error('Backend closed')
  if (session.pending.size >= 32) throw new Error('Backend busy')
  const id = ++sequence
  return new Promise<unknown>((resolve, reject) => {
    const timer = setTimeout(() => closeBackend(ctx, 'Backend timed out'), 30_000)
    session.pending.set(id, { resolve, reject, timer })
    try { worker.postMessage({ type: 'call', id, method, input }) }
    catch { closeBackend(ctx, 'Backend unavailable') }
  })
}
