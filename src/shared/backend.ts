/** One portable CommonJS artifact. The host never resolves an entry path from untrusted JSON. */
export const BACKEND_SOURCE = 'backend-src'
export const BACKEND_LOCK = BACKEND_SOURCE + '/appgacha.lock.json'
export const BACKEND_ENTRY = 'backend.cjs'
export const BACKEND_MAX_BYTES = 2 * 1024 * 1024
export const RPC_MAX_BYTES = 1024 * 1024
export interface BackendSpec { entry: typeof BACKEND_ENTRY }

export function isBackendSpec(value: unknown): value is BackendSpec {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === 1 && (value as BackendSpec).entry === BACKEND_ENTRY
}

export function rpcJson(value: unknown): string {
  const json = JSON.stringify(value ?? null)
  if (typeof json !== 'string' || Buffer.byteLength(json) > RPC_MAX_BYTES) throw new Error('Backend RPC requires JSON up to 1 MiB')
  return json
}
