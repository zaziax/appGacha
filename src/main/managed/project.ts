import { fork } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { BACKEND_ENTRY, BACKEND_MAX_BYTES, BACKEND_SOURCE, BACKEND_LOCK, isBackendSpec } from '../../shared/backend'
import { resolveWorkspacePath } from '../fcWorkspaceTools'
import type { CompileInput, CompileOutput } from './compiler'
import type { Pins } from './registry'

interface Lock {
  schema: 1
  source: string
  artifact: string
  packages: string[]
  pins: Pins
}

const hash = (value: string) => createHash('sha256').update(value).digest('hex')
function snapshot(dir: string) {
  if (!fs.existsSync(path.join(dir, BACKEND_SOURCE))) return
  const root = resolveWorkspacePath(dir, BACKEND_SOURCE)
  const read = (file: string, limit: number) => {
    const target = resolveWorkspacePath(dir, file)
    const stat = fs.lstatSync(target)
    if (!stat.isFile() || stat.size > limit) throw new Error('Invalid source or file too large: ' + file)
    return fs.readFileSync(target, 'utf8')
  }
  const manifest = JSON.parse(read('manifest.json', 512000))
  if (!isBackendSpec(manifest?.backend)) throw new Error('Declare backend: {"entry":"backend.cjs"} in manifest.json')
  const files: Record<string, string> = Object.create(null)
  let bytes = 0, entries = 0
  function visit(folder: string, prefix: string) {
    for (const name of fs.readdirSync(folder).sort()) {
      const relative = prefix + name
      const key = BACKEND_SOURCE + '/' + relative
      if (key === BACKEND_LOCK) continue
      if (++entries > 128 || relative.length > 240) throw new Error('Backend project exceeds 128 entries or 240-character paths')
      const file = resolveWorkspacePath(dir, key)
      if (fs.lstatSync(file).isDirectory()) { visit(file, relative + '/'); continue }
      if (!/\.(?:[mc]?[jt]s|json)$/.test(name)) throw new Error('Expected JS, TS or JSON in ' + key)
      files[relative] = read(key, 512000)
      bytes += Buffer.byteLength(files[relative])
      if (bytes > BACKEND_MAX_BYTES) throw new Error('Backend sources exceed 2 MiB')
    }
  }
  visit(root, '')
  const entry = ['index.ts', 'index.js'].filter(file => Object.hasOwn(files, file))
  if (entry.length !== 1) throw new Error('Provide exactly one backend-src/index.ts or backend-src/index.js')
  const source = hash(JSON.stringify(files))
  const outputFile = resolveWorkspacePath(dir, BACKEND_ENTRY)
  const lockFile = resolveWorkspacePath(dir, BACKEND_LOCK)
  const previous = fs.existsSync(outputFile) ? read(BACKEND_ENTRY, BACKEND_MAX_BYTES) : undefined
  const raw = fs.existsSync(lockFile) ? read(BACKEND_LOCK, 512000) : undefined
  const lock: Lock | undefined = raw === undefined ? undefined : JSON.parse(raw)
  if (raw !== undefined && (!lock || lock.schema !== 1 || !lock.pins || typeof lock.pins !== 'object' ||
      !Array.isArray(lock.packages) || lock.packages.some(id => typeof id !== 'string'))) throw new Error('Invalid AppGacha lockfile')
  const current = lock && lock.source === source && previous !== undefined && lock.artifact === hash(previous)
  return { files, source, entry: entry[0], lock, current, previous, raw, outputFile, lockFile }
}

export function checkManagedOutput(dir: string) {
  const project = snapshot(dir)
  if (project && !project.current) throw new Error('Backend sources changed. Run a build check before installing.')
}

function runCompiler(input: CompileInput, signal: AbortSignal): Promise<CompileOutput> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    // No agent code, credentials, project directory or arbitrary filesystem paths are passed to the worker.
    const child = fork(path.join(__dirname, 'worker.js'), [], {
      env: {
        ELECTRON_RUN_AS_NODE: '1',
        NODE_PATH: path.dirname(path.dirname(require.resolve('esbuild-wasm/package.json'))),
        ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {})
      },
      execArgv: ['--max-old-space-size=384'], stdio: ['ignore', 'ignore', 'ignore', 'ipc']
    })
    const onAbort = () => finish(new Error('Backend build cancelled'))
    const timer = setTimeout(() => finish(new Error('Backend build exceeded 90s')), 90_000)
    let done = false
    function finish(error?: Error, output?: CompileOutput) {
      if (done) return
      done = true
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      if (child.exitCode === null) child.kill()
      if (error || !output) reject(error ?? new Error('Backend compiler returned no output'))
      else resolve(output)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    child.once('error', error => finish(error))
    child.once('close', () => finish(new Error('Backend compiler exited unexpectedly')))
    child.once('message', (message: { error?: string; result?: CompileOutput }) => finish(
      message.error ? new Error(message.error) : undefined, message.result
    ))
    child.send(input, error => { if (error) finish(error) })
  })
}

function replace(file: string, text: string) {
  const temp = path.join(path.dirname(file), '.build-' + randomUUID() + '.tmp')
  try {
    fs.writeFileSync(temp, text, { flag: 'wx', mode: 0o600 })
    fs.renameSync(temp, file)
  } finally { fs.rmSync(temp, { force: true }) }
}

/** Only trusted authoring actions invoke this. Import, preview, startup and final verification never resolve packages. */
export async function prepareBackend(dir: string, signal: AbortSignal, compile = runCompiler, cache?: string) {
  signal.throwIfAborted()
  const project = snapshot(dir)
  if (!project) return
  const { source, entry, files, lock, previous, outputFile, lockFile } = project
  if (project.current && lock) return { reused: true, packages: lock.packages, sha256: lock.artifact }
  const output = await compile({
    files, entry, pins: lock?.pins ?? {},
    cache: cache ?? path.join((require('electron') as typeof import('electron')).app.getPath('userData'), 'npm-cache')
  }, signal)
  signal.throwIfAborted()
  const latest = snapshot(dir)
  if (!latest || latest.source !== source || latest.raw !== project.raw || latest.previous !== previous) {
    throw new Error('Backend changed during build. Check the latest source again.')
  }
  const artifact = hash(output.content)
  const record: Lock = { schema: 1, source, artifact, packages: output.packages, pins: output.pins }
  replace(outputFile, output.content)
  try { replace(lockFile, JSON.stringify(record, null, 2)) }
  catch (error) {
    if (previous === undefined) fs.rmSync(outputFile, { force: true })
    else replace(outputFile, previous)
    throw error
  }
  return { reused: false, packages: output.packages, sha256: artifact, warnings: output.warnings }
}
