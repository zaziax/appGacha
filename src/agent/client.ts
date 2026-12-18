import fs from 'node:fs'

export async function callAgentTool(name: string, args: unknown): Promise<unknown> {
  const descriptor = process.env.APPGACHA_MCP_ENDPOINT_FILE
  const tokenFile = process.env.APPGACHA_CLI_TOKEN_FILE
  const token = tokenFile ? fs.readFileSync(tokenFile, 'utf8').trim() : process.env.APPGACHA_MCP_TOKEN
  if (!descriptor || !token) throw new Error('Create a local CLI or MCP connection in AppGacha Settings > External agents.')
  let port: number
  try {
    if (fs.statSync(descriptor).size > 1024) throw new Error('Invalid endpoint descriptor')
    port = JSON.parse(fs.readFileSync(descriptor, 'utf8')).port
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid port')
  } catch { throw new Error('Open AppGacha and enable local connections in Settings > External agents.') }
  const response = await fetch(`http://127.0.0.1:${port}/tool`, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ name, arguments: args }),
  }).catch(() => { throw new Error('Cannot reach AppGacha. Check that the app and local connection are running.') })
  const data = await response.json() as { result?: unknown; error?: string }
  if (!response.ok) throw new Error(data.error ?? 'AppGacha request failed')
  return data.result
}
