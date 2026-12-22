// Loaded only by the isolated Wishboard harness, never by the shelf preload.
import { contextBridge, ipcRenderer } from 'electron'

interface BridgeResult {
  ok: boolean
  value?: unknown
  error?: string
}

async function invoke(channel: string, ...args: unknown[]): Promise<unknown> {
  const res = (await ipcRenderer.invoke(channel, ...args)) as BridgeResult
  if (!res.ok) throw new Error(res.error ?? 'shelf bridge error')
  return res.value
}

function subscribe<T>(channel: string, callback: (payload: T) => void): () => void {
  const listener = (_event: Electron.IpcRendererEvent, payload: T) => callback(payload)
  ipcRenderer.on(channel, listener)
  return () => ipcRenderer.removeListener(channel, listener)
}

contextBridge.exposeInMainWorld('wishboard', {
  get: () => invoke('wishboard:get'),
  configure: (value: unknown) => invoke('wishboard:configure', value),
  activate: (pageId: string) => invoke('wishboard:activate', pageId),
  generate: (pageId: string, cellId: string, wish: string, lang: string) => invoke('wishboard:generate', pageId, cellId, wish, lang),
  cancel: () => invoke('wishboard:cancel'),
  views: (rects: unknown[], visible: boolean, lang: string) => invoke('wishboard:views', rects, visible, lang),
  reload: (cellId: string) => invoke('wishboard:reload', cellId),
  onChanged: (callback: (value: unknown) => void) => subscribe('wishboard:changed', callback),
  onProgress: (callback: (value: unknown) => void) => subscribe('wishboard:progress', callback),
})
