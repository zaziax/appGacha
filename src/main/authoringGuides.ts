import fs from 'node:fs'
import path from 'node:path'
import { resolveWorkspacePath } from './fcWorkspaceTools'

const references = new Map([
  ['overview', 'EGG_GUIDE.md'], ['api', 'egg.d.ts'], ['icons', 'icons-manifest.json'],
])

/** Keep documentation out of project searches while retaining optional runtime assets. */
export function templateFileFilter(template: string): (source: string) => boolean {
  const docs = new Set(['EGG_GUIDE.md', 'egg.d.ts', 'guides'])
  return source => !docs.has(path.relative(template, source).split(path.sep)[0])
}

/** Resolve only published documentation in the host resource tree. Never read a draft's copy. */
export function readAuthoringGuide(template: string, topic: string): string {
  if (!/^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/.test(topic)) throw new Error('Invalid guide topic')
  const fixed = references.get(topic)
  const key = topic.replace(/^guides\//, '')
  const candidates = fixed ? [fixed] : ['guides/' + key + '.md', 'guides/' + key + '/index.md']
  for (const relative of candidates) {
    const target = resolveWorkspacePath(template, relative)
    if (!fs.existsSync(target)) continue
    const text = fs.readFileSync(target, 'utf8')
    if (text.length > 100000) throw new Error('Guide too large. Choose a narrower topic.')
    return text
  }
  throw new Error('Unknown guide topic. Available topics include overview, submission, dev, maintenance, api, icons, desktop, widget, libraries, backend, net-lan and verification.')
}
