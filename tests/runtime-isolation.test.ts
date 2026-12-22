import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createRuntimeFixture } from '../src/main/runtimeFixture'
import { registerTestEgg, removeEgg } from '../src/main/eggs'

const sources: string[] = []
afterEach(() => { for (const dir of sources.splice(0)) fs.rmSync(dir, { recursive: true, force: true }) })

describe('isolated runtime data fixture', () => {
  it('uses a new identity, preserves the source, and carries inactive WAL data', async () => {
    const source = fs.mkdtempSync(path.join(os.tmpdir(), 'appgacha-runtime-source-'))
    sources.push(source)
    fs.mkdirSync(path.join(source, 'data'))
    fs.writeFileSync(path.join(source, 'manifest.json'), JSON.stringify({ eggId: 'original-egg', name: 'Example', hostApiVersion: '1', permissions: [] }))
    fs.writeFileSync(path.join(source, 'index.html'), '<button>Original</button>')
    fs.writeFileSync(path.join(source, 'data/storage.json'), '{"count":0}')
    fs.writeFileSync(path.join(source, 'data/egg.db-wal'), 'committed wal fixture')
    fs.writeFileSync(path.join(source, 'data/egg.db-shm'), 'transient shm fixture')
    const fixture = createRuntimeFixture(source)
    try {
      const context = registerTestEgg(fixture.dir)
      expect(context.eggId).not.toBe('original-egg')
      expect(context.manifest.eggId).toBe('original-egg')
      removeEgg(context.eggId)
      expect(fs.readFileSync(path.join(fixture.dir, 'data/egg.db-wal'), 'utf8')).toBe('committed wal fixture')
      expect(fs.existsSync(path.join(fixture.dir, 'data/egg.db-shm'))).toBe(false)
      fs.writeFileSync(path.join(fixture.dir, 'data/storage.json'), '{"count":99}')
      expect(fs.readFileSync(path.join(source, 'data/storage.json'), 'utf8')).toBe('{"count":0}')
      expect(JSON.parse(fs.readFileSync(path.join(source, 'manifest.json'), 'utf8')).eggId).toBe('original-egg')
    } finally { await fixture.dispose() }
    expect(fs.existsSync(fixture.dir)).toBe(false)
  })

  it('excludes private files, real storage and checkpoints from an author experiment', async () => {
    const source = fs.mkdtempSync(path.join(os.tmpdir(), 'appgacha-author-test-'))
    sources.push(source)
    const files = ['data/state.json', 'backups/prior.js', 'checkpoint.json', '.last-check.png', 'ui/credentials.json', 'secrets.json']
    for (const file of [...files, 'ui/main.js']) {
      fs.mkdirSync(path.dirname(path.join(source, file)), { recursive: true })
      fs.writeFileSync(path.join(source, file), 'fixture')
    }
    expect(() => createRuntimeFixture(source, undefined, path.join(source, 'data'), true)).toThrow(/migration/)
    const experiment = createRuntimeFixture(source, undefined, undefined, true)
    try {
      for (const file of files) expect(fs.existsSync(path.join(experiment.dir, file))).toBe(false)
      expect(fs.readFileSync(path.join(experiment.dir, 'ui/main.js'), 'utf8')).toBe('fixture')
    } finally { await experiment.dispose() }
  })

  it('takes WAL from the closed original and keeps migration writes out of both original and draft', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'appgacha-migration-'))
    sources.push(root)
    const draft = path.join(root, 'draft')
    const data = path.join(root, 'live/data')
    fs.mkdirSync(path.join(draft, 'data'), { recursive: true })
    fs.mkdirSync(data, { recursive: true })
    fs.writeFileSync(path.join(draft, 'data/preview.txt'), 'preview only')
    fs.writeFileSync(path.join(data, 'db-wal'), 'live WAL')
    const fixture = createRuntimeFixture(draft, undefined, data)
    try {
      expect(fs.existsSync(path.join(fixture.dir, 'data/preview.txt'))).toBe(false)
      expect(fs.readFileSync(path.join(fixture.dir, 'data/db-wal'), 'utf8')).toBe('live WAL')
      fs.writeFileSync(path.join(fixture.dir, 'data/db-wal'), 'updated during migration')
      expect(fs.readFileSync(path.join(data, 'db-wal'), 'utf8')).toBe('live WAL')
      expect(fs.readdirSync(path.join(draft, 'data'))).toEqual(['preview.txt'])
    } finally { await fixture.dispose() }
  })
})
