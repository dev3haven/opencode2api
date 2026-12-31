#!/usr/bin/env bun
import { spawn } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { loadConfig } from '../bun.js'

const DEFAULT_START_TIMEOUT_MS = 60000
const DEFAULT_STOP_TIMEOUT_MS = 5000
const HEALTH_POLL_MS = 300
const STOP_POLL_MS = 100
const TAIL_BYTES = 64 * 1024
const TAIL_LINES = 20

function positiveInt(value, fallback) {
  const parsed = Number.parseInt(String(value ?? ''), 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms))
}

export function buildHealthUrl(host, port) {
  let authority = String(host || '').trim()
  if (!authority || authority === '0.0.0.0' || authority === '::' || authority === '[::]') {
    authority = '127.0.0.1'
  }
  if (authority.includes(':') && !authority.startsWith('[')) {
    authority = `[${authority}]`
  }
  return `http://${authority}:${port}/health`
}

export function parsePid(value) {
  const text = String(value ?? '').trim()
  if (!/^\d+$/.test(text)) return null
  const pid = Number.parseInt(text, 10)
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null
}

export function readPidFile(pidFile) {
  if (!existsSync(pidFile)) return null
  try {
    return parsePid(readFileSync(pidFile, 'utf8'))
  } catch {
    return null
  }
}

export function writePidFile(pidFile, pid) {
  mkdirSync(dirname(pidFile), { recursive: true })
  const tempFile = `${pidFile}.${process.pid}.tmp`
  try {
    writeFileSync(tempFile, `${pid}\n`, { encoding: 'utf8', mode: 0o600 })
    renameSync(tempFile, pidFile)
  } catch (error) {
    rmSync(tempFile, { force: true })
    throw error
  }
}

export function removePidFile(pidFile) {
  rmSync(pidFile, { force: true })
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  let alive = false
  try {
    process.kill(pid, 0)
    alive = true
  } catch (error) {
    if (!error || error.code !== 'EPERM') return false
    alive = true
  }
  if (alive && process.platform === 'linux') {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
      const closeParen = stat.lastIndexOf(')')
      const state = closeParen >= 0 ? stat.slice(closeParen + 2, closeParen + 3) : ''
      if (state === 'Z' || state === 'X') return false
    } catch {}
  }
  return alive
}

export function tailFile(filePath, { maxLines = TAIL_LINES, maxBytes = TAIL_BYTES } = {}) {
  if (!filePath || !existsSync(filePath)) return ''
  let fd
  try {
    const size = statSync(filePath).size
    if (size <= 0) return ''
    const start = Math.max(0, size - maxBytes)
    const length = size - start
    const buffer = Buffer.alloc(length)
    fd = openSync(filePath, 'r')
    readSync(fd, buffer, 0, length, start)
    let text = buffer.toString('utf8')
    if (start > 0) {
      const newline = text.indexOf('\n')
      if (newline >= 0) text = text.slice(newline + 1)
    }
    const lines = text.split(/\r?\n/)
    if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
    return lines.slice(-maxLines).join('\n')
  } catch {
    return ''
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

export function resolveProxySettings({ root = resolve(import.meta.dir, '..'), env = process.env, configPath = '' } = {}) {
  const resolvedRoot = resolve(root)
  const explicitConfig = configPath || env.OPENCODE2API_CONFIG || ''
  const defaultConfig = join(resolvedRoot, 'config.json')
  const selectedConfig = explicitConfig
    ? resolve(resolvedRoot, explicitConfig)
    : existsSync(defaultConfig)
      ? defaultConfig
      : ''
  const config = loadConfig(env, selectedConfig ? { configPath: selectedConfig } : { useDefaultConfig: true })
  const configuredLog = env.LOG_FILE ? env.LOG_FILE : config.logFile
  const logFile = configuredLog ? resolve(resolvedRoot, configuredLog) : join(resolvedRoot, 'proxy.log')
  const pidFile = join(resolvedRoot, 'proxy.pid')
  const healthUrl = buildHealthUrl(config.host, config.port)
  const debugValue = env.PROXY_DEBUG === undefined || env.PROXY_DEBUG === '' ? '1' : env.PROXY_DEBUG
  const childEnv = {
    ...process.env,
    ...env,
    ...(selectedConfig ? { OPENCODE2API_CONFIG: selectedConfig } : {}),
    HOST: config.host,
    PORT: String(config.port),
    LOG_FILE: logFile,
    PROXY_DEBUG: debugValue,
  }
  return { root: resolvedRoot, config, pidFile, logFile, healthUrl, childEnv }
}

async function checkHealth(url, timeoutMs = 3000) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
    const ok = response.ok
    if (response.body) await response.body.cancel().catch(() => {})
    return ok
  } catch {
    return false
  }
}

