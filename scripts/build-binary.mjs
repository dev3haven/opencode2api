import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

function parseArgs(argv) {
  const options = {
    entry: null,
    output: null,
    minify: true,
    aux: true,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--entry') options.entry = argv[++i]
    else if (arg === '--out') options.output = argv[++i]
    else if (arg === '--no-minify') options.minify = false
    else if (arg === '--no-aux') options.aux = false
    else if (arg === '--help') options.help = true
    else throw new Error(`Unknown argument: ${arg}`)
  }
  return options
}

const options = parseArgs(process.argv.slice(2))
if (options.help) {
  console.log('Usage: bun scripts/build-binary.mjs [--entry <path>] [--out <path>] [--no-minify] [--no-aux]')
  process.exit(0)
}

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const entry = resolve(options.entry || join(root, 'bun.js'))
const exeName = process.platform === 'win32' ? 'opencode2api.exe' : 'opencode2api'
const output = resolve(options.output || join(root, 'dist', exeName))
mkdirSync(dirname(output), { recursive: true })

const args = ['build', '--compile']
if (options.minify) args.push('--minify')
args.push('--outfile', output, entry)
console.log(`Running ${process.execPath} ${args.join(' ')}`)
const result = spawnSync(process.execPath, args, { stdio: 'inherit' })
if (result.status !== 0) {
  console.error(`Compile failed with status ${result.status}`)
  process.exit(result.status || 1)
}

if (options.aux) {
  const outDir = dirname(output)
  const configSource = join(root, 'config.json')
  if (existsSync(configSource)) copyFileSync(configSource, join(outDir, 'config.json'))
  const wireproxyName = process.platform === 'win32' ? 'wireproxy.exe' : 'wireproxy'
  const wireproxySource = join(root, 'bin', wireproxyName)
  if (existsSync(wireproxySource)) {
    mkdirSync(join(outDir, 'bin'), { recursive: true })
    copyFileSync(wireproxySource, join(outDir, 'bin', wireproxyName))
  }
}
console.log(`Built ${output} (${statSync(output).size} bytes)`)
