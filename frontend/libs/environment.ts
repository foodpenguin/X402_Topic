import { t } from '@/libs/i18n'
/**
 * 啟動一致性檢查（TASK-FE-A1）：把「前端設定」與「GET /meta 的結果」收斂成單一環境狀態。
 * 本檔為純函式，可直接以 node 測試。
 *
 * 只有 `ready` 才允許送出業務資料查詢。其他狀態下畫面顯示原因並暫停業務資料，
 * 因為設定與 Gateway 不一致時，畫面上的任何餘額都屬於另一個環境。
 */
import type { ApiError } from './api/errors'
import type { Meta } from './api/types'
import type { AppConfig, ConfigIssue } from './config'
import { USDC_DECIMALS } from './format'
import type { DeploymentScope } from './query-keys'

export type EnvironmentState =
  | { status: 'config-error'; issues: ConfigIssue[] }
  | { status: 'loading' }
  /** 從未成功取得 meta。 */
  | { status: 'unavailable'; error: ApiError }
  | { status: 'chain-mismatch'; expectedChainId: number; gatewayChainId: number }
  /** meta 內容自相矛盾或與前端假設不符（例如 USDC 小數位不是 6）。 */
  | { status: 'invalid-meta'; reason: string }
  | {
      status: 'ready'
      meta: Meta
      scope: DeploymentScope
      /** 曾成功取得 meta，但最近一次更新失敗：meta 與同步狀態都是舊資料。 */
      metaStale: boolean
      metaError: ApiError | null
    }

export interface MetaSnapshot {
  data: Meta | undefined
  error: ApiError | null
}

export function deriveEnvironment(config: AppConfig, snapshot: MetaSnapshot): EnvironmentState {
  const errors = config.issues.filter((issue) => issue.level === 'error')
  if (errors.length > 0 || config.apiBaseUrl === null || config.expectedChainId === null) {
    return { status: 'config-error', issues: errors }
  }

  const meta = snapshot.data
  if (!meta) {
    return snapshot.error ? { status: 'unavailable', error: snapshot.error } : { status: 'loading' }
  }

  if (meta.chainId !== config.expectedChainId) {
    return { status: 'chain-mismatch', expectedChainId: config.expectedChainId, gatewayChainId: meta.chainId }
  }
  if (meta.caip2 !== `eip155:${meta.chainId}`) {
    return { status: 'invalid-meta', reason: t("Gateway 回報的 caip2（{0}）與 chainId（{1}）不一致", meta.caip2, meta.chainId) }
  }
  if (meta.usdcDecimals !== USDC_DECIMALS) {
    return {
      status: 'invalid-meta',
      reason: t("Gateway 回報 USDC 小數位為 {0}，前端只支援 {1} 位", meta.usdcDecimals, USDC_DECIMALS),
    }
  }

  return {
    status: 'ready',
    meta,
    scope: { chainId: meta.chainId, vault: meta.deployment.contracts.vault },
    metaStale: snapshot.error !== null,
    metaError: snapshot.error,
  }
}
