import { t } from '@/libs/i18n'
/**
 * 「目前使用哪一個錢包」的選擇規則（TASK-FE-A2）。純函式，可直接以 node 測試。
 *
 * 依據（@privy-io/react-auth 1.99.1，讀自安裝版本的 dist 原始碼與型別註解）：
 * - `useWallets().wallets` 是「所有已連線的錢包」，不等於「登入者的錢包」：瀏覽器裡先前連過的注入式錢包
 *   會自動重連，即使使用者這次是用 Email 登入。
 * - 排序由 ConnectorManager.wallets 決定：依 `connectedAt` 由新到舊，之後把已棄用的
 *   `setActiveWallet()` 指定的地址移到最前面。所以 `wallets[0]` 的意思是「最近連線者」，
 *   不是「使用者選用者」。例：Email 使用者的嵌入式錢包建立後，若 MetaMask 較晚完成自動重連，
 *   `wallets[0]` 會是 MetaMask。
 * - 每個 connector（一個錢包來源）只會回報一個帳戶：錢包自己目前選用的帳戶（`eth_accounts[0]`）。
 *   在 MetaMask 內切換帳戶時，該 connector 的錢包會被換成新帳戶並取得新的 `connectedAt`。
 * - Privy 另外匯出一個未附文件的 `useActiveWallet`，它綁定 Privy 自家的 wallets-pill 對話框元件，
 *   本專案沒有使用該元件，因此不採用。`usePrivy().setActiveWallet` 已標示棄用，同樣不採用。
 *
 * 先決定「哪些錢包算是登入者的」（ownedWallets，2026-12-03）：
 *   - 只要有任何錢包已連結到目前的登入者（Email 登入者的嵌入式錢包、Wallet 登入者登入用的錢包），
 *     就只列出已連結的錢包。瀏覽器裡先前連過、自動重連的外部錢包（例如上次用 WalletConnect 連的 MetaMask）
 *     屬於別的身分：不列在選單、不能選，也不會成為目前使用的錢包。否則 Email 登入後可以改用另一個身分簽名。
 *   - 沒有任何已連結的錢包在線時（Wallet 登入後在錢包內切到另一個帳戶），才列出未連結的錢包，維持下面第 4 點。
 *
 * 再從這些錢包中決定目前使用哪一個，順序如下：
 *   1. 使用者在導覽列明確選擇的錢包「來源」（connector）。以來源而非地址記錄，
 *      這樣使用者在該錢包內切換帳戶時，畫面會跟著換到新帳戶。
 *   2. 沒有明確選擇時，採用 Privy 定義的主要錢包 `usePrivy().user.wallet`（型別註解：
 *      「most recently linked wallet … the wallet that will be used for transactions and signing
 *      if it is connected」），前提是它目前已連線且已連結到登入者。
 *      Email 登入者會得到嵌入式錢包，Wallet 登入者會得到登入時使用的錢包；這個結果不受連線先後影響。
 *   3. 主要錢包未連線時，採用其他「已連結到目前登入者」的錢包（`linked`）。
 *   4. 沒有任何已連結的錢包時（例如 Wallet 登入後在錢包內切到另一個帳戶），採用最近連線的錢包。
 *   同一層有多個候選時，取 `connectedAt` 最新者；這裡自行比較時間，不依賴陣列順序。
 */

export interface WalletCandidate {
  address: string
  walletClientType: string
  connectorType: string
  connectedAt: number
  linked: boolean
}

/**
 * 屬於登入者的錢包（見檔頭）：有任何已連結的錢包時只留已連結的；一個都沒有時全部保留
 * （Wallet 登入後在錢包內切到未連結的帳戶）。嵌入式錢包一定屬於登入者。
 */
export function ownedWallets<T extends WalletCandidate>(candidates: T[]): T[] {
  const owned = candidates.filter((wallet) => wallet.linked || wallet.walletClientType === 'privy')
  return owned.length > 0 ? owned : candidates
}

/** 錢包來源的識別：同一個來源在帳戶切換前後保持不變。 */
export function walletSourceKey(wallet: Pick<WalletCandidate, 'walletClientType' | 'connectorType'>): string {
  return `${wallet.walletClientType}:${wallet.connectorType}`
}

