import { describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  BoundLogger,
  DEFAULT_LOG_MAX_BYTES,
  HARNESS,
  aggregateChatSse,
  aggregateResponsesSse,
  createHandler,
  describeExit,
  generateSessionId,
  isFreeModel,
  isTitleRequest,
  isValidSessionId,
  loadConfig,
  prepareUpstreamBody,
} from './bun.js'

function makeConfig(overrides = {}) {
  return {
    ...loadConfig({}),
    upstreamBase: 'https://upstream.test/v1',
    minIntervalMs: 0,
    timeoutMs: 5000,
    ...overrides,
  }
}

function mockFetch(responder) {
  const calls = []
  const fn = async (url, init) => {
    const call = { url, init, body: init?.body ? JSON.parse(init.body) : null }
    calls.push(call)
    return responder(call, calls.length - 1)
  }
  return { fn, calls }
}

function openCodeHeaders(extra = {}) {
  const session = generateSessionId()
  return {
    'content-type': 'application/json',
    'user-agent': 'opencode/latest/2.7.0/desktop',
    'x-opencode-client': 'desktop',
    'x-opencode-project': '7d589ccb0634d529af2d1e0019d96ece7cd193a0',
    'x-opencode-session': session,
    'x-opencode-session-id': session,
    'x-session-affinity': session,
    'x-session-id': session,
    ...extra,
  }
}

function expectConsistentSessionHeaders(headers) {
  expect(headers['x-opencode-session-id']).toBe(headers['x-opencode-session'])
  expect(headers['x-session-affinity']).toBe(headers['x-opencode-session'])
  expect(headers['x-session-id']).toBe(headers['x-opencode-session'])
}

function expectRotatedIdentity(first, second) {
  expectConsistentSessionHeaders(first)
  expectConsistentSessionHeaders(second)
  expect(second['x-opencode-session']).not.toBe(first['x-opencode-session'])
  expect(second['x-opencode-project']).not.toBe(first['x-opencode-project'])
  expect(second.traceparent).not.toBe(first.traceparent)
  expect(second.b3).not.toBe(first.b3)
}

function openCodeChatBody(overrides = {}) {
  return {
    model: 'deepseek-v4.1-flash-free',
    messages: [
      { role: 'system', content: 'You are an AI agent running in OpenCode, a coding agent harness. Help the user.' },
      { role: 'user', content: 'Reply with exactly: ok' },
    ],
    tools: [
      {
        type: 'function',
        function: {
          name: 'read',
          description: 'Read a file',
          parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
          strict: false,
        },
      },
    ],
    stream: true,
    stream_options: { include_usage: true },
    max_completion_tokens: 128,
    ...overrides,
  }
}

function openCodeResponsesBody(overrides = {}) {
  return {
    model: 'mimo-v2.6-flash-free',
    input: [
      { type: 'message', role: 'developer', content: 'You are an AI agent running in OpenCode, a coding agent harness. Help the user.' },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Reply with exactly: ok' }] },
    ],
    stream: true,
    max_output_tokens: 64,
    store: false,
    include: ['reasoning.encrypted_content'],
    tools: [
      {
        type: 'function',
        name: 'read',
        description: 'Read a file',
        parameters: { type: 'object', properties: { path: { type: 'string' } } },
      },
    ],
    ...overrides,
  }
}

function sse(events) {
  return events.map((event) => `data: ${typeof event === 'string' ? event : JSON.stringify(event)}\n\n`).join('')
}

function chatChunk(delta, finish = null, extra = {}) {
  return {
    id: 'chatcmpl-test',
    object: 'chat.completion.chunk',
    created: 123,
    model: 'deepseek-v4.1-flash-free',
    choices: [{ index: 0, delta, finish_reason: finish }],
    ...extra,
  }
}

