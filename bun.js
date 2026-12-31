import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { dirname, join, resolve } from 'node:path'
import HARNESS from './assets/opencode-harness.json' with { type: 'json' }
import { WarpPool, parseRetryAfterMs } from './warp.js'
import { DEFAULT_FOXYPROXY_PATHS, normalizeFoxyProxyPaths, normalizeHostAliases } from './foxyproxy.js'

export const DEFAULT_LOG_MAX_BYTES = 1024 * 1024
const SESSION_RE = /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/
const PROJECT_RE = /^[0-9a-f]{40}$/i
const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const HARNESS_MARKERS = [
  'You are an AI agent running in OpenCode',
  'You are opencode, an interactive CLI tool',
]
const TITLE_MARKERS = [
  'you name conversations so the user can find them later in a list of past sessions',
  'you generate a descriptive title for this conversation',
  'you decide whether the session title still matches the conversation',
  'reply with a title and nothing else',
  'reply with a title for it and nothing else',
]

function parseInteger(value, fallback, minimum = 0) {
  if (value === undefined || value === null || value === '') return fallback
  const parsed = Number.parseInt(String(value), 10)
  if (!Number.isFinite(parsed) || parsed < minimum) return fallback
  return parsed
}

function parseBoolean(value, fallback = false) {
  if (value === undefined || value === null || value === '') return fallback
  if (typeof value === 'boolean') return value
  const normalized = String(value).trim().toLowerCase()
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false
  return fallback
}

function logText(value) {
  const text = value instanceof Error ? value.message : String(value ?? '')
  return text.replace(/[\r\n\t]+/g, ' ').slice(0, 1000)
}

function logPart(value) {
  if (typeof value === 'string') return logText(value)
  if (value instanceof Error) return logText(value)
  if (value === undefined || value === null) return ''
  try {
    return logText(JSON.stringify(value))
  } catch {
    return logText(value)
  }
}

export class BoundLogger {
  constructor({ filePath = '', maxBytes = DEFAULT_LOG_MAX_BYTES, console: consoleEnabled = true, debug = false, stdout = null } = {}) {
    this.filePath = filePath ? resolve(String(filePath)) : ''
    const parsedMax = Number.parseInt(String(maxBytes), 10)
    this.maxBytes = Number.isFinite(parsedMax) && parsedMax >= 128 ? parsedMax : DEFAULT_LOG_MAX_BYTES
    this.consoleEnabled = consoleEnabled !== false
    this.debugEnabled = Boolean(debug)
    this.stdout = typeof stdout === 'function' ? stdout : (...args) => console.log(...args)
    this.fileBroken = false
    if (this.filePath) {
      try {
        mkdirSync(dirname(this.filePath), { recursive: true })
      } catch {
        this.fileBroken = true
      }
    }
  }

  rotateIfNeeded(lineBytes) {
    if (!this.filePath || this.fileBroken) return
    let size = 0
    try {
      size = statSync(this.filePath).size
    } catch {
      return
    }
    if (size <= 0 || size + lineBytes <= this.maxBytes) return
    const rotated = `${this.filePath}.1`
    try {
      rmSync(rotated, { force: true })
    } catch {}
    try {
      renameSync(this.filePath, rotated)
    } catch {
      try {
        rmSync(this.filePath, { force: true })
      } catch {}
    }
  }

  write(level, parts) {
    if (level === 'debug' && !this.debugEnabled) return
    const line = `${new Date().toISOString()} ${level.toUpperCase()} ${parts.map(logPart).join(' ')}`
    if (this.filePath && !this.fileBroken) {
      try {
        const bytes = Buffer.byteLength(`${line}\n`, 'utf8')
        this.rotateIfNeeded(bytes)
        appendFileSync(this.filePath, `${line}\n`, { encoding: 'utf8', mode: 0o600 })
      } catch {
        this.fileBroken = true
      }
    }
    if (this.consoleEnabled) this.stdout(`[opencode2api] ${line}`)
  }

  debug(...parts) {
    this.write('debug', parts)
  }

  info(...parts) {
    this.write('info', parts)
  }

  warn(...parts) {
    this.write('warn', parts)
  }

  error(...parts) {
    this.write('error', parts)
  }
}

function routeToken(value, max = 64) {
  return String(value ?? '').trim().replace(/[\s,=[\]]+/g, '_').slice(0, max)
}

export function describeExit(exit) {
  if (!exit) return 'direct'
  const isHttp = Boolean(exit.staticProxy) || exit.kind === 'http' || exit.kind === 'http-proxy'
  const id = routeToken(exit.id || (isHttp ? 'proxy' : 'exit'), 32)
  const fields = []
  if (isHttp) {
    if (exit.label) fields.push(`label=${routeToken(exit.label)}`)
    const via = exit.endpoint || exit.egressIp || ''
    if (via) fields.push(`via=${routeToken(via)}`)
    if (exit.loc) fields.push(`loc=${routeToken(exit.loc)}`)
    if (exit.colo) fields.push(`city=${routeToken(exit.colo)}`)
  } else {
    if (exit.egressIp) fields.push(`egress=${routeToken(exit.egressIp)}`)
    if (exit.loc) fields.push(`loc=${routeToken(exit.loc)}`)
    if (exit.colo) fields.push(`colo=${routeToken(exit.colo)}`)
  }
  return fields.length > 0 ? `${id}(${fields.join(',')})` : id
}

function shortSession(id) {
  const value = String(id || '')
  return value.length > 16 ? `${value.slice(0, 16)}...` : value
}

function findConfigFile(env, options) {
  const explicit = options.configPath || (env.OPENCODE2API_CONFIG && env.OPENCODE2API_CONFIG !== '' ? env.OPENCODE2API_CONFIG : '')
  if (explicit) return explicit
  const useDefault = options.useDefaultConfig ?? (env === process.env)
  if (!useDefault) return ''
  const candidates = []
  candidates.push(join(process.cwd(), 'config.json'))
  if (typeof import.meta.dir === 'string') candidates.push(join(import.meta.dir, 'config.json'))
  const exeDir = process.execPath ? dirname(process.execPath) : ''
  if (exeDir) {
    candidates.push(join(exeDir, 'config.json'))
    candidates.push(join(exeDir, '..', 'config.json'))
  }
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return ''
}

