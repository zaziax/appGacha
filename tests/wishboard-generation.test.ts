import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocked = vi.hoisted(() => ({ stream: vi.fn() }))
vi.mock('../src/main/aiChannel', () => ({ resolveAiEndpoint: async () => ({ kind: 'direct', model: 'test', apiKey: 'secret' }) }))
vi.mock('../src/main/fcStream', async importOriginal => ({ ...await importOriginal<typeof import('../src/main/fcStream')>(), streamCompletion: mocked.stream }))
vi.mock('../src/main/log', () => ({ logLine: vi.fn() }))

import { generateBoardModule } from '../src/main/wishboardGenerate'
import { CompletionStreamError, HttpError } from '../src/main/fcStream'
import type { BoardDocument } from '../src/main/wishboardStore'

const cell = { id: 'woodfish', x: 0, y: 0, width: 3, height: 4, wish: '一个木鱼玩具' }
const document: BoardDocument = {
  config: { version: 1, revision: 0, active: 'home', pages: [{ id: 'home', name: 'Wishboard', cells: [cell] }] },
  modules: {}, data: {},
}
const candidate = {
  name: 'Wooden fish', inputs: {}, outputs: {}, connections: [], html: '<button id="tap">Tap</button>', css: '', js: 'window.board.ready()',
  scenarios: [{ name: 'tap button', steps: [{ action: 'assert', selector: '#tap', property: 'text', equals: 'Tap' }] }],
}
const success = () => ({ message: { role: 'assistant', content: JSON.stringify(candidate) }, finishReason: 'stop' })
const truncated = (effective?: number) => new CompletionStreamError('truncated', 'AI output reached its token limit', {
  requestedMaxTokens: 16384, effectiveMaxTokens: effective, finishReason: 'length', contentChars: 100,
  reasoningChars: 40000, toolArgumentChars: 0, toolCalls: 0, estimatedOutputTokens: 16384,
})

beforeEach(() => { mocked.stream.mockReset() })

describe('Wishboard generation output limit recovery', () => {
  it('retries with a larger budget and checks only a complete fresh response', async () => {
    const phases = vi.fn(), check = vi.fn()
    mocked.stream.mockRejectedValueOnce(truncated()).mockResolvedValueOnce(success())
    await expect(generateBoardModule(document, cell, cell.wish, 'zh', new AbortController().signal, check, phases)).resolves.toEqual(candidate)
    expect(mocked.stream.mock.calls.map(call => call[5].maxOutputTokens)).toEqual([16384, 32768])
    expect(check).toHaveBeenCalledTimes(1)
    expect(phases).toHaveBeenCalledWith(expect.objectContaining({ phase: 'recovering', activity: 'recovering' }))
    const messages = mocked.stream.mock.calls[1][1]
    expect(JSON.parse(messages[1].content).wish).toBe(cell.wish)
    expect(messages.at(-1).content).toContain('complete module JSON from the beginning')
    expect(messages.some((message: any) => message.role === 'assistant')).toBe(false)
  })

  it('accounts for an upstream effective limit instead of assuming a larger request is accepted', async () => {
    mocked.stream.mockRejectedValueOnce(truncated(8192)).mockResolvedValueOnce(success())
    await generateBoardModule(document, cell, cell.wish, 'en', new AbortController().signal, vi.fn())
    expect(mocked.stream.mock.calls.map(call => call[5].maxOutputTokens)).toEqual([16384, 16384])
    expect(mocked.stream.mock.calls[1][1].at(-1).content).toContain('8192')
  })

  it('keeps the original budget and stops after a repeated reasoning-only cutoff', async () => {
    const error = truncated()
    error.diagnostics!.contentChars = 0
    mocked.stream.mockRejectedValue(error)
    await expect(generateBoardModule(document, cell, cell.wish, 'zh', new AbortController().signal, vi.fn()))
      .rejects.toThrow('wishboard.outputLimit')
    expect(mocked.stream.mock.calls.map(call => call[5].maxOutputTokens)).toEqual([16384, 16384])
  })

  it('stops after bounded recovery and returns a translatable error', async () => {
    const check = vi.fn()
    mocked.stream.mockImplementation(async () => { throw truncated() })
    const error = await generateBoardModule(document, cell, cell.wish, 'zh', new AbortController().signal, check).catch(error => error)
    expect(error.message).toBe('wishboard.outputLimit')
    expect(mocked.stream.mock.calls.length).toBe(3)
    expect(check.mock.calls.length).toBe(0)
  })

  it('honors cancellation during recovery without issuing another request', async () => {
    const controller = new AbortController()
    mocked.stream.mockRejectedValueOnce(truncated())
    await expect(generateBoardModule(document, cell, cell.wish, 'zh', controller.signal, vi.fn(), progress => {
      if (progress.phase === 'recovering') controller.abort()
    })).rejects.toHaveProperty('name', 'AbortError')
    expect(mocked.stream).toHaveBeenCalledTimes(1)
  })

  it('preserves the validation repair loop after an output recovery', async () => {
    const check = vi.fn().mockRejectedValueOnce(new Error('interaction failed')).mockResolvedValueOnce(undefined)
    mocked.stream.mockRejectedValueOnce(truncated()).mockImplementation(async () => success())
    await generateBoardModule(document, cell, cell.wish, 'zh', new AbortController().signal, check)
    expect(mocked.stream).toHaveBeenCalledTimes(3)
    expect(check).toHaveBeenCalledTimes(2)
    expect(mocked.stream.mock.calls[2][1].at(-1).content).toContain('interaction failed')
  })

  it('keeps non-truncation failures on their existing error path', async () => {
    mocked.stream.mockRejectedValueOnce(new HttpError(402, 'insufficient credits'))
    await expect(generateBoardModule(document, cell, cell.wish, 'zh', new AbortController().signal, vi.fn())).rejects.toHaveProperty('status', 402)
    expect(mocked.stream).toHaveBeenCalledTimes(1)
  })

  it('reports reasoning activity and received character counts without sending source content to the UI', async () => {
    const progress = vi.fn()
    mocked.stream.mockImplementationOnce(async (_endpoint, _messages, _tools, onDelta, _signal, options) => {
      options.onPhase('reasoning')
      onDelta('private source')
      onDelta('private source with more content')
      return success()
    })
    await generateBoardModule(document, cell, cell.wish, 'en', new AbortController().signal, vi.fn(), progress)
    expect(progress).toHaveBeenCalledWith({ activity: 'reasoning' })
    expect(progress).toHaveBeenCalledWith({ activity: 'receiving', receivedChars: 'private source with more content'.length })
    expect(JSON.stringify(progress.mock.calls)).not.toContain('private source')
  })
})
