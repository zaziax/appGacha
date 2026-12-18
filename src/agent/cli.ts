import fs from 'node:fs'
import { parseArgs, type ParseArgsConfig } from 'node:util'
import { MCP_TOOLS } from '../shared/mcp'
import { callAgentTool } from './client'

const commands: Record<string, string> = {
  guide: 'get_guide', icons: 'search_icon', create: 'create_draft', list: 'list_drafts',
  files: 'list_files', search: 'search_files', read: 'read_file', write: 'write_file',
  edit: 'edit_file', check: 'check_draft', preview: 'get_preview', install: 'request_install',
  job: 'get_job', cancel: 'cancel_job',
}
const usage = `AppGacha · desktop capsule CLI
Usage: appgacha <command> [--field-name value ...] | <command> --input -
Commands: bundle, ${Object.keys(commands).join(', ')}
Discovery: appgacha tools (JSON schemas), appgacha <command> --help
Commands also accept their original MCP tool names. Output is JSON.
Supply a JSON object on stdin with --input -, or pipe source into --content -.
Array flags take JSON or - for stdin. Keep connection credentials private.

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
  kind: 'check' | 'install'
  state: 'running' | 'succeeded' | 'failed' | 'cancelled'
  result?: { ok?: boolean; installed?: boolean }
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
  const passed = job.kind === 'install' ? job.result?.installed : job.result?.ok
  if (job.state !== 'succeeded' || passed !== true) process.exitCode = 1
}

async function main([command, ...args]: string[]) {
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    console.log(usage)
    return
  }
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
    print({ commands, tools: MCP_TOOLS, local: ['bundle'] })
    return
  }
  const name = Object.hasOwn(commands, command) ? commands[command] : command
  const tool = MCP_TOOLS.find(item => item.name === name)
  if (!tool) throw new Error('Unknown command. Run appgacha --help.')
  const startsJob = name === 'check_draft' || name === 'request_install'
  const options: ParseArgsConfig['options'] = { input: { type: 'string' }, help: { type: 'boolean', short: 'h' } }
  if (startsJob) options.async = { type: 'boolean' }
  if (name === 'get_preview') options.output = { type: 'string' }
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
    if (name === 'get_preview') flags.push('[--output <new PNG file>]')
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
    const { job_id } = result as { job_id: string }
    let job: Job
    try {
      do {
        job = await callAgentTool('get_job', { job_id, wait_ms: 10000 }) as Job
      } while (job.state === 'running')
    } catch (error) {
      throw new Error('Lost contact while waiting for job ' + job_id + '. Check job status before retrying. ' + (error as Error).message)
    }
    reportJob(job)
  } else if (name === 'get_job') {
    reportJob(result as Job)
  } else if (name === 'get_preview' && typeof values.output === 'string') {
    const image = Buffer.from((result as { png: string }).png, 'base64')
    fs.writeFileSync(values.output, image, { flag: 'wx', mode: 0o600 })
    print({ path: values.output, bytes: image.length })
  } else {
    print(result)
  }
}

void main(process.argv.slice(2)).catch(error => {
  process.stderr.write(JSON.stringify({ error: (error as Error).message }) + '\n')
  process.exitCode = 1
})
