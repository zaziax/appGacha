import { develop } from './dev'
import fs from 'node:fs'
import path from 'node:path'
import { parseArgs, type ParseArgsConfig } from 'node:util'
import { MCP_TOOLS } from '../shared/mcp'
import { checkout, readCheckout, readSubmission, resumeCheckout, saveCheckout } from './submission'
import { callAgentTool } from './client'

const commands: Record<string, string> = {
  open: 'start_dev', logs: 'dev_logs', snapshot: 'dev_snapshot', stop: 'stop_dev',
  apps: 'list_apps', inspect: 'inspect_app', apply: 'request_update',
  guide: 'get_guide', icons: 'search_icon', create: 'create_draft', list: 'list_drafts',
  files: 'list_files', search: 'search_files', read: 'read_file', write: 'write_file',
  edit: 'edit_file', check: 'check_draft', preview: 'get_preview', install: 'request_install',
  job: 'get_job', cancel: 'cancel_job',
}
const usage = `AppGacha · desktop capsule CLI
Usage: appgacha <command> [--field-name value ...] | <command> --input -
Commands: dev, checkout, update, submit, bundle, ${Object.keys(commands).join(', ')}
Discovery: appgacha tools (JSON schemas), appgacha <command> --help
Commands also accept their original MCP tool names. Output is JSON.
Supply a JSON object on stdin with --input -, or pipe source into --content -.
Array flags take JSON or - for stdin. Keep connection credentials private.

  appgacha dev ./dist
  appgacha dev ./work --egg-id ID
  appgacha apps
  appgacha inspect --egg-id ID
  appgacha checkout ID ./work
  appgacha update ID ./work --check-only --output after.png
  appgacha update ID ./work --wish "Add tempo presets"

  appgacha guide --topic submission
  appgacha submit ./dist --dry-run
  appgacha submit ./dist --scenarios - --output preview.png < scenarios.json
  appgacha submit ./dist --install
  appgacha guide --topic overview
  appgacha icons --keywords '["play","pause"]'
  appgacha create --name Piano --wish "A floating piano"
  appgacha read --draft-id ID --path app.js
  appgacha write --draft-id ID --path app.js --expected-hash SHA256 --content - < app.js
  appgacha write --draft-id ID --path backend-src/index.ts --expected-hash new --content - < server.ts
  appgacha check --draft-id ID --scenarios - < scenarios.json
  appgacha preview --draft-id ID --output preview.png
  appgacha install --draft-id ID

For managed Node projects write backend-src/index.ts and backend-src/package.json
with exact dependencies. Checks may fetch npm packages and generate backend.cjs.
Alternatively, bundle --help describes local preinstalled dependencies.
Use --expected-hash new only for new files. Check and install wait by default.
Use --async to get a job_id immediately, then job --job-id ID or cancel --job-id ID.
Installation adds a verified new capsule directly to the shelf. Check interaction
scenarios before installing. A startup-only check does not test core behavior.`

type Job = {
  id: string
  kind: 'check' | 'install' | 'update' | 'dev'
  state: 'running' | 'succeeded' | 'failed' | 'cancelled'
  result?: { ok?: boolean; installed?: boolean; updated?: boolean; base_revision?: string; phase?: string }
}

