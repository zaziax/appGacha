import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ stream: vi.fn(), validate: vi.fn(), runtime: vi.fn(), endpoint: vi.fn(), wait: vi.fn(), fetch: vi.fn(), log: vi.fn() }))
vi.mock('../src/main/settings', () => ({ getAiSettings: () => ({ contextTokens: 256_000 }) }))
vi.mock('../src/main/validate', () => ({ validateEgg: mocks.validate }))
vi.mock('../src/main/test', () => ({ testEgg: mocks.runtime }))
vi.mock('../src/main/aiChannel', () => ({ resolveAiEndpoint: mocks.endpoint, chatCompletionFetch: mocks.fetch }))
vi.mock('../src/main/log', () => ({ logLine: mocks.log }))
vi.mock('../src/main/fcStream', async importOriginal => ({ ...await importOriginal<object>(), streamCompletion: mocks.stream }))
vi.mock('../src/main/runtimeScenarios', async importOriginal => ({ ...await importOriginal<object>(), waitForRuntime: mocks.wait }))
import { runBuildDriver } from '../src/main/buildDriver'
import { runPiDriver } from '../src/main/piDriver'
import { runFcDriver, type DriverJob } from '../src/main/fcDriver'
import { CompletionStreamError, HttpError, type StreamResult, type StreamToolCall } from '../src/main/fcStream'
import { checkpointMessages, compactMessages } from '../src/main/fcContext'
import type { RuntimeScenario } from '../src/main/runtimeScenarios'

let root: string
let staging: string
let template: string
let snapshots: NonNullable<DriverJob['resume']>[]
let histories: unknown[][]
let callId = 0