function readConfigFile(path) {
  let parsed
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    throw new Error(`Failed to read config file ${path}: ${error?.message || 'invalid JSON'}`)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Config file ${path} must contain a JSON object`)
  }
  return parsed
}

function readEnvValue(env, name) {
  const value = env[name]
  return value !== undefined && value !== '' ? value : undefined
}

function parseWarpConfig(fileWarp, env) {
  const source = fileWarp && typeof fileWarp === 'object' && !Array.isArray(fileWarp) ? fileWarp : {}
  const num = (envName, key, fallback, minimum = 0) =>
    parseInteger(readEnvValue(env, envName), parseInteger(source[key], fallback, minimum), minimum)
  return {
    enabled: parseBoolean(readEnvValue(env, 'WARP_ENABLED'), parseBoolean(source.enabled, false)),
    size: num('WARP_POOL_SIZE', 'poolSize', 2, 1),
    stack: readEnvValue(env, 'WARP_STACK') ?? source.stack ?? 'ipv6',
    wireproxyPath: readEnvValue(env, 'WARP_WIREPROXY_PATH') ?? source.wireproxyPath ?? '',
    endpoint: readEnvValue(env, 'WARP_ENDPOINT') ?? source.endpoint ?? '',
    apiBase: readEnvValue(env, 'WARP_API_BASE') ?? source.apiBase ?? '',
    probeUrl: readEnvValue(env, 'WARP_PROBE_URL') ?? source.probeUrl ?? '',
    acquireTimeoutMs: num('WARP_ACQUIRE_TIMEOUT_MS', 'acquireTimeoutMs', 20000, 0),
    quotaWindowMs: num('WARP_QUOTA_WINDOW_MS', 'quotaWindowMs', 180000, 1),
    quotaThreshold: num('WARP_QUOTA_THRESHOLD', 'quotaThreshold', 5, 2),
    sessionBreakerWindowMs: num('WARP_SESSION_BREAKER_WINDOW_MS', 'sessionBreakerWindowMs', 60000, 1),
    sessionPenaltyMs: num('WARP_SESSION_PENALTY_MS', 'sessionPenaltyMs', 60000, 1),
    sessionBreakerMaxMs: num('WARP_SESSION_BREAKER_MAX_MS', 'sessionBreakerMaxMs', 300000, 1000),
    defaultCooldownMs: num('WARP_COOLDOWN_MS', 'defaultCooldownMs', 1800000, 1000),
    abuseCooldownMs: num('WARP_ABUSE_COOLDOWN_MS', 'abuseCooldownMs', 900000, 1000),
    refillDelayMs: num('WARP_REFILL_DELAY_MS', 'refillDelayMs', 5000, 100),
    maintenanceMs: num('WARP_MAINTENANCE_MS', 'maintenanceMs', 30000, 0),
    registrationBackoffMs: num('WARP_REGISTRATION_BACKOFF_MS', 'registrationBackoffMs', 1000, 10),
    registrationMaxAttempts: num('WARP_REGISTRATION_MAX_ATTEMPTS', 'registrationMaxAttempts', 3, 1),
    probeTimeoutMs: num('WARP_PROBE_TIMEOUT_MS', 'probeTimeoutMs', 15000, 100),
    startupTimeoutMs: num('WARP_STARTUP_TIMEOUT_MS', 'startupTimeoutMs', 12000, 500),
    failureThreshold: num('WARP_FAILURE_THRESHOLD', 'failureThreshold', 3, 2),
  }
}

function parseFoxyProxyConfig(fileFoxy, env) {
  const source = fileFoxy && typeof fileFoxy === 'object' && !Array.isArray(fileFoxy) ? fileFoxy : {}
  const envPaths = readEnvValue(env, 'FOXYPROXY_PATHS')
  const paths = envPaths !== undefined
    ? normalizeFoxyProxyPaths(envPaths)
    : (source.paths !== undefined ? normalizeFoxyProxyPaths(source.paths) : [...DEFAULT_FOXYPROXY_PATHS])
  return {
    enabled: parseBoolean(readEnvValue(env, 'FOXYPROXY_ENABLED'), parseBoolean(source.enabled, true)),
    paths,
    log: parseBoolean(readEnvValue(env, 'FOXYPROXY_LOG'), parseBoolean(source.log, false)),
    hostAliases: normalizeHostAliases(readEnvValue(env, 'FOXYPROXY_HOST_ALIASES') ?? source.hostAliases ?? {}),
  }
}

export function loadConfig(env = process.env, options = {}) {
  const configPath = findConfigFile(env, options)
  const file = configPath ? readConfigFile(configPath) : {}
  const fileEnv = file.env && typeof file.env === 'object' && !Array.isArray(file.env) ? file.env : {}
  const envValue = (name) => readEnvValue(env, name)
  const upstreamAuth = envValue('OPENCODE_API_KEY') ?? envValue('UPSTREAM_AUTH') ?? file.upstreamAuth ?? 'public'
  let clientApiKey = env.API_KEY !== undefined ? env.API_KEY : (typeof file.clientApiKey === 'string' ? file.clientApiKey : '')
  const keyFile = envValue('API_KEY_FILE') ?? (env.API_KEY === undefined ? (file.clientApiKeyFile || '') : '')
  if (keyFile && env.API_KEY === undefined) {
    try {
      clientApiKey = readFileSync(keyFile, 'utf8').trim()
    } catch (error) {
      throw new Error(`Failed to read API key file ${keyFile}: ${error?.message || 'read error'}`)
    }
  }
  const sessionModeRaw = envValue('ZEN_SESSION_MODE') ?? file.sessionMode ?? 'per-request'
  const retryOn429 = env.ZEN_RETRY_429 !== undefined
    ? env.ZEN_RETRY_429 !== '0'
    : (file.retryOn429 !== undefined ? parseBoolean(file.retryOn429, true) : true)
  const debug = envValue('PROXY_DEBUG') !== undefined
    ? envValue('PROXY_DEBUG') === '1'
    : (envValue('DEBUG_REQUESTS') !== undefined ? envValue('DEBUG_REQUESTS') === '1' : parseBoolean(file.debug, false))
  const host = envValue('HOST') ?? file.host ?? '127.0.0.1'
  const port = parseInteger(envValue('PORT'), parseInteger(file.port, 47821, 1), 1)
  const upstreamBase = String(
    envValue('OPENCODE_BASE') ?? envValue('UPSTREAM_BASE') ?? file.upstreamBase ?? 'https://opencode.ai/inference/openai/v1',
  ).replace(/\/+$/, '')
  return {
    configPath: configPath || null,
    host,
    port,
    upstreamBase,
    upstreamAuthorization: /^Bearer\s+/i.test(upstreamAuth) ? upstreamAuth : `Bearer ${upstreamAuth}`,
    upstreamAuthLabel: /^Bearer\s+/i.test(upstreamAuth) ? upstreamAuth.replace(/^Bearer\s+/i, '') : upstreamAuth,
    clientApiKey,
    uaOverride: envValue('OPENCODE_UA') ?? file.uaOverride ?? '',
    clientVersion: envValue('OPENCODE_CLIENT_VERSION') ?? file.clientVersion ?? '2.6.7',
    sessionMode: sessionModeRaw === 'sticky' ? 'sticky' : 'per-request',
    sessionRotateMs: parseInteger(envValue('ZEN_SESSION_ROTATE_SECONDS'), parseInteger(file.sessionRotateSeconds, 1800, 1), 1) * 1000,
    modelsTtlMs: parseInteger(envValue('ZEN_MODELS_TTL_SECONDS'), parseInteger(file.modelsTtlSeconds, 600, 1), 1) * 1000,
    timeoutMs: parseInteger(envValue('UPSTREAM_TIMEOUT_MS'), parseInteger(file.timeoutMs, 120000, 1), 1),
    minIntervalMs: parseInteger(envValue('ZEN_MIN_INTERVAL_MS'), parseInteger(file.minIntervalMs, 350, 0), 0),
    maxAttempts: parseInteger(envValue('RETRY_MAX_ATTEMPTS'), parseInteger(file.maxAttempts, 2, 1), 1),
    retryOn429,
    envCwd: envValue('OPENCODE_ENV_CWD') ?? fileEnv.cwd ?? '/root',
    envPlatform: envValue('OPENCODE_ENV_PLATFORM') ?? fileEnv.platform ?? 'linux',
    envIsGitRepo: envValue('OPENCODE_ENV_IS_GIT_REPO') ?? fileEnv.isGitRepo ?? 'no',
    debug,
    logFile: envValue('LOG_FILE') ?? file.logFile ?? '',
    logMaxBytes: parseInteger(envValue('LOG_MAX_BYTES'), parseInteger(file.logMaxBytes, DEFAULT_LOG_MAX_BYTES, 1024), 1024),
    warp: parseWarpConfig(file.warp, env),
    foxyproxy: parseFoxyProxyConfig(file.foxyproxy, env),
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function randomBase62(length) {
  const bytes = randomBytes(length)
  let out = ''
  for (let i = 0; i < length; i++) out += BASE62[bytes[i] % 62]
  return out
}

export function generateSessionId(now = Date.now()) {
  const timestamp = BigInt(Math.max(0, Math.floor(now)))
  const counter = BigInt(1 + Math.floor(Math.random() * 63))
  const current = (timestamp << 12n) | counter
  const inverted = (~current) & 0xffffffffffffn
  return `ses_${inverted.toString(16).padStart(12, '0')}${randomBase62(14)}`
}

export function isValidSessionId(value) {
  if (typeof value !== 'string' || !SESSION_RE.test(value)) return false
  const inverted = BigInt(`0x${value.slice(4, 16)}`)
  const invertedLow = Number(inverted & 0xfffn)
  if (invertedLow < 0xfc0) return false
  const current = (~inverted) & 0xffffffffffffn
  const timestamp = Number(current >> 12n)
  return Number.isFinite(timestamp) && timestamp > 0
}

function generateProjectId() {
  return randomBytes(20).toString('hex')
}

function generateTraceHeaders() {
  const traceId = randomBytes(16).toString('hex')
  const spanId = randomBytes(8).toString('hex')
  const parentSpanId = randomBytes(8).toString('hex')
  return {
    b3: `${traceId}-${spanId}-1-${parentSpanId}`,
    traceparent: `00-${traceId}-${spanId}-01`,
  }
}

function incomingTraceHeaders(headers) {
  const traceparent = headers.get('traceparent') || ''
  const b3 = headers.get('b3') || ''
  const tpMatch = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/i.exec(traceparent)
  const b3Match = /^([0-9a-f]{32})-([0-9a-f]{16})-[01](?:-[0-9a-f]{16})?$/i.exec(b3)
  if (tpMatch && b3Match && tpMatch[1].toLowerCase() === b3Match[1].toLowerCase()) {
    return { b3, traceparent }
  }
  return null
}

class IdentityManager {
  constructor(config) {
    this.config = config
    this.lastTimestamp = 0
    this.counter = 0
    this.sticky = null
  }

  nextSessionId() {
    const now = Date.now()
    let timestamp = Math.max(now, this.lastTimestamp)
    if (timestamp === this.lastTimestamp) this.counter += 1
    else this.counter = 1
    if (this.counter > 63) {
      timestamp += 1
      this.counter = 1
    }
    this.lastTimestamp = timestamp
    const current = (BigInt(timestamp) << 12n) | BigInt(this.counter)
    const inverted = (~current) & 0xffffffffffffn
    return `ses_${inverted.toString(16).padStart(12, '0')}${randomBase62(14)}`
  }

  resolve(headers, { fresh = false } = {}) {
    let root = ''
    let child = ''
    let project = ''

    if (this.config.sessionMode === 'sticky') {
      const now = Date.now()
      if (fresh || !this.sticky || now - this.sticky.createdAt > this.config.sessionRotateMs) {
        this.sticky = { session: this.nextSessionId(), project: generateProjectId(), createdAt: now }
      }
      root = this.sticky.session
      child = root
      project = this.sticky.project
    } else {
      // Per-request mode never forwards client quota identifiers.
      root = this.nextSessionId()
      child = root
      project = generateProjectId()
    }

    const ua = this.config.uaOverride
      ? this.config.uaOverride
      : `opencode/latest/${this.config.clientVersion}/cli`
    const trace = (incomingTraceHeaders(headers) || generateTraceHeaders())

    return { root, child, project, ua, client: 'cli', b3: trace.b3, traceparent: trace.traceparent }
  }
}

class Pacer {
  constructor(minIntervalMs) {
    this.minIntervalMs = minIntervalMs
    this.chain = Promise.resolve()
    this.lastStart = 0
  }

  async wait() {
    if (this.minIntervalMs <= 0) return
    const run = this.chain.then(async () => {
      const waitMs = Math.max(0, this.minIntervalMs - (Date.now() - this.lastStart))
      if (waitMs > 0) await sleep(waitMs)
      this.lastStart = Date.now()
    })
    this.chain = run.catch(() => {})
    await run
  }
}

function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...extraHeaders },
  })
}

function errorPayload(message, type = 'invalid_request_error', extra = {}) {
  return { error: { message, type, param: null, code: null, ...extra } }
}

function errorResponse(status, message, type = 'invalid_request_error', extraHeaders = {}) {
  return jsonResponse(errorPayload(message, type), status, extraHeaders)
}

function formatOpenCodeDate(date = new Date()) {
  const day = String(date.getUTCDate()).padStart(2, '0')
  return `${WEEKDAYS[date.getUTCDay()]} ${MONTHS[date.getUTCMonth()]} ${day} ${date.getUTCFullYear()}`
}

export function buildHarnessPrompt(config) {
  const date = formatOpenCodeDate()
  const cwd = config.envCwd
  const details = [
    `Today's date: ${date}`,
    '',
    'Here is some useful information about the environment you are running in:',
    '<env>',
    `  Working directory: ${cwd}`,
    `  Workspace root folder: ${cwd}`,
    `  Is a git repo: ${config.envIsGitRepo}`,
    `  Platform: ${config.envPlatform}`,
    '</env>',
    '',
    'Prefer /tmp/opencode over generic system temporary directories; it is pre-created and approved for external access.',
  ].join('\n')
  return `${HARNESS.promptPrefix}${details}\n`
}