function mostRecent<T extends WalletCandidate>(wallets: T[]): T | null {
  let best: T | null = null
  for (const wallet of wallets) {
    if (best === null || wallet.connectedAt > best.connectedAt) best = wallet
  }
  return best
}

export interface WalletPreference {
  /** 使用者明確選擇的錢包來源（walletSourceKey）；沒有選擇時為 null。 */
  preferredSourceKey: string | null
  /** Privy `user.wallet.address`；沒有時為 null。 */
  primaryAddress: string | null
}

export function selectActiveWallet<T extends WalletCandidate>(candidates: T[], preference: WalletPreference): T | null {
  if (candidates.length === 0) return null
  const { preferredSourceKey, primaryAddress } = preference
  if (preferredSourceKey !== null) {
    const preferred = mostRecent(candidates.filter((wallet) => walletSourceKey(wallet) === preferredSourceKey))
    if (preferred) return preferred
  }
  if (primaryAddress !== null) {
    const target = primaryAddress.toLowerCase()
    const primary = mostRecent(candidates.filter((wallet) => wallet.linked && wallet.address.toLowerCase() === target))
    if (primary) return primary
  }
  const linked = mostRecent(candidates.filter((wallet) => wallet.linked))
  if (linked) return linked
  return mostRecent(candidates)
}

/** 使用者在錢包內按下拒絕（EIP-1193 code 4001，或各錢包常見的訊息）。拒絕不是錯誤。 */
export function isUserRejection(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false
  const record = error as Record<string, unknown>
  if (record.code === 4001 || record.code === 'ACTION_REJECTED') return true
  const message = typeof record.message === 'string' ? record.message : ''
  return /user rejected|user denied|rejected the request|user cancel/i.test(message)
}

export type AccountKind = 'eoa' | 'contract' | 'unknown'

/**
 * 依 `eth_getCode` 的結果判斷帳戶型別（D12：本階段只支援 EOA，不支援 ERC-1271 合約錢包）。
 * - `0x`：EOA。
 * - `0xef0100` ＋ 20 bytes：EIP-7702 委派標記。帳戶仍由私鑰以 ECDSA 簽名，視為 EOA。
 * - 其他非空程式碼：合約錢包。
 * - 無法判讀：unknown（不做任何宣稱）。
 */
export function classifyAccountCode(code: unknown): AccountKind {
  if (typeof code !== 'string' || !/^0x[0-9a-fA-F]*$/.test(code)) return 'unknown'
  if (code === '0x') return 'eoa'
  if (/^0xef0100[0-9a-fA-F]{40}$/i.test(code)) return 'eoa'
  return 'contract'
}

export const EOA_CHECK_FAILED_MESSAGE = '無法確認這個錢包是 EOA（讀取帳戶程式碼失敗），沒有簽名。請確認錢包的網路連線後再試。'
export const CONTRACT_WALLET_MESSAGE = '此錢包是合約錢包。本階段只支援 EOA，不支援 ERC-1271 合約簽名（D12），沒有簽名。'

/**
 * 簽名前的帳戶型別確認（D12、FP-10）：只有確定是 EOA 才放行；合約錢包與「無法判讀」都不放行。
 * `request` 是錢包在「要簽名的那條鏈」上的 EIP-1193 request（合約錢包的程式碼是逐鏈部署的，
 * 所以必須在切換到目標鏈之後才查）。嵌入式錢包必為 EOA，由呼叫端略過。
 * 不符時拋出 Error（訊息已是中文）。
 */
export async function confirmEoa(
  request: (args: { method: string; params?: unknown[] }) => Promise<unknown>,
  address: string
): Promise<void> {
  let kind: AccountKind
  try {
    kind = classifyAccountCode(await request({ method: 'eth_getCode', params: [address, 'latest'] }))
  } catch {
    kind = 'unknown'
  }
  if (kind === 'contract') throw new Error(t(CONTRACT_WALLET_MESSAGE))
  if (kind !== 'eoa') throw new Error(t(EOA_CHECK_FAILED_MESSAGE))
}
