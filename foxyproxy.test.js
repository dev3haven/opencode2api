import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DEFAULT_FOXYPROXY_PATHS,
  loadFoxyProxyRoutes,
  normalizeFoxyProxyPaths,
  parseFoxyProxyText,
  resolveFoxyProxyPath,
} from './foxyproxy.js'
import { WarpPool } from './warp.js'
import { createHandler, createRotationPool, loadConfig } from './bun.js'

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'opencode2api-foxy-'))
}

function foxyDocument(proxies) {
  return JSON.stringify({ mode: 'dynamic', data: proxies })
}

function proxyEntry(overrides = {}) {
  return {
    active: true,
    title: 'route one',
    type: 'http',
    hostname: '127.0.0.1',
    port: 29101,
    username: 'user',
    password: 'p@ss word',
    cc: 'AR',
    city: 'Argentina',
    ...overrides,
  }
}

function staticExit(id, overrides = {}) {
  return {
    id,
    kind: 'http',
    staticProxy: true,
    label: id,
    proxyUrl: `http://127.0.0.1:${29100 + id}`,
    child: null,
    tempDir: '',
    configPath: '',
    stack: '',
    endpoint: `127.0.0.1:${29100 + id}`,
    createdAt: 0,
    egressIp: `127.0.0.1:${29100 + id}`,
    egressKey: `http:127.0.0.1:${29100 + id}`,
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
    ...overrides,
  }
}

function makeStaticPool(exits, options = {}) {
  const pool = new WarpPool({
    warpEnabled: false,
    size: 0,
    loadStaticProxies: false,
    maintenanceMs: 0,
    acquireTimeoutMs: 50,
    log: () => {},
    ...options,
  })
  pool.exits = exits
  pool.started = true
  pool.stopped = false
  pool.scheduleRefill = () => {}
  return pool
}

function openCodeChatBody() {
  return {
    model: 'deepseek-v4.1-flash-free',
    stream: true,
    max_completion_tokens: 64,
    messages: [
      { role: 'system', content: 'You are an AI agent running in OpenCode, a coding agent harness.' },
      { role: 'user', content: 'Reply ok' },
    ],
    tools: [
      {
        type: 'function',
        function: { name: 'read', description: 'Read a file', parameters: { type: 'object', properties: {} } },
      },
    ],
  }
}

