import type { WishboardConfig, WishboardState, BoardViewRect, BoardBuild } from '../../shared/wishboard'

interface BoardBridge {
  get(): Promise<WishboardState>
  configure(config: WishboardConfig): Promise<WishboardState>
  activate(pageId: string): Promise<WishboardState>
  generate(pageId: string, cellId: string, wish: string, lang: string): Promise<WishboardState>
  cancel(): Promise<void>
  views(rects: BoardViewRect[], visible: boolean, lang: string): Promise<void>
  reload(cellId: string): Promise<void>
  onChanged(callback: (state: WishboardState) => void): () => void
  onProgress(callback: (build: BoardBuild) => void): () => void
}

declare global {
  interface Window { wishboard: BoardBridge }
}

export const board = window.wishboard
