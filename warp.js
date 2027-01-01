import { createHash, generateKeyPairSync } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadFoxyProxyRoutes } from './foxyproxy.js'

export const CLOUDFLARE_API_BASE = 'https://api.cloudflareclient.com/v0i1909051800'
export const WIREPROXY_VERSION = '1.1.3'
export const DEFAULT_PROBE_URL = 'https://www.cloudflare.com/cdn-cgi/trace'
export const FALLBACK_WARP_ENDPOINTS = [
  '162.159.192.3:2408',
  '162.159.192.1:2408',
  '162.159.193.1:2408',
]
const DEFAULT_PEER_PUBLIC_KEY = 'bmXOC+F1FxEMF9dyiK2H5/1SUtzH0JuVo51h2wPfgyo='

export class WarpRegistrationError extends Error {
  constructor(message, { status = 0, retryAfterMs = 0, code = 'registration_failed' } = {}) {
    super(message)
    this.name = 'WarpRegistrationError'
    this.status = status
    this.retryAfterMs = retryAfterMs
    this.code = code
  }
}

export function parseRetryAfterMs(value, now = Date.now()) {
  if (value === null || value === undefined) return 0
  const raw = String(value).trim()
  if (!raw) return 0
  if (/^\d+(?:\.\d+)?$/.test(raw)) return Math.max(0, Math.round(Number(raw) * 1000))
  const parsed = Date.parse(raw)
  if (Number.isNaN(parsed)) return 0
  return Math.max(0, parsed - now)
}

export function generateWireGuardKeypair() {
  const { publicKey, privateKey } = generateKeyPairSync('x25519')
  const pub = publicKey.export({ type: 'spki', format: 'der' })
  const priv = privateKey.export({ type: 'pkcs8', format: 'der' })
  return {
    publicKey: Buffer.from(pub).subarray(-32).toString('base64'),
    privateKey: Buffer.from(priv).subarray(-32).toString('base64'),
  }
}

function normalizeHostPort(hostPort, port) {
  const raw = String(hostPort || '').trim()
  if (!raw) return ''
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']')
    if (end > 0) {
      const host = raw.slice(0, end + 1)
      const rest = raw.slice(end + 1)
      if (/^:\d+$/.test(rest)) {
        const existing = Number(rest.slice(1))
        return `${host}:${existing > 0 ? existing : port}`
      }
      return `${host}:${port}`
    }
  }
  const lastColon = raw.lastIndexOf(':')
  if (lastColon > 0 && raw.indexOf(':') === lastColon) {
    const host = raw.slice(0, lastColon)
    const existing = Number(raw.slice(lastColon + 1))
    if (Number.isFinite(existing)) return `${host}:${existing > 0 ? existing : port}`
  }
  return `${raw}:${port}`
}

export function chooseWarpEndpoint(endpoint, override = '') {
  if (override) return String(override).trim()
  if (typeof endpoint === 'string' && endpoint.trim()) {
    const raw = endpoint.trim()
    if (raw.startsWith('[')) return raw
    if (raw.includes(':') && /^[^:]+:\d+$/.test(raw)) {
      const port = Number(raw.slice(raw.lastIndexOf(':') + 1))
      if (port > 0) return raw
    }
  }
  if (endpoint && typeof endpoint === 'object') {
    const ports = Array.isArray(endpoint.ports) && endpoint.ports.length ? endpoint.ports : [2408]
    const port = Number(ports[0]) > 0 ? Number(ports[0]) : 2408
    const v4 = endpoint.v4 || endpoint.ipv4
    if (v4) {
      const candidate = normalizeHostPort(v4, port)
      if (!candidate.startsWith('[')) return candidate
    }
    const host = endpoint.host || endpoint.hostname
    if (host) {
      const candidate = normalizeHostPort(host, port)
      if (!String(host).includes(':')) return candidate
    }
  }
  return FALLBACK_WARP_ENDPOINTS[0]
}

export function expandIpv6(ip) {
  const address = String(ip || '').trim().toLowerCase().split('%')[0]
  if (!address.includes(':')) throw new Error('not an IPv6 address')
  const halves = address.split('::')
  const left = halves[0] ? halves[0].split(':') : []
  const right = halves.length > 1 && halves[1] ? halves[1].split(':') : []
  if (halves.length === 1) {
    if (left.length !== 8) throw new Error('invalid IPv6 address')
    return left
  }
  const fill = 8 - left.length - right.length
  if (fill < 0) throw new Error('invalid IPv6 address')
  return [...left, ...Array(fill).fill('0'), ...right]
}

export function egressKeyForIp(ip) {
  const value = String(ip || '').trim()
  if (!value) return ''
  if (value.includes(':')) {
    const groups = expandIpv6(value).map((part) => parseInt(part || '0', 16).toString(16))
    return `v6:${groups.slice(0, 4).join(':')}`
  }
  return `v4:${value}`
}

