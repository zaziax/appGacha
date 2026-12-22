import fs from 'node:fs'
import path from 'node:path'
import { EggContext, getEgg, loadManifest, registerTestEgg, removeEgg } from './eggs'
import { createEggWindow, disposeTestEggSession } from './eggWindow'
import { cancelAllForEgg } from './schedule'
import { isEggActive } from './registry'
import { RuntimeDiagnostics, type RuntimeDiagnostic } from './runtimeDiagnostics'
import { installRuntimeMonitor } from './runtimeMonitor'
import { abortable, abortReason, waitForRuntime, runRuntimeScenarios, validateRuntimeScenarios, type RuntimeScenario, type RuntimeScenarioResult } from './runtimeScenarios'
import { createRuntimeFixture, type RuntimeFixture } from './runtimeFixture'

export type VerificationStatus = 'passed' | 'failed' | 'not-run'
export interface TestEggOptions {
  /** Disposable author experiment. No migration data, check credit or retained scripts. */
  probe?: { script: string; setup?: string }
  screenshotTo?: string
  /** Host-only source for migration probes of a closed capsule. */
  migrationDataDir?: string
  signal?: AbortSignal
  scenarios?: RuntimeScenario[]
}

export interface TestResult {
  ok: boolean
  consoleErrors: string[]
  widgetIssues: string[]
  blank: boolean
  crashed: boolean
  probe?: unknown
  screenshotPath?: string
  /** CSS pixels on first render, prior to any scenario. Informational even for scrollable apps. */
  initialLayout?: {
    viewportWidth: number
    viewportHeight: number
    titleBarHeight: number
    overflowX: number
    overflowY: number
    controls: number
    controlsOutsideViewport: number
  }
  error?: string
  diagnostics: RuntimeDiagnostic[]
  coverage: { resources: VerificationStatus; startup: VerificationStatus; nonBlank: VerificationStatus; widgetGeometry: VerificationStatus; scenarios: VerificationStatus }
  scenarios: RuntimeScenarioResult[]
  aborted: boolean
  environment: { backend?: 'disabled'; ai: 'mock'; network: 'disabled'; notifications: 'simulated'; schedule: 'storage-only'; fileDialogs: 'cancelled' }
}

