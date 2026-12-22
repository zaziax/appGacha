import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { CHECKOUT_RECEIPT, readSubmission } from '../shared/deliveryFiles'
import { decodeSubmission, type SubmissionFile } from '../shared/submission'
import { callAgentTool } from './client'
export { readSubmission }

interface Checkout {
  egg_id: string
  base_revision: string
  draft_id?: string
  revision?: number
}

export function saveCheckout(dir: string, meta: Checkout) {
  const tmp = path.join(dir, '.receipt-' + randomUUID())
  fs.writeFileSync(tmp, JSON.stringify(meta) + '\n', { flag: 'wx', mode: 0o600 })
  try { fs.renameSync(tmp, path.join(dir, CHECKOUT_RECEIPT)) }
  finally { fs.rmSync(tmp, { force: true }) }
}

export function readCheckout(dir: string, id: string): Checkout {
  if (!fs.lstatSync(dir).isDirectory()) throw new Error('Select a real checkout directory')
  const file = path.join(dir, CHECKOUT_RECEIPT)
  const stat = fs.lstatSync(file, { throwIfNoEntry: false })
  if (!stat?.isFile() || stat.size > 2048 || stat.nlink !== 1) throw new Error('Missing or invalid checkout receipt. Use checkout first.')
  const meta: Checkout = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (meta.egg_id !== id || !/^[a-f0-9]{64}$/.test(meta.base_revision) ||
    (meta.draft_id !== undefined && (typeof meta.draft_id !== 'string' || !meta.draft_id || !Number.isSafeInteger(meta.revision)))) {
    throw new Error('Wrong app ID or invalid checkout metadata')
  }
  return meta
}

export async function checkout(id: string, directory: string) {
  const dir = path.resolve(directory)
  if (fs.lstatSync(dir, { throwIfNoEntry: false })) throw new Error('Choose a new checkout directory')
  const result = await callAgentTool('checkout_app', { egg_id: id, format: 'files' }) as Checkout & { source: SubmissionFile[] }
  const { entries } = decodeSubmission(result.source)
  const { egg_id, base_revision, draft_id, revision } = result
  const meta = { egg_id, base_revision, draft_id, revision }
  fs.mkdirSync(dir, { mode: 0o700 })
  for (const [file, data] of entries) {
    const dest = path.join(dir, file)
    fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 })
    fs.writeFileSync(dest, data, { flag: 'wx', mode: 0o600 })
  }
  saveCheckout(dir, meta)
  return { ...meta, directory, files: entries.size }
}

/** After a successful commit, reusing a local worktree requires a fresh draft
 * pinned to the revision we actually published, never to an intervening edit. */
export async function resumeCheckout(dir: string, meta: Checkout) {
  if (meta.draft_id) return meta
  const next = await callAgentTool('checkout_app', { egg_id: meta.egg_id, expected_base: meta.base_revision }) as Checkout
  saveCheckout(dir, { ...meta, draft_id: next.draft_id, revision: next.revision })
  return next
}