export function buildWireproxyConfig(device, { bindHost = '127.0.0.1', bindPort, stack = 'ipv6', endpoint = '' } = {}) {
  if (!device?.privateKey || !device?.peerPublicKey) throw new Error('incomplete WARP device')
  if (!bindPort) throw new Error('wireproxy bind port is required')
  const mode = stack === 'ipv4' || stack === 'dual' ? stack : 'ipv6'
  const v4 = String(device.addresses?.v4 || '').trim()
  const v6 = String(device.addresses?.v6 || '').trim()
  const addresses = []
  let dns = ''
  if (mode === 'ipv6' || mode === 'dual') {
    if (!v6) throw new Error('WARP device has no IPv6 address')
    addresses.push(v6.includes('/') ? v6 : `${v6}/128`)
    dns = '2606:4700:4700::1111'
  }
  if (mode === 'ipv4' || mode === 'dual') {
    if (!v4) throw new Error('WARP device has no IPv4 address')
    addresses.push(v4.includes('/') ? v4 : `${v4}/32`)
    dns = mode === 'dual' ? '1.1.1.1, 2606:4700:4700::1111' : '1.1.1.1'
  }
  const peerEndpoint = endpoint || device.endpoint || FALLBACK_WARP_ENDPOINTS[0]
  return [
    '[Interface]',
    `Address = ${addresses.join(', ')}`,
    `PrivateKey = ${device.privateKey}`,
    `DNS = ${dns}`,
    '',
    '[Peer]',
    `PublicKey = ${device.peerPublicKey}`,
    `Endpoint = ${peerEndpoint}`,
    'AllowedIPs = 0.0.0.0/0, ::/0',
    'PersistentKeepalive = 25',
    '',
    '[http]',
    `BindAddress = ${bindHost}:${bindPort}`,
    '',
  ].join('\n')
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function defaultSpawn(command, args) {
  return Bun.spawn([command, ...args], { stdout: 'ignore', stderr: 'ignore', stdin: 'ignore' })
}

export function findWireproxyPath({ explicit = '', cwd = process.cwd(), execPath = process.execPath } = {}) {
  const names = process.platform === 'win32' ? ['wireproxy.exe', 'wireproxy'] : ['wireproxy']
  const candidates = []
  if (explicit) candidates.push(explicit)
  if (process.env.WARP_WIREPROXY_PATH) candidates.push(process.env.WARP_WIREPROXY_PATH)
  for (const name of names) {
    candidates.push(join(cwd, 'bin', name))
    if (execPath) {
      const exeDir = join(execPath, '..')
      candidates.push(join(exeDir, 'bin', name))
      candidates.push(join(exeDir, '..', 'bin', name))
      candidates.push(join(exeDir, name))
    }
  }
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate
  }
  if (typeof Bun !== 'undefined' && typeof Bun.which === 'function') {
    for (const name of names) {
      const found = Bun.which(name)
      if (found) return found
    }
  }
  return ''
}

async function getFreePort(host = '127.0.0.1') {
  return await new Promise((resolve, reject) => {
    const server = createServer()
    server.unref()
    server.on('error', reject)
    server.listen(0, host, () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close(() => resolve(port))
    })
  })
}

async function fetchWithRetry(fetchImpl, url, init, { maxAttempts = 3, backoffMs = 1000, sleepImpl = defaultSleep } = {}) {
  let lastError
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    let response
    try {
      response = await fetchImpl(url, init)
    } catch (error) {
      lastError = new WarpRegistrationError(`Cloudflare registration network error: ${error?.message || 'request failed'}`, { code: 'network' })
      if (attempt + 1 < maxAttempts) {
        await sleepImpl(backoffMs * 2 ** attempt)
        continue
      }
      throw lastError
    }
    if (response.status === 429) {
      const retryAfterMs = parseRetryAfterMs(response.headers?.get?.('retry-after'))
      throw new WarpRegistrationError('Cloudflare registration rate limited', {
        status: 429,
        retryAfterMs: retryAfterMs || 12000,
        code: 'rate_limited',
      })
    }
    if (response.status >= 500 && attempt + 1 < maxAttempts) {
      await sleepImpl(backoffMs * 2 ** attempt)
      continue
    }
    if (!response.ok) {
      throw new WarpRegistrationError(`Cloudflare registration failed with HTTP ${response.status}`, { status: response.status })
    }
    let data
    try {
      data = await response.json()
    } catch {
      throw new WarpRegistrationError('Cloudflare registration returned invalid JSON', { status: response.status })
    }
    return data
  }
  throw lastError || new WarpRegistrationError('Cloudflare registration failed')
}

