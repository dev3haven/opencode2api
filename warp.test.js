import { describe, test, expect } from 'bun:test'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  WarpPool,
  WarpRegistrationError,
  buildWireproxyConfig,
  chooseWarpEndpoint,
  egressKeyForIp,
  expandIpv6,
  findWireproxyPath,
  generateWireGuardKeypair,
  parseRetryAfterMs,
  registerWarpDevice,
} from './warp.js'
import { BoundLogger, createHandler, loadConfig } from './bun.js'

function makeClock(start = 1_000_000) {
  let now = start
  return {
    now: () => now,
    advance: (delta) => { now += delta },
    set: (value) => { now = value },
  }
}

function makeExit(pool, id, overrides = {}) {
  const exit = {
    id,
    proxyUrl: `http://127.0.0.1:${10000 + Number(String(id).replace(/\D/g, '') || 0)}`,
    child: { exitCode: null, kill() { this.killed = true } },
    egressIp: '2606:4700:110:abcd::1',
    egressKey: `v6:2606:4700:110:${id}`,
    loc: 'BY',
    colo: 'WAW',
    retired: false,
    retiredReason: '',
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
    tempDir: '',
    ...overrides,
  }
  pool.exits.push(exit)
  return exit
}

function makePool(options = {}) {
  const clock = makeClock()
  const pool = new WarpPool({
    size: 2,
    maintenanceMs: 0,
    acquireTimeoutMs: 50,
    sessionPenaltyMs: 60_000,
    sessionBreakerWindowMs: 60_000,
    quotaWindowMs: 180_000,
    quotaThreshold: 5,
    defaultCooldownMs: 1_800_000,
    abuseCooldownMs: 900_000,
    now: clock.now,
    sleepImpl: async () => {},
    ...options,
  })
  pool.started = true
  pool.stopped = false
  pool.log = () => {}
  pool.refillCalls = 0
  pool.scheduleRefill = () => { pool.refillCalls += 1 }
  return { pool, clock }
}

