/** Public MCP contract. No Electron imports: also used by the stdio connector. */
export interface McpStatus {
  enabled: boolean
  running: boolean
  apps: { eggId: string; name: string; version: string }[]
  connections: { appIds: string[]; id: string; name: string; createdAt: string; cli?: boolean; cliCommand?: string }[]
  drafts: { previewOpen?: boolean; target?: string; id: string; name: string; owner: string; state: string; updatedAt: string; lastJob?: { kind: 'check' | 'install' | 'update' | 'dev'; state: string; error?: string } }[]
}
export interface McpConnectionConfig {
  id: string
  config: { mcpServers: Record<string, { command: string; args: string[]; env: Record<string, string> }> }
}
const text = { type: 'string' }
const draft = { draft_id: { ...text, description: 'Opaque draft ID returned by create_draft. Never a filesystem path.' } }
const appId = { egg_id: { ...text, description: 'Application ID from list_apps. Requires a separate maintenance grant.' } }
const devSession = { ...draft, session_id: { ...text, description: 'Opaque session_id from a completed start_dev job.' } }
const versioned = { ...draft, expected_revision: { type: 'integer', minimum: 0, description: 'Refuse a different draft revision.' } }
function tool(name: string, description: string, properties: Record<string, unknown>, required: string[], readOnly = false) {
  return { name, description, inputSchema: { type: 'object' as const, properties, required, additionalProperties: false },
    annotations: { readOnlyHint: readOnly, destructiveHint: name === 'submit_project' || name === 'request_update', openWorldHint: name === 'check_draft' || name === 'start_dev' } }
}
export const MCP_TOOLS = [
  tool('get_guide', 'Look up AppGacha runtime documentation as needed. Topics include overview, submission, dev, maintenance, api, icons, desktop, widget, libraries, verification, backend, net-lan and guides/<topic>. Sandboxed HTML/CSS/ES modules. For trusted desktop features use guides/backend and a bundled backend.cjs. Follow current host rules.', { topic: text }, [] , true),
  tool('list_apps', 'List only apps this connection may maintain. The user chooses individual apps in Settings > External agents. No access is inherited by installing a new app.', {}, [], true),
  tool('inspect_app', 'Inspect the current name, version, permissions and source revision of an authorized app. No user data or wish history.', appId, ['egg_id'], true),
  tool('checkout_app', 'Create an isolated maintenance draft of an authorized app, bound to its current source revision. Use read_file/edit_file or submit_project with the draft ID and revision. Optional format files returns the portable source too. The default is draft only. Never fetches live data.', {
    ...appId, format: { ...text, enum: ['draft', 'files'] }, expected_base: text,
  }, ['egg_id']),
  tool('request_update', 'Apply the checked revision of a maintenance draft to its original app only. Closes app views, tests migration privately and backs up the old version. Poll get_job until result.updated=true. Does not launch or authorize a Node backend.', {
    ...appId, ...versioned,
  }, ['draft_id', 'expected_revision', 'egg_id']),
  tool('create_draft', 'Create an isolated desktop app or widget draft. Its index.html starts empty. Choose your own layout and link your local scripts and styles. No AI request or credits are consumed. Keep the returned draft_id for reconnection.', { name: text, wish: text }, ['name', 'wish']),
  tool('submit_project', 'Submit a complete project made with your own tools. Send relative files, never a host path. Required index.html and manifest.json {name,permissions?,window?,backend?}. UTF-8 text, base64 for images/audio/fonts. See get_guide topic submission. Supply draft_id AND expected_revision only to replace an earlier submission in full. For a checkout, optionally pin both egg_id and expected_base when resubmitting. Calls no AI. Then run check_draft.', {
    ...versioned, ...appId, expected_base: text, wish: text, files: { type: 'array', minItems: 2, maxItems: 128, items: {
      type: 'object', required: ['path', 'content'], additionalProperties: false, properties: { path: text, content: text, encoding: { type: 'string', enum: ['base64'] } },
    } },
  }, ['files']),
  tool('list_drafts', 'List only drafts belonging to this connection. Maintenance drafts carry a target app ID. User data is excluded.', {}, [], true),
  tool('list_files', 'Read the live source tree and dependency diagnostics for your draft.', draft, ['draft_id'], true),
  tool('search_files', 'Search draft source for literal text.', { ...draft, query: text }, ['draft_id', 'query'], true),
  tool('search_icon', 'Search built-in Lucide icon names.', { keywords: { type: 'array', minItems: 1, maxItems: 20, items: text } }, ['keywords'], true),
  tool('read_file', 'Read numbered source with a content hash. Paths relative to draft root. Host files read-only; private data inaccessible.', { ...draft, path: text, start_line: { type: 'integer', minimum: 1 }, end_line: { type: 'integer', minimum: 1 } }, ['draft_id', 'path'], true),
  tool('write_file', 'Write one complete source file (500 KiB or 2 MiB for backend.cjs). For an existing file pass the hash returned by read_file; for a new file pass expected_hash="new". Only manifest name/permissions/window/backend are editable. Optional managed Node projects use backend-src/index.ts and backend-src/package.json with exact dependencies. Generated outputs are read-only.', { ...draft, path: text, content: text, expected_hash: text }, ['draft_id', 'path', 'content', 'expected_hash']),
  tool('edit_file', 'Exact unique replacement in a source file. Pass its latest hash. Never edit data, host resources or installed capsules.', { ...draft, path: text, old_text: text, new_text: text, expected_hash: text }, ['draft_id', 'path', 'old_text', 'new_text', 'expected_hash']),
  tool('start_dev', 'Open an interactive, visible, disposable desktop preview of this draft. Replaces the previous preview on this connection. May fetch managed dependencies. Live app data, backend and external services are unavailable. Optional scenarios run once without affecting verification. Poll get_job for session_id. Use check_draft separately for installation.', {
    ...versioned, scenarios: { type: 'array', maxItems: 5, items: { type: 'object' } },
  }, ['draft_id', 'expected_revision']),
  tool('dev_logs', 'Read bounded, untrusted console and runtime diagnostics from this development preview only.', devSession, ['draft_id', 'session_id'], true),
  tool('dev_snapshot', 'Capture the current development window. Images and test input may reach the agent provider. Use test data only.', devSession, ['draft_id', 'session_id'], true),
  tool('stop_dev', 'Close this development preview and discard its temporary data. Draft files remain.', devSession, ['draft_id', 'session_id']),
  tool('check_draft', 'Build backend-src if present (may fetch public npm packages without running install scripts), then check structure, startup and interactions. Runtime results include initialLayout in CSS pixels. Returns job_id; poll get_job. Optional scenarios (up to 5): {name,steps:[{action:"click"|"fill"|"wait"|"assert"|"assert-change",selector?,value?,ms?,property?:"text"|"value",equals?,contains?}]}. Each scenario needs an assertion. Existing checks cannot be removed/weakened. AI and backend preview values are simulated. Application backends and their network calls stay disabled.', { ...versioned, scenarios: { type: 'array', maxItems: 5, items: { type: 'object' } } }, ['draft_id']),
  tool('get_job', 'Read a development, check, install or update job. Prefer wait_ms=10000 instead of rapid polling. A completed check requires result.ok=true; an installation requires result.installed=true and an update requires result.updated=true. Never claim full correctness from startup-only verification.', { job_id: text, wait_ms: { type: 'integer', minimum: 0, maximum: 10000 } }, ['job_id'], true),
  tool('get_preview', 'Return the isolated check screenshot of the current draft revision, never the user desktop. The image will be shared with your agent provider.', versioned, ['draft_id'], true),
  tool('request_install', 'Install a NEW capsule directly to the shelf using this connection authorization; no AppGacha confirmation dialog. Requires a successful current-revision check and revalidates the deliverable. Never overwrites or auto-opens apps. Returns job_id, NOT installation success: wait with get_job until result.installed=true.', versioned, ['draft_id']),
  tool('cancel_job', 'Cancel your in-progress check, install or update. Draft files remain. Cancellation after successful commit cannot undo installation.', { job_id: text }, ['job_id']),
]
