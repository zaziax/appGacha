import { describe, it, expect, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { validateEgg } from '../src/main/validate'
import { loadManifest } from '../src/main/eggs'
import { rpcJson } from '../src/shared/backend'
import { verificationIdentity } from '../src/main/generationEvidence'

const dirs: string[] = []
const manifest = { eggId: 'unit', name: 'Unit', version: '1.0.0', hostApiVersion: '1', permissions: [] }
function fixture(backend?: unknown, source?: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'appgacha-node-'))
  dirs.push(dir)
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ ...manifest, backend }))
  fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><main>Test</main>')
  if (source !== undefined) fs.writeFileSync(path.join(dir, 'backend.cjs'), source)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { force: true, recursive: true })
})

describe('portable backend', () => {
  const spec = { entry: 'backend.cjs' }
  it('keeps Web capsules compatible and reserves Node access for the declared backend', () => {
    const source = "exports.read = () => require('node:fs').existsSync('file')"
    const dir = fixture()
    expect(validateEgg(dir)).toEqual([])
    expect(loadManifest(dir).backend).toBeUndefined()
    fs.writeFileSync(path.join(dir, 'app.js'), source)
    expect(validateEgg(dir).some(issue => issue.file === 'app.js')).toBe(true)
    expect(validateEgg(fixture(undefined, source))).not.toEqual([])
    const desktop = fixture(spec, source)
    fs.writeFileSync(path.join(desktop, 'app.js'), "egg.backend.call('read', 'https://example.invalid/sample', true)")
    expect(validateEgg(desktop)).toEqual([])
    fs.writeFileSync(path.join(desktop, 'app.js'), "import 'https://example.invalid/code.js'")
    expect(validateEgg(desktop).length).toBeGreaterThan(0)
  })
  it.each([{ entry: '../helper.cjs' }, { entry: 'data/hack.js' }, { ...spec, autoApprove: true }, true, null])('rejects unsafe or ambiguous entries %j', backend => {
    const dir = fixture(backend, '')
    expect(validateEgg(dir).length).toBeGreaterThan(0)
    expect(() => loadManifest(dir)).toThrow()
  })
  it('rejects missing, invalid or unbundled code without executing even top-level statements', () => {
    for (const code of [undefined, 'exports.bad = {', "require('missing')", 'require(variable)', "import('node:fs')"]) {
      expect(validateEgg(fixture(spec, code)).length).toBeGreaterThan(0)
    }
    const dir = fixture(spec, "throw new Error('must never run')")
    expect(validateEgg(dir)).toEqual([])
    const before = verificationIdentity(dir, [])
    fs.writeFileSync(path.join(dir, 'backend.cjs'), 'exports.work = () => 42')
    expect(verificationIdentity(dir, [])).not.toEqual(before)
    fs.writeFileSync(path.join(dir, 'index.html'), '<script src="backend.cjs"></script>')
    expect(validateEgg(dir).some(issue => issue.file === 'index.html')).toBe(true)
  })
  it('limits the UTF-8 size of a serialized RPC', () => {
    expect(() => rpcJson('字'.repeat(400000))).toThrow()
    expect(() => rpcJson(1n)).toThrow()
    expect(rpcJson(undefined)).toBe('null')
  })
})
