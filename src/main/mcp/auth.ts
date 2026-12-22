import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'

interface Connection { id: string; name: string; hash: string; createdAt: string; cli?: boolean; maintenance?: { eggId: string; revision: string }[] }
interface Config { enabled: boolean; connections: Connection[] }
export class McpAuth {
  private config: Config = { enabled: false, connections: [] }
  constructor(private file: string) {
    try {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8')) as Config
      if (typeof saved.enabled !== 'boolean' || !Array.isArray(saved.connections) || saved.connections.length > 8 ||
        saved.connections.some(c => !/^[a-f0-9]{64}$/.test(c.hash) || typeof c.id !== 'string' || typeof c.name !== 'string' ||
          (c.maintenance !== undefined && (!Array.isArray(c.maintenance) || c.maintenance.some(g => typeof g.eggId !== 'string' || !/^[a-f0-9]{64}$/.test(g.revision)))))) throw new Error('Invalid config')
      this.config = saved
    } catch { /* Missing/corrupt authorization is disabled, never auto-approved. */ }
  }
  get enabled() { return this.config.enabled }
  list() {
    return this.config.connections.map(({ hash: _hash, maintenance, ...info }) => ({
      ...info, appIds: maintenance?.map(g => g.eggId) ?? [],
    }))
  }
  grantRevision(owner: string, eggId: string) {
    return this.enabled ? this.config.connections.find(c => c.id === owner)?.maintenance?.find(g => g.eggId === eggId)?.revision : undefined
  }
  /** Shelf authorization or advancing a previously authorized, committed update. Never an MCP tool. */
  setMaintenance(owner: string, eggId: string, revision?: string) {
    const connection = this.config.connections.find(c => c.id === owner)
    if (!connection || (revision && !this.enabled)) throw new Error('Connection unavailable')
    const previous = connection.maintenance
    const next = (previous ?? []).filter(g => g.eggId !== eggId)
    if (revision) next.push({ eggId, revision })
    connection.maintenance = next
    try { this.save() } catch (error) { connection.maintenance = previous; throw error }
  }
  has(id: string) { return this.enabled && this.config.connections.some(c => c.id === id) }
  setEnabled(enabled: boolean) { this.config.enabled = enabled; this.save() }
  create(name: string, cli = false) {
    if (!this.enabled) throw new Error('Enable MCP first')
    if (typeof name !== 'string' || !name.trim() || name.length > 80) throw new Error('Connection name must be 1–80 characters')
    if (this.config.connections.length >= 8) throw new Error('At most 8 connections; revoke an old connection first')
    const token = randomBytes(32).toString('hex'), id = randomUUID()
    this.config.connections.push({ id, ...(cli ? { cli } : {}), name: name.trim(), hash: this.digest(token).toString('hex'), createdAt: new Date().toISOString() })
    this.save()
    return { id, token }
  }
  revoke(id: string) { this.config.connections = this.config.connections.filter(c => c.id !== id); this.save() }
  authenticate(token: string): string | undefined {
    if (!this.enabled || !/^[a-f0-9]{64}$/.test(token)) return
    const digest = this.digest(token)
    return this.config.connections.find(c => timingSafeEqual(Buffer.from(c.hash, 'hex'), digest))?.id
  }
  private digest(token: string) { return createHash('sha256').update(token).digest() }
  private save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true })
    fs.writeFileSync(this.file + '.tmp', JSON.stringify(this.config), { mode: 0o600 })
    fs.renameSync(this.file + '.tmp', this.file)
  }
}
