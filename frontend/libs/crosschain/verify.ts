import { t } from '@/libs/i18n'
/**
 * 跨鏈入金送出前的鏈上核對與收據等待（會發出 RPC 請求；純函式在 ./index 與 ./source-router）。
 */
import type { PublicClient } from 'viem'
import { cctpPin } from '../chains'
import { SOURCE_ROUTER_ABI } from '../contracts'
import { FlowError, readClient } from '../onchain'
import { sameAddress } from '../relay'
import { SOLVER_VIEW_ABI } from './index'
import { sourceRouterChainProblems, type BurnTarget } from './source-router'

type Address = `0x${string}`

/**
 * 在目標鏈上核對 Solver 合約：它必須指向目前部署的 Vault 與 Circle 的合約。
 * 以公開 RPC 讀取（此時錢包可能在別的鏈上）。'unreadable'＝讀不到（不是不符），呼叫端同樣不得送出。
 */
export async function verifySolver(args: { destinationChainId: number; solver: string; vault: string }): Promise<'ok' | 'mismatch' | 'unreadable'> {
  const pin = cctpPin(args.destinationChainId)
  const solver = args.solver as Address
  let read: readonly [string, string, string, number]
  try {
    const reader = readClient(args.destinationChainId)
    read = await Promise.all([
      reader.readContract({ address: solver, abi: SOLVER_VIEW_ABI, functionName: 'getVault' }),
      reader.readContract({ address: solver, abi: SOLVER_VIEW_ABI, functionName: 'getUSDC' }),
      reader.readContract({ address: solver, abi: SOLVER_VIEW_ABI, functionName: 'getTokenMessenger' }),
      reader.readContract({ address: solver, abi: SOLVER_VIEW_ABI, functionName: 'localDomain' }),
    ])
  } catch {
    return 'unreadable'
  }
  const ok = sameAddress(read[0], args.vault) && pin !== null && sameAddress(read[1], pin.usdc) && sameAddress(read[2], pin.tokenMessenger) && read[3] === pin.domain
  return ok ? 'ok' : 'mismatch'
}

/** 在來源鏈上核對 SourceRouter；不符或讀不到都拋出 FlowError，呼叫端不得簽名或送出交易。 */
export async function verifySourceRouter(reader: PublicClient, router: string, target: BurnTarget): Promise<void> {
  const address = router as Address
  let read
  try {
    const [usdc, tokenMessenger, destinationDomain, destinationSolver] = await Promise.all([
      reader.readContract({ address, abi: SOURCE_ROUTER_ABI, functionName: 'usdc' }),
      reader.readContract({ address, abi: SOURCE_ROUTER_ABI, functionName: 'tokenMessenger' }),
      reader.readContract({ address, abi: SOURCE_ROUTER_ABI, functionName: 'destinationDomain' }),
      reader.readContract({ address, abi: SOURCE_ROUTER_ABI, functionName: 'destinationSolver' }),
    ])
    read = { usdc, tokenMessenger, destinationDomain, destinationSolver }
  } catch {
    throw new FlowError(t("無法在來源鏈讀取 SourceRouter（RPC 暫時無法連線或位址錯誤），沒有簽名也沒有送出交易。"))
  }
  const problems = sourceRouterChainProblems(read, target)
  if (problems.length > 0) throw new FlowError(t("SourceRouter 與目前的部署不一致，已停止：{0}。", problems.join(t("；"))))
}

/** 憑雜湊向 Gateway 登記跨鏈入金的結果；失敗時款項不會遺失，跨鏈入金頁另提供重試與自行入帳 */
export type RegisterResult = { ok: true } | { ok: false; message: string }

/**
 * 經 SourceRouter 的燒毀（免 gas、跨鏈 Zap）交給跨鏈入金頁追蹤的介面。
 * sourceChainId 是交易所在的來源鏈：登記入金、自行入帳與瀏覽器連結都依它，不依畫面上目前選的來源鏈
 * （重新整理後接續的代送可能屬於另一條來源鏈）。
 */
export interface BurnHandlers {
  /** 交易已送出：記下雜湊，之後任何一步失敗都能憑它接續 */
  onBroadcast: (txHash: string, sourceChainId: number) => void
  /** 交易確定沒有生效（revert 或被取代）：清掉記下的雜湊 */
  onCancelled: () => void
  /** 燒毀已上鏈（或結果未知）：憑雜湊向 Gateway 登記並開始追蹤。登記失敗時回傳 ok: false（不拋出） */
  onBurned: (txHash: string, sourceChainId: number) => Promise<RegisterResult>
}

export type BurnReceipt = { status: 'mined'; txHash: string } | { status: 'reverted' } | { status: 'replaced' }

/**
 * 等待來源鏈的燒毀交易。使用者可能在錢包加速（同一筆交易換 gas 價格，以實際上鏈的雜湊接續）
 * 或取消（換成另一筆交易，這筆入金沒有發生）。RPC 中斷時拋出：結果未知，呼叫端不能當成失敗。
 */
export async function waitForBurn(client: PublicClient, hash: Address): Promise<BurnReceipt> {
  let replacedBy: string | null = null
  const receipt = await client.waitForTransactionReceipt({
    hash,
    onReplaced: (replacement) => {
      replacedBy = replacement.reason
    },
  })
  if (replacedBy !== null && replacedBy !== 'repriced') return { status: 'replaced' }
  if (receipt.status !== 'success') return { status: 'reverted' }
  return { status: 'mined', txHash: receipt.transactionHash }
}