function post(handler, path, body, headers = {}) {
  return handler(
    new Request(`http://localhost:47821${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
  )
}

describe('session identifiers', () => {
  test('generated session ids match the canonical layout and plausible timestamp', () => {
    const before = Date.now()
    const ids = new Set()
    for (let i = 0; i < 200; i++) {
      const id = generateSessionId()
      expect(isValidSessionId(id)).toBe(true)
      expect(ids.has(id)).toBe(false)
      ids.add(id)
      const low = Number.parseInt(id.slice(4 + 9, 4 + 12), 16)
      expect(low).toBeGreaterThanOrEqual(0xfc0)
      expect(low).toBeLessThanOrEqual(0xffe)
      const inverted = BigInt(`0x${id.slice(4, 16)}`)
      const current = (~inverted) & 0xffffffffffffn
      const timestampModulo = Number(current >> 12n)
      const expectedModulo = before % 0x1000000000
      const deltaModulo = Math.min(
        Math.abs(timestampModulo - expectedModulo),
        0x1000000000 - Math.abs(timestampModulo - expectedModulo),
      )
      expect(deltaModulo).toBeLessThan(1500)
    }
    expect(isValidSessionId('ses_0000000000001234567890123456')).toBe(false)
    expect(isValidSessionId('not-a-session')).toBe(false)
    const validSession = generateSessionId()
    const wrongCounter = validSession.slice(0, 13) + '000' + validSession.slice(16)
    expect(isValidSessionId(wrongCounter)).toBe(false)
  })
})

describe('harness prompt and generic shaping', () => {
  test('generic chat body gets harness prompt, official read tool, wire rename and defaults', () => {
    const config = makeConfig()
    const body = {
      model: 'deepseek-v4.1-flash-free',
      messages: [
        { role: 'system', content: 'Be concise.' },
        { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'lookup', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'c1', name: 'lookup', content: 'result' },
        { role: 'user', content: 'hello' },
      ],
      tools: [
        {
          type: 'function',
          function: {
            name: 'lookup',
            description: 'Find a thing now',
            parameters: { type: 'object', properties: { q: { type: 'string' } } },
          },
        },
      ],
      tool_choice: { type: 'function', function: { name: 'lookup' } },
      stream: false,
    }
    const prepared = prepareUpstreamBody(body, 'chat', { openCode: false, config })
    expect(prepared.body.stream).toBe(true)
    expect(prepared.body.max_completion_tokens).toBe(32000)
    expect(prepared.body.stream_options.include_usage).toBe(true)
    expect(prepared.body.messages[0].role).toBe('system')
    expect(prepared.body.messages[0].content).toContain(HARNESS.promptPrefix)
    expect(prepared.body.messages[0].content).toContain('Be concise.')
    expect(prepared.body.messages).toHaveLength(4)
    const clientTool = prepared.body.tools.find((tool) => tool.function.name.startsWith('mcp__'))
    expect(clientTool).toBeTruthy()
    expect(clientTool.function.description).not.toContain(' ')
    expect(clientTool.function.description).toContain('\u00a0')
    expect([...prepared.renames.values()]).toEqual(['lookup'])
    const wire = [...prepared.renames.keys()][0]
    expect(prepared.body.tools.some((tool) => tool.function.name === 'read')).toBe(true)
    expect(prepared.body.tools.some((tool) => tool.function.name === 'shell')).toBe(true)
    expect(prepared.body.tools.some((tool) => tool.function.name === 'execute')).toBe(true)
    expect(prepared.body.tool_choice.function.name).toBe(wire)
    expect(prepared.body.messages[1].tool_calls[0].function.name).toBe(wire)
    expect(prepared.body.messages[2].name).toBe(wire)
  })

  test('generic body without tools still receives the official manifest', () => {
    const config = makeConfig()
    const prepared = prepareUpstreamBody({ model: 'm', messages: [{ role: 'user', content: 'hi' }], stream: true }, 'chat', {
      openCode: false,
      config,
    })
    expect(prepared.body.tools.map((tool) => tool.function.name)).toContain('read')
    expect(prepared.body.messages[0].role).toBe('system')
    expect(prepared.body.messages[0].content).toContain('You are an AI agent running in OpenCode')
  })

  test('generic responses body gets developer harness message and official flat tools', () => {
    const config = makeConfig()
    const body = {
      model: 'muse-ember-1.1-free',
      input: 'hello',
      stream: true,
      tools: [
        {
          type: 'function',
          name: 'lookup',
          description: 'Find a thing',
          parameters: { type: 'object', properties: { q: { type: 'string' } } },
        },
      ],
    }
    const prepared = prepareUpstreamBody(body, 'responses', { openCode: false, config })
    expect(prepared.body.stream).toBe(true)
    expect(prepared.body.max_output_tokens).toBe(32000)
    expect(prepared.body.input[0].role).toBe('developer')
    expect(prepared.body.input[0].content).toContain('You are an AI agent running in OpenCode')
    expect(prepared.body.input[1].role).toBe('user')
    expect(prepared.body.input[1].content[0].type).toBe('input_text')
    const officialRead = prepared.body.tools.find((tool) => tool.name === 'read')
    expect(officialRead.type).toBe('function')
    expect(officialRead.parameters.type).toBe('object')
    const clientTool = prepared.body.tools.find((tool) => tool.name.startsWith('mcp__'))
    expect(clientTool.name).toBe([...prepared.renames.keys()][0])
    expect([...prepared.renames.values()]).toEqual(['lookup'])
  })

  test('opencode body is shaped too and gets missing limit defaults', () => {
    const config = makeConfig()
    const body = {
      model: 'deepseek-v4.1-flash-free',
      messages: [{ role: 'user', content: 'hello' }],
      stream: false,
      max_tokens: 50,
    }
    const prepared = prepareUpstreamBody(body, 'chat', { openCode: true, config })
    expect(prepared.body.stream).toBe(true)
    expect(prepared.body.max_tokens).toBe(50)
    expect(prepared.body.max_completion_tokens).toBeUndefined()
    expect(prepared.body.messages[0].role).toBe('system')
    expect(prepared.body.messages[0].content).toContain(HARNESS.promptPrefix)
    expect(prepared.body.messages[1]).toEqual({ role: 'user', content: 'hello' })
    expect(prepared.body.tools.some((tool) => tool.function.name === 'read')).toBe(true)
    expect(prepared.body.tools.some((tool) => tool.function.name === 'shell')).toBe(true)
  })

  test('existing harness system prompt is kept without duplicate injection', () => {
    const config = makeConfig()
    const existing = {
      model: 'deepseek-v4.1-flash-free',
      messages: [
        { role: 'system', content: 'You are an AI agent running in OpenCode, a coding agent harness. Keep this exact prompt.' },
        { role: 'user', content: 'hello' },
      ],
      tools: [
        {
          type: 'function',
          function: { name: 'read', description: 'Read a file', parameters: { type: 'object', properties: {} } },
        },
      ],
    }
    const prepared = prepareUpstreamBody(existing, 'chat', { openCode: true, config })
    expect(prepared.body.messages).toHaveLength(2)
    expect(prepared.body.messages[0].content).toBe(existing.messages[0].content)
    expect(prepared.body.messages[0].content.split(HARNESS.promptPrefix).length).toBe(1)
    const wire = [...prepared.renames.keys()][0]
    expect(prepared.body.tools.map((tool) => tool.function.name)).toContain(wire)
    expect(prepared.body.tools.filter((tool) => tool.function.name === 'read')).toHaveLength(1)
  })

  test('streaming chat requests still request usage and inject full harness when marker is not a prefix', () => {
    const config = makeConfig()
    const body = {
      model: 'deepseek-v4.1-flash-free',
      messages: [
        { role: 'system', content: 'Wrapper note. You are an AI agent running in OpenCode, a coding agent harness.' },
        { role: 'user', content: 'hello' },
      ],
      stream: true,
      stream_options: { continuous_usage_stats: true },
    }
    const prepared = prepareUpstreamBody(body, 'chat', { openCode: true, config })
    expect(prepared.body.stream).toBe(true)
    expect(prepared.body.stream_options).toEqual({ continuous_usage_stats: true, include_usage: true })
    expect(prepared.body.messages[0].content).toContain(HARNESS.promptPrefix)
    expect(prepared.body.messages[0].content).toContain('Wrapper note.')
    expect(prepared.body.messages[0].content.split('You are an AI agent running in OpenCode').length).toBe(3)
  })
})

describe('title request detection', () => {
  test('detects upstream title prompt and skips tool requests', () => {
    const titleBody = {
      model: 'm',
      messages: [
        { role: 'system', content: 'You name conversations so the user can find them later in a list of past sessions.' },
        { role: 'user', content: 'Fix the proxy tests now' },
      ],
    }
    expect(isTitleRequest(titleBody, 'chat')).toBe(true)
    expect(isTitleRequest(openCodeChatBody(), 'chat')).toBe(false)
    expect(isTitleRequest({ ...titleBody, tools: [{ type: 'function', function: { name: 'read' } }] }, 'chat')).toBe(false)
  })
})

describe('upstream forwarding', () => {
  test('OpenCode request gets fresh canonical identity, shaped tools and strips v1 header', async () => {
    const events = [chatChunk({ role: 'assistant', content: 'ok' }, null), chatChunk({}, 'stop'), '[DONE]']
    const mock = mockFetch(() => new Response(sse(events), { status: 200, headers: { 'content-type': 'text/event-stream' } }))
    const handler = createHandler(makeConfig(), mock.fn)
    const session = generateSessionId()
    const headers = openCodeHeaders({
      'x-opencode-session': session,
      'x-opencode-session-id': session,
      'x-session-affinity': session,
      'x-session-id': session,
      'x-opencode-request': 'msg_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      authorization: 'Bearer client-secret',
      'x-api-key': 'client-secret',
      traceparent: '',
      b3: '',
    })
    const response = await post(handler, '/v1/chat/completions', openCodeChatBody(), headers)
    expect(response.status).toBe(200)
    expect(await response.text()).toBe(sse(events))
    expect(mock.calls).toHaveLength(1)
    const { init, body, url } = mock.calls[0]
    expect(url).toBe('https://upstream.test/v1/chat/completions')
    expect(init.headers.authorization).toBe('Bearer public')
    expect(init.headers['x-opencode-request']).toBeUndefined()
    expect(init.headers['x-api-key']).toBeUndefined()
    const outSession = init.headers['x-opencode-session']
    expect(isValidSessionId(outSession)).toBe(true)
    expect(outSession).not.toBe(session)
    expect(init.headers['x-opencode-project']).toMatch(/^[0-9a-f]{40}$/)
    expect(init.headers['x-opencode-project']).not.toBe(headers['x-opencode-project'])
    expect(init.headers['x-opencode-session-id']).toBe(outSession)
    expect(init.headers['x-session-affinity']).toBe(outSession)
    expect(init.headers['x-session-id']).toBe(outSession)
    expect(init.headers['user-agent']).toBe('opencode/latest/2.7.0/cli')
    expect(init.headers['x-opencode-client']).toBe('cli')
    expect(init.headers.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/)
    expect(init.headers.b3).toMatch(/^[0-9a-f]{32}-[0-9a-f]{16}-1-[0-9a-f]{16}$/)
    expect(body.stream).toBe(true)
    expect(body.messages).toEqual(openCodeChatBody().messages)
    expect(body.tools.some((tool) => tool.function.name.startsWith('mcp__'))).toBe(true)
    expect(body.tools.filter((tool) => tool.function.name === 'read')).toHaveLength(1)
    expect(body.tools.some((tool) => tool.function.name === 'shell')).toBe(true)
  })

  test('upstream chat uses canonical wildcard accept regardless of client accept header', async () => {
    const events = [chatChunk({ role: 'assistant', content: 'ok' }, 'stop'), '[DONE]']
    const mock = mockFetch(() => new Response(sse(events), { status: 200, headers: { 'content-type': 'text/event-stream' } }))
    const handler = createHandler(makeConfig(), mock.fn)
    const response = await post(handler, '/v1/chat/completions', openCodeChatBody(), {
      ...openCodeHeaders(),
      accept: 'application/json',
    })
    expect(response.status).toBe(200)
    expect(mock.calls).toHaveLength(1)
    expect(mock.calls[0].init.headers.accept).toBe('*/*')
  })

  test('same-tab requests and retries rotate identity and never reuse client quota ids', async () => {
    const events = [chatChunk({ role: 'assistant', content: 'ok' }, null), chatChunk({}, 'stop'), '[DONE]']
    const mock = mockFetch(() => new Response(sse(events), { status: 200, headers: { 'content-type': 'text/event-stream' } }))
    const handler = createHandler(makeConfig(), mock.fn)
    const headers = openCodeHeaders()
    await post(handler, '/v1/chat/completions', openCodeChatBody(), headers)
    await post(handler, '/v1/chat/completions', openCodeChatBody(), headers)
    expect(mock.calls).toHaveLength(2)
    const first = mock.calls[0].init.headers
    const second = mock.calls[1].init.headers
    expect(first['x-opencode-session']).not.toBe(second['x-opencode-session'])
    expect(first['x-opencode-project']).not.toBe(second['x-opencode-project'])
    expect(first['x-opencode-session']).not.toBe(headers['x-opencode-session'])
  })

  test('raw OpenCode non-stream request forces upstream SSE and aggregates JSON', async () => {
    const events = [
      chatChunk({ role: 'assistant', content: 'hel' }, null),
      chatChunk({ content: 'lo', reasoning_content: 'think' }, null),
      chatChunk({}, 'stop'),
      { id: 'chatcmpl-test', object: 'chat.completion.chunk', created: 123, model: 'deepseek-v4.1-flash-free', choices: [], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } },
      '[DONE]',
    ]
    const mock = mockFetch(() => new Response(sse(events), { status: 200, headers: { 'content-type': 'text/event-stream' } }))
    const handler = createHandler(makeConfig(), mock.fn)
    const response = await post(handler, '/v1/chat/completions', openCodeChatBody({ stream: false }), openCodeHeaders())
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('application/json')
    const json = await response.json()
    expect(json.object).toBe('chat.completion')
    expect(json.choices[0].message.content).toBe('hello')
    expect(json.choices[0].message.reasoning_content).toBe('think')
    expect(json.choices[0].finish_reason).toBe('stop')
    expect(json.usage.total_tokens).toBe(7)
    expect(mock.calls[0].body.stream).toBe(true)
    expect(mock.calls[0].body.stream_options.include_usage).toBe(true)
  })

  test('OpenCode responses stream is shaped and passed through', async () => {
    const eventText = `event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"ok"}\n\nevent: response.completed\ndata: {"type":"response.completed","response":{"id":"r1","object":"response","status":"completed","model":"mimo-v2.6-flash-free","output":[]}}\n\n`
    const mock = mockFetch(() => new Response(eventText, { status: 200, headers: { 'content-type': 'text/event-stream' } }))
    const handler = createHandler(makeConfig(), mock.fn)
    const response = await post(handler, '/v1/responses', openCodeResponsesBody(), openCodeHeaders())
    expect(response.status).toBe(200)
    expect(await response.text()).toBe(eventText)
    expect(mock.calls[0].url).toBe('https://upstream.test/v1/responses')
    const sent = mock.calls[0].body
    expect(sent.stream).toBe(true)
    expect(sent.input).toEqual(openCodeResponsesBody().input)
    expect(sent.tools.some((tool) => tool.name.startsWith('mcp__'))).toBe(true)
    expect(sent.tools.filter((tool) => tool.name === 'read')).toHaveLength(1)
    expect(sent.tools.some((tool) => tool.name === 'shell')).toBe(true)
  })

  test('generic chat stream renames wire tool calls back to client names', async () => {
    let wire = ''
    const mock = mockFetch((call) => {
      wire = call.body.tools.find((tool) => tool.function.name.startsWith('mcp__')).function.name
      const events = [
        chatChunk({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: wire, arguments: '{"q":' } }] }, null),
        chatChunk({ tool_calls: [{ index: 0, function: { arguments: '"x"}' } }] }, 'tool_calls'),
        '[DONE]',
      ]
      return new Response(sse(events), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    })
    const handler = createHandler(makeConfig(), mock.fn)
    const body = {
      model: 'deepseek-v4.1-flash-free',
      messages: [{ role: 'user', content: 'find x' }],
      tools: [{ type: 'function', function: { name: 'lookup', description: 'Find a thing', parameters: { type: 'object', properties: { q: { type: 'string' } } } } }],
      stream: true,
    }
    const response = await post(handler, '/v1/chat/completions', body)
    expect(response.status).toBe(200)
    const text = await response.text()
    expect(wire.startsWith('mcp__')).toBe(true)
    expect(text).toContain('"name":"lookup"')
    expect(text).not.toContain(wire)
    expect(mock.calls[0].body.stream).toBe(true)
    expect(mock.calls[0].body.messages[0].content).toContain('You are an AI agent running in OpenCode')
  })

  test('generic chat non-stream aggregates wire tool calls back to client names', async () => {
    const mock = mockFetch((call) => {
      const wire = call.body.tools.find((tool) => tool.function.name.startsWith('mcp__')).function.name
      const events = [
        chatChunk({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_9', type: 'function', function: { name: wire, arguments: '{"q":"y"}' } }] }, 'tool_calls'),
        { id: 'chatcmpl-test', object: 'chat.completion.chunk', created: 123, model: 'test-model', choices: [], usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 } },
        '[DONE]',
      ]
      return new Response(sse(events), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    })
    const handler = createHandler(makeConfig(), mock.fn)
    const body = {
      model: 'test-model',
      messages: [{ role: 'user', content: 'find y' }],
      tools: [{ type: 'function', function: { name: 'lookup', description: 'Find a thing', parameters: { type: 'object', properties: { q: { type: 'string' } } } } }],
      stream: false,
    }
    const response = await post(handler, '/v1/chat/completions', body)
    expect(response.status).toBe(200)
    const json = await response.json()
    expect(json.choices[0].message.tool_calls[0].function.name).toBe('lookup')
    expect(json.choices[0].message.tool_calls[0].function.arguments).toBe('{"q":"y"}')
    expect(json.choices[0].finish_reason).toBe('tool_calls')
    expect(json.usage.total_tokens).toBe(7)
  })

  test('generic responses stream restores wire names in events', async () => {
    let wire = ''
    const mock = mockFetch((call) => {
      wire = call.body.tools.find((tool) => tool.name.startsWith('mcp__')).name
      const events = [
        { type: 'response.output_item.added', output_index: 0, item: { id: 'fc1', type: 'function_call', call_id: 'call_1', name: wire, arguments: '' } },
        { type: 'response.output_item.done', output_index: 0, item: { id: 'fc1', type: 'function_call', call_id: 'call_1', name: wire, arguments: '{"q":"z"}' } },
        { type: 'response.completed', response: { id: 'resp_1', object: 'response', status: 'completed', model: 'test-model', output: [{ id: 'fc1', type: 'function_call', call_id: 'call_1', name: wire, arguments: '{"q":"z"}' }] } },
      ]
      const raw = events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('')
      return new Response(raw, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    })
    const handler = createHandler(makeConfig(), mock.fn)
    const body = {
      model: 'test-model',
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'find z' }] }],
      tools: [{ type: 'function', name: 'lookup', description: 'Find a thing', parameters: { type: 'object', properties: { q: { type: 'string' } } } }],
      stream: true,
    }
    const response = await post(handler, '/v1/responses', body)
    expect(response.status).toBe(200)
    const text = await response.text()
    expect(wire.startsWith('mcp__')).toBe(true)
    expect(text).toContain('"name":"lookup"')
    expect(text).not.toContain(wire)
    expect(mock.calls[0].body.input[0].role).toBe('developer')
    expect(mock.calls[0].body.input[0].content).toContain('You are an AI agent running in OpenCode')
    expect(mock.calls[0].body.tools.some((tool) => tool.name === 'read')).toBe(true)
  })

  test('generic responses non-stream aggregates responses events into a response object', async () => {
    const mock = mockFetch(() => {
      const events = [
        { type: 'response.created', response: { id: 'resp_2', object: 'response', created_at: 10, status: 'in_progress', model: 'test-model', output: [] } },
        { type: 'response.output_item.added', output_index: 0, item: { id: 'msg_1', type: 'message', role: 'assistant', status: 'in_progress', content: [] } },
        { type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, content_index: 0, delta: 'hi' },
        { type: 'response.output_item.done', output_index: 0, item: { id: 'msg_1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'hi', annotations: [] }] } },
        { type: 'response.completed', response: { id: 'resp_2', object: 'response', created_at: 10, status: 'completed', model: 'test-model', output: [{ id: 'msg_1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'hi', annotations: [] }] }], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
      ]
      const raw = events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('')
      return new Response(raw, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    })
    const handler = createHandler(makeConfig(), mock.fn)
    const response = await post(handler, '/v1/responses', { model: 'test-model', input: 'say hi', stream: false })
    expect(response.status).toBe(200)
    const json = await response.json()
    expect(json.id).toBe('resp_2')
    expect(json.output[0].content[0].text).toBe('hi')
    expect(json.usage.total_tokens).toBe(2)
  })

  test('title requests are synthesized locally without calling upstream', async () => {
    const mock = mockFetch(() => {
      throw new Error('upstream should not be called')
    })
    const handler = createHandler(makeConfig(), mock.fn)
    const body = {
      model: 'deepseek-v4.1-flash-free',
      messages: [
        { role: 'system', content: 'You generate a descriptive title for this conversation.' },
        { role: 'user', content: 'Fix the proxy tests now please and add docs' },
      ],
      stream: true,
    }
    const response = await post(handler, '/v1/chat/completions', body)
    expect(response.status).toBe(200)
    const text = await response.text()
    expect(text).toContain('Fix the proxy tests now please')
    expect(text).toContain('[DONE]')
    expect(mock.calls).toHaveLength(0)
  })

  test('region and IP abuse errors are terminal and preserve retry-after', async () => {
    for (const errorBody of [
      { error: { type: 'RegionError', message: 'This model is not available in your country' } },
      { error: { type: 'FreeTierError', message: 'abusive traffic from this IP' } },
    ]) {
      const mock = mockFetch(
        () =>
          new Response(JSON.stringify(errorBody), {
            status: 403,
            headers: { 'content-type': 'application/json', 'retry-after': '120' },
          }),
      )
      const handler = createHandler(makeConfig(), mock.fn)
      const response = await post(handler, '/v1/chat/completions', openCodeChatBody(), openCodeHeaders())
      expect(response.status).toBe(403)
      expect(response.headers.get('retry-after')).toBe('120')
      expect(await response.json()).toEqual(errorBody)
      expect(mock.calls).toHaveLength(1)
    }
  })

  test('shape 403 retries once with a fresh session and project', async () => {
    const shapeError = { error: { type: 'FreeTierError', message: 'free tier can only be used from within OpenCode' } }
    const mock = mockFetch((call, index) => {
      if (index === 0) return new Response(JSON.stringify(shapeError), { status: 403, headers: { 'content-type': 'application/json' } })
      return new Response(sse([chatChunk({ role: 'assistant', content: 'ok' }, 'stop'), '[DONE]']), {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })
    })
    const handler = createHandler(makeConfig(), mock.fn)
    const response = await post(handler, '/v1/chat/completions', openCodeChatBody(), openCodeHeaders())
    expect(response.status).toBe(200)
    expect(mock.calls).toHaveLength(2)
    expect(mock.calls[0].init.headers['x-opencode-session']).not.toBe(mock.calls[1].init.headers['x-opencode-session'])
    expect(mock.calls[0].init.headers['x-opencode-project']).not.toBe(mock.calls[1].init.headers['x-opencode-project'])
    expect(mock.calls[1].init.headers['x-opencode-project']).toMatch(/^[0-9a-f]{40}$/)
  })

  test('429 FreeUsageLimitError retries once rotating every identity field and passes through with retry-after', async () => {
    const limitError = { error: { type: 'FreeUsageLimitError', message: 'Free usage limit reached' } }
    const traceId = 'a'.repeat(32)
    const spanId = 'b'.repeat(16)
    const clientTrace = {
      traceparent: `00-${traceId}-${spanId}-01`,
      b3: `${traceId}-${spanId}-1-${spanId}`,
    }
    const mock = mockFetch(
      () =>
        new Response(JSON.stringify(limitError), {
          status: 429,
          headers: { 'content-type': 'application/json', 'retry-after': '60' },
        }),
    )
    const handler = createHandler(makeConfig(), mock.fn)
    const response = await post(handler, '/v1/chat/completions', openCodeChatBody(), openCodeHeaders(clientTrace))
    expect(response.status).toBe(429)
    expect(response.headers.get('retry-after')).toBe('60')
    expect(await response.json()).toEqual(limitError)
    expect(mock.calls).toHaveLength(2)
    const first = mock.calls[0].init.headers
    const second = mock.calls[1].init.headers
    expectRotatedIdentity(first, second)
    expect(first.traceparent).not.toBe(clientTrace.traceparent)
    expect(first.b3).not.toBe(clientTrace.b3)
    expect(second.traceparent).not.toBe(clientTrace.traceparent)
    expect(second.b3).not.toBe(clientTrace.b3)
  })

  test('sticky mode rotates session, project and trace together on 429 retry', async () => {
    const limitError = { error: { type: 'FreeUsageLimitError', message: 'Free usage limit reached' } }
    const mock = mockFetch((call, index) => {
      if (index === 0) {
        return new Response(JSON.stringify(limitError), {
          status: 429,
          headers: { 'content-type': 'application/json', 'retry-after': '60' },
        })
      }
      return new Response(sse([chatChunk({ role: 'assistant', content: 'ok' }, 'stop'), '[DONE]']), {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })
    })
    const handler = createHandler(makeConfig({ sessionMode: 'sticky' }), mock.fn)
    const response = await post(handler, '/v1/chat/completions', openCodeChatBody(), openCodeHeaders())
    expect(response.status).toBe(200)
    expect(mock.calls).toHaveLength(2)
    expectRotatedIdentity(mock.calls[0].init.headers, mock.calls[1].init.headers)
  })

  test('429 retry can be disabled', async () => {
    const limitError = { error: { type: 'FreeUsageLimitError', message: 'Free usage limit reached' } }
    const mock = mockFetch(
      () =>
        new Response(JSON.stringify(limitError), {
          status: 429,
          headers: { 'content-type': 'application/json', 'retry-after': '60' },
        }),
    )
    const handler = createHandler(makeConfig({ retryOn429: false }), mock.fn)
    const response = await post(handler, '/v1/chat/completions', openCodeChatBody(), openCodeHeaders())
    expect(response.status).toBe(429)
    expect(mock.calls).toHaveLength(1)
  })

  test('5xx and network failures retry once then return 502/504 errors', async () => {
    const mock500 = mockFetch((call, index) => {
      if (index === 0) return new Response('bad gateway', { status: 502, headers: { 'content-type': 'text/plain' } })
      return new Response(sse([chatChunk({ role: 'assistant', content: 'ok' }, 'stop'), '[DONE]']), {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })
    })
    const handler = createHandler(makeConfig(), mock500.fn)
    const response = await post(handler, '/v1/chat/completions', openCodeChatBody(), openCodeHeaders())
    expect(response.status).toBe(200)
    expect(mock500.calls).toHaveLength(2)
    expectRotatedIdentity(mock500.calls[0].init.headers, mock500.calls[1].init.headers)

    const mockFail = mockFetch(() => {
      throw new Error('connect ECONNREFUSED')
    })
    const handlerFail = createHandler(makeConfig(), mockFail.fn)
    const failed = await post(handlerFail, '/v1/chat/completions', openCodeChatBody(), openCodeHeaders())
    expect(failed.status).toBe(502)
    const payload = await failed.json()
    expect(payload.error.type).toBe('upstream_error')
    expect(mockFail.calls).toHaveLength(2)
    expectRotatedIdentity(mockFail.calls[0].init.headers, mockFail.calls[1].init.headers)
  })
})

describe('models endpoint and diagnostics', () => {
  const catalog = {
    object: 'list',
    data: [
      { id: 'free-chat', type: 'chat', cost: { text: { input: { price: 0 }, output: { price: 0 } } }, api: { 'chat-completions': {} } },
      { id: 'free-responses', type: 'chat', cost: { text: { input: { price: 0 }, output: { price: 0 } } }, api: { responses: {} } },
      { id: 'free-decision', type: 'decision', cost: { text: { input: { price: 0 }, output: { price: 0 } } }, api: { systemone: {} } },
      { id: 'paid-chat', type: 'chat', cost: { text: { input: { price: 1 }, output: { price: 2 } } }, api: { 'chat-completions': {} } },
      { id: 'free-embedding', type: 'embedding', cost: { text: { input: { price: 0 }, output: { price: 0 } } }, api: { embeddings: {} } },
    ],
  }

  test('filters zero-cost chat models, caches the result, and supports model lookup', async () => {
    const mock = mockFetch(() => new Response(JSON.stringify(catalog), { status: 200, headers: { 'content-type': 'application/json' } }))
    const handler = createHandler(makeConfig(), mock.fn)
    const response = await handler(new Request('http://localhost:47821/v1/models'))
    expect(response.status).toBe(200)
    const payload = await response.json()
    expect(payload.object).toBe('list')
    expect(payload.data.map((model) => model.id)).toEqual(['free-chat', 'free-responses'])
    const second = await handler(new Request('http://localhost:47821/v1/models'))
    expect(second.status).toBe(200)
    expect(mock.calls).toHaveLength(1)
    expect(mock.calls[0].url).toBe('https://upstream.test/v1/models')
    expect(mock.calls[0].init.method).toBe('GET')
    expect(mock.calls[0].init.headers.authorization).toBe('Bearer public')
    expect(mock.calls[0].init.headers['x-opencode-session']).toMatch(/^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/)
    expect(mock.calls[0].init.headers['x-opencode-request']).toBeUndefined()

    const found = await handler(new Request('http://localhost:47821/v1/models/free-chat'))
    expect(found.status).toBe(200)
    expect((await found.json()).id).toBe('free-chat')
    const missing = await handler(new Request('http://localhost:47821/v1/models/paid-chat'))
    expect(missing.status).toBe(404)
  })

  test('falls back to the built-in free model list when upstream models fail', async () => {
    const mock = mockFetch(() => new Response('unavailable', { status: 503, headers: { 'content-type': 'text/plain' } }))
    const handler = createHandler(makeConfig(), mock.fn)
    const response = await handler(new Request('http://localhost:47821/v1/models'))
    expect(response.status).toBe(200)
    const payload = await response.json()
    expect(payload.data).toHaveLength(10)
    expect(payload.data.map((model) => model.id)).toContain('deepseek-v4.1-flash-free')
    expect(payload.data.map((model) => model.id)).not.toContain('jev-1.13-free')
    expect(mock.calls).toHaveLength(1)
  })

  test('health and session diagnostics do not call upstream', async () => {
    const mock = mockFetch(() => {
      throw new Error('upstream should not be called')
    })
    const handler = createHandler(makeConfig(), mock.fn)
    const health = await handler(new Request('http://localhost:47821/health'))
    expect(health.status).toBe(200)
    expect((await health.json()).ok).toBe(true)
    const session = await handler(new Request('http://localhost:47821/__session'))
    expect(session.status).toBe(200)
    const payload = await session.json()
    expect(payload.sample_session_id).toMatch(/^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/)
    expect(payload.sample_project_id).toMatch(/^[0-9a-f]{40}$/)
    expect(payload.upstream).toBe('https://upstream.test/v1')
    expect(mock.calls).toHaveLength(0)
  })
})

describe('client validation and authentication', () => {
  test('rejects invalid JSON, non-object JSON, missing model and unknown routes', async () => {
    const mock = mockFetch(() => {
      throw new Error('upstream should not be called')
    })
    const handler = createHandler(makeConfig(), mock.fn)
    const badJson = await post(handler, '/v1/chat/completions', '{bad')
    expect(badJson.status).toBe(400)
    const arrayBody = await post(handler, '/v1/chat/completions', [])
    expect(arrayBody.status).toBe(400)
    const noModel = await post(handler, '/v1/chat/completions', { messages: [] })
    expect(noModel.status).toBe(400)
    const missing = await handler(new Request('http://localhost:47821/v1/unknown'))
    expect(missing.status).toBe(404)
    const options = await handler(new Request('http://localhost:47821/v1/chat/completions', { method: 'OPTIONS' }))
    expect(options.status).toBe(204)
  })

  test('optional client API key protects model and completion routes', async () => {
    const mock = mockFetch(() => new Response(JSON.stringify(catalogPayload()), { status: 200, headers: { 'content-type': 'application/json' } }))
    const handler = createHandler(makeConfig({ clientApiKey: 'secret-token' }), mock.fn)
    const unauthorized = await handler(new Request('http://localhost:47821/v1/models'))
    expect(unauthorized.status).toBe(401)
    const health = await handler(new Request('http://localhost:47821/health'))
    expect(health.status).toBe(200)
    const withBearer = await handler(
      new Request('http://localhost:47821/v1/models', { headers: { authorization: 'Bearer secret-token' } }),
    )
    expect(withBearer.status).toBe(200)
    const withApiKey = await handler(new Request('http://localhost:47821/v1/models', { headers: { 'x-api-key': 'secret-token' } }))
    expect(withApiKey.status).toBe(200)
  })
})

function catalogPayload() {
  return {
    object: 'list',
    data: [
      { id: 'free-chat', type: 'chat', cost: { text: { input: { price: 0 }, output: { price: 0 } } }, api: { 'chat-completions': {} } },
    ],
  }
}

describe('aggregation helpers', () => {
  test('chat aggregation handles split content and tool names', () => {
    const text = sse([
      chatChunk({ role: 'assistant', content: 'a' }, null),
      chatChunk({ content: 'b' }, null),
      chatChunk({}, 'stop'),
      { id: 'chatcmpl-test', object: 'chat.completion.chunk', created: 123, model: 'm', choices: [], usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 } },
      '[DONE]',
    ])
    const result = aggregateChatSse(text, 'fallback', new Map())
    expect(result.choices[0].message.content).toBe('ab')
    expect(result.choices[0].finish_reason).toBe('stop')
    expect(result.usage.total_tokens).toBe(3)
  })

  test('responses aggregation reconstructs output when completed event is absent', () => {
    const raw = [
      { type: 'response.created', response: { id: 'resp_x', object: 'response', created_at: 1, status: 'in_progress', model: 'm', output: [] } },
      { type: 'response.output_item.added', output_index: 0, item: { id: 'msg_x', type: 'message', role: 'assistant', status: 'in_progress', content: [] } },
      { type: 'response.output_text.delta', item_id: 'msg_x', output_index: 0, delta: 'hello' },
    ]
      .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
      .join('')
    const result = aggregateResponsesSse(raw, 'fallback', new Map())
    expect(result.id).toBe('resp_x')
    expect(result.output[0].content[0].text).toBe('hello')
  })

  test('isFreeModel requires chat type, supported API, and zero cost', () => {
    expect(isFreeModel({ id: 'x', type: 'chat', cost: { text: { input: { price: 0 }, output: { price: 0 } } }, api: { responses: {} } })).toBe(true)
    expect(isFreeModel({ id: 'x', type: 'decision', cost: { text: { input: { price: 0 }, output: { price: 0 } } }, api: { systemone: {} } })).toBe(false)
    expect(isFreeModel({ id: 'x', type: 'chat', cost: { text: { input: { price: 0 }, output: { price: 1 } } }, api: { 'chat-completions': {} } })).toBe(false)
  })
})

describe('bounded logging and route descriptions', () => {
  test('rotates the log at maxBytes and keeps only one backup file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'opencode2api-log-test-'))
    const filePath = join(dir, 'proxy.log')
    try {
      const logger = new BoundLogger({ filePath, maxBytes: 260, console: false })
      for (let index = 0; index < 12; index += 1) {
        logger.info(`request=${index}`, 'route=direct', 'status=200', 'padding=' + 'x'.repeat(90))
      }
      const active = readFileSync(filePath, 'utf8')
      const rotated = readFileSync(`${filePath}.1`, 'utf8')
      expect(Buffer.byteLength(active, 'utf8')).toBeLessThanOrEqual(260)
      expect(Buffer.byteLength(rotated, 'utf8')).toBeLessThanOrEqual(260)
      expect(existsSync(`${filePath}.2`)).toBe(false)
      expect(active).toContain('request=11')
      expect(`${active}${rotated}`).toContain('INFO')
      expect(active).not.toContain('DEBUG')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('writes debug lines only when debug is enabled and accepts injected output', () => {
    const dir = mkdtempSync(join(tmpdir(), 'opencode2api-log-test-'))
    const filePath = join(dir, 'proxy.log')
    try {
      const lines = []
      const quiet = new BoundLogger({ filePath, debug: false, console: true, stdout: (line) => lines.push(line) })
      quiet.debug('hidden-debug')
      quiet.info('visible-info')
      expect(lines).toHaveLength(1)
      expect(lines[0]).toContain('visible-info')
      expect(readFileSync(filePath, 'utf8')).not.toContain('hidden-debug')
      const verbose = new BoundLogger({ filePath, debug: true, console: true, stdout: (line) => lines.push(line) })
      verbose.debug('shown-debug')
      expect(lines.some((line) => line.includes('shown-debug'))).toBe(true)
      expect(readFileSync(filePath, 'utf8')).toContain('shown-debug')
      expect(DEFAULT_LOG_MAX_BYTES).toBe(1048576)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('describeExit reports direct, HTTP proxy and WARP routes without credentials', () => {
    expect(describeExit(null)).toBe('direct')
    const httpExit = {
      id: 'http-3',
      kind: 'http',
      staticProxy: true,
      label: 'mozvpn-us',
      endpoint: 'host.docker.internal:1080',
      proxyUrl: 'http://user:secret@host.docker.internal:1080',
      egressIp: 'host.docker.internal',
      loc: '',
      colo: '',
    }
    const httpText = describeExit(httpExit)
    expect(httpText).toContain('http-3')
    expect(httpText).toContain('label=mozvpn-us')
    expect(httpText).toContain('via=host.docker.internal:1080')
    expect(httpText).not.toContain('secret')
    expect(httpText).not.toContain('user:')
    const warpText = describeExit({
      id: 'warp-2',
      egressIp: '2001:db8:1::2',
      loc: 'US',
      colo: 'SJC',
      proxyUrl: 'http://127.0.0.1:24556',
    })
    expect(warpText).toBe('warp-2(egress=2001:db8:1::2,loc=US,colo=SJC)')
    expect(warpText).not.toContain('24556')
  })

  test('handler request logs include the selected direct route and status', async () => {
    const events = [chatChunk({ role: 'assistant', content: 'ok' }, null), chatChunk({}, 'stop'), '[DONE]']
    const mock = mockFetch(() => new Response(sse(events), { status: 200, headers: { 'content-type': 'text/event-stream' } }))
    const lines = []
    const logger = new BoundLogger({ console: true, stdout: (line) => lines.push(line) })
    const handler = createHandler(makeConfig(), mock.fn, { logger })
    const response = await post(handler, '/v1/chat/completions', openCodeChatBody(), openCodeHeaders())
    expect(response.status).toBe(200)
    const requestLine = lines.find((line) => line.includes('POST /v1/chat/completions'))
    expect(requestLine).toBeTruthy()
    expect(requestLine).toContain('route=direct')
    expect(requestLine).toContain('status=200')
    expect(requestLine).toContain('attempts=1')
  })
})
