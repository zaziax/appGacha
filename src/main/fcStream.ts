/** Strict, single-attempt Chat Completions transport. No tools run in this module. */
import { chatCompletionFetch, type AiEndpoint } from './aiChannel'

export interface StreamToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

export interface StreamAssistantMessage {
  role: 'assistant'
  content: string | null
  /** Kept separately for providers requiring reasoning replay with tool results. */
  reasoning_content?: string
  tool_calls?: StreamToolCall[]
}

export interface StreamResult {
  message: StreamAssistantMessage
  /** Output-only fallback estimate; not a cumulative input/output billing total. */
  estimatedTokens: number
  usage?: { promptTokens: number; completionTokens: number; totalTokens: number }
  finishReason?: string
  diagnostics?: StreamDiagnostics
}

/** Counts and fixed reason codes only. Never include tool arguments, names or IDs. */
export interface StreamDiagnostics {
  requestedMaxTokens?: number
  effectiveMaxTokens?: number
  finishReason?: string
  /** UTF-8 transport bytes include SSE framing. Output counts retained UTF-16 code units. */
  recoveryEffort?: 'low'
  receivedBytes?: number
  eventCount?: number
  outputChars?: number
  streamIssue?: 'invalid_json' | 'event_shape' | 'choices_shape' | 'choice_shape' | 'choice_index'
    | 'delta_shape' | 'text_type' | 'late_text' | 'finish_changed'
    | 'wire_bytes' | 'event_chars' | 'event_lines' | 'event_count' | 'output_chars' | 'tool_count'
  contentChars: number
  reasoningChars: number
  toolArgumentChars: number
  toolCalls: number
  toolCallIssue?: 'delta' | 'missing_calls' | 'index_gap' | 'missing_id' | 'duplicate_id' | 'unknown_tool' | 'arguments_json' | 'arguments_object'
  estimatedOutputTokens: number
  usage?: StreamResult['usage']
}

export function isReasoningOnly(diag?: StreamDiagnostics): boolean {
  return !!diag && diag.reasoningChars > 0 && diag.contentChars === 0 && diag.toolCalls === 0 && diag.toolArgumentChars === 0
}

export class HttpError extends Error {
  constructor(public status: number, public body: string) {
    super(`HTTP ${status}`)
    this.name = 'HttpError'
  }
}

export type CompletionStreamErrorCode =
  | 'malformed_event' | 'upstream_error' | 'incomplete_stream'
  | 'stream_limit' | 'truncated' | 'filtered' | 'invalid_tool_call' | 'timeout'

export class CompletionStreamError extends Error {
  constructor(public code: CompletionStreamErrorCode, message: string, public diagnostics?: StreamDiagnostics) {
    super(message)
    this.name = 'CompletionStreamError'
  }
}

export interface StreamOptions {
  maxOutputTokens?: number
  purpose?: 'app_build'
  /** True only after an exhausted turn with no tool calls or final text. */
  reasoningRecovery?: boolean
  onPhase?: (phase: 'reasoning' | 'tool') => void
  /** Optional live display of provider-returned reasoning; kept separate from ordinary content and diagnostic logs. */
  onReasoning?: (accumulatedText: string) => void
  stallTimeoutMs?: number
  hardTimeoutMs?: number
  preserveReasoningContent?: boolean
  /** Set false only for providers that reject the standard usage-stream option. */
  includeUsage?: boolean
}

// Only the native Chat Completions endpoint is known to accept this field.
// Never infer support from a compatible model name served by another host.
function supportsLowEffort(endpoint: AiEndpoint): boolean {
  if (endpoint.kind !== 'direct' || !['deepseek-flash', 'deepseek-v4-flash', 'deepseek-v4-pro'].includes(endpoint.model)) return false
  try {
    const url = new URL(endpoint.baseURL)
    return url.origin === 'https://api.deepseek.com' && /^\/(?:v1\/?)?$/.test(url.pathname)
  } catch { return false }
}

type JsonObject = Record<string, unknown>
const isObject = (value: unknown): value is JsonObject => !!value && typeof value === 'object' && !Array.isArray(value)
function streamError(code: CompletionStreamErrorCode, message: string): never { throw new CompletionStreamError(code, message) }
// A 32K-token response can have one SSE envelope per token. Bound the wire
// independently of retained output, so repeated metadata can't consume its budget.
const MAX_WIRE_BYTES = 64 * 1024 * 1024
const MAX_EVENT_CHARS = 8_000_000
const MAX_OUTPUT_CHARS = 8_000_000
const MAX_EVENTS = 131_072
const MAX_EVENT_LINES = 16_384
const MAX_CALLS = 1024