const scenario: RuntimeScenario = { name: 'Start timer', steps: [{ action: 'click', selector: '#start' }, { action: 'assert-change', selector: '#remaining', property: 'text' }] }
const plan = () => toolCall('set_plan', { summary: 'Implement the timer', files: ['app.js'], outcomes: ['Starting the timer changes remaining time'] })
function toolCall(name: string, args: object): StreamToolCall {
  return { id: `call_${++callId}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }
}
function answer(calls: StreamToolCall[], extra: Partial<StreamResult> = {}): StreamResult {
  return { message: { role: 'assistant', content: null, tool_calls: calls }, estimatedTokens: 100, finishReason: 'tool_calls', ...extra }
}
function job(extra: Partial<DriverJob> = {}): DriverJob {
  return {
    wish: 'Build a working timer', stagingDir: staging, templateDir: template, maxRounds: 3, lang: 'en',
    onStage: vi.fn(), onCheckpoint: state => snapshots.push(structuredClone(state)), ...extra
  }
}
function replies(...results: StreamResult[]) {
  mocks.stream.mockImplementation(async (_endpoint, messages) => {
    histories.push(structuredClone(messages))
    const result = results.shift()
    if (!result) throw new Error('Test has no further model replies; no network was called')
    return result
  })
}

/** OpenAI-compatible tool responses must precede the next user/assistant turn. */
function assertLegalHistory(messages: unknown[]) {
  let pending = new Set<string>()
  for (const raw of messages) {
    const message = raw as { role: string; tool_call_id?: string; tool_calls?: StreamToolCall[] }
    if (message.role === 'tool') {
      expect(pending.has(message.tool_call_id!)).toBe(true)
      pending.delete(message.tool_call_id!)
    } else {
      expect([...pending], 'all tool calls must have contiguous replies before the next turn').toEqual([])
      if (message.role === 'assistant') pending = new Set((message.tool_calls ?? []).map(call => call.id))
    }
  }
  expect([...pending]).toEqual([])
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'appgacha-driver-test-'))
  staging = path.join(root, 'egg')
  template = path.join(root, 'template')
  fs.mkdirSync(staging)
  fs.mkdirSync(template)
  fs.writeFileSync(path.join(template, 'EGG_GUIDE.md'), 'Host test guide')
  fs.writeFileSync(path.join(template, 'egg.d.ts'), 'declare const egg: unknown;')
  fs.writeFileSync(path.join(staging, 'index.html'), '<button id="start">Start</button><p id="remaining">25:00</p>')
  snapshots = []
  histories = []
  callId = 0
  for (const mock of Object.values(mocks)) mock.mockReset()
  mocks.endpoint.mockResolvedValue({ kind: 'direct', model: 'test-model', baseURL: 'https://invalid.test', apiKey: 'not-real' })
  mocks.validate.mockReturnValue([])
  mocks.runtime.mockImplementation(async (_directory, options) => ({
    ok: true, blank: false, crashed: false, consoleErrors: [], widgetIssues: [], diagnostics: [],
    coverage: { startup: 'passed', scenarios: options.scenarios.length ? 'passed' : 'not-run' },
    scenarios: options.scenarios.map((s: RuntimeScenario) => ({ name: s.name, ok: true, steps: [] }))
  }))
  mocks.wait.mockResolvedValue(undefined)
})

afterEach(() => {
  // These directories were created by this test, not user projects or application data.
  if (!path.basename(root).startsWith('appgacha-driver-test-') || path.dirname(root) !== os.tmpdir()) throw new Error('Refusing unsafe test cleanup')
  fs.rmSync(root, { recursive: true, force: true })
})

const schedulers = [{ name: 'fc', run: runFcDriver }, { name: 'pi', run: runPiDriver }]

describe.each(schedulers)('$name driver lifecycle without network or Electron windows', ({ run, name }) => {
  it('shows ordinary text alongside tools without forwarding provider reasoning to the feed', async () => {
    const onActivity = vi.fn()
    mocks.stream.mockImplementation(async (_endpoint, _messages, _tools, onContent, _signal, options) => {
      expect(options.onReasoning).toBeUndefined()
      onContent('现在开始实现。')
      const result = answer([plan(), toolCall('write_file', { path: 'app.js', content: 'export const ready = true;' }), toolCall('finish', {})])
      result.message.reasoning_content = '检查入口'
      return result
    })
    await expect(run(job({ onActivity }))).resolves.toMatchObject({ ok: true })
    expect(JSON.stringify(onActivity.mock.calls)).not.toContain('检查入口')
    expect(onActivity).toHaveBeenCalledWith('think', '现在开始实现。', 'think-1')
    const contentIndex = onActivity.mock.calls.findIndex(([, text]) => text === '现在开始实现。')
    const writeIndex = onActivity.mock.calls.findIndex(([type]) => type === 'write')
    expect(writeIndex).toBeGreaterThan(contentIndex)
    expect(JSON.stringify(mocks.log.mock.calls)).not.toContain('检查入口')
  })
  it('shows actual edited excerpt sizes and logs no source or test values', async () => {
    const onActivity = vi.fn()
    replies(answer([plan(), toolCall('write_file', { path: 'app.js', content: 'PRIVATE-ONE\nPRIVATE-TWO' }),
      toolCall('edit_file', { path: 'app.js', old_text: 'PRIVATE-ONE\nPRIVATE-TWO', new_text: 'PRIVATE-THREE\nPRIVATE-FOUR\nPRIVATE-FIVE' }),
      toolCall('finish', { summary: 'Ready' })]))
    await expect(run(job({ onActivity }))).resolves.toMatchObject({ ok: true })
    expect(onActivity).toHaveBeenCalledWith('write', { key: 'feed.edit', params: { path: 'app.js', oldLines: 2, newLines: 3 } })
    expect(mocks.log.mock.calls).toContainEqual(['[fc] tool completed:', expect.objectContaining({ tool: 'edit_file', path: 'app.js', replacedLines: 2, replacementLines: 3, status: 'completed' })])
    expect(JSON.stringify(mocks.log.mock.calls)).not.toContain('PRIVATE')
  })

  it('does not reuse success after an edit or a source change outside file tools', async () => {
    replies(answer([plan(), toolCall('write_file', { path: 'app.js', content: 'one' }), toolCall('check_egg', {})]),
      answer([toolCall('edit_file', { path: 'app.js', old_text: 'one', new_text: 'two' }), toolCall('finish', {})]))
    await expect(run(job())).resolves.toMatchObject({ ok: true })
    expect(mocks.runtime).toHaveBeenCalledTimes(2)
    mocks.runtime.mockClear()
    let request = 0
    mocks.stream.mockImplementation(async () => {
      if (++request === 1) return answer([toolCall('check_egg', {})])
      fs.writeFileSync(path.join(staging, 'app.js'), 'changed outside tool')
      return answer([toolCall('finish', {})])
    })
    await expect(run(job())).resolves.toMatchObject({ ok: true })
    expect(mocks.runtime).toHaveBeenCalledTimes(2)
  })

  it('never reuses a failure and logs failed scenario steps without their values', async () => {
    mocks.runtime.mockResolvedValueOnce({ ok: false, blank: false, crashed: false, consoleErrors: ['PRIVATE-ERROR'], widgetIssues: [], diagnostics: [],
      coverage: { startup: 'passed', scenarios: 'failed' }, scenarios: [{ name: scenario.name, ok: false, steps: [{ action: 'click', ok: false, error: 'PRIVATE-ERROR' }] }] })
    replies(answer([toolCall('check_egg', { scenarios: [scenario] })]), answer([toolCall('finish', {})]))
    await expect(run(job())).resolves.toMatchObject({ ok: true })
    expect(mocks.runtime).toHaveBeenCalledTimes(2)
    expect(JSON.stringify(mocks.log.mock.calls)).not.toContain('PRIVATE-ERROR')
    expect(mocks.log.mock.calls).toContainEqual(['[fc] check completed:', expect.objectContaining({ passed: false, scenarios: [expect.objectContaining({ status: 'failed' })] })])
  })

  it('expires success reuse after 30 seconds and never carries it between runs', async () => {
    const realNow = Date.now()
    let clock = realNow
    const now = vi.spyOn(Date, 'now').mockImplementation(() => clock)
    try {
      let request = 0
      mocks.stream.mockImplementation(async () => {
        if (++request === 1) return answer([toolCall('check_egg', {})])
        clock += 30_001
        return answer([toolCall('finish', {})])
      })
      await expect(run(job())).resolves.toMatchObject({ ok: true })
      expect(mocks.runtime).toHaveBeenCalledTimes(2)
      replies(answer([toolCall('finish', {})]))
      await expect(run(job())).resolves.toMatchObject({ ok: true })
      expect(mocks.runtime).toHaveBeenCalledTimes(3)
    } finally { now.mockRestore() }
  })

  it('rechecks changed scenarios and logs a definition change', async () => {
    const nextScenario = { ...scenario, steps: [...scenario.steps, { action: 'wait' as const, ms: 1 }] }
    replies(answer([toolCall('check_egg', { scenarios: [scenario] })]),
      answer([toolCall('check_egg', { scenarios: [nextScenario], scenario_change_reason: 'Add settling wait' }), toolCall('finish', {})]))
    await expect(run(job())).resolves.toMatchObject({ ok: true })
    expect(mocks.runtime).toHaveBeenCalledTimes(2)
    expect(mocks.log.mock.calls).toContainEqual(['[fc] check completed:', expect.objectContaining({ scenariosChanged: true, reused: false })])
    expect(mocks.runtime.mock.calls[1][1].scenarios).toEqual([nextScenario])
  })

  it('keeps wrap-up guidance in the live prompt and announces it only once', async () => {
    let request = 0
    const onActivity = vi.fn()
    mocks.stream.mockImplementation(async (_endpoint, messages) => {
      request++
      if (request >= 46) expect(JSON.stringify(messages)).toContain('HOST WRAP-UP')
      return answer([request === 48 ? toolCall('finish', {}) : toolCall('list_files', {})])
    })
    await expect(run(job({ onActivity }))).resolves.toMatchObject({ ok: true, turns: 48 })
    expect(onActivity.mock.calls.filter(([, text]) => text?.key === 'feed.wrappingUp')).toHaveLength(1)
  })

  it('nudges a new project once after two discovery turns without blocking more reads or a direct write', async () => {
    replies(answer([toolCall('list_files', {}), toolCall('read_guide', { topic: 'api' })]),
      answer([toolCall('read_file', { path: 'index.html' })]),
      answer([toolCall('read_guide', { topic: 'overview' })]),
      answer([toolCall('write_file', { path: 'main.js', content: 'export {}' }), toolCall('finish', {})]))
    await expect(run(job())).resolves.toMatchObject({ ok: true, stats: { toolErrors: 0, requests: 4 } })
    expect(JSON.stringify(histories[1])).not.toContain('Pick one core interaction')
    expect(JSON.stringify(histories[2].at(-1))).toContain('Pick one core interaction')
    expect(JSON.stringify(histories[3]).match(/Pick one core interaction/g)).toHaveLength(1)
    histories.forEach(assertLegalHistory)
  })

  it('recovers from a pure reasoning cutoff without doubling tokens or replaying discarded text', async () => {
    const actual = await vi.importActual<typeof import('../src/main/fcStream')>('../src/main/fcStream')
    mocks.stream.mockImplementation(actual.streamCompletion)
    const data = (delta: unknown, finish_reason: string) => new Response('data: ' +
      JSON.stringify({ choices: [{ delta, finish_reason }] }) + '\n\ndata: [DONE]\n\n')
    mocks.fetch.mockResolvedValueOnce(data({ reasoning_content: 'DISCARD_PRIVATE' }, 'length'))
      .mockResolvedValueOnce(data({ tool_calls: [{ index: 0, ...toolCall('finish', {}) }] }, 'tool_calls'))
    await expect(run(job())).resolves.toMatchObject({ ok: true, turns: 2 })
    expect(mocks.fetch.mock.calls.map(call => call[1].max_tokens)).toEqual([16384, 16384])
    const messages = mocks.fetch.mock.calls[1][1].messages
    expect(messages.at(-1).content).toContain('one concrete next step')
    expect(JSON.stringify([messages, snapshots, mocks.log.mock.calls])).not.toContain('DISCARD_PRIVATE')
    expect(snapshots.at(-1)).toMatchObject({ truncationRecoveries: 1, outputLimit: 16384 })
  })

  it('pauses on consecutive reasoning-only cutoffs and accounts for both accepted requests', async () => {
    mocks.stream.mockRejectedValue(new CompletionStreamError('truncated', 'length', {
      requestedMaxTokens: 16384, reasoningChars: 45200, contentChars: 0, toolArgumentChars: 0,
      toolCalls: 0, estimatedOutputTokens: 15067
    }))
    await expect(run(job())).resolves.toMatchObject({ ok: false, checkpointed: true, turns: 2, stats: { outputBudgetUsed: 32768 } })
    expect(mocks.stream).toHaveBeenCalledTimes(2)
    expect(mocks.wait).toHaveBeenCalledTimes(1)
    expect(snapshots.at(-1)).toMatchObject({ truncationRecoveries: 1, totalTokens: 32768 })
  })

  it('keeps recovery through reads and writes and restores default effort after a passing check', async () => {
    mocks.stream.mockRejectedValue(new CompletionStreamError('truncated', 'length', {
      reasoningChars: 33000, contentChars: 0, toolArgumentChars: 0, toolCalls: 0, estimatedOutputTokens: 11000
    }))
    await run(job())
    expect(mocks.stream.mock.calls.map(call => call[5].reasoningRecovery)).toEqual([false, true])
    const saved = snapshots.at(-1)!
    expect(saved.reasoningRecovery).toBe(true)
    for (const resume of [saved, { ...saved, reasoningRecovery: undefined }]) {
      mocks.stream.mockReset()
      replies(answer([toolCall('list_files', {})]), answer([toolCall('write_file', { path: 'icon.svg', content: '<svg/>' })]),
        answer([toolCall('check_egg', {})]), answer([toolCall('finish', {})]))
      await expect(run(job({ resume }))).resolves.toMatchObject({ ok: true })
      expect(mocks.stream.mock.calls.map(call => call[5].reasoningRecovery)).toEqual([true, true, true, false])
    }
  })

  it('compacts early discovery and does not let a read replenish a pure reasoning retry', async () => {
    const cutoff = new CompletionStreamError('truncated', 'length', {
      reasoningChars: 48000, contentChars: 0, toolArgumentChars: 0, toolCalls: 0, estimatedOutputTokens: 16000
    })
    fs.writeFileSync(path.join(template, 'EGG_GUIDE.md'), 'a'.repeat(20000))
    const guide = () => answer([toolCall('read_guide', { topic: 'overview' })])
    mocks.stream.mockResolvedValueOnce(guide()).mockResolvedValueOnce(guide()).mockResolvedValueOnce(guide())
      .mockRejectedValueOnce(cutoff).mockResolvedValueOnce(answer([toolCall('list_files', {})])).mockRejectedValueOnce(cutoff)
    await expect(run(job())).resolves.toMatchObject({ ok: false, turns: 6, checkpointed: true })
    const cp = snapshots.at(-1)!
    expect(cp.truncationRecoveries).toBe(1)
    expect(JSON.stringify(cp.messages)).toContain('Build a working timer')
    expect(JSON.stringify(cp.messages)).toContain('Earlier complete tool turns')
    assertLegalHistory(cp.messages)
  })

  it('never retries a host stream limit as an output token cutoff', async () => {
    mocks.stream.mockRejectedValue(new CompletionStreamError('stream_limit', 'wire_bytes'))
    await expect(run(job())).resolves.toMatchObject({ ok: false, checkpointed: true, turns: 1 })
    expect(mocks.stream).toHaveBeenCalledTimes(1)
    expect(mocks.wait).not.toHaveBeenCalled()
  })

  it('recovers a real parsed length event and completes without user intervention or partial writes', async () => {
    const actual = await vi.importActual<typeof import('../src/main/fcStream')>('../src/main/fcStream')
    mocks.stream.mockImplementation(actual.streamCompletion)
    const event = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`
    let request = 0
    mocks.fetch.mockImplementation(async (_endpoint, body) => {
      histories.push(structuredClone(body.messages))
      request++
      if (request === 1) {
        expect(body.max_tokens).toBe(16384)
        return new Response(event({ choices: [{ delta: { tool_calls: [{ index: 0, ...toolCall('write_file', { path: 'partial.js', content: 'DO NOT EXECUTE' }) }] }, finish_reason: 'length' }] }) +
          event({ choices: [], usage: { prompt_tokens: 10000, completion_tokens: 16384, total_tokens: 26384 } }) + 'data: [DONE]\n\n')
      }
      expect(body.max_tokens).toBe(32768)
      expect(fs.existsSync(path.join(staging, 'partial.js'))).toBe(false)
      expect(JSON.stringify(body.messages)).toContain('OUTPUT LIMIT RECOVERY')
      assertLegalHistory(body.messages)
      const calls = [plan(), toolCall('write_file', { path: 'app.js', content: 'export const ready = true;' }), toolCall('finish', { summary: 'Ready' })]
      return new Response(event({ choices: [{ delta: { tool_calls: calls.map((call, index) => ({ index, ...call })) }, finish_reason: 'tool_calls' }] }) + 'data: [DONE]\n\n')
    })
    const onStage = vi.fn()
    await expect(run(job({ onStage }))).resolves.toMatchObject({ ok: true, turns: 2 })
    expect(mocks.fetch).toHaveBeenCalledTimes(2)
    expect(onStage.mock.calls.some(([stage]) => stage === 'fail')).toBe(false)
    expect(fs.readFileSync(path.join(staging, 'app.js'), 'utf8')).toContain('ready')
    expect(snapshots.at(-1)?.truncationRecoveries).toBe(1)
    expect(snapshots.at(-1)!.totalTokens).toBeGreaterThanOrEqual(16384)
  })

  it('preserves completed files and stops after three bounded automatic recoveries', async () => {
    mocks.stream.mockResolvedValueOnce(answer([plan(), toolCall('write_file', { path: 'done.js', content: 'export const done = 1;' })]))
      .mockRejectedValue(new CompletionStreamError('truncated', 'length'))
    await expect(run(job())).resolves.toMatchObject({ ok: false, checkpointed: true })
    expect(mocks.stream).toHaveBeenCalledTimes(5) // initial completed turn + length + 3 recoveries
    expect(mocks.wait).toHaveBeenCalledTimes(3)
    expect(fs.readFileSync(path.join(staging, 'done.js'), 'utf8')).toContain('done = 1')
    expect(snapshots.at(-1)).toMatchObject({ truncationRecoveries: 3, outputLimit: 32768 })
    for (const snapshot of snapshots) assertLegalHistory(snapshot.messages)
  })

  it('saves an actionable note on malformed calls for manual resume without retrying or retaining response text', async () => {
    mocks.stream.mockRejectedValueOnce(new CompletionStreamError('invalid_tool_call', 'PRIVATE_INPUT', {
      contentChars: 0, reasoningChars: 0, toolArgumentChars: 41, toolCalls: 1, estimatedOutputTokens: 14, toolCallIssue: 'arguments_json'
    }))
    await expect(run(job())).resolves.toMatchObject({ ok: false, checkpointed: true })
    expect(mocks.stream).toHaveBeenCalledTimes(1)
    const saved = snapshots.at(-1)!
    expect(JSON.stringify(saved.messages)).toContain('arguments_json')
    expect(JSON.stringify([saved, mocks.log.mock.calls])).not.toContain('PRIVATE_INPUT')
    expect(saved.totalTokens).toBe(14)
    assertLegalHistory(saved.messages)
  })

  it('does not increase an already credit-limited request and counts the failed output', async () => {
    mocks.stream.mockRejectedValueOnce(new CompletionStreamError('truncated', 'length', {
      requestedMaxTokens: 16384, effectiveMaxTokens: 4096, contentChars: 2, reasoningChars: 0,
      toolArgumentChars: 0, toolCalls: 0, estimatedOutputTokens: 1
    })).mockResolvedValueOnce(answer([plan(), toolCall('finish', { summary: 'Ready' })]))
    await expect(run(job())).resolves.toMatchObject({ ok: true })
    expect(mocks.stream.mock.calls[1][5].maxOutputTokens).toBe(16384)
    expect(snapshots.at(-1)!.totalTokens).toBeGreaterThanOrEqual(4096)
  })

  it('does not issue a recovery request after user cancellation', async () => {
    const caller = new AbortController()
    mocks.stream.mockRejectedValueOnce(new CompletionStreamError('truncated', 'length'))
    mocks.wait.mockImplementationOnce(async () => caller.abort())
    await expect(run(job({ signal: caller.signal }))).resolves.toMatchObject({ ok: false, error: { key: 'err.cancelled' } })
    expect(mocks.stream).toHaveBeenCalledTimes(1)
  })

  it('persists exhausted recovery count through resume instead of starting a new loop', async () => {
    mocks.stream.mockRejectedValue(new CompletionStreamError('truncated', 'length'))
    await expect(run(job({ resume: { messages: [], turns: 4, rounds: 1, totalTokens: 10000,
      truncationRecoveries: 3, outputLimit: 32768 } }))).resolves.toMatchObject({ ok: false, checkpointed: true })
    expect(mocks.stream).toHaveBeenCalledTimes(1)
    expect(mocks.wait).not.toHaveBeenCalled()
  })

  it('counts length failures toward the output budget and never runs another paid turn beyond it', async () => {
    mocks.stream.mockResolvedValueOnce(answer([plan()], { estimatedTokens: 299000 }))
      .mockRejectedValueOnce(new CompletionStreamError('truncated', 'length'))
    await expect(run(job())).resolves.toMatchObject({ ok: false, error: { key: 'err.tokenBudget' } })
    expect(mocks.stream.mock.calls[1][5].maxOutputTokens).toBe(1000)
    expect(mocks.stream).toHaveBeenCalledTimes(2)
  })
  it('runs set_plan → write_file → finish and checkpoints valid tool history after every action', async () => {
    replies(answer([plan(), toolCall('write_file', { path: 'app.js', content: 'export const timer = true;' }), toolCall('finish', { summary: 'Ready' })]))
    const result = await run(job())
    expect(result).toMatchObject({ ok: true, turns: 1, verification: { level: 'startup', scenariosPassed: 0 } })
    expect(fs.readFileSync(path.join(staging, 'app.js'), 'utf8')).toBe('export const timer = true;')
    expect(mocks.runtime).toHaveBeenCalledTimes(1)
    expect(snapshots.length).toBeGreaterThanOrEqual(4)
    for (const snapshot of snapshots) assertLegalHistory(snapshot.messages)
  })

  it('rejects a non-terminal finish instead of silently dropping later writes in the batch', async () => {
    replies(
      answer([plan(), toolCall('finish', { summary: 'Too early' }), toolCall('write_file', { path: 'app.js', content: 'export const included = true;' })]),
      answer([toolCall('finish', { summary: 'Now complete' })])
    )
    const result = await run(job())
    expect(result).toMatchObject({ ok: true, turns: 2 })
    expect(fs.readFileSync(path.join(staging, 'app.js'), 'utf8')).toContain('included')
    expect(mocks.runtime).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(histories[1])).toContain('finish must be the last tool')
    for (const snapshot of snapshots) assertLegalHistory(snapshot.messages)
  })

  it('does not execute tool calls returned after cancellation', async () => {
    const caller = new AbortController()
    mocks.stream.mockImplementationOnce(async () => {
      caller.abort()
      return answer([plan(), toolCall('write_file', { path: 'late.js', content: 'late' })])
    })
    const result = await run(job({ signal: caller.signal }))
    expect(result).toMatchObject({ ok: false, error: { key: 'err.cancelled' }, checkpointed: true })
    expect(fs.existsSync(path.join(staging, 'late.js'))).toBe(false)
    expect(mocks.runtime).not.toHaveBeenCalled()
    expect(mocks.stream).toHaveBeenCalledTimes(1)
  })

  it('does not resolve a provider for an already cancelled task', async () => {
    const caller = new AbortController()
    caller.abort()
    await expect(run(job({ signal: caller.signal }))).resolves.toMatchObject({ ok: false, error: { key: 'err.cancelled' } })
    expect(mocks.endpoint).not.toHaveBeenCalled()
    expect(mocks.stream).not.toHaveBeenCalled()
  })

  it('does not perform the next paid attempt when cancelled during a 429 backoff', async () => {
    const caller = new AbortController()
    mocks.stream.mockRejectedValueOnce(new HttpError(429, 'rejected'))
    mocks.wait.mockImplementationOnce(async () => caller.abort())
    await expect(run(job({ signal: caller.signal }))).resolves.toMatchObject({ ok: false, error: { key: 'err.cancelled' }, checkpointed: true })
    expect(mocks.stream).toHaveBeenCalledTimes(1)
    expect(mocks.wait).toHaveBeenCalledTimes(1)
  })

  it('does not execute a later tool if cancellation occurs between actions', async () => {
    const caller = new AbortController()
    replies(answer([plan(), toolCall('write_file', { path: 'not-written.js', content: 'not written' })]))
    const result = await run(job({ signal: caller.signal, onActivity: type => { if (type === 'think') caller.abort() } }))
    expect(result).toMatchObject({ ok: false, error: { key: 'err.cancelled' }, checkpointed: true })
    expect(fs.existsSync(path.join(staging, 'not-written.js'))).toBe(false)
    assertLegalHistory(snapshots.at(-1)!.messages)
  })

  it('does not accept a verification that resolves successfully after cancellation', async () => {
    const caller = new AbortController()
    replies(answer([toolCall('finish', { summary: 'Ready' })]))
    mocks.runtime.mockImplementationOnce(async () => {
      caller.abort()
      return { ok: true, coverage: { startup: 'passed', scenarios: 'not-run' }, scenarios: [] }
    })
    const result = await run(job({ signal: caller.signal }))
    expect(result).toMatchObject({ ok: false, error: { key: 'err.cancelled' }, checkpointed: true })
    assertLegalHistory(snapshots.at(-1)!.messages)
  })

  it('checkpoints incomplete streams without blindly repeating accepted requests', async () => {
    mocks.stream.mockRejectedValueOnce(new CompletionStreamError('incomplete_stream', 'missing marker'))
    const result = await run(job())
    expect(result).toMatchObject({ ok: false, checkpointed: true })
    expect(String(result.error)).toContain('incomplete_stream')
    expect(mocks.stream).toHaveBeenCalledTimes(1)
    expect(mocks.wait).not.toHaveBeenCalled()
  })

  it('does not retry unknown transport errors or HTTP 402', async () => {
    mocks.stream.mockRejectedValueOnce(new Error('connection lost after acceptance'))
    await expect(run(job())).resolves.toMatchObject({ ok: false, checkpointed: true })
    expect(mocks.stream).toHaveBeenCalledTimes(1)
    mocks.stream.mockReset().mockRejectedValueOnce(new HttpError(402, 'credits'))
    await expect(run(job())).resolves.toMatchObject({ ok: false, error: { key: 'err.insufficientCredits' }, checkpointed: true })
    expect(mocks.stream).toHaveBeenCalledTimes(1)
  })

  it.each([403, 409, 500, 502, 503])('does not repeat an uncertain or rejected HTTP %s request', async status => {
    mocks.stream.mockRejectedValueOnce(new HttpError(status, 'bounded business error'))
    await expect(run(job())).resolves.toMatchObject({ ok: false, checkpointed: true })
    expect(mocks.stream).toHaveBeenCalledTimes(1)
    expect(mocks.wait).not.toHaveBeenCalled()
  })

  it('retries explicitly rejected 429s only, and never exceeds three attempts', async () => {
    mocks.stream.mockRejectedValue(new HttpError(429, 'rate limit'))
    const result = await run(job())
    expect(result.ok).toBe(false)
    expect(mocks.stream).toHaveBeenCalledTimes(3)
    expect(mocks.wait).toHaveBeenCalledTimes(2)
  })

  it('writes custom entry points without a plan and keeps the workspace boundary', async () => {
    replies(
      answer([toolCall('write_file', { path: 'scene/view.js', content: 'export const ready = true;' }),
        toolCall('write_file', { path: 'data/private.js', content: 'bad' }),
        toolCall('write_file', { path: '../outside.js', content: 'bad' }),
        toolCall('write_file', { path: 'base.css', content: 'bad' })]),
      answer([toolCall('finish', { summary: 'Ready' })])
    )
    await expect(run(job())).resolves.toMatchObject({ ok: true, stats: { toolErrors: 3 } })
    expect(fs.readFileSync(path.join(staging, 'scene/view.js'), 'utf8')).toContain('export const ready')
    for (const file of ['data/private.js', '../outside.js', 'base.css']) expect(fs.existsSync(path.join(staging, file))).toBe(false)
    expect(JSON.stringify(histories[1])).not.toContain('Call set_plan')
    expect(mocks.runtime).toHaveBeenCalledTimes(1)
  })

  it('exposes host references on demand and accepts a summary-only optional plan', async () => {
    replies(
      answer([toolCall('read_guide', { topic: 'overview' }), toolCall('read_guide', { topic: 'api' }),
        toolCall('set_plan', { summary: 'Decide the layout from the task' })]),
      answer([toolCall('finish', { summary: 'Ready' })])
    )
    await expect(run(job({ wish: 'online calendar' }))).resolves.toMatchObject({ ok: true, stats: { toolErrors: 0 } })
    const initial = JSON.stringify(histories[0])
    expect(initial).not.toContain('Host test guide')
    expect(initial).not.toContain('declare const egg')
    expect(initial).not.toContain('net-lan/sync-pattern')
    expect(JSON.stringify(histories[1])).toContain('Host test guide')
    expect(JSON.stringify(histories[1])).toContain('declare const egg')
  })

  it('reports layout as observations and lets the agent refine an already passing app', async () => {
    const initialLayout = { viewportWidth: 500, viewportHeight: 400, overflowY: 41, controlsOutsideViewport: 1 }
    mocks.runtime.mockResolvedValue({ ok: true, coverage: { startup: 'passed' }, scenarios: [], initialLayout })
    replies(
      answer([toolCall('check_egg', {})]),
      answer([toolCall('write_file', { path: 'adjust.css', content: 'main{gap:8px}' }), toolCall('finish', {})])
    )
    await expect(run(job())).resolves.toMatchObject({ ok: true })
    expect(histories[1]).toContainEqual(expect.objectContaining({ role: 'tool', content: expect.stringContaining('"overflowY":41') }))
    expect(JSON.stringify(histories[1])).not.toContain('do not add optional polish')
    expect(mocks.runtime).toHaveBeenCalledTimes(2)
  })

  it('retains scenarios, reruns explicit checks, and reuses a fresh success on finish', async () => {
    replies(
      answer([plan(), toolCall('check_egg', { scenarios: [scenario] })]),
      answer([toolCall('check_egg', {}), toolCall('finish', { summary: 'Ready' })])
    )
    const result = await run(job())
    expect(result).toMatchObject({ ok: true, verification: { level: 'scenarios', scenariosPassed: 1 } })
    expect(mocks.runtime).toHaveBeenCalledTimes(2)
    for (const [, options] of mocks.runtime.mock.calls) expect(options.scenarios).toEqual([scenario])
  })

  it('rejects silent removal of regression scenarios', async () => {
    replies(answer([plan(), toolCall('check_egg', { scenarios: [scenario] })]), answer([toolCall('check_egg', { scenarios: [] }), toolCall('finish', { summary: 'Ready' })]))
    await expect(run(job())).resolves.toMatchObject({ ok: true, verification: { level: 'scenarios' } })
    expect(mocks.runtime).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(snapshots.at(-1)?.messages)).toContain('scenario_change_reason')
    expect(mocks.runtime.mock.calls.at(-1)?.[1].scenarios).toEqual([scenario])
  })

  it('does not allow a reason to erase a failing regression without fixing code', async () => {
    mocks.runtime.mockImplementation(async (_dir, options) => ({ ok: !options.scenarios.length,
      coverage: { startup: 'passed', scenarios: options.scenarios.length ? 'failed' : 'not-run' },
      scenarios: options.scenarios.map((s: RuntimeScenario) => ({ name: s.name, ok: false, steps: [] })),
      diagnostics: [], consoleErrors: [], widgetIssues: [], blank: false, crashed: false }))
    replies(answer([plan(), toolCall('check_egg', { scenarios: [scenario] })]),
      answer([toolCall('check_egg', { scenarios: [], scenario_change_reason: 'Testing is inconvenient' }), toolCall('finish', {})]))
    const result = await run(job())
    expect(result.ok).toBe(false)
    expect(mocks.runtime.mock.calls.every(([, options]) => options.scenarios.length === 1)).toBe(true)
  })

  it('stops repeated identical failures and does not execute remaining tool calls', async () => {
    mocks.validate.mockReturnValue([{ file: 'app.js', message: 'Missing module' }])
    replies(answer([plan(), toolCall('check_egg', {}), toolCall('check_egg', {}), toolCall('check_egg', {}), toolCall('write_file', { path: 'never.js', content: 'never' })]))
    const result = await run(job())
    expect(result).toMatchObject({ ok: false, checkpointed: true })
    expect(String(result.error)).toContain('same verification failure')
    expect(fs.existsSync(path.join(staging, 'never.js'))).toBe(false)
    expect(mocks.stream).toHaveBeenCalledTimes(1)
    assertLegalHistory(snapshots.at(-1)!.messages)
  })

  it('recognizes an unchanged runtime failure across fresh isolated fixture identities', async () => {
    let attempt = 0
    mocks.runtime.mockImplementation(async () => {
      const url = `egg://test-00000000-0000-4000-8000-${String(++attempt).padStart(12, '0')}/src/timer.js`
      return { ok: false, blank: false, crashed: false, widgetIssues: [], scenarios: [],
        coverage: { startup: 'failed', scenarios: 'not-run' },
        diagnostics: [{ kind: 'exception', source: 'runtime', message: `ReferenceError: missing is not defined\n    at ${url}:5:1`, url, line: 5 }],
        consoleErrors: [`exception: ReferenceError: missing is not defined [${url}:5]`] }
    })
    replies(...Array.from({ length: 5 }, () => answer([toolCall('check_egg', {})])))
    const result = await run(job())
    expect(result).toMatchObject({ ok: false, checkpointed: true })
    expect(String(result.error)).toContain('same verification failure')
    expect(mocks.stream).toHaveBeenCalledTimes(3)
    expect(mocks.runtime).toHaveBeenCalledTimes(3)
  })

  it('resumes from current workspace with restored scenarios and allows an immediate edit', async () => {
    fs.writeFileSync(path.join(staging, 'app.js'), 'export const preserved = true;')
    const savedCall = toolCall('check_egg', { scenarios: [scenario] })
    const resume = {
      messages: [{ role: 'system', content: 'old policy' }, { role: 'user', content: 'old stale file list' },
        answer([savedCall]).message, { role: 'tool', tool_call_id: savedCall.id, content: 'passed', _tool: 'check_egg' }],
      turns: 10, rounds: 2, totalTokens: 2000
    }
    replies(answer([toolCall('edit_file', { path: 'app.js', old_text: 'true', new_text: 'false' }), toolCall('finish', { summary: 'Ready' })]))
    const result = await run(job({ resume }))
    expect(result).toMatchObject({ ok: true, turns: 11, verification: { level: 'scenarios' } })
    expect(fs.readFileSync(path.join(staging, 'app.js'), 'utf8')).toBe('export const preserved = false;')
    expect(mocks.runtime).toHaveBeenCalledTimes(2)
    expect(mocks.runtime.mock.calls[0][1].scenarios).toEqual([scenario])
    expect(JSON.stringify(histories[0])).not.toContain('old stale file list')
    expect(JSON.stringify(histories[0])).toContain('app.js')
    assertLegalHistory(histories[0])
  })

  it('treats explicit resume scenarios as authoritative over obsolete history, including an empty list', async () => {
    const oldCall = toolCall('check_egg', { scenarios: [scenario] })
    const messages = [{ role: 'system', content: 'old' }, { role: 'user', content: 'old' }, answer([oldCall]).message,
      { role: 'tool', tool_call_id: oldCall.id, content: 'passed', _tool: 'check_egg' }]
    replies(answer([toolCall('finish', { summary: 'Ready' })]))
    const result = await run(job({ resume: { messages, turns: 1, rounds: 1, totalTokens: 100, scenarios: [] } }))
    expect(result).toMatchObject({ ok: true, verification: { level: 'startup' }, scenarios: [] })
    expect(mocks.runtime.mock.calls[0][1].scenarios).toEqual([])
    expect(snapshots.at(-1)?.scenarios).toEqual([])
  })

  it('keeps real total usage separate from the existing output soft budget', async () => {
    replies(answer([plan()], { usage: { promptTokens: 1_800_000, completionTokens: 100, totalTokens: 1_800_100 } }), answer([toolCall('finish', { summary: 'Ready' })]))
    await expect(run(job())).resolves.toMatchObject({
      ok: true, turns: 2,
      stats: { driver: name, channel: 'direct', requests: 2, responsesWithUsage: 1,
        reportedInput: 1_800_000, reportedOutput: 100, outputBudgetUsed: 200, toolResults: 2, toolErrors: 0 }
    })
    expect(snapshots.at(-1)?.totalTokens).toBe(200)
  })

  it('stops after three identical dependency failures and never publishes the broken backend', async () => {
    const onStage = vi.fn()
    fs.mkdirSync(path.join(staging, 'backend-src'))
    replies(...Array.from({ length: 3 }, () => answer([toolCall('finish', {})])))
    expect(await run(job({ onStage }))).toMatchObject({ ok: false, checkpointed: true, turns: 3 })
    expect(onStage).toHaveBeenCalledWith('clack', { key: 'feed.dependencies' })
    expect(mocks.runtime).not.toHaveBeenCalled()
    expect(mocks.stream).toHaveBeenCalledTimes(3)
    expect(JSON.stringify(histories[2])).toContain('dependencies')
  })

  it('stops the next call when the existing output soft budget is exhausted', async () => {
    replies(answer([plan()], { estimatedTokens: 300_001 }))
    await expect(run(job())).resolves.toMatchObject({ ok: false, error: { key: 'err.tokenBudget' }, checkpointed: true })
    expect(mocks.stream).toHaveBeenCalledTimes(1)
  })
})

