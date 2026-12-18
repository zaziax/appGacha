import type { DriverJob, DriverResult } from './buildSession'
import { runFcDriver } from './fcDriver'
import { logLine } from './log'

/** Select once per job. Never fall through to a second scheduler after a
 * failed or interrupted attempt: that request may already have been billed. */
export async function runBuildDriver(job: DriverJob): Promise<DriverResult> {
  const driver = process.env.APPGACHA_BUILD_DRIVER === 'fc' ? 'fc' : 'pi'
  logLine('[build] scheduler', { driver, upgrade: !!job.upgrade, resume: !!job.resume })
  if (driver === 'fc') return runFcDriver(job)
  const { runPiDriver } = await import('./piDriver')
  return runPiDriver(job)
}