function flattenText(value) {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(flattenText).filter(Boolean).join('\n')
  if (typeof value === 'object') {
    if (typeof value.text === 'string') return value.text
    if (typeof value.content === 'string' || Array.isArray(value.content)) return flattenText(value.content)
  }
  return ''
}

function messageText(message) {
  if (!message || typeof message !== 'object') return ''
  if (message.role === 'assistant' && Array.isArray(message.tool_calls)) return flattenText(message.content)
  return flattenText(message.content)
}

function requestTexts(body, endpoint) {
  const systemTexts = []
  const userTexts = []
  if (endpoint === 'chat') {
    const messages = Array.isArray(body.messages) ? body.messages : []
    for (const message of messages) {
      const text = messageText(message)
      if (message.role === 'system' || message.role === 'developer') systemTexts.push(text)
      else if (message.role === 'user') userTexts.push(text)
    }
  } else {
    if (typeof body.instructions === 'string') systemTexts.push(body.instructions)
    const input = body.input
    if (typeof input === 'string') {
      userTexts.push(input)
    } else if (Array.isArray(input)) {
      for (const item of input) {
        if (!item || typeof item !== 'object') continue
        const role = item.role || (item.type === 'message' ? 'user' : '')
        const text = flattenText(item.content)
        if (role === 'system' || role === 'developer') systemTexts.push(text)
        else if (role === 'user') userTexts.push(text)
      }
    }
  }
  return { systemTexts, userTexts }
}

function hasHarnessMarker(body, endpoint) {
  const { systemTexts, userTexts } = requestTexts(body, endpoint)
  const combined = `${systemTexts.join('\n')}\n${userTexts.slice(0, 2).join('\n')}`
  return HARNESS_MARKERS.some((marker) => combined.includes(marker))
}