// test_egg：按正式运行时规则离屏起蛋，收集报错、检测白屏、截图落盘。egg.ai 走 mock。
export async function testEgg(dir: string, opts?: TestEggOptions): Promise<TestResult> {
  const result: TestResult = {
    ok: false, consoleErrors: [], widgetIssues: [], blank: false, crashed: false,
    diagnostics: [], scenarios: [], aborted: false,
    environment: { ai: 'mock', network: 'disabled', notifications: 'simulated', schedule: 'storage-only', fileDialogs: 'cancelled' },
    coverage: { resources: 'not-run', startup: 'not-run', nonBlank: 'not-run', widgetGeometry: 'not-run', scenarios: 'not-run' }
  }

  let ctx: EggContext
  let ephemeralRegistered = false
  let fixture: RuntimeFixture | undefined
  try {
    if (opts?.signal?.aborted) throw abortReason(opts.signal)
    if (opts?.probe) {
      const { script, setup = '' } = opts.probe
      if (opts.migrationDataDir || opts.scenarios?.length || opts.screenshotTo) throw new Error('Experiments must run separately from verification')
      if (!script.trim() || script.length + setup.length > 24000) throw new Error('Expected an experiment of 1–24000 characters')
    }
    validateRuntimeScenarios(opts?.scenarios ?? [])
    const manifest = loadManifest(dir)
    const existing = getEgg(manifest.eggId)
    if (existing && path.resolve(existing.dir) !== path.resolve(dir)) {
      throw new Error(`eggId 与已注册的蛋冲突: ${manifest.eggId}`)
    }
    if (existing && isEggActive(manifest.eggId)) throw new Error('Cannot snapshot an egg while another window or Space view is using it')
    fixture = createRuntimeFixture(dir, opts?.signal, opts?.migrationDataDir, !!opts?.probe)
    ctx = registerTestEgg(fixture.dir)
    ephemeralRegistered = true
  } catch (e) {
    result.error = (e as Error).message
    result.aborted = opts?.signal?.aborted === true
    result.diagnostics.push({ kind: result.aborted ? 'cancelled' : 'observer', source: 'test', message: result.error })
    await fixture?.dispose()
    return result
  }

  const previousAiMock = ctx.aiMock
  ctx.aiMock = true
  const runtimeOrigin = ctx.manifest.eggId
  // The host titlebar deliberately falls back when this optional image is absent.
  const optionalHostResources = new Set<string>()
  if (ctx.manifest.window?.type !== 'widget' && !fs.existsSync(path.join(dir, 'icon.svg'))) optionalHostResources.add(`egg://${runtimeOrigin}/icon.svg`)
  const evidence = new RuntimeDiagnostics(optionalHostResources)
  result.diagnostics = evidence.items
  const controller = new AbortController()
  const signal = controller.signal
  let win: ReturnType<typeof createEggWindow> | undefined
  let disposeMonitor: (() => void) | undefined
  let completedStartup = false
  let completing = false
  const cancel = () => controller.abort(opts?.signal?.reason ?? Object.assign(new Error('Runtime test cancelled'), { name: 'AbortError' }))
  opts?.signal?.addEventListener('abort', cancel, { once: true })
  if (opts?.signal?.aborted) cancel()
  const stopWindow = () => { if (win && !win.isDestroyed()) win.destroy() }
  signal.addEventListener('abort', stopWindow, { once: true })
  // Caps hung JS, blocked dialogs, hidden-window animation frames, and scenario evaluation.
  const deadline = setTimeout(() => controller.abort(new Error('Runtime test timed out (45s)')), 45_000)

  try {
    if (signal.aborted) throw abortReason(signal)
    if (ctx.manifest.backend) result.environment.backend = 'disabled'
    win = createEggWindow(ctx, { show: false, deferLoad: true, testMode: true })
    const contents = win.webContents
    contents.on('console-message', event => {
      const level = event.level
      const message = event.message
      if (level === 'error') evidence.add({ kind: 'console', source: 'electron', message, url: event.sourceId, line: event.lineNumber })
      else if (level === 'warning' && /vendor\/[\w.-]+/.test(message)) evidence.add({ kind: 'console', source: 'electron', message: `[依赖降级] ${message}`, url: event.sourceId })
    })
    contents.on('preload-error', (_event, preloadPath, error) => evidence.add({ kind: 'preload', source: 'electron', message: error.message, url: preloadPath }))
    contents.on('render-process-gone', (_event, details) => {
      result.crashed = true
      evidence.add({ kind: 'crash', source: 'electron', message: `Renderer gone: ${details.reason}` })
    })
    contents.on('did-fail-load', (_event, code, description, url) => evidence.add({ kind: 'navigation', source: 'electron', message: `Navigation failed (${code}): ${description}`, url }))
    win.on('closed', () => {
      if (!completing && !signal.aborted) controller.abort(new Error('Test window closed before verification completed'))
    })
    // Electron may not start a renderer for a deferred empty window. Bootstrap with
    // a host-written inert document, never the generated entrypoint, before CDP setup.
    await abortable(win.loadURL(`egg://${runtimeOrigin}/${fixture!.bootstrapFile}`), signal)
    disposeMonitor = await installRuntimeMonitor(contents, evidence, signal)
    if (opts?.probe) {
      contents.setAudioMuted(true)
      if (opts.probe.setup) {
        // Only the disposable app's renderer world. No bindings in the observer or main process.
        await abortable(contents.debugger.sendCommand('Page.addScriptToEvaluateOnNewDocument', {
          source: 'if (window === window.top) { (() => {\n' + opts.probe.setup + '\n})() }',
        }), signal)
      }
    }
    let loadTimer: ReturnType<typeof setTimeout> | undefined
    try {
      loadTimer = setTimeout(() => controller.abort(new Error('Runtime page load timed out (15s)')), 15_000)
      await abortable(win.loadURL(`egg://${runtimeOrigin}/index.html`), signal)
    } finally { clearTimeout(loadTimer) }

    // 给异步初始化留时间（建表、首次渲染等）
    await waitForRuntime(1800, signal)
    completedStartup = true

    const evaluate = (source: string): Promise<any> => abortable(contents.executeJavaScript(source), signal)
    const view = await evaluate(`(() => {
      const body = document.body?.cloneNode(true);
      body?.querySelectorAll('#__egg_titlebar, #__egg_confirm, script, style').forEach(node => node.remove());
      const root = document.scrollingElement || document.documentElement;
      const viewportWidth = document.documentElement.clientWidth;
      const viewportHeight = document.documentElement.clientHeight;
      const titleBarHeight = document.querySelector('#__egg_titlebar')?.getBoundingClientRect().height ?? 0;
      let controls = 0, controlsOutsideViewport = 0;
      for (const el of document.querySelectorAll('button,input,textarea,select,a[href],[role="button"],[role="menuitem"]')) {
        if (el.closest('#__egg_titlebar, #__egg_confirm') || !el.checkVisibility({checkOpacity:true,checkVisibilityCSS:true})) continue;
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) continue;
        controls++;
        if (rect.left < 0 || rect.top < titleBarHeight || rect.right > viewportWidth || rect.bottom > viewportHeight) controlsOutsideViewport++;
      }
      return { textLen:(body?.textContent ?? '').trim().length, nodeCount:body?.querySelectorAll('*').length ?? 0,
        graphic: !!body?.querySelector('canvas,svg,img,video'),
        initialLayout: { viewportWidth, viewportHeight, titleBarHeight, controls, controlsOutsideViewport,
          overflowX: Math.max(0, root.scrollWidth - viewportWidth), overflowY: Math.max(0, root.scrollHeight - viewportHeight) } };
    })()`)
    if (view.initialLayout) {
      const { viewportWidth, viewportHeight, titleBarHeight, controls, controlsOutsideViewport, overflowX, overflowY } = view.initialLayout
      const layout = { viewportWidth, viewportHeight, titleBarHeight, controls, controlsOutsideViewport, overflowX, overflowY }
      if (Object.values(layout).every(Number.isFinite)) result.initialLayout = layout
    }
    result.blank = view.textLen === 0 && view.nodeCount < 3 && !view.graphic && ctx.manifest.window?.type !== 'widget'
    // Inspect rendered controls, including script-created labels and CSS icons. User content
    // and emoji selection controls are valid. Never scan arbitrary source or user data.
    const inspectActions = async () => {
      const misuse = await evaluate(String.raw`(() => {
        const emoji = /\p{Emoji_Presentation}|\p{Extended_Pictographic}\uFE0F/u
        const buttons = document.querySelectorAll('button, [role="button"], [role="menuitem"], input[type="button"], input[type="submit"]')
        for (const el of buttons) {
          if (el.closest('#__egg_titlebar, #__egg_confirm, [data-emoji-picker], [data-user-content]') ||
              !el.checkVisibility({checkOpacity:true,checkVisibilityCSS:true})) continue
          const text = el instanceof HTMLInputElement ? el.value : el.innerText
          if (emoji.test(text) || emoji.test(getComputedStyle(el,'::before').content) || emoji.test(getComputedStyle(el,'::after').content)) return true
        }
        return false
      })()`)
      if (misuse) evidence.add({ kind: 'design', source: 'test', message: 'Use SVG icons or text for actions. Mark emoji pickers with data-emoji-picker and user content with data-user-content.' })
    }
    await inspectActions()
    result.coverage.nonBlank = result.blank ? 'failed' : 'passed'

    // widget 专项运行时验收：逐页检查根溢出、不可达裁切和交互控件越界。
    if (ctx.manifest.window?.type === 'widget') {
      result.widgetIssues = await evaluate(`(async () => {
        const issues = []
        const vw = window.innerWidth
        const vh = window.innerHeight
        const surface = document.querySelector('[data-widget-surface]')

        const rootOverflow = document.documentElement.scrollWidth > vw + 1 ||
          document.documentElement.scrollHeight > vh + 1 ||
          document.body.scrollWidth > vw + 1 || document.body.scrollHeight > vh + 1
        if (rootOverflow) issues.push('根页面超出透明窗口，请将滚动限制在内部区域')

        const sr = surface?.getBoundingClientRect() ?? { left:0, top:0, right:vw, bottom:vh }
        if (sr.left < -1 || sr.top < -1 || sr.right > vw + 1 || sr.bottom > vh + 1) {
          issues.push('data-widget-surface 超出透明窗口边界')
        }
        const safeInset = Math.min(sr.left, sr.top, vw - sr.right, vh - sr.bottom)
        if (surface && safeInset < 8) {
          issues.push('可见实体与窗口边缘的透明安全带不足 8px，容易暴露矩形边界')
        }

        const pages = [...document.querySelectorAll('[data-widget-page]')]
        const original = pages.map(page => ({
          page,
          active: page.getAttribute('data-active'),
          inert: page.hasAttribute('inert'),
          aria: page.getAttribute('aria-hidden')
        }))

        const visible = el => {
          const style = getComputedStyle(el)
          const rect = el.getBoundingClientRect()
          return style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity) > 0.01 && rect.width > 0 && rect.height > 0
        }
        const auditPage = page => {
          const name = page.getAttribute('data-widget-page') || '未命名页'
          const scrolls = (el, axis) => ['auto','scroll'].includes(getComputedStyle(el)['overflow' + axis])
          if (page !== document.body && ((page.scrollHeight > page.clientHeight + 2 && !scrolls(page, 'Y')) ||
              (page.scrollWidth > page.clientWidth + 2 && !scrolls(page, 'X')))) {
            issues.push('页面「' + name + '」内容溢出且不可滚动')
          }
          const controls = page.querySelectorAll('button, input, select, textarea, [role="button"], a[href]')
          for (const control of controls) {
            if (!visible(control)) continue
            const r = control.getBoundingClientRect()
            let left = r.left, top = r.top, right = r.right, bottom = r.bottom
            let clipped = false
            for (let parent = control.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
              const box = parent.getBoundingClientRect(), style = getComputedStyle(parent)
              if (scrolls(parent, 'X')) { left = box.left; right = box.right }
              else if (['hidden','clip'].includes(style.overflowX) && (left < box.left - 1 || right > box.right + 1)) clipped = true
              if (scrolls(parent, 'Y')) { top = box.top; bottom = box.bottom }
              else if (['hidden','clip'].includes(style.overflowY) && (top < box.top - 1 || bottom > box.bottom + 1)) clipped = true
            }
            if (clipped || left < sr.left - 1 || top < sr.top - 1 || right > sr.right + 1 || bottom > sr.bottom + 1) {
              const label = control.getAttribute('aria-label') || control.textContent?.trim().slice(0, 24) || control.tagName.toLowerCase()
              issues.push('页面「' + name + '」控件「' + label + '」超出可见实体，可能被裁切')
            }
          }
        }

        auditPage(document.body)
        for (const page of pages) {
          for (const other of pages) {
            other.setAttribute('data-active', String(other === page))
            if (other === page) other.removeAttribute('inert'); else other.setAttribute('inert', '')
          }
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
          auditPage(page)
        }

        for (const state of original) {
          if (state.active === null) state.page.removeAttribute('data-active'); else state.page.setAttribute('data-active', state.active)
          if (state.inert) state.page.setAttribute('inert', ''); else state.page.removeAttribute('inert')
          if (state.aria === null) state.page.removeAttribute('aria-hidden'); else state.page.setAttribute('aria-hidden', state.aria)
        }
        return [...new Set(issues)]
      })()`)
      result.coverage.widgetGeometry = result.widgetIssues.length ? 'failed' : 'passed'
    }

    if (opts?.probe) {
      const script = opts.probe.script
      const raw: unknown = await evaluate(`(async () => {
        const result = await (async () => {\n${script}\n})()
        const json = JSON.stringify(result ?? null)
        if (json.length > 12000) throw new Error('Probe result too large. Return smaller JSON.')
        return json
      })()`)
      if (typeof raw !== 'string' || raw.length > 12000) throw new Error('Expected a small JSON probe result')
      result.probe = JSON.parse(raw)
    }

    if (opts?.scenarios?.length && evidence.items.length === 0 && !result.blank && !result.widgetIssues.length) {
      result.scenarios = await runRuntimeScenarios(opts.scenarios, evaluate, signal)
      const failed = result.scenarios.find(scenario => !scenario.ok)
      result.coverage.scenarios = failed ? 'failed' : 'passed'
      if (failed) evidence.add({ kind: 'scenario', source: 'test', message: `${failed.name}: ${failed.error ?? 'Scenario failed'}` })
      // Let queued rejection/error events from the final interaction reach the main process.
      await waitForRuntime(100, signal)
      await inspectActions()
    }

    if (opts?.screenshotTo || ctx.manifest.window?.type === 'widget') {
      const image = await abortable(contents.capturePage(), signal)
      if (ctx.manifest.window?.type === 'widget') {
        const size = image.getSize()
        const bitmap = image.toBitmap()
        if (size.width > 4 && size.height > 4 && bitmap.length === size.width * size.height * 4) {
          if (!bitmap.some((value, i) => i % 4 === 3 && value > 4)) {
            result.blank = true
            result.coverage.nonBlank = 'failed'
          }
          let visibleAtEdge = 0
          let edgePixels = 0
          const band = Math.min(3, Math.floor(Math.min(size.width, size.height) / 2))
          for (let y = 0; y < size.height; y++) {
            for (let x = 0; x < size.width; x++) {
              if (x >= band && y >= band && x < size.width - band && y < size.height - band) continue
              const alpha = bitmap[(y * size.width + x) * 4 + 3]
              edgePixels++
              if (alpha > 4) visibleAtEdge++
            }
          }
          if (edgePixels > 0 && visibleAtEdge / edgePixels > 0.05) {
            result.widgetIssues.push('窗口边缘存在可见像素，实体、背景或外阴影可能已暴露矩形边界')
          }
        }
      }
      if (opts?.screenshotTo) {
        fs.mkdirSync(path.dirname(opts.screenshotTo), { recursive: true })
        fs.writeFileSync(opts.screenshotTo, image.toPNG())
        result.screenshotPath = opts.screenshotTo
      }
    }

    if (ctx.manifest.window?.type === 'widget') result.coverage.widgetGeometry = result.widgetIssues.length ? 'failed' : 'passed'
    if (signal.aborted) throw abortReason(signal)
    result.ok = !opts?.probe && evidence.items.length === 0 && result.widgetIssues.length === 0 && !result.blank && !result.crashed
  } catch (e) {
    result.error = (e as Error).message
    result.aborted = opts?.signal?.aborted === true
    evidence.add({ kind: result.aborted ? 'cancelled' : 'observer', source: 'test', message: result.error })
  } finally {
    completing = true
    clearTimeout(deadline)
    opts?.signal?.removeEventListener('abort', cancel)
    signal.removeEventListener('abort', stopWindow)
    disposeMonitor?.()
    stopWindow()
    try { await disposeTestEggSession(ctx) } catch (e) {
      result.ok = false
      result.error = `Could not clean isolated runtime session: ${(e as Error).message}`
      evidence.add({ kind: 'observer', source: 'test', message: result.error })
    }
    ctx.aiMock = previousAiMock
    result.consoleErrors = evidence.items.filter(item => item.kind !== 'cancelled').map(item => `${item.kind}: ${item.message}${item.url ? ` [${item.url}${item.line ? `:${item.line}` : ''}]` : ''}`)
    if (completedStartup && !signal.aborted) {
      result.coverage.resources = evidence.items.some(item => item.kind === 'resource' || item.kind === 'csp') ? 'failed' : 'passed'
      result.coverage.startup = evidence.items.some(item => item.kind !== 'scenario') ? 'failed' : 'passed'
    }
    if (signal.aborted || result.error) result.ok = false
    if (ephemeralRegistered) {
      cancelAllForEgg(ctx.eggId) // 试跑期蛋代码可能设了提醒，临时蛋销毁后不能留定时器
      removeEgg(ctx.eggId)
    }
    try { await fixture?.dispose() } catch (e) {
      result.ok = false
      result.error = `Could not clean isolated runtime fixture: ${(e as Error).message}`
      evidence.add({ kind: 'observer', source: 'test', message: result.error })
    }
  }
  return result
}