export async function registerWarpDevice({
  fetchImpl = fetch,
  apiBase = CLOUDFLARE_API_BASE,
  endpoint = '',
  maxAttempts = 3,
  backoffMs = 1000,
  sleepImpl = defaultSleep,
  timeoutMs = 30000,
} = {}) {
  const base = String(apiBase || CLOUDFLARE_API_BASE).replace(/\/+$/, '')
  const keys = generateWireGuardKeypair()
  const headers = {
    'content-type': 'application/json',
    'CF-Client-Version': 'a-6.10-2158',
    'user-agent': 'okhttp/3.12.1',
  }
  const call = (method, path, body, token) => {
    const requestHeaders = { ...headers }
    if (token) requestHeaders.authorization = `Bearer ${token}`
    const init = { method, headers: requestHeaders, signal: AbortSignal.timeout(timeoutMs) }
    if (body !== undefined) init.body = JSON.stringify(body)
    return fetchWithRetry(fetchImpl, `${base}${path}`, init, { maxAttempts, backoffMs, sleepImpl })
  }
  const created = await call('POST', '/reg', {
    key: keys.publicKey,
    install_id: '',
    fcm_token: '',
    tos: '2021-09-14T17:00:00.000+00:00',
    model: 'PC',
    serial_number: '',
    locale: 'en_US',
  })
  const id = created?.result?.id
  const token = created?.result?.token
  if (!id || !token) throw new WarpRegistrationError('Cloudflare registration response is incomplete')
  await call('PATCH', `/reg/${encodeURIComponent(id)}`, { warp_enabled: true }, token)
  const fetched = await call('GET', `/reg/${encodeURIComponent(id)}`, undefined, token)
  const result = fetched?.result
  const iface = result?.config?.interface
  const peer = result?.config?.peers?.[0]
  if (!iface?.addresses || !peer?.public_key) throw new WarpRegistrationError('Cloudflare registration config is incomplete')
  const resolvedEndpoint = chooseWarpEndpoint(peer.endpoint, endpoint)
  return {
    id,
    publicKey: keys.publicKey,
    privateKey: keys.privateKey,
    peerPublicKey: peer.public_key || DEFAULT_PEER_PUBLIC_KEY,
    addresses: { v4: iface.addresses.v4 || '', v6: iface.addresses.v6 || '' },
    rawEndpoint: peer.endpoint || '',
    endpoint: resolvedEndpoint,
  }
}

function parseTrace(text) {
  const result = {}
  for (const line of String(text || '').split(/\r?\n/)) {
    const index = line.indexOf('=')
    if (index > 0) result[line.slice(0, index).trim()] = line.slice(index + 1).trim()
  }
  return result
}

function hashIndex(value, length) {
  if (length <= 1) return 0
  const digest = createHash('sha256').update(String(value || '')).digest()
  return digest.readUInt32BE(0) % length
}

export class WarpPool {
  constructor(options = {}) {
    const requestedSize = Number(options.size)
    this.size = Math.max(0, Number.isFinite(requestedSize) ? requestedSize : 2)
    this.warpEnabled = options.warpEnabled !== undefined
      ? Boolean(options.warpEnabled)
      : (options.enabled !== undefined ? Boolean(options.enabled) : true)
    this.stack = options.stack === 'ipv4' || options.stack === 'dual' ? options.stack : 'ipv6'
    this.wireproxyPath = options.wireproxyPath || ''
    this.endpointOverride = options.endpoint || ''
    this.apiBase = options.apiBase || CLOUDFLARE_API_BASE
    this.probeUrl = options.probeUrl || DEFAULT_PROBE_URL
    this.host = options.host || '127.0.0.1'
    this.acquireTimeoutMs = Number.isFinite(Number(options.acquireTimeoutMs)) ? Math.max(0, Number(options.acquireTimeoutMs)) : 20000
    this.quotaWindowMs = Number(options.quotaWindowMs) || 180000
    this.quotaThreshold = Math.max(2, Number(options.quotaThreshold) || 5)
    this.sessionBreakerWindowMs = Number(options.sessionBreakerWindowMs) || 60000
    this.sessionPenaltyMs = Number(options.sessionPenaltyMs) || 60000
    this.sessionBreakerMaxMs = Number(options.sessionBreakerMaxMs) || 300000
    this.defaultCooldownMs = Number(options.defaultCooldownMs) || 1800000
    this.abuseCooldownMs = Number(options.abuseCooldownMs) || 900000
    this.refillDelayMs = Number(options.refillDelayMs) || 5000
    this.maintenanceMs = Number.isFinite(Number(options.maintenanceMs)) ? Number(options.maintenanceMs) : 30000
    this.registrationBackoffMs = Number(options.registrationBackoffMs) || 1000
    this.registrationMaxAttempts = Math.max(1, Number(options.registrationMaxAttempts) || 3)
    this.probeTimeoutMs = Number(options.probeTimeoutMs) || 15000
    this.startupTimeoutMs = Number(options.startupTimeoutMs) || 12000
    this.failureThreshold = Math.max(2, Number(options.failureThreshold) || 3)
    this.fetchImpl = options.fetchImpl || fetch
    this.spawnImpl = options.spawnImpl || defaultSpawn
    this.sleepImpl = options.sleepImpl || defaultSleep
    this.now = options.now || (() => Date.now())
    this.getPortImpl = options.getPortImpl || getFreePort
    this.log = options.log || ((...args) => console.log('[warp]', ...args))
    this.exits = []
    this.nextExitId = 1
    this.started = false
    this.stopped = false
    this.refilling = false
    this.creating = 0
    this.refillTimer = null
    this.maintenanceTimer = null
    this.registrationPausedUntil = 0
    this.refillBackoffUntil = 0
    this.duplicateEgressCount = 0
    this.duplicateStreak = 0
    this.retiredCount = 0
    this.lastError = ''
    this.sessionBreaker = new Map()
    this.session429Events = new Map()
    this.foxyConfig = options.foxyproxy || null
    this.foxyProxyOptions = options.foxyProxyOptions || {}
    this.foxyState = { enabled: false, paths: [], files: [], errors: [] }
    if (options.loadStaticProxies !== false) this.loadStaticProxies()
  }

