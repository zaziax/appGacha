import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { getEgg, loadManifest, registerEgg, type EggContext } from './eggs'
import { installEggAtomically, upgradeEggAtomically } from './atomicEggInstall'
import { closeForReplacement } from './space'
import { setTimeout as delay } from 'node:timers/promises'
import { getAiSettings } from './settings'
import { appRoot, dataRoot } from './paths'
import { copyDir } from './fsutil'
import { testEgg } from './test'
import { runBuildDriver } from './buildDriver'
import type { DriverResult, ActivityType, IpcText, BuildVerification } from './buildSession'
import { logLine } from './log'
import { generateEggDoc } from './eggDoc'
import { pruneBuildResources, verifyFinalArtifact } from './finalArtifact'
import { hasExternalBuildActivity } from './buildActivity'
import { uniqueEggFolder } from './eggFolder'
import type { RuntimeScenario } from './runtimeScenarios'

export const PIPELINE_VERSION = '0.2'
const CHECKPOINT_VERSION = 1
const MAX_ROUNDS = 3

// ─── 断点续建 ───

export interface GachaCheckpoint {
  version: number
  eggId: string
  wish: string
  lang: 'zh' | 'en'
  /** 升级模式才有的字段 */
  upgrade?: { baseWish: string }
  realEggId?: string  // 升级时用：真实蛋 ID（舱内是临时 ID）
  baseManifestHash?: string
  /** 与调度器无关的构建状态 */
  messages: unknown[]
  turns: number
  rounds: number
  totalTokens: number
  scenarios?: RuntimeScenario[]
  truncationRecoveries?: number
  outputLimit?: number
  /** 中断原因 */
  errorKey: string
  createdAt: string
}

function checkpointPath(stagingDir: string): string {
  return path.join(stagingDir, 'checkpoint.json')
}

export function saveCheckpoint(stagingDir: string, cp: Omit<GachaCheckpoint, 'version' | 'createdAt'>): void {
  const data: GachaCheckpoint = {
    ...cp,
    version: CHECKPOINT_VERSION,
    createdAt: new Date().toISOString()
  }
  const temporary = path.join(stagingDir, '.checkpoint.tmp')
  fs.writeFileSync(temporary, JSON.stringify(data, null, 2), 'utf-8')
  fs.renameSync(temporary, checkpointPath(stagingDir))
}

export function loadCheckpoint(eggId: string): GachaCheckpoint | null {
  const dir = dataRoot('staging', eggId)
  const p = checkpointPath(dir)
  if (!fs.existsSync(p)) return null
  try {
    const data = JSON.parse(fs.readFileSync(p, 'utf-8'))
    if (data.version === CHECKPOINT_VERSION) return data as GachaCheckpoint
  } catch { /* 损坏的 checkpoint 视为不存在 */ }
  return null
}

export function hasCheckpoint(eggId: string): boolean {
  return loadCheckpoint(eggId) !== null
}

export function abandonCheckpoint(eggId: string): void {
  const dir = dataRoot('staging', eggId)
  if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true })
}

/** 扫描所有待续建的断点（供 UI 查询） */
export function listCheckpoints(): GachaCheckpoint[] {
  const dir = dataRoot('staging')
  if (!fs.existsSync(dir)) return []
  const result: GachaCheckpoint[] = []
  for (const entry of fs.readdirSync(dir)) {
    const cp = loadCheckpoint(entry)
    if (cp) result.push(cp)
  }
  return result
}

export interface GachaActivity {
  type: ActivityType
  text: IpcText
  /** 同 id 的条目在前端原地替换（流式思考实时更新） */
  id?: string
}

export interface GachaProgress {
  stage: 'coin' | 'crank' | 'clack' | 'pop' | 'fail' | 'cancelled'
  detail?: IpcText
  activity?: GachaActivity
  /** 进度量化：当前回合/总回合 + 当前轮次/总轮次 */
  metrics?: { turn: number; maxTurns: number; round: number; maxRounds: number }
}

export interface GachaResult {
  ok: boolean
  verification?: BuildVerification
  pendingBuildId?: string
  eggId?: string
  name?: string
  error?: IpcText
  /** 蛋图标 SVG 原文——开蛋仪式爆出用（缺失时为空串） */
  icon?: string
}

let busy = false
let currentAbort: AbortController | null = null