async function stdin(): Promise<string> {
  if (process.stdin.isTTY) throw new Error('Pipe UTF-8 input to stdin.')
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of process.stdin) {
    size += chunk.length
    if (size > 2 * 1024 * 1024) throw new Error('Input exceeds 2 MB')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

function json(value: string): unknown {
  try { return JSON.parse(value) } catch { throw new Error('Invalid JSON input') }
}

function print(value: unknown) {
  process.stdout.write(JSON.stringify(value) + '\n')
}

function reportJob(job: Job) {
  print(job)
  if (job.state === 'running') return
  const passed = job.kind === 'update' ? job.result?.updated : job.kind === 'install' ? job.result?.installed : job.result?.ok
  if (job.state !== 'succeeded' || passed !== true) process.exitCode = 1
}

async function waitJob(result: unknown): Promise<Job> {
  const { job_id } = result as { job_id: string }
  try {
    for (;;) {
      const job = await callAgentTool('get_job', { job_id, wait_ms: 10000 }) as Job
      if (job.state !== 'running') return job
    }
  } catch (error) {
    throw new Error('Lost contact while waiting for job ' + job_id + '. Check job status before retrying. ' + (error as Error).message)
  }
}

function savePreview(result: unknown, file: string) {
  const image = Buffer.from((result as { png: string }).png, 'base64')
  fs.writeFileSync(file, image, { flag: 'wx', mode: 0o600 })
  return { path: file, bytes: image.length }
}

async function submit(args: string[], update = false) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    'check-only': { type: 'boolean' }, help: { type: 'boolean', short: 'h' }, 'dry-run': { type: 'boolean' }, install: { type: 'boolean' },
    'draft-id': { type: 'string' }, 'expected-revision': { type: 'string' },
    wish: { type: 'string' }, scenarios: { type: 'string' }, output: { type: 'string' },
  } })
  if (values.help) {
    if (update) return console.log('appgacha update <egg-id> <checkout-dir> [--check-only] [--wish text] [--scenarios JSON|-] [--output new.png]\nChecks and updates the original app, closing views and preserving live data. --check-only stops before publication. Requires a user grant and checkout receipt.')
    console.log('appgacha submit <delivery-dir> [--dry-run] [--wish text] [--scenarios JSON|-] [--output new.png] [--install] [--draft-id ID --expected-revision N]\n' +
      'Build locally. Include index.html and manifest.json {"name":"My app","permissions":[]}. Submit only the dedicated runtime directory. See guide --topic submission.\n' +
      'Dry run lists the local payload only. Otherwise submit and check in isolation (managed dependencies may download). --install adds a new app only after success. Resubmission replaces ALL files in a pending submission.')
    return
  }
  if (update && (positionals.length !== 2 || values.install || values['draft-id'] !== undefined || values['expected-revision'] !== undefined || values['dry-run'])) {
    throw new Error('Specify an app ID and its checkout directory. See update --help.')
  }
  if (!update && (positionals.length !== 1 || values['check-only'])) throw new Error('Specify one delivery directory. See submit --help.')
  const dir = positionals[update ? 1 : 0]
  const local = update ? readCheckout(dir, positionals[0]) : undefined
  const draft_id = values['draft-id']
  const raw = values['expected-revision']
  if ((raw === undefined) !== (draft_id === undefined) || (raw !== undefined && !/^[1-9]\d*$/.test(raw))) throw new Error('Resubmit with --draft-id ID --expected-revision N')
  const files = readSubmission(dir, update ? 'checkout' : 'local')
  const payload = { files, wish: values.wish, draft_id, expected_revision: raw === undefined ? undefined : Number(raw),
    egg_id: local?.egg_id, expected_base: local?.base_revision }
  const bytes = Buffer.byteLength(JSON.stringify({ name: 'submit_project', arguments: payload }))
  if (bytes > 5 * 1024 * 1024) throw new Error('Encoded submission exceeds the 5 MiB bridge limit. Reduce the payload.')
  if (values['dry-run']) {
    if (values.install || values.output || values.scenarios !== undefined) throw new Error('--dry-run does not check, capture or install')
    print({ dry_run: true, files: files.map(f => f.path), request_bytes: bytes })
    return
  }
  if (values.output) {
    if (fs.existsSync(values.output)) throw new Error('--output must be a new file')
    const rel = path.relative(fs.realpathSync(dir), fs.realpathSync(path.dirname(values.output)))
    if (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep)) throw new Error('Save --output outside the delivery directory')
  }
  const scenarios = values.scenarios === undefined ? undefined : json(values.scenarios === '-' ? await stdin() : values.scenarios)
  if (scenarios !== undefined && !Array.isArray(scenarios)) throw new Error('Expected a JSON array of scenarios')
  if (local) {
    const active = await resumeCheckout(dir, local)
    payload.draft_id = active.draft_id
    payload.expected_revision = active.revision
  }
  const receipt = await callAgentTool('submit_project', payload) as { draft_id: string; revision: number }
  const target = { draft_id: receipt.draft_id, expected_revision: receipt.revision }
  const report: Record<string, unknown> = { draft_id: receipt.draft_id, revision: receipt.revision, ...(local ? { egg_id: local.egg_id, updated: false } : { installed: false }) }
  try {
    if (local) saveCheckout(dir, { egg_id: local.egg_id, base_revision: local.base_revision, draft_id: receipt.draft_id, revision: receipt.revision })
    const check = await waitJob(await callAgentTool('check_draft', { ...target, scenarios }))
    report.check = check
    const ok = check.state === 'succeeded' && check.result?.ok === true
    if (values.output && check.state === 'succeeded' && check.result?.phase === 'runtime') {
      report.preview = savePreview(await callAgentTool('get_preview', target), values.output)
    }
    if (!ok) process.exitCode = 1
    else if (local && !values['check-only']) {
      const applied = await waitJob(await callAgentTool('request_update', { ...target, egg_id: local.egg_id }))
      report.update = applied
      report.updated = applied.state === 'succeeded' && applied.result?.updated === true
      if (!report.updated) process.exitCode = 1
      else if (applied.result?.base_revision) {
        try { saveCheckout(dir, { egg_id: local.egg_id, base_revision: applied.result.base_revision }) }
        catch { report.warning = 'Update committed. Check out a fresh copy before editing again.' }
      }
    } else if (values.install) {
      const install = await waitJob(await callAgentTool('request_install', target))
      report.install = install
      report.installed = install.state === 'succeeded' && install.result?.installed === true
      if (!report.installed) process.exitCode = 1
    }
  } catch (error) {
    report.error = (error as Error).message
    if (values.install) delete report.installed
    if (local) delete report.updated
    process.exitCode = 1
  }
  print(report)
}

