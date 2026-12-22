import { handle } from './ipc'
import { createCliConnection, createMcpConnection, discardMcpDraft, getMcpStatus, revokeMcpConnection, setMcpEnabled, setMcpMaintenance } from '../mcp/host'
export function registerMcpChannels(): void {
  handle('shelf:mcpStatus', getMcpStatus)
  handle('shelf:mcpEnabled', enabled => { if (typeof enabled !== 'boolean') throw new Error('Invalid enabled value'); return setMcpEnabled(enabled) })
  handle('shelf:cliConnect', name => { if (typeof name !== 'string') throw new Error('Invalid name'); return createCliConnection(name) })
  handle('shelf:mcpConnect', name => { if (typeof name !== 'string') throw new Error('Invalid name'); return createMcpConnection(name) })
  handle('shelf:mcpMaintenance', (id, eggId, allow) => {
    if (typeof id !== 'string' || typeof eggId !== 'string' || typeof allow !== 'boolean') throw new Error('Invalid maintenance grant')
    return setMcpMaintenance(id, eggId, allow)
  })
  handle('shelf:mcpRevoke', id => { if (typeof id !== 'string') throw new Error('Invalid id'); return revokeMcpConnection(id) })
  handle('shelf:mcpDiscard', id => { if (typeof id !== 'string') throw new Error('Invalid id'); return discardMcpDraft(id) })
}