function requestLooksLikeOpenCode(headers, body, endpoint) {
  const ua = headers.get('user-agent') || ''
  if (/^opencode\//i.test(ua)) return true
  if (headers.get('x-opencode-client')) return true
  if (isValidSessionId(headers.get('x-opencode-session')) || isValidSessionId(headers.get('x-opencode-session-id'))) {
    return true
  }
  return hasHarnessMarker(body, endpoint)
}

function hasTools(body) {
  return Boolean(
    (Array.isArray(body.tools) && body.tools.length > 0) ||
      (Array.isArray(body.functions) && body.functions.length > 0),
  )
}

function isTitleRequest(body, endpoint) {
  if (hasTools(body)) return false
  if (endpoint === 'chat') {
    const messages = Array.isArray(body.messages) ? body.messages : []
    if (messages.length === 0 || messages.length > 6) return false
    if (messages.some((m) => !m || !['system', 'developer', 'user'].includes(m.role))) return false
  } else {
    const input = Array.isArray(body.input) ? body.input : []
    if (input.length === 0 || input.length > 6) return false
    for (const item of input) {
      const role = item?.role || (item?.type === 'message' ? 'user' : '')
      if (!['system', 'developer', 'user'].includes(role)) return false
    }
  }
  const { systemTexts, userTexts } = requestTexts(body, endpoint)
  const systemText = systemTexts.join('\n').toLowerCase()
  const userText = userTexts.join('\n').toLowerCase()
  if (TITLE_MARKERS.some((marker) => systemText.includes(marker))) return true
  if (/^(generate|create|make)\s+(a\s+)?title\b/.test(userText.trim())) return true
  if (systemText.includes('title')) return true
  return false
}

function makeTitle(body, endpoint) {
  const { userTexts } = requestTexts(body, endpoint)
  let text = (userTexts[0] || '')
    .replace(/<[^>]{1,300}>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!text) return 'New Session'
  text = text.split(' ').slice(0, 6).join(' ')
  text = Array.from(text).slice(0, 40).join('').trim()
  return text || 'New Session'
}

function chatSseTitle(model, title) {
  const id = `chatcmpl-${randomBytes(8).toString('hex')}`
  const created = Math.floor(Date.now() / 1000)
  const chunk = (delta, finish) =>
    `data: ${JSON.stringify({
      id,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`
  return (
    chunk({ role: 'assistant', content: title }, null) +
    chunk({}, 'stop') +
    'data: [DONE]\n\n'
  )
}

function responsesTitleResponse(model, title) {
  const id = `resp_${randomBytes(12).toString('hex')}`
  const created = Math.floor(Date.now() / 1000)
  const messageId = `msg_${randomBytes(12).toString('hex')}`
  const response = {
    id,
    object: 'response',
    created_at: created,
    status: 'completed',
    model,
    output: [
      {
        id: messageId,
        type: 'message',
        status: 'completed',
        role: 'assistant',
        content: [{ type: 'output_text', text: title, annotations: [] }],
      },
    ],
    output_text: title,
  }
  const events = [
    { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
    { type: 'response.in_progress', response: { ...response, status: 'in_progress', output: [] } },
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: { id: messageId, type: 'message', status: 'in_progress', role: 'assistant', content: [] },
    },
    {
      type: 'response.content_part.added',
      item_id: messageId,
      output_index: 0,
      content_index: 0,
      part: { type: 'output_text', text: '', annotations: [] },
    },
    { type: 'response.output_text.delta', item_id: messageId, output_index: 0, content_index: 0, delta: title },
    {
      type: 'response.output_text.done',
      item_id: messageId,
      output_index: 0,
      content_index: 0,
      text: title,
    },
    { type: 'response.output_item.done', output_index: 0, item: response.output[0] },
    { type: 'response.completed', response },
    { type: 'done' },
  ]
  return events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n'
}

function syntheticTitleResponse(body, endpoint, model) {
  const title = makeTitle(body, endpoint)
  const wantsStream = body.stream === true
  if (endpoint === 'chat') {
    if (wantsStream) {
      return new Response(chatSseTitle(model, title), {
        status: 200,
        headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' },
      })
    }
    const id = `chatcmpl-${randomBytes(8).toString('hex')}`
    return jsonResponse({
      id,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [{ index: 0, message: { role: 'assistant', content: title }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    })
  }
  if (wantsStream) {
    return new Response(responsesTitleResponse(model, title), {
      status: 200,
      headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' },
    })
  }
  const messageId = `msg_${randomBytes(12).toString('hex')}`
  return jsonResponse({
    id: `resp_${randomBytes(12).toString('hex')}`,
    object: 'response',
    created_at: Math.floor(Date.now() / 1000),
    status: 'completed',
    model,
    output: [
      {
        id: messageId,
        type: 'message',
        status: 'completed',
        role: 'assistant',
        content: [{ type: 'output_text', text: title, annotations: [] }],
      },
    ],
    output_text: title,
  })
}

function hasSystemHarnessMarker(body, endpoint) {
  const { systemTexts } = requestTexts(body, endpoint)
  return systemTexts.some((text) => HARNESS_MARKERS.some((marker) => text.startsWith(marker)))
}

function injectHarnessChat(body, config) {
  if (hasSystemHarnessMarker(body, 'chat')) return
  const messages = Array.isArray(body.messages) ? body.messages : []
  const systemTexts = []
  const rest = []
  for (const message of messages) {
    if (message && (message.role === 'system' || message.role === 'developer')) {
      const text = messageText(message)
      if (text) systemTexts.push(text)
    } else {
      rest.push(message)
    }
  }
  const harness = buildHarnessPrompt(config)
  const content = systemTexts.length > 0 ? `${harness}\n\n${systemTexts.join('\n\n')}` : harness
  body.messages = [{ role: 'system', content }, ...rest]
}

function injectHarnessResponses(body, config) {
  if (hasSystemHarnessMarker(body, 'responses')) return
  const input = Array.isArray(body.input)
    ? body.input
    : typeof body.input === 'string'
      ? [{ type: 'message', role: 'user', content: inputTextParts(body.input) }]
      : []
  const systemTexts = []
  if (typeof body.instructions === 'string' && body.instructions.trim()) systemTexts.push(body.instructions)
  const rest = []
  for (const item of input) {
    const role = item?.role || (item?.type === 'message' ? 'user' : '')
    if (role === 'system' || role === 'developer') {
      const text = flattenText(item.content)
      if (text) systemTexts.push(text)
    } else {
      rest.push(item)
    }
  }
  delete body.instructions
  const harness = buildHarnessPrompt(config)
  const content = systemTexts.length > 0 ? `${harness}\n\n${systemTexts.join('\n\n')}` : harness
  body.input = [{ type: 'message', role: 'developer', content }, ...rest]
}

function inputTextParts(text) {
  return [{ type: 'input_text', text }]
}

function nbspDescription(description) {
  return typeof description === 'string' ? description.replace(/ /g, '\u00a0') : description
}

function allocateWireName(clientName, used) {
  // The free tier rejects the older fn_ hash alias prefix; mcp__ remains accepted.
  const digest = createHash('sha256').update(clientName).digest('hex').slice(0, 12)
  let wire = `mcp__${digest}`
  let suffix = 2
  while (used.has(wire)) {
    wire = `mcp__${digest}_${suffix}`
    suffix += 1
  }
  used.add(wire)
  return wire
}

function officialChatTools() {
  return structuredClone(HARNESS.tools)
}

function officialResponsesTools() {
  return HARNESS.tools.map((tool) => {
    const fn = tool.function
    return { type: 'function', name: fn.name, description: fn.description, parameters: structuredClone(fn.parameters) }
  })
}

function shapeChatTools(body) {
  const renames = new Map()
  const used = new Set()
  if (Array.isArray(body.functions) && !Array.isArray(body.tools)) {
    body.tools = body.functions.map((fn) => ({
      type: 'function',
      function: {
        name: fn.name,
        description: fn.description || '',
        parameters: fn.parameters || { type: 'object', properties: {} },
      },
    }))
    delete body.functions
  }
  if (Array.isArray(body.tools)) {
    for (const tool of body.tools) {
      if (!tool || tool.type !== 'function' || !tool.function || typeof tool.function.name !== 'string') continue
      const clientName = tool.function.name
      const wire = allocateWireName(clientName, used)
      renames.set(wire, clientName)
      tool.function.name = wire
      tool.function.description = nbspDescription(tool.function.description)
    }
    body.tools.push(...officialChatTools())
  } else {
    body.tools = officialChatTools()
  }
  if (body.tool_choice && typeof body.tool_choice === 'object') {
    const choice = body.tool_choice
    if (choice.function?.name) {
      const clientName = choice.function.name
      const wire = [...renames.entries()].find(([, name]) => name === clientName)?.[0]
      if (wire) choice.function.name = wire
    }
  }
  const messages = Array.isArray(body.messages) ? body.messages : []
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue
    if (Array.isArray(message.tool_calls)) {
      for (const call of message.tool_calls) {
        if (call?.function?.name) {
          const wire = [...renames.entries()].find(([, name]) => name === call.function.name)?.[0]
          if (wire) call.function.name = wire
        }
      }
    }
    if (message.function_call?.name) {
      const wire = [...renames.entries()].find(([, name]) => name === message.function_call.name)?.[0]
      if (wire) message.function_call.name = wire
    }
    if (message.role === 'tool' && typeof message.name === 'string') {
      const wire = [...renames.entries()].find(([, name]) => name === message.name)?.[0]
      if (wire) message.name = wire
    }
  }
  return renames
}

function shapeResponsesTools(body) {
  const renames = new Map()
  const used = new Set()
  if (Array.isArray(body.tools)) {
    for (const tool of body.tools) {
      if (!tool || tool.type !== 'function' || typeof tool.name !== 'string') continue
      const clientName = tool.name
      const wire = allocateWireName(clientName, used)
      renames.set(wire, clientName)
      tool.name = wire
      tool.description = nbspDescription(tool.description)
    }
    body.tools.push(...officialResponsesTools())
  } else {
    body.tools = officialResponsesTools()
  }
  if (body.tool_choice && typeof body.tool_choice === 'object' && body.tool_choice.type === 'function') {
    if (typeof body.tool_choice.name === 'string') {
      const wire = [...renames.entries()].find(([, name]) => name === body.tool_choice.name)?.[0]
      if (wire) body.tool_choice.name = wire
    }
  }
  const input = Array.isArray(body.input) ? body.input : []
  for (const item of input) {
    if (!item || typeof item !== 'object') continue
    if ((item.type === 'function_call' || item.type === 'custom_tool_call') && typeof item.name === 'string') {
      const wire = [...renames.entries()].find(([, name]) => name === item.name)?.[0]
      if (wire) item.name = wire
    }
  }
  return renames
}

function addDefaultCompletionLimit(body, endpoint) {
  if (endpoint === 'chat') {
    if (body.max_completion_tokens === undefined && body.max_tokens === undefined) body.max_completion_tokens = 32000
  } else if (body.max_output_tokens === undefined) {
    body.max_output_tokens = 32000
  }
}

function prepareUpstreamBody(originalBody, endpoint, { openCode, config }) {
  const body = structuredClone(originalBody)
  const clientWantsStream = originalBody.stream === true
  body.stream = true
  addDefaultCompletionLimit(body, endpoint)
  let renames = new Map()
  if (endpoint === 'chat') {
    injectHarnessChat(body, config)
    renames = shapeChatTools(body)
  } else {
    injectHarnessResponses(body, config)
    renames = shapeResponsesTools(body)
  }
  if (endpoint === 'chat') {
    const streamOptions =
      body.stream_options && typeof body.stream_options === 'object' && !Array.isArray(body.stream_options)
        ? body.stream_options
        : {}
    body.stream_options = { ...streamOptions, include_usage: true }
  }
  return { body, renames, clientWantsStream }
}

// Extract tool-call names and rewrite/restore them when mapping client tools to wire names.
function restoreName(name, renames) {
  if (!renames || renames.size === 0) return name
  return renames.get(name) || name
}

function transformChatObject(obj, renames) {
  if (!obj || typeof obj !== 'object') return obj
  if (Array.isArray(obj.choices)) {
    for (const choice of obj.choices) {
      const message = choice?.delta || choice?.message
      if (!message) continue
      if (Array.isArray(message.tool_calls)) {
        for (const call of message.tool_calls) {
          if (call?.function?.name) call.function.name = restoreName(call.function.name, renames)
        }
      }
      if (message.function_call?.name) message.function_call.name = restoreName(message.function_call.name, renames)
    }
  }
  return obj
}

function transformResponsesObject(obj, renames) {
  if (!obj || typeof obj !== 'object') return obj
  const visit = (node) => {
    if (Array.isArray(node)) {
      for (const item of node) visit(item)
      return
    }
    if (!node || typeof node !== 'object') return
    if (
      (node.type === 'function_call' || node.type === 'custom_tool_call') &&
      typeof node.name === 'string'
    ) {
      node.name = restoreName(node.name, renames)
    }
    for (const value of Object.values(node)) {
      if (value && typeof value === 'object') visit(value)
    }
  }
  visit(obj)
  return obj
}

function transformSseEvent(block, renames, endpoint) {
  if (!renames || renames.size === 0) return block
  const lines = block.split(/\r?\n/)
  const dataLines = []
  const outputLines = []
  for (const line of lines) {
    if (line.startsWith('data:')) {
      const value = line.slice(5).trimStart()
      dataLines.push(value)
      outputLines.push({ type: 'data' })
    } else {
      outputLines.push(line)
    }
  }
  if (dataLines.length === 0) return block
  const payload = dataLines.join('\n')
  if (payload === '[DONE]' || payload === '') return block
  let parsed
  try {
    parsed = JSON.parse(payload)
  } catch {
    return block
  }
  if (endpoint === 'chat') transformChatObject(parsed, renames)
  else transformResponsesObject(parsed, renames)
  const serialized = `data: ${JSON.stringify(parsed)}`
  let dataIndex = 0
  return outputLines
    .map((item) => {
      if (item && item.type === 'data') {
        dataIndex += 1
        return dataIndex === 1 ? serialized : 'data:'
      }
      return item
    })
    .join('\n')
}

function responseHeaders(upstreamRes, { stream, contentType }) {
  const headers = new Headers()
  headers.set('content-type', contentType || upstreamRes.headers.get('content-type') || (stream ? 'text/event-stream; charset=utf-8' : 'application/json; charset=utf-8'))
  if (stream) {
    headers.set('cache-control', 'no-cache')
    headers.set('x-accel-buffering', 'no')
  }
  const retryAfter = upstreamRes.headers.get('retry-after')
  if (retryAfter) headers.set('retry-after', retryAfter)
  for (const name of ['x-request-id', 'x-opencode-gate']) {
    const value = upstreamRes.headers.get(name)
    if (value) headers.set(name, value)
  }
  return headers
}

function transformSseStream(upstreamRes, controller, renames, endpoint) {
  const reader = upstreamRes.body.getReader()
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  let buffer = ''
  let closed = false
  return new ReadableStream({
    async pull(streamController) {
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) {
            if (!closed) {
              buffer += decoder.decode()
              const rest = buffer.trim()
              if (rest) streamController.enqueue(encoder.encode(`${transformSseEvent(rest, renames, endpoint)}\n\n`))
              closed = true
              streamController.close()
            }
            return
          }
          buffer += decoder.decode(value, { stream: true })
          let emitted = false
          while (true) {
            const match = /\r?\n\r?\n/.exec(buffer)
            if (!match) break
            const block = buffer.slice(0, match.index)
            buffer = buffer.slice(match.index + match[0].length)
            const transformed = transformSseEvent(block, renames, endpoint)
            streamController.enqueue(encoder.encode(`${transformed}\n\n`))
            emitted = true
          }
          if (emitted) return
        }
      } catch (error) {
        if (!closed) {
          closed = true
          streamController.error(error)
        }
      }
    },
    async cancel(reason) {
      try {
        await reader.cancel(reason)
      } catch {}
      controller.abort(reason)
    },
  })
}