describe('warp helpers', () => {
  test('parseRetryAfterMs supports seconds, HTTP dates and invalid input', () => {
    const now = Date.UTC(2026, 11, 31, 12, 0, 0)
    expect(parseRetryAfterMs('12', now)).toBe(12_000)
    expect(parseRetryAfterMs('0', now)).toBe(0)
    expect(parseRetryAfterMs(new Date(now + 5000).toUTCString(), now)).toBe(5000)
    expect(parseRetryAfterMs(new Date(now - 5000).toUTCString(), now)).toBe(0)
    expect(parseRetryAfterMs('', now)).toBe(0)
    expect(parseRetryAfterMs(null, now)).toBe(0)
    expect(parseRetryAfterMs('not-a-date', now)).toBe(0)
  })

  test('generateWireGuardKeypair produces 32-byte base64 keys', () => {
    const pair = generateWireGuardKeypair()
    expect(Buffer.from(pair.publicKey, 'base64').length).toBe(32)
    expect(Buffer.from(pair.privateKey, 'base64').length).toBe(32)
    expect(pair.publicKey).not.toBe(pair.privateKey)
  })

  test('chooseWarpEndpoint prefers override, IPv4 endpoints and fallback', () => {
    expect(chooseWarpEndpoint({ v4: '162.159.192.9', host: 'engage.cloudflareclient.com', ports: [2408] }, '1.2.3.4:2408')).toBe('1.2.3.4:2408')
    expect(chooseWarpEndpoint({ v4: '162.159.192.9', ports: [2408, 500] })).toBe('162.159.192.9:2408')
    expect(chooseWarpEndpoint({ host: 'engage.cloudflareclient.com', ports: [2408] })).toBe('engage.cloudflareclient.com:2408')
    expect(chooseWarpEndpoint('[2606:4700:d0::1]:2408')).toBe('[2606:4700:d0::1]:2408')
    expect(chooseWarpEndpoint({})).toBe('162.159.192.3:2408')
    expect(chooseWarpEndpoint('', '')).toBe('162.159.192.3:2408')
  })

  test('expandIpv6 and egressKeyForIp normalize /64 prefixes', () => {
    expect(expandIpv6('2606:4700:110:abcd::1')).toEqual([
      '2606', '4700', '110', 'abcd', '0', '0', '0', '1',
    ])
    expect(expandIpv6('::1')).toEqual(['0', '0', '0', '0', '0', '0', '0', '1'])
    expect(() => expandIpv6('1.2.3.4')).toThrow()
    expect(egressKeyForIp('2606:4700:0110:abcd:0:0:0:1')).toBe('v6:2606:4700:110:abcd')
    expect(egressKeyForIp('162.159.192.9')).toBe('v4:162.159.192.9')
    expect(egressKeyForIp('')).toBe('')
  })

  test('buildWireproxyConfig generates stack-specific INI files', () => {
    const device = {
      privateKey: 'private-key',
      peerPublicKey: 'peer-key',
      addresses: { v4: '172.16.0.2', v6: '2606:4700:110:abcd::2' },
      endpoint: '162.159.192.3:2408',
    }
    const v6 = buildWireproxyConfig(device, { bindPort: 25390 })
    expect(v6).toContain('[Interface]')
    expect(v6).toContain('Address = 2606:4700:110:abcd::2/128')
    expect(v6).toContain('PrivateKey = private-key')
    expect(v6).toContain('DNS = 2606:4700:4700::1111')
    expect(v6).toContain('PublicKey = peer-key')
    expect(v6).toContain('Endpoint = 162.159.192.3:2408')
    expect(v6).toContain('AllowedIPs = 0.0.0.0/0, ::/0')
    expect(v6).toContain('[http]')
    expect(v6).toContain('BindAddress = 127.0.0.1:25390')

    const v4 = buildWireproxyConfig(device, { bindPort: 25391, stack: 'ipv4' })
    expect(v4).toContain('Address = 172.16.0.2/32')
    expect(v4).toContain('DNS = 1.1.1.1')
    expect(v4).not.toContain('2606:4700:110:abcd::2/128')

    const dual = buildWireproxyConfig(device, { bindPort: 25392, stack: 'dual' })
    expect(dual).toContain('2606:4700:110:abcd::2/128')
    expect(dual).toContain('172.16.0.2/32')
    expect(dual).toContain('1.1.1.1, 2606:4700:4700::1111')
    expect(() => buildWireproxyConfig(device, { bindPort: 1, stack: 'ipv6' })).not.toThrow()
    expect(() => buildWireproxyConfig({ ...device, peerPublicKey: '' }, { bindPort: 1 })).toThrow()
    expect(() => buildWireproxyConfig({ ...device, addresses: {} }, { bindPort: 1, stack: 'ipv6' })).toThrow()
  })

  test('findWireproxyPath returns explicit path when it exists', () => {
    const dir = mkdtempSync(join(tmpdir(), 'opencode2api-wireproxy-test-'))
    try {
      const binary = join(dir, process.platform === 'win32' ? 'wireproxy.exe' : 'wireproxy')
      writeFileSync(binary, 'stub')
      expect(findWireproxyPath({ explicit: binary, cwd: dir, execPath: join(dir, 'bun') })).toBe(binary)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('registerWarpDevice performs registration, warp enable and config fetch', async () => {
    const calls = []
    const fetchImpl = async (url, init) => {
      calls.push({ url, init, body: init.body ? JSON.parse(init.body) : null })
      if (url.endsWith('/reg')) {
        return new Response(JSON.stringify({ result: { id: 'device-1', token: 'token-1' } }), { status: 200 })
      }
      if (init.method === 'PATCH') {
        return new Response(JSON.stringify({ result: {} }), { status: 200 })
      }
      return new Response(JSON.stringify({
        result: {
          config: {
            interface: { addresses: { v4: '172.16.0.2', v6: '2606:4700:110:abcd::2' } },
            peers: [{ public_key: 'peer-public-key', endpoint: { v4: '162.159.192.9', ports: [2408] } }],
          },
        },
      }), { status: 200 })
    }
    const device = await registerWarpDevice({ fetchImpl, apiBase: 'https://api.test/v0', maxAttempts: 1 })
    expect(device.id).toBe('device-1')
    expect(device.publicKey).toBe(calls[0].body.key)
    expect(Buffer.from(device.privateKey, 'base64').length).toBe(32)
    expect(device.peerPublicKey).toBe('peer-public-key')
    expect(device.addresses).toEqual({ v4: '172.16.0.2', v6: '2606:4700:110:abcd::2' })
    expect(device.endpoint).toBe('162.159.192.9:2408')
    expect(calls.length).toBe(3)
    expect(calls[0].url).toBe('https://api.test/v0/reg')
    expect(calls[0].init.headers['CF-Client-Version']).toBe('a-6.10-2158')
    expect(calls[0].init.headers['user-agent']).toBe('okhttp/3.12.1')
    expect(calls[0].body.tos).toBe('2021-09-14T17:00:00.000+00:00')
    expect(calls[1].url).toBe('https://api.test/v0/reg/device-1')
    expect(calls[1].init.method).toBe('PATCH')
    expect(calls[1].init.headers.authorization).toBe('Bearer token-1')
    expect(calls[1].body).toEqual({ warp_enabled: true })
    expect(calls[2].init.method).toBe('GET')
    expect(calls[2].init.headers.authorization).toBe('Bearer token-1')
  })

  test('registerWarpDevice maps 429 to WarpRegistrationError retryAfterMs', async () => {
    let count = 0
    const fetchImpl = async () => {
      count += 1
      return new Response(JSON.stringify({ error: 'rate limited' }), {
        status: 429,
        headers: { 'retry-after': '7' },
      })
    }
    let captured
    try {
      await registerWarpDevice({ fetchImpl, apiBase: 'https://api.test/v0', maxAttempts: 3, sleepImpl: async () => {} })
    } catch (error) {
      captured = error
    }
    expect(captured).toBeInstanceOf(WarpRegistrationError)
    expect(captured.status).toBe(429)
    expect(captured.code).toBe('rate_limited')
    expect(captured.retryAfterMs).toBe(7000)
    expect(count).toBe(1)
  })
})

describe('WarpPool quota and session behavior', () => {
  test('single 429 keeps the exit usable and penalizes only that session', async () => {
    const { pool } = makePool()
    const a = makeExit(pool, 'warp-1')
    const b = makeExit(pool, 'warp-2')
    pool.mark429(a, 'session-a', 0)
    expect(a.retired).toBe(false)
    expect(a.cooldownUntil).toBe(0)
    expect(a.sessionPenalties.get('session-a')).toBeGreaterThan(1_000_000)
    expect(pool.retiredCount).toBe(0)
    const forA = await pool.acquire('session-a')
    expect(forA.exit.id).not.toBe(a.id)
    const forB = await pool.acquire('session-b')
    expect(forB.exit).not.toBeNull()
    expect([a.id, b.id]).toContain(forB.exit.id)
  })

  test('same session hitting 429 on two exits triggers a bounded session breaker', async () => {
    const { pool } = makePool()
    const a = makeExit(pool, 'warp-1')
    const b = makeExit(pool, 'warp-2')
    pool.mark429(a, 'session-x', 20_000)
    pool.mark429(b, 'session-x', 40_000)
    expect(a.retired).toBe(false)
    expect(b.retired).toBe(false)
    const result = await pool.acquire('session-x', { excludeExitIds: ['warp-1', 'warp-2'] })
    expect(result.exit).toBeNull()
    expect(result.blocked).toBe(true)
    expect(result.reason).toBe('session_backoff')
    expect(result.retryAfterMs).toBeGreaterThan(0)
    pool.markSuccess(a, 'session-x')
    expect(pool.sessionBreaker.has('session-x')).toBe(false)
  })

  test('five distinct 429 sessions without recent success retire a quota-exhausted exit', () => {
    const { pool, clock } = makePool()
    const a = makeExit(pool, 'warp-1')
    for (let i = 0; i < 4; i++) pool.mark429(a, `session-${i}`, 120_000)
    expect(a.retired).toBe(false)
    pool.mark429(a, 'session-4', 7_200_000)
    expect(a.retired).toBe(true)
    expect(a.retiredReason).toBe('quota_exhausted')
    expect(a.cooldownUntil).toBeGreaterThanOrEqual(clock.now() + 7_200_000)
    expect(pool.retiredCount).toBe(1)
    expect(pool.refillCalls).toBeGreaterThan(0)
  })

  test('recent successful request protects an exit from quota retirement', () => {
    const { pool, clock } = makePool()
    const a = makeExit(pool, 'warp-1')
    a.lastSuccessAt = clock.now() - 1000
    for (let i = 0; i < 5; i++) pool.mark429(a, `session-${i}`, 120_000)
    expect(a.retired).toBe(false)
    expect(pool.retiredCount).toBe(0)
  })

  test('old successes do not protect an exit and retry-after is honored', () => {
    const { pool, clock } = makePool()
    const a = makeExit(pool, 'warp-1')
    a.lastSuccessAt = clock.now() - 200_000
    for (let i = 0; i < 4; i++) pool.mark429(a, `session-${i}`, 60_000)
    pool.mark429(a, 'session-4', 3_600_000)
    expect(a.retired).toBe(true)
    expect(a.cooldownUntil).toBeGreaterThanOrEqual(clock.now() + 3_600_000)
  })

  test('markSuccess clears session penalty and recent session 429s', () => {
    const { pool } = makePool()
    const a = makeExit(pool, 'warp-1')
    pool.mark429(a, 'session-y', 30_000)
    expect(a.sessionPenalties.has('session-y')).toBe(true)
    expect(a.recent429.has('session-y')).toBe(true)
    pool.markSuccess(a, 'session-y')
    expect(a.sessionPenalties.has('session-y')).toBe(false)
    expect(a.successCount).toBe(1)
    expect(pool.session429Events.has('session-y')).toBe(false)
  })

  test('acquire uses deterministic session affinity and skips penalized exits', async () => {
    const { pool } = makePool()
    const a = makeExit(pool, 'warp-1')
    const b = makeExit(pool, 'warp-2')
    const first = await pool.acquire('stable-session')
    const second = await pool.acquire('stable-session')
    expect(second.exit.id).toBe(first.exit.id)
    pool.mark429(first.exit, 'stable-session', 0)
    const third = await pool.acquire('stable-session')
    expect(third.exit).not.toBeNull()
    expect(third.exit.id).not.toBe(first.exit.id)
    expect([a.id, b.id]).toContain(third.exit.id)
  })

  test('markAbuse retires with abuse cooldown and markFailure retires at threshold', () => {
    const { pool, clock } = makePool()
    const a = makeExit(pool, 'warp-1')
    pool.markAbuse(a)
    expect(a.retired).toBe(true)
    expect(a.cooldownUntil).toBeGreaterThanOrEqual(clock.now() + pool.abuseCooldownMs)
    const b = makeExit(pool, 'warp-2')
    pool.markFailure(b)
    pool.markFailure(b)
    expect(b.retired).toBe(false)
    pool.markFailure(b)
    expect(b.retired).toBe(true)
  })

  test('maintenance replaces dead wireproxy children and clears expired cooldowns', () => {
    const { pool, clock } = makePool()
    const a = makeExit(pool, 'warp-1')
    const b = makeExit(pool, 'warp-2', { cooldownUntil: clock.now() - 1 })
    a.child.exitCode = 1
    pool.maintenance()
    expect(a.retired).toBe(true)
    expect(b.cooldownUntil).toBe(0)
    expect(pool.refillCalls).toBeGreaterThan(0)
  })

  test('blocked acquisition reports session cooldown when every exit is penalized', async () => {
    const { pool } = makePool({ acquireTimeoutMs: 0 })
    const a = makeExit(pool, 'warp-1')
    pool.mark429(a, 'session-z', 90_000)
    const result = await pool.acquire('session-z')
    expect(result.exit).toBeNull()
    expect(result.blocked).toBe(true)
    expect(result.reason).toBe('cooldown')
    expect(result.retryAfterMs).toBeGreaterThan(0)
  })

  test('getStatus returns safe summary without private key or token fields', () => {
    const { pool } = makePool()
    const a = makeExit(pool, 'warp-1')
    a.privateKey = 'secret-private'
    a.token = 'secret-token'
    const status = pool.getStatus()
    const serialized = JSON.stringify(status)
    expect(status.enabled).toBe(true)
    expect(status.exitCount).toBe(1)
    expect(status.exits[0].id).toBe('warp-1')
    expect(serialized).not.toContain('secret-private')
    expect(serialized).not.toContain('secret-token')
  })
})

function makeHandlerConfig(overrides = {}) {
  return {
    ...loadConfig({}),
    upstreamBase: 'https://upstream.test/v1',
    minIntervalMs: 0,
    timeoutMs: 5000,
    maxAttempts: 2,
    ...overrides,
  }
}

function openCodeRequest(body, headers = {}) {
  return new Request('http://proxy.test/v1/chat/completions', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer client-secret',
      'user-agent': 'opencode/latest/2.7.0/cli',
      'x-opencode-client': 'cli',
      'x-opencode-project': '0123456789abcdef0123456789abcdef01234567',
      ...headers,
    },
    body: JSON.stringify(body),
  })
}

function openCodeChatBody() {
  return {
    model: 'deepseek-v4.1-flash-free',
    messages: [
      { role: 'system', content: 'You are an AI agent running in OpenCode, a coding agent harness.' },
      { role: 'user', content: 'Say hi' },
    ],
    tools: [{ type: 'function', function: { name: 'read', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } } }],
    stream: false,
    max_completion_tokens: 128,
  }
}

