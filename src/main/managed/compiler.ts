import fs from 'node:fs/promises'
import { isBuiltin } from 'node:module'
import { posix } from 'node:path'
import type { Loader, Plugin } from 'esbuild-wasm'
import { exports as packageExports, imports as packageImports } from 'resolve.exports'
import { BACKEND_MAX_BYTES } from '../../shared/backend'
import { resolveGraph, type Pins, type Unit } from './registry'

const loaders = new Map<string, Loader>([
  ['.ts', 'ts'], ['.mts', 'ts'], ['.cts', 'ts'], ['.js', 'js'], ['.cjs', 'js'], ['.mjs', 'js'], ['.json', 'json']
])

/** Every resolved path lives in a package-local namespace. No default filesystem resolution. */
function projectModules(units: Map<string, Unit>, entry: string): Plugin {
  const namespace = 'capsule'
  const locate = (id: string, relative: string) => {
    const unit = units.get(id)!
    const file = posix.normalize(relative)
    if (file === '..' || file.startsWith('../') || file.startsWith('/') || /[\\:\0]/.test(file)) {
      throw new Error('Import outside package: ' + file)
    }
    for (const base of [file, posix.join(file, 'index')]) {
      for (const suffix of ['', ...loaders.keys()]) {
        if (unit.files.has(base + suffix)) return { namespace, path: id + ':' + base + suffix }
      }
    }
    throw new Error('Missing module in ' + id + ': ' + file)
  }

  return { name: 'capsule', setup(build) {
    build.onResolve({ filter: /.*/ }, args => {
      if (args.kind === 'entry-point') return locate('app', entry)
      const colon = args.importer.indexOf(':')
      const from = args.importer.slice(0, colon)
      const unit = units.get(from)!
      let spec = args.path
      const options = { require: args.kind === 'require-call' }
      if (spec.startsWith('#')) {
        const resolved = packageImports(unit.manifest, spec, options)?.[0]
        if (!resolved) throw new Error('Unsupported package import: ' + spec)
        if (resolved.startsWith('./')) return locate(from, resolved)
        spec = resolved
      }
      if (isBuiltin(spec)) return { external: true, path: spec }
      if (spec.startsWith('./') || spec.startsWith('../')) {
        return locate(from, posix.join(posix.dirname(args.importer.slice(colon + 1)), spec))
      }
      const name = spec.split('/').slice(0, spec.startsWith('@') ? 2 : 1).join('/')
      const id = name === unit.name && name ? from : unit.dependencies.get(name)
      if (!id) throw new Error('Undeclared dependency in ' + from + ': ' + spec)
      const pkg = units.get(id)!.manifest
      const subpath = spec.slice(name.length + 1)
      if (pkg.exports !== undefined) {
        const resolved = packageExports(pkg, spec, options)?.[0]
        if (!resolved) throw new Error('Missing package export: ' + spec)
        return locate(id, resolved)
      }
      const main = !options.require && typeof pkg.module === 'string' ? pkg.module : pkg.main
      return locate(id, subpath || (typeof main === 'string' ? main : 'index'))
    })
    build.onLoad({ filter: /.*/, namespace }, args => {
      const colon = args.path.indexOf(':')
      const file = args.path.slice(colon + 1)
      const loader = loaders.get(posix.extname(file))
      if (!loader) throw new Error('Unsupported source format: ' + file)
      return { contents: units.get(args.path.slice(0, colon))!.files.get(file)!, loader }
    })
  } }
}

export interface CompileInput {
  files: Record<string, string>
  entry: string
  pins: Pins
  cache: string
}

export async function compileProject(input: CompileInput) {
  const { units, pins } = await resolveGraph(input.files, input.pins, input.cache)
  // The browser build has no host filesystem. Run it once per disposable build process.
  Object.assign(globalThis, { self: { crypto, performance, TextEncoder, TextDecoder, WebAssembly, Uint8Array, Array, Date, Error, Object } })
  const esbuild: typeof import('esbuild-wasm') = require('esbuild-wasm/lib/browser')
  const bytes = await fs.readFile(require.resolve('esbuild-wasm/esbuild.wasm'))
  await esbuild.initialize({ wasmModule: await WebAssembly.compile(new Uint8Array(bytes)), worker: false })
  try {
    const result = await esbuild.build({
      entryPoints: [input.entry], platform: 'node', format: 'cjs', target: 'node24',
      charset: 'utf8', write: false, bundle: true, logLevel: 'silent',
      plugins: [projectModules(units, input.entry)],
      logOverride: { 'unsupported-require-call': 'error', 'unsupported-dynamic-import': 'error' },
    })
    const file = result.outputFiles[0]
    if (result.outputFiles.length !== 1 || file.contents.length > BACKEND_MAX_BYTES) throw new Error('Expected one backend up to 2 MiB')
    return { content: file.text, pins, packages: [...units.keys()].slice(1), warnings: result.warnings.map(w => w.text).slice(0, 10) }
  } finally { esbuild.stop() }
}
export type CompileOutput = Awaited<ReturnType<typeof compileProject>>
