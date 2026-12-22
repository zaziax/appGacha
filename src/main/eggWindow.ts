import { BrowserWindow, session } from 'electron'
import path from 'node:path'
import { EggContext } from './eggs'
import { registerEggProtocol, lockdownSession, restrictEggNavigation } from './protocol'
import { bindWindowStateEvents } from './channels/windowChannels'
import * as registry from './registry'
import { attachControls } from './widgetControls'
import { onEggClosed } from './net/coordinator'
import { syncEgg } from './sync'
import { bindWidgetPlacement, resolveWidgetPosition } from './widgetPlacement'
import { loadEggWindowIcon } from './eggIcon'
import { trackEggOpen } from './telemetry'

const preparedPartitions = new Set<string>()
const openWindows = new Map<string, BrowserWindow>()

/**
 * 准备蛋的隔离 session（partition + egg:// 协议 + 断网锁定），返回 partition 名。
 * 独立窗口（createEggWindow）与扭蛋空间视图（space.ts）共用。
 */
export function prepareEggSession(egg: EggContext, testMode = false): string {
  const partition = testMode ? `test-egg-${egg.eggId}` : `persist:egg-${egg.eggId}`
  const ses = session.fromPartition(partition)
  if (!preparedPartitions.has(partition)) {
    registerEggProtocol(ses, egg)
    lockdownSession(ses, egg.manifest.eggId)
    // Every verifier has a unique in-memory partition; do not retain its ID forever.
    if (!testMode) preparedPartitions.add(partition)
  }
  return partition
}

/** Release only a verifier's private session after its window has been destroyed. */
export async function disposeTestEggSession(egg: EggContext): Promise<void> {
  if (!egg.testMode || !egg.ephemeral) throw new Error('Refusing to clear a non-test egg session')
  const ses = session.fromPartition(`test-egg-${egg.eggId}`)
  // Drops the protocol closure that references the isolated copy. Keep network and
  // permission denial in place even though no generated renderer remains alive.
  ses.protocol.unhandle('egg')
  const cleanup = await Promise.allSettled([ses.closeAllConnections(), ses.clearCache(), ses.clearStorageData()])
  const failed = cleanup.find(item => item.status === 'rejected')
  if (failed?.status === 'rejected') throw failed.reason
}

/** standard 保留桌面应用下限；widget 只保留安全出口所需的技术下限。 */
const clampSize = (v: number | undefined, fallback: number, min: number): number =>
  v === undefined || !Number.isFinite(v) ? fallback : Math.min(1600, Math.max(min, Math.round(v)))

// 收藏柜点击入口：已开的蛋聚焦，未开的创建
export function openEgg(egg: EggContext): BrowserWindow {
  const existing = openWindows.get(egg.eggId)
  if (existing && !existing.isDestroyed()) {
    if (existing.isMinimized()) existing.restore()
    existing.focus()
    trackEggOpen(egg.eggId)
    return existing
  }
  return createEggWindow(egg)
}

export function closeEggWindow(eggId: string): void {
  const win = openWindows.get(eggId)
  if (win && !win.isDestroyed()) win.close()
}

/**
 * 关闭蛋窗口并等待其真正关闭（渲染进程退出、SQLite 释放 -shm/-wal 句柄）。
 * 升级前必须先关再拷数据：蛋窗口开着时 better-sqlite3 一直持有 -shm 内存映射，
 * 复制 data/ 会撞 Windows 文件锁（UNKNOWN: unknown error）。
 */
export async function closeEggWindowAndWait(eggId: string): Promise<void> {
  const win = openWindows.get(eggId)
  if (!win || win.isDestroyed()) return
  await new Promise<void>((resolve) => {
    let settled = false
    const done = () => { if (!settled) { settled = true; resolve() } }
    win.once('closed', done)
    setTimeout(done, 2000) // 兜底：极端情况下 closed 不触发也不永久卡住
    win.close()
  })
  // Windows 句柄释放有延迟：closed 之后再给一点时间，让渲染进程彻底退出、-shm/-wal 句柄释放
  await new Promise(r => setTimeout(r, 400))
}

/** 获取当前打开的独立蛋窗口 ID 列表 */
export function getOpenWindowEggIds(): string[] {
  return [...openWindows.keys()].filter(id => {
    const w = openWindows.get(id)
    return w && !w.isDestroyed()
  })
}