async function waitForHealth(url, { timeoutMs, pollMs = HEALTH_POLL_MS, shouldContinue } = {}) {
  const deadline = Date.now() + timeoutMs
  while (true) {
    if (shouldContinue && !shouldContinue()) return false
    if (await checkHealth(url)) return true
    const remaining = deadline - Date.now()
    if (remaining <= 0) return false
    await sleep(Math.min(pollMs, remaining))
  }
}

async function spawnProxyProcess(settings) {
  const child = spawn(process.execPath, ['bun.js'], {
    cwd: settings.root,
    env: settings.childEnv,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  })
  await new Promise((resolveSpawn, rejectSpawn) => {
    child.once('spawn', resolveSpawn)
    child.once('error', rejectSpawn)
  })
  child.unref()
  return child
}

export async function startProxy(options = {}) {
  const settings = resolveProxySettings(options)
  const existing = readPidFile(settings.pidFile)
  if (existing) {
    if (isProcessAlive(existing)) {
      if (await checkHealth(settings.healthUrl)) {
        return { state: 'already-running', pid: existing, ...settings }
      }
      throw new Error(`process ${existing} is running but ${settings.healthUrl} is not healthy; run restart`)
    }
    removePidFile(settings.pidFile)
  }

  const child = await spawnProxyProcess(settings)
  const pid = child.pid
  if (!pid) throw new Error('failed to start proxy process')
  writePidFile(settings.pidFile, pid)
  const timeoutMs = positiveInt(options.timeoutMs ?? settings.childEnv.PROXY_START_TIMEOUT_MS, DEFAULT_START_TIMEOUT_MS)
  const healthy = await waitForHealth(settings.healthUrl, {
    timeoutMs,
    pollMs: options.pollMs ?? HEALTH_POLL_MS,
    shouldContinue: () => isProcessAlive(pid),
  })
  if (!healthy) {
    if (isProcessAlive(pid)) {
      try {
        process.kill(pid, 'SIGKILL')
      } catch {}
    }
    removePidFile(settings.pidFile)
    const recent = tailFile(settings.logFile)
    const detail = recent ? `\nRecent log (${settings.logFile}):\n${recent}` : `\nLog file: ${settings.logFile}`
    throw new Error(`proxy failed to become healthy at ${settings.healthUrl}${detail}`)
  }
  return { state: 'started', pid, ...settings }
}

export async function stopProxy(options = {}) {
  const settings = resolveProxySettings(options)
  const pid = readPidFile(settings.pidFile)
  if (!pid) {
    removePidFile(settings.pidFile)
    return { state: 'not-running', ...settings }
  }
  if (!isProcessAlive(pid)) {
    removePidFile(settings.pidFile)
    return { state: 'stale', pid, ...settings }
  }
  try {
    process.kill(pid, 'SIGTERM')
  } catch (error) {
    if (error && error.code === 'ESRCH') {
      removePidFile(settings.pidFile)
      return { state: 'stale', pid, ...settings }
    }
    throw error
  }
  const timeoutMs = positiveInt(options.timeoutMs ?? settings.childEnv.PROXY_STOP_TIMEOUT_MS, DEFAULT_STOP_TIMEOUT_MS)
  const deadline = Date.now() + timeoutMs
  while (isProcessAlive(pid) && Date.now() < deadline) {
    await sleep(STOP_POLL_MS)
  }
  if (isProcessAlive(pid)) {
    try {
      process.kill(pid, 'SIGKILL')
    } catch (error) {
      if (!error || error.code !== 'ESRCH') throw error
    }
    const killDeadline = Date.now() + 2000
    while (isProcessAlive(pid) && Date.now() < killDeadline) {
      await sleep(STOP_POLL_MS)
    }
  }
  if (isProcessAlive(pid)) {
    throw new Error(`process ${pid} did not stop`)
  }
  removePidFile(settings.pidFile)
  return { state: 'stopped', pid, ...settings }
}