describe.each(schedulers)('$name checkpoint review regressions', ({ run }) => {
  it('repairs incomplete older tool batches without changing the original history', () => {
    const first = toolCall('read_file', { path: 'app.js' })
    const second = toolCall('check_egg', {})
    const history = [{ role: 'system', content: 'system' }, { role: 'user', content: 'request' },
      answer([first]).message, { role: 'user', content: 'Historical interruption' },
      answer([second]).message, { role: 'tool', tool_call_id: second.id, content: 'passed', _tool: 'check_egg' }]
    const checkpoint = checkpointMessages(history)
    assertLegalHistory(checkpoint)
    expect(history).toHaveLength(6)
    expect(checkpoint).toHaveLength(7)
  })

  it('fills interrupted tool replies before any later user message', () => {
    const first = toolCall('check_egg', {})
    const second = toolCall('write_file', { path: 'x.js', content: 'x' })
    const messages = [{ role: 'system', content: 'system' }, { role: 'user', content: 'request' },
      answer([first, second]).message, { role: 'tool', tool_call_id: first.id, content: 'failed', _tool: 'check_egg' },
      { role: 'user', content: 'Paused after repeated failure' }]
    assertLegalHistory(checkpointMessages(messages))
  })

  it('does not lose accepted regression scenarios across history compression and resume', async () => {
    const checked = toolCall('check_egg', { scenarios: [scenario] })
    replies(answer([plan(), checked]))
    await expect(run(job())).resolves.toMatchObject({ ok: false, checkpointed: true })
    const savedState = snapshots.at(-1)!
    expect(savedState.scenarios).toEqual([scenario])
    const history: unknown[] = [{ role: 'system', content: 'system' }, { role: 'user', content: 'request' }, answer([checked]).message,
      { role: 'tool', tool_call_id: checked.id, content: 'passed', _tool: 'check_egg' }]
    for (let i = 0; i < 6; i++) {
      const call = toolCall('write_file', { path: 'x.js', content: 'x'.repeat(2500) })
      history.push(answer([call]).message, { role: 'tool', tool_call_id: call.id, content: 'written', _tool: 'write_file' })
    }
    compactMessages(history, 7000, 'en')
    expect(JSON.stringify(history)).not.toContain('Start timer')
    mocks.runtime.mockClear()
    replies(answer([toolCall('finish', { summary: 'Ready' })]))
    await expect(run(job({ resume: { ...savedState, messages: checkpointMessages(history) } }))).resolves.toMatchObject({ ok: true, verification: { level: 'scenarios' } })
    expect(mocks.runtime.mock.calls[0][1].scenarios).toEqual([scenario])
  })
})

