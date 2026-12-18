import { EventEmitter } from 'node:events'
import { expect, it, vi } from 'vitest'
import { hasEggWorkers, trackEggWorker, waitForEggWorkers } from '../src/main/eggWorkers'

it('waits for both database and Node worker exit, independently for each app', async () => {
  const db = new EventEmitter(), backend = new EventEmitter()
  trackEggWorker('a', db as Electron.UtilityProcess)
  trackEggWorker('a', backend as Electron.UtilityProcess)
  const ready = vi.fn()
  const waiting = waitForEggWorkers('a').then(ready)
  db.emit('exit', 0)
  await waitForEggWorkers('b')
  expect(hasEggWorkers('a')).toBe(true)
  expect(ready).not.toHaveBeenCalled()
  backend.emit('exit', 0)
  await waiting
  expect(hasEggWorkers('a')).toBe(false)
  expect(ready).toHaveBeenCalledOnce()
})

it('blocks publication on timeout and permits a retry after the worker finally exits', async () => {
  vi.useFakeTimers()
  const backend = new EventEmitter()
  try {
    trackEggWorker('slow', backend as Electron.UtilityProcess)
    const failed = expect(waitForEggWorkers('slow')).rejects.toThrow('still running')
    await vi.advanceTimersByTimeAsync(3000)
    await failed
    expect(hasEggWorkers('slow')).toBe(true)
    backend.emit('exit', 1)
    await waitForEggWorkers('slow')
    expect(hasEggWorkers('slow')).toBe(false)
  } finally { vi.useRealTimers() }
})
