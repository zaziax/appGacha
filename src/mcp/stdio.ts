/** Launched using the installed Electron executable in Node mode. No UI/profile,
 * no stdout logging, and no filesystem access other than the endpoint descriptor. */
import { callAgentTool } from '../agent/client'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema, ListResourcesRequestSchema, ReadResourceRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { MCP_TOOLS } from '../shared/mcp'

async function main() {
  const server = new Server({ name: 'appgacha', version: '0.1.0' }, { capabilities: { tools: {}, resources: {} },
    instructions: 'Build capsules yourself using AppGacha draft tools; this server does not call a generation agent. Choose a desktop app or transparent widget and design its own UI. Use get_guide as needed for overview, api, desktop, widget, libraries, verification or backend. Checks may download npm dependencies declared in backend-src/package.json. They never execute backend code. Users approve it separately at launch. Create/edit a draft or submit_project with a complete self-authored project (get_guide topic submission). Use start_dev for an optional interactive test preview with dev_logs and dev_snapshot. Use only test data. Run check_draft, then get_job(wait_ms=10000). Fix diagnostics until result.ok=true. request_install installs directly with connection authorization, without an AppGacha dialog. Wait for result.installed=true before claiming shelf success. To maintain an existing app use list_apps, checkout_app, edit/check the draft and request_update. Never request_install for a checkout. Do not bypass sandbox rules or weaken tests. Source/previews may reach your AI provider. Never request user credentials. Live capsule AI uses AppGacha configuration, not the agent subscription.' })
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: MCP_TOOLS }))
  server.setRequestHandler(CallToolRequestSchema, async request => {
    try {
      const value = await callAgentTool(request.params.name, request.params.arguments ?? {})
      if (['get_preview', 'dev_snapshot'].includes(request.params.name) && value && typeof value === 'object' && 'png' in value) return { content: [{ type: 'image' as const, data: String(value.png), mimeType: 'image/png' }] }
      const structured = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : { result: value }
      return { content: [{ type: 'text' as const, text: JSON.stringify(value) }], structuredContent: structured }
    } catch (error) { return { isError: true, content: [{ type: 'text' as const, text: (error as Error).message }] } }
  })
  server.setRequestHandler(ListResourcesRequestSchema, async () => ({ resources: [
    { uri: 'appgacha://docs/overview', name: 'Capsule authoring guide', mimeType: 'text/plain' },
    { uri: 'appgacha://docs/api', name: 'Host API types', mimeType: 'text/plain' },
  ] }))
  server.setRequestHandler(ReadResourceRequestSchema, async request => {
    const topic = request.params.uri === 'appgacha://docs/overview' ? 'overview' : request.params.uri === 'appgacha://docs/api' ? 'api' : undefined
    if (!topic) throw new Error('Unknown AppGacha resource')
    const result = await callAgentTool('get_guide', { topic }) as { text: string }
    return { contents: [{ uri: request.params.uri, mimeType: 'text/plain', text: result.text }] }
  })
  await server.connect(new StdioServerTransport())
}
main().catch(() => { process.stderr.write('AppGacha MCP connector failed to start. Check the connection configuration.\n'); process.exitCode = 1 })
