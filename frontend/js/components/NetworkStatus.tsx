'use client'
import { t } from '@/libs/i18n'

/**
 * 頁首的網路與同步狀態（資料來自 GET /meta）。
 * 只有 Gateway 回報 synced 才是綠色；其餘狀態都會提示，不顯示成正常。
 */
import { chainDisplayName } from '@/libs/chains'
import { useEnvironment } from '@/libs/hooks/useEnvironment'

type Tone = 'ok' | 'warn' | 'bad' | 'idle'

const toneClass: Record<Tone, string> = {
  ok: 'text-emerald-600',
  warn: 'text-amber-500',
  bad: 'text-red-500',
  idle: 'text-gray-400',
}

/**
 * compact：手機上只顯示圓點。labelClassName：自訂文字在哪些寬度隱藏（例如官網頁首在平板寬度只留圓點）。
 * 隱藏時文字仍留給螢幕閱讀器。
 */
export default function NetworkStatus({ compact = false, labelClassName }: { compact?: boolean; labelClassName?: string }) {
  const { environment } = useEnvironment()

  let tone: Tone = 'idle'
  let label = t("連線中")
  let detail = t("正在向 Gateway 確認網路與部署資訊")

  switch (environment.status) {
    case 'ready': {
      label = chainDisplayName(environment.meta.chainId)
      const status = environment.meta.indexer.status
      if (environment.metaStale) {
        tone = 'warn'
        detail = t("無法更新同步狀態，顯示的是最後已知資料")
      } else if (status === 'synced') {
        tone = 'ok'
        detail = t("資料已同步")
      } else if (status === 'lagging') {
        tone = 'warn'
        detail = t("資料同步中，數值可能落後")
      } else if (status === 'degraded') {
        tone = 'bad'
        detail = t("資料不完整，部分帳戶的操作暫停")
      } else {
        tone = 'warn'
        detail = t("同步狀態未知")
      }
      break
    }
    case 'offline':
      tone = 'bad'
      label = t("Gateway 停機")
      detail = t("只開放 Exit、續送出金憑證、自行結算與爭議的鏈上操作（使用釘選的合約位址）")
      break
    case 'deployment-mismatch':
      tone = 'bad'
      label = t("部署不符")
      detail = t("Gateway 回報的合約位址與建置時釘選的不同，已停止寫入操作")
      break
    case 'chain-mismatch':
      tone = 'bad'
      label = t("網路不一致")
      detail = t("前端設定的網路與 Gateway 不同，已暫停顯示業務資料")
      break
    case 'unavailable':
      tone = 'bad'
      label = t("Gateway 離線")
      detail = t("無法連線至 Gateway")
      break
    case 'config-error':
    case 'invalid-meta':
      tone = 'bad'
      label = t("設定錯誤")
      detail = t("前端設定或 Gateway 回報的部署資訊有誤")
      break
  }

  return (
    <span
      className="inline-flex h-9 items-center gap-2 rounded-full bg-surface px-3 text-xs font-medium text-text-secondary"
      title={detail}
    >
      <span className={`dot ${toneClass[tone]}`} aria-hidden />
      <span className={labelClassName ?? (compact ? 'sr-only sm:not-sr-only' : '')}>{label}</span>
      <span className="sr-only">{t("：")}{detail}</span>
    </span>
  )
}
