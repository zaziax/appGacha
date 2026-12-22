import type { DevPreview, openDevPreview } from './devPreview'
import { validateEgg } from '../validate'
import { validateRuntimeScenarios } from '../runtimeScenarios'
import { readSubmission, SHARED_ASSETS } from '../../shared/deliveryFiles'
import type { AppMaintenance, UpdateTarget } from './maintenance'
import { decodeSubmission } from '../../shared/submission'
import { BACKEND_ENTRY, BACKEND_LOCK } from '../../shared/backend'
import { publishDirectory } from '../atomicEggInstall'
import { readAuthoringGuide, templateFileFilter } from '../authoringGuides'
import { prepareBackend } from '../managed/project'
import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { WorkspaceTools, resolveWorkspacePath, searchIcons } from '../fcWorkspaceTools'
import { analyzeProject, formatProjectIndex } from '../projectIndex'
import { verificationIdentity } from '../generationEvidence'
import { retainRegressionScenarios } from '../scenarioPolicy'
import type { RuntimeScenario } from '../runtimeScenarios'
import { pruneBuildResources } from '../finalArtifact'
import { uniqueEggFolder } from '../eggFolder'

interface Draft {
  id: string; owner: string; name: string; wish: string; revision: number; updatedAt: string
  state: 'draft' | 'installed'; scenarios: RuntimeScenario[]; eggId?: string
  submitted?: boolean
  target?: UpdateTarget
  lastJob?: Pick<Job, 'kind' | 'state' | 'error'>
}
interface Job {
  id: string; owner: string; draftId: string; state: 'running' | 'succeeded' | 'failed' | 'cancelled'
  kind: 'check' | 'install' | 'update' | 'dev'; result?: unknown; error?: string; controller: AbortController
}
export interface McpDraftDependencies {
  maintenance?: AppMaintenance
  openDev?: typeof openDevPreview
  allowed(owner: string): boolean
  busy(): boolean
  check(dir: string, signal: AbortSignal, scenarios: RuntimeScenario[], screenshot: string): Promise<{ ok: boolean; [key: string]: unknown }>
  verify(dir: string, signal: AbortSignal, scenarios: RuntimeScenario[]): Promise<unknown>
  registered(dir: string): void
  installed?(id: string): boolean
  changed(): void
  activity?(active: boolean): void
}
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/
export class McpDrafts {
  private drafts = new Map<string, Draft>()
  private jobs = new Map<string, Job>()
  private locks = new Set<string>()
  private verified = new Map<string, string>()
  private previews = new Map<string, string>()
  private live = new Map<string, { draft: Draft; preview: DevPreview; session: string }>()
  constructor(private root: string, private template: string, private eggs: string, private deps: McpDraftDependencies) {
    fs.mkdirSync(root, { recursive: true })
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || !UUID.test(entry.name)) continue
      try {
        const saved = JSON.parse(fs.readFileSync(path.join(root, entry.name, 'metadata.json'), 'utf8')) as Draft
        if (saved.id !== entry.name || !UUID.test(saved.owner) || !Number.isInteger(saved.revision) || typeof saved.name !== 'string' || !['draft', 'installed'].includes(saved.state)) continue
        retainRegressionScenarios([], saved.scenarios)
        if (saved.lastJob?.state === 'running') saved.lastJob = { kind: saved.lastJob.kind, state: 'cancelled', error: 'App restarted; draft preserved. Check again before retrying installation.' }
        // Recover an install committed before the draft metadata could be saved.
        if (deps.installed?.(saved.id)) { saved.state = 'installed'; saved.eggId = saved.id }
        this.drafts.set(saved.id, saved)
      } catch { /* Invalid drafts never become trusted inputs. */ }
    }
  }
  list(owner?: string) {
    return [...this.drafts.values()].filter(d => !owner || d.owner === owner).map(d => ({
      ...(this.live.get(d.owner)?.draft === d ? { previewOpen: true } : {}),
      id: d.id, name: d.name, target: d.target?.eggId, owner: d.owner, state: d.state, revision: d.revision, updatedAt: d.updatedAt, eggId: d.eggId, lastJob: d.lastJob,
    }))
  }
  private save(d: Draft) {
    d.updatedAt = new Date().toISOString()
    const file = path.join(this.root, d.id, 'metadata.json')
    fs.writeFileSync(file + '.tmp', JSON.stringify(d), { mode: 0o600 })
    fs.renameSync(file + '.tmp', file)
    this.deps.changed()
  }
  private source(d: Draft) { return path.join(this.root, d.id, 'source') }
  private get(owner: string, id: unknown, writable = false, expected?: number): Draft {
    if (!this.deps.allowed(owner)) throw new Error('Connection disabled or revoked')
    if (typeof id !== 'string' || !UUID.test(id)) throw new Error('Invalid draft ID')
    const d = this.drafts.get(id)
    if (!d || d.owner !== owner) throw new Error('Draft not found for this connection')
    if (d.state === 'installed') throw new Error('Draft already installed; installed code/data is not exposed')
    if (d.target) this.maintenance().resolve(owner, d.target.eggId, d.target.base)
    if (expected !== undefined && d.revision !== expected) throw new Error('Stale revision. Inspect list_drafts first.')
    if (writable && this.locks.has(id)) throw new Error('Draft is locked by a check, install or update; poll or cancel its job')
    return d
  }
  guide(topic: string) {
    return readAuthoringGuide(this.template, topic)
  }
  private validateDetails(name: string, wish: string) {
    if (!name.trim() || name.length > 80 || /[\r\n\x00-\x1f]/.test(name) || wish.length < 2 || wish.length > 12000) throw new Error('Invalid app name or wish')
  }
  private newDraft(owner: string, name: string, wish: string): Draft {
    if (!this.deps.allowed(owner)) throw new Error('Connection disabled or revoked')
    this.validateDetails(name, wish)
    const pending = [...this.drafts.values()].filter(d => d.state !== 'installed')
    if (pending.length >= 24 || pending.filter(d => d.owner === owner).length >= 8) throw new Error('Draft quota reached (8 per connection, 24 total); manage drafts in AppGacha')
    return { id: randomUUID(), owner, name, wish, revision: 0, updatedAt: '', state: 'draft', scenarios: [] }
  }
  create(owner: string, name: string, wish: string) {
    const d = this.newDraft(owner, name, wish)
    const dir = this.source(d)
    fs.cpSync(this.template, dir, { recursive: true, errorOnExist: true, force: false, filter: templateFileFilter(this.template) })
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'))
    Object.assign(manifest, { eggId: d.id, name, wish, version: '1.0.0', hostApiVersion: '1', createdBy: { model: 'external-agent', pipelineVersion: 'mcp-1' } })
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2))
    this.drafts.set(d.id, d)
    this.save(d)
    return { draft_id: d.id, revision: 0, next: 'Choose the layout and source files. Use get_guide as needed. Run check_draft before request_install.' }
  }
  private maintenance() {
    if (!this.deps.maintenance) throw new Error('App maintenance unavailable')
    return this.deps.maintenance
  }
  apps(owner: string) { return this.maintenance().apps(owner) }
  inspect(owner: string, eggId: string) { return this.maintenance().inspect(owner, eggId) }
  checkout(owner: string, eggId: string, includeFiles: boolean, expectedBase?: string) {
    const { egg, base } = this.maintenance().resolve(owner, eggId, expectedBase)
    const files = readSubmission(egg.dir, 'installed')
    const result = this.submit(owner, files, undefined, undefined, undefined, { eggId, base })
    return { ...result, egg_id: eggId, base_revision: base, version: egg.manifest.version,
      ...(includeFiles ? { source: files } : {}), next: 'Edit this draft, check_draft, then request_update.' }
  }
  /** Replace only an owned, explicitly versioned delivery. The editor's files never
   * become live paths or a persistent mount in the host. */
  submit(owner: string, files: unknown, wish?: string, id?: string, revision?: number, checkout?: UpdateTarget) {
    if ((id === undefined) !== (revision === undefined)) throw new Error('Supply both draft_id and expected_revision when resubmitting')
    const prior = id === undefined ? undefined : this.get(owner, id, true, revision)
    if (prior && checkout && (prior.target?.eggId !== checkout.eggId || prior.target.base !== checkout.base)) {
      throw new Error('Checkout receipt does not match this draft and app revision')
    }
    if (prior && !prior.submitted) throw new Error('Only a previous submission can be replaced')
    const { entries, manifest, bytes } = decodeSubmission(files)
    const name = manifest.name.trim()
    const description = wish ?? prior?.wish ?? (checkout ? 'Update ' + name : name + ' · AppGacha')
    const d: Draft = prior
      ? { ...prior, name, wish: description, lastJob: undefined }
      : this.newDraft(owner, name, description)
    if (prior) this.validateDetails(name, description)
    if (checkout && !prior) d.target = checkout
    d.submitted = true
    d.revision++
    d.updatedAt = new Date().toISOString()
    const destination = path.join(this.root, d.id)
    publishDirectory(destination, !!prior, candidate => {
      const dir = path.join(candidate, 'source')
      const filter = templateFileFilter(this.template)
      fs.cpSync(this.template, dir, { recursive: true, filter: src =>
        filter(src) && !['manifest.json', 'index.html', 'app.js', 'style.css'].includes(path.relative(this.template, src)) })
      // Prefer the app's shipped assets. A new host version may have updated
      // its widget helpers, styles or vendor libraries since the original install.
      const live = d.target && this.maintenance().resolve(owner, d.target.eggId, d.target.base).egg.dir
      if (live) {
        for (const asset of SHARED_ASSETS) {
          const src = path.join(live, asset)
          if (fs.existsSync(src)) fs.cpSync(src, path.join(dir, asset), { recursive: true })
        }
      }
      for (const [file, data] of entries) {
        const target = resolveWorkspacePath(dir, file, true)
        fs.mkdirSync(path.dirname(target), { recursive: true })
        const content = file !== 'manifest.json' ? data : JSON.stringify({
          ...manifest, name, permissions: manifest.permissions ?? [], eggId: d.id, wish: d.wish,
          hostApiVersion: '1', version: '1.0.0', createdBy: { model: 'external-agent', pipelineVersion: 'mcp-1' },
        }, null, 2)
        fs.writeFileSync(target, content, { flag: 'wx', mode: 0o600 })
      }
      // Preserve host-owned resolution pins only for a continuing managed project.
      const previous = prior ? this.source(prior) : live
      if (previous && fs.existsSync(path.join(dir, 'backend-src'))) {
        const lock = resolveWorkspacePath(previous, BACKEND_LOCK)
        if (fs.existsSync(lock)) {
          fs.copyFileSync(lock, path.join(dir, BACKEND_LOCK), fs.constants.COPYFILE_EXCL)
          const output = resolveWorkspacePath(previous, BACKEND_ENTRY)
          if (fs.existsSync(output)) fs.copyFileSync(output, path.join(dir, BACKEND_ENTRY), fs.constants.COPYFILE_EXCL)
        }
      }
      fs.writeFileSync(path.join(candidate, 'metadata.json'), JSON.stringify(d), { mode: 0o600 })
    })
    if (prior) this.closeLive(prior)
    this.verified.delete(d.id)
    this.previews.delete(d.id)
    this.drafts.set(d.id, d)
    this.deps.changed()
    return { draft_id: d.id, revision: d.revision, files: entries.size, bytes, next: 'check_draft' }
  }
  files(owner: string, id: unknown) { const d = this.get(owner, id); return formatProjectIndex(analyzeProject(this.source(d))) }
  icons(keywords: unknown) { return searchIcons(this.template, keywords) }
  search(owner: string, id: unknown, query: string) {
    const dir = this.source(this.get(owner, id))
    return new WorkspaceTools(dir).search(analyzeProject(dir).files, query)
  }
  read(owner: string, id: unknown, file: string, start?: number, end?: number) {
    return new WorkspaceTools(this.source(this.get(owner, id))).readWithHash(file, start, end)
  }
  write(owner: string, id: unknown, file: string, content: string, expected: string, oldText?: string) {
    const d = this.get(owner, id, true), dir = this.source(d)
    const target = resolveWorkspacePath(dir, file, true)
    const relativeTarget = path.relative(fs.realpathSync(dir), target).replace(/\\/g, '/').toLowerCase()
    const managed = /^backend-src\/.+\.(?:[cm]?[tj]s|json)$/.test(file)
    if (!managed && file !== 'backend.cjs' && !/\.(?:html|css|js|mjs|json|svg)$/i.test(file)) throw new Error('Only frontend source, backend.cjs or backend-src JS/TS/JSON may be written')
    if (['build-report.json', 'icons-manifest.json'].includes(relativeTarget)) throw new Error('Protected host file')
    const exists = fs.existsSync(target)
    if (expected === 'new' ? exists : !/^[a-f0-9]{64}$/.test(expected) || !exists || createHash('sha256').update(fs.readFileSync(target)).digest('hex') !== expected) throw new Error('Stale file revision: read again (use expected_hash="new" only for a new file)')
    if (oldText !== undefined) {
      const before = fs.readFileSync(target, 'utf8'), at = before.indexOf(oldText)
      if (!oldText || at < 0 || before.indexOf(oldText, at + 1) >= 0) throw new Error('old_text must match exactly once')
      content = before.slice(0, at) + content + before.slice(at + oldText.length)
    }
    if (relativeTarget === 'manifest.json') {
      const proposed = JSON.parse(content), prior = JSON.parse(fs.readFileSync(target, 'utf8'))
      if (!proposed || Array.isArray(proposed) || typeof proposed !== 'object') throw new Error('Invalid manifest')
      for (const key of Object.keys(proposed)) if (!['name', 'permissions', 'window', 'backend'].includes(key) && JSON.stringify(proposed[key]) !== JSON.stringify(prior[key])) throw new Error('Only manifest name/permissions/window/backend are editable')
      if (typeof proposed.name !== 'string' || !proposed.name.trim() || proposed.name.length > 80 || /[\r\n\x00-\x1f]/.test(proposed.name)) throw new Error('Invalid manifest name')
      content = JSON.stringify({ ...prior, name: proposed.name, permissions: proposed.permissions, window: proposed.window, backend: proposed.backend }, null, 2)
    }
    // Bound authored content independently of the trusted template/vendor payload.
    const files = analyzeProject(dir).files.filter(f => !f.startsWith('vendor/') && !['base.css', 'icons.svg', 'widget.css', 'widget.js', 'icons-manifest.json'].includes(f))
    const bytes = files.reduce((n, f) => {
      const file = resolveWorkspacePath(dir, f)
      return n + (file === target ? 0 : fs.statSync(file).size)
    }, 0) + Buffer.byteLength(content)
    if (bytes > 5 * 1024 * 1024 || files.length + (exists ? 0 : 1) > 128) throw new Error('Draft source quota exceeded (5MB / 128 files)')
    const result = new WorkspaceTools(dir).write(file, content, exists ? expected : undefined)
    d.name = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')).name
    this.closeLive(d)
    d.revision++
    this.verified.delete(d.id); this.previews.delete(d.id)
    this.save(d)
    return { revision: d.revision, result, sha256: createHash('sha256').update(content).digest('hex') }
  }
  private start(owner: string, d: Draft, kind: Job['kind'], run: (job: Job) => Promise<unknown>) {
    if (this.deps.busy() || [...this.jobs.values()].some(j => j.state === 'running')) throw new Error('Another build/check is active; retry after it completes')
    for (const [id, j] of this.jobs) if (this.jobs.size >= 100 && j.state !== 'running') this.jobs.delete(id)
    const job: Job = { id: randomUUID(), owner, draftId: d.id, state: 'running', kind, controller: new AbortController() }
    this.jobs.set(job.id, job); this.locks.add(d.id)
    this.deps.activity?.(true)
    this.recordJob(d, job)
    // Start after returning the job id. RPC disconnects do not silently lose work.
    void Promise.resolve().then(() => run(job)).then(result => {
      job.result = result; job.state = 'succeeded'
    }).catch(error => {
      job.state = job.controller.signal.aborted ? 'cancelled' : 'failed'
      job.error = String(error instanceof Error ? error.message : error).split(this.root).join('[drafts]').split(this.template).join('[template]').split(this.eggs).join('[shelf]').slice(0, 6000)
    }).finally(() => { this.locks.delete(d.id); this.deps.activity?.(this.active); this.recordJob(d, job) })
    return { job_id: job.id, state: job.state }
  }
  private recordJob(d: Draft, job: Job) {
    d.lastJob = { kind: job.kind, state: job.state, error: job.error }
    // Status persistence/notification must not turn an already committed install into a failure.
    try { this.save(d) } catch { /* Live status remains available via list_drafts/get_job. */ }
  }
  private closeLive(d: Draft) {
    const live = this.live.get(d.owner)
    if (live?.draft.id === d.id) live.preview.close()
  }
  dev(owner: string, id: unknown, expected: number, scenarios: RuntimeScenario[] = []) {
    const d = this.get(owner, id, true, expected)
    const open = this.deps.openDev
    if (!open || !Number.isSafeInteger(expected)) throw new Error('Development preview requires a draft revision and a desktop host')
    validateRuntimeScenarios(scenarios)
    return this.start(owner, d, 'dev', async job => {
      this.assertJob(job)
      this.live.get(owner)?.preview.close()
      const dir = this.source(d), signal = job.controller.signal
      const backend = await prepareBackend(dir, signal)
      this.assertJob(job)
      this.get(owner, id, false, expected)
      const issues = validateEgg(dir)
      if (issues.length) return { ok: false, phase: 'structure', issues, revision: expected }
      const current = () => this.live.get(owner)?.session === job.id
      const preview = await open(dir, expected, scenarios, signal, () => {
        if (current()) {
          this.live.delete(owner)
          try { this.deps.changed() } catch { /* The shelf may already be closed. */ }
        }
      })
      try {
        this.assertJob(job)
        this.get(owner, id, false, expected)
        this.live.set(owner, { draft: d, preview, session: job.id })
        return { ok: preview.ok, phase: 'development', revision: expected,
          session_id: job.id, backend, scenarios: preview.results, verification: 'not-run' }
      } catch (error) { preview.close(); throw error }
    })
  }
  private currentDev(owner: string, id: unknown, session: string) {
    const live = this.live.get(owner)
    if (!live || live.draft.id !== id || live.session !== session) throw new Error('Development preview closed or replaced')
    try { this.get(owner, id) } catch (error) { live.preview.close(); throw error }
    return live.preview
  }
  devLogs(owner: string, id: unknown, session: string) {
    return this.currentDev(owner, id, session).read()
  }
  async devSnapshot(owner: string, id: unknown, session: string) {
    const preview = this.currentDev(owner, id, session)
    const image = await preview.capture()
    this.currentDev(owner, id, session)
    return image
  }
  closeDev(owner: string, id: unknown, session: string) {
    this.currentDev(owner, id, session).close()
    return { closed: true }
  }
  check(owner: string, id: unknown, proposed?: RuntimeScenario[], expected?: number) {
    const d = this.get(owner, id, true, expected)
    const next = proposed === undefined ? d.scenarios : retainRegressionScenarios(d.scenarios, proposed)
    return this.start(owner, d, 'check', async job => {
      this.assertJob(job)
      d.scenarios = next; this.save(d); this.verified.delete(d.id); this.previews.delete(d.id)
      const dir = this.source(d)
      let backend
      try { backend = await prepareBackend(dir, job.controller.signal) }
      catch (error) {
        this.assertJob(job)
        return { ok: false, phase: 'dependencies', error: (error as NodeJS.ErrnoException).code ? 'Could not read or build backend project' : (error as Error).message, revision: d.revision }
      }
      this.assertJob(job)
      const identity = verificationIdentity(dir, d.scenarios)
      if (!identity) throw new Error('Unable to fingerprint draft')
      const screenshot = path.join(this.root, d.id, 'preview.png')
      fs.rmSync(screenshot, { force: true })
      const result = await this.deps.check(dir, job.controller.signal, d.scenarios, screenshot)
      this.assertJob(job)
      if (d.target) this.maintenance().resolve(owner, d.target.eggId, d.target.base)
      if (identity !== verificationIdentity(dir, d.scenarios)) throw new Error('Draft changed during verification; check again')
      if (fs.existsSync(screenshot)) this.previews.set(d.id, identity)
      if (result.ok) this.verified.set(d.id, identity)
      return { ...result, ...(backend ? { backend } : {}), revision: d.revision, external_services: 'mocked/not-verified', level: d.scenarios.length ? 'scenarios' : 'startup' }
    })
  }
  preview(owner: string, id: unknown, expected?: number) {
    const d = this.get(owner, id, false, expected)
    if (!this.previews.has(d.id) || this.previews.get(d.id) !== verificationIdentity(this.source(d), d.scenarios)) throw new Error('No current preview; run check_draft first')
    const file = path.join(this.root, d.id, 'preview.png')
    if (fs.statSync(file).size > 5 * 1024 * 1024) throw new Error('Preview too large')
    return { png: fs.readFileSync(file).toString('base64') }
  }
  install(owner: string, id: unknown, expected?: number) {
    return this.deliver(owner, id, expected)
  }
  update(owner: string, id: unknown, expected: number, eggId: string) {
    if (!Number.isSafeInteger(expected) || !eggId) throw new Error('Update requires egg_id and expected_revision')
    return this.deliver(owner, id, expected, eggId)
  }
  private deliver(owner: string, id: unknown, expected?: number, updateId?: string) {
    const d = this.get(owner, id, true, expected)
    if (updateId !== d.target?.eggId) throw new Error('Use request_update with the checked-out app ID, and request_install for new apps only')
    const identity = verificationIdentity(this.source(d), d.scenarios)
    if (!identity || this.verified.get(d.id) !== identity) throw new Error('Run a successful check on the current revision before installation or update')
    return this.start(owner, d, d.target ? 'update' : 'install', async job => {
      this.assertJob(job)
      this.closeLive(d)
      const source = this.source(d)
      fs.mkdirSync(this.eggs, { recursive: true })
      // Stage on the destination volume. Drafts and shelf may live on different
      // drives/mounts; only copying may cross that boundary, never rename.
      // No .gacha suffix: interrupted candidates cannot be discovered as apps.
      const candidate = fs.mkdtempSync(path.join(this.eggs, '.mcp-install-'))
      try {
        fs.cpSync(source, candidate, { recursive: true })
        pruneBuildResources(candidate)
        const candidateIdentity = verificationIdentity(candidate, d.scenarios)
        if (!candidateIdentity) throw new Error('Unable to fingerprint installation candidate')
        const verification = await this.deps.verify(candidate, job.controller.signal, d.scenarios)
        const assertCandidate = () => {
          this.assertJob(job)
          if (identity !== verificationIdentity(source, d.scenarios) || candidateIdentity !== verificationIdentity(candidate, d.scenarios)) throw new Error('Code changed after verification; installation refused')
        }
        assertCandidate()
        if (d.target) {
          const result = await this.maintenance().publish(owner, d.target, candidate, job.controller.signal, d.wish, assertCandidate)
          d.state = 'installed'; d.eggId = d.target.eggId
          this.verified.delete(d.id); this.previews.delete(d.id)
          try { this.save(d) } catch { result.warning = 'Update committed, draft metadata unavailable. Do not retry.' }
          return { ...result, verification }
        }
        const manifest = JSON.parse(fs.readFileSync(path.join(candidate, 'manifest.json'), 'utf8'))
        const dest = uniqueEggFolder(this.eggs, manifest.name)
        // Windows can briefly retain file handles after the isolated test exits.
        for (let attempt = 0; ; attempt++) {
          this.assertJob(job)
          if (fs.existsSync(dest)) throw new Error('Installation destination already exists; retry installation')
          try { fs.renameSync(candidate, dest); break } catch (error) {
            if (attempt >= 3 || !['EBUSY', 'EPERM', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
            await delay(150 * (attempt + 1), undefined, { signal: job.controller.signal })
            assertCandidate()
          }
        }
        try { this.deps.registered(dest) } catch (error) { fs.renameSync(dest, candidate); throw error }
        // Commit is synchronous. Cancellation after this point cannot roll it back.
        d.state = 'installed'; d.eggId = d.id
        this.verified.delete(d.id); this.previews.delete(d.id)
        let warning: string | undefined
        try { this.save(d) } catch { warning = 'App installed, but draft metadata could not be saved; do not retry installation' }
        return { installed: true, egg_id: d.id, name: d.name, verification, warning }
      } finally {
        // Only this invocation's host-created directory; preserve source on any failure.
        // Cleanup errors must not hide the actual install error or committed success.
        try { fs.rmSync(candidate, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }) } catch { /* Non-.gacha staging directory is ignored by shelf discovery. */ }
      }
    })
  }
  private assertJob(job: Job) {
    job.controller.signal.throwIfAborted()
    if (!this.deps.allowed(job.owner)) throw new Error('Connection revoked or MCP disabled')
  }
  job(owner: string, id: string) {
    const job = this.jobs.get(id)
    if (!this.deps.allowed(owner) || !job || job.owner !== owner) throw new Error('Job not found for this connection (jobs expire on restart; drafts remain)')
    const { controller: _controller, owner: _owner, ...result } = job
    return result
  }
  async waitJob(owner: string, id: string, waitMs = 0) {
    if (!Number.isSafeInteger(waitMs) || waitMs < 0 || waitMs > 10000) throw new Error('wait_ms must be between 0 and 10000')
    const deadline = Date.now() + waitMs
    let result = this.job(owner, id)
    while (result.state === 'running' && Date.now() < deadline) {
      await delay(Math.min(100, deadline - Date.now()))
      result = this.job(owner, id)
    }
    return result
  }
  cancel(owner: string, id: string) {
    this.job(owner, id)
    const job = this.jobs.get(id)!
    if (job.state === 'running') job.controller.abort(new Error('Cancelled'))
    return this.job(owner, id)
  }
  stopMaintenance(owner: string, eggId: string) {
    const live = this.live.get(owner)
    if (live?.draft.target?.eggId === eggId) live.preview.close()
    for (const job of this.jobs.values()) {
      if (job.owner === owner && job.state === 'running' && this.drafts.get(job.draftId)?.target?.eggId === eggId) {
        job.controller.abort(new Error('App maintenance access revoked'))
      }
    }
  }
  stop(owner?: string) {
    for (const live of this.live.values()) if (!owner || live.draft.owner === owner) live.preview.close()
    for (const job of this.jobs.values()) if ((!owner || job.owner === owner) && job.state === 'running') job.controller.abort(new Error('MCP connection stopped'))
  }
  get active() { return this.locks.size > 0 }
  /** Shelf-only cleanup; no MCP delete tool. Installed capsules are never removed here. */
  discard(id: string) {
    const d = this.drafts.get(id)
    if (!d || !UUID.test(id) || this.locks.has(id)) throw new Error('Draft missing or busy')
    this.closeLive(d)
    const target = path.resolve(this.root, id)
    if (path.dirname(target) !== path.resolve(this.root)) throw new Error('Invalid cleanup target')
    fs.rmSync(target, { recursive: true, force: true })
    this.drafts.delete(id); this.verified.delete(id); this.previews.delete(id); this.deps.changed()
  }
}
