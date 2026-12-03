import { t, lazy } from '@/libs/i18n'
/**
 * 送出交易前的鏈上核對與錯誤訊息。
 *
 * 合約位址來自 Gateway 的 `GET /meta`，或建置時釘選的 NEXT_PUBLIC_DEPLOYMENT（有釘選時 meta 必須與之完全一致，
 * Gateway 停機時直接使用釘選值，見 libs/environment.ts）。送出任何交易或授權（approve）之前，先在鏈上核對這些合約彼此一致：
 * Vault 的 USDC、ExitManager／Registry／DepositRouter 指向的 Vault、Registry 的質押代幣與爭議合約。
 * 已知鏈另以 Circle 公布的 USDC 位址核對。這擋得住「Gateway 回報的位址彼此兜不起來」，
 * 但擋不住整組位址都被換成另一套一致的假合約；沒有釘選時，Vault 位址本身仍信任 Gateway（畫面已揭露），
 * DepositRouter 只以它自己回報的 vault()／usdc() 核對，任何合約都能偽造（F-2），所以有釘選時 Router 也必須等於釘選值。
 */
import {
  createPublicClient,
  http,
  BaseError,
  ContractFunctionRevertedError,
  ContractFunctionZeroDataError,
  type Chain,
  type PublicClient,
} from 'viem'
import { ApiError, describeApiError, isApiError, isRateLimited } from './api/errors'
import type { MetaContracts } from './api/types'
import { cctpPin, getKnownChain } from './chains'
import { DEPOSIT_ROUTER_ABI, DISPUTE_ABI, EXIT_MANAGER_ABI, REGISTRY_ABI, VAULT_ABI } from './contracts'
import { sameAddress } from './relay'
import { isUserRejection } from './wallet-select'

type Address = `0x${string}`

/** 會直接顯示給使用者的流程錯誤（訊息已是中文）。 */
export class FlowError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'FlowError'
  }
}

const readers = new Map<number, PublicClient>()

/** 以鏈的公開 RPC 讀取（不經過錢包）；唯讀檢視與未連線時也能使用。 */
export function readClient(chainId: number): PublicClient {
  const existing = readers.get(chainId)
  if (existing) return existing
  const chain: Chain | null = getKnownChain(chainId)
  if (!chain) throw new FlowError(t("前端沒有 chainId {0} 的鏈設定", chainId))
  const client = createPublicClient({ chain, transport: http() }) as PublicClient
  readers.set(chainId, client)
  return client
}

export interface DeploymentCheck {
  registry?: boolean
  exitManager?: boolean
  dispute?: boolean
  router?: string | null
}

/**
 * 核對部署的合約彼此一致；有任何不符即拋出 FlowError，呼叫端不得送出交易。
 * 回傳鏈上讀到的 USDC 位址（之後的 approve 一律用這個值）。
 */
export async function verifyDeployment(
  reader: PublicClient,
  chainId: number,
  contracts: MetaContracts,
  need: DeploymentCheck = {}
): Promise<{ usdc: Address }> {
  const problems: string[] = []
  const vault = contracts.vault as Address
  let usdc: Address
  try {
    usdc = (await reader.readContract({ address: vault, abi: VAULT_ABI, functionName: 'getUSDCAddress' })) as Address
  } catch {
    throw new FlowError(t("無法在鏈上讀取 Vault（RPC 暫時無法連線或位址錯誤），沒有送出任何交易。"))
  }
  if (contracts.usdc && !sameAddress(usdc, contracts.usdc)) problems.push(t("Vault 的 USDC 與 Gateway 回報的不同"))
  const pin = cctpPin(chainId)
  if (pin && !sameAddress(usdc, pin.usdc)) problems.push(t("Vault 的 USDC 不是 Circle 公布的 USDC"))

  try {
    if (need.exitManager) {
      if (!contracts.exitManager) problems.push(t("Gateway 沒有回報 ExitManager 位址"))
      else {
        const v = await reader.readContract({ address: contracts.exitManager as Address, abi: EXIT_MANAGER_ABI, functionName: 'getVault' })
        if (!sameAddress(v, vault)) problems.push(t("ExitManager 指向的 Vault 與目前的部署不同"))
      }
    }
    if (need.registry || need.dispute) {
      if (!contracts.registry) problems.push(t("Gateway 沒有回報 Registry 位址"))
      else {
        const registry = contracts.registry as Address
        const [v, token, dispute] = await Promise.all([
          reader.readContract({ address: registry, abi: REGISTRY_ABI, functionName: 'getVault' }),
          reader.readContract({ address: registry, abi: REGISTRY_ABI, functionName: 'getStakeToken' }),
          reader.readContract({ address: registry, abi: REGISTRY_ABI, functionName: 'getDisputeContract' }),
        ])
        if (!sameAddress(v, vault)) problems.push(t("Registry 指向的 Vault 與目前的部署不同"))
        if (!sameAddress(token, usdc)) problems.push(t("Registry 的質押代幣不是 Vault 的 USDC"))
        if (need.dispute) {
          if (!contracts.dispute) problems.push(t("Gateway 沒有回報爭議合約位址"))
          else if (!sameAddress(dispute, contracts.dispute)) problems.push(t("Registry 登記的爭議合約與 Gateway 回報的不同"))
        }
      }
    }
    if (need.router !== undefined) {
      if (!need.router) problems.push(t("Gateway 沒有回報 DepositRouter 位址"))
      else {
        const router = need.router as Address
        const [v, u] = await Promise.all([
          reader.readContract({ address: router, abi: DEPOSIT_ROUTER_ABI, functionName: 'vault' }),
          reader.readContract({ address: router, abi: DEPOSIT_ROUTER_ABI, functionName: 'usdc' }),
        ])
        if (!sameAddress(v, vault)) problems.push(t("DepositRouter 指向的 Vault 與目前的部署不同"))
        if (!sameAddress(u, usdc)) problems.push(t("DepositRouter 的 USDC 與 Vault 的不同"))
      }
    }
  } catch (error) {
    if (error instanceof FlowError) throw error
    throw new FlowError(t("無法在鏈上核對合約設定（RPC 暫時無法連線），沒有送出任何交易。"))
  }

  if (problems.length > 0) {
    throw new FlowError(t("合約設定與目前的部署不一致，已停止，沒有送出任何交易：{0}。", problems.join(t("；"))))
  }
  return { usdc }
}

