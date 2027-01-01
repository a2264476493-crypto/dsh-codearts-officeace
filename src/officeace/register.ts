/**
 * 把 OfficeAce provider 注册进宿主：起 shim → 本地快照同步建目录（首轮网络拉取后台跑+自动重试）→
 * 建 adapter → `registerAdapter` + `registerConfigurableProviders`。与码道完全并列、互不影响。
 *
 * 接受一个**窄上下文**（只依赖 llm/logger/effect/get），既便于在真实宿主里调用，
 * 也便于脱离 DSH 的注册验证。
 *
 * @module dsh-codearts/officeace/register
 */

import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import { CodeArtsCatalog } from '../catalog.ts'
import { createOfficeAceAdapter } from './adapter.ts'
import { partitionOfficeAceModels, toCatalogModels } from './catalog.ts'
import { getOfficeAceCreditCache, claimOfficeAceAccount, type OfficeAceCreditCache } from './credits.ts'
import { ensureFresh } from './login.ts'
import { OFFICEACE_DISPLAY_NAME, OFFICEACE_PROVIDER, type OfficeAceAccount } from './protocol.ts'
import {
  hasOfficeAceNightDiscount,
  officeAceEffectiveRate,
  officeAceNightDiscountNote,
  type OfficeAceRateRule,
} from './rates.ts'
import { createOfficeAceShim, type OfficeAceShim } from './shim.ts'
import { DEFAULT_OFFICEACE_MAX_CONCURRENT, OfficeAceConcurrencyLimiter } from './concurrency.ts'
import {
  readOfficeAceAccount,
  readOfficeAceAccounts,
  readOfficeAceAutoclaim,
  readOfficeAceModelsConfig,
  readOfficeAceSettings,
  readOfficeAceUnavailable,
  readOfficeAceModelSnapshot,
  writeOfficeAceModelSnapshot,
  officeAceModelSnapshotFingerprint,
  officeAceAccountId,
  writeOfficeAceAccount,
  forgetOfficeAceUnavailable,
  touchOfficeAceUnavailable,
} from './store.ts'
import { localDateKey, officeAceUsageTracker } from './usage.ts'
import { liveModels, modelTokenRates, type GatewayModel } from './upstream.ts'
import {
  createOfficeAceVisionProbeScheduler,
  loadProbedOfficeAceCapabilities,
  pingOfficeAceModelStatus,
  resolveOfficeAceSupportsImages,
  type OfficeAceVisionProbeScheduler,
} from './vision-probe.ts'
import { setProbedOfficeAceCapabilities } from './model-capabilities.ts'

export interface OfficeAceRegisterContext {
  llm: {
    registerAdapter(providers: string[], adapter: unknown): () => void
    registerConfigurableProviders(
      entries: Array<{
        provider: string
        displayName: string
        settingsNs: unknown
        settingsPath: string[]
        declared: boolean
      }>,
    ): () => void
  }
  emit?(event: string, ...args: unknown[]): void
  logger: { warn(...args: unknown[]): void; error(...args: unknown[]): void }
  effect(fn: () => () => void): void
  get(name: string): unknown
}

export interface RegisterOfficeAceOptions {
  settingsNs: unknown
  /** 测试可注入；默认读本地多账号库。 */
  accountProvider?: () => OfficeAceAccount | undefined
  resolveAttachments?: () => AttachmentStore | undefined
  /** 已启用模型白名单（undefined/空=全部）。 */
  enabledModels?: () => readonly string[] | undefined
  creditsCache?: OfficeAceCreditCache
  /** 首轮/后台模型拉取失败后的重试间隔序列（默认 10s/20s/30s/60s 封顶循环，测试可注入短间隔）。 */
  modelRetryDelaysMs?: readonly number[]
  /** 后台定时刷新模型清单与倍率的间隔（默认 60 分钟，测试可注入短间隔）。 */
  modelRefreshIntervalMs?: number
  /**
   * 注册时是否立刻把 provider 暴露给对话/模型选择器。
   * false 时只建管理态（catalog/shim/credits/timers）与句柄，之后可调用 `handle.exposeProvider()` 补注册。
   * 默认 true（兼容旧行为）。
   */
  exposeProvider?: boolean
}

