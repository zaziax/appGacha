// kill() requests shutdown. A worker can still own its working directory or
// database until Electron reports exit, including after its session was removed.
const workers = new Map<string, Set<Promise<void>>>()

export function trackEggWorker(eggId: string, worker: Electron.UtilityProcess): void {
  const active = workers.get(eggId) ?? new Set<Promise<void>>()
  workers.set(eggId, active)
  const exited = new Promise<void>(resolve => {
    worker.once('exit', () => {
      active.delete(exited)
      if (!active.size) workers.delete(eggId)
      resolve()
    })
  })
  active.add(exited)
}

export function hasEggWorkers(eggId: string): boolean {
  return workers.has(eggId)
}

export async function waitForEggWorkers(eggId: string): Promise<void> {
  const active = workers.get(eggId)
  if (!active) return
  let timer: NodeJS.Timeout | undefined
  try {
    await Promise.race([
      Promise.all(active),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Application workers are still running. Retry after they exit.')), 3000)
      })
    ])
  } finally { clearTimeout(timer) }
}