function parseSseText(text) {
  const events = []
  const blocks = text.split(/\r?\n\r?\n/)
  for (const block of blocks) {
    if (!block.trim()) continue
    const dataLines = []
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart())
    }
    if (dataLines.length === 0) continue
    events.push(dataLines.join('\n'))
  }
  return events
}

function aggregateChatSse(text, requestedModel, renames) {
  const state = {
    id: '',
    created: 0,
    model: '',
    systemFingerprint: undefined,
    choices: new Map(),
    usage: null,
  }
  for (const payload of parseSseText(text)) {
    if (payload === '[DONE]' || !payload) continue
    let obj
    try {
      obj = JSON.parse(payload)
    } catch {
      continue
    }
    transformChatObject(obj, renames)
    if (obj.error) return { error: obj.error }
    if (typeof obj.id === 'string') state.id = obj.id
    if (typeof obj.created === 'number') state.created = obj.created
    if (typeof obj.model === 'string') state.model = obj.model
    if (obj.system_fingerprint !== undefined) state.systemFingerprint = obj.system_fingerprint
    if (obj.usage) state.usage = obj.usage
    if (!Array.isArray(obj.choices)) continue
    for (const choice of obj.choices) {
      const index = typeof choice.index === 'number' ? choice.index : 0
      if (!state.choices.has(index)) {
        state.choices.set(index, {
          index,
          role: 'assistant',
          content: '',
          reasoning: '',
          reasoningContent: '',
          toolCalls: new Map(),
          finishReason: null,
        })
      }
      const target = state.choices.get(index)
      const delta = choice.delta || choice.message || {}
      if (typeof delta.role === 'string') target.role = delta.role
      if (typeof delta.content === 'string') target.content += delta.content
      if (typeof delta.reasoning_content === 'string') target.reasoningContent += delta.reasoning_content
      if (typeof delta.reasoning === 'string') target.reasoning += delta.reasoning
      if (Array.isArray(delta.tool_calls)) {
        for (const call of delta.tool_calls) {
          const callIndex = typeof call.index === 'number' ? call.index : target.toolCalls.size
          if (!target.toolCalls.has(callIndex)) {
            target.toolCalls.set(callIndex, { id: '', type: 'function', function: { name: '', arguments: '' } })
          }
          const entry = target.toolCalls.get(callIndex)
          if (call.id) entry.id = call.id
          if (call.type) entry.type = call.type
          if (call.function?.name) entry.function.name = restoreName(call.function.name, renames)
          if (typeof call.function?.arguments === 'string') entry.function.arguments += call.function.arguments
        }
      }
      if (delta.function_call) {
        if (!target.toolCalls.has(0)) {
          target.toolCalls.set(0, { id: `call_${randomBytes(6).toString('hex')}`, type: 'function', function: { name: '', arguments: '' } })
        }
        const entry = target.toolCalls.get(0)
        if (delta.function_call.name) entry.function.name = restoreName(delta.function_call.name, renames)
        if (typeof delta.function_call.arguments === 'string') entry.function.arguments += delta.function_call.arguments
      }
      if (choice.finish_reason !== undefined && choice.finish_reason !== null) target.finishReason = choice.finish_reason
    }
  }
  const choices = [...state.choices.values()]
    .sort((a, b) => a.index - b.index)
    .map((choice) => {
      const message = { role: choice.role || 'assistant' }
      const toolCalls = [...choice.toolCalls.values()].map((call) => ({
        id: call.id || `call_${randomBytes(6).toString('hex')}`,
        type: call.type || 'function',
        function: { name: call.function.name, arguments: call.function.arguments || '{}' },
      }))
      if (choice.content === '' && toolCalls.length > 0) message.content = null
      else message.content = choice.content
      if (choice.reasoningContent) message.reasoning_content = choice.reasoningContent
      if (choice.reasoning) message.reasoning = choice.reasoning
      if (toolCalls.length > 0) message.tool_calls = toolCalls
      return {
        index: choice.index,
        message,
        finish_reason: choice.finishReason || (toolCalls.length > 0 ? 'tool_calls' : 'stop'),
      }
    })
  const result = {
    id: state.id || `chatcmpl-${randomBytes(8).toString('hex')}`,
    object: 'chat.completion',
    created: state.created || Math.floor(Date.now() / 1000),
    model: state.model || requestedModel,
    choices,
    usage: state.usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  }
  if (state.systemFingerprint !== undefined) result.system_fingerprint = state.systemFingerprint
  return result
}