  loadStaticProxies() {
    if (!this.foxyConfig) return
    const loaded = loadFoxyProxyRoutes(this.foxyConfig, {
      cwd: this.foxyProxyOptions.cwd || process.cwd(),
      configDir: this.foxyProxyOptions.configDir || '',
      log: (...args) => {
        if (this.foxyConfig?.log) this.log('[foxy]', ...args)
      },
    })
    this.foxyState = {
      enabled: loaded.enabled,
      paths: loaded.paths,
      files: loaded.files,
      errors: loaded.errors,
    }
    for (const proxy of loaded.proxies) {
      const now = this.now()
      this.exits.push({
        id: `http-${this.nextExitId++}`,
        kind: 'http',
        staticProxy: true,
        label: proxy.label,
        proxyUrl: proxy.proxyUrl,
        child: null,
        tempDir: '',
        configPath: '',
        stack: '',
        endpoint: proxy.displayHost,
        createdAt: now,
        egressIp: proxy.displayHost,
        egressKey: `http:${proxy.displayHost}`,
        loc: proxy.cc || '',
        colo: proxy.city || '',
        retired: false,
        successCount: 0,
        failureCount: 0,
        consecutiveFailures: 0,
        lastSuccessAt: 0,
        lastFailureAt: 0,
        cooldownUntil: 0,
        lastQuotaRetryAfterMs: 0,
        quotaEvents: [],
        recent429: new Map(),
        sessionPenalties: new Map(),
        retiredReason: '',
      })
    }
  }

  hasRotationRoutes() {
    return this.warpEnabled || this.exits.some((exit) => exit.staticProxy && !exit.retired)
  }

  warpExitCount() {
    return this.exits.filter((exit) => !exit.staticProxy && !exit.retired).length
  }

  routeCapacity() {
    const staticCount = this.exits.filter((exit) => exit.staticProxy && !exit.retired).length
    const warpCount = Math.max(this.warpExitCount(), this.warpEnabled ? this.size : 0)
    return staticCount + warpCount
  }

  start() {
    if (this.started && !this.stopped) return
    this.started = true
    this.stopped = false
    if (this.warpEnabled && this.size > 0) this.scheduleRefill(0)
    if (this.maintenanceMs > 0) {
      this.maintenanceTimer = setInterval(() => this.maintenance(), this.maintenanceMs)
      this.maintenanceTimer.unref?.()
    }
  }

  stop() {
    this.stopped = true
    this.started = false
    if (this.refillTimer) {
      clearTimeout(this.refillTimer)
      this.refillTimer = null
    }
    if (this.maintenanceTimer) {
      clearInterval(this.maintenanceTimer)
      this.maintenanceTimer = null
    }
    for (const exit of [...this.exits]) this.destroyExit(exit)
    this.exits = []
    this.sessionBreaker.clear()
    this.session429Events.clear()
  }

  scheduleRefill(delayMs = 0) {
    if (this.stopped || !this.warpEnabled || this.size <= 0) return
    if (this.refillTimer) clearTimeout(this.refillTimer)
    const delay = Math.max(0, Number(delayMs) || 0)
    this.refillTimer = setTimeout(() => {
      this.refillTimer = null
      this.refill().catch((error) => {
        this.lastError = String(error?.message || error).slice(0, 200)
        this.log(`refill failed: ${this.lastError}`)
        this.scheduleRefill(this.refillDelayMs)
      })
    }, delay)
    this.refillTimer.unref?.()
  }