/** Local checkpoint/tool metadata is never part of the provider protocol. */
function providerMessage(message: unknown): JsonObject {
  if (!isObject(message)) streamError('malformed_event', 'AI request message is not an object')
  const result: JsonObject = {}
  for (const key of ['role', 'content', 'tool_call_id', 'name', 'reasoning_content']) {
    if (message[key] !== undefined) result[key] = message[key]
  }
  if (message.tool_calls !== undefined) {
    if (!Array.isArray(message.tool_calls)) streamError('invalid_tool_call', 'AI request tool-call history is invalid')
    result.tool_calls = message.tool_calls.map(call => {
      if (!isObject(call) || !isObject(call.function)) streamError('invalid_tool_call', 'AI request tool-call history is invalid')
      return { id: call.id, type: call.type, function: { name: call.function.name, arguments: call.function.arguments } }
    })
  }
  return result
}

/**
 * Return an assistant turn only after explicit stream completion and validation.
 * Partial/truncated tool arguments are never returned to the caller for execution.
 */
export async function streamCompletion(
  endpoint: AiEndpoint,
  messages: unknown[],
  tools: unknown[],
  onDelta: (accumulatedText: string) => void,
  externalSignal?: AbortSignal,
  options: StreamOptions = {}
): Promise<StreamResult> {
  if (options.maxOutputTokens !== undefined && (!Number.isSafeInteger(options.maxOutputTokens) || options.maxOutputTokens < 1)) throw new Error('Invalid output token budget')
  externalSignal?.throwIfAborted()
  const controller = new AbortController()
  const onExternalAbort = () => controller.abort(externalSignal?.reason)
  externalSignal?.addEventListener('abort', onExternalAbort, { once: true })
  const hardTimeoutMs = options.hardTimeoutMs ?? 8 * 60_000
  const stallTimeoutMs = options.stallTimeoutMs ?? 60_000
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  let stallTimer: ReturnType<typeof setTimeout> | undefined
  let tailTimer: ReturnType<typeof setTimeout> | undefined
  let diagnostics: () => StreamDiagnostics = () => ({ requestedMaxTokens: options.maxOutputTokens, contentChars: 0, reasoningChars: 0, toolArgumentChars: 0, toolCalls: 0, estimatedOutputTokens: 0 })
  const hardTimer = setTimeout(() => controller.abort(new CompletionStreamError('timeout', 'AI request exceeded its time limit')), hardTimeoutMs)
  const feedWatchdog = () => {
    clearTimeout(stallTimer)
    stallTimer = setTimeout(() => controller.abort(new CompletionStreamError('timeout', 'AI stream stopped responding')), stallTimeoutMs)
  }
  const cancelReader = () => { void reader?.cancel().catch(() => {}) }
  controller.signal.addEventListener('abort', cancelReader, { once: true })
  feedWatchdog()

  try {
    const lowEffort = options.purpose === 'app_build' && options.reasoningRecovery && supportsLowEffort(endpoint)
    const res = await chatCompletionFetch(endpoint, {
      ...(lowEffort ? { reasoning_effort: 'low' } : {}),
      messages: messages.map(providerMessage), tools, temperature: 0.5, stream: true,
      ...(options.maxOutputTokens !== undefined ? { max_tokens: options.maxOutputTokens } : {}),
      ...(endpoint.kind === 'proxy' && options.purpose ? { purpose: options.purpose } : {}),
      ...(options.includeUsage === false ? {} : { stream_options: { include_usage: true } })
    }, { signal: controller.signal, timeout: hardTimeoutMs + 30_000 })
    controller.signal.throwIfAborted()
    if (!res.body) {
      if (!res.ok) throw new HttpError(res.status, '')
      streamError('incomplete_stream', 'AI response has no readable stream')
    }
    reader = res.body.getReader()
    if (!res.ok) {
      // Keep only a bounded business-error body; do not buffer or log raw replies.
      const errorDecoder = new TextDecoder()
      let body = ''
      while (body.length < 1000) {
        const { done, value } = await reader.read()
        controller.signal.throwIfAborted()
        if (done) { body += errorDecoder.decode(); break }
        feedWatchdog()
        body += errorDecoder.decode(value.subarray(0, 4000), { stream: true }).slice(0, 1000 - body.length)
      }
      throw new HttpError(res.status, body.slice(0, 1000))
    }
    const decoder = new TextDecoder()
    let buffer = ''
    let eventData: string[] = []
    let eventType = ''
    let content = ''
    let reasoning = ''
    let receivedBytes = 0
    let eventCount = 0
    let eventChars = 0
    let outputChars = 0
    let streamIssue: StreamDiagnostics['streamIssue']
    function malformed(issue: NonNullable<StreamDiagnostics['streamIssue']>, message: string): never {
      streamIssue = issue
      return streamError('malformed_event', message)
    }
    function limit(issue: NonNullable<StreamDiagnostics['streamIssue']>): never {
      streamIssue = issue
      return streamError('stream_limit', 'AI stream exceeded the host limit for ' + issue)
    }
    function retain(text: string): void {
      if (outputChars + text.length > MAX_OUTPUT_CHARS) limit('output_chars')
      outputChars += text.length
    }
    let sawDone = false
    let finishReason: string | undefined
    let usage: StreamResult['usage']
    const calls = new Map<number, { id: string; name: string; args: string }>()
    const advertisedLimit = Number(res.headers.get('X-AppGacha-Output-Limit'))
    const effectiveMaxTokens = Number.isSafeInteger(advertisedLimit) && advertisedLimit > 0 ? advertisedLimit : undefined
    let toolCallIssue: StreamDiagnostics['toolCallIssue']
    function invalidCall(issue: NonNullable<StreamDiagnostics['toolCallIssue']>, message: string): never {
      toolCallIssue = issue
      return streamError('invalid_tool_call', message)
    }
    diagnostics = () => {
      const toolArgumentChars = [...calls.values()].reduce((sum, call) => sum + call.args.length, 0)
      return { requestedMaxTokens: options.maxOutputTokens, effectiveMaxTokens, finishReason,
        ...(lowEffort ? { recoveryEffort: 'low' as const } : {}),
        receivedBytes, eventCount, outputChars, ...(streamIssue ? { streamIssue } : {}),
        contentChars: content.length, reasoningChars: reasoning.length, toolArgumentChars, toolCalls: calls.size, ...(toolCallIssue ? { toolCallIssue } : {}),
        estimatedOutputTokens: Math.ceil((content.length + reasoning.length + toolArgumentChars) / 3), ...(usage ? { usage } : {}) }
    }
    let phase: 'reasoning' | 'tool' | undefined
    let lastPhaseAt = 0
    // Only actual provider deltas refresh liveness; no timer or SSE keep-alive heartbeat.
    const reportPhase = (next: 'reasoning' | 'tool') => {
      if (phase !== next || Date.now() - lastPhaseAt >= 1000) {
        phase = next; lastPhaseAt = Date.now(); options.onPhase?.(next)
      }
    }
    const allowedNames = new Set(tools.flatMap(tool => isObject(tool) && isObject(tool.function) && typeof tool.function.name === 'string' ? [tool.function.name] : []))

    const appendDelta = (delta: JsonObject) => {
      for (const key of ['content', 'reasoning_content'] as const) {
        const value = delta[key]
        if (value != null && typeof value !== 'string') malformed('text_type', 'AI text delta has an invalid type')
        if (typeof value !== 'string' || !value) continue
        if (finishReason) malformed('late_text', 'AI sent content after the turn finished')
        retain(value)
        if (key === 'content') { content += value; onDelta(content) }
        else { reasoning += value; reportPhase('reasoning'); options.onReasoning?.(reasoning) }
      }
      if (delta.tool_calls == null) return
      if (!Array.isArray(delta.tool_calls)) invalidCall('delta', 'AI tool-call delta is not an array')
      if (delta.tool_calls.length) reportPhase('tool')
      if (delta.tool_calls.length && finishReason) invalidCall('delta', 'AI sent tool calls after the turn finished')
      for (const rawCall of delta.tool_calls) {
        if (!isObject(rawCall)) invalidCall('delta', 'AI tool-call delta is invalid')
        const index = rawCall.index ?? (delta.tool_calls.length === 1 ? 0 : undefined)
        if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0) invalidCall('delta', 'AI tool-call index is invalid')
        if (rawCall.type != null && rawCall.type !== 'function') invalidCall('delta', 'AI tool-call type is unsupported')
        if (calls.size >= MAX_CALLS && !calls.has(index)) limit('tool_count')
        const call = calls.get(index) ?? { id: '', name: '', args: '' }
        if (rawCall.id != null) {
          if (typeof rawCall.id !== 'string' || (call.id && rawCall.id !== call.id)) invalidCall('delta', 'AI tool-call identifier changed')
          if (!call.id) retain(rawCall.id)
          call.id = rawCall.id
        }
        if (rawCall.function != null) {
          if (!isObject(rawCall.function)) invalidCall('delta', 'AI tool-call function is invalid')
          if (rawCall.function.name != null) {
            if (typeof rawCall.function.name !== 'string') invalidCall('delta', 'AI tool name is invalid')
            // Some compatible providers repeat the whole name, others split it.
            if (call.name !== rawCall.function.name) {
              retain(rawCall.function.name)
              call.name += rawCall.function.name
            }
          }
          if (rawCall.function.arguments != null) {
            if (typeof rawCall.function.arguments !== 'string') invalidCall('delta', 'AI tool arguments are not JSON text')
            retain(rawCall.function.arguments)
            call.args += rawCall.function.arguments
          }
        }
        calls.set(index, call)
      }
    }

    const dispatch = () => {
      const payload = eventData.join('\n').trim()
      const type = eventType
      eventData = []
      eventType = ''
      if (type === 'error') streamError('upstream_error', 'AI provider returned a stream error')
      if (!payload) return
      if (++eventCount > MAX_EVENTS) limit('event_count')
      if (payload === '[DONE]') { sawDone = true; return }
      let chunk: unknown
      try { chunk = JSON.parse(payload) } catch { malformed('invalid_json', 'AI stream contains invalid JSON') }
      if (!isObject(chunk)) malformed('event_shape', 'AI stream event is not an object')
      if (chunk.error != null) streamError('upstream_error', 'AI provider returned a stream error')
      if (isObject(chunk.usage)) {
        const input = chunk.usage.prompt_tokens
        const output = chunk.usage.completion_tokens
        const total = chunk.usage.total_tokens
        if (typeof input === 'number' && Number.isSafeInteger(input) && input >= 0 && typeof output === 'number' && Number.isSafeInteger(output) && output >= 0) {
          usage = { promptTokens: input, completionTokens: output, totalTokens: typeof total === 'number' && Number.isSafeInteger(total) && total >= input + output ? total : input + output }
        }
      }
      if (chunk.choices == null) return
      if (!Array.isArray(chunk.choices)) malformed('choices_shape', 'AI choices field is invalid')
      for (const choice of chunk.choices) {
        if (!isObject(choice)) malformed('choice_shape', 'AI choice is invalid')
        if (choice.index != null && choice.index !== 0) malformed('choice_index', 'Multiple AI choices are unsupported')
        if (choice.delta != null) {
          if (!isObject(choice.delta)) malformed('delta_shape', 'AI delta is invalid')
          appendDelta(choice.delta)
        }
        if (choice.finish_reason != null) {
          const reason = choice.finish_reason
          if (reason === 'length') {
            finishReason = 'length'
            // Usage is commonly sent AFTER finish_reason. Drain a bounded tail so
            // accounting/refunds can finish before the driver's next request.
            if (!tailTimer) tailTimer = setTimeout(() => controller.abort(new CompletionStreamError('truncated', 'AI output reached its token limit')), 5000)
            continue
          }
          if (reason === 'content_filter') streamError('filtered', 'AI output was stopped by the provider content filter')
          if (reason !== 'stop' && reason !== 'tool_calls') streamError('incomplete_stream', 'AI returned an unsupported finish reason')
          if (finishReason && finishReason !== reason) malformed('finish_changed', 'AI finish reason changed')
          finishReason = reason
        }
      }
    }

    const processLine = (line: string) => {
      if (!line) { eventChars = 0; dispatch(); return }
      eventChars += line.length + 1
      if (eventChars > MAX_EVENT_CHARS) limit('event_chars')
      if (line.startsWith(':')) return
      const colon = line.indexOf(':')
      const field = colon < 0 ? line : line.slice(0, colon)
      let value = colon < 0 ? '' : line.slice(colon + 1)
      if (value.startsWith(' ')) value = value.slice(1)
      if (field === 'data') {
        if (eventData.length >= MAX_EVENT_LINES) limit('event_lines')
        eventData.push(value)
      } else if (field === 'event') eventType = value
    }
    // Scan each decoded chunk once, including CRLF split across two reads.
    let skipLF = false
    const consume = (text: string) => {
      if (!text) return
      let start = skipLF && text[0] === '\n' ? 1 : 0
      skipLF = false
      const breaks = /\r\n?|\n/g
      breaks.lastIndex = start
      let match: RegExpExecArray | null
      while ((match = breaks.exec(text))) {
        processLine(buffer + text.slice(start, match.index))
        buffer = ''
        if (sawDone) return
        start = breaks.lastIndex
        skipLF = start === text.length && match[0] === '\r'
      }
      if (eventChars + buffer.length + text.length - start > MAX_EVENT_CHARS) limit('event_chars')
      buffer += text.slice(start)
    }

    while (!sawDone) {
      controller.signal.throwIfAborted()
      const { done, value } = await reader.read()
      controller.signal.throwIfAborted()
      if (done) {
        consume(decoder.decode())
        if (!sawDone) {
          if (buffer) processLine(buffer)
          dispatch()
        }
        break
      }
      receivedBytes += value.byteLength
      if (receivedBytes > MAX_WIRE_BYTES) limit('wire_bytes')
      if (!value.byteLength) continue
      feedWatchdog()
      // One network read can contain thousands of events. Bound decoder scratch space.
      for (let offset = 0; offset < value.byteLength && !sawDone; offset += 65536) {
        consume(decoder.decode(value.subarray(offset, offset + 65536), { stream: true }))
      }
    }
    if (finishReason === 'length') streamError('truncated', 'AI output reached its token limit; partial tool calls were discarded')
    if (!sawDone && !finishReason) streamError('incomplete_stream', 'AI stream ended without a completion marker')
    if (!content.trim() && !calls.size) streamError('incomplete_stream', 'AI stream produced no final answer or tool call')
    if (finishReason === 'tool_calls' && !calls.size) invalidCall('missing_calls', 'AI reported tool calls without any calls')

    const seenIds = new Set<string>()
    const toolCalls: StreamToolCall[] = [...calls.entries()].sort(([a], [b]) => a - b).map(([index, call], expected) => {
      if (index !== expected) invalidCall('index_gap', 'AI returned non-contiguous tool-call indices')
      if (!call.id.trim()) invalidCall('missing_id', 'AI omitted a tool-call identifier')
      if (seenIds.has(call.id)) invalidCall('duplicate_id', 'AI reused a tool-call identifier')
      if (!allowedNames.has(call.name)) invalidCall('unknown_tool', 'AI requested an unknown tool')
      let args: unknown
      try { args = JSON.parse(call.args) } catch { invalidCall('arguments_json', 'AI tool arguments are incomplete or invalid JSON') }
      if (!isObject(args)) invalidCall('arguments_object', 'AI tool arguments must be a JSON object')
      seenIds.add(call.id)
      return { id: call.id, type: 'function', function: { name: call.name, arguments: call.args } }
    })
    controller.signal.throwIfAborted()
    return {
      message: {
        role: 'assistant', content: content || null,
        ...(reasoning && options.preserveReasoningContent !== false ? { reasoning_content: reasoning } : {}),
        ...(toolCalls.length ? { tool_calls: toolCalls } : {})
      },
      estimatedTokens: Math.ceil((content.length + reasoning.length + [...calls.values()].reduce((sum, call) => sum + call.args.length, 0)) / 3),
      ...(usage ? { usage } : {}),
      ...(finishReason ? { finishReason } : {}),
      diagnostics: diagnostics()
    }
  } catch (error) {
    const failure = controller.signal.aborted ? controller.signal.reason : error
    if (failure instanceof CompletionStreamError) failure.diagnostics = diagnostics()
    throw failure
  } finally {
    clearTimeout(hardTimer)
    clearTimeout(stallTimer)
    clearTimeout(tailTimer)
    externalSignal?.removeEventListener('abort', onExternalAbort)
    controller.signal.removeEventListener('abort', cancelReader)
    cancelReader()
    reader?.releaseLock()
  }
}
