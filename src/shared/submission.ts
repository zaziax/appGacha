import { BACKEND_ENTRY, BACKEND_LOCK, BACKEND_MAX_BYTES, BACKEND_SOURCE } from './backend'

/** An explicitly selected delivery directory, never a path for the host to open. */
export interface SubmissionFile { path: string; content: string; encoding?: 'base64' }
export const MAX_SUBMISSION_FILES = 128
export const MAX_SUBMISSION_BYTES = 5 * 1024 * 1024

const reserved = new Set(['base.css', 'icons.svg', 'icons-manifest.json', 'widget.css', 'widget.js', 'eggdoc.md', BACKEND_LOCK])
export function isPrivateProjectSegment(name: string): boolean {
  return name.startsWith('.') || /^(?:data|backups|node_modules|checkpoint(?:[.-].*)?\.json|build-report\.json|credentials\.json|secrets(?:\..*)?)$/i.test(name)
}

/** Use the same small portable file format at both ends of the bridge. */
export function submissionKind(file: string): 'binary' | 'text' {
  const parts = file.split('/')
  if (!file || file.length > 240 || parts.length > 16 || /[\\\x00-\x1f<>:"|?*]/.test(file) ||
      parts.some(p => !p || isPrivateProjectSegment(p) || /[. ]$/.test(p) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p)) ||
      parts[0].toLowerCase() === 'vendor' || reserved.has(file.toLowerCase())) throw new Error('Private, protected or invalid delivery path: ' + file)
  if (parts[0].toLowerCase() === BACKEND_SOURCE) {
    if (parts[0] === BACKEND_SOURCE && /\.(?:[cm]?[tj]s|json)$/.test(file)) return 'text'
  } else {
    if (file === BACKEND_ENTRY || /\.(?:html|css|js|mjs|svg|json)$/i.test(file)) return 'text'
    if (/\.(?:png|jpe?g|webp|gif|ico|mp3|ogg|wav|woff2?|ttf)$/i.test(file)) return 'binary'
  }
  throw new Error('Unsupported delivery file: ' + file + '. Submit only runtime files in a dedicated directory.')
}

export const deliveryLimit = (file: string) => file === BACKEND_ENTRY ? BACKEND_MAX_BYTES : 500 * 1024

export function decodeSubmission(files: unknown) {
  if (!Array.isArray(files) || files.length < 2 || files.length > MAX_SUBMISSION_FILES) throw new Error('Expected 2–128 delivery files')
  const entries = new Map<string, Buffer>()
  const names = new Set<string>()
  let bytes = 0
  for (const item of files) {
    if (!item || typeof item.path !== 'string' || typeof item.content !== 'string' ||
        Object.keys(item).some(key => !['path', 'content', 'encoding'].includes(key))) throw new Error('Expected {path, content, encoding?} per file')
    const file = item.path
    const binary = submissionKind(file) === 'binary'
    if (item.encoding !== (binary ? 'base64' : undefined)) throw new Error('Unexpected encoding for ' + file)
    const key = file.normalize('NFC').toLowerCase()
    if (names.has(key)) throw new Error('Duplicate delivery path: ' + file)
    names.add(key)
    const data = Buffer.from(item.content, binary ? 'base64' : 'utf8')
    if (data.toString(binary ? 'base64' : 'utf8') !== item.content) throw new Error('Invalid file encoding: ' + file)
    bytes += data.length
    if (data.length > deliveryLimit(file) || bytes > MAX_SUBMISSION_BYTES) throw new Error('Delivery size limit exceeded at ' + file)
    entries.set(file, data)
  }
  if (!entries.has('manifest.json') || !entries.has('index.html')) throw new Error('Include manifest.json and index.html in the root')
  if (names.has(BACKEND_ENTRY) && [...names].some(name => name.startsWith(BACKEND_SOURCE + '/'))) throw new Error('Choose backend-src/ or backend.cjs, not both')
  const manifest = JSON.parse(entries.get('manifest.json')!.toString('utf8'))
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest) || typeof manifest.name !== 'string' ||
      Object.keys(manifest).some(k => !['name', 'permissions', 'window', 'backend', 'hostApiVersion'].includes(k)) ||
      (manifest.hostApiVersion !== undefined && manifest.hostApiVersion !== '1')) {
    throw new Error('Use a portable manifest with name, optional permissions, window, backend and hostApiVersion "1". AppGacha assigns identity and provenance.')
  }
  return { entries, manifest, bytes }
}
