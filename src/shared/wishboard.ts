export const BOARD_COLUMNS = 12
export const BOARD_ROWS = 12
export const MIN_CELL_WIDTH = 3
export const MIN_CELL_HEIGHT = 3

export interface BoardRect { x: number; y: number; width: number; height: number }
export interface BoardCell extends BoardRect {
  id: string
  wish: string
}
export interface WishboardPage { id: string; name: string; cells: BoardCell[] }
export interface WishboardConfig {
  version: 1
  revision: number
  active: string
  pages: WishboardPage[]
}
export interface BoardViewRect extends BoardRect { cellId: string }
export type BoardBuildActivity = 'connecting' | 'reasoning' | 'receiving' | 'recovering' | 'repairing' | 'contracts' | 'testing' | 'installing' | 'ready' | 'failed' | 'cancelled'
export interface BoardBuildProgress {
  phase?: BoardBuild['phase']
  activity?: BoardBuildActivity
  attempt?: number
  receivedChars?: number
}
export interface BoardBuild {
  pageId: string
  cellId: string
  running: boolean
  phase: 'generating' | 'recovering' | 'checking' | 'ready' | 'failed' | 'cancelled'
  error?: string | { key: string; params?: Record<string, string | number> }
  startedAt?: number
  lastActivityAt?: number
  finishedAt?: number
  activity?: BoardBuildActivity
  attempt?: number
  receivedChars?: number
  activities?: { at: number; activity: BoardBuildActivity; attempt?: number }[]
}
export type BoardFieldType = 'string' | 'number' | 'boolean'
export interface BoardField { type: BoardFieldType; description: string }
export interface BoardPort { description: string; fields: Record<string, BoardField> }
export type BoardRow = Record<string, string | number | boolean>
export interface BoardConnection {
  input: string
  sourceCellId: string
  output: string
  mapping: Record<string, string>
}
export interface BoardModule {
  name: string
  inputs: Record<string, BoardPort>
  outputs: Record<string, BoardPort>
  connections: BoardConnection[]
  html: string
  css: string
  js: string
}
export interface BoardData {
  state: unknown
  outputs: Record<string, BoardRow[]>
  revision: number
}
export interface BoardModuleInfo extends Pick<BoardModule, 'name' | 'inputs' | 'outputs' | 'connections'> {
  version: number
  rows: Record<string, number>
}
export interface WishboardState {
  config: WishboardConfig
  modules: Record<string, BoardModuleInfo>
  build: BoardBuild | null
  runtime: Record<string, { ready: boolean; error: string }>
}

export function cellsOverlap(a: BoardRect, b: BoardRect): boolean {
  return a.x < b.x + b.width && a.x + a.width > b.x &&
    a.y < b.y + b.height && a.y + a.height > b.y
}

export function validBoardRect(rect: BoardRect): boolean {
  return [rect.x, rect.y, rect.width, rect.height].every(Number.isInteger) &&
    rect.x >= 0 && rect.y >= 0 && rect.width >= MIN_CELL_WIDTH && rect.height >= MIN_CELL_HEIGHT &&
    rect.x + rect.width <= BOARD_COLUMNS && rect.y + rect.height <= BOARD_ROWS
}

export function canPlaceCell(rect: BoardRect, cells: BoardCell[], except?: string): boolean {
  return validBoardRect(rect) && !cells.some(cell => cell.id !== except && cellsOverlap(rect, cell))
}

export function findBoardSpace(cells: BoardCell[]): BoardRect | null {
  for (let y = 0; y <= BOARD_ROWS - MIN_CELL_HEIGHT; y++) {
    for (let x = 0; x <= BOARD_COLUMNS - MIN_CELL_WIDTH; x++) {
      const rect = { x, y, width: MIN_CELL_WIDTH, height: MIN_CELL_HEIGHT }
      if (canPlaceCell(rect, cells)) return rect
    }
  }
  return null
}

/** Validate persisted data and IPC together, without silently moving or dropping cells. */
export function validateWishboard(value: unknown): asserts value is WishboardConfig {
  const cfg = value as WishboardConfig | null
  if (!cfg || cfg.version !== 1 || !Number.isSafeInteger(cfg.revision) || cfg.revision < 0 ||
    !Array.isArray(cfg.pages) || !cfg.pages.length || cfg.pages.length > 30) throw new Error('wishboard.invalid')
  const ids = new Set<string>()
  const checkId = (id: string) => {
    if (typeof id !== 'string' || !/^[a-zA-Z0-9-]{1,80}$/.test(id) || ids.has(id)) throw new Error('wishboard.invalid')
    ids.add(id)
  }
  for (const page of cfg.pages) {
    if (!page || typeof page.name !== 'string' || !page.name.trim() || page.name.length > 80 ||
      !Array.isArray(page.cells) || page.cells.length > 16) throw new Error('wishboard.invalid')
    checkId(page.id)
    for (const cell of page.cells) {
      if (!cell || typeof cell.wish !== 'string' || cell.wish.length > 6000 ||
        !canPlaceCell(cell, page.cells.filter(other => other !== cell))) throw new Error('wishboard.invalid')
      checkId(cell.id)
    }
  }
  if (!cfg.pages.some(page => page.id === cfg.active)) throw new Error('wishboard.invalid')
}
