import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const VERSION = '1.1.3'
const BASE_URL = `https://github.com/windtf/wireproxy/releases/download/v${VERSION}`
const CHECKSUMS = {
  'wireproxy_darwin_amd64.tar.gz': '5d89742a0f381d9508d3ad828a0d300dceee24fa49015427eaff42a23f7a50bd',
  'wireproxy_darwin_arm64.tar.gz': '28d34342c48c309b628d9c06ab4efc05b82fba49821f360605c02139c02547a5',
  'wireproxy_linux_386.tar.gz': 'e24340318d5e9ea5f9e5746ec80370736d8712c76c5fa9868d449d69d2373244',
  'wireproxy_linux_amd64.tar.gz': 'e88c1d090740373fc606c1bafd81d9a5eadc642cce5667616e20e9d7a444f51c',
  'wireproxy_linux_arm.tar.gz': '19bbc5571f8f7a00e35f6f0d653201f25de2ce1a25659e4a45fb9e00929c954c',
  'wireproxy_linux_arm64.tar.gz': '370e00bd2167960d1ecd1c3c1439715bbaa94a0a110a2040468670c9af6021b6',
  'wireproxy_linux_mips.tar.gz': '31cd2917f31617d8527bfe5dce840b0bc2373c3f9750820e88af3ff4295af867',
  'wireproxy_linux_mipsle.tar.gz': '586156c556f91165ff1e36cfadbcc519321eaebc2d2bd433309029f5deae15b7',
  'wireproxy_linux_riscv64.tar.gz': '2f479611893a61cc63019f2605ee5c6590d4a9d1ee57feb56effa7cd41c92cb5',
  'wireproxy_linux_s390x.tar.gz': '91e908a91bee262b4c92281ca61e5ff434b1bc866d02b794a18c3dababe7cdfa',
  'wireproxy_windows_386.tar.gz': '512bd0b724ef50125f00b6d7e978009caa359066ab7f777ae473f734278f326e',
  'wireproxy_windows_amd64.tar.gz': 'bce041ea9fe0f8a3351301dcbe29cdf6a523bb25cf9c62f17ebb5699a8051d0f',
}

function assetFor(platform, arch) {
  const key = `${platform}_${arch}`
  const map = {
    'win32_x64': 'wireproxy_windows_amd64.tar.gz',
    'win32_ia32': 'wireproxy_windows_386.tar.gz',
    'linux_x64': 'wireproxy_linux_amd64.tar.gz',
    'linux_arm64': 'wireproxy_linux_arm64.tar.gz',
    'linux_arm': 'wireproxy_linux_arm.tar.gz',
    'linux_ia32': 'wireproxy_linux_386.tar.gz',
    'darwin_x64': 'wireproxy_darwin_amd64.tar.gz',
    'darwin_arm64': 'wireproxy_darwin_arm64.tar.gz',
  }
  const asset = map[key]
  if (!asset) {
    throw new Error(`Unsupported platform/arch for wireproxy: ${key}`)
  }
  return asset
}

function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function findExtractedBinary(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      const nested = findExtractedBinary(full)
      if (nested) return nested
    } else if (entry.name === 'wireproxy' || entry.name === 'wireproxy.exe') {
      return full
    }
  }
  return null
}

function parseArgs(argv) {
  const options = {
    force: false,
    version: VERSION,
    output: null,
    archive: process.env.WIREPROXY_ARCHIVE || '',
    url: process.env.WIREPROXY_RELEASE_URL || BASE_URL,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--force') options.force = true
    else if (arg === '--version') options.version = argv[++i]
    else if (arg === '--output') options.output = argv[++i]
    else if (arg === '--archive') options.archive = argv[++i]
    else if (arg === '--url') options.url = argv[++i]
    else if (arg === '--help') options.help = true
    else throw new Error(`Unknown argument: ${arg}`)
  }
  return options
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    console.log('Usage: bun scripts/install-wireproxy.mjs [--force] [--output <path>] [--archive <path>]')
    return
  }
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const exeName = process.platform === 'win32' ? 'wireproxy.exe' : 'wireproxy'
  const output = resolve(options.output || join(root, 'bin', exeName))

  if (existsSync(output) && !options.force && options.version === VERSION) {
    const size = statSync(output).size
    console.log(`wireproxy already installed: ${output} (${size} bytes)`)
    return
  }

  let archivePath = options.archive ? resolve(options.archive) : ''
  let tempDir = ''
  if (!archivePath) {
    const asset = assetFor(process.platform, process.arch)
    const expected = CHECKSUMS[asset]
    if (!expected) throw new Error(`No pinned checksum for ${asset}`)
    const base = options.url.replace(/^https:\/\/github\.com\/windtf\/wireproxy\/releases\/download\/v[^/]+/, BASE_URL)
    const assetUrl = options.version === VERSION ? `${base}/${asset}` : `${base.replace(/\/v[^/]+$/, `/v${options.version}`)}/${asset}`
    tempDir = mkdtempSync(join(tmpdir(), 'opencode2api-wireproxy-'))
    archivePath = join(tempDir, asset)
    console.log(`Downloading ${assetUrl}`)
    const response = await fetch(assetUrl, { signal: AbortSignal.timeout(60000) })
    if (!response.ok) throw new Error(`Failed to download wireproxy: HTTP ${response.status}`)
    writeFileSync(archivePath, Buffer.from(await response.arrayBuffer()))
    const actual = sha256File(archivePath)
    if (actual !== expected) {
      throw new Error(`Checksum mismatch for ${asset}: expected ${expected}, got ${actual}`)
    }
  }

  const asset = assetFor(process.platform, process.arch)
  if (options.version === VERSION) {
    const expected = CHECKSUMS[asset]
    const actual = sha256File(archivePath)
    if (actual !== expected) {
      throw new Error(`Checksum mismatch for ${archivePath}: expected ${expected}, got ${actual}`)
    }
  }

  if (!tempDir) tempDir = mkdtempSync(join(tmpdir(), 'opencode2api-wireproxy-'))
  try {
    const extractDir = join(tempDir, 'extract')
    mkdirSync(extractDir, { recursive: true })
    const tarCommand = process.env.TAR || 'tar'
    const tarCheck = spawnSync(tarCommand, ['--version'], { encoding: 'utf8' })
    if (tarCheck.error) {
      throw new Error(`The tar utility is required to extract wireproxy archives. Install tar or set TAR to its path: ${tarCheck.error.message}`)
    }
    if (tarCheck.status !== 0) {
      throw new Error(`The tar utility failed its availability check: ${tarCheck.stderr || tarCheck.stdout || 'non-zero exit'}`)
    }
    const tar = spawnSync(tarCommand, ['-xzf', archivePath, '-C', extractDir], { encoding: 'utf8' })
    if (tar.error) {
      throw new Error(`Failed to run tar: ${tar.error.message}`)
    }
    if (tar.status !== 0) {
      throw new Error(`Failed to extract wireproxy archive: ${tar.stderr || 'tar failed'}`)
    }
    const binary = findExtractedBinary(extractDir)
    if (!binary) throw new Error('wireproxy binary not found inside archive')
    mkdirSync(dirname(output), { recursive: true })
    copyFileSync(binary, output)
    if (process.platform !== 'win32') chmodSync(output, 0o755)
    console.log(`Installed wireproxy v${VERSION}: ${output} (${statSync(output).size} bytes, sha256 ${sha256File(output)})`)
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}

main().catch((error) => {
  console.error(error?.message || String(error))
  process.exit(1)
})
