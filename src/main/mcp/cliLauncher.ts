import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

function quote(value: string) {
  return "'" + value.replaceAll("'", "'\\''") + "'"
}

/** One opt-in local client per grant. Neither the command nor the launcher contains a token. */
export function cliLauncher(root: string, id: string, executable: string, entry: string) {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('Invalid CLI connection')
  const directory = path.join(root, 'cli', id)
  const windows = process.platform === 'win32'
  const file = path.join(directory, windows ? 'appgacha.cmd' : 'appgacha')
  const credential = path.join(directory, 'token')
  const endpoint = path.join(root, 'endpoint.json')
  const cmdPath = (value: string) => value.replaceAll('%', '%%')
  const script = windows ? [
    '@echo off',
    'setlocal DisableDelayedExpansion',
    'chcp 65001 >nul',
    'set "ELECTRON_RUN_AS_NODE=1"',
    'set "APPGACHA_CLI_TOKEN_FILE=%~dp0token"',
    'set "APPGACHA_MCP_ENDPOINT_FILE=%~dp0..\\..\\endpoint.json"',
    '"' + cmdPath(executable) + '" "' + cmdPath(entry) + '" %*',
    'exit /b %errorlevel%',
    '',
  ].join('\r\n') : [
    '#!/bin/sh',
    'export ELECTRON_RUN_AS_NODE=1',
    'export APPGACHA_CLI_TOKEN_FILE=' + quote(credential),
    'export APPGACHA_MCP_ENDPOINT_FILE=' + quote(endpoint),
    'exec ' + quote(executable) + ' ' + quote(entry) + ' "$@"',
    '',
  ].join('\n')

  function refresh() {
    if (fs.lstatSync(directory).isSymbolicLink() || !fs.lstatSync(credential).isFile()) throw new Error('Invalid CLI directory')
    if (fs.existsSync(file) && fs.lstatSync(file).isFile() && fs.readFileSync(file, 'utf8') === script) return
    // App updates or a change of installation path may move the executable.
    const temp = path.join(directory, randomUUID() + '.tmp')
    try {
      fs.writeFileSync(temp, script, { flag: 'wx', mode: 0o700 })
      fs.renameSync(temp, file)
    } finally { fs.rmSync(temp, { force: true }) }
  }
  function remove() {
    if (!fs.existsSync(directory) || fs.lstatSync(directory).isSymbolicLink()) return
    for (const item of [credential, file]) fs.rmSync(item, { force: true })
    if (fs.readdirSync(directory).length === 0) fs.rmdirSync(directory)
  }
  return {
    file,
    command: windows ? "& '" + file.replaceAll("'", "''") + "'" : quote(file),
    create(token: string) {
      fs.mkdirSync(path.dirname(directory), { recursive: true, mode: 0o700 })
      fs.mkdirSync(directory, { mode: 0o700 })
      try {
        fs.writeFileSync(credential, token, { flag: 'wx', mode: 0o600 })
        refresh()
      } catch (error) {
        remove()
        throw error
      }
    },
    refresh,
    remove,
  }
}