  async refill() {
    if (this.stopped || this.refilling) return
    this.refilling = true
    try {
      while (!this.stopped && this.warpEnabled && this.size > 0 && this.warpExitCount() + this.creating < this.size) {
        const now = this.now()
        const waitUntil = Math.max(this.registrationPausedUntil, this.refillBackoffUntil)
        if (waitUntil > now) {
          this.scheduleRefill(waitUntil - now)
          break
        }
        this.creating++
        try {
          const exit = await this.createExit()
          if (this.stopped) {
            this.destroyExit(exit)
            break
          }
          const duplicate = this.exits.some((item) => !item.retired && item.egressKey === exit.egressKey)
          if (duplicate) {
            this.destroyExit(exit)
            this.duplicateEgressCount++
            this.duplicateStreak++
            this.lastError = 'duplicate WARP egress address'
            if (this.duplicateStreak >= 3) {
              const backoff = Math.min(300000, 60000 * 2 ** Math.min(this.duplicateStreak - 3, 3))
              this.refillBackoffUntil = this.now() + backoff
              this.log(`duplicate egress streak ${this.duplicateStreak}; backing off ${Math.ceil(backoff / 1000)}s`)
              this.scheduleRefill(backoff)
              break
            }
            this.log(`duplicate egress ${exit.egressKey}; retrying with a new registration`)
            this.scheduleRefill(500)
            break
          }
          this.duplicateStreak = 0
          this.exits.push(exit)
          this.lastError = ''
          this.log(`exit ${exit.id} ready egress=${exit.egressIp} location=${exit.loc || 'unknown'} (${this.usableExitCount()}/${this.size})`)
        } catch (error) {
          if (error instanceof WarpRegistrationError && error.status === 429) {
            const wait = Math.min(300000, Math.max(1000, error.retryAfterMs || 12000))
            this.registrationPausedUntil = Math.max(this.registrationPausedUntil, this.now() + wait)
            this.lastError = 'Cloudflare WARP registration rate limited'
            this.log(`registration rate limited; pausing ${Math.ceil(wait / 1000)}s`)
            this.scheduleRefill(wait)
            break
          }
          this.lastError = String(error?.message || error).slice(0, 200)
          this.log(`exit creation failed: ${this.lastError}`)
          this.scheduleRefill(this.refillDelayMs)
          break
        } finally {
          this.creating--
        }
      }
    } finally {
      this.refilling = false
    }
  }

  async createExit() {
    const wireproxy = findWireproxyPath({ explicit: this.wireproxyPath })
    if (!wireproxy) throw new Error('wireproxy executable not found; run scripts/install-wireproxy.mjs')
    const device = await registerWarpDevice({
      fetchImpl: this.fetchImpl,
      apiBase: this.apiBase,
      endpoint: this.endpointOverride,
      maxAttempts: this.registrationMaxAttempts,
      backoffMs: this.registrationBackoffMs,
      sleepImpl: this.sleepImpl,
    })
    const bindPort = await this.getPortImpl(this.host)
    const config = buildWireproxyConfig(device, {
      bindHost: this.host,
      bindPort,
      stack: this.stack,
      endpoint: device.endpoint,
    })
    const tempDir = mkdtempSync(join(tmpdir(), 'opencode2api-warp-'))
    const configPath = join(tempDir, 'wireproxy.conf')
    writeFileSync(configPath, config, { encoding: 'utf8', mode: 0o600 })
    let child
    try {
      child = this.spawnImpl(wireproxy, ['-c', configPath], { stdout: 'ignore', stderr: 'ignore', stdin: 'ignore' })
    } catch (error) {
      rmSync(tempDir, { recursive: true, force: true })
      throw new Error(`failed to start wireproxy: ${error?.message || 'spawn error'}`)
    }
    const proxyUrl = `http://${this.host}:${bindPort}`
    const exit = {
      id: `warp-${this.nextExitId++}`,
      proxyUrl,
      child,
      tempDir,
      configPath,
      stack: this.stack,
      endpoint: device.endpoint,
      createdAt: this.now(),
      egressIp: '',
      egressKey: '',
      loc: '',
      colo: '',
      retired: false,
      successCount: 0,
      failureCount: 0,
      consecutiveFailures: 0,
      lastSuccessAt: 0,
      lastFailureAt: 0,
      cooldownUntil: 0,
      lastQuotaRetryAfterMs: 0,
      quotaEvents: [],
      recent429: new Map(),
      sessionPenalties: new Map(),
      retiredReason: '',
    }
    try {
      const trace = await this.waitForProxy(exit, device)
      exit.egressIp = trace.ip
      exit.egressKey = egressKeyForIp(trace.ip)
      exit.loc = trace.loc || ''
      exit.colo = trace.colo || ''
      return exit
    } catch (error) {
      this.destroyExit(exit)
      throw error
    }
  }