describe('build driver selection and Pi tool validation', () => {
  afterEach(() => vi.unstubAllEnvs())

  it('uses Pi by default, rejects coercion and continues with the next safe action', async () => {
    vi.stubEnv('APPGACHA_BUILD_DRIVER', undefined)
    replies(answer([plan(), toolCall('write_file', { path: 'bad.js', content: 123 }),
      toolCall('write_file', { path: 'good.js', content: 'export const ready = true' })]),
    answer([toolCall('finish', {})]))
    const result = await runBuildDriver(job())
    expect(result).toMatchObject({ ok: true, stats: { driver: 'pi', toolErrors: 1, toolResults: 4 } })
    expect(fs.existsSync(path.join(staging, 'bad.js'))).toBe(false)
    expect(fs.existsSync(path.join(staging, 'good.js'))).toBe(true)
    expect(JSON.stringify(histories[1])).toContain('invalid arguments for write_file')
    assertLegalHistory(histories[1])
  })

  it('allows an explicit fallback on resume but never repeats a failed paid request automatically', async () => {
    vi.stubEnv('APPGACHA_BUILD_DRIVER', 'pi')
    mocks.stream.mockRejectedValueOnce(new HttpError(402, 'insufficient credits'))
    const failed = await runBuildDriver(job())
    expect(failed).toMatchObject({ ok: false, checkpointed: true, stats: { driver: 'pi', requests: 1 } })
    expect(mocks.stream).toHaveBeenCalledTimes(1)
    vi.stubEnv('APPGACHA_BUILD_DRIVER', 'fc')
    replies(answer([plan(), toolCall('finish', {})]))
    expect(await runBuildDriver(job({ resume: snapshots.at(-1)! }))).toMatchObject({ ok: true, stats: { driver: 'fc' } })
    expect(mocks.stream).toHaveBeenCalledTimes(2)
  })
})

