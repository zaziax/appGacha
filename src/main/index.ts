import { closeAllBackends } from './backend'
import 'dotenv/config'
import { app, protocol, BrowserWindow, Menu } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { discoverEggs, getEgg } from './eggs'
import { registerCapabilities } from './capabilities'
import { createShelfWindow, sendToShelf, showShelfWindow, isShelfWindowReady } from './shelfWindow'
import { registerShelfChannels, registerWindowControls, bindWindowStateEvents, importGachaFile } from './shelf'
import { registerWidgetControlEvents } from './widgetControls'
import { initSchedules } from './schedule'
import { dataRoot, eggStorage } from './paths'
import { initLogging } from './log'
import { runSmoke, runShelfSmoke, runPipelineFailSmoke, runUpgradeSmoke, runLayoutProbe } from './smoke'
import { runGolden, GOLDEN_CORE, GOLDEN_FULL, goldenFakeDriver } from './golden'
import { sweepStaging } from './pipeline'
import * as net from './net/coordinator'
import { initTray, destroyTray } from './tray'
import { openEgg, getOpenWindowEggIds, closeEggWindowAndWait } from './eggWindow'
import { openEggSmart, getSpaceEggIds, closeAllSpaceViews } from './space'
import { stopWishboard } from './wishboard'
import { getAppSettings, getAiSettings, getEggAutoStart, isSyncDisabledForEgg } from './settings'
import { syncEgg } from './sync'
import { peekGachaManifest } from './gachaPkg'
import { registerAssociations } from './assoc'
import { setupMacMenu } from './menu'
import { handleCallback } from './auth'
import { continueUpdateInstallAfterCleanup, initAutoUpdater, stopAutoUpdater } from './updater'
import { eggLaunchId } from './launchIntent'
import { initTelemetry, stopTelemetry } from './telemetry'
import { initMcp, stopMcp } from './mcp/host'

// ── 禁止 Chromium 窗口遮挡检测：失焦/被覆盖时不停合成器，避免 WebGL canvas 白屏 ──
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion,IntensiveWakeUpThrottling')
app.commandLine.appendSwitch('disable-background-timer-throttling')
// GPU 磁盘缓存落盘失败（Win10 部分机器报「拒绝访问 0x5 / Gpu Cache Creation failed」）：
// 关掉着色器/程序缓存落盘，WebGL 仍走 GPU，只消除报错与冷启动缓存锁死
app.commandLine.appendSwitch('disable-gpu-shader-disk-cache')
app.commandLine.appendSwitch('disable-gpu-program-cache')

protocol.registerSchemesAsPrivileged([
  { scheme: 'egg', privileges: { standard: true, secure: true, supportFetchAPI: true } },
  { scheme: 'board-module', privileges: { standard: true, secure: true, supportFetchAPI: true } }
])

const isSmoke = process.argv.includes('--smoke')
// 布局探针：electron . --probe <蛋目录>，离屏量应用壳几何 + 截图（dist/probe-<name>.png）
const probeIdx = process.argv.indexOf('--probe')
const probeDir = probeIdx >= 0 ? process.argv[probeIdx + 1] : undefined
// 金标愿望集：electron . --golden [core|full|fake]，跑真实/假驱动逐蛋出蛋+探针验收，落报告 dist/golden/report.md
const goldenIdx = process.argv.indexOf('--golden')
const goldenMode: 'core' | 'full' | 'fake' | null = goldenIdx >= 0
  ? (process.argv[goldenIdx + 1] === 'full' ? 'full' : process.argv[goldenIdx + 1] === 'fake' ? 'fake' : 'core')
  : null
const isHeadless = isSmoke || !!probeDir || !!goldenMode
// 发布 CI 的 golden/smoke 使用独立目录，既不读取开发机已有会话，也不与
// 并行任务争用 Chromium partition/cache。正式运行未设置该变量时行为不变。
const testUserDataDir = process.env.APPGACHA_TEST_USER_DATA
if (isHeadless && testUserDataDir) app.setPath('userData', path.resolve(testUserDataDir))
if (!isHeadless) initLogging()