  childAlive(exit) {
    if (!exit) return false
    if (exit.staticProxy) return !exit.retired
    if (!exit.child) return false
    const code = exit.child.exitCode
    return code === null || code === undefined
  }

  async waitForProxy(exit, device) {
    const deadline = this.now() + this.startupTimeoutMs
    let lastFailure = ''
    while (!this.stopped && this.now() < deadline) {
      if (!this.childAlive(exit)) throw new Error('wireproxy exited during startup')
      const remaining = Math.max(500, deadline - this.now())
      try {
        const response = await this.fetchImpl(this.probeUrl, {
          proxy: exit.proxyUrl,
          signal: AbortSignal.timeout(Math.min(this.probeTimeoutMs, remaining)),
        })
        if (response.ok) {
          const trace = parseTrace(await response.text())
          if (trace.warp === 'on' && trace.ip) {
            if (trace.ip.includes(':') && !device.addresses?.v6 && this.stack !== 'ipv4') {
              throw new Error('WARP tunnel did not provide IPv6 egress')
            }
            return trace
          }
          lastFailure = 'WARP trace did not report warp=on'
        } else {
          lastFailure = `trace HTTP ${response.status}`
        }
      } catch (error) {
        if (/WARP tunnel did not provide/.test(error?.message || '')) throw error
        lastFailure = error?.message || 'proxy probe failed'
      }
      await this.sleepImpl(300)
    }
    throw new Error(`wireproxy tunnel probe failed: ${lastFailure || 'timeout'}`)
  }

  destroyExit(exit) {
    if (!exit) return
    exit.retired = true
    try {
      exit.child?.kill?.()
    } catch {}
    this.exits = this.exits.filter((item) => item !== exit)
    const cleanup = () => {
      try {
        if (exit.tempDir) rmSync(exit.tempDir, { recursive: true, force: true })
      } catch {}
    }
    cleanup()
    const timer = setTimeout(cleanup, 1000)
    timer.unref?.()
  }

  retireExit(exit, reason) {
    if (!exit || exit.retired) return
    exit.retiredReason = reason
    this.retiredCount++
    this.destroyExit(exit)
  }

  usableExits(now = this.now()) {
    return this.exits.filter((exit) => !exit.retired && this.childAlive(exit) && exit.cooldownUntil <= now)
  }

  usableExitCount(now = this.now()) {
    return this.usableExits(now).length
  }

  isReady() {
    if (this.stopped) return false
    return this.usableExits().length > 0
  }

  acquire(sessionKey = 'anonymous', { excludeExitIds = [] } = {}) {
    if (!this.started) this.start()
    const key = String(sessionKey || 'anonymous')
    const deadline = this.now() + this.acquireTimeoutMs
    return this.acquireLoop(key, excludeExitIds, deadline)
  }

  async acquireLoop(key, excludeExitIds, deadline) {
    while (!this.stopped) {
      const now = this.now()
      const hasUsableStatic = this.exits.some((exit) =>
        exit.staticProxy &&
        !exit.retired &&
        this.childAlive(exit) &&
        exit.cooldownUntil <= now &&
        (exit.sessionPenalties.get(key) || 0) <= now &&
        !excludeExitIds.includes(exit.id))
      const breakerUntil = this.sessionBreaker.get(key) || 0
      if (breakerUntil > now && !hasUsableStatic) {
        return { exit: null, blocked: true, reason: 'session_backoff', retryAfterMs: breakerUntil - now }
      }
      const live = this.exits.filter((exit) => !exit.retired && this.childAlive(exit))
      const collapsed = live.length > 0 && live.every((exit) =>
        exit.cooldownUntil > now || (exit.sessionPenalties.get(key) || 0) > now || excludeExitIds.includes(exit.id))
      if (collapsed) {
        let earliest = Infinity
        for (const exit of live) {
          if (exit.cooldownUntil > now) earliest = Math.min(earliest, exit.cooldownUntil)
          const until = exit.sessionPenalties.get(key) || 0
          if (until > now) earliest = Math.min(earliest, until)
        }
        const retryAfterMs = Number.isFinite(earliest) ? Math.max(0, earliest - now) : 0
        const onlyExcluded = live.every((exit) => (exit.cooldownUntil <= now) && ((exit.sessionPenalties.get(key) || 0) <= now) && excludeExitIds.includes(exit.id))
        return { exit: null, blocked: true, reason: onlyExcluded ? 'excluded' : 'cooldown', retryAfterMs }
      }
      const ordered = this.exits.filter((exit) => live.includes(exit))
      const usable = ordered.filter((exit) =>
        exit.cooldownUntil <= now && (exit.sessionPenalties.get(key) || 0) <= now && !excludeExitIds.includes(exit.id))
      if (usable.length > 0) {
        const startIndex = hashIndex(key, ordered.length)
        for (let offset = 0; offset < ordered.length; offset++) {
          const candidate = ordered[(startIndex + offset) % ordered.length]
          if (usable.includes(candidate)) return { exit: candidate, blocked: false }
        }
      }
      if (now >= deadline) {
        this.scheduleRefill(0)
        if (live.length === 0) return { exit: null, blocked: true, reason: 'pool_empty', retryAfterMs: 0 }
        return { exit: null, blocked: true, reason: 'session_cooldown', retryAfterMs: 1000 }
      }
      if (this.warpExitCount() + this.creating < this.size) this.scheduleRefill(0)
      await this.sleepImpl(100)
    }
    return { exit: null, blocked: true, reason: 'stopped', retryAfterMs: 0 }
  }

