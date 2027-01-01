import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { OfficeAceConcurrencyLimiter } from '../src/officeace/concurrency.ts'

describe('officeace all-account upstream rate limit countdown', () => {
  it('returns the nearest recovery only when every enabled account is cooling for an upstream rate limit', () => {
    let now = 1_000_000
    const limiter = new OfficeAceConcurrencyLimiter({ now: () => now })
    limiter.noteUpstreamCap('a', 10_000, 'rpm')
    limiter.noteUpstreamCap('b', 20_000, 'rate')
    expect(limiter.rateLimitRetryAt(['a', 'b'])).toBe(1_010_000)

    // 有一个账号可用，就不是「全账号限流」。
    expect(limiter.rateLimitRetryAt(['a', 'b', 'c'])).toBeUndefined()

    // 本地并发上限冷却不算上游限流。
    limiter.noteUpstreamCap('b', 20_000, 'concurrency')
    expect(limiter.rateLimitRetryAt(['a', 'b'])).toBeUndefined()

    // 到期后不再提示。
    now += 10_001
    expect(limiter.rateLimitRetryAt(['a', 'b'])).toBeUndefined()
    expect(limiter.rateLimitRetryAt([])).toBeUndefined()
  })

  it('shows the officeace composer countdown while the active provider is rate limited', async () => {
    const { pickComposerHint } = await import('../src/client/CodeArtsComposerHint.tsx')
    const live = await import('../src/client/live-store.ts')
    const asks: { key: string; params?: Record<string, string | number> }[] = []
    const t = (key: string, params?: Record<string, string | number>): string => {
      asks.push({ key, params })
      return key
    }
    vi.stubGlobal('window', {
      setInterval: () => 1,
      clearInterval: () => {},
      setTimeout: () => 1,
      clearTimeout: () => {},
    })
    vi.stubGlobal('fetch', (async (input: unknown) => {
      const url = String(input)
      if (url === '/api/officeace/status') return Response.json({ status: 'signed-in', rateLimitRetryAt: Date.now() + 5_000 })
      if (url === '/api/officeace/concurrency') return Response.json({ waiting: 0 })
      return new Response('', { status: 404 })
    }) as typeof fetch)
    const stop = live.startLive()
    try {
      live.setOfficeAceLiveActive(true)
      await new Promise(resolve => setTimeout(resolve, 30))
      expect(pickComposerHint(t)).toBe('oaPlaceholderCooling')
      expect(asks.at(-1)).toMatchObject({ key: 'oaPlaceholderCooling' })
      expect(asks.at(-1)?.params?.seconds).toBeGreaterThan(0)
      live.setOfficeAceLiveActive(false)
      expect(pickComposerHint(t)).toBeNull()
    } finally {
      stop()
      vi.unstubAllGlobals()
    }
  })

  it('reloads the officeace usage ledger on a 15s timer and stops on release', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oa-usage-timer-'))
    const prevHome = process.env.DSH_HOME
    process.env.DSH_HOME = dir
    vi.useFakeTimers()
    let spy: ReturnType<typeof vi.spyOn> | undefined
    let flushSpy: ReturnType<typeof vi.spyOn> | undefined
    try {
      const { officeAceUsageTracker } = await import('../src/officeace/usage.ts')
      const { registerOfficeAce, OFFICEACE_USAGE_RELOAD_INTERVAL_MS } = await import('../src/officeace/register.ts')
      const tracker = officeAceUsageTracker()
      spy = vi.spyOn(tracker, 'reloadFromDiskMerging').mockResolvedValue(undefined)
      flushSpy = vi.spyOn(tracker, 'flush').mockResolvedValue(undefined)
      const handle = await registerOfficeAce({
        llm: { registerAdapter: () => () => {}, registerConfigurableProviders: () => () => {} },
        logger: { warn: () => {}, error: () => {} },
        effect: () => {},
        get: () => undefined,
      }, { settingsNs: {}, accountProvider: () => undefined, exposeProvider: false })
      expect(OFFICEACE_USAGE_RELOAD_INTERVAL_MS).toBe(15_000)
      await vi.advanceTimersByTimeAsync(15_000)
      expect(spy).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(15_000)
      expect(spy).toHaveBeenCalledTimes(2)
      handle.release()
      await vi.advanceTimersByTimeAsync(0)
      expect(flushSpy).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(30_000)
      expect(spy).toHaveBeenCalledTimes(2)
    } finally {
      spy?.mockRestore()
      flushSpy?.mockRestore()
      vi.useRealTimers()
      if (prevHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevHome
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