// ── 单实例：双击 .gacha / appgacha:// 协议唤起转发给首实例 ──
// smoke/probe 是短命进程，不抢锁（避免被开发实例挡住）
let pendingFiles: string[] = []
/** 冷启动时 open-url 投递的 appgacha:// 协议 URL（macOS 可能先于 ready 触发，排队等就绪后处理） */
let pendingUrls: string[] = []
let libraryReady = false
const pendingLaunchArgs: string[][] = []
let directEggLaunchHandled = false
/** 冷启动时 .gacha 导入冲突排队：收藏柜窗口还没建，等建完再发 IPC */
const pendingImportConflicts: Array<{ file: string; eggId: string; name: string }> = []
if (!isHeadless) {
  if (!app.requestSingleInstanceLock()) {
    app.quit()
  } else {
    app.on('second-instance', (_e, argv) => {
      if (!libraryReady) { pendingLaunchArgs.push(argv); return }
      // A shortcut targets an egg; an ordinary application launch restores the shelf.
      if (!eggLaunchId(argv)) showShelfWindow()
      void routeLaunchArgs(argv)
    })
    // macOS：双击 .gacha 文件触发 open-file（可能先于 ready，排队等就绪后处理）
    app.on('open-file', (e, filePath) => {
      e.preventDefault()
      if (libraryReady) void routeLaunchArgs([filePath])
      else pendingFiles.push(filePath)
    })
    // macOS：appgacha:// 协议 URL 走 open-url 事件（与 Win/Linux 的 second-instance argv 不同）
    app.on('open-url', (e, url) => {
      e.preventDefault()
      if (libraryReady) void routeLaunchArgs([url])
      else pendingUrls.push(url)
    })
  }
}

// ── 启动参数路由：appgacha://egg/<id> → 直接开蛋；appgacha://callback → OAuth 回调；.gacha 文件 → 已装则开、未装则导入后开 ──
async function routeLaunchArgs(argv: string[]): Promise<void> {
  const url = argv.find(a => a.startsWith('appgacha://'))
  if (url) {
    // OAuth 回调：appgacha://callback?code=xxx&state=yyy
    if (url.startsWith('appgacha://callback')) {
      await handleCallback(url)
      return
    }
    const id = eggLaunchId(argv)
    if (id) {
      const egg = getEgg(id)
      // Desktop shortcuts always open an independent window, even for pinned eggs.
      if (egg) {
        directEggLaunchHandled = true
        openEgg(egg)
      }
      else showShelfWindow()
    }
    return
  }
  const file = argv.find(a => a.toLowerCase().endsWith('.gacha') && fs.existsSync(a) && fs.statSync(a).isFile())
  if (!file) return
  try {
    const { eggId, name } = await peekGachaManifest(file)
    const existing = getEgg(eggId)
    // 冲突：「仅应用」导出的 .gacha 仍带原 eggId，原蛋已装时弹窗询问
    if (existing) {
      if (isShelfWindowReady()) {
        sendToShelf('shelf:importConflict', { file, eggId, name })
      } else {
        pendingImportConflicts.push({ file, eggId, name })
      }
      return
    }
    const { eggId: newId } = await importGachaFile(file)
    // 导入成功→通知收藏柜刷新列表（冷启动时窗口还没建，sendToShelf 自动空转；
    // second-instance 热导入时窗口已在，UI 收到事件后重拉列表）
    sendToShelf('shelf:eggsChanged', { eggId: newId })
    const egg = getEgg(newId)
    if (egg) openEggSmart(egg)
  } catch (e) {
    console.error('[assoc] 打开 .gacha 文件失败:', (e as Error).message)
  }
}

