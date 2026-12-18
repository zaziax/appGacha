import { contextBridge, ipcRenderer } from 'electron'

async function invoke(channel: string, ...args: unknown[]): Promise<unknown> {
  const response = await ipcRenderer.invoke('board-module:' + channel, ...args)
  if (!response.ok) throw new Error(response.error)
  return response.value
}
contextBridge.exposeInMainWorld('board', {
  snapshot: () => invoke('snapshot'),
  commit: (revision: number, value: unknown) => invoke('commit', revision, value),
  ready: () => invoke('ready'),
  onInputs: (callback: (inputs: unknown) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, inputs: unknown) => callback(inputs)
    ipcRenderer.on('board-module:inputs', listener)
    return () => ipcRenderer.removeListener('board-module:inputs', listener)
  },
})
window.addEventListener('error', event => { void invoke('error', event.message).catch(() => {}) })
window.addEventListener('unhandledrejection', event => { void invoke('error', String(event.reason)).catch(() => {}) })
