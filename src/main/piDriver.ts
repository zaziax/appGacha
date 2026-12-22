import { isDeepStrictEqual } from 'node:util'
import type { AgentTool, StreamFn } from '@earendil-works/pi-agent-core'
import { focusPiContext, piTranscript } from './piContext'
import type { AssistantMessage, Model } from '@earendil-works/pi-ai'
import { createAssistantMessageEventStream, runAgentLoop } from './piRuntime'
import { runBuildSession, type BuildSession, type DriverJob, type DriverResult, type ToolReply } from './buildSession'
import type { StreamResult, StreamToolCall } from './fcStream'

export function runPiDriver(job: DriverJob): Promise<DriverResult> {
  return runBuildSession(job, 'pi', runPiLoop)
}

// Host transport emits UI deltas directly. Pi only receives fully framed and
// validated turns. Raw provider fields (including reasoning replay) stay in the
// host transcript, which is also the sole source for resuming either driver.
function toAssistant(turn: StreamResult, model: Model<string>): AssistantMessage {
  const input = turn.usage?.promptTokens ?? 0
  const output = turn.usage?.completionTokens ?? turn.estimatedTokens
  const content: AssistantMessage['content'] = []
  if (turn.message.content) content.push({ type: 'text', text: turn.message.content })
  for (const call of turn.message.tool_calls ?? []) {
    content.push({ type: 'toolCall', id: call.id, name: call.function.name, arguments: JSON.parse(call.function.arguments) })
  }
  return {
    role: 'assistant', api: model.api, provider: model.provider, model: model.id, content,
    timestamp: Date.now(), stopReason: turn.message.tool_calls?.length ? 'toolUse' : 'stop',
    usage: { input, output, totalTokens: turn.usage?.totalTokens ?? input + output, cacheRead: 0, cacheWrite: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }
  }
}

async function runPiLoop(host: BuildSession): Promise<DriverResult> {
  // No credentials, provider auto-discovery, default Pi tools or nested retries.
  const model: Model<string> = {
    id: host.model, name: host.model, api: 'appgacha', provider: 'appgacha', baseUrl: '',
    reasoning: false, input: ['text'], contextWindow: host.contextTokens, maxTokens: 32768,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  }
  const transcript = piTranscript(message => toAssistant({ message, estimatedTokens: 0 }, model))
  let calls: StreamToolCall[] = []
  let index = 0
  let result: DriverResult | undefined
  let reply: ToolReply | undefined
  let fatal: unknown
  const tools: AgentTool[] = host.tools.map(({ function: spec }) => ({
    ...spec, label: spec.name,
    // Older models omit the optional display summary. Acceptance depends only
    // on the host's own check, never on model-provided text.
    parameters: spec.name === 'finish' ? { ...spec.parameters, required: [] } : spec.parameters,
    async execute(id, args) {
      const call = calls[index]
      if (result || !call || id !== call.id || spec.name !== call.function.name) throw new Error('Unexpected tool order')
      try {
        reply = await host.invoke(call, index, index === calls.length - 1, args as Record<string, unknown>)
        return { content: [{ type: 'text', text: reply.content }], details: undefined, isError: reply.failed }
      } catch (error) {
        // Pi normally converts exceptions into model-visible tool errors.
        // Host cancellation and infrastructure failures must instead stop the run.
        fatal = error
        throw error
      }
    }
  }))

  // This adapter delegates transport, paid-request limits and compaction to the
  // same host session as the compatibility driver. No second model request on exit.
  const stop = Symbol('host stopped before next turn')
  const stream: StreamFn = async (_model, context) => {
    const turn = await host.request(transcript.project(context.messages))
    if ('ok' in turn) { result = turn; throw stop }
    calls = turn.message.tool_calls ?? []
    index = 0
    const response = createAssistantMessageEventStream()
    const assistant = toAssistant(turn, model)
    transcript.remember(assistant, turn.message)
    response.end(assistant)
    return response
  }
  try {
    await runAgentLoop([{ role: 'user', content: host.wish, timestamp: Date.now() }], { messages: [], tools }, {
      model, convertToLlm: messages => messages, toolExecution: 'sequential',
      // Restore host-generated messages (cutoff notices, resumed turns, etc.)
      // alongside the live Pi turns before selecting the model's working set.
      prepareRequest: ({ context }) => ({ context: { ...context, messages: [
        ...context.messages.filter(m => m.role === 'system'),
        ...host.history().map(transcript.restore),
      ] } }),
      transformContext: async messages => focusPiContext(messages),
      beforeToolCall: async ({ toolCall, args }) => {
        // Pi can coerce invalid arguments. Never turn e.g. a missing file body
        // into a string or a scalar into an array on a mutating host operation.
        if (!isDeepStrictEqual(toolCall.arguments, args)) return { block: true, reason: 'Invalid argument types' }
        return undefined
      },
      finishTurn: () => ({ action: result ? 'end' : 'continue' })
    }, event => {
      host.signal.throwIfAborted()
      if (event.type !== 'message_end' || event.message.role !== 'toolResult') return
      if (fatal !== undefined) throw fatal
      const call = calls[index++]
      if (!call || call.id !== event.message.toolCallId) throw new Error('Unexpected Pi tool result')
      // Validation failures may embed the entire source in Pi's diagnostic.
      // Give the model a short actionable error without echoing those arguments.
      result = host.record(call, reply ?? {
        failed: true, content: 'Tool failed: invalid arguments for ' + call.function.name + '. Follow its JSON schema exactly.'
      })
      if (reply) transcript.remember(event.message, host.history().at(-1)!)
      reply = undefined
      if (result && index < calls.length) throw stop
    }, host.signal, stream)
  } catch (error) {
    if (error !== stop) throw error
  }
  if (!result) throw new Error('Pi stopped without a host verdict')
  return result
}
