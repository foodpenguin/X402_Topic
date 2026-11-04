'use client'
import { t } from '@/libs/i18n'

/** 主控台各頁共用的環境：部署資訊、正在檢視的帳戶、時鐘與協議參數。 */
import { explorerUrl } from '@/libs/chains'
import type { TimeWindowParams } from '@/libs/credentials'
import { useEnvironment } from '@/libs/hooks/useEnvironment'
import { useNowSec } from '@/libs/hooks/useNow'
import { useViewedAccount } from '@/libs/hooks/useViewedAccount'

export function useConsole() {
  const envResult = useEnvironment()
  const env = envResult.environment
  const meta = env.status === 'ready' ? env.meta : null
  const scope = env.status === 'ready' ? env.scope : null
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
    scope,
    account,
    address: account.address,
    nowSec,
    params,
    explorer: meta ? explorerUrl(meta.chainId) : null,
    /** 查詢條件還在準備中（部署資訊或錢包尚未就緒） */
    waiting: env.status === 'loading' || (account.mode === 'none' && account.wallet.status === 'loading'),
    idleMessage: env.status === 'ready' ? t("連接錢包，或唯讀檢視一個地址") : t("等待 Gateway 的網路與部署資訊"),
    /** 正在檢視的就是自己的錢包（可以簽名） */
    canSign: account.mode === 'wallet',
  }
}