/** 默认每小时后台拉一次 `/models` 与 `/v1/model-token-rates`（对齐码道「启动 + 每小时」节奏）。 */
export const DEFAULT_OFFICEACE_MODEL_REFRESH_MS = 60 * 60_000
/** 与码道上游 #36 相同的账本合并周期：长驻宿主每 15s 吸收一次其他进程写入。 */
export const OFFICEACE_USAGE_RELOAD_INTERVAL_MS = 15_000

export interface OfficeAceHandle {
  catalog: CodeArtsCatalog
  shim: OfficeAceShim
  concurrencyLimiter: OfficeAceConcurrencyLimiter
  refreshModels: () => Promise<void>
  /** 用当前缓存的上游模型与倍率 + 本地覆盖（窗口/输出上限/倍率开关）立即重建目录，不发网络请求。 */
  refreshLocal: () => void
  /** 官方费率表主模型目录（剔除不可用黑名单，用于设置卡片主模型勾选列表）。 */
  mainCatalog: () => ReturnType<typeof buildOfficeAceCatalog>
  /** 网关额外型号候选目录（不剔除黑名单，由路由标可用状态展示；倍率同样官方优先、自定义兜底）。 */
  extraCatalog: () => ReturnType<typeof buildOfficeAceCatalog>
  rates: () => Readonly<Record<string, number>>
  /** 所有启用账号都在上游限流冷却时的最近恢复时刻（epoch ms）。 */
  rateLimitRetryAt: () => number | undefined
  creditsCache: OfficeAceCreditCache
  /** 运行时把 provider 接进对话/模型选择器（幂等）。用于「无账号时不暴露、登录成功后补注册」。 */
  exposeProvider: () => void
  /** 运行时把 provider 从对话/模型选择器移除（幂等）。 */
  hideProvider: () => void
  /** 当前是否已把 provider 暴露给对话/模型选择器。 */
  isProviderExposed: () => boolean
  release: () => void
}

function fmtRatio(r: number): string {
  return `x${Number(r.toFixed(4)).toFixed(2)}`
}

/**
 * 传给适配器 `filterEnabledModels` 的最终启用集合。
 * 目录本身只放「主模型 + 已勾选额外型号」，主模型未限制（undefined/空）时直接放行整份目录即可。
 */
export function resolveOfficeAceEffectiveEnabled(
  mainEnabled: readonly string[] | undefined,
  extraEnabled: readonly string[],
): string[] | undefined {
  if (mainEnabled === undefined || mainEnabled.length === 0) return undefined
  return Array.from(new Set([...mainEnabled, ...extraEnabled]))
}

/**
 * 把上游模型列表 + 倍率（含可选分时段规则）+ 本地覆盖映射成目录项。
 * 倍率优先级：官方费率表实时倍率 > 用户为未公布倍率型号填的 `extraRatios` > 不显示倍率（绝不写死非官方倍率）。
 */