export function isGachaBusy(): boolean {
  return busy || hasExternalBuildActivity()
}

/** 取消当前正在进行的扭蛋/升级。安全幂等：无在途任务时调用无副作用。 */
export function cancelGacha(): void {
  if (currentAbort) {
    currentAbort.abort()
    currentAbort = null
  }
}

function cancelledResult(onProgress?: (p: GachaProgress) => void, draftId?: string): GachaResult {
  onProgress?.({ stage: 'cancelled' })
  return { ok: false, error: { key: 'err.cancelled' }, pendingBuildId: draftId && hasCheckpoint(draftId) ? draftId : undefined }
}

// 启动时调用：清扫上一次残留的 staging 目录，但保留断点续建的检查点
export function sweepStaging(): void {
  const dir = dataRoot('staging')
  if (!fs.existsSync(dir)) return
  for (const entry of fs.readdirSync(dir)) {
    // 有待续建断点的目录不删：用户可能充值后回来继续
    if (fs.existsSync(path.join(dir, entry, 'checkpoint.json'))) continue
    try { fs.rmSync(path.join(dir, entry), { recursive: true, force: true }) } catch { /* 占用时下次再扫 */ }
  }
}

// 新建、升级和恢复使用同一入口，测试可注入独立驱动。
type GachaDriver = typeof runBuildDriver

export async function runGacha(
  wish: string,
  lang: 'zh' | 'en',
  onProgress: (p: GachaProgress) => void,
  driver: GachaDriver = runBuildDriver
): Promise<GachaResult> {
  if (isGachaBusy()) return { ok: false, error: { key: 'err.busy' } }
  if (typeof wish !== 'string' || wish.trim().length < 2) return { ok: false, error: { key: 'err.wishTooShort' } }
  busy = true
  currentAbort = new AbortController()
  const signal = currentAbort.signal

  const eggId = randomUUID().toLowerCase()
  const stagingDir = dataRoot('staging', eggId)
  logLine('[pipeline] runGacha start:', { eggId, wish: wish.trim().slice(0, 60), lang })

  try {
    // ① 投币：备舱——模板落位，manifest 由管线写入（wish 不经智能体之手）
    dataRoot('eggs') // Refuse unavailable storage before any model call/credit usage.
    onProgress({ stage: 'coin', detail: { key: 'pipe.coin' } })
    if (signal.aborted) return cancelledResult(onProgress, path.basename(stagingDir))
    fs.mkdirSync(stagingDir, { recursive: true })
    copyDir(appRoot('template'), stagingDir)
    fs.rmSync(path.join(stagingDir, 'EGG_GUIDE.md'), { force: true })
    fs.rmSync(path.join(stagingDir, 'egg.d.ts'), { force: true })
    writeManifestFields(stagingDir, { eggId, wish: wish.trim() })

    // ② 旋钮转动：驱动智能体制造
    onProgress({ stage: 'crank', detail: { key: 'pipe.crank' } })
    if (signal.aborted) return cancelledResult(onProgress, path.basename(stagingDir))
    const result: DriverResult = await runDriverSafely(driver, wish.trim(), lang, stagingDir, onProgress, signal)

    if (!result.ok) {
      if (signal.aborted) return cancelledResult(onProgress, path.basename(stagingDir))
      // 断点模式：保留 staging 目录，不归档失败（用户可续建）
      if (!result.checkpointed) {
        logLine('[pipeline] runGacha archiveFailure:', { eggId, error: result.error })
        archiveFailure(stagingDir, eggId, wish, result)
      } else {
        logLine('[pipeline] runGacha checkpointed (staging preserved):', { eggId })
      }
      onProgress({ stage: 'fail', detail: result.error })
      return { ok: false, error: result.error, pendingBuildId: result.checkpointed ? path.basename(stagingDir) : undefined }
    }

    if (signal.aborted) return cancelledResult(onProgress, path.basename(stagingDir))
    // ③ 咔哒：最终产物复验，入柜成功后才清除断点
    // 剥离未用 vendor，管线复写受保护字段（防智能体篡改），原子入柜
    logLine('[pipeline] runGacha stripUnusedVendor start:', { eggId, stagingDir })
    stripUnusedVendor(stagingDir)
    logLine('[pipeline] runGacha stripUnusedVendor done:', { eggId, vendorExists: fs.existsSync(path.join(stagingDir, 'vendor')) })
    const manifest = writeManifestFields(stagingDir, { eggId, wish: wish.trim() })
    const verification = await verifyFinalArtifact(stagingDir, signal, result.scenarios)
    const dest = uniqueEggFolder(dataRoot('eggs'), manifest.name)
    logLine('[pipeline] runGacha uniqueFolder:', { eggId, name: manifest.name, dest })
    fs.mkdirSync(dataRoot('eggs'), { recursive: true })
    await safeRename(stagingDir, dest, signal)
    fs.rmSync(path.join(dest, 'checkpoint.json'), { force: true })
    const ctx = registerEgg(dest)
    logLine('[pipeline] runGacha registered:', { eggId: ctx.eggId, name: manifest.name, dest })
    // 生成结构快照，供未来升级时 AI 快速理解蛋的代码结构
    try {
      const doc = generateEggDoc(dest)
      fs.writeFileSync(path.join(dest, 'EGGDOC.md'), doc, 'utf-8')
      logLine('[pipeline] runGacha EGGDOC written:', { dest, bytes: doc.length })
    } catch (e) { logLine('[pipeline] runGacha EGGDOC failed:', (e as Error).message) }
    onProgress({ stage: 'pop', detail: { key: 'pipe.pop', params: { name: manifest.name } } })
    return { ok: true, verification, eggId: ctx.eggId, name: manifest.name, icon: readIconSvg(dest) }
  } catch (e) {
    if (signal.aborted) return cancelledResult(onProgress, path.basename(stagingDir))
    const error = (e as Error).message
    try { if (!fs.existsSync(checkpointPath(stagingDir))) archiveFailure(stagingDir, eggId, wish, { ok: false, rounds: 0, turns: 0, error }) } catch { /* 尽力而为 */ }
    onProgress({ stage: 'fail', detail: error })
    return { ok: false, error, pendingBuildId: fs.existsSync(checkpointPath(stagingDir)) ? path.basename(stagingDir) : undefined }
  } finally {
    busy = false
    currentAbort = null
  }
}

