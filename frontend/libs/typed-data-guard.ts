import { t } from '@/libs/i18n'
import { agentSigningContext, assertAllowedTypedData, TypedDataNotAllowedError, type TypedDataExpectation } from '@/libs/agent-typed-data'
import { appConfig, type PinnedDeployment } from '@/libs/config'
import { FlowError } from '@/libs/onchain'

/**
 * 簽名前的白名單檢查（AGENT_APPROVAL_PLAN_2026-12 第 2.3 節）：每一次 `signTypedData` 之前，先確認要簽的型別
 * 在 agent-typed-data.ts 的白名單內、欄位定義與規格完全相同、domain 的鏈與合約符合預期。
 * 不通過就拋出 FlowError（說明依 agent-typed-data.ts 回傳的 code 對應到可翻譯的句子），不會呼叫錢包。
 *
 * 預期值的來源：
 *   - Vault（X402 domain 的 verifyingContract）與部署鏈 chainId：只取自建置時釘選的部署位址（NEXT_PUBLIC_DEPLOYMENT）；
 *     沒有釘選時不檢查這兩項（沒有獨立於 Gateway 的值可以核對），只檢查結構。
 *   - USDC 位址（以及簽的不是部署鏈時的 chainId）：由呼叫端傳入，那是該流程已經在鏈上核對過的值
 *     （USDC 的 domain separator、Vault 的 usdc()）；沒有傳入就不檢查。
 * 這只是結構檢查，不改變也不重新計算任何要簽的內容；金額、收款方等由各流程自己核對並顯示給使用者。
 */

/** 這個流程要簽的簽名所屬的 USDC，以及（簽的不是部署鏈時）所屬的鏈；皆為已在鏈上核對過的值，沒有就省略 */
export interface GuardExpectation {
  chainId?: number
  usdc?: string
}

/**
 * 組出傳給 assertAllowedTypedData 的預期值：
 *   有釘選：Vault 與部署鏈 chainId 取自釘選；呼叫端明確給了 chainId（例如跨鏈免 gas 入金簽的是「來源鏈」的 USDC 授權）時以呼叫端的為準。
 *   沒有釘選：只放入呼叫端給的值（沒給就是只檢查結構）。
 */
export function expectationFor(extra: GuardExpectation = {}, pin: PinnedDeployment | null = appConfig.deployment): TypedDataExpectation {
  const expectation: TypedDataExpectation = {}
  const context = agentSigningContext(pin)
  if (context) {
    expectation.vault = context.vault
    expectation.chainId = context.chainId
  }
  if (extra.chainId !== undefined) expectation.chainId = extra.chainId
  if (extra.usdc !== undefined) expectation.usdc = extra.usdc
  return expectation
}

/** 白名單拒絕的原因（agent-typed-data.ts 的 code）對應到使用者看得到的說明。 */
export function typedDataProblemMessage(code: string, primaryType?: unknown): string {
  switch (code) {
    case 'type_not_allowed':
      return t("不允許簽署這種簽名型別（{0}）：主控台只會請求固定清單內的簽名型別。沒有簽名。", typeof primaryType === 'string' ? primaryType.slice(0, 40) : '?')
    case 'extra_type':
      return t("簽名請求夾帶了不允許的型別。沒有簽名。")
    case 'fields_mismatch':
      return t("簽名請求的欄位定義與規格不同。沒有簽名。")
    case 'domain_mismatch':
      return t("簽名請求的 domain（鏈或合約）與預期的部署不同。沒有簽名。")
    default:
      return t("簽名請求的格式不對。沒有簽名。")
  }
}

/**
 * 在 signTypedData 之前呼叫：通過時原樣回傳（可以直接展開成 signTypedData 的參數），不通過拋出 FlowError。
 *   walletClient.signTypedData({ account, ...guardTypedData(xxxTypedData(...), { chainId, usdc }) })
 */
export function guardTypedData<T extends { domain?: unknown; types?: unknown; primaryType?: unknown; message?: unknown }>(
  td: T,
  extra: GuardExpectation = {},
  pin: PinnedDeployment | null = appConfig.deployment
): T {
  try {
    return assertAllowedTypedData(td, expectationFor(extra, pin))
  } catch (error) {
    if (error instanceof TypedDataNotAllowedError) throw new FlowError(typedDataProblemMessage(error.code, td?.primaryType))
    throw error
  }
}