app.whenReady().then(async () => {
  if (process.platform === 'darwin') {
    setupMacMenu()  // macOS：最小原生菜单，Cmd+Q / Cmd+C/V 等标准快捷键依赖菜单角色
  } else {
    // 移除默认菜单栏（Windows/Linux 上 Electron 默认显示 File/Edit/View 等菜单）
    Menu.setApplicationMenu(null)
  }

  // Switch/copy only before any egg, background sync, import or MCP job can run.
  if (!isHeadless) {
    await eggStorage().initialize()
  }
  registerCapabilities()
  registerShelfChannels()
  registerWindowControls()
  registerWidgetControlEvents()
  sweepStaging()

  // P2 局域网联机：UDP 发现 + 隐藏 WebRTC 宿主窗（smoke 模式不启动，避免干扰测试）
  if (!isHeadless) net.init().catch(e => console.error('[net] init failed:', e.message))

  let eggs: ReturnType<typeof discoverEggs> = []
  try {
    if (isHeadless || eggStorage().status().available) eggs = discoverEggs(dataRoot('eggs'))
  } catch (error) {
    if (isHeadless) throw error
    eggStorage().markUnavailable((error as Error).message)
  }
  // The shelf reads storage status on mount and presents the shared app dialog.
  // No native warning may block startup before the recovery Settings UI exists.
  console.log(`[appgacha] loaded ${eggs.length} egg(s): ${eggs.map(e => e.manifest.name).join(', ') || '(none)'}`)
  if (!isHeadless) initSchedules(eggs)
  if (!isHeadless) void initTelemetry()
  if (!isHeadless) void initMcp().catch(() => console.error('[mcp] Could not start local bridge; check Settings'))

  // 文件关联 + 协议注册 + 启动参数路由（双击 .gacha / appgacha:// 唤起）
  if (!isHeadless) {
    registerAssociations()
    libraryReady = true
    // 冷启动双击 .gacha：先 await 导入完成再建收藏柜窗口，
    // 避免 UI 拉列表时导入还没完、蛋不入架
    await routeLaunchArgs(process.argv)
    for (const argv of pendingLaunchArgs) await routeLaunchArgs(argv)
    pendingLaunchArgs.length = 0
    for (const f of pendingFiles) await routeLaunchArgs([f])
    pendingFiles = []
    // 冷启动 open-url（macOS 协议深链）同队列处理
    for (const u of pendingUrls) await routeLaunchArgs([u])
    pendingUrls = []
  }

  if (probeDir) {
    const ok = await runLayoutProbe(probeDir)
    app.exit(ok ? 0 : 1)
    return
  }

  if (isSmoke) {
    let failed = false
    for (const egg of eggs) {
      if (!(await runSmoke(egg))) failed = true
    }
    if (!(await runShelfSmoke(eggs.length))) failed = true
    if (!(await runPipelineFailSmoke())) failed = true
    if (!(await runUpgradeSmoke())) failed = true
    app.exit(failed ? 1 : 0)
    return
  }

  if (goldenMode) {
    try {
      const wishes = goldenMode === 'core' ? GOLDEN_CORE : GOLDEN_FULL
      if (goldenMode === 'fake') {
        console.log(`[golden] 自检模式（假驱动，${wishes.length} 条，只验框架不验 AI）`)
        const report = await runGolden(wishes, goldenFakeDriver)
        // 假驱动产的是最小蛋，必然过不了结构校验/语义探针——自检只看框架本身：
        // 每条都跑完「出蛋→离屏起蛋→探针/截图→清理」且无异常，即算框架健康。
        const frameworkOk = report.results.every(r => r.error === undefined && r.screenshot !== undefined)
        for (const r of report.results) {
          const ok = r.error === undefined && r.screenshot !== undefined
          console.log(`[golden] 自检 ${r.id}: ${ok ? '框架 OK' : '框架异常'}${r.error ? ' — ' + r.error : ''}`)
        }
        app.exit(frameworkOk ? 0 : 1)
      } else {
        if (getAiSettings() === null) {
          console.error('[golden] AI 未配置：请先在设置里配置模型，或用 `--golden fake` 自检框架')
          app.exit(2)
          return
        }
        console.log(`[golden] 开始跑 ${wishes.length} 条金标愿望（真实驱动）`)
        const report = await runGolden(wishes)
        app.exit(report.passed === report.total ? 0 : 1)
      }
    } catch (e) {
      console.error('[golden] 运行异常:', (e as Error).message)
      app.exit(1)
    }
    return
  }

  const shortcutLaunch = directEggLaunchHandled
  const shelfWin = createShelfWindow({ show: !shortcutLaunch })

  // 冷启动排队中的 .gacha 导入冲突：收藏柜窗口已就绪，发送 IPC 弹窗询问
  for (const c of pendingImportConflicts) {
    sendToShelf('shelf:importConflict', c)
  }
  pendingImportConflicts.length = 0

  bindWindowStateEvents(shelfWin.webContents.id)
  initAutoUpdater()

  // P3 生命周期：托盘常驻 + 蛋自启动
  const appSettings = getAppSettings()
  if (appSettings.closeBehavior === 'tray' || shortcutLaunch) {
    if (!initTray() && shortcutLaunch) showShelfWindow()
  }

  // 蛋自启动：扫描所有蛋，用户覆盖 > manifest 出厂默认
  for (const egg of shortcutLaunch ? [] : eggs) {
    const manifestDefault = egg.manifest.window?.autoStart ?? false
    if (getEggAutoStart(egg.eggId, manifestDefault)) {
      openEgg(egg)
    }
  }
})

