import { getEgg, loadManifest, type EggContext } from '../eggs'
import { sourceRevision } from '../generationEvidence'
import { publishUpgrade } from '../upgradeDelivery'
import type { McpAuth } from './auth'

export interface UpdateTarget { eggId: string; base: string }

function registered(eggId: string) {
  const egg = getEgg(eggId)
  if (!egg || egg.ephemeral || egg.testMode) throw new Error('Application unavailable')
  return egg
}

function describe(egg: EggContext) {
  const m = egg.manifest
  return { egg_id: egg.eggId, name: m.name, version: m.version, window: m.window?.type ?? 'standard',
    permissions: m.permissions, backend: !!m.backend }
}

/** Authorization is specific to a connection, an app and its approved source.
 * The client cannot grant itself access using a known or previously installed ID. */
export class AppMaintenance {
  constructor(private auth: McpAuth, private changed: (eggId: string) => void) {}

  setAccess(owner: string, eggId: string, allow: boolean) {
    if (!allow) return this.auth.setMaintenance(owner, eggId)
    const egg = registered(eggId)
    const revision = sourceRevision(egg.dir)
    if (!revision || loadManifest(egg.dir).eggId !== eggId) throw new Error('Cannot validate application source')
    this.auth.setMaintenance(owner, eggId, revision)
  }

  resolve(owner: string, eggId: string, expected?: string) {
    const base = this.auth.grantRevision(owner, eggId)
    if (!base) throw new Error('No maintenance access. Grant this connection access to the app in Settings > External agents.')
    const egg = registered(eggId)
    if ((expected !== undefined && expected !== base) || sourceRevision(egg.dir) !== base || loadManifest(egg.dir).eggId !== eggId) {
      throw new Error('Application source changed. Check the current grant and check out a fresh copy.')
    }
    return { egg, base }
  }

  apps(owner: string) {
    const ids = this.auth.list().find(c => c.id === owner)?.appIds ?? []
    return ids.flatMap(id => {
      try { return [this.inspect(owner, id)] } catch { return [] }
    })
  }

  inspect(owner: string, eggId: string) {
    const { egg, base } = this.resolve(owner, eggId)
    return { ...describe(egg), base_revision: base }
  }

  async publish(owner: string, target: UpdateTarget, dir: string, signal: AbortSignal, wish: string, assertCandidate: () => void) {
    const lookup = () => this.resolve(owner, target.eggId, target.base).egg
    const egg = lookup()
    const guard = () => {
      assertCandidate()
      if (lookup() !== egg) throw new Error('Application was replaced')
    }
    try {
      const result = await publishUpgrade(egg, dir, {
        guard, signal, wish, backupBeforeSwap: true, model: 'external-agent', pipelineVersion: 'mcp-1',
      })
      // A migration test reads a disposable copy of private data. Its output,
      // even console errors, must never become a tool result or draft record.
      if (!result.ok) throw new Error('Migration failed')
    } catch {
      signal.throwIfAborted()
      guard()
      throw new Error('Could not prepare the application, verify data migration or replace the installed version. Check the app locally.')
    }
    // The disk commit is complete. Notification / grant refresh failures must
    // never suggest that retrying this update is safe.
    let warning: string | undefined
    const base = sourceRevision(egg.dir)
    try {
      if (!base) throw new Error()
      this.auth.setMaintenance(owner, egg.eggId, base)
    } catch { warning = 'Update committed. Renew the maintenance grant before the next checkout.' }
    try { this.changed(egg.eggId) } catch { /* shelf closing */ }
    return { updated: true, ...describe(egg), base_revision: base, warning }
  }
}
