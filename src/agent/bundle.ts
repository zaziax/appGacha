import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import { isBuiltin } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import type { Metafile } from 'esbuild-wasm'
import { BACKEND_MAX_BYTES } from '../shared/backend'

/** Use the embedded runtime directly. esbuild-wasm's JS API searches PATH for "node". */
export async function bundleBackend(entry: string) {
  const work = await fs.mkdtemp(path.join(os.tmpdir(), 'appgacha-bundle-'))
  const output = path.join(work, 'backend.cjs')
  const meta = path.join(work, 'meta.json')
  try {
    const { stderr } = await promisify(execFile)(process.execPath, [
      require.resolve('esbuild-wasm/bin/esbuild'), path.resolve(entry), '--bundle', '--platform=node',
      '--format=cjs', '--target=node24', '--charset=utf8', '--log-level=warning',
      '--log-override:unsupported-require-call=error', '--log-override:unsupported-dynamic-import=error',
      '--outfile=' + output, '--metafile=' + meta,
    ], { timeout: 60_000, windowsHide: true })
    const metafile = JSON.parse(await fs.readFile(meta, 'utf8')) as Metafile
    if (Object.keys(metafile.outputs).length !== 1) throw new Error('Backend must produce one self-contained CommonJS file')
    for (const item of Object.values(metafile.outputs)) {
      for (const dep of item.imports) {
        if (dep.external && !isBuiltin(dep.path)) throw new Error('Unbundled backend dependency: ' + dep.path)
      }
    }
    const bytes = (await fs.stat(output)).size
    if (bytes > BACKEND_MAX_BYTES) throw new Error('Bundled backend exceeds 2 MiB')
    return { content: await fs.readFile(output, 'utf8'), bytes, inputs: Object.keys(metafile.inputs), warnings: stderr.trim() }
  } finally {
    await fs.rm(work, { recursive: true, force: true })
  }
}