export async function restartProxy(options = {}) {
  const stopped = await stopProxy(options)
  const started = await startProxy(options)
  return { ...started, stopped: stopped.state, previousPid: stopped.pid ?? null }
}

export async function statusProxy(options = {}) {
  const settings = resolveProxySettings(options)
  const pid = readPidFile(settings.pidFile)
  if (!pid) return { state: 'stopped', healthy: false, pid: null, ...settings }
  if (!isProcessAlive(pid)) return { state: 'stale', healthy: false, pid, ...settings }
  const healthy = await checkHealth(settings.healthUrl)
  return { state: healthy ? 'running' : 'unhealthy', healthy, pid, ...settings }
}

const USAGE = `Usage: bun scripts/proxy.mjs <command>

Commands:
  start    Start the proxy in the background
  stop     Stop the background proxy
  restart  Restart the background proxy
  status   Show whether the proxy is running and healthy

Environment:
  LOG_FILE               Bounded log file path (default: proxy.log)
  PROXY_DEBUG            Set to 0 to disable debug logging (default: 1)
  PROXY_START_TIMEOUT_MS Startup health timeout in milliseconds
  PROXY_STOP_TIMEOUT_MS  Graceful shutdown timeout in milliseconds
`

export async function runCli(argv = process.argv.slice(2), io = {}) {
  const stdout = io.stdout ?? process.stdout
  const stderr = io.stderr ?? process.stderr
  const env = io.env ?? process.env
  const root = io.root ?? resolve(import.meta.dir, '..')
  const command = argv[0] || 'start'

  if (command === '--help' || command === '-h' || command === 'help') {
    stdout.write(USAGE)
    return 0
  }
  if (argv.length > 1) {
    stderr.write(`opencode2api proxy: unexpected arguments\n${USAGE}`)
    return 2
  }
  if (!['start', 'stop', 'restart', 'status'].includes(command)) {
    stderr.write(`opencode2api proxy: unknown command "${command}"\n${USAGE}`)
    return 2
  }

  try {
    if (command === 'start') {
      const result = await startProxy({ root, env })
      if (result.state === 'already-running') {
        stdout.write(`opencode2api proxy already running (pid ${result.pid}) at ${result.healthUrl}\n`)
      } else {
        stdout.write(`opencode2api proxy started (pid ${result.pid}) at ${result.healthUrl}\nlog: ${result.logFile}\n`)
      }
      return 0
    }
    if (command === 'stop') {
      const result = await stopProxy({ root, env })
      if (result.state === 'stopped') {
        stdout.write(`opencode2api proxy stopped (pid ${result.pid})\n`)
      } else {
        stdout.write('opencode2api proxy is not running\n')
      }
      return 0
    }
    if (command === 'restart') {
      const result = await restartProxy({ root, env })
      if (result.previousPid) {
        stdout.write(`opencode2api proxy stopped (pid ${result.previousPid})\n`)
      }
      stdout.write(`opencode2api proxy started (pid ${result.pid}) at ${result.healthUrl}\nlog: ${result.logFile}\n`)
      return 0
    }
    const result = await statusProxy({ root, env })
    if (result.state === 'running') {
      stdout.write(`opencode2api proxy is running (pid ${result.pid}) at ${result.healthUrl}\n`)
      return 0
    }
    if (result.state === 'unhealthy') {
      stderr.write(`opencode2api proxy process is running (pid ${result.pid}) but ${result.healthUrl} is not healthy\n`)
      return 1
    }
    if (result.state === 'stale') {
      stderr.write(`opencode2api proxy pid file is stale (pid ${result.pid})\n`)
      return 1
    }
    stdout.write('opencode2api proxy is not running\n')
    return 1
  } catch (error) {
    stderr.write(`opencode2api proxy: ${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  }
}

if (import.meta.main) {
  const exitCode = await runCli()
  process.exit(exitCode)
}
