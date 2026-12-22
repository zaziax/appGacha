import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { registerEgg, removeEgg } from '../src/main/eggs'
import { McpAuth } from '../src/main/mcp/auth'
import { McpDrafts, type McpDraftDependencies } from '../src/main/mcp/drafts'
import { AppMaintenance } from '../src/main/mcp/maintenance'
import { hasBackup } from '../src/main/upgradeDelivery'

const host = vi.hoisted(() => ({ root: '', probe: vi.fn(), close: vi.fn() }))
vi.mock('../src/main/paths', () => ({ dataRoot: (...p: string[]) => path.join(host.root, ...p) }))
vi.mock('../src/main/space', () => ({ closeForReplacement: host.close }))
vi.mock('../src/main/test', () => ({ testEgg: host.probe }))
vi.mock('../src/main/log', () => ({ logLine: vi.fn() }))
vi.mock('../src/main/eggDoc', () => ({ generateEggDoc: () => 'updated docs' }))
vi.mock('../src/main/finalArtifact', () => ({ pruneBuildResources: vi.fn() }))

const id = 'synth'
let live: string, auth: McpAuth, owner: string, other: string
let drafts: McpDrafts, maintenance: AppMaintenance, deps: McpDraftDependencies
const at = (...p: string[]) => path.join(host.root, ...p)
const write = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(live, file)), { recursive: true })
  fs.writeFileSync(path.join(live, file), text)
}
const open = () => new McpDrafts(at('drafts'), at('template'), at('eggs'), deps)
const done = (job: { job_id: string }) => drafts.waitJob(owner, job.job_id, 3000)
beforeEach(() => {
  host.root = fs.mkdtempSync(path.join(os.tmpdir(), 'appgacha-maintenance-test-'))
  live = at('eggs', 'Keys.gacha')
  fs.mkdirSync(at('template'))
  write('manifest.json', JSON.stringify({ eggId: id, name: 'Keys', permissions: ['storage'], hostApiVersion: '1',
    version: '1.0.0', wish: 'PRIVATE wish', upgrades: [{ wish: 'PRIVATE upgrade' }] }))
  write('index.html', '<body>Keys</body>')
  write('app.js', 'const tempo = 120')
  write('data/records.json', 'PRIVATE records')
  write('EGGDOC.md', 'PRIVATE description')
  write('build-report.json', 'PRIVATE diagnostics')
  registerEgg(live)
  auth = new McpAuth(at('auth.json'))
  auth.setEnabled(true)
  owner = auth.create('first').id
  other = auth.create('second').id
  maintenance = new AppMaintenance(auth, vi.fn())
  deps = { maintenance, allowed: o => auth.has(o), busy: () => false, changed: vi.fn(), registered: vi.fn(),
    check: async () => ({ ok: true }), verify: async () => ({ level: 'startup' }) }
  drafts = open()
  host.probe.mockReset().mockResolvedValue({ ok: true })
  host.close.mockReset()
})
afterEach(() => {
  removeEgg(id)
  if (path.dirname(host.root) !== os.tmpdir() || !path.basename(host.root).startsWith('appgacha-maintenance-test-')) throw new Error('Unsafe cleanup')
  fs.rmSync(host.root, { recursive: true, force: true })
})

it('persists only the approved connection and source, and never checks out private app records', () => {
  expect(drafts.apps(owner)).toEqual([])
  expect(() => drafts.checkout(owner, id, true)).toThrow(/maintenance access/)
  maintenance.setAccess(owner, id, true)
  auth = new McpAuth(at('auth.json'))
  deps.maintenance = maintenance = new AppMaintenance(auth, vi.fn())
  const info = drafts.inspect(owner, id)
  expect(drafts.apps(owner)).toEqual([info])
  expect(drafts.apps(other)).toEqual([])
  const copy = drafts.checkout(owner, id, true, info.base_revision)
  expect(copy.source?.map(f => f.path).sort()).toEqual(['app.js', 'index.html', 'manifest.json'])
  expect(JSON.stringify([info, copy])).not.toContain('PRIVATE')
  expect(() => drafts.read(other, copy.draft_id, 'app.js')).toThrow(/not found/)
  expect(() => drafts.read(owner, copy.draft_id, 'data/records.json')).toThrow()
  write('data/records.json', 'new record')
  write('EGGDOC.md', 'new docs')
  drafts = open()
  expect(drafts.inspect(owner, id)).toEqual(info)
  expect(() => drafts.files(owner, copy.draft_id)).not.toThrow()
  write('app.js', 'const tempo = 60')
  expect(drafts.apps(owner)).toEqual([])
  expect(() => drafts.read(owner, copy.draft_id, 'app.js')).toThrow(/changed/)
  maintenance.setAccess(owner, id, true)
  expect(() => drafts.checkout(owner, id, false, info.base_revision)).toThrow(/changed/)
  expect(() => drafts.read(owner, copy.draft_id, 'app.js')).toThrow(/changed/)
  expect(drafts.inspect(owner, id).base_revision).not.toEqual(info.base_revision)
  maintenance.setAccess(owner, id, false)
  expect(new McpAuth(at('auth.json')).grantRevision(owner, id)).toBeUndefined()
})

