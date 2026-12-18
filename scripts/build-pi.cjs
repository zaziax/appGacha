const fs = require('node:fs')
const path = require('node:path')
const esbuild = require('esbuild')
const root = path.resolve(__dirname, '..')
const notices = ['scripts/licenses/pi-MIT.txt', 'node_modules/@earendil-works/pi-schema/THIRD_PARTY_NOTICES/typebox-LICENSE']
  .map(file => fs.readFileSync(path.join(root, file), 'utf8').trim()).join('\n\n')
const build = esbuild.buildSync({
  absWorkingDir: root,
  entryPoints: ['src/main/piRuntime.ts'],
  outfile: 'dist/main/piRuntime.js',
  platform: 'node', target: 'node24', format: 'cjs', bundle: true, sourcemap: true,
  banner: { js: '/*! Pi Agent Core, Pi AI and Pi Schema\n' + notices + '\n*/' },
  metafile: true,
})
const output = build.metafile.outputs['dist/main/piRuntime.js']
if (output.imports.some(dep => dep.external && !require('node:module').isBuiltin(dep.path))) {
  throw new Error('Pi bundle contains external package imports')
}
console.log('Pi runtime bundle:', output.bytes, 'bytes')
