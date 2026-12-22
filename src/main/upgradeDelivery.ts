import fs from 'node:fs'
import path from 'node:path'
import { getEgg, loadManifest, type EggContext } from './eggs'
import { installEggAtomically, upgradeEggAtomically } from './atomicEggInstall'
import { dataRoot } from './paths'
import { closeForReplacement } from './space'
import { testEgg } from './test'
import { logLine } from './log'
import { generateEggDoc } from './eggDoc'

const MAX_BACKUPS_PER_EGG = 5
export const warnInstall = (message: string) => logLine('[pipeline]', message)

function backupsDir(eggId: string): string {
  if (!eggId || /[\\/:\0]/.test(eggId) || /[. ]$/.test(eggId)) throw new Error('Invalid backup ID')
  return dataRoot('backups', eggId)
}

function backupNames(dir: string): string[] {
  if (!fs.existsSync(dir)) return []
  // Never treat a temporary install, a failed rollback or an unrelated file as a snapshot.
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/.test(entry.name))
    .map(entry => entry.name).sort()
}

export function hasBackup(eggId: string): boolean {
  try { return backupNames(backupsDir(eggId)).length > 0 }
  catch { return false }
}

export function backupEgg(eggId: string, eggDir: string): void {
  const dir = backupsDir(eggId)
  fs.mkdirSync(dir, { recursive: true })
  const dest = path.join(dir, new Date().toISOString().replace(/[:.]/g, '-'))
  installEggAtomically(eggDir, dest, false, warnInstall)
  for (const old of backupNames(dir).slice(0, -MAX_BACKUPS_PER_EGG)) {
    fs.rmSync(path.join(dir, old), { recursive: true, force: true })
  }
}

// Explicit rollback restores the entire snapshot, including its historical data.
export function restoreLatestBackup(eggId: string, eggDir: string): string {
  const dir = backupsDir(eggId)
  const latest = backupNames(dir).at(-1)
  if (!latest) throw new Error('没有可用的备份')
  const src = path.join(dir, latest)
  const manifest = loadManifest(src)
  if (manifest.eggId !== eggId || getEgg(eggId)?.dir !== eggDir) throw new Error('Backup application ID mismatch')
  installEggAtomically(src, eggDir, true, warnInstall)
  return manifest.name
}

function bumpMinor(v: string): string {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(v)
  return m ? `${m[1]}.${Number(m[2]) + 1}.0` : '1.1.0'
}

export function patchManifest(dir: string, mutate: (m: Record<string, unknown>) => void): void {
  const file = path.join(dir, 'manifest.json')
  const m = JSON.parse(fs.readFileSync(file, 'utf-8'))
  mutate(m)
  fs.writeFileSync(file, JSON.stringify(m, null, 2), 'utf-8')
}

/** The candidate has already passed the clean install checks. Only the host
 * sees the migration fixture. Recheck the target after each async boundary. */
export async function publishUpgrade(egg: EggContext, stagingDir: string, options: {
  signal: AbortSignal
  guard(): void
  wish: string
  model: string
  pipelineVersion: string
  onMigration?(): void
  backupBeforeSwap?: boolean
}): Promise<{ ok: true } | { ok: false; detail: string }> {
  const { eggId } = egg
  const { signal, wish, model } = options
  const guard = () => { signal.throwIfAborted(); options.guard() }
  guard()
  await closeForReplacement(eggId)
  guard()
  const dataDir = path.join(egg.dir, 'data')
  if (fs.lstatSync(dataDir, { throwIfNoEntry: false })) {
    options.onMigration?.()
    const probe = await testEgg(stagingDir, { signal, migrationDataDir: dataDir })
    guard()
    if (!probe.ok) {
      const detail = probe.error ?? [probe.crashed ? '渲染进程崩溃' : '', probe.blank ? '页面空白' : '',
        ...probe.consoleErrors, ...probe.widgetIssues].filter(Boolean).join('；')
      return { ok: false, detail }
    }
    await closeForReplacement(eggId)
    guard()
  }
  if (options.backupBeforeSwap) backupEgg(eggId, egg.dir)
  egg.manifest = upgradeEggAtomically(stagingDir, egg.dir, candidate => {
    patchManifest(candidate, m => {
      m.eggId = eggId
      m.wish = egg.manifest.wish ?? wish
      m.hostApiVersion = '1'
      m.version = bumpMinor(String(egg.manifest.version ?? '1.0.0'))
      m.createdBy = { model, pipelineVersion: options.pipelineVersion }
      m.upgrades = [...(egg.manifest.upgrades ?? []), { wish, at: new Date().toISOString(), model }]
    })
    return loadManifest(candidate)
  }, warnInstall)
  try {
    fs.writeFileSync(path.join(egg.dir, 'EGGDOC.md'), generateEggDoc(egg.dir), 'utf-8')
  } catch (e) { warnInstall('Upgrade EGGDOC failed: ' + (e as Error).message) }
  return { ok: true }
}
