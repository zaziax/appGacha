import { BrowserWindow } from 'electron'
import { getLang } from './i18n'

/** Owner-controlled, scriptless permission surface. No HTML, preload or IPC from the capsule. */
export function requestBackendTrust(parent: BrowserWindow, name: string, digest: string, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted || parent.isDestroyed()) return Promise.resolve(false)
  const zh = getLang() === 'zh'
  const label = String(name).replace(/[\p{C}\p{Z}]/gu, ' ').slice(0, 80)
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  const win = new BrowserWindow({
    parent, modal: true, show: false, title: 'AppGacha · Node.js', autoHideMenuBar: true,
    width: 480, height: 388, useContentSize: true, resizable: false, minimizable: false,
    maximizable: false, fullscreenable: false, backgroundColor: '#f5ede3',
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, devTools: false },
  })
  const html = `<!doctype html><html lang="${zh ? 'zh' : 'en'}"><head>
    <meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
    <style>
      *{box-sizing:border-box}body{margin:0;padding:24px;color:#553b30;background:#f5ede3;font:14px/1.5 system-ui,sans-serif;display:flex;flex-direction:column;height:100vh}
      header{font-size:12px;font-weight:800;letter-spacing:.05em;color:#93502e}h1{font-size:20px;line-height:1.28;margin:10px 0}
      section{background:#fffaf4;border:1px solid #dfcfc1;border-radius:12px;padding:10px 14px}b{display:block;text-overflow:ellipsis;white-space:nowrap;overflow:hidden}
      code{font-size:12px;color:#78594d;user-select:text}p{margin:12px 0;overflow:auto}
      footer{margin-top:auto;display:flex;justify-content:flex-end;gap:12px}
      a{font-weight:700;text-decoration:none;color:inherit;border:2px solid #624133;border-radius:12px;padding:8px 16px}
      a:focus-visible{outline:3px solid #bb7849;outline-offset:3px}#deny{background:#624133;color:white}
    </style></head><body>
    <header>AppGacha &nbsp; / &nbsp; Node.js</header>
    <h1>${zh ? '允许此应用以你的账户权限运行代码吗？' : 'Run code with your full user permissions?'}</h1>
    <section><b>${label}</b><code>backend.cjs · SHA-256 ${digest}…</code></section>
    <p>${zh ? '此后台可以读写本机文件、联网和运行其他程序，不受扭蛋权限列表限制。仅在信任来源和代码时允许。关闭此应用的所有窗口和空间视图后授权失效。'
      : 'This backend can read and change files, access the internet and run other programs outside capsule permissions. Only allow code you trust. Approval ends when all windows and Space views of this app close.'}</p>
    <footer><a id="deny" autofocus href="https://decision.invalid/deny">${zh ? '拒绝' : 'Deny'}</a>
      <a id="allow" href="https://decision.invalid/allow">${zh ? '本次允许' : 'Allow this session'}</a></footer>
    </body></html>`
  return new Promise(resolve => {
    const deny = () => { if (!win.isDestroyed()) win.destroy() }
    signal.addEventListener('abort', deny, { once: true })
    win.once('closed', () => { signal.removeEventListener('abort', deny); resolve(false) })
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    win.webContents.on('will-navigate', event => {
      event.preventDefault()
      resolve(!signal.aborted && event.url === 'https://decision.invalid/allow')
      deny()
    })
    win.webContents.on('before-input-event', (_event, input) => {
      if (input.type === 'keyDown' && input.key === 'Escape') deny()
    })
    win.once('ready-to-show', () => { if (!win.isDestroyed()) win.show() })
    void win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html)).catch(deny)
  })
}
