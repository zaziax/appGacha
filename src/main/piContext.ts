import type { AssistantMessage, Message } from '@earendil-works/pi-ai'
import type { StreamAssistantMessage } from './fcStream'

/** Project a resumable provider journal into Pi's turn model. Keep the original wire
 * objects on the side: re-stringifying arguments or losing reasoning breaks replay. */
export function piTranscript(assistant: (m: StreamAssistantMessage) => AssistantMessage) {
  const wire = new WeakMap<Message, object>()
  const native = new WeakMap<object, Message>()
  function remember(message: Message, raw: object) {
    wire.set(message, raw)
    native.set(raw, message)
    return message
  }
  function restore(raw: object): Message {
    const previous = native.get(raw)
    if (previous) return previous
    const m = raw as { role: string; content: string; _tool?: string; tool_call_id: string }
    const timestamp = Date.now()
    if (m.role === 'assistant') return remember(assistant(raw as StreamAssistantMessage), raw)
    if (m.role === 'user') return remember({ role: 'user', content: m.content, timestamp }, raw)
    if (m.role === 'tool') return remember({
      role: 'toolResult', toolCallId: m.tool_call_id, toolName: m._tool ?? 'tool',
      content: [{ type: 'text', text: m.content }], isError: m._tool === '_error', timestamp,
    }, raw)
    throw new Error('Unexpected checkpoint role')
  }
  function project(messages: Message[]): object[] {
    return messages.filter(m => m.role !== 'system').map(m => {
      const original = wire.get(m)
      if (!original) throw new Error('Missing Pi transcript entry')
      return original
    })
  }
  return { remember, restore, project }
}

/** Select whole assistant/tool batches. A successful replacement makes an old
 * read obsolete. For everything else, let the agent choose when to hand off.
 * The host pins the original goal, live index, budgets and regression suite. */
export function focusPiContext(messages: Message[]): Message[] {
  const turns: Message[][] = []
  for (const m of messages) {
    if (m.role === 'toolResult' && turns.length) turns[turns.length - 1].push(m)
    else turns.push([m])
  }
  const written = new Set<string>()
  let focused = false
  let keptCheck = false
  const keep = new Set<Message[]>()
  for (const turn of turns.reverse()) {
    const first = turn[0]
    if (first.role !== 'assistant') {
      if (!focused || first.role === 'system') keep.add(turn)
      continue
    }
    const success = new Set(turn.flatMap(m => m.role === 'toolResult' && !m.isError ? [m.toolCallId] : []))
    const calls = first.content.filter(block => block.type === 'toolCall')
    const completed = calls.filter(call => success.has(call.id))
    const hasCheck = completed.some(call => call.name === 'check_egg' || call.name === 'finish')
    const obsoleteRead = calls.length > 0 && completed.length === calls.length &&
      first.content.every(block => block.type === 'toolCall') &&
      calls.every(call => call.name === 'read_file' && typeof call.arguments.path === 'string' && written.has(call.arguments.path))
    if ((!focused && !obsoleteRead) || (hasCheck && !keptCheck)) keep.add(turn)
    if (hasCheck) keptCheck = true
    if (completed.some(call => call.name === 'focus_context')) focused = true
    for (const call of completed) {
      if (call.name === 'write_file' && typeof call.arguments.path === 'string') written.add(call.arguments.path)
    }
  }
  return turns.reverse().filter(turn => keep.has(turn)).flat()
}
