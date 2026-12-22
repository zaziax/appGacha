import fs from 'node:fs'
import { createHash } from 'node:crypto'
import { parseArgs } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { callAgentTool } from './client'
import { readCheckout, readSubmission, resumeCheckout, saveCheckout } from './submission'

type Receipt = { draft_id: string; revision: number }
type Session = { draft_id: string; session_id: string }
type Job = { state: string; error?: string; result?: { session_id?: string; ok: boolean } }
const emit = (event: string, detail: object) => console.log(JSON.stringify({ event, ...detail }))
const message = (error: unknown) => error instanceof Error ? error.message : 'Preview failed'

/** The local CLI watches an explicit delivery directory. Only portable files
 * cross the existing authenticated bridge. No host path or watch permission. */
export async function develop(args: string[], stdin: () => Promise<string>) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    help: { type: 'boolean', short: 'h' }, 'egg-id': { type: 'string' },
    'draft-id': { type: 'string' }, 'expected-revision': { type: 'string' },
    scenarios: { type: 'string' },
  } })
  if (values.help) return console.log('appgacha dev <directory> [--egg-id ID | --draft-id ID --expected-revision N] [--scenarios JSON|-]\nWatch a delivery directory. Opens a disposable test window, streams JSON events and reloads after saves. Saves a draft without installing. Use test data only. Ctrl+C stops the preview. See guide --topic dev.')
  const dir = positionals[0], eggId = values['egg-id']
  const id = values['draft-id'], revision = values['expected-revision']
  if (positionals.length !== 1 || !fs.lstatSync(dir).isDirectory() || (id !== undefined) !== (revision !== undefined)
      || (id !== undefined && (!id || eggId !== undefined || !/^[1-9]\d*$/.test(revision!)))) throw new Error('Invalid arguments. See dev --help.')
  const scenarios = values.scenarios === undefined ? undefined : JSON.parse(values.scenarios === '-' ? await stdin() : values.scenarios)
  if (scenarios !== undefined && !Array.isArray(scenarios)) throw new Error('Expected a JSON array of scenarios')
  let local = eggId === undefined ? undefined : readCheckout(dir, eggId)
  let receipt: Receipt | undefined = id ? { draft_id: id, revision: Number(revision) } : undefined
  let session: Session | undefined, pending: string | undefined
  let lastHash = '', lastLogs = '', nextLog = 0
  let changed = Date.now(), stopped = false, watcherError: Error | undefined
  const stop = () => {
    stopped = true
    if (pending) void callAgentTool('cancel_job', { job_id: pending }).catch(() => {})
  }
  const watcher = fs.watch(dir, { recursive: true }, () => { changed = Date.now() })
  watcher.on('error', error => { watcherError = error; stop() })
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  const logs = async () => {
    if (!session) return
    let result
    try { result = await callAgentTool('dev_logs', session) }
    catch (error) {
      if (/Development preview closed or replaced/.test(message(error))) { session = undefined; stop(); return }
      throw error
    }
    const serialized = JSON.stringify(result)
    if (serialized !== lastLogs) emit('logs', { ...session, result })
    lastLogs = serialized
    nextLog = Date.now() + 5000
  }
  try {
    while (!stopped) {
      await delay(80)
      if (stopped) break
      if (!changed || Date.now() - changed < 200) {
        if (session && Date.now() >= nextLog) await logs()
        continue
      }
      const savedAt = changed
      changed = 0
      let files
      try { files = readSubmission(dir, local ? 'checkout' : 'local') }
      catch (error) {
        if (!receipt && !local) throw error
        emit('source_error', { error: message(error), watching: true })
        continue
      }
      const hash = createHash('sha256').update(JSON.stringify(files)).digest('hex')
      if (hash === lastHash) continue
      if (local && !receipt) {
        local = await resumeCheckout(dir, local)
        receipt = { draft_id: local.draft_id!, revision: local.revision! }
      }
      if (stopped) break
      receipt = await callAgentTool('submit_project', {
        files, draft_id: receipt?.draft_id, expected_revision: receipt?.revision,
        egg_id: local?.egg_id, expected_base: local?.base_revision,
      }) as Receipt
      session = undefined
      lastHash = hash
      const { draft_id, revision: updated } = receipt
      emit('submitted', { draft_id, revision: updated })
      if (local) saveCheckout(dir, { egg_id: local.egg_id, base_revision: local.base_revision, draft_id, revision: updated })
      if (stopped) break
      const started = await callAgentTool('start_dev', { draft_id, expected_revision: updated, scenarios }) as { job_id: string }
      pending = started.job_id
      if (stopped) stop()
      let job: Job
      do {
        job = await callAgentTool('get_job', { job_id: pending, wait_ms: 10000 }) as Job
      } while (job.state === 'running')
      pending = undefined
      if (job.result?.session_id) session = { draft_id, session_id: job.result.session_id }
      emit(session ? 'preview' : 'preview_error', { draft_id, revision: updated, elapsed_ms: Date.now() - savedAt, ...job })
      if (session && !stopped) { lastLogs = ''; await logs() }
    }
    if (watcherError) throw watcherError
  } finally {
    watcher.close()
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
    if (session) await callAgentTool('stop_dev', session).catch(() => {})
    if (receipt) emit('stopped', { draft_id: receipt.draft_id, revision: receipt.revision })
  }
}
