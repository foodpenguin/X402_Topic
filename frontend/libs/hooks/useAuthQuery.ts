'use client'
import { t } from '@/libs/i18n'

/**
 * 簽名查詢（AuthQuery，規格 v3 §4）：結算證據只給憑證的使用者或供應商本人下載。
 * 由錢包簽署 {account, macaroonId, timestamp}；macaroonId 為請求路徑上的 ID，整批匯出為 "*"。
 * 簽名只用於這一次查詢（Gateway 以 300 秒的時間窗驗證；整批匯出時間較長時會再簽一次），不授權任何資金操作。
 */
import { useCallback } from 'react'
import type { AuthHeaders } from '@/libs/api/funds'
import type { EnvironmentState } from '@/libs/environment'
import { FlowError } from '@/libs/onchain'
import { authQueryTypedData, signatureTimestamp } from '@/libs/protocol'
import { useWalletSession } from '@/libs/hooks/useTxFlow'
import { guardTypedData } from '@/libs/typed-data-guard'

export function useAuthQuery(env: EnvironmentState) {
  const getSession = useWalletSession()
  return useCallback(
    async (scopeId: string): Promise<AuthHeaders> => {
      if (env.status !== 'ready') throw new FlowError(t("尚未取得部署資訊，無法簽名。"))
      const session = await getSession(env.meta.chainId)
      // 以 /meta 的 serverTime 校正本機時鐘（F-3）：電腦時間偏差超過 300 秒時仍在 Gateway 的時間窗內
      const timestamp = signatureTimestamp(env.meta, Date.now())
      const typed = authQueryTypedData({
        chainId: env.meta.chainId,
        vault: env.meta.deployment.contracts.vault,
        account: session.account,
        macaroonId: scopeId,
        timestamp,
      })
      const signature = await session.walletClient.signTypedData({ account: session.account, ...guardTypedData(typed) })
      return { account: session.account, timestamp, signature }
    },
    [env, getSession]
  )
}

/** 把 JSON 存成檔案（在瀏覽器本機產生，不經過任何伺服器）。 */
export function saveJsonFile(filename: string, data: unknown): void {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1_000)
}