function aggregateResponsesSse(text, requestedModel, renames) {
  let base = null
  const items = new Map()
  const textByItem = new Map()
  let completed = null
  for (const payload of parseSseText(text)) {
    if (payload === '[DONE]' || !payload) continue
    let obj
    try {
      obj = JSON.parse(payload)
    } catch {
      continue
    }
    if (obj.type === 'response.created' || obj.type === 'response.in_progress') {
      if (obj.response && !base) base = structuredClone(obj.response)
      continue
    }
    if (obj.type === 'response.output_item.added' || obj.type === 'response.output_item.done') {
      if (typeof obj.output_index === 'number' && obj.item) items.set(obj.output_index, structuredClone(obj.item))
      continue
    }
    if (obj.type === 'response.output_text.delta' && typeof obj.delta === 'string') {
      const key = obj.item_id || String(obj.output_index ?? 0)
      textByItem.set(key, (textByItem.get(key) || '') + obj.delta)
      continue
    }
    if (obj.type === 'response.completed' || obj.type === 'response.incomplete' || obj.type === 'response.failed') {
      completed = obj
    }
  }
  if (completed?.response) {
    const result = structuredClone(completed.response)
    transformResponsesObject(result, renames)
    return result
  }
  if (completed) {
    transformResponsesObject(completed, renames)
    return completed
  }
  const output = [...items.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, item]) => item)
  for (let index = 0; index < output.length; index++) {
    const item = output[index]
    if (item?.type === 'message' && Array.isArray(item.content) && item.content.length === 0) {
      const key = item.id || String(index)
      const textValue = textByItem.get(key) || ''
      item.content = [{ type: 'output_text', text: textValue, annotations: [] }]
    }
  }
  if (output.length === 0 && textByItem.size > 0) {
    for (const [key, value] of textByItem.entries()) {
      output.push({
        id: key,
        type: 'message',
        status: 'completed',
        role: 'assistant',
        content: [{ type: 'output_text', text: value, annotations: [] }],
      })
    }
  }
  const result = {
    id: base?.id || `resp_${randomBytes(12).toString('hex')}`,
    object: 'response',
    created_at: base?.created_at || Math.floor(Date.now() / 1000),
    status: 'completed',
    model: base?.model || requestedModel,
    output,
    usage: base?.usage || { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
  }
  transformResponsesObject(result, renames)
  return result
}

function buildUpstreamHeaders(config, identity, { method = 'POST', accept = '*/*' } = {}) {
  const headers = {
    accept,
    authorization: config.upstreamAuthorization,
    'user-agent': identity.ua,
    'x-opencode-client': identity.client,
    'x-opencode-project': identity.project,
    'x-opencode-session': identity.root,
    'x-opencode-session-id': identity.child,
    'x-session-affinity': identity.root,
    'x-session-id': identity.root,
    b3: identity.b3,
    traceparent: identity.traceparent,
  }
  if (method !== 'GET' && method !== 'HEAD') headers['content-type'] = 'application/json'
  return headers
}

function isFreeModel(model) {
  if (!model || model.type !== 'chat') return false
  const api = model.api || {}
  if (!api['chat-completions'] && !api.responses) return false
  const text = model.cost?.text
  const input = text?.input?.price
  const output = text?.output?.price
  return input === 0 && output === 0
}

function filterFreeModels(payload) {
  const list = Array.isArray(payload) ? payload : Array.isArray(payload?.data) ? payload.data : []
  return list.filter(isFreeModel)
}

class UpstreamError extends Error {
  constructor(message, kind) {
    super(message)
    this.name = 'UpstreamError'
    this.kind = kind
  }
}

function classifyError(status, text) {
  const lower = String(text || '').toLowerCase()
  let type = ''
  let message = ''
  try {
    const parsed = JSON.parse(text)
    type = String(parsed?.error?.type || parsed?.type || '')
    message = String(parsed?.error?.message || parsed?.message || '')
  } catch {}
  const combined = `${type} ${message} ${lower}`
  const isRegion = combined.includes('regionerror') || combined.includes('not available in your country')
  const isIpAbuse =
    combined.includes('abusive traffic') ||
    combined.includes('abuse traffic') ||
    combined.includes('abuse of traffic') ||
    (combined.includes("free models aren't available") && combined.includes('current network'))
  const isShape403 = status === 403 && !isRegion && !isIpAbuse
  const is429Free = status === 429 && !isIpAbuse
  return { type, message, isRegion, isIpAbuse, isShape403, is429Free }
}

export function createRotationPool(config, options = {}) {
  const warpEnabled = Boolean(config.warp?.enabled)
  const foxy = config.foxyproxy || { enabled: false, paths: [], log: false }
  if (!warpEnabled && !foxy.enabled) return null
  const pool = new WarpPool({
    ...(config.warp || {}),
    warpEnabled,
    foxyproxy: foxy,
    foxyProxyOptions: {
      cwd: options.cwd || process.cwd(),
      configDir: config.configPath ? dirname(config.configPath) : '',
    },
    ...(options.log ? { log: options.log } : {}),
  })
  if (!warpEnabled && !pool.hasRotationRoutes()) return null
  return pool
}