export function buildOfficeAceCatalog(
  list: readonly GatewayModel[],
  rates: Readonly<Record<string, number>>,
  settings = readOfficeAceSettings(),
  unavailable: Readonly<Record<string, unknown>> = readOfficeAceUnavailable(),
  rateOptions?: {
    rules?: Readonly<Record<string, readonly OfficeAceRateRule[]>>
    extraRatios?: Readonly<Record<string, number>>
    now?: Date
  },
) {
  // 对齐码道：选择器模型名固定带倍率后缀；底栏模型/倍率由 modelDetail 开关控制。
  const ctxOverrides: Record<string, number> = {}
  for (const [k, v] of Object.entries(settings.contextWindowOverrides ?? {})) ctxOverrides[k.trim().toLowerCase()] = v
  const maxOverrides: Record<string, number> = {}
  for (const [k, v] of Object.entries(settings.maxTokensOverrides ?? {})) maxOverrides[k.trim().toLowerCase()] = v
  const ratesLower = new Map<string, number>()
  for (const [k, v] of Object.entries(rates)) ratesLower.set(k.toLowerCase(), v)
  const rulesLower = new Map<string, readonly OfficeAceRateRule[]>()
  for (const [k, v] of Object.entries(rateOptions?.rules ?? {})) rulesLower.set(k.toLowerCase(), v)
  const extraRatios = rateOptions?.extraRatios ?? {}

  const versionById = new Map<string, string | undefined>()
  for (const item of list) versionById.set(item.id.trim().toLowerCase(), item.version)

  return toCatalogModels(list)
    .filter((m) => unavailable[m.id.trim().toLowerCase()] === undefined)
    .map((m) => {
    const baseName = m.name || m.id
    const keyLower = m.id.trim().toLowerCase()
    const version = versionById.get(keyLower)
    const supportsImages = resolveOfficeAceSupportsImages(keyLower, version, m.supportsImages === true)
    const rules = rateOptions?.rules?.[m.id] ?? rateOptions?.rules?.[m.name] ?? rulesLower.get(keyLower)
    const officialBase = rates[m.id] ?? rates[m.name] ?? ratesLower.get(keyLower)
    const officialRate = officeAceEffectiveRate(officialBase, rules, rateOptions?.now)
    const customRate = extraRatios[keyLower]
    const r = officialRate !== undefined
      ? officialRate
      : (typeof customRate === 'number' && Number.isFinite(customRate) && customRate > 0 ? customRate : undefined)
    const ratioText = r !== undefined && Number.isFinite(r) ? fmtRatio(r) : undefined
    // 对齐官方下拉：带夜间优惠的型号在模型名旁显示折扣标。宿主原生下拉只渲染纯文字，
    // 这里用绿叶符号代替 SVG 图标（放在倍率前，与官方「图标在名字后、倍率前」顺序一致）；
    // 插件卡片内则通过 nightDiscount 字段画真正的绿色折扣 SVG。
    // 绿叶只依据官方 credit_cost_rules 判定，自定义估算倍率不冒领绿叶。
    const nightDiscount = hasOfficeAceNightDiscount(rules, officialBase)
    const nightDiscountNote = nightDiscount ? officeAceNightDiscountNote(rules, officialBase) : undefined
    const labelBase = nightDiscount ? `${baseName} 🌿` : baseName
    const ctxOv = ctxOverrides[keyLower]
    const maxOv = maxOverrides[keyLower]
    const contextWindow = ctxOv ?? m.contextWindow
    const maxTokens = maxOv ?? m.maxTokens
    return {
      ...m,
      name: ratioText !== undefined ? `${labelBase} · ${ratioText}` : labelBase,
      ...(ratioText === undefined ? {} : { ratio: ratioText }),
      ...(nightDiscount ? { nightDiscount: true } : {}),
      ...(nightDiscountNote === undefined ? {} : { nightDiscountNote }),
      supportsImages,
      contextWindowKnown: true,
      ...(ctxOv !== undefined && ctxOv !== m.contextWindow ? { contextWindowDiscovered: m.contextWindow } : {}),
      contextWindow,
      ...(maxOv !== undefined && maxOv !== m.maxTokens ? { maxTokensDiscovered: m.maxTokens } : {}),
      maxTokens,
    }
  })
}

/**
 * 注册 officeace provider 并返回句柄（无账号时 catalog 为空、聊天回 not_signed_in；
 * 登录成功后 `refreshModels` 填充目录）。
 */
