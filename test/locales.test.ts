import { describe, expect, it } from 'vitest'
import { en, zh } from '../src/client/locales.ts'

/**
 * §4-5 的落地兜底：宿主的 `ctx.locale.register` 要求字典带索引签名，无法单纯靠接口
 * `keyof` 拦住 `t('拼错键')`（索引签名会把 keyof 拓宽成 string）。这里用运行时一致性
 * 用例保证：① zh/en 键集合完全一致（新增文案不会只在一边）；② 没有空文案。
 */
describe('locales zh/en', () => {
  it('zh 与 en 的键集合完全一致', () => {
    const zhKeys = Object.keys(zh).sort()
    const enKeys = Object.keys(en).sort()
    expect(enKeys).toEqual(zhKeys)
  })

  it('所有文案都是非空字符串', () => {
    for (const [key, value] of Object.entries(zh)) {
      expect(typeof value === 'string' && value.length > 0, `zh.${key} 为空或非字符串`).toBe(true)
    }
    for (const [key, value] of Object.entries(en)) {
      expect(typeof value === 'string' && value.length > 0, `en.${key} 为空或非字符串`).toBe(true)
    }
  })
})
