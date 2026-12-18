import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from 'react'
import { Plus, GripVertical, Pencil, Trash2, ArrowDownRight, Play, LayoutGrid, Network, LoaderCircle, RefreshCw, X, Sparkles, Check } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { shelf } from '../shelf'
import { formatAppError, tr } from '../i18n'
import { ConfirmDialog } from './ConfirmDialog'
import { WishboardBuildProgress } from './WishboardBuildProgress'
import { BOARD_COLUMNS, BOARD_ROWS, MIN_CELL_WIDTH, MIN_CELL_HEIGHT, canPlaceCell, findBoardSpace, type BoardCell, type BoardRect, type WishboardConfig, type WishboardState } from '../../../shared/wishboard'

interface Props { active: boolean; dimmed: boolean; onToast: (message: string) => void }
interface Drag { id: number; startX: number; startY: number; origin: BoardRect; mode: 'create' | 'move' | 'resize'; cellId?: string }
interface Preview { rect: BoardRect; cellId?: string; blocked: boolean }
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value))
const placement = (rect: BoardRect): CSSProperties => ({
  left: `calc(${rect.x / BOARD_COLUMNS * 100}% + 6px)`, top: `calc(${rect.y / BOARD_ROWS * 100}% + 6px)`,
  width: `calc(${rect.width / BOARD_COLUMNS * 100}% - 12px)`, height: `calc(${rect.height / BOARD_ROWS * 100}% - 12px)`,
})