const chatSse = [
  'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"deepseek-v4.1-flash-free","choices":[{"index":0,"delta":{"role":"assistant","content":"hi"},"finish_reason":null}]}',
  '',
  'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"deepseek-v4.1-flash-free","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
  '',
  'data: [DONE]',
  '',
].join('\n')

function sseResponse() {
  return new Response(chatSse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

describe('config loading for warp', () => {
  test('default config has warp disabled and expected pool defaults', () => {
    const cfg = loadConfig({})
    expect(cfg.port).toBe(47821)
    expect(cfg.warp.enabled).toBe(false)
    expect(cfg.warp.size).toBe(2)
    expect(cfg.warp.stack).toBe('ipv6')
    expect(cfg.warp.quotaThreshold).toBe(5)
    expect(cfg.maxAttempts).toBe(0)
  })

  test('config file enables warp and env overrides take precedence', () => {
    const dir = mkdtempSync(join(tmpdir(), 'opencode2api-config-test-'))
    try {
      const path = join(dir, 'config.json')
      writeFileSync(path, JSON.stringify({
        port: 8899,
        upstreamBase: 'https://file.test/v1/',
        maxAttempts: 4,
        warp: { enabled: true, poolSize: 3, stack: 'ipv4', quotaThreshold: 7 },
      }))
      const cfg = loadConfig({ OPENCODE2API_CONFIG: path, WARP_ENABLED: '0', WARP_POOL_SIZE: '5' })
      expect(cfg.port).toBe(8899)
      expect(cfg.upstreamBase).toBe('https://file.test/v1')
      expect(cfg.maxAttempts).toBe(4)
      expect(cfg.warp.enabled).toBe(false)
      expect(cfg.warp.size).toBe(5)
      expect(cfg.warp.stack).toBe('ipv4')
      expect(cfg.warp.quotaThreshold).toBe(7)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('handler integration with a warp pool', () => {
  test('/ready reflects pool readiness and /health exposes warp status', async () => {
    const fakePool = {
      ready: false,
      isReady() { return this.ready },
      getStatus() { return { enabled: true, ready: this.ready, exitCount: this.ready ? 1 : 0 } },
    }
    const cfg = makeHandlerConfig({ warp: { ...loadConfig({}).warp, enabled: true } })
    const handler = createHandler(cfg, async () => sseResponse(), { warpPool: fakePool, autoStart: false })
    let res = await handler(new Request('http://proxy.test/ready'))
    expect(res.status).toBe(503)
    fakePool.ready = true
    res = await handler(new Request('http://proxy.test/ready'))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.ready).toBe(true)
    expect(body.warp.enabled).toBe(true)
    const health = await handler(new Request('http://proxy.test/health'))
    expect(health.status).toBe(200)
    const healthBody = await health.json()
    expect(healthBody.ready).toBe(true)
    expect(healthBody.warp.exitCount).toBe(1)
  })

  test('forwarding acquires a warp exit, sets fetch proxy and marks success', async () => {
    const exit = { id: 'warp-1', proxyUrl: 'http://127.0.0.1:24555' }
    const pool = {
      acquired: [],
      success: [],
      isReady: () => true,
      getStatus: () => ({ enabled: true, ready: true }),
      async acquire(sessionKey, options) {
        this.acquired.push({ sessionKey, options })
        return { exit, blocked: false }
      },
      markSuccess(selected, sessionKey) { this.success.push({ id: selected.id, sessionKey }) },
      mark429() {},
      markAbuse() {},
      markFailure() {},
      stop() {},
    }
    let capturedInit
    const fetchMock = async (url, init) => {
      capturedInit = init
      return sseResponse()
    }
    const cfg = makeHandlerConfig({ warp: { ...loadConfig({}).warp, enabled: true } })
    const handler = createHandler(cfg, fetchMock, { warpPool: pool, autoStart: false })
    const res = await handler(openCodeRequest(openCodeChatBody()))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.choices[0].message.content).toBe('hi')
    expect(capturedInit.proxy).toBe('http://127.0.0.1:24555')
    expect(pool.acquired.length).toBe(1)
    expect(pool.acquired[0].sessionKey).toBeTruthy()
    expect(pool.success.length).toBe(1)
    expect(pool.success[0].id).toBe('warp-1')
  })

  test('429 retries on another warp exit, excludes the first exit and marks 429', async () => {
    const exitA = { id: 'warp-1', proxyUrl: 'http://127.0.0.1:24555', egressIp: '2001:db8::1', loc: 'US', colo: 'SJC' }
    const exitB = { id: 'warp-2', proxyUrl: 'http://127.0.0.1:24556', egressIp: '2001:db8::2', loc: 'US', colo: 'SJC' }
    const pool = {
      calls: [],
      quota: [],
      isReady: () => true,
      getStatus: () => ({ enabled: true, ready: true }),
      async acquire(sessionKey, options) {
        this.calls.push({ sessionKey, options: { ...options, excludeExitIds: [...(options?.excludeExitIds || [])] } })
        return this.calls.length === 1 ? { exit: exitA, blocked: false } : { exit: exitB, blocked: false }
      },
      mark429(exit, sessionKey, retryAfterMs) { this.quota.push({ id: exit.id, sessionKey, retryAfterMs }) },
      markSuccess() {},
      markAbuse() {},
      markFailure() {},
      stop() {},
    }
    let fetchCount = 0
    const fetchMock = async () => {
      fetchCount += 1
      if (fetchCount === 1) {
        return new Response(JSON.stringify({ type: 'error', error: { type: 'FreeUsageLimitError', message: 'Free usage limit reached' } }), {
          status: 429,
          headers: { 'content-type': 'application/json', 'retry-after': '2' },
        })
      }
      return sseResponse()
    }
    const cfg = makeHandlerConfig({ maxAttempts: 2, warp: { ...loadConfig({}).warp, enabled: true } })
    const lines = []
    const logger = new BoundLogger({ console: true, stdout: (line) => lines.push(line) })
    const handler = createHandler(cfg, fetchMock, { warpPool: pool, autoStart: false, logger })
    const res = await handler(openCodeRequest(openCodeChatBody()))
    expect(res.status).toBe(200)
    expect(pool.calls.length).toBe(2)
    expect(pool.calls[0].options.excludeExitIds).toEqual([])
    expect(pool.calls[1].options.excludeExitIds).toContain('warp-1')
    expect(pool.calls[0].sessionKey).not.toBe(pool.calls[1].sessionKey)
    expect(pool.quota.length).toBe(1)
    expect(pool.quota[0].id).toBe('warp-1')
    expect(pool.quota[0].sessionKey).toBe(pool.calls[0].sessionKey)
    expect(pool.quota[0].retryAfterMs).toBe(2000)
    const requestLine = lines.find((line) => line.includes('POST /v1/chat/completions'))
    expect(requestLine).toContain('route=warp-2(egress=2001:db8::2,loc=US,colo=SJC)')
    expect(requestLine).toContain('routes=')
    expect(requestLine).toContain('warp-1(egress=2001:db8::1,loc=US,colo=SJC):429')
  })

  test('blocked warp session rotates identity and retries before returning 429', async () => {
    const sessionKeys = []
    const pool = {
      isReady: () => true,
      getStatus: () => ({ enabled: true, ready: true }),
      async acquire(sessionKey) {
        sessionKeys.push(sessionKey)
        return { exit: null, blocked: true, reason: 'session_backoff', retryAfterMs: 30_000 }
      },
      markSuccess() {},
      mark429() {},
      markAbuse() {},
      markFailure() {},
      stop() {},
    }
    const cfg = makeHandlerConfig({ maxAttempts: 2, warp: { ...loadConfig({}).warp, enabled: true } })
    const handler = createHandler(cfg, async () => sseResponse(), { warpPool: pool, autoStart: false })
    const res = await handler(openCodeRequest(openCodeChatBody()))
    expect(res.status).toBe(429)
    expect(res.headers.get('retry-after')).toBe('30')
    const body = await res.json()
    expect(body.error.type).toBe('FreeUsageLimitError')
    expect(sessionKeys.length).toBe(2)
    expect(sessionKeys[0]).not.toBe(sessionKeys[1])
  })

  test('stale session backoff recovers with a fresh identity on the next acquire', async () => {
    const exit = { id: 'warp-1', proxyUrl: 'http://127.0.0.1:24555' }
    const sessionKeys = []
    let fetchCount = 0
    const pool = {
      isReady: () => true,
      getStatus: () => ({ enabled: true, ready: true }),
      async acquire(sessionKey) {
        sessionKeys.push(sessionKey)
        if (sessionKeys.length === 1) {
          return { exit: null, blocked: true, reason: 'session_backoff', retryAfterMs: 30_000 }
        }
        return { exit, blocked: false }
      },
      markSuccess() {},
      mark429() {},
      markAbuse() {},
      markFailure() {},
      stop() {},
    }
    const cfg = makeHandlerConfig({ maxAttempts: 2, warp: { ...loadConfig({}).warp, enabled: true } })
    const handler = createHandler(
      cfg,
      async () => {
        fetchCount += 1
        return sseResponse()
      },
      { warpPool: pool, autoStart: false },
    )
    const res = await handler(openCodeRequest(openCodeChatBody()))
    expect(res.status).toBe(200)
    expect(fetchCount).toBe(1)
    expect(sessionKeys.length).toBe(2)
    expect(sessionKeys[0]).not.toBe(sessionKeys[1])
  })

  test('automatic attempt budget follows pool route capacity across all exits', async () => {
    const exits = ['warp-1', 'warp-2', 'warp-3'].map((id) => ({ id, proxyUrl: `http://127.0.0.1:${24555 + Number(id.slice(-1))}` }))
    const sessionKeys = []
    const pool = {
      isReady: () => true,
      getStatus: () => ({ enabled: true, ready: true }),
      routeCapacity: () => 3,
      async acquire(sessionKey, options) {
        sessionKeys.push({ sessionKey, exclude: [...(options?.excludeExitIds || [])] })
        return { exit: exits[sessionKeys.length - 1], blocked: false }
      },
      markSuccess() {},
      mark429() {},
      markAbuse() {},
      markFailure() {},
      stop() {},
    }
    let fetchCount = 0
    const limitError = { type: 'error', error: { type: 'FreeUsageLimitError', message: 'Free usage limit reached' } }
    const cfg = makeHandlerConfig({ maxAttempts: 0, warp: { ...loadConfig({}).warp, enabled: true } })
    const handler = createHandler(
      cfg,
      async () => {
        fetchCount += 1
        return new Response(JSON.stringify(limitError), {
          status: 429,
          headers: { 'content-type': 'application/json', 'retry-after': '60' },
        })
      },
      { warpPool: pool, autoStart: false },
    )
    const res = await handler(openCodeRequest(openCodeChatBody()))
    expect(res.status).toBe(429)
    expect(res.headers.get('retry-after')).toBe('60')
    expect(await res.json()).toEqual(limitError)
    expect(fetchCount).toBe(3)
    expect(sessionKeys.length).toBe(3)
    expect(new Set(sessionKeys.map((entry) => entry.sessionKey)).size).toBe(3)
    expect(sessionKeys[1].exclude).toContain('warp-1')
    expect(sessionKeys[2].exclude).toEqual(['warp-1', 'warp-2'])
  })

  test('missing warp exit while pool is empty returns 503 WarpUnavailableError', async () => {
    const pool = {
      isReady: () => false,
      getStatus: () => ({ enabled: true, ready: false, exitCount: 0 }),
      async acquire() { return { exit: null, blocked: true, reason: 'pool_empty', retryAfterMs: 1000 } },
      markSuccess() {},
      mark429() {},
      markAbuse() {},
      markFailure() {},
      stop() {},
    }
    const cfg = makeHandlerConfig({ warp: { ...loadConfig({}).warp, enabled: true } })
    const handler = createHandler(cfg, async () => sseResponse(), { warpPool: pool, autoStart: false })
    const res = await handler(openCodeRequest(openCodeChatBody()))
    expect(res.status).toBe(503)
    const body = await res.json()
    expect(body.error.type).toBe('WarpUnavailableError')
  })
})
