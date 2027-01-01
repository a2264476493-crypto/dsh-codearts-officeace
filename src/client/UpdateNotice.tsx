/**
 * 插件内「本版更新说明」：升级后首次打开显示一次轻量提示，可展开全文；
 * 「知道了」按版本记住，版本号旁的常驻入口仍可随时重看全文。
 *
 * 全文放在插件自身而不是外链，保证只用插件市场/设置卡的用户也能看到。
 * 使用 globalThis.localStorage 时全程 try/catch（无痕模式/测试环境可能不可用）。
 *
 * @module dsh-codearts-officeace/client/update-notice
 */

import { useSyncExternalStore, type ReactElement } from 'react'
import { CODEARTS_VERSION } from '../version.ts'
import type { Translate } from './CardShared.tsx'
import styles from './CodeArtsPluginCard.module.css'

export const UPDATE_NOTICE_STORAGE_KEY = 'dsh-codearts-officeace:update-notice-version'

interface UpdateNoticeState {
  version: string
  dismissed: boolean
  open: boolean
}

function readDismissed(version: string): boolean {
  try {
    return globalThis.localStorage?.getItem(UPDATE_NOTICE_STORAGE_KEY) === version
  } catch {
    return false
  }
}

let state: UpdateNoticeState = {
  version: CODEARTS_VERSION,
  dismissed: readDismissed(CODEARTS_VERSION),
  open: false,
}
const listeners = new Set<() => void>()

function publish(next: UpdateNoticeState): void {
  state = next
  for (const listener of [...listeners]) {
    try {
      listener()
    } catch (error: unknown) {
      console.error('[dsh-codearts] update-notice listener failed:', error)
    }
  }
}

export function subscribeUpdateNotice(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function updateNoticeSnapshot(): UpdateNoticeState {
  return state
}

export function openUpdateNotice(): void {
  if (state.open) return
  publish({ ...state, open: true })
}

export function closeUpdateNotice(): void {
  if (!state.open) return
  publish({ ...state, open: false })
}

export function dismissUpdateNotice(): void {
  try {
    globalThis.localStorage?.setItem(UPDATE_NOTICE_STORAGE_KEY, state.version)
  } catch {
    /* 存储不可用时本次会话仍隐藏；只是下次打开会再提醒一次 */
  }
  publish({ ...state, dismissed: true, open: false })
}

/** 标题行版本号旁的常驻入口：任何时候都能重看本版全文。 */
export function UpdateNotesButton({ t }: { t: Translate }): ReactElement {
  return (
    <button
      type="button"
      className={styles.versionNotesButton}
      onClick={openUpdateNotice}
      aria-label={t('updateNoticeOpen')}
    >
      {t('updateNoticeOpen')}
    </button>
  )
}

const HIGHLIGHT_KEYS = [
  'updateNoticeItemModel1214',
  'updateNoticeItemModels',
  'updateNoticeItemLeaf',
  'updateNoticeItemUsage',
  'updateNoticeItemVision',
] as const

const ADVANCED_KEYS = [
  'updateNoticeItemAksk',
  'updateNoticeItemSnapshot',
] as const

/** 一次性轻提示 + 内嵌完整更新说明；两张卡各自挂一份，但共享同一已读/展开状态。 */
export function UpdateNotice({ t }: { t: Translate }): ReactElement | null {
  const current = useSyncExternalStore(subscribeUpdateNotice, updateNoticeSnapshot, updateNoticeSnapshot)
  if (current.dismissed && !current.open) return null
  const expanded = current.open
  return (
    <section className={styles.updateNotice} aria-label={t('updateNoticeLabel')}>
      <div className={styles.updateNoticeBar}>
        <span className={styles.updateNoticeBadge} aria-hidden="true">{t('updateNoticeBadge')}</span>
        <span className={styles.updateNoticeSummary}>
          {t('updateNoticeSummary', { version: CODEARTS_VERSION })}
        </span>
        <span className={styles.updateNoticeActions}>
          {expanded ? (
            <button type="button" className={styles.updateNoticeButton} onClick={closeUpdateNotice}>
              {t('updateNoticeCollapse')}
            </button>
          ) : (
            <button type="button" className={styles.updateNoticeButton} onClick={openUpdateNotice}>
              {t('updateNoticeDetails')}
            </button>
          )}
          {!current.dismissed && (
            <button
              type="button"
              className={`${styles.updateNoticeButton} ${styles.updateNoticeDismiss}`}
              onClick={dismissUpdateNotice}
            >
              {t('updateNoticeDismiss')}
            </button>
          )}
        </span>
      </div>
      {expanded && (
        <div className={styles.updateNoticeFull}>
          <p className={styles.updateNoticeIntro}>{t('updateNoticeIntro')}</p>
          <p className={styles.updateNoticeFullTitle}>{t('updateNoticeHighlights')}</p>
          <ul className={styles.updateNoticeFullList}>
            {HIGHLIGHT_KEYS.map(key => <li key={key}>{t(key)}</li>)}
          </ul>
          <p className={styles.updateNoticeFullTitle}>{t('updateNoticeAdvanced')}</p>
          <ul className={styles.updateNoticeFullList}>
            {ADVANCED_KEYS.map(key => <li key={key}>{t(key)}</li>)}
          </ul>
          <p className={styles.updateNoticeFullFoot}>{t('updateNoticeUpgrade')}</p>
        </div>
      )}
    </section>
  )
}
