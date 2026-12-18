const { createHash, randomUUID } = require('node:crypto')
const { createWriteStream } = require('node:fs')
const { rename, rm } = require('node:fs/promises')
const { join } = require('node:path')
const { pipeline } = require('node:stream/promises')

const formats = new Map([
  ['audio/mpeg', 'mp3'], ['audio/mp3', 'mp3'], ['audio/mp4', 'm4a'],
  ['audio/wav', 'wav'], ['audio/x-wav', 'wav'], ['audio/ogg', 'ogg']
])

async function request(input, timeout) {
  const url = new URL(input)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Invalid URL')
  const response = await fetch(url, { signal: AbortSignal.timeout(timeout), credentials: 'omit' })
  if (!response.ok || !response.body) throw new Error('HTTP ' + response.status)
  return response
}

async function *limited(body, limit) {
  for await (const chunk of body) {
    limit -= chunk.length
    if (limit < 0) throw new Error('Download too large')
    yield chunk
  }
}

exports.subscribe = async url => {
  const response = await request(url, 12000)
  const chunks = []
  for await (const chunk of limited(response.body, 900000)) chunks.push(chunk)
  return Buffer.concat(chunks).toString('utf8')
}

exports.download = async (url, { dataDir }) => {
  const response = await request(url, 25000)
  const format = formats.get(response.headers.get('content-type')?.split(';')[0].trim().toLowerCase())
  if (!format) {
    await response.body.cancel()
    throw new Error('Expected MP3, M4A, WAV or Ogg')
  }
  const name = createHash('sha256').update(url).digest('hex') + '.' + format
  const temp = join(dataDir, randomUUID() + '.partial')
  try {
    await pipeline(limited(response.body, 128 * 1024 * 1024), createWriteStream(temp, { flags: 'wx' }))
    await rename(temp, join(dataDir, name))
    return name
  } finally {
    await rm(temp, { force: true })
  }
}
