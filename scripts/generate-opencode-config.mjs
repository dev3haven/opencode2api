import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'

const CHAT_PACKAGE = '@opencode/ai/providers/openai-compatible'
const RESPONSES_PACKAGE = '@opencode/ai/providers/openai-compatible/responses'

function parseArgs(argv) {
  const options = {
    url: process.env.OPENCODE2API_URL || 'http://127.0.0.1:47821',
    provider: process.env.OPENCODE2API_PROVIDER || 'opencode2api',
    out: process.env.OPENCODE2API_OUT || 'opencode.json',
    keySource: '',
    keyFile: '',
    apiKey: process.env.OPENCODE2API_API_KEY || '',
    providerBaseUrl: process.env.OPENCODE2API_PROVIDER_BASE_URL || '',
    providerName: process.env.OPENCODE2API_PROVIDER_NAME || '',
    merge: '',
    timeoutMs: 30000,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--url') options.url = argv[++i]
    else if (arg === '--provider') options.provider = argv[++i]
    else if (arg === '--out') options.out = argv[++i]
    else if (arg === '--key-source') options.keySource = argv[++i]
    else if (arg === '--key-file') options.keyFile = argv[++i]
    else if (arg === '--api-key') options.apiKey = argv[++i]
    else if (arg === '--provider-base-url') options.providerBaseUrl = argv[++i]
    else if (arg === '--provider-name') options.providerName = argv[++i]
    else if (arg === '--merge') options.merge = argv[++i]
    else if (arg === '--timeout-ms') options.timeoutMs = Number(argv[++i]) || 30000
    else if (arg === '--help') options.help = true
    else throw new Error(`Unknown argument: ${arg}`)
  }
  return options
}

function normalizeModalities(values, fallback) {
  const out = []
  for (const value of values || []) {
    const text = String(value).toLowerCase()
    let kind = null
    if (text === 'text') kind = 'text'
    else if (text === 'pdf' || text === 'application/pdf') kind = 'pdf'
    else if (text === 'image' || text.startsWith('image/')) kind = 'image'
    else if (text === 'audio' || text.startsWith('audio/')) kind = 'audio'
    else if (text === 'video' || text.startsWith('video/')) kind = 'video'
    if (kind && !out.includes(kind)) out.push(kind)
  }
  if (!out.length) return fallback
  return out
}

function buildReasoning(capabilities = {}) {
  const reasoning = capabilities.reasoning || {}
  if (!reasoning.supported) return { supported: false }
  const entry = { supported: true }
  if (reasoning.toggle === true) entry.toggle = true
  if (Array.isArray(reasoning.effort) && reasoning.effort.length) entry.effort = [...reasoning.effort]
  return entry
}

function isResponsesOnly(model) {
  const api = model.api || {}
  const hasChat = api['chat-completions'] != null
  const hasResponses = api.responses != null
  if (hasResponses && !hasChat) return true
  return model.recommended_api === 'responses' && !hasChat
}

function buildProviderConfig(models, options, key) {
  const modelEntries = {}
  for (const model of models) {
    if (!model || !model.id) continue
    const capabilities = model.capabilities || {}
    const modalities = model.modalities || {}
    const limits = model.limit || {}
    const limit = {}
    if (Number.isFinite(limits.context)) limit.context = limits.context
    if (Number.isFinite(limits.input)) limit.input = limits.input
    if (Number.isFinite(limits.output)) limit.output = limits.output
    const entry = {
      name: model.name || model.id,
      capabilities: {
        tools: Boolean(capabilities.tools?.supported),
        input: normalizeModalities(modalities.input, ['text']),
        output: normalizeModalities(modalities.output, ['text']),
        reasoning: buildReasoning(capabilities),
      },
    }
    if (Object.keys(limit).length) entry.limit = limit
    if (isResponsesOnly(model)) entry.package = RESPONSES_PACKAGE
    modelEntries[model.id] = entry
  }
  const settings = {
    baseURL: options.providerBaseUrl || `${options.url.replace(/\/+$/, '')}/v1`,
  }
  if (key) {
    settings.apiKey = options.keyFile ? `{file:${basename(options.keyFile)}}` : key
  }
  const name = options.providerName || `${options.provider} (local free-tier proxy)`
  return {
    [options.provider]: {
      name,
      package: CHAT_PACKAGE,
      settings,
      models: modelEntries,
    },
  }
}

async function fetchModels(options, key) {
  const url = `${options.url.replace(/\/+$/, '')}/v1/models`
  let lastError = null
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const headers = { accept: 'application/json' }
      if (key) headers.authorization = `Bearer ${key}`
      const response = await fetch(url, { headers, signal: AbortSignal.timeout(options.timeoutMs) })
      if (!response.ok) {
        const text = await response.text()
        throw new Error(`HTTP ${response.status}: ${text.slice(0, 200)}`)
      }
      const body = await response.json()
      if (!body || !Array.isArray(body.data)) throw new Error('invalid /v1/models response')
      const models = body.data.filter((model) => model && model.id)
      if (!models.length) throw new Error('/v1/models returned no models')
      return models
    } catch (error) {
      lastError = error
      if (attempt < 2) await new Promise((resolveDelay) => setTimeout(resolveDelay, 1000))
    }
  }
  throw new Error(`Failed to fetch models from ${url}: ${lastError?.message || lastError}`)
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    console.log('Usage: bun scripts/generate-opencode-config.mjs --url <proxy> --out <file> [--provider <id>] [--key-source <file>] [--key-file <file>] [--provider-base-url <url>]')
    return
  }
  let key = options.apiKey || ''
  if (!key && options.keySource && existsSync(options.keySource)) {
    key = readFileSync(options.keySource, 'utf8').trim()
  }
  if (!key && options.keyFile && existsSync(options.keyFile)) {
    key = readFileSync(options.keyFile, 'utf8').trim()
  }
  const models = await fetchModels(options, key)
  const providers = buildProviderConfig(models, options, key)
  const outPath = resolve(options.out)
  let output
  if (options.merge) {
    const merged = JSON.parse(readFileSync(resolve(options.merge), 'utf8'))
    merged.providers = { ...(merged.providers || {}), ...providers }
    output = merged
  } else {
    output = {
      $schema: 'https://opencode.ai/config.json',
      providers,
    }
  }
  mkdirSync(dirname(outPath), { recursive: true })
  const tempPath = `${outPath}.tmp-${process.pid}`
  writeFileSync(tempPath, `${JSON.stringify(output, null, 2)}\n`, 'utf8')
  if (process.platform !== 'win32') chmodSync(tempPath, 0o644)
  renameSync(tempPath, outPath)
  let keyOut = ''
  if (options.keyFile && key) {
    keyOut = resolve(options.keyFile)
    mkdirSync(dirname(keyOut), { recursive: true })
    const keyTemp = `${keyOut}.tmp-${process.pid}`
    writeFileSync(keyTemp, `${key}\n`, 'utf8')
    if (process.platform !== 'win32') chmodSync(keyTemp, 0o644)
    renameSync(keyTemp, keyOut)
  }
  const summary = {
    provider: options.provider,
    models: Object.keys(providers[options.provider].models).length,
    responsesModels: models.filter(isResponsesOnly).map((model) => model.id),
    out: outPath,
    keyFile: keyOut || null,
    hasApiKey: Boolean(key),
  }
  console.log(JSON.stringify(summary))
}

main().catch((error) => {
  console.error(error?.message || String(error))
  process.exit(1)
})