async function main([command, ...args]: string[]) {
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    console.log(usage)
    return
  }
  if (command === 'dev') return develop(args, stdin)
  if (command === 'checkout') {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { help: { type: 'boolean', short: 'h' } } })
    if (values.help) return console.log('appgacha checkout <egg-id> <new-directory>\nCheck out authorized source and a local revision receipt. Does not include app data or wish history.')
    if (positionals.length !== 2) throw new Error('Expected checkout <egg-id> <new-directory>')
    return print(await checkout(positionals[0], positionals[1]))
  }
  if (command === 'submit' || command === 'update') return submit(args, command === 'update')
  if (command === 'bundle') {
    const { values } = parseArgs({ args, options: {
      entry: { type: 'string' }, output: { type: 'string' }, help: { type: 'boolean', short: 'h' },
      'draft-id': { type: 'string' }, 'expected-hash': { type: 'string' },
    } })
    if (values.help) {
      console.log('appgacha bundle --entry <local JS/TS file> (--output <new file> | --draft-id ID --expected-hash SHA256|new)\nBundles installed dependencies. Declare backend: {"entry":"backend.cjs"} in manifest.json separately.')
      return
    }
    const draft = values['draft-id'], expected = values['expected-hash']
    if (!values.entry || (values.output ? draft !== undefined || expected !== undefined : !draft || !expected)) throw new Error('Specify --entry and either --output or --draft-id with --expected-hash')
    const { bundleBackend } = await import('./bundle')
    const { content, ...info } = await bundleBackend(values.entry)
    if (values.output) {
      fs.writeFileSync(values.output, content, { flag: 'wx', mode: 0o600 })
      print({ ...info, path: values.output })
    } else {
      const result = await callAgentTool('write_file', { draft_id: draft, path: 'backend.cjs', expected_hash: expected, content })
      print({ ...info, result })
    }
    return
  }
  if (command === 'tools') {
    print({ commands, tools: MCP_TOOLS, local: ['dev', 'checkout', 'update', 'submit', 'bundle'] })
    return
  }
  const name = Object.hasOwn(commands, command) ? commands[command] : command
  const tool = MCP_TOOLS.find(item => item.name === name)
  if (!tool) throw new Error('Unknown command. Run appgacha --help.')
  const image = name === 'get_preview' || name === 'dev_snapshot'
  const startsJob = name === 'start_dev' || name === 'check_draft' || name === 'request_install' || name === 'request_update'
  const options: ParseArgsConfig['options'] = { input: { type: 'string' }, help: { type: 'boolean', short: 'h' } }
  if (startsJob) options.async = { type: 'boolean' }
  if (image) options.output = { type: 'string' }
  const fields = Object.entries(tool.inputSchema.properties)
  const flag = (key: string) => key.replaceAll('_', '-')
  for (const [key] of fields) options[flag(key)] = { type: 'string' }
  const { values } = parseArgs({ args, options, strict: true })
  if (values.help) {
    const flags = fields.map(([key, schema]) => {
      const label = '--' + flag(key) + ' <' + (schema as { type: string }).type + '>'
      return tool.inputSchema.required.includes(key) ? label : '[' + label + ']'
    })
    if (startsJob) flags.push('[--async]')
    if (image) flags.push('[--output <new PNG file>]')
    console.log('appgacha ' + [command, ...flags].join(' ') + '\n' + tool.description)
    return
  }

  const payload: Record<string, unknown> = {}
  if (values.input !== undefined) {
    if (values.input !== '-' || fields.some(([key]) => values[flag(key)] !== undefined)) {
      throw new Error('Use --input - with a JSON object in place of individual fields.')
    }
    const input = json(await stdin())
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Expected a JSON object')
    // Pass all keys to the same strict host validator as MCP.
    for (const [key, value] of Object.entries(input)) {
      if (!Object.hasOwn(tool.inputSchema.properties, key)) throw new Error('Unexpected input field')
      payload[key] = value
    }
  } else {
    let readStdin = false
    for (const [key, schema] of fields) {
      let raw = values[flag(key)]
      if (typeof raw !== 'string') continue
      const { type } = schema as { type: string }
      if (raw === '-' && (type === 'array' || key === 'content')) {
        if (readStdin) throw new Error('Use --input - for multiple stdin fields')
        raw = await stdin()
        readStdin = true
      }
      payload[key] = type === 'string' ? raw : json(raw)
    }
  }
  for (const key of tool.inputSchema.required) {
    if (!Object.hasOwn(payload, key)) throw new Error('Missing --' + flag(key))
  }

  const result = await callAgentTool(name, payload)
  if (startsJob && !values.async) {
    reportJob(await waitJob(result))
  } else if (name === 'get_job') {
    reportJob(result as Job)
  } else if (image && typeof values.output === 'string') {
    print(savePreview(result, values.output))
  } else {
    print(result)
  }
}

void main(process.argv.slice(2)).catch(error => {
  process.stderr.write(JSON.stringify({ error: (error as Error).message }) + '\n')
  process.exitCode = 1
})