/** 断点续建：从上次中断的 staging 目录继续构建 */
export async function resumeGacha(
  eggId: string,
  onProgress: (p: GachaProgress) => void,
  driver: GachaDriver = runBuildDriver
): Promise<GachaResult> {
  const cp = loadCheckpoint(eggId)
  if (!cp) return { ok: false, error: 'no checkpoint found' }
  if (isGachaBusy()) return { ok: false, error: { key: 'err.busy' } }

  busy = true
  currentAbort = new AbortController()
  const signal = currentAbort.signal

  const stagingDir = dataRoot('staging', eggId)
  const isUpgrade = !!cp.realEggId && !!cp.upgrade

  try {
    const original = isUpgrade ? getEgg(cp.realEggId!) : undefined
    if (isUpgrade) {
      if (!original || original.ephemeral) throw new Error('Original app no longer exists; the upgrade draft was preserved')
      // Reject a stale checkpoint before spending another model request.
      cp.baseManifestHash ??= manifestHash(original.dir)
      assertUpgradeTarget(original, cp.baseManifestHash)
    }
    // 续建：staging 目录已存在，直接驱动继续
    dataRoot('eggs')
    onProgress({ stage: 'crank', detail: { key: 'pipe.crank' } })
    if (signal.aborted) return cancelledResult(onProgress, path.basename(stagingDir))

    const result: DriverResult = await runDriverSafely(driver, cp.wish, cp.lang, stagingDir, onProgress, signal, cp)

    if (!result.ok) {
      if (signal.aborted) return cancelledResult(onProgress, path.basename(stagingDir))
      if (!result.checkpointed) archiveFailure(stagingDir, eggId, cp.wish, result)
      onProgress({ stage: 'fail', detail: result.error })
      return { ok: false, error: result.error, pendingBuildId: result.checkpointed ? path.basename(stagingDir) : undefined }
    }

    if (signal.aborted) return cancelledResult(onProgress, path.basename(stagingDir))

    if (original) return await finishUpgrade(original, cp.baseManifestHash!, stagingDir, cp.wish, result, signal, onProgress)

    // 新蛋续建：与 runGacha 相同的后处理
    stripUnusedVendor(stagingDir)
    const manifest = writeManifestFields(stagingDir, { eggId, wish: cp.wish })
    const verification = await verifyFinalArtifact(stagingDir, signal, result.scenarios)
    const dest = uniqueEggFolder(dataRoot('eggs'), manifest.name)
    fs.mkdirSync(dataRoot('eggs'), { recursive: true })
    await safeRename(stagingDir, dest, signal)
    fs.rmSync(path.join(dest, 'checkpoint.json'), { force: true })
    const ctx = registerEgg(dest)
    try {
      const doc = generateEggDoc(dest)
      fs.writeFileSync(path.join(dest, 'EGGDOC.md'), doc, 'utf-8')
    } catch (e) { logLine('[pipeline] resumeGacha EGGDOC failed:', (e as Error).message) }
    onProgress({ stage: 'pop', detail: { key: 'pipe.pop', params: { name: manifest.name } } })
    return { ok: true, verification, eggId: ctx.eggId, name: manifest.name, icon: readIconSvg(dest) }
  } catch (e) {
    if (signal.aborted) return cancelledResult(onProgress, path.basename(stagingDir))
    const error = (e as Error).message
    try { if (!fs.existsSync(checkpointPath(stagingDir))) archiveFailure(stagingDir, eggId, cp.wish, { ok: false, rounds: 0, turns: 0, error }) } catch { /* 尽力而为 */ }
    onProgress({ stage: 'fail', detail: error })
    return { ok: false, error, pendingBuildId: fs.existsSync(checkpointPath(stagingDir)) ? path.basename(stagingDir) : undefined }
  } finally {
    busy = false
    currentAbort = null
  }
}

