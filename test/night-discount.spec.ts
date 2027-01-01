import { describe, expect, it } from 'vitest'
import { ModelChoiceMeta } from '../src/client/CodeArtsPluginCard.tsx'
import { NightDiscountBadge, localizedNightDiscountNote } from '../src/client/CardShared.tsx'
import { hasOffPeakDiscount, nightDiscountNoticeOf } from '../src/upstream.ts'
import { selectionOf } from '../src/web-status.ts'

const rec = (credits: unknown): Record<string, unknown> => ({ credit: credits })

describe('hasOffPeakDiscount', () => {
  it('is true when another time slot is strictly cheaper than default', () => {
    expect(hasOffPeakDiscount(rec([
      { time_slot_id: 'default', ratio_display: '0.18x' },
      { time_slot_id: 'off_peak', ratio_display: '0.09x' },
    ]))).toBe(true)
  })

  it('finds default even when credit entries are out of order', () => {
    expect(hasOffPeakDiscount(rec([
      { time_slot_id: 'off_peak', ratio_display: '0.18x' },
      { time_slot_id: 'weekend', ratio_display: '0.20x' },
      { time_slot_id: 'default', ratio_display: '0.20x' },
    ]))).toBe(true)
  })

  it('uses the existing unnamed-slot then first-slot contract when default is missing', () => {
    expect(hasOffPeakDiscount(rec([
      { time_slot_id: 'off_peak', ratio_display: '0.20x' },
      { ratio_display: '0.30x' },
      { time_slot_id: 'weekend', ratio_display: '0.10x' },
    ]))).toBe(true)
    expect(hasOffPeakDiscount(rec([
      { ratio_display: '0.20x' },
      { time_slot_id: 'off_peak', ratio_display: '0.10x' },
    ]))).toBe(true)
    expect(hasOffPeakDiscount(rec([
      { time_slot_id: 'off_peak', ratio_display: '0.20x' },
      { ratio_display: '0.10x' },
      { time_slot_id: 'weekend', ratio_display: '0.15x' },
    ]))).toBe(false)
  })

  it('is false when no other slot is strictly lower', () => {
    expect(hasOffPeakDiscount(rec([
      { time_slot_id: 'default', ratio_display: '0.18x' },
    ]))).toBe(false)
    expect(hasOffPeakDiscount(rec([
      { time_slot_id: 'default', ratio_display: '0.18x' },
      { time_slot_id: 'off_peak', ratio_display: '0.18x' },
      { time_slot_id: 'weekend', ratio_display: '0.20x' },
    ]))).toBe(false)
  })

  it('is false for missing or malformed credit', () => {
    expect(hasOffPeakDiscount({})).toBe(false)
    expect(hasOffPeakDiscount(rec('nope'))).toBe(false)
    expect(hasOffPeakDiscount(rec([{ time_slot_id: 'default', ratio_display: 'oops' }]))).toBe(false)
  })

  it('extracts the upstream peak/off-peak time notice in both languages', () => {
    expect(nightDiscountNoticeOf({
      time_slots: {
        off_peak: {
          notice: {
            zh_cn: '错峰时段折扣优惠（每晚21:00-次日7:59）',
            en_us: 'Off-peak period discount (21:00 to 07:59 next day)',
          },
        },
      },
    })).toEqual({
      zh: '错峰时段折扣优惠（每晚21:00-次日7:59）',
      en: 'Off-peak period discount (21:00 to 07:59 next day)',
    })
    expect(nightDiscountNoticeOf({ time_slots: {} })).toBeUndefined()
  })
})

describe('model discount rendering', () => {
  const t = (key: string, params?: Record<string, string | number>): string => {
    if (key === 'modelInvoked') return `已用 ${params?.n ?? 0} 次`
    if (key === 'modelOffPeakDiscount') return '存在分时段优惠（不代表当前生效）'
    return '识图'
  }
  const render = (choice: Parameters<typeof ModelChoiceMeta>[0]['choice']): string =>
    JSON.stringify(ModelChoiceMeta({ choice, t }))

  it('puts the small green leaf beside the unchanged default ratio', () => {
    const markup = render({ ratio: 'x0.18', nightDiscount: true })
    // 码道与果办共用 CardShared.NightDiscountBadge；浅渲染这里只看到组件引用，叶标本身单独断言。
    expect(JSON.stringify(NightDiscountBadge({ label: '存在分时段优惠（不代表当前生效）', hasText: true })))
      .toContain('rgb(92,179,0)')
    expect(markup).toContain('存在分时段优惠（不代表当前生效）')
    expect(markup).toContain('x0.18')
    expect(markup.indexOf('存在分时段优惠')).toBeLessThan(markup.indexOf('x0.18'))
  })

  it('does not add a second discount mark to a welfare x0.00 row', () => {
    const markup = render({ benefit: true, ratio: 'x0.00', nightDiscount: true })
    expect(markup).toContain('x0.00')
    expect(markup).not.toContain('存在分时段优惠')
  })

  it('renders the flag carried through the selection contract', () => {
    const selection = selectionOf([
      { id: 'GLM-5.2', name: 'GLM-5.2 · x0.18', ratio: 'x0.18', nightDiscount: true },
    ], undefined, true)
    expect(render(selection.choices[0]!)).toContain('存在分时段优惠')
  })

  it('uses the upstream peak/off-peak time range as the leaf tooltip when available', () => {
    const note = {
      zh: '闲时积分5折：每日0-9点、12-14点、18-24点，周末及法定节假日全天（0.18x→0.09x）',
      en: 'Off-peak 50% discount: 00:00-09:00 / 12:00-14:00 / 18:00-24:00 daily, plus weekends and public holidays.',
    }
    const markup = render({ ratio: 'x0.18', nightDiscount: true, nightDiscountNote: note })
    expect(markup).toContain('闲时积分5折')
    expect(markup).toContain('0-9点')
    const tZh = (key: string): string => key === 'modelOffPeakDiscount' ? '存在分时段优惠（不代表当前生效）' : key
    const tEn = (key: string): string => key === 'modelOffPeakDiscount' ? 'Off-peak discount available (not necessarily active now)' : key
    expect(localizedNightDiscountNote(note, tZh)).toContain('每日0-9点')
    expect(localizedNightDiscountNote(note, tEn)).toContain('00:00-09:00')
  })
})
