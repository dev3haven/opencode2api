import { existsSync, readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

export const DEFAULT_FOXYPROXY_PATHS = ['data/foxyproxy.json']

export function normalizeFoxyProxyPaths(value) {
  if (Array.isArray(value)) {
    return value.map((item) => String(item || '').trim()).filter(Boolean)
  }
  if (typeof value === 'string') {
    const raw = value.trim()
    if (!raw) return []
    if (raw.startsWith('[')) {
      try {
        const parsed = JSON.parse(raw)
        if (Array.isArray(parsed)) return parsed.map((item) => String(item || '').trim()).filter(Boolean)
      } catch {
        return [raw]
      }
    }
    return raw.split(',').map((item) => item.trim()).filter(Boolean)
  }
  return []
}

export function normalizeHostAliases(value) {
  if (!value) return {}
  if (typeof value === 'string') {
    const result = {}
    for (const pair of value.split(',')) {
      const index = pair.indexOf('=')
      if (index <= 0) continue
      const from = pair.slice(0, index).trim().toLowerCase()
      const to = pair.slice(index + 1).trim()
      if (from && to) result[from] = to
    }
    return result
  }
  if (typeof value === 'object' && !Array.isArray(value)) {
    const result = {}
    for (const [from, to] of Object.entries(value)) {
      const key = String(from || '').trim().toLowerCase()
      const target = String(to || '').trim()
      if (key && target) result[key] = target
    }
    return result
  }
  return {}
}

function formatProxyHost(host) {
  const value = String(host || '').trim()
  if (value.startsWith('[')) return value
  if (value.includes(':')) return `[${value}]`
  return value
}

function proxyScheme(value) {
  const normalized = String(value || 'http').trim().toLowerCase()
  if (normalized === 'http' || normalized === 'https') return 'http'
  return ''
}

export function parseFoxyProxyText(text, source = 'foxyproxy', options = {}) {
  const hostAliases = normalizeHostAliases(options.hostAliases)
  const result = { proxies: [], errors: [], skipped: 0, entries: 0 }
  if (typeof text !== 'string' || !text.trim()) return result
  let data
  try {
    data = JSON.parse(text)
  } catch (error) {
    result.errors.push(`${source}: invalid JSON (${error?.message || 'parse error'})`)
    return result
  }
  let entries = []
  if (Array.isArray(data)) entries = data
  else if (data && typeof data === 'object') {
    if (Array.isArray(data.proxies)) entries = data.proxies
    else if (Array.isArray(data.data)) entries = data.data
  }
  result.entries = entries.length
  const seen = new Set()
  for (const item of entries) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    if (item.active === false || item.active === 'false') continue
    const scheme = proxyScheme(item.type ?? item.protocol ?? 'http')
    if (!scheme) {
      result.skipped += 1
      continue
    }
    const hostRaw = item.host ?? item.hostname ?? item.address
    const originalHost = typeof hostRaw === 'string' ? hostRaw.trim() : ''
    const host = hostAliases[originalHost.toLowerCase()] || originalHost
    const port = Number(item.port)
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
      result.skipped += 1
      continue
    }
    const username = item.username === undefined || item.username === null ? '' : String(item.username)
    const password = item.password === undefined || item.password === null ? '' : String(item.password)
    const auth = username ? `${encodeURIComponent(username)}${password ? `:${encodeURIComponent(password)}` : ''}@` : ''
    const displayHost = `${formatProxyHost(host)}:${port}`
    const proxyUrl = `${scheme}://${auth}${displayHost}`
    if (seen.has(proxyUrl)) continue
    seen.add(proxyUrl)
    result.proxies.push({
      proxyUrl,
      displayHost,
      label: String(item.title || item.name || displayHost),
      cc: String(item.cc || ''),
      city: String(item.city || ''),
    })
  }
  return result
}

export function resolveFoxyProxyPath(rawPath, { cwd = process.cwd(), configDir = '' } = {}) {
  const value = String(rawPath || '').trim()
  if (!value) return ''
  if (isAbsolute(value)) return value
  const bases = []
  if (cwd) bases.push(cwd)
  if (configDir) {
    bases.push(configDir)
    bases.push(join(configDir, '..'))
  }
  for (const base of bases) {
    const candidate = join(base, value)
    if (existsSync(candidate)) return candidate
  }
  return join(cwd || configDir || process.cwd(), value)
}

export function loadFoxyProxyRoutes(foxyConfig, { cwd = process.cwd(), configDir = '', log = () => {}, hostAliases } = {}) {
  const info = { enabled: false, paths: [], files: [], errors: [], proxies: [] }
  if (!foxyConfig) return info
  info.enabled = foxyConfig.enabled !== false
  if (!info.enabled) return info
  const aliases = normalizeHostAliases(hostAliases ?? foxyConfig.hostAliases)
  const rawPaths = foxyConfig.paths ?? foxyConfig.path ?? foxyConfig.file ?? DEFAULT_FOXYPROXY_PATHS
  const paths = normalizeFoxyProxyPaths(rawPaths)
  const seen = new Set()
  for (const rawPath of paths) {
    const resolved = resolveFoxyProxyPath(rawPath, { cwd, configDir })
    if (!resolved) continue
    info.paths.push(resolved)
    if (!existsSync(resolved)) {
      info.files.push({ path: resolved, exists: false, proxies: 0, entries: 0, skipped: 0 })
      log(`foxyproxy file missing, ignored: ${rawPath}`)
      continue
    }
    let text
    try {
      text = readFileSync(resolved, 'utf8')
    } catch (error) {
      const message = `${resolved}: read failed (${error?.message || 'read error'})`
      info.errors.push(message)
      log(message)
      continue
    }
    const parsed = parseFoxyProxyText(text, resolved, { hostAliases: aliases })
    for (const error of parsed.errors) {
      info.errors.push(error)
      log(error)
    }
    let added = 0
    for (const proxy of parsed.proxies) {
      if (seen.has(proxy.proxyUrl)) continue
      seen.add(proxy.proxyUrl)
      info.proxies.push(proxy)
      added += 1
    }
    info.files.push({
      path: resolved,
      exists: true,
      proxies: added,
      entries: parsed.entries,
      skipped: parsed.skipped,
    })
    if (parsed.proxies.length === 0 && parsed.errors.length === 0) {
      log(`${resolved}: loaded 0 proxy routes (empty or unsupported)`)
    } else if (added > 0) {
      log(`${resolved}: loaded ${added} HTTP proxy routes${parsed.skipped ? ` (${parsed.skipped} skipped)` : ''}`)
    }
  }
  return info
}
