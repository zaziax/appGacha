import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { DriverJob } from '../src/main/fcDriver'
import { getEgg, loadManifest, registerEgg, removeEgg } from '../src/main/eggs'
import { hasBackup, loadCheckpoint, restoreLatestBackup, resumeGacha, runUpgrade } from '../src/main/pipeline'

const host = vi.hoisted(() => ({ root: '', probe: vi.fn(), close: vi.fn() }))
vi.mock('../src/main/paths', () => ({
  appRoot: (...parts: string[]) => path.join(host.root, ...parts),
  dataRoot: (...parts: string[]) => path.join(host.root, ...parts)
}))
vi.mock('../src/main/space', () => ({ closeForReplacement: host.close }))
vi.mock('../src/main/settings', () => ({ getAiSettings: () => undefined }))
vi.mock('../src/main/test', () => ({ testEgg: host.probe }))
vi.mock('../src/main/log', () => ({ logLine: vi.fn() }))
vi.mock('../src/main/buildDriver', () => ({ runBuildDriver: vi.fn() }))
vi.mock('../src/main/eggDoc', () => ({ generateEggDoc: () => 'app docs' }))
vi.mock('../src/main/finalArtifact', () => ({
  pruneBuildResources: vi.fn(),
  verifyFinalArtifact: async () => ({ level: 'startup', scenariosPassed: 0 })
}))

const id = 'test-upgrade'
const success = { ok: true, rounds: 1, turns: 1 }
let live: string, draft: string, backups: string
const read = (dir: string, name: string) => fs.readFileSync(path.join(dir, name), 'utf8')
const write = (dir: string, name: string, value: string) => {
  fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true })
  fs.writeFileSync(path.join(dir, name), value)
}
const driver = async (job: DriverJob) => {
  draft = job.stagingDir
  expect(fs.existsSync(path.join(draft, 'data'))).toBe(false)
  write(draft, 'app.js', 'new code')
  write(draft, 'backend-src/index.ts', 'new source')
  write(draft, '.last-check.png', 'screenshot')
  write(live, 'data/db-wal', 'latest WAL')
  job.onCheckpoint?.({ messages: [], rounds: 1, turns: 1, totalTokens: 10 })
  return success
}
const upgrade = () => runUpgrade(id, 'Add a metronome', 'en', vi.fn(), driver)
beforeEach(() => {
  host.root = fs.mkdtempSync(path.join(os.tmpdir(), 'appgacha-upgrade-'))
  live = path.join(host.root, 'eggs/🎹.gacha')
  backups = path.join(host.root, 'backups', id)
  write(live, 'manifest.json', JSON.stringify({ eggId: id, name: 'Keys', version: '1.0.0', hostApiVersion: '1', permissions: [] }))
  write(live, 'index.html', '<body>Keys</body>')
  write(live, 'app.js', 'old code')
  write(live, 'data/db-wal', 'original WAL')
  write(live, 'backend-src/index.ts', 'old source')
  registerEgg(live)
  host.probe.mockReset().mockResolvedValue({ ok: true })
  host.close.mockReset()
})
afterEach(() => {
  vi.restoreAllMocks()
  removeEgg(id)
  if (path.dirname(host.root) !== os.tmpdir() || !path.basename(host.root).startsWith('appgacha-upgrade-')) throw new Error('Unsafe test cleanup')
  fs.rmSync(host.root, { recursive: true, force: true })
})

it('publishes only approved code and latest live data, and rolls back only on explicit request', async () => {
  host.probe.mockImplementationOnce(async (dir, opts) => {
    expect(opts.migrationDataDir).toBe(path.join(live, 'data'))
    expect(fs.existsSync(path.join(dir, 'data'))).toBe(false)
    write(dir, 'data/db-wal', 'probe changes')
    write(live, 'data/backend/episode.mp3', 'downloaded while testing')
    return { ok: true }
  })
  expect(await upgrade()).toMatchObject({ ok: true, eggId: id })
  expect(host.close).toHaveBeenCalledTimes(3)
  expect(getEgg(id)?.manifest.version).toBe('1.1.0')
  expect(loadManifest(live).eggId).toBe(id)
  expect(read(live, 'app.js')).toBe('new code')
  expect(read(live, 'backend-src/index.ts')).toBe('new source')
  expect(read(live, 'data/db-wal')).toBe('latest WAL')
  expect(read(live, 'data/backend/episode.mp3')).toBe('downloaded while testing')
  expect(fs.existsSync(draft)).toBe(false)
  expect(fs.existsSync(path.join(live, 'checkpoint.json'))).toBe(false)
  expect(fs.existsSync(path.join(live, '.last-check.png'))).toBe(false)
  expect(hasBackup(id)).toBe(true)
  expect(restoreLatestBackup(id, live)).toBe('Keys')
  expect(read(live, 'app.js')).toBe('old code')
  expect(read(live, 'backend-src/index.ts')).toBe('old source')
  expect(read(live, 'data/db-wal')).toBe('original WAL')
})

