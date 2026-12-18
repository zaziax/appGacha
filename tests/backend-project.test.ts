import { afterEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { gzipSync } from 'node:zlib'
import { pack } from 'tar-stream'
import { prepareBackend, checkManagedOutput } from '../src/main/managed/project'
import { resolveGraph } from '../src/main/managed/registry'
import { packGacha, unpackGacha } from '../src/main/gachaPkg'
import { WorkspaceTools } from '../src/main/fcWorkspaceTools'

const roots: string[] = []
function temporary() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'appgacha-graph-'))
  roots.push(root)
  return root
}
afterEach(() => {
  for (const dir of roots.splice(0)) fs.rmSync(dir, { force: true, recursive: true })
})

async function tarball(name: string, dependencies: Record<string, string> = {}, entry = 'package/index.js') {
  const archive = pack()
  archive.entry({ name: 'package/package.json' }, JSON.stringify({
    name, version: '1.0.0', dependencies, scripts: { install: 'must never run' }
  }))
  archive.entry({ name: entry }, 'throw new Error("must never execute")')
  archive.finalize()
  const bytes: Buffer[] = []
  for await (const chunk of archive) {
    if (!Buffer.isBuffer(chunk)) throw new Error('Not binary tar data')
    bytes.push(chunk)
  }
  return gzipSync(Buffer.concat(bytes))
}
function metadata(data: Buffer) {
  const dist = {
    integrity: 'sha512-' + createHash('sha512').update(data).digest('base64'),
    tarball: 'https://invalid.example/forbidden'
  }
  return Buffer.from(JSON.stringify({ versions: { '1.0.0': { dist } } }))
}
const project = (dependencies: Record<string, string>) => ({
  'package.json': JSON.stringify({ dependencies }), 'index.ts': 'export const count=()=>1'
})

describe('restricted npm resolver', () => {
  it('pins the full graph and uses only verified cache entries offline', async () => {
    const root = temporary()
    const first = await tarball('one', { '@scope/two': '^1.0.0' })
    const second = await tarball('@scope/two', { one: '1.0.0' })
    const requests = new Map([
      ['one', metadata(first)], ['one/-/one-1.0.0.tgz', first],
      ['@scope%2ftwo', metadata(second)], ['@scope/two/-/two-1.0.0.tgz', second]
    ])
    const download = vi.fn(async (url: string) => {
      expect(url).toMatch(/^https:\/\/registry\.npmjs\.org\//)
      const value = requests.get(url.slice('https://registry.npmjs.org/'.length))
      if (!value) throw new Error('unexpected URL')
      return value
    })
    const source = project({ one: '1.0.0' })
    const { units, pins } = await resolveGraph(source, {}, root, download)
    expect(units.size).toBe(3)
    expect(pins['@scope/two@^1.0.0'].version).toBe('1.0.0')
    expect(download).toHaveBeenCalledTimes(4)
    const offline = vi.fn(async (): Promise<Buffer> => { throw new Error('offline') })
    expect((await resolveGraph(source, pins, root, offline)).pins).toEqual(pins)
    expect(offline).not.toHaveBeenCalled()
    fs.writeFileSync(path.join(root, fs.readdirSync(root)[0]), 'corrupt')
    await expect(resolveGraph(source, pins, root, offline)).rejects.toThrow('offline')
    await expect(resolveGraph(source, pins, root, async () => Buffer.from('tampered'))).rejects.toThrow('integrity')
  })
  it.each(['file:../pkg', 'git+https://invalid.example/project', 'latest', '^1.0.0', 'npm:pkg@1.0.0'])('rejects unsupported direct selector %s', async version => {
    const get = vi.fn()
    await expect(resolveGraph(project({ one: version }), {}, temporary(), get)).rejects.toThrow('exact')
    expect(get).not.toHaveBeenCalled()
  })
  it('does not follow transitive URLs or extract escaping files', async () => {
    for (const [tar, error] of [
      [await tarball('one', { other: 'https://invalid.example' }), 'semver'],
      [await tarball('one', {}, 'package/../../unexpected'), 'archive entry'],
      [await tarball('one', {}, 'package/binding.node'), 'Native'],
    ] as const) {
      const get = vi.fn(async (url: string) => url.endsWith('tgz') ? tar : metadata(tar))
      await expect(resolveGraph(project({ one: '1.0.0' }), {}, temporary(), get)).rejects.toThrow(error)
      expect(get).toHaveBeenCalledTimes(2)
    }
  })
})

describe('managed authoring workspace', () => {
  function createProject() {
    const root = temporary(), dir = path.join(root, 'app')
    fs.mkdirSync(dir)
    const tools = new WorkspaceTools(dir)
    tools.write('manifest.json', JSON.stringify({ eggId: 'unit', backend: { entry: 'backend.cjs' } }))
    tools.write('backend-src/index.ts', 'export const test = () => 1')
    const signal = new AbortController().signal
    const compile = vi.fn(async () => ({ content: 'exports.test=()=>1', pins: {}, packages: [], warnings: [] }))
    return { root, dir, tools, signal, compile }
  }

  it('reuses matching artifacts and keeps authoring files out of shared packages', async () => {
    const { root, dir, tools, signal, compile } = createProject()
    expect(() => checkManagedOutput(dir)).toThrow('changed')
    await prepareBackend(dir, signal, compile, root)
    expect((await prepareBackend(dir, signal, compile, root))?.reused).toBe(true)
    expect(compile).toHaveBeenCalledTimes(1)
    expect(() => tools.write('backend.cjs', 'bad')).toThrow('Generated')
    expect(() => tools.write('backend-src/appgacha.lock.json', '{}')).toThrow('Generated')
    for (const includeData of [false, true]) {
      const zip = path.join(root, 'copy' + includeData + '.gacha')
      const dest = path.join(root, 'copy' + includeData)
      await packGacha(dir, zip, { includeData })
      await unpackGacha(zip, dest)
      expect(fs.existsSync(path.join(dest, 'backend-src/index.ts'))).toBe(includeData)
      expect(fs.existsSync(path.join(dest, 'backend-src/appgacha.lock.json'))).toBe(includeData)
      expect(fs.readFileSync(path.join(dest, 'backend.cjs'), 'utf8')).toEqual('exports.test=()=>1')
      expect(() => checkManagedOutput(dest)).not.toThrow()
    }
  })

  it('drops stale or cancelled output without destroying earlier code', async () => {
    const { root, dir, tools, signal, compile } = createProject()
    await prepareBackend(dir, signal, compile, root)
    tools.write('backend-src/index.ts', 'export const test = () => 2')
    const stale = prepareBackend(dir, signal, compile, root)
    tools.write('backend-src/index.ts', 'export const test = () => 3')
    await expect(stale).rejects.toThrow('changed during build')
    const cancel = new AbortController()
    const pending = prepareBackend(dir, cancel.signal, compile, root)
    cancel.abort()
    await expect(pending).rejects.toThrow()
    expect(fs.readFileSync(path.join(dir, 'backend.cjs'), 'utf8')).toBe('exports.test=()=>1')
    expect(() => checkManagedOutput(dir)).toThrow('changed')
  })
})