export async function registerOfficeAce(
  ctx: OfficeAceRegisterContext,
  options: RegisterOfficeAceOptions,
): Promise<OfficeAceHandle> {
  const accountProvider = options.accountProvider ?? readOfficeAceAccount
  const account = accountProvider()
  const creditsCache = options.creditsCache ?? getOfficeAceCreditCache()
  const snapshotScope = (): string => {
    const stored = readOfficeAceAccounts()
    return officeAceModelSnapshotFingerprint(stored.length > 0 ? stored : account === undefined ? [] : [account])
  }

  const catalog = new CodeArtsCatalog()
  let lastRawList: GatewayModel[] = []
  let lastMainList: GatewayModel[] = []
  let lastExtraList: GatewayModel[] = []
  let lastRates: Record<string, number> = {}
  let lastRules: Record<string, OfficeAceRateRule[]> = {}
  let released = false
  let modelRetryTimer: ReturnType<typeof setTimeout> | undefined

  const computeOuterList = (): GatewayModel[] => {
    const cfg = readOfficeAceModelsConfig()
    const extraSet = new Set(cfg.extraEnabled.map((x) => x.trim().toLowerCase()))
    return [...lastMainList, ...lastExtraList.filter((m) => extraSet.has(m.id.trim().toLowerCase()))]
  }

  const computeCatalog = () => {
    const cfg = readOfficeAceModelsConfig()
    return buildOfficeAceCatalog(computeOuterList(), lastRates, readOfficeAceSettings(), readOfficeAceUnavailable(), {
      rules: lastRules,
      extraRatios: cfg.extraRatios,
    })
  }

  let visionScheduler: OfficeAceVisionProbeScheduler | undefined

  const applyCatalog = (): void => {
    try {
      setProbedOfficeAceCapabilities(loadProbedOfficeAceCapabilities())
    } catch {
      /* 忽略缓存读取异常 */
    }
    catalog.set(computeCatalog())
    try {
      ctx.emit?.('llm/models-updated', OFFICEACE_PROVIDER)
    } catch {
      /* 老宿主没有 emit 也无妨 */
    }
    // 后台补缺视觉实测缓存（只针对外层已启用型号，命中缓存零网络开销）。
    try {
      visionScheduler?.schedule(computeOuterList())
    } catch {
      /* 探测调度失败不影响目录 */
    }
  }

  visionScheduler = createOfficeAceVisionProbeScheduler({
    getAccount: () => accountProvider(),
    onUpdated: () => applyCatalog(),
  })

  // 先用上次成功的本地快照同步建目录（断网/刚开机代理未就绪时也能秒出模型列表，不等网络）。
  const snapshot = readOfficeAceModelSnapshot(snapshotScope())
  if (snapshot !== null) {
    lastRawList = [...snapshot.rawList]
    lastRates = { ...snapshot.rates }
    lastRules = { ...snapshot.rules }
    const part = partitionOfficeAceModels(lastRawList, lastRates)
    lastMainList = part.main
    lastExtraList = part.extra
    applyCatalog()
  }

  const saveSnapshot = (): void => {
    if (lastRawList.length === 0) return
    writeOfficeAceModelSnapshot({
      rawList: lastRawList,
      rates: lastRates,
      rules: lastRules,
      savedAt: Date.now(),
      fingerprint: snapshotScope(),
    })
  }

  const applyRawModels = (rawList: readonly GatewayModel[], rates: Record<string, number>): void => {
    lastRawList = [...rawList]
    lastRates = rates
    const part = partitionOfficeAceModels(lastRawList, lastRates)
    lastMainList = part.main
    lastExtraList = part.extra
  }

  const withSignedAccount = async (acct: OfficeAceAccount, force = false): Promise<OfficeAceAccount> =>
    ensureFresh(acct, (next) => writeOfficeAceAccount(next, { activate: false }), { force })

  const loadModels = async (acct: OfficeAceAccount): Promise<void> => {
    // 主模型列表 = 官方费率表 ∩ 网关 /models（不写死型号白名单），额外型号留给用户自选。
    const freshRaw = await liveModels(acct)
    if (freshRaw.length === 0) {
      // 上游异常返回空数组时绝不覆盖已有好列表，交给上层重试逻辑。
      throw new Error('OfficeAce 模型列表返回空')
    }
    let freshRates: Record<string, number> = lastRates
    let freshRules: Record<string, OfficeAceRateRule[]> = lastRules
    let ratesOk = Object.keys(lastRates).length > 0
    try {
      // 倍率与订阅接口走 STS 临时 AK/SK 签名（/models 走 Basic 不受过期影响）：
      // 先确保临时凭据新鲜，否则过期后倍率 400、rateSet 为空会把全部模型划到额外型号。
      const freshAcct = await withSignedAccount(acct)
      let table: Awaited<ReturnType<typeof modelTokenRates>>
      try {
        table = await modelTokenRates(freshAcct)
      } catch (error: unknown) {
        // 到期时间未到但被上游判过期（时钟偏差/提前失效）：强制刷新一次再试；其它 400 不盲目刷新。
        const e = error as { status?: number; code?: string; message?: string }
        const tokenExpired = e?.status === 400 && (e.code === 'APIG.0602' || /token.*expired|expired.*token/i.test(String(e.message ?? '')))
        if (!tokenExpired) throw error
        table = await modelTokenRates(await withSignedAccount(freshAcct, true))
      }
      if (Object.keys(table.cost).length > 0) {
        freshRates = table.cost
        ratesOk = true
      }
      freshRules = table.rules
    } catch (error: unknown) {
      // 倍率拉不到沿用快照/旧值（只记录不含凭证的摘要）。
      ctx.logger.warn('dsh-codearts: officeace 模型倍率拉取失败，沿用本地缓存', error instanceof Error ? error.message : String(error))
    }
    applyRawModels(freshRaw, freshRates)
    lastRules = freshRules
    applyCatalog()
    if (ratesOk) saveSnapshot()
  }
  const concurrencyLimiter = new OfficeAceConcurrencyLimiter({
    getDefaultCap: () => readOfficeAceSettings().maxConcurrentPerAccount ?? DEFAULT_OFFICEACE_MAX_CONCURRENT,
    getOverrides: () => readOfficeAceSettings().maxConcurrentOverrides ?? {},
  })
  const shim = createOfficeAceShim({
    limiter: concurrencyLimiter,
    getAccount: accountProvider,
    onModels: (list: GatewayModel[]) => {
      if (list.length === 0) return
      if (Object.keys(lastRates).length > 0) applyRawModels(list, lastRates)
      else {
        lastRawList = [...list]
        const part = partitionOfficeAceModels(lastRawList, lastRates)
        lastMainList = part.main
        lastExtraList = part.extra
      }
      applyCatalog()
      if (Object.keys(lastRates).length > 0) saveSnapshot()
    },
    logger: ctx.logger,
    models: () => catalog.current(),
    anthropicModel: () => readOfficeAceSettings().anthropicModel,
    visionModel: () => readOfficeAceSettings().visionModel,
  })
  await shim.ready

  // provider 暴露控制器：把「管理态」与「是否把 provider 接进对话/模型选择器」解耦。
  // 这样无账号时也能把管理路由常驻（可登录），但模型选择器里不出现果办占位；登录成功后再运行时补注册。
  const buildAdapter = () => createOfficeAceAdapter({
    shim,
    catalog,
    enabledModels: () => resolveOfficeAceEffectiveEnabled(options.enabledModels?.(), readOfficeAceModelsConfig().extraEnabled),
    ...(options.resolveAttachments === undefined ? {} : { resolveAttachments: options.resolveAttachments }),
  })
  let providerRelease: (() => void) | undefined
  const exposeProvider = (): void => {
    if (released || providerRelease !== undefined) return
    let relAdapter: (() => void) | undefined
    let relDirectory: (() => void) | undefined
    try {
      const oa = buildAdapter()
      relAdapter = ctx.llm.registerAdapter([OFFICEACE_PROVIDER], oa.adapter)
      relDirectory = ctx.llm.registerConfigurableProviders([
        {
          provider: OFFICEACE_PROVIDER,
          displayName: OFFICEACE_DISPLAY_NAME,
          settingsNs: options.settingsNs,
          settingsPath: [],
          declared: false,
        },
      ])
    } catch (error: unknown) {
      // 任一步注册失败都要回收已成功的那一半：否则 adapter 泄漏，且下次 exposeProvider()
      // 会再注册一遍（providerRelease 尚未赋值，早返回判断失效），造成重复注册。
      try {
        relAdapter?.()
      } catch {
        /* ignore */
      }
      try {
        relDirectory?.()
      } catch {
        /* ignore */
      }
      ctx.logger.warn('dsh-codearts: officeace exposeProvider 注册失败，保持未暴露', error)
      return
    }
    providerRelease = () => {
      try {
        relAdapter?.()
      } catch {
        /* ignore */
      }
      try {
        relDirectory?.()
      } catch {
        /* ignore */
      }
    }
    try {
      ctx.emit?.('llm/models-updated', OFFICEACE_PROVIDER)
    } catch {
      /* 老宿主无此事件时忽略 */
    }
  }
  const hideProvider = (): void => {
    if (providerRelease === undefined) return
    const rel = providerRelease
    providerRelease = undefined
    try {
      rel()
    } catch {
      /* ignore */
    }
  }
  const isProviderExposed = (): boolean => providerRelease !== undefined

  let autoclaimTimer: ReturnType<typeof setInterval> | undefined
  let rateRefreshTimer: ReturnType<typeof setInterval> | undefined
  let modelRefreshTimer: ReturnType<typeof setInterval> | undefined
  let usageReloadTimer: ReturnType<typeof setInterval> | undefined
  let blacklistRecheckTimer: ReturnType<typeof setInterval> | undefined
  let blacklistInitialTimer: ReturnType<typeof setTimeout> | undefined
  const release = (): void => {
    if (released) return
    released = true
    if (autoclaimTimer !== undefined) clearInterval(autoclaimTimer)
    if (modelRetryTimer !== undefined) clearTimeout(modelRetryTimer)
    if (rateRefreshTimer !== undefined) clearInterval(rateRefreshTimer)
    if (modelRefreshTimer !== undefined) clearInterval(modelRefreshTimer)
    if (usageReloadTimer !== undefined) clearInterval(usageReloadTimer)
    // 卸载时把最后 ≤2s 防抖窗口里的用量立即落盘；保留 tracker 单例供同进程重载后继续使用。
    try {
      void officeAceUsageTracker().flush().catch(() => {})
    } catch {
      /* ignore */
    }
    if (blacklistRecheckTimer !== undefined) clearInterval(blacklistRecheckTimer)
    if (blacklistInitialTimer !== undefined) clearTimeout(blacklistInitialTimer)
    try {
      visionScheduler?.dispose()
    } catch {
      /* ignore */
    }
    try {
      hideProvider()
    } catch {
      /* ignore */
    }
    void shim.close()
  }
  // 黑名单自动复测：启动 90s 后首测，之后每 15 分钟挑一个进黑名单满 24h 的型号做一次 16-token 小探测；
  // 若华为后续放开权限/修复路由导致其恢复 200，自动移出黑名单并刷新目录，无需手动点恢复。
  try {
    const runRecheck = (): void => {
      if (released) return
      const account = accountProvider()
      if (account === undefined) return
      const map = readOfficeAceUnavailable()
      const due = Object.values(map)
        .filter((e) => Date.now() - (e.at ?? 0) >= 24 * 3600_000)
        .sort((a, b) => (a.at ?? 0) - (b.at ?? 0))[0]
      if (due === undefined) return
      touchOfficeAceUnavailable(due.id)
      void pingOfficeAceModelStatus(account, due.id)
        .then((status) => {
          if (status === 200) {
            forgetOfficeAceUnavailable(due.id)
            applyCatalog()
          }
        })
        .catch(() => {})
    }
    blacklistRecheckTimer = setInterval(runRecheck, 15 * 60_000)
    ;(blacklistRecheckTimer as { unref?: () => void }).unref?.()
    blacklistInitialTimer = setTimeout(runRecheck, 90_000)
    ;(blacklistInitialTimer as { unref?: () => void }).unref?.()
  } catch {
    /* ignore */
  }

  try {
    ctx.effect(() => () => release())
  } catch {
    release()
  }
  // 模型列表自动重试链：首轮/手动刷新失败后按递增间隔后台重试，成功后停止；列表非空时永不把目录清空。
  const retryDelays = (options.modelRetryDelaysMs !== undefined && options.modelRetryDelaysMs.length > 0)
    ? options.modelRetryDelaysMs
    : [10_000, 20_000, 30_000, 60_000]
  let retryStep = 0
  const scheduleModelRetry = (): void => {
    if (released || modelRetryTimer !== undefined || accountProvider() === undefined) return
    const delay = retryDelays[Math.min(retryStep, retryDelays.length - 1)]
    retryStep += 1
    modelRetryTimer = setTimeout(() => {
      modelRetryTimer = undefined
      if (released) return
      void runModelLoad()
    }, delay)
    ;(modelRetryTimer as { unref?: () => void }).unref?.()
  }
  let modelLoadPromise: Promise<void> | null = null
  const runModelLoad = (throwOnError = false): Promise<void> => {
    if (modelLoadPromise !== null) return modelLoadPromise
    const a = accountProvider()
    if (a === undefined) return Promise.resolve()
    modelLoadPromise = (async () => {
      try {
        await loadModels(a)
        retryStep = 0
        if (modelRetryTimer !== undefined) {
          clearTimeout(modelRetryTimer)
          modelRetryTimer = undefined
        }
      } catch (error: unknown) {
        ctx.logger.warn('dsh-codearts: officeace 模型拉取失败，将后台自动重试', error)
        scheduleModelRetry()
        // 后台路径（启动/定时）吞掉错误并交给重试链；手动刷新把失败抛回路由，界面才能提示「刷新失败」。
        if (throwOnError) throw error
      } finally {
        modelLoadPromise = null
      }
    })()
    return modelLoadPromise
  }
  const refreshModels = async (): Promise<void> => runModelLoad(true)

  // 启动首轮拉取改为后台非阻塞（不拖慢 adapter 注册，有快照时界面已秒出列表）；失败自动重试直到成功。
  if (account !== undefined) void runModelLoad()

  // 用量账本周期合并：不能只靠 /status 读时顺手合并，后台常驻也要把其他进程写入并回内存。
  try {
    const tracker = officeAceUsageTracker()
    void tracker.load().catch(() => {})
    usageReloadTimer = setInterval(() => {
      if (released) return
      void tracker.reloadFromDiskMerging().catch(() => {})
    }, OFFICEACE_USAGE_RELOAD_INTERVAL_MS)
    ;(usageReloadTimer as { unref?: () => void }).unref?.()
  } catch {
    /* ignore */
  }

  // 每小时后台刷新一次模型清单 + 官方倍率/分时规则，长时间挂着 DSH 也能自动发现新模型和倍率变化。
  try {
    const refreshIntervalMs =
      options.modelRefreshIntervalMs !== undefined && Number.isFinite(options.modelRefreshIntervalMs) && options.modelRefreshIntervalMs > 0
        ? options.modelRefreshIntervalMs
        : DEFAULT_OFFICEACE_MODEL_REFRESH_MS
    modelRefreshTimer = setInterval(() => {
      if (released || accountProvider() === undefined) return
      void runModelLoad()
    }, refreshIntervalMs)
    ;(modelRefreshTimer as { unref?: () => void }).unref?.()
  } catch {
    /* ignore */
  }

  // 每日自动签到：逐启用账号幂等签到（已领上游会返回空 bonus_skus，不报错），失败只记结果。
  const runAutoclaim = async (): Promise<void> => {
    if (readOfficeAceSettings().autoClaim !== true) return
    const day = localDateKey()
    const record = readOfficeAceAutoclaim()
    const all = readOfficeAceAccounts().filter((a) => a.enabled !== false)
    const targets = all.length > 0 ? all : accountProvider() !== undefined ? [accountProvider()!] : []
    for (const acct of targets) {
      const id = acct.uid || acct.baseUrl || 'officeace'
      const doneToday =
        record?.accounts?.[id]?.date === day ||
        (record?.accounts === undefined && record?.date === day && acct.uid === accountProvider()?.uid)
      if (doneToday) continue
      await claimOfficeAceAccount(acct, creditsCache)
    }
  }
  try {
    void runAutoclaim()
    autoclaimTimer = setInterval(() => void runAutoclaim(), 60_000)
    ;(autoclaimTimer as { unref?: () => void }).unref?.()
  } catch {
    /* ignore */
  }

  // 分时倍率按当前时刻匹配（官方同样每 30s 重算一次）：只在跨时段导致标签变化时才重建并通知宿主，
  // 平时 30s 空转不产生任何网络请求或宿主事件。
  try {
    rateRefreshTimer = setInterval(() => {
      if (lastMainList.length === 0 && lastExtraList.length === 0) return
      const next = computeCatalog()
      const cur = catalog.current()
      const sigOf = (list: ReadonlyArray<{ id: string; name: string }>): string =>
        list.map((m) => `${m.id}\0${m.name}`).join('\n')
      if (sigOf(next) !== sigOf(cur)) {
        catalog.set(next)
        try {
          ctx.emit?.('llm/models-updated', OFFICEACE_PROVIDER)
        } catch {
          /* ignore */
        }
      }
    }, 30_000)
    ;(rateRefreshTimer as { unref?: () => void }).unref?.()
  } catch {
    /* ignore */
  }

  if (options.exposeProvider !== false) exposeProvider()

  return {
    catalog,
    shim,
    concurrencyLimiter,
    refreshModels,
    refreshLocal: applyCatalog,
    exposeProvider,
    hideProvider,
    isProviderExposed,
    mainCatalog: () =>
      buildOfficeAceCatalog(lastMainList, lastRates, readOfficeAceSettings(), readOfficeAceUnavailable(), {
        rules: lastRules,
        extraRatios: readOfficeAceModelsConfig().extraRatios,
      }),
    extraCatalog: () =>
      buildOfficeAceCatalog(lastExtraList, lastRates, readOfficeAceSettings(), {}, {
        rules: lastRules,
        extraRatios: readOfficeAceModelsConfig().extraRatios,
      }),
    rates: () => lastRates,
    rateLimitRetryAt: () => {
      const enabled = readOfficeAceAccounts().filter(a => a.enabled !== false)
      const targets = enabled.length > 0 ? enabled : account === undefined ? [] : [account]
      return concurrencyLimiter.rateLimitRetryAt(targets.map(officeAceAccountId))
    },
    creditsCache,
    release,
  }
}