it.each(['copy', 'rename'])('preserves newer data and a resumable draft after a failed %s', async phase => {
  const copy = fs.copyFileSync, rename = fs.renameSync
  const copySpy = vi.spyOn(fs, 'copyFileSync').mockImplementation((from, to, flags) => {
    if (phase === 'copy' && String(from) === path.join(live, 'data/db-wal') && String(to).startsWith(path.dirname(live))) {
      throw new Error('ENOSPC')
    }
    return copy(from, to, flags)
  })
  const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (phase === 'rename' && path.basename(String(from)) === 'candidate' && String(to) === live) throw new Error('EPERM')
    return rename(from, to)
  })
  const result = await upgrade()
  expect(result).toMatchObject({ ok: false, error: phase === 'copy' ? 'ENOSPC' : 'EPERM' })
  expect(read(live, 'data/db-wal')).toBe('latest WAL')
  expect(read(live, 'app.js')).toBe('old code')
  expect(loadManifest(draft).eggId).toBe(result.pendingBuildId)
  expect(loadCheckpoint(result.pendingBuildId!)?.realEggId).toBe(id)
  copySpy.mockRestore()
  renameSpy.mockRestore()
  write(live, 'data/db-wal', 'updated before retry')
  expect(await resumeGacha(result.pendingBuildId!, vi.fn(), async () => success)).toMatchObject({ ok: true })
  expect(read(live, 'app.js')).toBe('new code')
  expect(read(live, 'data/db-wal')).toBe('updated before retry')
  expect(loadManifest(live).upgrades).toHaveLength(1)
})

it('rejects a stale resume before invoking the model or replacing a newer version', async () => {
  host.probe.mockResolvedValueOnce({ ok: false, error: 'migration failed' })
  const result = await upgrade()
  expect(result).toMatchObject({ ok: false, error: { key: 'err.migrateFailed' } })
  expect(read(live, 'app.js')).toBe('old code')
  expect(read(live, 'data/db-wal')).toBe('latest WAL')
  expect(fs.existsSync(path.join(draft, 'data'))).toBe(false)
  write(live, 'manifest.json', JSON.stringify({ ...loadManifest(live), version: '3.0.0' }))
  const model = vi.fn(driver)
  expect(await resumeGacha(result.pendingBuildId!, vi.fn(), model)).toMatchObject({ ok: false, error: expect.stringContaining('changed') })
  expect(model).not.toHaveBeenCalled()
  expect(loadManifest(live).version).toBe('3.0.0')
})

it('ignores incomplete backup folders and rejects mismatched snapshots without touching live files', async () => {
  write(backups, '.appgacha-install-interrupted/candidate/app.js', 'incomplete')
  expect(hasBackup(id)).toBe(false)
  expect(hasBackup('..')).toBe(false)
  expect((await upgrade()).ok).toBe(true)
  const snapshot = path.join(backups, fs.readdirSync(backups).find(item => !item.startsWith('.'))!)
  write(snapshot, 'manifest.json', JSON.stringify({ ...loadManifest(snapshot), eggId: 'another' }))
  expect(() => restoreLatestBackup(id, live)).toThrow('mismatch')
  expect(read(live, 'data/db-wal')).toBe('latest WAL')
  expect(read(live, 'app.js')).toBe('new code')
})

it('never presents a partial backup when disk space runs out', async () => {
  vi.spyOn(fs, 'copyFileSync').mockImplementationOnce(() => { throw new Error('ENOSPC') })
  expect(await upgrade()).toMatchObject({ ok: false, error: 'ENOSPC' })
  expect(hasBackup(id)).toBe(false)
  expect(read(live, 'data/db-wal')).toBe('original WAL')
})
