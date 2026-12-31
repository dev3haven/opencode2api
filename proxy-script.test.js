import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildHealthUrl,
  isProcessAlive,
  parsePid,
  readPidFile,
  removePidFile,
  resolveProxySettings,
  runCli,
  tailFile,
  writePidFile,
} from './scripts/proxy.mjs'

const tempDirs = []

function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'opencode2api-proxy-'))
  tempDirs.push(dir)
  return dir
}

function writeConfig(dir, config) {
  const path = join(dir, 'config.json')
  writeFileSync(path, JSON.stringify(config), 'utf8')
  return path
}

function createIo(extra = {}) {
  const output = { stdout: '', stderr: '' }
  return {
    output,
    io: {
      root: extra.root,
      env: extra.env || {},
      stdout: {
        write: (text) => {
          output.stdout += text
        },
      },
      stderr: {
        write: (text) => {
          output.stderr += text
        },
      },
    },
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true })
  }
})

describe('proxy helper utilities', () => {
  test('buildHealthUrl maps wildcard hosts to loopback and brackets IPv6', () => {
    expect(buildHealthUrl('127.0.0.1', 47821)).toBe('http://127.0.0.1:47821/health')
    expect(buildHealthUrl('0.0.0.0', 47821)).toBe('http://127.0.0.1:47821/health')
    expect(buildHealthUrl('::', 47822)).toBe('http://127.0.0.1:47822/health')
    expect(buildHealthUrl('[::]', 47822)).toBe('http://127.0.0.1:47822/health')
    expect(buildHealthUrl('::1', 47823)).toBe('http://[::1]:47823/health')
    expect(buildHealthUrl('localhost', 47824)).toBe('http://localhost:47824/health')
  })

  test('parsePid and pid file helpers handle valid, stale, and invalid values', () => {
    const dir = makeTempDir()
    const pidFile = join(dir, 'nested', 'proxy.pid')
    expect(parsePid('123\n')).toBe(123)
    expect(parsePid('0')).toBeNull()
    expect(parsePid('-5')).toBeNull()
    expect(parsePid('abc')).toBeNull()
    expect(parsePid('12.5')).toBeNull()
    expect(readPidFile(pidFile)).toBeNull()
    writePidFile(pidFile, 4321)
    expect(readPidFile(pidFile)).toBe(4321)
    writeFileSync(pidFile, 'broken', 'utf8')
    expect(readPidFile(pidFile)).toBeNull()
    removePidFile(pidFile)
    expect(existsSync(pidFile)).toBeFalse()
    expect(readPidFile(pidFile)).toBeNull()
  })

  test('isProcessAlive detects the current process and rejects invalid pids', () => {
    expect(isProcessAlive(process.pid)).toBeTrue()
    expect(isProcessAlive(0)).toBeFalse()
    expect(isProcessAlive(-1)).toBeFalse()
  })

  test('tailFile returns only the bounded tail', () => {
    const dir = makeTempDir()
    const logFile = join(dir, 'proxy.log')
    const lines = Array.from({ length: 50 }, (_, index) => `line-${index + 1}`)
    writeFileSync(logFile, lines.join('\n'), 'utf8')
    const tail = tailFile(logFile, { maxLines: 3, maxBytes: 4096 })
    expect(tail).toBe('line-48\nline-49\nline-50')
    expect(tailFile(join(dir, 'missing.log'))).toBe('')
    writeFileSync(logFile, '', 'utf8')
    expect(tailFile(logFile)).toBe('')
  })
})