  markSuccess(exit, sessionKey = 'anonymous') {
    if (!exit) return
    const key = String(sessionKey || 'anonymous')
    const now = this.now()
    exit.successCount++
    exit.lastSuccessAt = now
    exit.consecutiveFailures = 0
    exit.sessionPenalties.delete(key)
    this.sessionBreaker.delete(key)
    this.session429Events.delete(key)
  }

  markFailure(exit, kind = 'network') {
    if (!exit) return
    const now = this.now()
    exit.failureCount++
    exit.consecutiveFailures++
    exit.lastFailureAt = now
    exit.lastErrorKind = kind
    if (exit.staticProxy) {
      if (exit.consecutiveFailures >= this.failureThreshold) {
        exit.consecutiveFailures = 0
        exit.cooldownUntil = Math.max(exit.cooldownUntil, now + this.sessionPenaltyMs)
        this.log(`proxy exit ${exit.id} (${exit.endpoint}) failed ${this.failureThreshold} times; cooling down ${Math.ceil(this.sessionPenaltyMs / 1000)}s`)
      }
      return
    }
    if (exit.consecutiveFailures >= this.failureThreshold) {
      this.log(`exit ${exit.id} failed ${exit.consecutiveFailures} times; retiring`)
      this.retireExit(exit, 'unhealthy')
      this.scheduleRefill(0)
    }
  }

  markAbuse(exit) {
    if (!exit) return
    const now = this.now()
    exit.cooldownUntil = Math.max(exit.cooldownUntil, now + this.abuseCooldownMs)
    if (exit.staticProxy) {
      this.log(`proxy exit ${exit.id} (${exit.endpoint}) received an IP abuse block; cooling down ${Math.ceil(this.abuseCooldownMs / 1000)}s`)
      return
    }
    this.log(`exit ${exit.id} received an IP abuse block; cooling down ${Math.ceil(this.abuseCooldownMs / 1000)}s`)
    this.retireExit(exit, 'ip_abuse')
    this.scheduleRefill(0)
  }

  mark429(exit, sessionKey = 'anonymous', retryAfterMs = 0) {
    if (!exit) return
    const key = String(sessionKey || 'anonymous')
    const now = this.now()
    const wait = Number.isFinite(retryAfterMs) && retryAfterMs > 0 ? retryAfterMs : this.sessionPenaltyMs
    exit.sessionPenalties.set(key, Math.max(exit.sessionPenalties.get(key) || 0, now + wait))
    exit.recent429.set(key, now)
    exit.quotaEvents.push({ sessionKey: key, at: now })
    exit.lastQuotaRetryAfterMs = Number.isFinite(retryAfterMs) && retryAfterMs > 0 ? retryAfterMs : exit.lastQuotaRetryAfterMs
    this.pruneExitHistory(exit, now)
    const events = (this.session429Events.get(key) || [])
      .filter((event) => now - event.at <= this.sessionBreakerWindowMs)
    events.push({ exitId: exit.id, at: now, retryAfterMs: Number(retryAfterMs) || 0 })
    this.session429Events.set(key, events)
    const distinctExits = new Set(events.map((event) => event.exitId))
    if (distinctExits.size >= 2) {
      const retryValues = events.map((event) => event.retryAfterMs).filter((value) => value > 0)
      const rawBackoff = retryValues.length ? Math.min(...retryValues) : this.sessionPenaltyMs
      const backoff = Math.max(1000, Math.min(rawBackoff, this.sessionBreakerMaxMs))
      this.sessionBreaker.set(key, Math.max(this.sessionBreaker.get(key) || 0, now + backoff))
      this.log(`session hit 429 on ${distinctExits.size} exits; pausing retries for ${Math.ceil(backoff / 1000)}s`)
    }
    this.evaluateExitQuota(exit, now)
  }