const MAX_BACKUPS_PER_EGG = 5

// 许愿升级：备份 → 现有代码入舱（临时身份）→ 增量进化 → 迁移试跑 → 换装
export async function runUpgrade(
  eggId: string,
  wish: string,
  lang: 'zh' | 'en',
  onProgress: (p: GachaProgress) => void,
  driver: GachaDriver = runBuildDriver
): Promise<GachaResult> {
  if (isGachaBusy()) return { ok: false, error: { key: 'err.busy' } }
  if (typeof wish !== 'string' || wish.trim().length < 2) return { ok: false, error: { key: 'err.wishTooShort' } }
  const egg = getEgg(eggId)
  if (!egg || egg.ephemeral) return { ok: false, error: 'egg not found' }
  busy = true
  currentAbort = new AbortController()
  const signal = currentAbort.signal

  // 舱内用临时身份：正主还在柜里营业，同 eggId 会撞注册表；换装时管线写回真身
  const tempId = randomUUID().toLowerCase()
  const stagingDir = dataRoot('staging', tempId)
  const upgradeWish = wish.trim()
  logLine('[pipeline] runUpgrade start:', { realEggId: eggId, eggName: egg.manifest.name, tempId, wish: upgradeWish.slice(0, 60), lang })

  try {
    // 升级前先关蛋窗口并等它真正关闭：渲染进程退出 → SQLite 释放 -shm/-wal 句柄，
    // 否则下面整蛋备份 / data 复制会撞 Windows 文件锁（UNKNOWN: unknown error）。
    await closeForReplacement(eggId)
    // ① 投币：整蛋备份（含数据），然后代码入舱（data/ 不进舱，不给智能体碰真实数据）
    onProgress({ stage: 'coin', detail: { key: 'pipe.backup', params: { name: egg.manifest.name } } })
    signal.throwIfAborted()
    const baseManifestHash = manifestHash(egg.dir)
    assertUpgradeTarget(egg, baseManifestHash)
    backupEgg(eggId, egg.dir)
    fs.mkdirSync(stagingDir, { recursive: true })
    copyDir(egg.dir, stagingDir, src => path.dirname(src) !== egg.dir || path.basename(src).toLowerCase() !== 'data')
    // 回补 vendor：创建时被剥离的预置库在升级时重新可用（只补缺失的，不覆盖蛋已有的）
    const templateVendor = appRoot('template', 'vendor')
    if (fs.existsSync(templateVendor)) {
      const stagingVendor = path.join(stagingDir, 'vendor')
      for (const f of fs.readdirSync(templateVendor)) {
        if (fs.existsSync(path.join(stagingVendor, f))) continue
        fs.mkdirSync(stagingVendor, { recursive: true })
        const src = path.join(templateVendor, f)
        const dst = path.join(stagingVendor, f)
        // 带资产子目录的 vendor（如 KaTeX 的 katex/）：目录递归复制，普通文件直接拷
        if (fs.statSync(src).isDirectory()) copyDir(src, dst)
        else fs.copyFileSync(src, dst)
      }
    }
    // 回补受保护的 widget shell：旧蛋升级成/继续升级 widget 时可迁移到统一骨架。
    for (const file of ['widget.css', 'widget.js']) {
      const src = appRoot('template', file)
      const dst = path.join(stagingDir, file)
      if (fs.existsSync(src) && !fs.existsSync(dst)) fs.copyFileSync(src, dst)
    }
    patchManifest(stagingDir, m => { m.eggId = tempId })

    // ② 旋钮转动：增量进化（驱动自检走的是"无数据全新安装"路径）
    onProgress({ stage: 'crank', detail: { key: 'pipe.crankUpgrade' } })
    if (signal.aborted) return cancelledResult(onProgress, path.basename(stagingDir))
    // Rebuild from the actual staging tree, including newly supplied host resources.
    const eggDoc = generateEggDoc(stagingDir)
    logLine('[pipeline] runUpgrade eggDoc:', { eggId, bytes: eggDoc.length })
    let latestMetrics: GachaProgress['metrics']
    const result = await driver({
      wish: upgradeWish,
      stagingDir,
      templateDir: appRoot('template'),
      maxRounds: MAX_ROUNDS,
      lang,
      upgrade: { baseWish: egg.manifest.wish ?? '（未留档）' },
      eggDoc,
      signal,
      onStage: (stage, detail) => onProgress({ stage: stage === 'clack' ? 'clack' : 'crank', detail, metrics: latestMetrics }),
      onActivity: (type, text, id) => onProgress({ stage: 'crank', activity: { type, text, id }, metrics: latestMetrics }),
      onMetrics: m => { latestMetrics = m },
      onCheckpoint: (state) => {
        saveCheckpoint(stagingDir, {
          eggId: tempId,
          wish: upgradeWish,
          lang,
          upgrade: { baseWish: egg.manifest.wish ?? '（未留档）' },
          realEggId: eggId,
          baseManifestHash,
          messages: state.messages,
          turns: state.turns,
          rounds: state.rounds,
          totalTokens: state.totalTokens,
          scenarios: state.scenarios,
          truncationRecoveries: state.truncationRecoveries,
          outputLimit: state.outputLimit,
          errorKey: 'err.checkpointed'
        })
      }
    })
    if (!result.ok) {
      if (signal.aborted) return cancelledResult(onProgress, path.basename(stagingDir))
      if (!result.checkpointed) archiveFailure(stagingDir, tempId, upgradeWish, result)
      onProgress({ stage: 'fail', detail: result.error })
      return { ok: false, error: result.error, pendingBuildId: result.checkpointed ? path.basename(stagingDir) : undefined }
    }
    return await finishUpgrade(egg, baseManifestHash, stagingDir, upgradeWish, result, signal, onProgress)
  } catch (e) {
    if (signal.aborted) return cancelledResult(onProgress, path.basename(stagingDir))
    const error = (e as Error).message
    try { if (!fs.existsSync(checkpointPath(stagingDir))) archiveFailure(stagingDir, tempId, upgradeWish, { ok: false, rounds: 0, turns: 0, error }) } catch { /* 尽力而为 */ }
    onProgress({ stage: 'fail', detail: error })
    return { ok: false, error, pendingBuildId: fs.existsSync(checkpointPath(stagingDir)) ? path.basename(stagingDir) : undefined }
  } finally {
    busy = false
    currentAbort = null
  }
}