function sseChatResponse() {
  const events = [
    { id: 'chatcmpl-test', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' } }] },
    { id: 'chatcmpl-test', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
  ]
  const body = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n'
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

describe('foxyproxy parser and loader', () => {
  test('normalizes default and explicit path shapes', () => {
    expect(DEFAULT_FOXYPROXY_PATHS).toEqual(['data/foxyproxy.json'])
    expect(normalizeFoxyProxyPaths(['a.json', ' ', 'b.json'])).toEqual(['a.json', 'b.json'])
    expect(normalizeFoxyProxyPaths('a.json, b.json')).toEqual(['a.json', 'b.json'])
    expect(normalizeFoxyProxyPaths('["a.json","b.json"]')).toEqual(['a.json', 'b.json'])
    expect(normalizeFoxyProxyPaths('')).toEqual([])
    expect(normalizeFoxyProxyPaths(null)).toEqual([])
  })

  test('parses FoxyProxy data array, skips inactive and non-HTTP entries', () => {
    const parsed = parseFoxyProxyText(foxyDocument([
      proxyEntry(),
      proxyEntry({ active: false, title: 'inactive', port: 29102 }),
      proxyEntry({ type: 'socks5', title: 'socks', port: 29103 }),
      proxyEntry({ hostname: '', title: 'bad host' }),
      proxyEntry({ port: 70000, title: 'bad port' }),
      proxyEntry({ title: 'duplicate', port: 29101 }),
      proxyEntry({ type: 'https', title: 'second', port: 29104 }),
    ]), 'sample.json')
    expect(parsed.errors).toEqual([])
    expect(parsed.entries).toBe(7)
    expect(parsed.skipped).toBe(3)
    expect(parsed.proxies.length).toBe(2)
    expect(parsed.proxies[0].proxyUrl).toBe('http://user:p%40ss%20word@127.0.0.1:29101')
    expect(parsed.proxies[0].displayHost).toBe('127.0.0.1:29101')
    expect(parsed.proxies[0].label).toBe('route one')
    expect(parsed.proxies[0].cc).toBe('AR')
    expect(parsed.proxies[0].city).toBe('Argentina')
    expect(parsed.proxies[1].proxyUrl).toBe('http://user:p%40ss%20word@127.0.0.1:29104')
  })

  test('supports root array and proxies array shapes', () => {
    const rootArray = parseFoxyProxyText(JSON.stringify([proxyEntry({ port: 29111 })]))
    expect(rootArray.proxies.length).toBe(1)
    expect(rootArray.proxies[0].proxyUrl).toContain('127.0.0.1:29111')
    const proxiesArray = parseFoxyProxyText(JSON.stringify({ proxies: [proxyEntry({ port: 29112 })] }))
    expect(proxiesArray.proxies.length).toBe(1)
    expect(proxiesArray.proxies[0].proxyUrl).toContain('127.0.0.1:29112')
  })

  test('empty input and malformed JSON are harmless', () => {
    expect(parseFoxyProxyText('')).toEqual({ proxies: [], errors: [], skipped: 0, entries: 0 })
    const malformed = parseFoxyProxyText('{not json', 'broken.json')
    expect(malformed.proxies).toEqual([])
    expect(malformed.errors.length).toBe(1)
    expect(malformed.errors[0]).toContain('broken.json')
  })

  test('missing file and empty file produce no routes without throwing', () => {
    const dir = makeTempDir()
    try {
      const missing = loadFoxyProxyRoutes({ enabled: true, paths: [join(dir, 'missing.json')] }, { cwd: dir })
      expect(missing.enabled).toBe(true)
      expect(missing.proxies).toEqual([])
      expect(missing.errors).toEqual([])
      expect(missing.files[0].exists).toBe(false)

      const emptyPath = join(dir, 'empty.json')
      writeFileSync(emptyPath, '')
      const empty = loadFoxyProxyRoutes({ enabled: true, paths: [emptyPath] }, { cwd: dir })
      expect(empty.proxies).toEqual([])
      expect(empty.errors).toEqual([])
      expect(empty.files[0].exists).toBe(true)
      expect(empty.files[0].proxies).toBe(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('host aliases rewrite matching hostnames for native hosts', () => {
    const parsed = parseFoxyProxyText(
      foxyDocument([proxyEntry({ hostname: 'host.docker.internal', port: 29101 })]),
      'sample.json',
      { hostAliases: 'host.docker.internal=127.0.0.1' },
    )
    expect(parsed.proxies[0].proxyUrl).toBe('http://user:p%40ss%20word@127.0.0.1:29101')
    expect(parsed.proxies[0].displayHost).toBe('127.0.0.1:29101')
    const loaded = parseFoxyProxyText(
      foxyDocument([proxyEntry({ hostname: 'host.docker.internal', port: 29102 })]),
      'sample.json',
      { hostAliases: { 'HOST.DOCKER.INTERNAL': 'localhost' } },
    )
    expect(loaded.proxies[0].proxyUrl).toContain('@localhost:29102')
  })

  test('resolves relative paths against cwd and config directory', () => {
    const dir = makeTempDir()
    try {
      const dataDir = join(dir, 'nested')
      mkdirSync(dataDir)
      const file = join(dataDir, 'foxyproxy.json')
      writeFileSync(file, foxyDocument([proxyEntry({ port: 29121 })]))
      expect(resolveFoxyProxyPath('foxyproxy.json', { cwd: dir, configDir: dataDir })).toBe(file)
      const loaded = loadFoxyProxyRoutes(
        { enabled: true, paths: ['foxyproxy.json'] },
        { cwd: dir, configDir: dataDir },
      )
      expect(loaded.proxies.length).toBe(1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('WarpPool static FoxyProxy routes', () => {
  test('createRotationPool activates static routes without enabling WARP', () => {
    const dir = makeTempDir()
    try {
      const file = join(dir, 'foxyproxy.json')
      writeFileSync(file, foxyDocument([
        proxyEntry({ port: 29131 }),
        proxyEntry({ title: 'second', port: 29132 }),
      ]))
      const base = loadConfig({})
      const config = {
        ...base,
        foxyproxy: { enabled: true, paths: [file], log: false },
        warp: { ...base.warp, enabled: false },
      }
      const pool = createRotationPool(config)
      expect(pool).toBeInstanceOf(WarpPool)
      expect(pool.hasRotationRoutes()).toBe(true)
      expect(pool.warpEnabled).toBe(false)
      const status = pool.getStatus()
      expect(status.staticProxyCount).toBe(2)
      expect(status.targetSize).toBe(base.warp.size)
      expect(JSON.stringify(status)).not.toContain('p%40ss')
      pool.stop()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('createRotationPool returns null when the foxyproxy file is missing or empty', () => {
    const dir = makeTempDir()
    try {
      const base = loadConfig({})
      const missing = createRotationPool({
        ...base,
        foxyproxy: { enabled: true, paths: [join(dir, 'missing.json')], log: false },
        warp: { ...base.warp, enabled: false },
      })
      expect(missing).toBeNull()
      const emptyFile = join(dir, 'empty.json')
      writeFileSync(emptyFile, '')
      const empty = createRotationPool({
        ...base,
        foxyproxy: { enabled: true, paths: [emptyFile], log: false },
        warp: { ...base.warp, enabled: false },
      })
      expect(empty).toBeNull()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('static routes stay alive and report readiness without child processes', () => {
    const pool = makeStaticPool([staticExit(1), staticExit(2)])
    expect(pool.isReady()).toBe(true)
    expect(pool.getStatus().exits.map((exit) => exit.kind)).toEqual(['http', 'http'])
    expect(pool.getStatus().foxyproxy).toEqual({ enabled: false, paths: [], files: [], errors: [] })
    pool.maintenance()
    expect(pool.exits.length).toBe(2)
    expect(pool.usableExits().length).toBe(2)
  })

  test('session affinity is stable and skips penalized exits', async () => {
    const pool = makeStaticPool([staticExit(1), staticExit(2), staticExit(3)])
    const first = await pool.acquire('session-a')
    const second = await pool.acquire('session-a')
    expect(first.blocked).toBe(false)
    expect(second.blocked).toBe(false)
    expect(second.exit.id).toBe(first.exit.id)
    const now = pool.now()
    first.exit.sessionPenalties.set('session-a', now + 60000)
    const third = await pool.acquire('session-a')
    expect(third.blocked).toBe(false)
    expect(third.exit.id).not.toBe(first.exit.id)
  })

  test('single 429 keeps the route alive and only penalizes that session', async () => {
    const exit = staticExit(1)
    const pool = makeStaticPool([exit, staticExit(2)])
    const now = pool.now()
    pool.mark429(exit, 'session-a', 120000)
    expect(exit.retired).toBe(false)
    expect(pool.exits.length).toBe(2)
    expect(exit.cooldownUntil).toBe(0)
    expect(exit.sessionPenalties.get('session-a')).toBeGreaterThan(now)
    expect(exit.quotaEvents.length).toBe(1)
    for (let i = 0; i < 10; i++) {
      const selected = await pool.acquire('session-b')
      expect(selected.blocked).toBe(false)
    }
  })

  test('five distinct sessions on one route trigger cooldown without retiring it', () => {
    const exit = staticExit(1)
    const pool = makeStaticPool([exit])
    let clock = 1000000
    pool.now = () => clock
    for (const session of ['s1', 's2', 's3', 's4']) {
      pool.mark429(exit, session, 600000)
      expect(exit.cooldownUntil).toBe(0)
      expect(exit.retired).toBe(false)
    }
    pool.mark429(exit, 's5', 600000)
    expect(exit.retired).toBe(false)
    expect(exit.cooldownUntil).toBe(clock + 600000)
    expect(exit.quotaEvents).toEqual([])
    expect(pool.exits.length).toBe(1)
    expect(pool.isReady()).toBe(false)
  })

  test('recent success prevents quota cooldown', () => {
    const exit = staticExit(1)
    const pool = makeStaticPool([exit])
    const clock = 1000000
    pool.now = () => clock
    exit.lastSuccessAt = clock - 1000
    for (const session of ['s1', 's2', 's3', 's4', 's5']) pool.mark429(exit, session, 600000)
    expect(exit.cooldownUntil).toBe(0)
    expect(exit.retired).toBe(false)
  })

  test('repeated network failures cool a static route instead of retiring it', () => {
    const exit = staticExit(1)
    const pool = makeStaticPool([exit], { failureThreshold: 3, sessionPenaltyMs: 45000 })
    const clock = 1000000
    pool.now = () => clock
    pool.markFailure(exit, 'network')
    pool.markFailure(exit, 'network')
    expect(exit.cooldownUntil).toBe(0)
    pool.markFailure(exit, 'network')
    expect(exit.retired).toBe(false)
    expect(pool.exits.length).toBe(1)
    expect(exit.cooldownUntil).toBe(clock + 45000)
    expect(exit.consecutiveFailures).toBe(0)
  })

  test('IP abuse cools a static route and keeps it for later recovery', () => {
    const exit = staticExit(1)
    const pool = makeStaticPool([exit], { abuseCooldownMs: 900000 })
    const clock = 1000000
    pool.now = () => clock
    pool.markAbuse(exit)
    expect(exit.retired).toBe(false)
    expect(exit.cooldownUntil).toBe(clock + 900000)
    expect(pool.exits.length).toBe(1)
  })

  test('same session 429 on two routes opens a session breaker but not for other sessions', async () => {
    const pool = makeStaticPool([staticExit(1), staticExit(2)])
    pool.mark429(pool.exits[0], 'blocked-session', 30000)
    pool.mark429(pool.exits[1], 'blocked-session', 30000)
    const blocked = await pool.acquire('blocked-session')
    expect(blocked.blocked).toBe(true)
    expect(blocked.reason).toBe('session_backoff')
    expect(blocked.retryAfterMs).toBeGreaterThan(0)
    const other = await pool.acquire('other-session')
    expect(other.blocked).toBe(false)
  })

  test('handler forwards through the selected HTTP proxy route', async () => {
    const dir = makeTempDir()
    try {
      const file = join(dir, 'foxyproxy.json')
      writeFileSync(file, foxyDocument([
        proxyEntry({ port: 29141 }),
        proxyEntry({ title: 'second', port: 29142 }),
      ]))
      const base = loadConfig({})
      const config = {
        ...base,
        upstreamBase: 'https://upstream.test/v1',
        minIntervalMs: 0,
        timeoutMs: 5000,
        maxAttempts: 2,
        envCwd: '/root',
        envPlatform: 'linux',
        envIsGitRepo: 'no',
        foxyproxy: { enabled: true, paths: [file], log: false },
        warp: { ...base.warp, enabled: false, maintenanceMs: 0 },
      }
      const seenProxies = []
      const upstreamFetch = async (_url, init) => {
        seenProxies.push(init.proxy)
        return sseChatResponse()
      }
      const handler = createHandler(config, upstreamFetch, { autoStart: true })
      try {
        const request = new Request('http://127.0.0.1:47821/v1/chat/completions', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: 'Bearer local',
            'user-agent': 'opencode/latest/2.7.0/desktop',
            'x-opencode-client': 'desktop',
            'x-opencode-session': 'ses_00e000000000ABCDEFGHIJKLMN',
            'x-opencode-session-id': 'ses_00e000000000ABCDEFGHIJKLMN',
            'x-opencode-project': 'a'.repeat(40),
          },
          body: JSON.stringify(openCodeChatBody()),
        })
        const response = await handler(request)
        expect(response.status).toBe(200)
        const text = await response.text()
        expect(text).toContain('ok')
        expect(seenProxies.length).toBe(1)
        expect(seenProxies[0]).toMatch(/^http:\/\/user:p%40ss%20word@127\.0\.0\.1:2914[12]$/)
        expect(handler.warpPool.getStatus().exits.some((exit) => exit.successCount === 1)).toBe(true)
      } finally {
        handler.stop()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('handler retries a failed proxy route with the next static route', async () => {
    const dir = makeTempDir()
    try {
      const file = join(dir, 'foxyproxy.json')
      writeFileSync(file, foxyDocument([
        proxyEntry({ port: 29151 }),
        proxyEntry({ title: 'second', port: 29152 }),
        proxyEntry({ title: 'third', port: 29153 }),
      ]))
      const base = loadConfig({})
      const config = {
        ...base,
        upstreamBase: 'https://upstream.test/v1',
        minIntervalMs: 0,
        timeoutMs: 5000,
        maxAttempts: 2,
        envCwd: '/root',
        envPlatform: 'linux',
        envIsGitRepo: 'no',
        foxyproxy: { enabled: true, paths: [file], log: false },
        warp: { ...base.warp, enabled: false, maintenanceMs: 0 },
      }
      const seenProxies = []
      let calls = 0
      const upstreamFetch = async (_url, init) => {
        seenProxies.push(init.proxy)
        calls += 1
        if (calls === 1) {
          return new Response('{"error":{"message":"temporary upstream failure"}}', {
            status: 502,
            headers: { 'content-type': 'application/json' },
          })
        }
        return sseChatResponse()
      }
      const handler = createHandler(config, upstreamFetch, { autoStart: true })
      try {
        const request = new Request('http://127.0.0.1:47821/v1/chat/completions', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'user-agent': 'opencode/latest/2.7.0/desktop',
            'x-opencode-client': 'desktop',
            'x-opencode-session': 'ses_00e000000000ABCDEFGHIJKLMN',
            'x-opencode-session-id': 'ses_00e000000000ABCDEFGHIJKLMN',
            'x-opencode-project': 'b'.repeat(40),
          },
          body: JSON.stringify(openCodeChatBody()),
        })
        const response = await handler(request)
        expect(response.status).toBe(200)
        expect(seenProxies.length).toBe(2)
        expect(seenProxies[0]).not.toBe(seenProxies[1])
        const status = handler.warpPool.getStatus()
        expect(status.exits.filter((exit) => exit.failureCount > 0).length).toBe(1)
        expect(status.exits.filter((exit) => exit.successCount > 0).length).toBe(1)
      } finally {
        handler.stop()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('routeCapacity counts non-retired static proxy routes', () => {
    const pool = makeStaticPool([
      staticExit(1),
      staticExit(2),
      staticExit(3, { retired: true }),
    ])
    expect(pool.routeCapacity()).toBe(2)
  })

  test('handler retries a network-failed proxy route with another route', async () => {
    const dir = makeTempDir()
    try {
      const file = join(dir, 'foxyproxy.json')
      writeFileSync(file, foxyDocument([
        proxyEntry({ port: 29161 }),
        proxyEntry({ title: 'second', port: 29162 }),
      ]))
      const base = loadConfig({})
      const config = {
        ...base,
        upstreamBase: 'https://upstream.test/v1',
        minIntervalMs: 0,
        timeoutMs: 5000,
        maxAttempts: 2,
        envCwd: '/root',
        envPlatform: 'linux',
        envIsGitRepo: 'no',
        foxyproxy: { enabled: true, paths: [file], log: false },
        warp: { ...base.warp, enabled: false, maintenanceMs: 0 },
      }
      const seenProxies = []
      let calls = 0
      const upstreamFetch = async (_url, init) => {
        seenProxies.push(init.proxy)
        calls += 1
        if (calls === 1) throw new Error('connect ECONNREFUSED')
        return sseChatResponse()
      }
      const handler = createHandler(config, upstreamFetch, { autoStart: true })
      try {
        const request = new Request('http://127.0.0.1:47821/v1/chat/completions', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'user-agent': 'opencode/latest/2.7.0/desktop',
            'x-opencode-client': 'desktop',
            'x-opencode-session': 'ses_00e000000000ABCDEFGHIJKLMN',
            'x-opencode-session-id': 'ses_00e000000000ABCDEFGHIJKLMN',
            'x-opencode-project': 'c'.repeat(40),
          },
          body: JSON.stringify(openCodeChatBody()),
        })
        const response = await handler(request)
        expect(response.status).toBe(200)
        expect(seenProxies.length).toBe(2)
        expect(seenProxies[0]).not.toBe(seenProxies[1])
      } finally {
        handler.stop()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('auto attempts rotate through all 33 FoxyProxy routes and rotate every identity field on repeated 429', async () => {
    const dir = makeTempDir()
    try {
      const file = join(dir, 'foxyproxy.json')
      const entries = []
      for (let i = 1; i <= 33; i++) {
        entries.push(proxyEntry({ title: `route ${i}`, port: 29200 + i }))
      }
      writeFileSync(file, foxyDocument(entries))
      const base = loadConfig({})
      const config = {
        ...base,
        upstreamBase: 'https://upstream.test/v1',
        minIntervalMs: 0,
        timeoutMs: 5000,
        maxAttempts: 0,
        envCwd: '/root',
        envPlatform: 'linux',
        envIsGitRepo: 'no',
        foxyproxy: { enabled: true, paths: [file], log: false },
        warp: { ...base.warp, enabled: false, maintenanceMs: 0 },
      }
      const seenProxies = []
      const sessions = new Set()
      const projects = new Set()
      const traces = new Set()
      const limitError = { error: { type: 'FreeUsageLimitError', message: 'Free usage limit reached' } }
      const upstreamFetch = async (_url, init) => {
        seenProxies.push(init.proxy)
        const headers = init.headers
        sessions.add(headers['x-opencode-session'])
        projects.add(headers['x-opencode-project'])
        traces.add(headers.traceparent)
        expect(headers['x-opencode-session-id']).toBe(headers['x-opencode-session'])
        expect(headers['x-session-affinity']).toBe(headers['x-opencode-session'])
        expect(headers['x-session-id']).toBe(headers['x-opencode-session'])
        return new Response(JSON.stringify(limitError), {
          status: 429,
          headers: { 'content-type': 'application/json', 'retry-after': '60' },
        })
      }
      const handler = createHandler(config, upstreamFetch, { autoStart: true })
      try {
        const request = new Request('http://127.0.0.1:47821/v1/chat/completions', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: 'Bearer local',
            'user-agent': 'opencode/latest/2.7.0/desktop',
            'x-opencode-client': 'desktop',
            'x-opencode-session': 'ses_00e000000000ABCDEFGHIJKLMN',
            'x-opencode-session-id': 'ses_00e000000000ABCDEFGHIJKLMN',
            'x-opencode-project': 'd'.repeat(40),
          },
          body: JSON.stringify(openCodeChatBody()),
        })
        const response = await handler(request)
        expect(response.status).toBe(429)
        expect(response.headers.get('retry-after')).toBe('60')
        expect(await response.json()).toEqual(limitError)
        expect(seenProxies.length).toBe(33)
        expect(new Set(seenProxies).size).toBe(33)
        expect(sessions.size).toBe(33)
        expect(projects.size).toBe(33)
        expect(traces.size).toBe(33)
      } finally {
        handler.stop()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 30000)
})