export function WishboardView({ active, dimmed, onToast }: Props) {
  const { t, i18n } = useTranslation()
  const [state, setState] = useState<WishboardState | null>(null)
  const stateRef = useRef(state)
  const [loadError, setLoadError] = useState('')
  const [editing, setEditing] = useState(true)
  const [saving, setSaving] = useState(false)
  const savingRef = useRef(false)
  const [preview, setPreview] = useState<Preview | null>(null)
  const drag = useRef<Drag | null>(null)
  const canvas = useRef<HTMLDivElement>(null)
  const dialog = useRef<HTMLDivElement>(null)
  const language = i18n.resolvedLanguage?.startsWith('zh') ? 'zh' : 'en'
  const [editor, setEditor] = useState<{ cell: BoardCell; creating: boolean } | null>(null)
  const [wish, setWish] = useState('')
  const [deleteCell, setDeleteCell] = useState<string | null>(null)
  const [inspect, setInspect] = useState<string | null>(null)
  const [pageEditor, setPageEditor] = useState<{ id?: string; name: string } | null>(null)
  const [deletePage, setDeletePage] = useState(false)
  const [buildDetails, setBuildDetails] = useState(false)
  const page = state?.config.pages.find(page => page.id === state.config.active)
  const running = Boolean(state?.build?.running)
  const locked = saving || running
  const modal = Boolean(editor || deleteCell || inspect || pageEditor || deletePage || buildDetails)
  const reportError = useCallback((error: unknown) => {
    const message = (error as Error).message
    onToast(message.startsWith('wishboard.') ? t(message) : formatAppError(t, message))
  }, [onToast, t])
  const accept = useCallback((value: WishboardState) => {
    if (value.config.revision < (stateRef.current?.config.revision ?? -1)) return
    stateRef.current = value
    setState(value)
    setLoadError('')
  }, [])
  const reload = useCallback(() => {
    shelf.wishboardGet().then(accept).catch(error => setLoadError((error as Error).message))
  }, [accept])
  useEffect(() => {
    reload()
    return shelf.onWishboardChanged(accept)
  }, [accept, reload])
  useEffect(() => shelf.onWishboardProgress(build => {
    const current = stateRef.current
    if (!current?.build?.running || current.build.startedAt !== build.startedAt) return
    accept({ ...current, build })
  }), [accept])

  async function save(config: WishboardConfig): Promise<boolean> {
    if (savingRef.current) return false
    savingRef.current = true
    setSaving(true)
    try { accept(await shelf.wishboardConfigure(config)); return true }
    catch (error) { reportError(error); reload(); return false }
    finally { savingRef.current = false; setSaving(false) }
  }
  const updateCells = (cells: BoardCell[]) => {
    const current = stateRef.current!.config
    return save({ ...current, pages: current.pages.map(page => page.id === current.active ? { ...page, cells } : page) })
  }
  async function activatePage(pageId: string) {
    if (savingRef.current) return
    try { accept(await shelf.wishboardActivate(pageId)) }
    catch (error) { reportError(error) }
  }
  useLayoutEffect(() => {
    const root = canvas.current
    if (!root) return
    let frame = 0
    const report = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        const show = active && !dimmed && !editing && !modal
        const rects = [...root.querySelectorAll<HTMLElement>('[data-board-content]')].filter(element =>
          !(stateRef.current?.build?.running && stateRef.current.build.cellId === element.dataset.boardContent)
        ).map(element => {
          const rect = element.getBoundingClientRect()
          return { cellId: element.dataset.boardContent!, x: rect.x, y: rect.y, width: rect.width, height: rect.height }
        })
        void shelf.wishboardViews(rects, show, language).catch(reportError)
      })
    }
    report()
    const observer = new ResizeObserver(report)
    observer.observe(root)
    window.addEventListener('resize', report)
    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
      window.removeEventListener('resize', report)
      void shelf.wishboardViews([], false, language).catch(() => {})
    }
  }, [active, dimmed, editing, modal, state?.config.revision, state?.build?.running, state?.build?.cellId, reportError, language])

  function point(event: ReactPointerEvent): { x: number; y: number } {
    const box = canvas.current!.getBoundingClientRect()
    return {
      x: clamp(Math.round((event.clientX - box.left) / box.width * BOARD_COLUMNS), 0, BOARD_COLUMNS),
      y: clamp(Math.round((event.clientY - box.top) / box.height * BOARD_ROWS), 0, BOARD_ROWS),
    }
  }
  function begin(event: ReactPointerEvent, mode: Drag['mode'], cell?: BoardCell) {
    if (!editing || locked || modal || !page || event.button !== 0) return
    event.preventDefault()
    event.stopPropagation()
    const start = point(event)
    drag.current = { id: event.pointerId, startX: start.x, startY: start.y, origin: cell ?? { x: start.x, y: start.y, width: 0, height: 0 }, mode, cellId: cell?.id }
    canvas.current!.setPointerCapture(event.pointerId)
  }
  function nextRect(event: ReactPointerEvent): BoardRect {
    const current = drag.current!, to = point(event), dx = to.x - current.startX, dy = to.y - current.startY
    if (current.mode === 'create') return { x: Math.min(to.x, current.startX), y: Math.min(to.y, current.startY), width: Math.abs(dx), height: Math.abs(dy) }
    if (current.mode === 'move') return { ...current.origin, x: clamp(current.origin.x + dx, 0, BOARD_COLUMNS - current.origin.width), y: clamp(current.origin.y + dy, 0, BOARD_ROWS - current.origin.height) }
    return { ...current.origin, width: clamp(current.origin.width + dx, MIN_CELL_WIDTH, BOARD_COLUMNS - current.origin.x), height: clamp(current.origin.height + dy, MIN_CELL_HEIGHT, BOARD_ROWS - current.origin.y) }
  }
  function move(event: ReactPointerEvent) {
    if (!drag.current || drag.current.id !== event.pointerId || !page) return
    const rect = nextRect(event)
    setPreview({ rect, cellId: drag.current.cellId, blocked: !canPlaceCell(rect, page.cells, drag.current.cellId) })
  }
  function finish(event: ReactPointerEvent) {
    const current = drag.current
    if (!current || current.id !== event.pointerId || !page) return
    const rect = nextRect(event)
    drag.current = null
    setPreview(null)
    if (!canPlaceCell(rect, page.cells, current.cellId)) {
      if (rect.width && rect.height) onToast(t('wishboard.occupied'))
      return
    }
    if (current.mode === 'create') openEditor({ ...rect, id: crypto.randomUUID(), wish: '' }, true)
    else if (JSON.stringify(rect) !== JSON.stringify({ x: current.origin.x, y: current.origin.y, width: current.origin.width, height: current.origin.height })) {
      void updateCells(page.cells.map(cell => cell.id === current.cellId ? { ...cell, ...rect } : cell))
    }
  }
  function openEditor(cell: BoardCell, creating = false) { setEditor({ cell, creating }); setWish(cell.wish) }
  function addCell() {
    if (!page) return
    const rect = findBoardSpace(page.cells)
    if (!rect) { onToast(t('wishboard.full')); return }
    setEditing(true)
    openEditor({ ...rect, id: crypto.randomUUID(), wish: '' }, true)
  }
  async function submit(generate: boolean) {
    if (!editor || !page || savingRef.current || locked) return
    const cell = { ...editor.cell, wish: wish.trim() }
    if (generate && cell.wish.length < 2) return
    const cells = editor.creating ? [...page.cells, cell] : page.cells.map(existing => existing.id === cell.id ? cell : existing)
    const pageId = page.id
    if (!await updateCells(cells)) return
    setEditor(null)
    if (generate) {
      try { accept(await shelf.wishboardGenerate(pageId, cell.id, cell.wish, i18n.resolvedLanguage ?? 'en')) }
      catch (error) { reportError(error) }
    }
  }
  useEffect(() => {
    if (!active) { drag.current = null; setPreview(null); setBuildDetails(false) }
  }, [active])
  useEffect(() => {
    if (!active || dimmed || (!modal && !preview)) return
    const key = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || deleteCell || deletePage) return
      event.preventDefault()
      setEditor(null); setInspect(null); setPageEditor(null); setBuildDetails(false); drag.current = null; setPreview(null)
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [active, dimmed, modal, preview, deleteCell, deletePage])
  const formOpen = Boolean(editor || pageEditor || inspect || buildDetails)
  useEffect(() => {
    if (!formOpen || !active || dimmed) return
    const previous = document.activeElement as HTMLElement | null
    const overlay = dialog.current
    const input = overlay?.querySelector<HTMLElement>('textarea, input, button')
    input?.focus()
    const trap = (event: KeyboardEvent) => {
      if (event.key !== 'Tab') return
      const controls = overlay?.querySelectorAll<HTMLElement>('button:not(:disabled), input, textarea')
      if (!controls?.length) return
      const first = controls[0], last = controls[controls.length - 1]
      if (!overlay?.contains(document.activeElement) || (event.shiftKey ? document.activeElement === first : document.activeElement === last)) {
        event.preventDefault()
        ;(event.shiftKey ? last : first).focus()
      }
    }
    window.addEventListener('keydown', trap)
    return () => { window.removeEventListener('keydown', trap); if (previous?.isConnected) previous.focus() }
  }, [formOpen, active, dimmed])

  if (!state || !page) return <div className="wishboard-loading">
    {loadError ? <><p role="alert">{t('wishboard.loadFailed')}</p><button className="wishboard-button" onClick={reload}>{t('wishboard.retry')}</button></> : <LoaderCircle className="animate-spin" />}
  </div>
  const currentModule = inspect ? state.modules[inspect] : null
  const buildHere = state.build?.pageId === page.id ? state.build : null
  const buildCell = state.config.pages.flatMap(page => page.cells).find(cell => cell.id === state.build?.cellId)
  const buildName = (state.build && state.modules[state.build.cellId]?.name) ?? buildCell?.wish ?? t('wishboard.newCell')

  return <div className="wishboard-root">
    <div className="wishboard-toolbar">
      <div className="wishboard-pages" aria-label={t('wishboard.pages')}>
        {state.config.pages.map(item => <button key={item.id} aria-current={item.id === page.id ? 'page' : undefined}
          disabled={saving} onClick={() => void activatePage(item.id)}>{state.build?.running && state.build.pageId === item.id && <LoaderCircle size={12} className="animate-spin" />}{item.name === 'Wishboard' && item.id === 'home' ? t('titleBar.wishboard') : item.name}</button>)}
        <button disabled={locked || state.config.pages.length >= 30} onClick={() => setPageEditor({ name: '' })} aria-label={t('wishboard.addPage')}><Plus size={15} /></button>
      </div>
      <div className="wishboard-tools">
        <button className="wishboard-button" disabled={locked} onClick={addCell}><Plus size={14} />{t('wishboard.addCell')}</button>
        <button className="wishboard-button" onClick={() => setEditing(value => !value)} aria-pressed={!editing}>
          {editing ? <Play size={14} /> : <LayoutGrid size={14} />}{t(editing ? 'wishboard.use' : 'wishboard.edit')}
        </button>
        <button className="wishboard-icon" disabled={locked} aria-label={t('wishboard.renamePage')} onClick={() => setPageEditor({ id: page.id, name: page.name })}><Pencil size={14} /></button>
        <button className="wishboard-icon" disabled={locked || state.config.pages.length === 1} aria-label={t('wishboard.deletePage')} onClick={() => setDeletePage(true)}><Trash2 size={14} /></button>
      </div>
    </div>
    {state.build && <div className="wishboard-progress">
      {running ? <LoaderCircle size={15} className="animate-spin" /> : state.build.phase === 'ready' ? <Check size={15} /> : <RefreshCw size={15} />}
      <span className="wishboard-build-name">{buildName}</span>
      <span>{t('wishboard.activity.' + (state.build.activity ?? (state.build.phase === 'generating' ? 'connecting' : state.build.phase === 'checking' ? 'testing' : state.build.phase)))}</span>
      <button onClick={() => setBuildDetails(true)}>{t('wishboard.buildDetails')}</button>
      {running && <button onClick={() => void shelf.wishboardCancel().catch(reportError)}>{t('wishboard.stop')}</button>}
    </div>}
    <div ref={canvas} className={`wishboard-canvas ${editing ? 'is-editing' : ''}`} aria-label={t('titleBar.wishboard')}
      onPointerDown={event => { if (event.target === event.currentTarget) begin(event, 'create') }} onPointerMove={move} onPointerUp={finish}
      onPointerCancel={() => { drag.current = null; setPreview(null) }} onLostPointerCapture={() => { drag.current = null; setPreview(null) }}>
      {!page.cells.length && !preview && <div className="wishboard-empty">
        <button disabled={locked} onClick={addCell} aria-label={t('wishboard.addCell')}><Plus size={28} strokeWidth={2.5} /></button>
        <h2>{t('wishboard.emptyTitle')}</h2><p>{t('wishboard.emptyHint')}</p>
      </div>}
      {page.cells.map(cell => {
        const module = state.modules[cell.id], runtime = state.runtime[cell.id]
        const cellBuild = buildHere?.cellId === cell.id ? buildHere : null
        return <article key={cell.id} className={`wishboard-cell ${preview?.cellId === cell.id ? 'is-moving' : ''}`} style={placement(cell)}>
          <header>
            {editing && <button className="wishboard-grip" disabled={locked} onPointerDown={event => begin(event, 'move', cell)}
              aria-label={t('wishboard.move')} onKeyDown={event => {
                const delta = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key]
                if (!delta || locked) return
                event.preventDefault()
                const rect = { ...cell, x: cell.x + delta[0], y: cell.y + delta[1] }
                if (canPlaceCell(rect, page.cells, cell.id)) void updateCells(page.cells.map(item => item.id === cell.id ? rect : item))
              }}><GripVertical size={15} /></button>}
            <span className="wishboard-cell-title">{module?.name ?? (cell.wish || t('wishboard.newCell'))}</span>
            <button className="wishboard-icon" aria-label={t('wishboard.connections')} onClick={() => setInspect(cell.id)}><Network size={14} /></button>
            {editing && <><button className="wishboard-icon" disabled={locked} aria-label={t('wishboard.changeWish')} onClick={() => openEditor(cell)}><Pencil size={13} /></button>
              <button className="wishboard-icon" disabled={locked} aria-label={t('wishboard.remove')} onClick={() => setDeleteCell(cell.id)}><X size={14} /></button></>}
          </header>
          {cellBuild && !cellBuild.running && cellBuild.phase !== 'ready' && <p className="wishboard-cell-error" role="status">{cellBuild.phase === 'cancelled' ? t('wishboard.cancelled') : (typeof cellBuild.error === 'string' && cellBuild.error.startsWith('wishboard.') ? t(cellBuild.error) : tr(t, cellBuild.error))}</p>}
          <div className="wishboard-cell-content" data-board-content={module ? cell.id : undefined}>
            {cellBuild?.running ? <WishboardBuildProgress build={cellBuild} active={active} onDetails={() => setBuildDetails(true)} /> : editing ? <button className="wishboard-cell-wish" disabled={locked} onClick={() => openEditor(cell)}>
              <p>{cell.wish || t('wishboard.prompt')}</p><span><Sparkles size={13} />{t(module ? 'wishboard.changeWish' : 'wishboard.generate')}</span>
            </button> : !module ? <button className="wishboard-cell-wish" disabled={locked} onClick={() => openEditor(cell)}><Plus size={21} /><p>{cell.wish || t('wishboard.prompt')}</p><span>{t('wishboard.generate')}</span></button>
              : runtime?.error ? <div className="wishboard-placeholder"><p>{t('wishboard.runtimeFailed')}</p><button className="wishboard-button" onClick={() => void shelf.wishboardReload(cell.id).catch(reportError)}><RefreshCw size={14} />{t('wishboard.retry')}</button></div>
                : !runtime?.ready ? <div className="wishboard-placeholder"><LoaderCircle size={20} className="animate-spin" /></div> : null}
          </div>
          {editing && <button className="wishboard-resize" disabled={locked} aria-label={t('wishboard.resize')} onPointerDown={event => begin(event, 'resize', cell)}><ArrowDownRight size={17} /></button>}
        </article>
      })}
      {preview && <div className={`wishboard-preview ${preview.blocked ? 'is-blocked' : ''}`} style={placement(preview.rect)} />}
    </div>
    {(editor || pageEditor || inspect || buildDetails) && <div className="wishboard-overlay" onClick={event => {
      if (event.target === event.currentTarget && !saving) { setEditor(null); setPageEditor(null); setInspect(null); setBuildDetails(false) }
    }}>
      <div ref={dialog} className="wishboard-dialog" role="dialog" aria-modal="true" aria-label={t(buildDetails ? 'wishboard.buildProgress' : editor ? 'wishboard.prompt' : inspect ? 'wishboard.connections' : 'wishboard.pages')}>
        <button className="wishboard-dialog-close wishboard-icon" aria-label={t('wishboard.close')} onClick={() => { setEditor(null); setPageEditor(null); setInspect(null); setBuildDetails(false) }}><X size={18} /></button>
        {buildDetails && state.build && <>
          <h2>{t('wishboard.buildProgress')}</h2><p className="wishboard-build-target">{buildName}</p>
          <WishboardBuildProgress build={state.build} active={active} detailed />
          {state.build.error && <p className="wishboard-cell-error">{typeof state.build.error === 'string' && state.build.error.startsWith('wishboard.') ? t(state.build.error) : tr(t, state.build.error)}</p>}
          <div className="wishboard-dialog-actions">
            {state.config.active !== state.build.pageId && <button className="wishboard-button" onClick={() => { void activatePage(state.build!.pageId); setBuildDetails(false) }}>{t('wishboard.showBuildCell')}</button>}
            {running && <button className="wishboard-button" onClick={() => void shelf.wishboardCancel().catch(reportError)}>{t('wishboard.stop')}</button>}
          </div>
        </>}
        {editor && <form onSubmit={event => { event.preventDefault(); void submit(true) }}>
          <h2>{t('wishboard.prompt')}</h2>
          <textarea autoFocus aria-label={t('wishboard.prompt')} value={wish} maxLength={6000} onChange={event => setWish(event.target.value)} placeholder={t('wishboard.placeholder')} rows={5} />
          <p className="wishboard-dialog-hint">{t('wishboard.aiHint')}</p>
          <div className="wishboard-dialog-actions"><button type="button" className="wishboard-button" disabled={locked} onClick={() => void submit(false)}>{t('wishboard.saveWish')}</button>
            <button type="submit" className="wishboard-button is-primary" disabled={locked || wish.trim().length < 2}><Sparkles size={15} />{t(state.modules[editor.cell.id] ? 'wishboard.rebuild' : 'wishboard.generate')}</button></div>
        </form>}
        {pageEditor && <form onSubmit={async event => {
          event.preventDefault()
          const name = pageEditor.name.trim()
          if (!name || locked) return
          const id = pageEditor.id ?? crypto.randomUUID()
          const pages = pageEditor.id ? state.config.pages.map(page => page.id === id ? { ...page, name } : page) : [...state.config.pages, { id, name, cells: [] }]
          if (await save({ ...state.config, pages, active: id })) setPageEditor(null)
        }}><h2>{t(pageEditor.id ? 'wishboard.renamePage' : 'wishboard.addPage')}</h2><input autoFocus aria-label={t('wishboard.pageName')} value={pageEditor.name} maxLength={80} onChange={event => setPageEditor({ ...pageEditor, name: event.target.value })} placeholder={t('wishboard.pageName')} />
          <div className="wishboard-dialog-actions"><button className="wishboard-button is-primary" disabled={locked || !pageEditor.name.trim()}><Check size={14} />{t('wishboard.save')}</button></div></form>}
        {inspect && <><h2>{t('wishboard.connections')}</h2>{!currentModule ? <p>{t('wishboard.noModule')}</p> : <>
          <p className="wishboard-dialog-hint">{currentModule.name}</p>
          <h3>{t('wishboard.inputs')}</h3>
          {!Object.keys(currentModule.inputs).length && <p>{t('wishboard.none')}</p>}
          {Object.entries(currentModule.inputs).map(([name, port]) => {
            const connection = currentModule.connections.find(item => item.input === name)
            return <section className="wishboard-port" key={name}><strong>{name}</strong><p>{port.description}</p>
              <p>{connection ? `${state.modules[connection.sourceCellId]?.name ?? connection.sourceCellId} → ${name}` : t('wishboard.unconnected')}</p>
              {connection && <code>{Object.entries(connection.mapping).map(([to, from]) => `${from} → ${to}`).join(', ')}</code>}
            </section>
          })}
          <h3>{t('wishboard.outputs')}</h3>
          {!Object.keys(currentModule.outputs).length && <p>{t('wishboard.none')}</p>}
          {Object.entries(currentModule.outputs).map(([name, port]) => <section className="wishboard-port" key={name}><strong>{name} · {t('wishboard.rowCount', { count: currentModule.rows[name] ?? 0 })}</strong><p>{port.description}</p>
            {Object.entries(port.fields).map(([field, spec]) => <p key={field}><code>{field}</code> · {spec.description}</p>)}</section>)}
        </>}</>}
      </div>
    </div>}
    {deleteCell && <ConfirmDialog title={t('wishboard.remove')} message={t('wishboard.removeMessage')} danger onCancel={() => setDeleteCell(null)} onConfirm={() => {
      if (locked) return
      void updateCells(page.cells.filter(cell => cell.id !== deleteCell)).then(ok => { if (ok) setDeleteCell(null) })
    }} />}
    {deletePage && <ConfirmDialog title={t('wishboard.deletePage')} message={t('wishboard.deletePageMessage')} danger onCancel={() => setDeletePage(false)} onConfirm={() => {
      if (locked) return
      const pages = state.config.pages.filter(item => item.id !== page.id)
      void save({ ...state.config, pages, active: pages[0].id }).then(ok => { if (ok) setDeletePage(false) })
    }} />}
  </div>
}
