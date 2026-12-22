import fs from 'node:fs'
import path from 'node:path'

/** Copy across volumes first; all publication/rollback renames stay on the
 * destination volume. Never remove the original to recover from a failed copy. */
export function installEggAtomically(source: string, destination: string, replaceExisting = false, warn: (message: string) => void = () => {}): void {
  publishDirectory(destination, replaceExisting, candidate => copyTree(source, candidate), warn)
}

/** The caller must close all views and workers before reading the live data tree.
 * Prepare the new manifest in the candidate so a failed upgrade leaves the draft resumable. */
export function upgradeEggAtomically<T>(source: string, destination: string, prepare: (candidate: string) => T, warn: (message: string) => void = () => {}): T {
  return publishDirectory(destination, true, candidate => {
    if (!fs.lstatSync(destination, { throwIfNoEntry: false })?.isDirectory()) throw new Error('Original capsule is missing or invalid')
    copyTree(source, candidate, name => name.startsWith('.') || ['data', 'checkpoint.json'].includes(name.toLowerCase()))
    const result = prepare(candidate)
    const data = path.join(destination, 'data')
    if (fs.lstatSync(data, { throwIfNoEntry: false })) copyTree(data, path.join(candidate, 'data'))
    return result
  }, warn)
}

export function publishDirectory<T>(destination: string, replaceExisting: boolean, prepare: (candidate: string) => T, warn: (message: string) => void = () => {}): T {
  const parent = path.dirname(destination)
  const staging = fs.mkdtempSync(path.join(parent, '.appgacha-install-'))
  const candidate = path.join(staging, 'candidate')
  const previous = path.join(staging, 'previous')
  let oldMoved = false
  let preserveBackup = false
  try {
    const result = prepare(candidate)
    if (fs.lstatSync(destination, { throwIfNoEntry: false })) {
      if (!replaceExisting) throw new Error('Destination already exists; no capsule was overwritten')
      fs.renameSync(destination, previous)
      oldMoved = true
    }
    try {
      fs.renameSync(candidate, destination)
    } catch (error) {
      if (oldMoved) {
        try {
          // Do not overwrite something another process put at the destination.
          if (fs.existsSync(destination)) throw new Error('Destination changed during installation')
          fs.renameSync(previous, destination)
        } catch (rollbackError) {
          preserveBackup = true
          throw new Error(`Installation failed: ${(error as Error).message}. Restore failed: ${(rollbackError as Error).message}. Original capsule preserved at: ${previous}`)
        }
      }
      throw error
    }
    return result
  } finally {
    if (!preserveBackup) {
      try { fs.rmSync(staging, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }) }
      catch (error) { warn(`Temporary installation directory retained at ${staging}: ${(error as Error).message}`) }
    }
  }
}

// Keep this emoji-safe and preserve every file (including SQLite WAL). Refuse
// symlinks/special files rather than following them outside a capsule.
function copyTree(source: string, destination: string, skipRoot?: (name: string) => boolean): void {
  if (!fs.lstatSync(source).isDirectory()) throw new Error('Capsule source must be a real directory')
  fs.mkdirSync(destination)
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    if (skipRoot?.(entry.name)) continue
    const from = path.join(source, entry.name), to = path.join(destination, entry.name)
    if (entry.isDirectory()) copyTree(from, to)
    else if (entry.isFile()) fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE)
    else throw new Error('Linked or special capsule files cannot be installed')
  }
}
