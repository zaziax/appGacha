import { runBuildSession, type DriverJob, type DriverResult } from './buildSession'

export type { ActivityType, BuildVerification, DriverCheckpointState, DriverJob, DriverResult, IpcText } from './buildSession'

/** Compatibility scheduler for explicit rollback and controlled comparisons. */
export function runFcDriver(job: DriverJob): Promise<DriverResult> {
  return runBuildSession(job, 'fc', async session => {
    while (true) {
      const turn = await session.request()
      if ('ok' in turn) return turn
      const calls = turn.message.tool_calls ?? []
      for (const [index, call] of calls.entries()) {
        const reply = await session.invoke(call, index, index === calls.length - 1, JSON.parse(call.function.arguments))
        const result = session.record(call, reply)
        if (result) return result
      }
    }
  })
}