export function createEggWindow(egg: EggContext, opts?: { show?: boolean; deferLoad?: boolean; testMode?: boolean; previewTitle?: string }): BrowserWindow {
  const previewTitle = opts?.previewTitle
  if (previewTitle && !(opts?.testMode && egg.testMode && egg.ephemeral)) throw new Error('Preview requires an isolated test app')
  const partition = prepareEggSession(egg, opts?.testMode)

  // D11 窗口形态：manifest.window 声明 type/尺寸/置顶
  const spec = egg.manifest.window ?? {}
  const isWidget = spec.type === 'widget'
  const isMac = process.platform === 'darwin'
  const width = clampSize(spec.width, isWidget ? 320 : 900, isWidget ? 96 : 240)
  const height = clampSize(spec.height, isWidget ? 320 : 640, isWidget ? 96 : 240)
  const restoredPosition = isWidget && !opts?.testMode ? resolveWidgetPosition(egg.eggId, width, height) : undefined

  const win = new BrowserWindow({
    width,
    height,
    ...restoredPosition,
    // macOS 标准窗用原生交通灯（widget 必须保持 frameless 透明）
    // Keep a native title and close button outside the authored content, even for widgets.
    frame: !!previewTitle || (isMac && !isWidget),
    useContentSize: !!previewTitle,
    ...(isMac && !isWidget && !previewTitle ? {
      titleBarStyle: 'hidden' as const,
      trafficLightPosition: { x: 14, y: 11 },   // 38px preload-injected 标题栏垂直居中
    } : {}),
    // widget：透明无边框，蛋用 CSS 自绘形状；standard：保持现有不透明行为
    transparent: isWidget && !previewTitle,
    // 显式初始化透明背景色，让 DWM 从窗口创建起就知道这是全透明窗
    backgroundColor: isWidget ? (previewTitle ? '#f4ebdf' : '#00000000') : undefined,
    // widget 关闭 thickFrame：Windows 上透明窗带 WS_THICKFRAME 会在失焦时被 DWM 画出幽灵标题栏
    thickFrame: !isWidget,
    // widget 再关 resizable/hasShadow：resizable:true 会让 Windows 保留 WS_THICKFRAME（边缘缩放边框），
    // 幽灵标题栏随之复现；透明窗的阴影是不跟随 CSS 形状的矩形轮廓，一并关闭
    resizable: !isWidget,
    hasShadow: !isWidget,
    alwaysOnTop: previewTitle ? false : spec.alwaysOnTop ?? false,
    show: opts?.show ?? true,
    title: previewTitle ?? (isWidget ? '' : egg.manifest.name),
    autoHideMenuBar: true,
    webPreferences: {
      // R2 前提：沙箱三件套，preload 是主应用的，蛋无法替换
      sandbox: true,
      disableDialogs: !!previewTitle,
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(__dirname, '../preload/index.js'),
      // 窗口类型传给 preload（process.argv）：widget 不注入标题栏、改注入 hover 浮钮
      additionalArguments: [`--egg-window-type=${isWidget ? 'widget' : 'standard'}`],
      partition,
      ...(opts?.testMode ? { backgroundThrottling: false } : {})
    }
  })

  if (process.platform !== 'darwin') {
    void loadEggWindowIcon(egg.dir).then(icon => {
      if (icon && !icon.isEmpty() && !win.isDestroyed()) win.setIcon(icon)
    })
  }

  // R2: 窗口创建时登记 webContents → 蛋，权限检查只认这张表
  const wcId = win.webContents.id
  registry.register(wcId, egg)
  if (!opts?.testMode) openWindows.set(egg.eggId, win)
  win.on('closed', () => {
    registry.unregister(wcId)
    if (openWindows.get(egg.eggId) === win) openWindows.delete(egg.eggId)
    // P2：蛋窗口关闭 → 清理其房间（host 解散 / joiner 离开）
    onEggClosed(egg.eggId)
    // 后台推送本地改动到云端
    if (!opts?.testMode) syncEgg(egg.eggId).catch(e => console.error('[eggWindow] sync on close failed:', (e as Error).message))
  })

  // R4: 蛋不能创建窗口
  restrictEggNavigation(win.webContents, egg.manifest.eggId)

  // widget 的 <title> 会经 page-title-updated 同步到原生窗口标题；幽灵标题栏（electron#47440）一旦复现就会把蛋名画出来。
  // 拦截后原生标题保持构造时的空串，失焦幽灵栏无内容可画。standard 窗保留同步（任务栏显示蛋名是期望行为）。
  if (isWidget || previewTitle) {
    win.on('page-title-updated', (event) => { event.preventDefault() })
    if (!opts?.testMode) bindWidgetPlacement(win, egg.eggId)
  }

  bindWindowStateEvents(win.webContents.id)

  if (!opts?.deferLoad) void win.loadURL(`egg://${egg.eggId}/index.html`)
  if (opts?.show !== false) win.webContents.once('did-finish-load', () => trackEggOpen(egg.eggId))

  // Windows 已知 bug（electron#47440）：frame:false 透明窗失焦时 DWM 会补画矩形”幽灵标题栏”（显示窗口名）。
  // 多层加固：① 标题置空（无内容可显示）② backgroundColor 初始化显式透明
  // ③ blur 时重刷透明背景 + invalidate 强制重绘 ④ show 时补设一遍
  if (isWidget && !previewTitle && process.platform === 'win32') {
    win.on('show', () => { if (!win.isDestroyed()) win.setBackgroundColor('#00000000') })
    win.on('blur', () => {
      if (win.isDestroyed()) return
      win.setBackgroundColor('#00000000')
      win.webContents.invalidate()   // force-paint 覆盖 DWM 幽灵矩形
    })
  }

  // D11 widget 安全出口：独立卫星控制窗（窗口外部，蛋代码不可触碰）
  if (isWidget && !opts?.testMode) attachControls(win)

  return win
}