/** 讀爭議合約前的保險：DISPUTE_ABI 只在 verifyDeployment({ dispute: true }) 通過後使用。 */
export { DISPUTE_ABI }

function causeChain(error: unknown): unknown[] {
  const chain: unknown[] = []
  let current: unknown = error
  for (let i = 0; i < 6 && current; i++) {
    chain.push(current)
    current = (current as { cause?: unknown }).cause
  }
  return chain
}

/**
 * 呼叫的函式在這個合約上不存在（舊版部署）：合約 revert 或回傳空資料。RPC 連線錯誤不算（回傳 false，呼叫端應視為讀取失敗）。
 */
export function isMissingContractFunction(error: unknown): boolean {
  if (!(error instanceof BaseError)) return false
  return error.walk((e) => e instanceof ContractFunctionRevertedError || e instanceof ContractFunctionZeroDataError) !== null
}

/** 合約自訂錯誤的中文說明（常見者）；其餘顯示錯誤名稱。 */
const REVERT_MESSAGES: Record<string, string> = lazy(() => ({
  Exit__ExitAlreadyActive: t("已有進行中的 Exit"),
  Exit__AmountExceedsBalance: t("金額超過 Vault 中的可用餘額"),
  Exit__ChallengePeriodNotPassed: t("尚未到可領取時間"),
  Exit__NothingToClaim: t("目前沒有可領取的金額"),
  Exit__NoActiveExit: t("沒有進行中的 Exit"),
  Exit__TooManyItems: t("一次要釋放的挑戰項目太多（每筆交易最多 500 筆）"),
  Exit__ChallengePeriodEnded: t("這筆 Exit 的挑戰期已結束"),
  Exit__DebtResolvesBeforeClaim: t("這張憑證的結算期限早於 Exit 的可領取時間，不需要挑戰"),
  Exit__InvalidUserSignature: t("憑證上的使用者簽名無效"),
  Exit__InvalidGatewaySignature: t("憑證上的 Gateway 附署無效（或附署者已不在名單上）"),
  Exit__NotAuthUser: t("憑證的付款人不是這筆 Exit 的帳戶"),
  Exit__WrongChain: t("憑證屬於另一條鏈"),
  Registry__StakeTooLow: t("質押金額低於最低要求"),
  Registry__AlreadyRegistered: t("此地址已經註冊"),
  Registry__NotRegistered: t("此地址尚未註冊"),
  Registry__InCooldown: t("冷卻期中不能重新啟用"),
  Registry__AlreadyInCooldown: t("已經在解質押冷卻期中"),
  Registry__CooldownNotFinished: t("冷卻期尚未結束"),
  Registry__HasActiveDisputes: t("仍有進行中的爭議"),
  Registry__DisputeWindowOpen: t("最後一筆結算的爭議窗口尚未結束"),
  Registry__PendingCompensation: t("還有尚未領取的雙簽補償，領取後才能取回質押"),
  Registry__InvalidPubKeyLength: t("公鑰長度必須是 32 bytes"),
  Dispute__NotSettled: t("這張憑證尚未在鏈上結算"),
  Dispute__NotSettlementUser: t("只有付款的使用者可以開啟爭議"),
  Dispute__AmountExceedsSettled: t("爭議金額超過可爭議的上限"),
  Dispute__DisputeWindowPassed: t("已超過 72 小時的爭議窗口"),
  Dispute__MacaroonAlreadyDisputed: t("這張憑證已經有爭議"),
  Vault__ContractPaused: t("Vault 目前暫停出入金"),
}))

/** 把任何錯誤轉成一行中文說明。 */
export function flowErrorMessage(error: unknown): string {
  if (error instanceof FlowError) return error.message
  if (isRateLimited(error)) {
    // 流程不會自動重送（查詢才會），要請使用者自己再按一次
    const wait = (error as ApiError).retryAfterSec
    return wait !== null ? t("請求過於頻繁，請 {0} 秒後再試一次", wait) : t("請求過於頻繁，請稍後再試一次")
  }
  if (isApiError(error)) return describeApiError(error as ApiError)
  if (causeChain(error).some(isUserRejection)) return t("你在錢包中取消了這個操作，沒有送出任何交易。")
  if (error instanceof BaseError) {
    const revert = error.walk((e) => e instanceof ContractFunctionRevertedError)
    if (revert instanceof ContractFunctionRevertedError) {
      const name = revert.data?.errorName
      if (name) return t("合約拒絕了這筆交易：{0}", REVERT_MESSAGES[name] ?? name)
      if (revert.reason) return t("合約拒絕了這筆交易：{0}", revert.reason)
    }
    return error.shortMessage.slice(0, 240)
  }
  if (error instanceof Error && error.message) return error.message.slice(0, 240)
  return t("發生未預期的錯誤")
}
