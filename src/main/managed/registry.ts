import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { gunzipSync } from 'node:zlib'
import { extract } from 'tar-stream'
import { maxSatisfying, satisfies, valid, validRange } from 'semver'

/** Restricted npm subset. No npm configuration, lifecycle hooks, git, local paths or native addons. */
export type Pins = Record<string, { version: string; integrity: string }>
export interface Unit {
  name: string
  manifest: Record<string, unknown>
  files: Map<string, string>
  dependencies: Map<string, string>
}

const MiB = 1024 * 1024
const pkgName = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/
const sri = /^sha512-[A-Za-z0-9+/]{86}==$/
const registry = 'https://registry.npmjs.org/'
const integrity = (data: Buffer) => 'sha512-' + createHash('sha512').update(data).digest('base64')

async function download(url: string, limit: number): Promise<Buffer> {
  const response = await fetch(url, {
    redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(20_000),
    headers: { Accept: url.endsWith('.tgz') ? 'application/octet-stream' : 'application/vnd.npm.install-v1+json' }
  })
  if (!response.ok || !response.body) throw new Error('npm registry returned HTTP ' + response.status)
  const parts: Uint8Array[] = []
  for await (const bytes of response.body as unknown as AsyncIterable<Uint8Array>) {
    limit -= bytes.byteLength
    if (limit < 0) throw new Error('npm response exceeds size limit')
    parts.push(bytes)
  }
  return Buffer.concat(parts)
}

function dependencies(raw: unknown, direct: boolean): [string, string][] {
  if (raw === undefined) return []
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Expected a dependencies object')
  const entries = Object.entries(raw).sort(([a], [b]) => a.localeCompare(b))
  if (entries.length > 64) throw new Error('Too many npm dependencies')
  for (const [name, range] of entries) {
    if (name.length > 214 || !pkgName.test(name)) throw new Error('Invalid npm package name: ' + name)
    if (typeof range !== 'string' || !range || range.length > 160 ||
        (direct ? valid(range) !== range : !validRange(range))) {
      throw new Error('Use ' + (direct ? 'an exact npm version' : 'a semver range') + ' for ' + name)
    }
  }
  return entries
}

// An archive is data only. It never becomes a host directory or a Node module search path.
async function unpack(bytes: Buffer, quota: { remaining: number; files: number }) {
  if (quota.remaining <= 0) throw new Error('Dependency graph too large')
  const raw = gunzipSync(bytes, { maxOutputLength: Math.min(quota.remaining, 16 * MiB) })
  quota.remaining -= raw.length
  const archive = extract()
  const files = new Map<string, string>()
  archive.end(raw)
  for await (const item of archive) {
    const { name, type } = item.header
    if (++quota.files > 8000) throw new Error('Too many npm archive entries')
    if (type === 'directory') { item.resume(); continue }
    const relative = name.slice('package/'.length)
    if (type !== 'file' || !name.startsWith('package/') || relative.length > 512 ||
        relative.includes('\\') || relative.includes('\0') || relative.includes(':') ||
        relative.split('/').some(p => !p || p === '.' || p === '..' || p === 'node_modules')) {
      throw new Error('Unsupported npm archive entry: ' + name.slice(0, 120))
    }
    if (/\.node$/i.test(relative)) throw new Error('Native Node addons are unsupported')
    if (files.has(relative)) throw new Error('Duplicate npm file: ' + relative)
    const chunks: Buffer[] = []
    for await (const chunk of item) {
      if (!Buffer.isBuffer(chunk)) throw new Error('Invalid archive data')
      chunks.push(chunk)
    }
    files.set(relative, Buffer.concat(chunks).toString('utf8'))
  }
  return files
}

export async function resolveGraph(source: Record<string, string>, previous: Pins, cache: string, get = download) {
  const manifest = JSON.parse(source['package.json'] ?? '{}')
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest) ||
      Object.keys(manifest).some(k => k !== 'dependencies')) throw new Error('backend-src/package.json supports only dependencies')
  const root: Unit = { name: '', manifest, files: new Map(Object.entries(source)), dependencies: new Map() }
  const units = new Map<string, Unit>([['app', root]])
  const pins: Pins = Object.create(null)
  const quota = { remaining: 48 * MiB, files: 0 }
  const versions = new Map<string, Record<string, {dist?: {integrity?: string}}>>()
  let requests = 0

  async function pin(name: string, range: string) {
    const key = name + '@' + range
    const saved = pins[key] ?? previous[key]
    if (saved !== undefined) {
      if (!saved || typeof saved.version !== 'string' || valid(saved.version) !== saved.version ||
          !satisfies(saved.version, range) || typeof saved.integrity !== 'string' || !sri.test(saved.integrity)) {
        throw new Error('Invalid lock entry for ' + key)
      }
      return pins[key] = { version: saved.version, integrity: saved.integrity }
    }
    let available = versions.get(name)
    if (!available) {
      const encoded = name.replace('/', '%2f')
      const meta = JSON.parse((await get(registry + encoded, 8 * MiB)).toString('utf8'))
      if (!meta?.versions || typeof meta.versions !== 'object') throw new Error('Missing npm metadata: ' + name)
      available = meta.versions as NonNullable<typeof available>
      versions.set(name, available)
    }
    const version = maxSatisfying(Object.keys(available), range)
    if (!version || valid(version) !== version) throw new Error('No matching npm version for ' + key)
    const digest = available[version].dist?.integrity
    if (!digest || !sri.test(digest)) throw new Error('Missing SHA-512 integrity for ' + key)
    return pins[key] = { version, integrity: digest }
  }

  // Breadth-first traversal keeps cycles bounded. Archive locations are derived exclusively
  // from validated registry identifiers. Ignore dist.tarball URLs and all lockfile URLs.
  for (const unit of units.values()) {
    for (const [name, range] of dependencies(unit.manifest.dependencies, unit === root)) {
      if (++requests > 256) throw new Error('Too many dependency edges')
      const locked = await pin(name, range)
      const id = name + '@' + locked.version
      unit.dependencies.set(name, id)
      if (units.has(id)) continue
      if (units.size > 48) throw new Error('Maximum 48 npm packages per build')
      const hash = Buffer.from(locked.integrity.slice(7), 'base64').toString('hex')
      const target = path.join(cache, hash + '.tgz')
      let bytes: Buffer | undefined
      const stat = await fs.lstat(target).catch(() => undefined)
      if (stat?.isFile() && stat.size <= 5 * MiB) {
        const candidate = await fs.readFile(target)
        if (integrity(candidate) === locked.integrity) bytes = candidate
      }
      if (!bytes) {
        const url = registry + name + '/-/' + name.split('/').pop() + '-' + locked.version + '.tgz'
        bytes = await get(url, 5 * MiB)
        if (integrity(bytes) !== locked.integrity) throw new Error('npm integrity mismatch: ' + id)
        await fs.mkdir(cache, { recursive: true, mode: 0o700 })
        const temp = path.join(cache, randomUUID() + '.tmp')
        try {
          await fs.writeFile(temp, bytes, { flag: 'wx', mode: 0o600 })
          await fs.rename(temp, target)
        } finally { await fs.rm(temp, { force: true }) }
      }
      const files = await unpack(bytes, quota)
      const pkg = JSON.parse(files.get('package.json') ?? '{}')
      if (pkg.name !== name || pkg.version !== locked.version) throw new Error('npm package identity mismatch: ' + id)
      units.set(id, { name, manifest: pkg, files, dependencies: new Map() })
    }
  }
  return { units, pins }
}
