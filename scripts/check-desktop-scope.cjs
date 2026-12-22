// Run after Vite and against the final ASAR. A stale local TypeScript build may
// contain the optional test modules, but they must never enter the desktop app.
const assert = require('node:assert/strict')
const path = require('node:path')
const fs = require('node:fs')

function checkDesktopScope(archive) {
  const root = path.join(__dirname, '..', 'dist')
  const asar = archive && require('@electron/asar')
  const paths = (archive
    ? asar.listPackage(archive).map(p => p.replaceAll('\\', '/')).filter(p => p.startsWith('/dist/')).map(p => p.slice(6))
    : fs.readdirSync(root, { recursive: true }).map(p => p.replaceAll('\\', '/')))
  const required = ['ui/index.html', 'main/index.js', 'main/shelf.js', 'main/shelfWindow.js', 'preload/shelf.js', 'agent/cli.js', 'mcp/stdio.js']
  for (const file of required) assert.ok(paths.includes(file), 'Missing desktop entry ' + file)
  assert.ok(paths.some(p => /^ui\/assets\/.+\.js$/.test(p)), 'No compiled shelf UI')
  for (const file of paths) {
    if (archive || file.startsWith('ui/')) assert.doesNotMatch(file, /wishboard/i, 'Experimental file in desktop app: ' + file)
    if (!required.includes(file) && !/^ui\/.+\.(js|css|html)$/.test(file)) continue
    const source = archive ? asar.extractFile(archive, path.join('dist', file)) : fs.readFileSync(path.join(root, file))
    assert.ok(!/wishboard|board-module|随心看板/i.test(source.toString('utf8')), 'Experimental integration in desktop entry: ' + file)
  }
  console.log('PASS: desktop entry points and ' + (archive ? 'packaged files' : 'compiled UI') + ' exclude Wishboard')
}

module.exports = checkDesktopScope
if (require.main === module) checkDesktopScope(process.argv[2])
