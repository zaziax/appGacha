import { randomUUID } from 'node:crypto'
import { writeFile, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { load } from 'js-yaml'

export async function analyze(url: string, { dataDir }: { dataDir: string }) {
  const file = join(dataDir, randomUUID() + '.yml')
  const response = await fetch(url)
  await writeFile(file, await response.text())
  return { file, result: load(await readFile(file, 'utf8')), pid: process.pid, clean: !process.env.APPGACHA_FAKE_SECRET }
}
export function crash() { process.exit(1) }
export function hang() { return new Promise(() => {}) }