/** 读取蛋目录下的 icon.svg（限 16KB），开蛋仪式爆出图标用 */
function readIconSvg(dir: string): string {
  try {
    const p = path.join(dir, 'icon.svg')
    if (fs.existsSync(p) && fs.statSync(p).size <= 16 * 1024) return fs.readFileSync(p, 'utf-8')
  } catch { /* 图标缺失不影响结果 */ }
  return ''
}

function manifestHash(dir: string): string {
  return createHash('sha256').update(fs.readFileSync(path.join(dir, 'manifest.json'))).digest('hex')
}

function assertUpgradeTarget(egg: EggContext, baseManifestHash: string): void {
  if (getEgg(egg.eggId) !== egg || loadManifest(egg.dir).eggId !== egg.eggId || manifestHash(egg.dir) !== baseManifestHash) {
    throw new Error('The original app changed during this upgrade. Start a new upgrade from the current version.')
  }
}

const warnInstall = (message: string) => logLine('[pipeline]', message)

// Both new and resumed upgrades run exactly the same probes and publication steps.
async function finishUpgrade(
  egg: EggContext, baseManifestHash: string, stagingDir: string, wish: string, result: DriverResult,
  signal: AbortSignal, onProgress: (p: GachaProgress) => void
): Promise<GachaResult> {
  const { eggId } = egg
  signal.throwIfAborted()
  stripUnusedVendor(stagingDir)
  const verification = await verifyFinalArtifact(stagingDir, signal, result.scenarios)

  await closeForReplacement(eggId)
  signal.throwIfAborted()
  assertUpgradeTarget(egg, baseManifestHash)
  const dataDir = path.join(egg.dir, 'data')
  if (fs.lstatSync(dataDir, { throwIfNoEntry: false })) {
    onProgress({ stage: 'clack', detail: { key: 'pipe.migrate' } })
    const probe = await testEgg(stagingDir, { signal, migrationDataDir: dataDir })
    signal.throwIfAborted()
    if (!probe.ok) {
      const detail = probe.error ?? [probe.crashed ? '渲染进程崩溃' : '', probe.blank ? '页面空白' : '',
        ...probe.consoleErrors, ...probe.widgetIssues].filter(Boolean).join('；')
      const error: IpcText = { key: 'err.migrateFailed', params: { detail } }
      const draftId = path.basename(stagingDir)
      const pendingBuildId = fs.existsSync(checkpointPath(stagingDir)) ? draftId : undefined
      if (!pendingBuildId) archiveFailure(stagingDir, draftId, wish, { ...result, ok: false, error })
      onProgress({ stage: 'fail', detail: error })
      return { ok: false, error, pendingBuildId }
    }

    // The user might have reopened the old version while the probe ran.
    await closeForReplacement(eggId)
    signal.throwIfAborted()
    assertUpgradeTarget(egg, baseManifestHash)
  }

  const model = getAiSettings()?.model ?? 'unknown'
  egg.manifest = upgradeEggAtomically(stagingDir, egg.dir, candidate => {
    patchManifest(candidate, m => {
      m.eggId = eggId
      m.wish = egg.manifest.wish ?? wish
      m.hostApiVersion = '1'
      m.version = bumpMinor(String(egg.manifest.version ?? '1.0.0'))
      m.createdBy = { model, pipelineVersion: PIPELINE_VERSION }
      m.upgrades = [...(egg.manifest.upgrades ?? []), { wish, at: new Date().toISOString(), model }]
    })
    return loadManifest(candidate)
  }, warnInstall)
  // Cleanup errors must never undo or misreport an already published upgrade.
  try {
    fs.rmSync(checkpointPath(stagingDir), { force: true })
    fs.rmSync(stagingDir, { recursive: true, force: true, maxRetries: 3 })
  } catch (e) { warnInstall('Upgrade draft cleanup failed: ' + (e as Error).message) }
  try {
    fs.writeFileSync(path.join(egg.dir, 'EGGDOC.md'), generateEggDoc(egg.dir), 'utf-8')
  } catch (e) { warnInstall('Upgrade EGGDOC failed: ' + (e as Error).message) }
  const name = egg.manifest.name
  onProgress({ stage: 'pop', detail: { key: 'pipe.popUpgraded', params: { name } } })
  return { ok: true, verification, eggId, name, icon: readIconSvg(egg.dir) }
}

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

