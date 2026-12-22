import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { readSubmission } from '../src/agent/submission'
import { decodeSubmission } from '../src/shared/submission'

describe('standalone delivery directory', () => {
  let root: string
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'appgacha-submit-test-'))
    fs.writeFileSync(path.join(root, 'manifest.json'), '{"name":"音乐盒"}')
    fs.writeFileSync(path.join(root, 'index.html'), '<title>音乐盒</title>')
  })
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

  it('preserves relative paths, UTF-8 and binary bytes without requiring an AppGacha connection', () => {
    const data = Buffer.from([0, 1, 255, 192])
    fs.mkdirSync(path.join(root, 'samples'))
    fs.writeFileSync(path.join(root, 'samples/one.wav'), data)
    const { entries, manifest } = decodeSubmission(readSubmission(root))
    expect(manifest.name).toBe('音乐盒')
    expect(entries.get('samples/one.wav')).toEqual(data)
    expect([...entries.keys()]).toHaveLength(3)
  })

  it('refuses links, private directories and non-UTF8 source locally before transfer', () => {
    const file = path.join(root, 'entry.js')
    fs.linkSync(path.join(root, 'index.html'), file)
    expect(() => readSubmission(root)).toThrow(/unlinked/)
    fs.unlinkSync(file)
    fs.writeFileSync(file, Buffer.from([255]))
    expect(() => readSubmission(root)).toThrow()
    fs.unlinkSync(file)
    fs.mkdirSync(path.join(root, '.git'))
    expect(() => readSubmission(root)).toThrow(/private/)
  })

  it('catches missing entrypoints and file limits in a dry run', () => {
    fs.rmSync(path.join(root, 'index.html'))
    fs.writeFileSync(path.join(root, 'page.html'), '')
    expect(() => readSubmission(root)).toThrow(/index.html/)
    fs.writeFileSync(path.join(root, 'index.html'), Buffer.alloc(512001))
    expect(() => readSubmission(root)).toThrow(/limit/)
  })
})