describe('Pi working context and disposable experiments', () => {
  it('uses Pi-selected turns for real requests, retaining the contract, latest test batch and exact provider replay', async () => {
    const read = answer([toolCall('read_guide', { topic: 'overview' })])
    const checked = answer([plan(), toolCall('check_egg', { scenarios: [scenario] })])
    checked.message.reasoning_content = 'fixture-provider-replay'
    replies(read, checked, answer([toolCall('focus_context', { note: 'Check button spacing next.' })]), answer([toolCall('finish', {})]))
    expect(await runPiDriver(job())).toMatchObject({ ok: true, verification: { scenariosPassed: 1 } })
    expect(JSON.stringify(histories[2])).toContain('Host test guide')
    const last = JSON.stringify(histories[3])
    expect(last).not.toContain('Host test guide')
    for (const part of ['Check button spacing next.', 'Build a working timer', 'fixture-provider-replay', 'Start timer', 'Implement the timer']) expect(last).toContain(part)
    assertLegalHistory(histories[3])
    expect(snapshots.at(-1)?.scenarios).toEqual([scenario])
  })

  it('retires only stale pure reads and preserves failed handoffs', async () => {
    fs.writeFileSync(path.join(staging, 'old.js'), 'const staleString = 0')
    replies(answer([toolCall('read_file', { path: 'old.js' })]),
      answer([toolCall('write_file', { path: 'old.js', content: 'const currentString = 1' })]),
      answer([toolCall('focus_context', { note: '  ' })]), answer([toolCall('finish', {})]))
    expect(await runPiDriver(job())).toMatchObject({ ok: true, stats: { toolErrors: 1 } })
    expect(JSON.stringify(histories[1])).toContain('staleString')
    expect(JSON.stringify(histories[3])).not.toContain('staleString')
    expect(JSON.stringify(histories[3])).toContain('currentString')
    assertLegalHistory(histories[3])
  })

  it('does not treat an experiment as a check or a source edit', async () => {
    replies(answer([toolCall('probe_egg', { script: 'return {passed: true}' })]), answer([toolCall('finish', {})]))
    expect(await runPiDriver(job())).toMatchObject({ ok: true, verification: { level: 'startup', scenariosPassed: 0 } })
    expect(mocks.runtime).toHaveBeenCalledTimes(2)
    expect(mocks.runtime.mock.calls[0][1].probe).toBeDefined()
    expect(mocks.runtime.mock.calls[1][1].probe).toBeUndefined()
    expect(JSON.stringify(histories[1])).toContain('experiment')
  })
})
