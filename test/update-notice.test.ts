import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CODEARTS_VERSION } from '../src/version.ts'

describe('in-plugin release update notice', () => {
  let storage: Map<string, string>
  beforeEach(() => {
    storage = new Map()
    vi.resetModules()
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, value) },
    })
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('shows first, expands in place, and remembers dismissal by current version', async () => {
    const notice = await import('../src/client/UpdateNotice.tsx')
    expect(notice.updateNoticeSnapshot()).toEqual({ version: CODEARTS_VERSION, dismissed: false, open: false })
    expect(CODEARTS_VERSION).toBe('1.7.0')

    notice.openUpdateNotice()
    expect(notice.updateNoticeSnapshot().open).toBe(true)
    notice.closeUpdateNotice()
    expect(notice.updateNoticeSnapshot()).toMatchObject({ dismissed: false, open: false })

    notice.dismissUpdateNotice()
    expect(notice.updateNoticeSnapshot()).toMatchObject({ dismissed: true, open: false })
    expect(storage.get(notice.UPDATE_NOTICE_STORAGE_KEY)).toBe(CODEARTS_VERSION)

    // 常驻「更新说明」入口仍可重看全文，不再重新出现一次性提示。
    notice.openUpdateNotice()
    expect(notice.updateNoticeSnapshot()).toMatchObject({ dismissed: true, open: true })
    notice.closeUpdateNotice()
    expect(notice.updateNoticeSnapshot()).toMatchObject({ dismissed: true, open: false })
  })

  it('starts dismissed only when the stored version equals this build', async () => {
    const { UPDATE_NOTICE_STORAGE_KEY } = await import('../src/client/UpdateNotice.tsx')
    storage.set(UPDATE_NOTICE_STORAGE_KEY, CODEARTS_VERSION)
    vi.resetModules()
    const current = await import('../src/client/UpdateNotice.tsx')
    expect(current.updateNoticeSnapshot()).toMatchObject({ dismissed: true, open: false })

    storage.set(UPDATE_NOTICE_STORAGE_KEY, '1.6.0')
    vi.resetModules()
    const upgraded = await import('../src/client/UpdateNotice.tsx')
    expect(upgraded.updateNoticeSnapshot()).toMatchObject({ dismissed: false, open: false })
  })
})