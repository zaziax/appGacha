import fs from 'node:fs'
import path from 'node:path'
import { decodeSubmission, deliveryLimit, isPrivateProjectSegment, MAX_SUBMISSION_BYTES, MAX_SUBMISSION_FILES, submissionKind, type SubmissionFile } from './submission'
import { BACKEND_ENTRY, BACKEND_LOCK, BACKEND_SOURCE } from './backend'

export const SHARED_ASSETS = ['base.css', 'icons.svg', 'icons-manifest.json', 'widget.css', 'widget.js', 'vendor']
const supplied = new Set([...SHARED_ASSETS, 'EGG_GUIDE.md', 'egg.d.ts', 'guides', 'EGGDOC.md', 'build-report.json', 'checkpoint.json', '.last-check.png'])
export const CHECKOUT_RECEIPT = '.appgacha-checkout.json'

/** Only use installed mode for a registered, explicitly granted app. Never
 * serialize live manifest metadata, user files or host bookkeeping. */
export function readSubmission(directory: string, mode: 'local' | 'installed' | 'checkout' = 'local'): SubmissionFile[] {
  const root = path.resolve(directory)
  if (!fs.lstatSync(root).isDirectory()) throw new Error('Select a real delivery directory')
  const managed = mode === 'installed' && fs.existsSync(path.join(root, BACKEND_SOURCE))
  const files: SubmissionFile[] = []
  let total = 0
  const walk = (relative: string) => {
    for (const entry of fs.readdirSync(path.join(root, relative), { withFileTypes: true })) {
      if (entry.name === '.DS_Store') continue
      const file = relative ? relative + '/' + entry.name : entry.name
      if (mode === 'checkout' && file === CHECKOUT_RECEIPT) continue
      if (mode === 'installed') {
        if (supplied.has(file) || (!relative && entry.name.toLowerCase() === 'data')) continue
        if (managed && (file === BACKEND_LOCK || file === BACKEND_ENTRY)) continue
      }
      if (isPrivateProjectSegment(entry.name) || file.length > 240 || file.split('/').length > 16 || entry.isSymbolicLink()) {
        throw new Error('Remove private or linked entries from the delivery directory: ' + file)
      }
      const full = path.join(root, file)
      if (entry.isDirectory()) { walk(file); continue }
      const kind = submissionKind(file)
      const stat = fs.lstatSync(full)
      if (!stat.isFile() || stat.nlink !== 1) throw new Error('Expected an unlinked regular file: ' + file)
      total += stat.size
      if (files.length >= MAX_SUBMISSION_FILES || total > MAX_SUBMISSION_BYTES || stat.size > deliveryLimit(file)) throw new Error('Delivery size limit exceeded at ' + file)
      const data = fs.readFileSync(full)
      if (mode === 'installed' && file === 'manifest.json') {
        const { name, permissions, backend, window } = JSON.parse(data.toString('utf8'))
        const spec = window && {
          type: window.type, width: window.width, height: window.height,
          alwaysOnTop: window.alwaysOnTop, autoStart: window.autoStart,
        }
        files.push({ path: file, content: JSON.stringify({ name, permissions, window: spec, backend }, null, 2) })
      } else if (kind === 'binary') files.push({ path: file, content: data.toString('base64'), encoding: 'base64' })
      else files.push({ path: file, content: new TextDecoder('utf-8', { fatal: true }).decode(data) })
    }
  }
  walk('')
  decodeSubmission(files)
  return files
}