it('keeps managed dependency pins with the host across complete replacements', () => {
  write('base.css', 'body { color: navy }')
  write('vendor/helper.js', 'export const pinned = true')
  fs.writeFileSync(at('template', 'base.css'), 'body { color: red }')
  write('backend-src/index.ts', 'export const version = 1')
  write('backend-src/appgacha.lock.json', '{"pins":[]}')
  write('backend.cjs', 'compiled output')
  maintenance.setAccess(owner, id, true)
  const { source, draft_id, revision } = drafts.checkout(owner, id, true)
  expect(source?.map(f => f.path)).toContain('backend-src/index.ts')
  expect(source?.map(f => f.path)).not.toContain('backend-src/appgacha.lock.json')
  expect(source?.map(f => f.path)).not.toContain('backend.cjs')
  drafts.submit(owner, source, 'add metronome', draft_id, revision)
  const dir = at('drafts', draft_id, 'source')
  expect(fs.readFileSync(path.join(dir, 'backend-src/appgacha.lock.json'), 'utf8')).toBe('{"pins":[]}')
  expect(fs.readFileSync(path.join(dir, 'backend.cjs'), 'utf8')).toBe('compiled output')
  expect(fs.readFileSync(path.join(dir, 'base.css'), 'utf8')).toContain('navy')
  expect(fs.readFileSync(path.join(dir, 'vendor/helper.js'), 'utf8')).toContain('pinned')
})

it('requires a checked revision bound to the exact application and operation', async () => {
  maintenance.setAccess(owner, id, true)
  const { draft_id, revision, source } = drafts.checkout(owner, id, true)
  expect(() => drafts.submit(owner, source, undefined, draft_id, revision, { eggId: id, base: 'old' })).toThrow(/receipt/)
  const fresh = drafts.submit(owner, source)
  expect(() => drafts.update(owner, fresh.draft_id, fresh.revision, id)).toThrow(/request_install/)
  expect(() => drafts.install(owner, draft_id, revision)).toThrow(/request_update/)
  expect(() => drafts.update(owner, draft_id, revision, 'other')).toThrow(/request_update/)
  expect(() => drafts.update(owner, draft_id, revision, id)).toThrow(/successful check/)
  expect(() => drafts.update(owner, draft_id, revision + 1, id)).toThrow(/Stale/)
  expect(await done(drafts.check(owner, draft_id))).toMatchObject({ result: { ok: true } })
  const next = drafts.submit(owner, source, 'edited', draft_id, revision)
  expect(() => drafts.update(owner, draft_id, next.revision, id)).toThrow(/successful check/)
  expect(host.close).not.toHaveBeenCalled()
})

it.each(['revoke', 'source', 'candidate', 'migration'])('stops an in-flight update on %s failure', async phase => {
  maintenance.setAccess(owner, id, true)
  const { draft_id, revision } = drafts.checkout(owner, id, false)
  await done(drafts.check(owner, draft_id))
  host.probe.mockImplementationOnce(async (candidate: string) => {
    if (phase === 'revoke') {
      maintenance.setAccess(owner, id, false)
      drafts.stopMaintenance(owner, id)
    }
    if (phase === 'candidate') fs.writeFileSync(path.join(candidate, 'app.js'), 'tampered')
    if (phase === 'source') write('app.js', 'newer code')
    if (phase === 'migration') throw new Error('PRIVATE migration data')
    return { ok: true }
  })
  const job = await done(drafts.update(owner, draft_id, revision, id))
  expect(host.probe).toHaveBeenCalledOnce()
  expect(job.state).toBe(phase === 'revoke' ? 'cancelled' : 'failed')
  expect(JSON.stringify([job, drafts.list(owner)])).not.toContain('PRIVATE')
  expect(hasBackup(id)).toBe(false)
  expect(fs.readFileSync(path.join(live, 'app.js'), 'utf8')).toBe(phase === 'source' ? 'newer code' : 'const tempo = 120')
  expect(fs.readFileSync(path.join(live, 'data/records.json'), 'utf8')).toBe('PRIVATE records')
  expect(fs.readdirSync(at('eggs'))).toEqual(['Keys.gacha'])
})
