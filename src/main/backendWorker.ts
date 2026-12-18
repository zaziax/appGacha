// Trusted application code with full OS rights. A separate process is for lifecycle
// and fault isolation. Neither compileFunction nor the require adapter is a sandbox.
import { compileFunction } from 'node:vm'
import { isBuiltin } from 'node:module'
import path from 'node:path'
import { rpcJson } from '../shared/backend'

const port = process.parentPort
let methods: Record<string, unknown> | undefined
let context: Readonly<{ dataDir: string; appDir: string; eggId: string }>
let startupError: Error | undefined
function loadBuiltin(id: string) {
  if (!isBuiltin(id)) throw new Error(`Missing dependency "${id}". Bundle it at build time.`)
  return require(id)
}
port.on('message', async ({ data }) => {
  if (data.type === 'start') {
    try {
      const mod = { exports: {} as Record<string, unknown> }
      context = Object.freeze(data.context)
      const filename = path.join(context.appDir, 'backend.cjs')
      // Execute the exact bytes approved by the user, never re-open a changed file.
      const run = compileFunction(data.source, ['exports', 'require', 'module', '__filename', '__dirname'], { filename })
      run.call(mod.exports, mod.exports, loadBuiltin, mod, filename, context.appDir)
      methods = mod.exports
    } catch (e) { startupError = new Error(String(e)) }
    return
  }
  const { id, method, input } = data
  try {
    if (startupError) throw startupError
    if (!methods || !Object.hasOwn(methods, method) || typeof methods[method] !== 'function') {
      throw new Error('Unknown backend method: ' + method)
    }
    const result = await methods[method](JSON.parse(input), context)
    port.postMessage({ id, json: rpcJson(result) })
  } catch (e) { port.postMessage({ id, error: String(e).slice(0, 2048) || 'Backend failed' }) }
})