  pruneExitHistory(exit, now = this.now()) {
    exit.quotaEvents = exit.quotaEvents.filter((event) => now - event.at <= this.quotaWindowMs)
    for (const [key, at] of exit.recent429) {
      if (now - at > this.quotaWindowMs) exit.recent429.delete(key)
    }
    for (const [key, until] of exit.sessionPenalties) {
      if (until <= now) exit.sessionPenalties.delete(key)
    }
  }

  evaluateExitQuota(exit, now = this.now()) {
    if (!exit || exit.retired) return
    if (exit.staticProxy && exit.cooldownUntil > now) return
    this.pruneExitHistory(exit, now)
    const distinctSessions = new Set(exit.quotaEvents.map((event) => event.sessionKey))
    const successInWindow = exit.lastSuccessAt > 0 && now - exit.lastSuccessAt < this.quotaWindowMs
    if (distinctSessions.size >= this.quotaThreshold && !successInWindow) {
      const cooldown = exit.lastQuotaRetryAfterMs > 0 ? exit.lastQuotaRetryAfterMs : this.defaultCooldownMs
      exit.cooldownUntil = Math.max(exit.cooldownUntil, now + cooldown)
      if (exit.staticProxy) {
        exit.quotaEvents = []
        exit.recent429.clear()
        this.log(`proxy exit ${exit.id} (${exit.endpoint}) quota-exhausted after ${distinctSessions.size} sessions; cooldown ${Math.ceil(cooldown / 1000)}s`)
        return
      }
      this.log(`exit ${exit.id} quota-exhausted after ${distinctSessions.size} sessions; cooldown ${Math.ceil(cooldown / 1000)}s`)
      this.retireExit(exit, 'quota_exhausted')
      this.scheduleRefill(0)
    }
  }

  maintenance() {
    if (this.stopped) return
    const now = this.now()
    for (const exit of [...this.exits]) {
      if (exit.retired) continue
      if (!exit.staticProxy && !this.childAlive(exit)) {
        this.log(`exit ${exit.id} process exited; replacing`)
        this.lastError = `exit ${exit.id} process exited`
        this.retireExit(exit, 'process_exited')
        this.scheduleRefill(0)
        continue
      }
      if (exit.cooldownUntil > 0 && exit.cooldownUntil <= now) {
        exit.cooldownUntil = 0
      }
      this.evaluateExitQuota(exit, now)
    }
    for (const [key, events] of this.session429Events) {
      const kept = events.filter((event) => now - event.at <= this.sessionBreakerWindowMs)
      if (kept.length) this.session429Events.set(key, kept)
      else this.session429Events.delete(key)
    }
    for (const [key, until] of this.sessionBreaker) {
      if (until <= now) this.sessionBreaker.delete(key)
    }
    if (this.warpEnabled && this.size > 0 && this.warpExitCount() + this.creating < this.size) this.scheduleRefill(0)
  }

  getStatus() {
    const now = this.now()
    const exits = this.exits.filter((exit) => !exit.retired).map((exit) => {
      const sessionPenalties = [...exit.sessionPenalties.values()].filter((until) => until > now).length
      return {
        id: exit.id,
        kind: exit.staticProxy ? 'http' : 'warp',
        label: exit.staticProxy ? exit.label || '' : '',
        egressIp: exit.egressIp,
        egressKey: exit.egressKey,
        location: exit.loc,
        colo: exit.colo,
        endpoint: exit.endpoint,
        alive: this.childAlive(exit),
        successCount: exit.successCount,
        failureCount: exit.failureCount,
        consecutiveFailures: exit.consecutiveFailures,
        lastSuccessAt: exit.lastSuccessAt || null,
        cooldownUntil: exit.cooldownUntil > now ? exit.cooldownUntil : null,
        recent429Sessions: exit.recent429.size,
        sessionPenaltyCount: sessionPenalties,
      }
    })
    const staticCount = exits.filter((exit) => exit.kind === 'http').length
    return {
      enabled: true,
      started: this.started,
      ready: this.isReady(),
      warpEnabled: this.warpEnabled,
      targetSize: this.size,
      stack: this.stack,
      exitCount: exits.length,
      staticProxyCount: staticCount,
      httpProxyCount: staticCount,
      usableCount: this.usableExits(now).length,
      creating: this.creating,
      exits,
      foxyproxy: {
        enabled: Boolean(this.foxyState.enabled),
        paths: this.foxyState.paths,
        files: this.foxyState.files,
        errors: this.foxyState.errors,
      },
      registrationPausedUntil: this.registrationPausedUntil > now ? this.registrationPausedUntil : null,
      refillBackoffUntil: this.refillBackoffUntil > now ? this.refillBackoffUntil : null,
      duplicateEgressCount: this.duplicateEgressCount,
      retiredCount: this.retiredCount,
      lastError: this.lastError || null,
    }
  }
}