// 渲染进程崩溃：自动重载（三次内），超过则放弃避免死循环
const rendererCrashCount = new Map<number, { count: number; firstAt: number }>()
app.on('render-process-gone', (_event, webContents, details) => {
  const id = webContents.id
  const now = Date.now()
  const record = rendererCrashCount.get(id)
  // 5 分钟内崩溃 3 次 → 放弃自动恢复
  if (record && now - record.firstAt < 300_000 && record.count >= 3) {
    console.error(`[appgacha] renderer ${id} crashed ${record.count} times in 5 min — giving up`)
    return
  }
  if (!record || now - record.firstAt >= 300_000) {
    rendererCrashCount.set(id, { count: 1, firstAt: now })
  } else {
    record.count++
  }
  console.warn(`[appgacha] renderer ${id} crashed (${details.reason}), reloading (attempt ${record?.count ?? 1}/3)`)
  // 稍微等一下让系统喘口气
  setTimeout(() => {
    if (!webContents.isDestroyed()) webContents.reload()
  }, 500)
})

// P3 托盘常驻：关窗口 ≠ 退出，只有托盘菜单”退出”才真正 quit
app.on('window-all-closed', () => {
  if (isSmoke) return
  if (process.platform === 'darwin') return   // macOS 惯例：关窗后应用驻留 Dock，Cmd+Q 才退出
  if (getAppSettings().closeBehavior !== 'tray') app.quit()
  // tray 时不做任何事，应用继续在托盘运行
})

// macOS：点击 Dock 图标恢复收藏柜窗口（应用可能已无窗口）
app.on('activate', () => {
  if (isHeadless) return
  if (libraryReady) showShelfWindow()
})

app.on('before-quit', async (event) => {
  closeAllBackends()
  stopWishboard()
  stopMcp()
  stopTelemetry()
  const spaceIds = getSpaceEggIds()
  const windowIds = getOpenWindowEggIds()
  const allIds = [...new Set([...spaceIds, ...windowIds])]
  const toSync = allIds.filter(id => !isSyncDisabledForEgg(id))

  if (toSync.length > 0) {
    event.preventDefault()

    // 同步进度提示窗
    const progress = new BrowserWindow({
      width: 280, height: 100,
      frame: false, transparent: true, alwaysOnTop: true, resizable: false,
      center: true, skipTaskbar: true,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
    })
    progress.loadURL(`data:text/html,${encodeURIComponent(`<!DOCTYPE html>
<html><head><meta charset="utf-8"><style>
*{margin:0;padding:0;box-sizing:border-box}
body{display:flex;align-items:center;justify-content:center;height:100vh;font-family:-apple-system,system-ui,sans-serif}
.card{background:#fff;border-radius:12px;padding:20px 28px;text-align:center;box-shadow:0 8px 32px rgba(0,0,0,.15)}
.spinner{width:20px;height:20px;border:3px solid #e8dfce;border-top-color:#5c4033;border-radius:50%;animation:spin .7s linear infinite;margin:0 auto 10px}
@keyframes spin{to{transform:rotate(360deg)}}
.text{font-size:13px;color:#5c4033;font-weight:600}
</style></head><body><div class="card"><div class="spinner"></div><div class="text">正在同步 ${toSync.length} 个扭蛋…</div></div></body></html>`)}`)

    // 先关闭蛋窗口/空间视图，释放 SQLite/WAL 句柄；随后同步的是一致的落盘快照。
    await Promise.allSettled(windowIds.map(id => closeEggWindowAndWait(id)))
    await closeAllSpaceViews()

    // 最多等 8 秒；syncEgg 内部按 eggId 去重，窗口 closed 触发的同步不会重复上传。
    await Promise.race([
      Promise.allSettled(toSync.map(id => syncEgg(id).catch(() => {}))),
      new Promise(r => setTimeout(r, 8_000)),
    ])

    if (!progress.isDestroyed()) progress.close()
    if (!continueUpdateInstallAfterCleanup()) app.exit()
    return
  }

  destroyTray(); stopAutoUpdater(); net.shutdown()
})