function backupEgg(eggId: string, eggDir: string): void {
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

function patchManifest(dir: string, mutate: (m: Record<string, unknown>) => void): void {
  const file = path.join(dir, 'manifest.json')
  const m = JSON.parse(fs.readFileSync(file, 'utf-8'))
  mutate(m)
  fs.writeFileSync(file, JSON.stringify(m, null, 2), 'utf-8')
}

async function runDriverSafely(
  driver: GachaDriver,
  wish: string,
  lang: 'zh' | 'en',
  stagingDir: string,
  onProgress: (p: GachaProgress) => void,
  signal: AbortSignal,
  resume?: GachaCheckpoint
): Promise<DriverResult> {
  let latestMetrics: GachaProgress['metrics'] = undefined
  return driver({
    wish,
    stagingDir,
    templateDir: appRoot('template'),
    maxRounds: MAX_ROUNDS,
    lang,
    signal,
    upgrade: resume?.upgrade,
    onStage: (stage, detail) => {
      // 驱动的实况全部转发：crank 是工作动作，clack 是自检
      onProgress({ stage: stage === 'clack' ? 'clack' : 'crank', detail, metrics: latestMetrics })
    },
    onActivity: (type, text, id) => onProgress({ stage: 'crank', activity: { type, text, id }, metrics: latestMetrics }),
    onMetrics: (m) => { latestMetrics = m },
    onCheckpoint: (state) => {
      saveCheckpoint(stagingDir, {
        eggId: path.basename(stagingDir),
        wish,
        lang,
        upgrade: resume?.upgrade,
        realEggId: resume?.realEggId,
        baseManifestHash: resume?.baseManifestHash,
        messages: state.messages,
        turns: state.turns,
        rounds: state.rounds,
        totalTokens: state.totalTokens,
        scenarios: state.scenarios,
        truncationRecoveries: state.truncationRecoveries,
        outputLimit: state.outputLimit,
        errorKey: 'err.checkpointed'
      })
    },
    resume: resume ? {
      messages: resume.messages,
      turns: resume.turns,
      rounds: resume.rounds,
      totalTokens: resume.totalTokens,
      scenarios: resume.scenarios,
      truncationRecoveries: resume.truncationRecoveries,
      outputLimit: resume.outputLimit
    } : undefined
  })
}

function writeManifestFields(dir: string, fields: { eggId: string; wish: string }): { name: string } {
  const file = path.join(dir, 'manifest.json')
  const m = JSON.parse(fs.readFileSync(file, 'utf-8'))
  m.eggId = fields.eggId
  m.wish = fields.wish
  m.hostApiVersion = '1'
  m.createdBy = { model: getAiSettings()?.model ?? 'unknown', pipelineVersion: PIPELINE_VERSION }
  fs.writeFileSync(file, JSON.stringify(m, null, 2), 'utf-8')
  return { name: typeof m.name === 'string' ? m.name : '未命名扭蛋' }
}


function archiveFailure(stagingDir: string, eggId: string, wish: string, result: DriverResult): void {
  if (!fs.existsSync(stagingDir)) return
  const failedRoot = dataRoot('failed')
  fs.mkdirSync(failedRoot, { recursive: true })
  const dest = path.join(failedRoot, `${new Date().toISOString().replace(/[:.]/g, '-')}-${eggId.slice(0, 8)}`)
  try {
    fs.renameSync(stagingDir, dest)
  } catch {
    // Windows 文件锁：rename 失败则复制后删除
    copyDir(stagingDir, dest)
    fs.rmSync(stagingDir, { recursive: true, force: true })
  }
  fs.writeFileSync(
    path.join(dest, 'FAILURE.json'),
    JSON.stringify({ wish, ...result, pipelineVersion: PIPELINE_VERSION }, null, 2),
    'utf-8'
  )
}

/** Windows 文件句柄释放有延迟，rename 加重试 + copy 兜底 */
async function safeRename(from: string, to: string, signal: AbortSignal): Promise<void> {
  for (let i = 0; i < 3; i++) {
    signal.throwIfAborted()
    try {
      fs.renameSync(from, to)
      return
    } catch (e) {
      if (i === 2) {
        // 最后一次重试失败：复制后删除
        signal.throwIfAborted()
        installEggAtomically(from, to, false, warnInstall)
        try {
          fs.rmSync(checkpointPath(from), { force: true })
          fs.rmSync(from, { recursive: true, force: true, maxRetries: 3 })
        } catch (error) { warnInstall('Installed draft cleanup failed: ' + (error as Error).message) }
        return
      }
      await delay(800, undefined, { signal })
    }
  }
}

/**
 * 剥离未被 import 的 vendor 文件 + 开发参考文件（icons-manifest.json / guides）。
 * 蛋保持自包含可移植，不用的库不占体积。
 */
function stripUnusedVendor(dir: string): void {
  pruneBuildResources(dir)
}
