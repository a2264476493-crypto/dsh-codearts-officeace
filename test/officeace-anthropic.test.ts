import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Api, Model } from '@earendil-works/pi-ai'
import { normalizeContext } from '@earendil-works/pi-ai'
import { anthropicMessagesApi } from '@earendil-works/pi-ai/api/anthropic-messages.lazy'
import type { OfficeAceAccount } from '../src/officeace/protocol.ts'
import { createOfficeAceShim } from '../src/officeace/shim.ts'
import { writeOfficeAceAccount } from '../src/officeace/store.ts'
import { officeAceUsageSnapshot } from '../src/officeace/usage.ts'

function account(uid = 'acc-anthropic'): OfficeAceAccount {
  return {
    uid,
    userName: `user-${uid}`,
    access: `ak-${uid}`,
    secret: `sk-${uid}`,
    securityToken: `st-${uid}`,
    projectId: 'proj-1',
    expires: Date.now() + 24 * 3_600_000,
    refresh: `refresh-${uid}`,
    refreshExpiresAt: Date.now() + 7 * 24 * 3_600_000,
    appKey: `appkey-${uid}`,
    appSecret: `appsecret-${uid}`,
    baseUrl: `https://gw-${uid}.example.com/v2`,
    enabled: true,
  }
}

describe('officeace Anthropic Messages compatibility', () => {
  let dir = ''
  let prevHome: string | undefined
  let realFetch: typeof fetch
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'oa-anthropic-'))
    prevHome = process.env.DSH_HOME
    process.env.DSH_HOME = dir
    realFetch = globalThis.fetch
    writeOfficeAceAccount(account())
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    rmSync(dir, { recursive: true, force: true })
  })

  it('converts non-streaming Anthropic requests/responses and accounts usage', async () => {
    const seen: Record<string, unknown>[] = []
    vi.stubGlobal('fetch', (async (input: unknown, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url
      if (url.startsWith('http://127.0.0.1:')) return realFetch(input as never, init)
      seen.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      return new Response(JSON.stringify({
        id: 'chatcmpl-oa-1',
        model: 'glm-5.2',
        choices: [{ message: { role: 'assistant', content: '你好，果办' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 11, completion_tokens: 4, total_tokens: 15 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }) as typeof fetch)

    const shim = createOfficeAceShim({
      getAccount: () => account(),
      models: () => [{ id: 'glm-5.2', supportsImages: false }, { id: 'glm-5.3-flash', supportsImages: true }],
      logger: { warn: () => {} },
    })
    try {
      await shim.ready
      const res = await realFetch(`${shim.baseUrl()}/anthropic/v1/messages`, {
        method: 'POST',
        headers: { 'x-api-key': shim.token(), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'glm-5.2',
          max_tokens: 64,
          messages: [{ role: 'user', content: '你好' }],
          stream: false,
        }),
      })
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toContain('application/json')
      const body = await res.json() as { type: string; role: string; content: { type: string; text?: string }[]; usage: { input_tokens: number; output_tokens: number } }
      expect(body).toMatchObject({ type: 'message', role: 'assistant' })
      expect(body.content).toEqual([{ type: 'text', text: '你好，果办' }])
      expect(body.usage).toMatchObject({ input_tokens: 11, output_tokens: 4 })
      expect(seen).toHaveLength(1)
      expect(seen[0]?.model).toBe('glm-5.2')
      expect((seen[0]?.messages as { role: string }[])[0]?.role).toBe('user')
      const usage = await officeAceUsageSnapshot()
      expect(usage.today).toMatchObject({ requests: 1, promptTokens: 11, completionTokens: 4, totalTokens: 15 })
    } finally {
      await shim.close()
    }
  })

  it('streams converted Anthropic SSE events', async () => {
    vi.stubGlobal('fetch', (async (input: unknown, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url
      if (url.startsWith('http://127.0.0.1:')) return realFetch(input as never, init)
      const sse = [
        'data: {"id":"c1","model":"glm-5.2","choices":[{"delta":{"role":"assistant"},"finish_reason":null}]}\n\n',
        'data: {"id":"c1","choices":[{"delta":{"content":"你"},"finish_reason":null}]}\n\n',
        'data: {"id":"c1","choices":[{"delta":{"content":"好"},"finish_reason":"stop"}],"usage":{"prompt_tokens":8,"completion_tokens":2,"total_tokens":10}}\n\n',
        'data: [DONE]\n\n',
      ].join('')
      return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
    }) as typeof fetch)

    const shim = createOfficeAceShim({ getAccount: () => account(), logger: { warn: () => {} } })
    try {
      await shim.ready
      const res = await realFetch(`${shim.baseUrl()}/anthropic/v1/messages`, {
        method: 'POST',
        headers: { 'x-api-key': shim.token(), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'glm-5.2',
          max_tokens: 64,
          messages: [{ role: 'user', content: '你好' }],
          stream: true,
        }),
      })
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toContain('text/event-stream')
      const text = await res.text()
      expect(text).toContain('event: message_start')
      expect(text).toContain('event: content_block_delta')
      expect(text).toContain('"text":"你"')
      expect(text).toContain('"text":"好"')
      expect(text).toContain('event: message_stop')
      expect(text).not.toContain('choices')
      expect(text).not.toContain('[DONE]')
    } finally {
      await shim.close()
    }
  })

  it('turns an upstream JSON response to a stream request into Anthropic SSE and accounts usage once', async () => {
    vi.stubGlobal('fetch', (async (input: unknown, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url
      if (url.startsWith('http://127.0.0.1:')) return realFetch(input as never, init)
      return new Response(JSON.stringify({
        id: 'chatcmpl-oa-json',
        model: 'glm-5.2',
        choices: [{ message: { role: 'assistant', content: '来自JSON' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }) as typeof fetch)
    const shim = createOfficeAceShim({ getAccount: () => account(), logger: { warn: () => {} } })
    try {
      await shim.ready
      const res = await realFetch(`${shim.baseUrl()}/anthropic/v1/messages`, {
        method: 'POST',
        headers: { 'x-api-key': shim.token(), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'glm-5.2',
          max_tokens: 64,
          messages: [{ role: 'user', content: '你好' }],
          stream: true,
        }),
      })
      expect(res.status).toBe(200)
      const text = await res.text()
      expect(text).toContain('"text":"来自JSON"')
      expect(text).toContain('event: message_stop')
      const usage = await officeAceUsageSnapshot()
      expect(usage.today).toMatchObject({ requests: 1, promptTokens: 7, completionTokens: 3, totalTokens: 10 })
    } finally {
      await shim.close()
    }
  })

  it('emits an Anthropic error event when the upstream stream breaks mid-response', async () => {
    vi.stubGlobal('fetch', (async (input: unknown, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url
      if (url.startsWith('http://127.0.0.1:')) return realFetch(input as never, init)
      const enc = new TextEncoder()
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(enc.encode('data: {"id":"c1","choices":[{"delta":{"content":"半截"},"finish_reason":null}]}\n\n'))
          setTimeout(() => controller.error(new Error('socket reset')), 10)
        },
      })
      return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
    }) as typeof fetch)
    const shim = createOfficeAceShim({ getAccount: () => account(), logger: { warn: () => {} } })
    try {
      await shim.ready
      const res = await realFetch(`${shim.baseUrl()}/anthropic/v1/messages`, {
        method: 'POST',
        headers: { 'x-api-key': shim.token(), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'glm-5.2',
          max_tokens: 64,
          messages: [{ role: 'user', content: '你好' }],
          stream: true,
        }),
      })
      expect(res.status).toBe(200)
      const text = await res.text()
      expect(text).toContain('半截')
      expect(text).toContain('event: error')
      expect(text).toContain('socket reset')
    } finally {
      await shim.close()
    }
  })

  it('reroutes a current-turn image from a text-only model to the vision model', async () => {
    const seen: Record<string, unknown>[] = []
    vi.stubGlobal('fetch', (async (input: unknown, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url
      if (url.startsWith('http://127.0.0.1:')) return realFetch(input as never, init)
      seen.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      return new Response(JSON.stringify({
        id: 'chatcmpl-oa-v',
        model: 'glm-5.3-flash',
        choices: [{ message: { role: 'assistant', content: '看到了' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 20, completion_tokens: 3, total_tokens: 23 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }) as typeof fetch)

    const shim = createOfficeAceShim({
      getAccount: () => account(),
      models: () => [
        { id: 'glm-5.2', supportsImages: false },
        { id: 'vision-alt', supportsImages: true },
      ],
      anthropicModel: () => 'glm-5.2',
      visionModel: () => 'officeace/vision-alt',
      logger: { warn: () => {} },
    })
    try {
      await shim.ready
      // 未知模型走 configurable anthropicModel 回退，当前轮图片再经 configurable visionModel 回落。
      const res = await realFetch(`${shim.baseUrl()}/anthropic/v1/messages`, {
        method: 'POST',
        headers: { 'x-api-key': shim.token(), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'unknown-model',
          max_tokens: 64,
          stream: false,
          messages: [{
            role: 'user',
            content: [
              { type: 'text', text: '看图' },
              { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } },
            ],
          }],
        }),
      })
      expect(res.status).toBe(200)
      expect(seen).toHaveLength(1)
      expect(seen[0]?.model).toBe('vision-alt')
      expect(JSON.stringify(seen[0]?.messages)).toContain('image_url')
      const body = await res.json() as { content: { type: string; text?: string }[] }
      expect(body.content).toEqual([{ type: 'text', text: '看到了' }])
    } finally {
      await shim.close()
    }
  })

  it('is consumable by the real pi-ai Anthropic client (x-api-key path, SSE events, usage)', async () => {
    vi.stubGlobal('fetch', (async (input: unknown, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url
      if (url.startsWith('http://127.0.0.1:')) return realFetch(input as never, init)
      const sse = [
        'data: {"id":"c1","choices":[{"index":0,"delta":{"role":"assistant"},"finish_reason":null}]}\n\n',
        'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"你好，果办"},"finish_reason":null}]}\n\n',
        'data: {"id":"c1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":9,"completion_tokens":5,"total_tokens":14}}\n\n',
        'data: [DONE]\n\n',
      ].join('')
      return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
    }) as typeof fetch)
    const shim = createOfficeAceShim({
      getAccount: () => account(),
      models: () => [{ id: 'glm-5.2', supportsImages: false }],
      logger: { warn: () => {} },
    })
    try {
      await shim.ready
      const model = {
        id: 'glm-5.2',
        name: 'GLM-5.2',
        api: 'anthropic-messages',
        provider: 'officeace',
        baseUrl: `${shim.baseUrl()}/anthropic`,
        input: ['text'],
        reasoning: false,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 196_608,
        maxTokens: 32_768,
        compat: { forceAdaptiveThinking: true, allowEmptySignature: true },
      } as unknown as Model<Api>
      const stream = anthropicMessagesApi().streamSimple(
        model,
        normalizeContext({ messages: [{ role: 'user', content: 'hi', timestamp: Date.now() }] } as never),
        { apiKey: shim.token(), signal: AbortSignal.timeout(5000) },
      )
      let text = ''
      const types: string[] = []
      let done: { reason?: string; message?: { usage?: { input?: number; output?: number }; stopReason?: string } } | undefined
      for await (const raw of stream as unknown as AsyncIterable<Record<string, unknown>>) {
        types.push(String(raw.type))
        if (raw.type === 'text_delta' && typeof raw.delta === 'string') text += raw.delta
        if (raw.type === 'done') done = raw as never
      }
      expect(text).toBe('你好，果办')
      expect(types).toContain('done')
      expect(done?.reason).toBe('stop')
      expect(done?.message?.usage).toMatchObject({ input: 9, output: 5 })
      expect(done?.message?.stopReason).toBe('stop')
    } finally {
      await shim.close()
    }
  })
})
