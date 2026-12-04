/**
 * React Query 快取鍵。本檔不依賴任何套件。
 *
 * 規則：
 * - 所有業務資料的鍵都包含「部署範圍」＝ chainId ＋ Vault 地址。合約重新部署（Vault 地址改變）
 *   或 Gateway 換鏈後，舊部署的快取不會被新畫面讀到。
 * - 帳戶資料的鍵另含帳戶地址（小寫）。切換帳戶後鍵不同，舊帳戶的回應即使晚到也寫不進新帳戶的畫面。
 * - 不使用 placeholderData／keepPreviousData：那正是會把上一個帳戶的數字留在畫面上的機制。
 */

export interface DeploymentScope {
  chainId: number
  /** Vault 合約地址，作為部署版本的識別。 */
  vault: string
}

const ROOT = 'x402'

function scopeParts(scope: DeploymentScope): [number, string] {
  return [scope.chainId, scope.vault.toLowerCase()]
}

export const queryKeys = {
  /** meta 是決定部署範圍的來源，本身只以 API 位址區分。 */
  meta: (apiBaseUrl: string | null) => [ROOT, 'meta', apiBaseUrl ?? ''] as const,

  /** 所有帳戶資料的共同前綴，用於切換帳戶／登出時一次取消並清除。 */
  accountRoot: [ROOT, 'account'] as const,

  userBalance: (scope: DeploymentScope, address: string) =>
    [ROOT, 'account', ...scopeParts(scope), address.toLowerCase(), 'user-balance'] as const,

  userMacaroonCount: (scope: DeploymentScope, address: string) =>
    [ROOT, 'account', ...scopeParts(scope), address.toLowerCase(), 'user-macaroon-count'] as const,

  providerProfile: (scope: DeploymentScope, address: string) =>
    [ROOT, 'account', ...scopeParts(scope), address.toLowerCase(), 'provider-profile'] as const,

  /** 供應商現行的商家資料（GET /providers/{address}/profile）；不依賴 Indexer 鏡像，與上面的供應商詳細資料分開快取 */
  merchantProfile: (scope: DeploymentScope, address: string) =>
    [ROOT, 'account', ...scopeParts(scope), address.toLowerCase(), 'merchant-profile'] as const,

  /** 這個位址是不是供應商（側欄與主控台入口用）；只問一次 Gateway，結果另存在 sessionStorage */
  providerIdentity: (scope: DeploymentScope, address: string) =>
    [ROOT, 'account', ...scopeParts(scope), address.toLowerCase(), 'provider-identity'] as const,

  providerBalance: (scope: DeploymentScope, address: string) =>
    [ROOT, 'account', ...scopeParts(scope), address.toLowerCase(), 'provider-balance'] as const,

  userMacaroons: (scope: DeploymentScope, address: string, page: number, pageSize: number, status: string) =>
    [ROOT, 'account', ...scopeParts(scope), address.toLowerCase(), 'user-macaroons', page, pageSize, status] as const,

  providerMacaroons: (scope: DeploymentScope, address: string, page: number, pageSize: number) =>
    [ROOT, 'account', ...scopeParts(scope), address.toLowerCase(), 'provider-macaroons', page, pageSize] as const,

  userTransactions: (scope: DeploymentScope, address: string, page: number, pageSize: number) =>
    [ROOT, 'account', ...scopeParts(scope), address.toLowerCase(), 'user-transactions', page, pageSize] as const,

  /** 公開資料：不含帳戶，但仍含部署範圍。 */
  /** q：依商家名稱搜尋（已整理過的字串）；沒有搜尋時不放進鍵，與原本的鍵相同 */
  providers: (scope: DeploymentScope, page: number, pageSize: number, q: string = '') =>
    [ROOT, 'public', ...scopeParts(scope), 'providers', page, pageSize, ...(q === '' ? [] : [q])] as const,

  /** 跨鏈入金（公開資料）：設定、報價、單筆進度。 */
  crossChainConfig: (scope: DeploymentScope) => [ROOT, 'public', ...scopeParts(scope), 'crosschain-config'] as const,
  crossChainQuote: (scope: DeploymentScope, amount: string, mode: string, sourceChainId: number | null = null) =>
    [ROOT, 'public', ...scopeParts(scope), 'crosschain-quote', amount, mode, sourceChainId] as const,
  crossChainDeposit: (scope: DeploymentScope, id: string) =>
    [ROOT, 'public', ...scopeParts(scope), 'crosschain-deposit', id] as const,
  /** 帳戶的跨鏈入金清單。 */
  crossChainDeposits: (scope: DeploymentScope, address: string) =>
    [ROOT, 'account', ...scopeParts(scope), address.toLowerCase(), 'crosschain-deposits'] as const,

  /** 支出委託：擁有者的委託清單（帳戶資料）、單份委託的現行政策（公開資料）、擁有者錢包的 ETH 餘額（鏈上讀取） */
  ownerMandates: (scope: DeploymentScope, address: string) => [ROOT, 'account', ...scopeParts(scope), address.toLowerCase(), 'mandates'] as const,
  mandatePolicy: (scope: DeploymentScope, mandateHash: string, version: number) =>
    [ROOT, 'public', ...scopeParts(scope), 'mandate-policy', mandateHash.toLowerCase(), version] as const,

  /** 資金操作與爭議 */
  userExits: (scope: DeploymentScope, address: string) =>
    [ROOT, 'account', ...scopeParts(scope), address.toLowerCase(), 'user-exits'] as const,
  disputes: (scope: DeploymentScope, address: string, side: 'user' | 'provider', page: number, pageSize: number) =>
    [ROOT, 'account', ...scopeParts(scope), address.toLowerCase(), 'disputes', side, page, pageSize] as const,
  /** 鏈上直接讀取的帳戶狀態（Exit、供應商註冊、錢包 USDC）；來源是鏈的 RPC，不是 Gateway */
  chainAccount: (scope: DeploymentScope, address: string, what: string) =>
    [ROOT, 'account', ...scopeParts(scope), address.toLowerCase(), 'chain', what] as const,
  dispute: (scope: DeploymentScope, id: string) => [ROOT, 'public', ...scopeParts(scope), 'dispute', id] as const,
  settlement: (scope: DeploymentScope, macaroonId: string) => [ROOT, 'public', ...scopeParts(scope), 'settlement', macaroonId] as const,
  gaslessConfig: (scope: DeploymentScope) => [ROOT, 'public', ...scopeParts(scope), 'gasless-config'] as const,
  zapConfig: (scope: DeploymentScope) => [ROOT, 'public', ...scopeParts(scope), 'zap-config'] as const,
  zapQuote: (scope: DeploymentScope, tokenIn: string, amountIn: string, slippageBps: number) =>
    [ROOT, 'public', ...scopeParts(scope), 'zap-quote', tokenIn.toLowerCase(), amountIn, slippageBps] as const,
  userRelayRequests: (scope: DeploymentScope, address: string, page: number, pageSize: number) =>
    [ROOT, 'account', ...scopeParts(scope), address.toLowerCase(), 'relay-requests', page, pageSize] as const,

  relayRequest: (scope: DeploymentScope, id: string) => [ROOT, 'public', ...scopeParts(scope), 'relay-request', id] as const,
  chainPublic: (scope: DeploymentScope, what: string) => [ROOT, 'public', ...scopeParts(scope), 'chain', what] as const,

  /** 錢包帳戶型別（EOA／合約）檢查；資料來自錢包自己的 RPC，不屬於 Gateway 帳戶資料。 */
  walletKind: (chainId: number, address: string) => [ROOT, 'wallet-kind', chainId, address.toLowerCase()] as const,
}

/** 尚未取得部署範圍或帳戶時使用的佔位鍵；對應的查詢一律 disabled，永遠不會有資料。 */
export const DISABLED_KEY = [ROOT, 'disabled'] as const

/** 是否為帳戶資料的鍵。 */
export function isAccountQueryKey(key: readonly unknown[]): boolean {
  return key[0] === ROOT && key[1] === 'account'
}

/** 取出帳戶資料鍵中的地址（小寫）；不是帳戶鍵回傳 null。 */
export function accountOfQueryKey(key: readonly unknown[]): string | null {
  if (!isAccountQueryKey(key)) return null
  const address = key[4]
  return typeof address === 'string' ? address : null
}

/**
 * 是否為「目前帳戶以外」的帳戶資料。切換帳戶或登出時用它挑出要取消與清除的查詢。
 * `currentAddress` 為 null（已登出）時，所有帳戶資料都算。
 */
export function isStaleAccountQueryKey(key: readonly unknown[], currentAddress: string | null): boolean {
  if (!isAccountQueryKey(key)) return false
  if (currentAddress === null) return true
  return accountOfQueryKey(key) !== currentAddress.toLowerCase()
}