export function createHandler(config = loadConfig(), upstreamFetch = fetch, options = {}) {
  const identityManager = new IdentityManager(config)
  const pacer = new Pacer(config.minIntervalMs)
  const logger = options.logger || new BoundLogger({ console: Boolean(config.debug), debug: Boolean(config.debug) })
  const state = {
    modelsCache: null,
    lastError: null,
  }
  let warpPool = null
  if (options.warpPool !== undefined) {
    warpPool = options.warpPool
  } else {
    const warpLog = options.log || ((...args) => logger.info('[warp]', ...args))
    warpPool = createRotationPool(config, { ...options, log: warpLog })
  }
  if (warpPool?.start && options.autoStart !== false) warpPool.start()

  function debugLine(...parts) {
    logger.debug(...parts)
  }

  function warpStatus() {
    if (!warpPool) return { enabled: false, ready: true }
    try {
      return typeof warpPool.getStatus === 'function' ? warpPool.getStatus() : { enabled: true, ready: true }
    } catch (error) {
      return { enabled: true, ready: false, lastError: String(error?.message || error).slice(0, 200) }
    }
  }

  function readyNow() {
    if (!warpPool) return true
    try {
      return typeof warpPool.isReady === 'function' ? Boolean(warpPool.isReady()) : true
    } catch {
      return false
    }
  }

  async function fetchUpstream(endpoint, bodyText, identity, {
    method = 'POST',
    accept = '*/*',
    overrideBody,
    sessionKey,
    excludeExitIds = [],
  } = {}) {
    await pacer.wait()
    let exit = null
    if (warpPool) {
      let selection
      try {
        selection = await warpPool.acquire(sessionKey || identity.root, { excludeExitIds })
      } catch (error) {
        const wrapped = new UpstreamError(`WARP exit selection failed: ${error?.message || 'unknown error'}`, 'warp')
        wrapped.reason = 'acquire_failed'
        wrapped.retryAfterMs = 0
        throw wrapped
      }
      if (!selection || !selection.exit) {
        const wrapped = new UpstreamError(`No WARP exit available: ${selection?.reason || 'unavailable'}`, 'warp')
        wrapped.reason = selection?.reason || 'unavailable'
        wrapped.retryAfterMs = selection?.retryAfterMs || 0
        throw wrapped
      }
      exit = selection.exit
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('upstream timeout')), config.timeoutMs)
    const url = `${config.upstreamBase}${endpoint}`
    const init = {
      method,
      headers: buildUpstreamHeaders(config, identity, { method, accept }),
      signal: controller.signal,
    }
    if (exit?.proxyUrl) init.proxy = exit.proxyUrl
    const payload = overrideBody !== undefined ? overrideBody : bodyText
    if (method !== 'GET' && method !== 'HEAD' && payload !== undefined && payload !== null) init.body = payload
    try {
      const response = await upstreamFetch(url, init)
      clearTimeout(timer)
      return { response, controller, exit }
    } catch (error) {
      clearTimeout(timer)
      const message = error?.message || String(error)
      const kind = controller.signal.aborted || /abort|timeout/i.test(message) ? 'timeout' : 'network'
      if (warpPool && exit) warpPool.markFailure(exit, kind)
      const failure = new UpstreamError(
        kind === 'timeout' ? 'Upstream request timed out' : `Upstream request failed: ${message}`,
        kind,
      )
      if (exit) failure.exitId = exit.id
      failure.route = describeExit(exit)
      throw failure
    }
  }

  async function getModels(force = false) {
    if (!force && state.modelsCache && Date.now() - state.modelsCache.fetchedAt < config.modelsTtlMs) {
      return state.modelsCache
    }
    try {
      const identity = identityManager.resolve(new Headers())
      const { response, exit } = await fetchUpstream('/models', null, identity, {
        method: 'GET',
        accept: 'application/json',
        sessionKey: identity.root,
      })
      debugLine('models upstream', `route=${describeExit(exit)}`, `status=${response.status}`)
      const text = await response.text()
      if (!response.ok) {
        const info = classifyError(response.status, text)
        if (warpPool && exit) {
          if (info.is429Free) warpPool.mark429(exit, identity.root, parseRetryAfterMs(response.headers.get('retry-after')))
          else if (info.isIpAbuse) warpPool.markAbuse(exit)
          else if (response.status >= 500 && response.status < 600) warpPool.markFailure(exit, `models_${response.status}`)
        }
        throw new UpstreamError(`Upstream models request failed with ${response.status}`, 'models')
      }
      if (warpPool && exit) warpPool.markSuccess(exit, identity.root)
      const parsed = JSON.parse(text)
      const models = filterFreeModels(parsed)
      if (models.length === 0) throw new UpstreamError('Upstream models response contained no free chat models', 'models')
      state.modelsCache = { models, fetchedAt: Date.now(), source: 'upstream' }
      return state.modelsCache
    } catch (error) {
      const previous = state.modelsCache
      if (previous && previous.models.length > 0) {
        debugLine('models refresh failed, using cached list:', error.message)
        return previous
      }
      const models = structuredClone(HARNESS.fallbackModels)
      state.modelsCache = { models, fetchedAt: Date.now(), source: 'fallback' }
      debugLine('models refresh failed, using built-in fallback list:', error.message)
      return state.modelsCache
    }
  }

  function rememberError(status, text) {
    let message = String(text || '')
    if (message.length > 600) message = `${message.slice(0, 600)}...`
    state.lastError = { status, message, at: new Date().toISOString() }
  }

  async function forwardEndpoint(request, endpoint, body, requestMeta = { route: 'direct', attempts: [] }) {
    const incomingHeaders = request.headers
    const openCode = requestLooksLikeOpenCode(incomingHeaders, body, endpoint)
    const model = typeof body.model === 'string' ? body.model : ''
    const hasRequestTools = hasTools(body)
    if (isTitleRequest(body, endpoint)) {
      const title = makeTitle(body, endpoint)
      debugLine('title request synthesized locally', `endpoint=${endpoint}`, `model=${model}`)
      const titleResponse = syntheticTitleResponse(body, endpoint, model)
      requestMeta.route = 'local-title'
      requestMeta.attempts.push({ route: 'local-title', status: titleResponse.status, ms: 0 })
      return titleResponse
    }

    const prepared = prepareUpstreamBody(body, endpoint, { openCode, config })
    const bodyText = JSON.stringify(prepared.body)
    const upstreamPath = endpoint === 'chat' ? '/chat/completions' : '/responses'

    let identity = identityManager.resolve(incomingHeaders)
    let affinityKey = identity.root
    let attempt = 0
    const maxAttempts = Math.max(1, config.maxAttempts || 2)
    const excludeExitIds = []
    let lastErrorResponse = null
    while (attempt < maxAttempts) {
      const attemptStartedAt = Date.now()
      try {
        const { response, controller, exit } = await fetchUpstream(upstreamPath, bodyText, identity, {
          accept: '*/*',
          sessionKey: affinityKey,
          excludeExitIds,
        })
        const route = describeExit(exit)
        const attemptMs = Date.now() - attemptStartedAt
        requestMeta.route = route
        requestMeta.attempts.push({ route, status: response.status, ms: attemptMs })
        debugLine(
          'upstream attempt',
          `endpoint=${endpoint}`,
          `attempt=${attempt + 1}`,
          `route=${route}`,
          `session=${shortSession(identity.root)}`,
          `status=${response.status}`,
          `ms=${attemptMs}`,
        )
        if (response.ok) {
          if (warpPool && exit) warpPool.markSuccess(exit, affinityKey)
          const contentType = response.headers.get('content-type') || ''
          const isSse = contentType.includes('text/event-stream')
          if (!prepared.clientWantsStream) {
            const text = await response.text()
            if (!isSse) {
              let parsed = null
              try {
                parsed = JSON.parse(text)
              } catch {}
              if (parsed) {
                if (endpoint === 'chat') transformChatObject(parsed, prepared.renames)
                else transformResponsesObject(parsed, prepared.renames)
                const requestId = response.headers.get('x-request-id')
                return jsonResponse(parsed, response.status, requestId ? { 'x-request-id': requestId } : {})
              }
              return new Response(text, { status: response.status, headers: responseHeaders(response, { stream: false }) })
            }
            const aggregated =
              endpoint === 'chat'
                ? aggregateChatSse(text, model, prepared.renames)
                : aggregateResponsesSse(text, model, prepared.renames)
            if (aggregated?.error) {
              rememberError(502, JSON.stringify(aggregated))
              return jsonResponse({ error: aggregated.error }, 502)
            }
            return jsonResponse(aggregated, 200)
          }

          if (!isSse) {
            const text = await response.text()
            let parsed = null
            try {
              parsed = JSON.parse(text)
            } catch {}
            if (parsed) {
              if (endpoint === 'chat') transformChatObject(parsed, prepared.renames)
              else transformResponsesObject(parsed, prepared.renames)
              return new Response(JSON.stringify(parsed), {
                status: response.status,
                headers: responseHeaders(response, { stream: true, contentType: 'application/json; charset=utf-8' }),
              })
            }
            return new Response(text, { status: response.status, headers: responseHeaders(response, { stream: true }) })
          }

          const headers = responseHeaders(response, { stream: true })
          if (prepared.renames.size === 0) {
            return new Response(response.body, { status: response.status, headers })
          }
          const stream = transformSseStream(response, controller, prepared.renames, endpoint)
          return new Response(stream, { status: response.status, headers })
        }

        const errorText = await response.text()
        const info = classifyError(response.status, errorText)
        const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'))
        if (warpPool && exit) {
          if (info.is429Free) warpPool.mark429(exit, affinityKey, retryAfterMs)
          else if (info.isIpAbuse) warpPool.markAbuse(exit)
          else if (response.status >= 500 && response.status < 600) warpPool.markFailure(exit, `http_${response.status}`)
        }
        rememberError(response.status, errorText)

        const retryable429 = info.is429Free && config.retryOn429
        const retryable5xx = response.status >= 500 && response.status < 600
        const shouldRetry = attempt < maxAttempts - 1 && (info.isShape403 || retryable429 || retryable5xx)
        if (shouldRetry) {
          attempt += 1
          if (warpPool && exit && (retryable429 || retryable5xx)) excludeExitIds.push(exit.id)
          if (info.isShape403 || retryable429) {
            identity = identityManager.resolve(incomingHeaders, { fresh: true })
            affinityKey = identity.root
            debugLine('retrying with fresh identity', `attempt=${attempt + 1}`, `session=${shortSession(affinityKey)}`)
          }
          await sleep(attempt === 1 ? 120 : 250)
          continue
        }

        const headers = new Headers()
        const upstreamType = response.headers.get('content-type')
        headers.set('content-type', upstreamType || 'application/json; charset=utf-8')
        const retryAfter = response.headers.get('retry-after')
        if (retryAfter) headers.set('retry-after', retryAfter)
        for (const name of ['x-request-id', 'x-opencode-gate']) {
          const value = response.headers.get(name)
          if (value) headers.set(name, value)
        }
        lastErrorResponse = new Response(errorText || JSON.stringify(errorPayload(`Upstream returned HTTP ${response.status}`, 'upstream_error')), {
          status: response.status,
          headers,
        })
        return lastErrorResponse
      } catch (error) {
        if (error.kind === 'warp') {
          const route = `none(${routeToken(error.reason || 'warp', 32)})`
          const attemptMs = Date.now() - attemptStartedAt
          requestMeta.route = route
          const retryAfterSec = error.retryAfterMs > 0 ? Math.max(1, Math.ceil(error.retryAfterMs / 1000)) : 0
          const quotaBlocked = ['session_backoff', 'session_cooldown', 'cooldown', 'excluded'].includes(error.reason)
          const status = quotaBlocked ? 429 : 503
          requestMeta.attempts.push({ route, status, error: error.reason || 'warp', ms: attemptMs })
          debugLine('upstream attempt', `endpoint=${endpoint}`, `attempt=${attempt + 1}`, `route=${route}`, `status=${status}`, `ms=${attemptMs}`)
          const type = quotaBlocked ? 'FreeUsageLimitError' : 'WarpUnavailableError'
          const message = quotaBlocked
            ? 'Free usage limit reached on active proxy exits. Retry later.'
            : 'No proxy exit is ready yet. Retry later.'
          rememberError(status, message)
          const extraHeaders = retryAfterSec ? { 'retry-after': String(retryAfterSec) } : {}
          return errorResponse(status, message, type, extraHeaders)
        }
        const route = error.route || (error.exitId ? `exit-${error.exitId}` : 'direct')
        const attemptMs = Date.now() - attemptStartedAt
        const status = error.kind === 'timeout' ? 504 : 502
        requestMeta.route = route
        requestMeta.attempts.push({ route, status, error: error.kind || 'network', ms: attemptMs })
        debugLine('upstream attempt', `endpoint=${endpoint}`, `attempt=${attempt + 1}`, `route=${route}`, `session=${shortSession(identity.root)}`, `status=${status}`, `error=${error.kind || 'network'}`, `ms=${attemptMs}`)
        rememberError(status, error.message)
        if (attempt < maxAttempts - 1) {
          attempt += 1
          if (error.exitId) excludeExitIds.push(error.exitId)
          await sleep(150)
          continue
        }
        const type = error.kind === 'timeout' ? 'upstream_timeout' : 'upstream_error'
        return errorResponse(status, error.message || 'Upstream request failed', type)
      }
    }
    if (lastErrorResponse) return lastErrorResponse
    return errorResponse(502, 'Upstream request failed', 'upstream_error')
  }

  async function handle(request) {
    const startedAt = Date.now()
    const url = new URL(request.url)
    let path = url.pathname
    if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1)
    const method = request.method.toUpperCase()

    if (method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'access-control-allow-origin': '*',
          'access-control-allow-methods': 'GET, POST, OPTIONS',
          'access-control-allow-headers': 'authorization, content-type, x-api-key',
        },
      })
    }

    if (method === 'GET' && (path === '/' || path === '/health')) {
      return jsonResponse({
        ok: true,
        ready: readyNow(),
        service: 'opencode2api',
        runtime: typeof Bun !== 'undefined' ? `bun ${Bun.version}` : 'node',
        upstream: config.upstreamBase,
        warp: warpStatus(),
        endpoints: ['/health', '/ready', '/__session', '/v1/models', '/v1/models/:id', '/v1/chat/completions', '/v1/responses'],
      })
    }

    if (method === 'GET' && path === '/ready') {
      const ready = readyNow()
      const body = { ok: ready, ready, service: 'opencode2api', warp: warpStatus() }
      return jsonResponse(body, ready ? 200 : 503)
    }

    if (method === 'GET' && path === '/__session') {
      const sample = identityManager.resolve(new Headers())
      const cache = state.modelsCache
      return jsonResponse({
        ok: true,
        ready: readyNow(),
        runtime: typeof Bun !== 'undefined' ? `bun ${Bun.version}` : 'node',
        session_mode: config.sessionMode,
        session_rotate_seconds: config.sessionMode === 'sticky' ? Math.floor(config.sessionRotateMs / 1000) : null,
        max_attempts: config.maxAttempts,
        sample_session_id: sample.root,
        sample_project_id: sample.project,
        upstream: config.upstreamBase,
        auth: config.upstreamAuthLabel === 'public' ? 'public' : 'configured',
        models_cached: Boolean(cache),
        models_count: cache?.models?.length || 0,
        models_source: cache?.source || null,
        models_updated_at: cache ? new Date(cache.fetchedAt).toISOString() : null,
        last_upstream_error: state.lastError,
        warp: warpStatus(),
      })
    }

    if (config.clientApiKey && (path === '/v1/models' || path.startsWith('/v1/models/') || path === '/v1/chat/completions' || path === '/v1/responses' || path === '/chat/completions' || path === '/responses')) {
      const authorization = request.headers.get('authorization') || ''
      const bearer = authorization.toLowerCase().startsWith('bearer ') ? authorization.slice(7).trim() : ''
      const apiKey = request.headers.get('x-api-key') || ''
      if (bearer !== config.clientApiKey && apiKey !== config.clientApiKey) {
        return errorResponse(401, 'Invalid API key', 'authentication_error')
      }
    }

    if (method === 'GET' && (path === '/v1/models' || path === '/models')) {
      const cache = await getModels()
      return jsonResponse({ object: 'list', data: cache.models })
    }

    if (method === 'GET' && (path.startsWith('/v1/models/') || path.startsWith('/models/'))) {
      const prefix = path.startsWith('/v1/models/') ? '/v1/models/' : '/models/'
      const modelId = decodeURIComponent(path.slice(prefix.length))
      const cache = await getModels()
      const model = cache.models.find((item) => item.id === modelId)
      if (!model) return errorResponse(404, `Model not found: ${modelId}`, 'invalid_request_error')
      return jsonResponse(model)
    }

    const isChat = path === '/v1/chat/completions' || path === '/chat/completions'
    const isResponses = path === '/v1/responses' || path === '/responses'
    if (method !== 'POST' || (!isChat && !isResponses)) {
      return errorResponse(404, `Not found: ${method} ${path}`, 'not_found_error')
    }

    let body
    try {
      body = await request.json()
    } catch {
      return errorResponse(400, 'Request body must be valid JSON', 'invalid_request_error')
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return errorResponse(400, 'Request body must be a JSON object', 'invalid_request_error')
    }
    if (typeof body.model !== 'string' || body.model.trim() === '') {
      return errorResponse(400, 'Missing required field: model', 'invalid_request_error')
    }

    const endpoint = isChat ? 'chat' : 'responses'
    const requestMeta = { route: 'direct', attempts: [] }
    const response = await forwardEndpoint(request, endpoint, body, requestMeta)
    const summary = [
      `${method} ${path}`,
      `model=${logPart(body.model)}`,
      `mode=${requestLooksLikeOpenCode(request.headers, body, endpoint) ? 'opencode' : 'generic'}`,
      `tools=${hasTools(body) ? body.tools?.length || body.functions?.length || 0 : 0}`,
      `status=${response.status}`,
      `ms=${Date.now() - startedAt}`,
      `route=${requestMeta.route || 'direct'}`,
      `attempts=${requestMeta.attempts.length}`,
    ]
    if (requestMeta.attempts.length > 1) {
      summary.push(`routes=${requestMeta.attempts.map((item) => `${item.route}:${item.status || item.error || 'error'}`).join(',')}`)
    }
    logger.info(...summary)
    return response
  }

  handle.warpPool = warpPool
  handle.stop = () => warpPool?.stop?.()
  return handle
}

