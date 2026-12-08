'use client'
import { t } from '@/libs/i18n'

/** 主控台各頁共用的環境：部署資訊、正在檢視的帳戶、時鐘與協議參數。 */
import { dataText } from '@/lang/app'
import { explorerUrl } from '@/libs/chains'
import type { TimeWindowParams } from '@/libs/credentials'
import { chainDeployment } from '@/libs/environment'
import { useEnvironment } from '@/libs/hooks/useEnvironment'
import { useNowSec } from '@/libs/hooks/useNow'
import { useViewedAccount } from '@/libs/hooks/useViewedAccount'

export function useConsole() {
  const envResult = useEnvironment()
  const env = envResult.environment
  const meta = env.status === 'ready' ? env.meta : null
  const scope = env.status === 'ready' ? env.scope : null
  // 鏈上讀取與交易用的部署：ready 時來自 meta；Gateway 停機且有釘選時來自釘選值（Exit 等鏈上退路）
  const deployment = chainDeployment(env)
  const account = useViewedAccount()
  const nowSec = useNowSec()
  const params: TimeWindowParams = {
    reportGrace: meta?.params.reportGrace ?? null,
    settlementGrace: meta?.params.settlementGrace ?? null,
  }
  return {
    envResult,
    env,
    meta,
    /** Gateway 資料查詢的範圍；只有 ready 才有（Gateway 停機時為 null，不送出 Gateway 查詢） */
    scope,
    deployment,
    /** 鏈上讀取的快取範圍；Gateway 停機但有釘選時仍有值 */
    chainScope: deployment?.scope ?? null,
    /** Gateway 不可用（停機）或不可信（與釘選不符、內容無效），只開放以釘選位址進行的鏈上操作 */
    offline: deployment?.offline ?? false,
    account,
    address: account.address,
    nowSec,
    params,
    explorer: deployment ? explorerUrl(deployment.chainId) : null,
    /** 查詢條件還在準備中（部署資訊或錢包尚未就緒） */
    waiting: env.status === 'loading' || (account.mode === 'none' && account.wallet.status === 'loading'),
    idleMessage:
      env.status === 'ready'
        ? dataText.connectToShow
        : deployment?.fallback === 'unreachable'
          ? t("Gateway 停機中，無法取得這項資料")
          : deployment?.fallback === 'untrusted'
            ? t("Gateway 的資料與釘選的部署不符，已停止顯示")
            : t("等待 Gateway 的網路與部署資訊"),
    /** 正在檢視的就是自己的錢包（可以簽名） */
    canSign: account.mode === 'wallet',
  }
}