describe('proxy helper settings', () => {
  test('resolveProxySettings reads config, computes paths, and propagates config path', () => {
    const root = makeTempDir()
    const configPath = writeConfig(root, {
      host: '0.0.0.0',
      port: 48123,
      logFile: 'logs/custom.log',
    })
    const settings = resolveProxySettings({ root, env: {} })
    expect(settings.root).toBe(root)
    expect(settings.config.port).toBe(48123)
    expect(settings.logFile).toBe(join(root, 'logs', 'custom.log'))
    expect(settings.pidFile).toBe(join(root, 'proxy.pid'))
    expect(settings.healthUrl).toBe('http://127.0.0.1:48123/health')
    expect(settings.childEnv.HOST).toBe('0.0.0.0')
    expect(settings.childEnv.PORT).toBe('48123')
    expect(settings.childEnv.LOG_FILE).toBe(join(root, 'logs', 'custom.log'))
    expect(settings.childEnv.PROXY_DEBUG).toBe('1')
    expect(settings.childEnv.OPENCODE2API_CONFIG).toBe(configPath)
  })

  test('resolveProxySettings applies environment overrides and custom configPath', () => {
    const root = makeTempDir()
    writeConfig(root, { host: '127.0.0.1', port: 48123 })
    const otherDir = makeTempDir()
    const otherConfig = join(otherDir, 'other.json')
    writeFileSync(otherConfig, JSON.stringify({ host: '127.0.0.1', port: 48200, logFile: '' }), 'utf8')
    const settings = resolveProxySettings({
      root,
      env: {
        HOST: '127.0.0.2',
        PORT: '48300',
        LOG_FILE: 'override.log',
        PROXY_DEBUG: '0',
      },
      configPath: otherConfig,
    })
    expect(settings.config.port).toBe(48300)
    expect(settings.logFile).toBe(join(root, 'override.log'))
    expect(settings.healthUrl).toBe('http://127.0.0.2:48300/health')
    expect(settings.childEnv.HOST).toBe('127.0.0.2')
    expect(settings.childEnv.PORT).toBe('48300')
    expect(settings.childEnv.LOG_FILE).toBe(join(root, 'override.log'))
    expect(settings.childEnv.PROXY_DEBUG).toBe('0')
    expect(settings.childEnv.OPENCODE2API_CONFIG).toBe(otherConfig)
  })

  test('resolveProxySettings defaults log path when config leaves it empty', () => {
    const root = makeTempDir()
    writeConfig(root, { host: '127.0.0.1', port: 48124, logFile: '' })
    const settings = resolveProxySettings({ root, env: {} })
    expect(settings.logFile).toBe(join(root, 'proxy.log'))
  })
})

describe('proxy helper CLI', () => {
  test('help and invalid arguments return documented exit codes', async () => {
    const help = createIo()
    expect(await runCli(['help'], help.io)).toBe(0)
    expect(help.output.stdout).toContain('Usage:')

    const unknown = createIo()
    expect(await runCli(['bogus'], unknown.io)).toBe(2)
    expect(unknown.output.stderr).toContain('unknown command')

    const extra = createIo()
    expect(await runCli(['start', 'extra'], extra.io)).toBe(2)
    expect(extra.output.stderr).toContain('unexpected arguments')
  })

  test('status reports stopped, stale, and unhealthy states', async () => {
    const root = makeTempDir()
    writeConfig(root, { host: '127.0.0.1', port: 48125, logFile: '' })
    const stopped = createIo({ root, env: {} })
    expect(await runCli(['status'], stopped.io)).toBe(1)
    expect(stopped.output.stdout).toContain('not running')

    writePidFile(join(root, 'proxy.pid'), 2147483647)
    const stale = createIo({ root, env: {} })
    expect(await runCli(['status'], stale.io)).toBe(1)
    expect(stale.output.stderr).toContain('stale')

    writePidFile(join(root, 'proxy.pid'), process.pid)
    const unhealthy = createIo({ root, env: { HOST: '127.0.0.1', PORT: '48125' } })
    expect(await runCli(['status'], unhealthy.io)).toBe(1)
    expect(unhealthy.output.stderr).toContain('not healthy')
  })

  test('stop is idempotent when no process is running', async () => {
    const root = makeTempDir()
    writeConfig(root, { host: '127.0.0.1', port: 48126, logFile: '' })
    const result = createIo({ root, env: {} })
    expect(await runCli(['stop'], result.io)).toBe(0)
    expect(result.output.stdout).toContain('not running')
  })
})