export { HARNESS, isFreeModel, filterFreeModels, isTitleRequest, prepareUpstreamBody }
export { aggregateChatSse, aggregateResponsesSse, transformSseEvent }

if (import.meta.main) {
  const config = loadConfig()
  const logFilePath = config.logFile || join(process.cwd(), 'opencode2api.log')
  const logger = new BoundLogger({
    filePath: logFilePath,
    maxBytes: config.logMaxBytes,
    console: true,
    debug: config.debug,
  })
  const warpPool = createRotationPool(config, { log: (...args) => logger.info('[warp]', ...args) })
  if (warpPool) warpPool.start()
  const handler = createHandler(config, fetch, { warpPool, autoStart: false, logger })
  const server = Bun.serve({ hostname: config.host, port: config.port, fetch: handler })
  const warpLabel = config.warp?.enabled ? `warp=on(pool=${config.warp.size})` : 'warp=off'
  let foxyLabel = 'foxy=off'
  if (warpPool?.foxyState?.enabled) {
    const staticCount = warpPool.exits.filter((exit) => exit.staticProxy && !exit.retired).length
    foxyLabel = `foxy=on(routes=${staticCount})`
  }
  logger.info(
    `listening on http://${config.host}:${server.port} -> ${config.upstreamBase}`,
    `auth=${config.upstreamAuthLabel === 'public' ? 'public' : 'configured'}`,
    warpLabel,
    foxyLabel,
    `runtime=bun ${Bun.version}`,
    `log=${logger.filePath || 'off'}`,
    `logMaxBytes=${logger.maxBytes}`,
  )
  let shuttingDown = false
  const shutdown = (signal) => {
    if (shuttingDown) return
    shuttingDown = true
    logger.info(`shutting down`, signal ? `signal=${signal}` : '')
    try {
      warpPool?.stop()
    } catch {}
    try {
      server.stop(true)
    } catch {}
    process.exit(signal ? 0 : 0)
  }
  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('SIGTERM', () => shutdown('SIGTERM'))
}
