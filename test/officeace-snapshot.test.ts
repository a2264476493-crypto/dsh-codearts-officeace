import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { OfficeAceAccount } from '../src/officeace/protocol.ts'
import {
  officeAceModelSnapshotFingerprint,
  officeAceModelSnapshotPath,
  readOfficeAceModelSnapshot,
  readOfficeAceSettings,
  writeOfficeAceSettings,
  writeOfficeAceModelSnapshot,
} from '../src/officeace/store.ts'

function account(uid: string): OfficeAceAccount {
  return {
    uid,
    userName: uid,
    access: `ak-${uid}`,
    secret: `sk-${uid}`,
    securityToken: `st-${uid}`,
    projectId: 'proj',
    expires: Date.now() + 3_600_000,
    refresh: `refresh-${uid}`,
    refreshExpiresAt: Date.now() + 86_400_000,
    appKey: `app-${uid}`,
    appSecret: `secret-${uid}`,
    baseUrl: `https://gw-${uid}.example.com/v2`,
  }
}

describe('officeace model snapshot alignment (24h + account fingerprint + sanitization)', () => {
  let dir = ''
  let prevHome: string | undefined
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'oa-snapshot-'))
    prevHome = process.env.DSH_HOME
    process.env.DSH_HOME = dir
  })
  afterEach(() => {
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    rmSync(dir, { recursive: true, force: true })
  })

  it('fingerprint is order-independent and changes when the account set changes', () => {
    const a = account('uid-a')
    const b = account('uid-b')
    expect(officeAceModelSnapshotFingerprint([a, b])).toBe(officeAceModelSnapshotFingerprint([b, a]))
    expect(officeAceModelSnapshotFingerprint([a, b])).not.toBe(officeAceModelSnapshotFingerprint([a]))
    expect(officeAceModelSnapshotFingerprint([a, b])).toMatch(/^[0-9a-f]{64}$/)
  })

  it('rejects expired snapshots and snapshots from a different account generation', () => {
    const a = account('uid-a')
    const b = account('uid-b')
    const now = Date.now()
    writeOfficeAceModelSnapshot({
      rawList: [{ id: 'glm-5.2', context_length: 196_608 }],
      rates: { 'glm-5.2': 0.7 },
      rules: {},
      savedAt: now,
      fingerprint: officeAceModelSnapshotFingerprint([a]),
    })
    expect(readOfficeAceModelSnapshot(officeAceModelSnapshotFingerprint([a]), now + 24 * 60 * 60 * 1000 - 1)).not.toBeNull()
    expect(readOfficeAceModelSnapshot(officeAceModelSnapshotFingerprint([a]), now + 24 * 60 * 60 * 1000 + 1)).toBeNull()
    expect(readOfficeAceModelSnapshot(officeAceModelSnapshotFingerprint([b]), now)).toBeNull()
    expect(readOfficeAceModelSnapshot(undefined, now)).not.toBeNull()
  })

  it('persists only catalog contract fields and never raw upstream extras', () => {
    const extra = { id: 'glm-5.2', name: 'GLM-5.2', status: 'enable', context_length: 196_608, secret_pointer: 'do-not-persist', credit: [{ ratio_display: '0.7x' }] }
    writeOfficeAceModelSnapshot({
      rawList: [extra as never],
      rates: { 'glm-5.2': 0.7 },
      rules: {},
      savedAt: Date.now(),
      fingerprint: 'fp',
    })
    const disk = readFileSync(officeAceModelSnapshotPath(), 'utf8')
    expect(disk).not.toContain('secret_pointer')
    expect(disk).not.toContain('do-not-persist')
    expect(disk).not.toContain('ratio_display')
    const loaded = readOfficeAceModelSnapshot('fp')
    expect(loaded?.rawList).toEqual([{ id: 'glm-5.2', name: 'GLM-5.2', status: 'enable', context_length: 196_608 }])
  })

  it('accepts optional Anthropic fallback / vision model settings for parity with CodeArts', () => {
    expect(readOfficeAceSettings().anthropicModel).toBeUndefined()
    writeOfficeAceSettings({ anthropicModel: ' glm-5.3-flash ', visionModel: 'glm-5.3-flash' })
    expect(readOfficeAceSettings()).toMatchObject({ anthropicModel: 'glm-5.3-flash', visionModel: 'glm-5.3-flash' })
  })
})
