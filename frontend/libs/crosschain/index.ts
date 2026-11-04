import { t } from '@/libs/i18n'
/**
 * 跨鏈入金的純函式（規格 v3 §12）：金額解析、hookData 編碼、intentId、進度步驟。
 * 不含任何 React 或網路請求，可直接以 node 測試。金額一律以 BigInt（USDC 最小單位）計算。
 *
 * 來源鏈的燒毀交易由使用者的錢包送出：
 *   TokenMessengerV2.depositForBurnWithHook(amount, 目標 domain, Solver 合約, USDC, Solver 合約, maxFee, minFinalityThreshold, hookData)
 * mintRecipient 與 destinationCaller 都是目標鏈的 Solver 合約；hookData = abi.encode(受益人, salt)。
 * 受益人只來自這筆已燒毀的訊息，Gateway、Solver 與代送交易的人都不能更改。
 */
import { encodeAbiParameters, keccak256 } from 'viem'
import type { CrossChainConfig, CrossChainDeposit, CrossChainPhase } from '../api/types'
import { cctpPin, isLocalChain } from '../chains'
import type { PinnedDeployment } from '../config'
import { USDC_DECIMALS } from '../format'
import { sameAddress } from '../relay'

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/
const BYTES32_RE = /^0x[0-9a-fA-F]{64}$/

/**
 * 把使用者輸入的 USDC 金額（十進位字串）轉成最小單位。
 * 不接受負數、科學記號、超過 6 位小數或空字串；不經過浮點數。
 */
export function parseUsdcInput(text: string): bigint | null {
  const value = text.trim()
  if (!/^\d{1,15}(\.\d{0,6})?$/.test(value)) return null
  const [whole, fraction = ''] = value.split('.')
  // 以字串組合再轉 BigInt（專案的編譯目標不支援 BigInt 字面值與 ** 運算）
  return BigInt(`${whole}${fraction.padEnd(USDC_DECIMALS, '0')}`)
}

/** 地址 → 左側補零的 bytes32（CCTP 的 mintRecipient／destinationCaller 格式）。 */
export function addressToBytes32(address: string): `0x${string}` {
  if (!ADDRESS_RE.test(address)) throw new Error(t("地址格式錯誤"))
  return `0x${'0'.repeat(24)}${address.slice(2).toLowerCase()}`
}

/** 每筆入金使用新的隨機 salt，讓內容相同的兩筆入金有不同的 intentId。 */
export function randomSalt(): `0x${string}` {
  const bytes = new Uint8Array(32)
  globalThis.crypto.getRandomValues(bytes)
  return `0x${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`
}

/** hookData = abi.encode(address beneficiary, bytes32 salt)，固定 64 bytes。 */
export function encodeHookData(beneficiary: string, salt: string): `0x${string}` {
  if (!ADDRESS_RE.test(beneficiary)) throw new Error(t("受益人地址格式錯誤"))
  if (/^0x0{40}$/.test(beneficiary)) throw new Error(t("受益人不可為零地址"))
  if (!BYTES32_RE.test(salt)) throw new Error(t("salt 必須是 32 bytes"))
  return `${addressToBytes32(beneficiary)}${salt.slice(2).toLowerCase()}`
}

/** 與鏈上 Solver.computeIntentId 相同的算法。 */
export function computeIntentId(args: {
  chainId: number
  solver: string
  sourceDomain: number
  depositor: string
  beneficiary: string
  amount: bigint
  maxFee: bigint
  salt: string
}): `0x${string}` {
  return keccak256(
    encodeAbiParameters(
      [
        { type: 'uint256' },
        { type: 'address' },
        { type: 'uint32' },
        { type: 'bytes32' },
        { type: 'address' },
        { type: 'uint256' },
        { type: 'uint256' },
        { type: 'bytes32' },
      ],
      [
        BigInt(args.chainId),
        args.solver as `0x${string}`,
        args.sourceDomain,
        addressToBytes32(args.depositor),
        args.beneficiary as `0x${string}`,
        args.amount,
        args.maxFee,
        args.salt as `0x${string}`,
      ]
    )
  )
}

/** 以 bps 計算費用（無條件捨去，與合約相同）。 */
export function bpsOf(amount: bigint, bps: number): bigint {
  return (amount * BigInt(bps)) / BigInt(10_000)
}

// ── 進度 ────────────────────────────────────────────────────────────────────

export type StepState = 'done' | 'active' | 'pending' | 'failed'

export interface DepositStep {
  key: 'source' | 'vault' | 'ledger' | 'reimburse'
  state: StepState
}

// REORGED 不是終態：交易重新被納入後會恢復
const TERMINAL_PHASES: readonly CrossChainPhase[] = ['COMPLETED', 'UNSUPPORTED', 'NEEDS_ATTENTION']

/** 進度不會再變化（停止輪詢）。 */
export function isTerminalPhase(phase: CrossChainPhase): boolean {
  return TERMINAL_PHASES.includes(phase)
}

/**
 * 把 Gateway 回報的進度拆成畫面上的步驟。四件事分開呈現，前一步完成不代表後一步完成：
 *   source     來源鏈交易達到確認數
 *   vault      Vault 在目標鏈入帳（Solver 墊付，或 Circle 證明後直接入帳）
 *   ledger     Gateway 帳本已反映（之後才能用這筆餘額取得憑證）
 *   reimburse  Solver 收到 CCTP 款項（只有墊付的入金才有這一步；與使用者的餘額無關）
 */
export function depositSteps(deposit: CrossChainDeposit): DepositStep[] {
  const failed = deposit.phase === 'REORGED' || deposit.phase === 'UNSUPPORTED'
  const sourceDone = !failed && deposit.phase !== 'SOURCE_PENDING'
  const vaultDone = deposit.credit.onChain
  const ledgerDone = deposit.credit.ledgerApplied
  const steps: DepositStep[] = [
    { key: 'source', state: failed ? 'failed' : sourceDone ? 'done' : 'active' },
    { key: 'vault', state: vaultDone ? 'done' : sourceDone ? 'active' : 'pending' },
    { key: 'ledger', state: ledgerDone ? 'done' : vaultDone ? 'active' : 'pending' },
  ]
  if (deposit.path === 'SOLVER') {
    const reimbursed = deposit.settlement.outcome === 'REIMBURSED'
    steps.push({ key: 'reimburse', state: reimbursed ? 'done' : 'active' })
  }
  return steps
}

/**
 * 使用者可否自行送出 Solver.settle（Gateway 的轉送者沒有在運作時的退路）。
 * 條件：CCTP 訊息尚未在目標鏈被接收，且這筆入金沒有失效。
 * 不以 Gateway 回報的來源鏈確認數為條件：Gateway 的來源鏈監看停止時確認數不會更新，而這正是需要退路的時候。
 * 實際能否送出取決於 Circle 是否已出具證明，按下時才查。
 */
export function canSelfSettle(deposit: CrossChainDeposit): boolean {
  if (deposit.settlement.received) return false
  return (
    deposit.phase === 'SOURCE_PENDING' ||
    deposit.phase === 'SOURCE_CONFIRMED' ||
    deposit.phase === 'CREDITED_ON_CHAIN' ||
    deposit.phase === 'CREDITED'
  )
}

// ── 設定核對 ────────────────────────────────────────────────────────────────

/**
 * 送出交易前，核對 Gateway 回報的跨鏈設定。回傳問題清單；非空時不得送出任何交易。
 *
 *   - 目標鏈與 Vault 必須就是目前畫面所屬的部署（`GET /meta`）。
 *   - 來源鏈的 TokenMessenger、USDC 與 CCTP domain 必須與前端固定的 Circle 位址一致（本機測試鏈除外）。
 *
 * 這擋不住「Gateway 給了一個假的 Solver 合約位址」；Solver 位址另以目標鏈上的讀取核對（見入金頁）。
 */
export function crossChainConfigProblems(
  config: Extract<CrossChainConfig, { enabled: true }>,
  scope: { chainId: number; vault: string }
): string[] {
  const problems: string[] = []
  if (config.destination.chainId !== scope.chainId) problems.push(t("跨鏈設定的目標鏈與目前的部署不同"))
  if (!sameAddress(config.destination.vault, scope.vault)) problems.push(t("跨鏈設定的 Vault 與目前的部署不同"))
  const destPin = cctpPin(config.destination.chainId)
  if (destPin) {
    if (destPin.domain !== config.destination.domain) problems.push(t("目標鏈的 CCTP domain 與 Circle 公布的不同"))
    if (!sameAddress(destPin.usdc, config.destination.usdc)) problems.push(t("目標鏈的 USDC 位址與 Circle 公布的不同"))
  } else if (!isLocalChain(config.destination.chainId)) {
    problems.push(t("前端沒有目標鏈的 Circle 合約位址可供核對"))
  }
  for (const source of config.sources) {
    const pin = cctpPin(source.chainId)
    if (!pin) {
      if (!isLocalChain(source.chainId)) problems.push(t("前端沒有來源鏈 {0} 的 Circle 合約位址可供核對", source.chainId))
      continue
    }
    if (pin.domain !== source.domain) problems.push(t("來源鏈 {0} 的 CCTP domain 與 Circle 公布的不同", source.chainId))
    if (!sameAddress(pin.tokenMessenger, source.tokenMessenger)) {
      problems.push(t("來源鏈 {0} 的 TokenMessenger 位址與 Circle 公布的不同", source.chainId))
    }
    if (!sameAddress(pin.usdc, source.usdc)) problems.push(t("來源鏈 {0} 的 USDC 位址與 Circle 公布的不同", source.chainId))
  }
  return problems
}

/**
 * 有釘選部署位址（NEXT_PUBLIC_DEPLOYMENT）時，Gateway 回報的跨鏈設定必須與釘選值一致。
 * 只在鏈上核對 Solver 指向的 Vault 不夠：假的 Solver 一樣能回報真的 Vault 與 Circle 合約，
 * 而燒毀的 USDC 會鑄給 mintRecipient（Solver）。沒有釘選時回傳空陣列（維持原行為並由畫面揭露）。
 */
export function pinnedCrossChainProblems(config: Extract<CrossChainConfig, { enabled: true }>, pin: PinnedDeployment | null): string[] {
  if (!pin) return []
  const x = pin.crosschain
  if (!x) return [t("建置時沒有釘選跨鏈設定（Solver 位址），無法核對 Gateway 回報的 Solver")]
  const problems: string[] = []
  if (config.destination.chainId !== pin.chainId) problems.push(t("跨鏈設定的目標鏈與釘選的不同"))
  if (!sameAddress(config.destination.solver, x.solver)) problems.push(t("Gateway 回報的 Solver 與建置時釘選的不同"))
  const source = config.sources[0]
  if (!source) problems.push(t("Gateway 沒有回報來源鏈"))
  else {
    if (source.chainId !== x.sourceChainId) problems.push(t("來源鏈與建置時釘選的不同"))
    if (source.domain !== x.sourceDomain) problems.push(t("來源鏈的 CCTP domain 與建置時釘選的不同"))
    if (!sameAddress(source.tokenMessenger, x.sourceTokenMessenger)) problems.push(t("來源鏈的 TokenMessenger 與建置時釘選的不同"))
  }
  return problems
}

// ── 自行送出入帳交易（Gateway 停機時的退路；FIX_PLAN FP-3、N-8）────────────────

const TX_HASH_RE = /^0x[0-9a-fA-F]{64}$/

/** 手動輸入的來源鏈交易雜湊：0x ＋ 64 個十六進位字元（前後空白忽略）；不符回傳 null。 */
export function parseTxHashInput(text: string): `0x${string}` | null {
  const value = typeof text === 'string' ? text.trim() : ''
  return TX_HASH_RE.test(value) ? (value.toLowerCase() as `0x${string}`) : null
}

export interface SelfSettleConfig {
  destinationChainId: number
  /** 目標鏈的 Solver：settle 的對象，也是 Circle 訊息的 mintRecipient */
  solver: string
  sourceChainId: number
  sourceDomain: number
  /** Circle 證明服務（Iris）；沒有時只能改用指令列取得證明 */
  attestationApi: string | null
  /** 參數來自 Gateway 的 /crosschain/config 或建置時的釘選 */
  origin: 'gateway' | 'pinned'
}

/**
 * 自行入帳需要的參數。優先用 Gateway 的跨鏈設定（呼叫端須已確認它通過 crossChainConfigProblems 與
 * pinnedCrossChainProblems）；Gateway 停機或設定取不到時改用建置時釘選的值。兩者都沒有回傳 null。
 */
export function selfSettleConfig(
  gateway: Extract<CrossChainConfig, { enabled: true }> | null,
  pin: PinnedDeployment | null
): SelfSettleConfig | null {
  const pinned = pin?.crosschain ?? null
  const source = gateway?.sources[0] ?? null
  if (gateway && source) {
    return {
      destinationChainId: gateway.destination.chainId,
      solver: gateway.destination.solver,
      sourceChainId: source.chainId,
      sourceDomain: source.domain,
      attestationApi: gateway.attestationApi ?? pinned?.irisUrl ?? null,
      origin: 'gateway',
    }
  }
  if (pin && pinned) {
    return {
      destinationChainId: pin.chainId,
      solver: pinned.solver,
      sourceChainId: pinned.sourceChainId,
      sourceDomain: pinned.sourceDomain,
      attestationApi: pinned.irisUrl,
      origin: 'pinned',
    }
  }
  return null
}

export type SelfSettleTxHash =
  | { ok: true; txHash: `0x${string}`; origin: 'manual' | 'gateway' | 'flow' | 'session' }
  | { ok: false; error: string }
  | null

/**
 * 決定要用哪一筆來源鏈交易：手動輸入（有填就以它為準，格式錯誤即報錯）→ Gateway 的入金紀錄 →
 * 本頁剛送出的交易 → sessionStorage 保存的雜湊（N-8：Gateway 停機後重新整理，入金紀錄拿不到時仍可接續）。
 */
export function selfSettleTxHash(args: { manual: string; deposit: string | null; flow: string | null; session: string | null }): SelfSettleTxHash {
  if (args.manual.trim() !== '') {
    const manual = parseTxHashInput(args.manual)
    return manual ? { ok: true, txHash: manual, origin: 'manual' } : { ok: false, error: t("交易雜湊必須是 0x 開頭的 64 個十六進位字元") }
  }
  const candidates: [string | null, 'gateway' | 'flow' | 'session'][] = [
    [args.deposit, 'gateway'],
    [args.flow, 'flow'],
    [args.session, 'session'],
  ]
  for (const [value, origin] of candidates) {
    const txHash = value ? parseTxHashInput(value) : null
    if (txHash) return { ok: true, txHash, origin }
  }
  return null
}

export interface SelfSettleRequest {
  attestationApi: string
  sourceDomain: number
  txHash: `0x${string}`
  /** Solver 的 bytes32 形式：只取鑄給它的 Circle 訊息 */
  mintRecipient: `0x${string}`
  solver: `0x${string}`
  destinationChainId: number
}

/** 組出向 Circle 取證明並送出 Solver.settle 的參數；缺少證明服務網址時回傳錯誤（改用指令列）。 */
export function selfSettleRequest(config: SelfSettleConfig, txHash: `0x${string}`): { ok: true; request: SelfSettleRequest } | { ok: false; error: string } {
  if (!config.attestationApi) return { ok: false, error: t("沒有 Circle 證明服務（Iris）的網址，無法在網頁取得證明；請改用下方的指令列方式。") }
  return {
    ok: true,
    request: {
      attestationApi: config.attestationApi,
      sourceDomain: config.sourceDomain,
      txHash,
      mintRecipient: addressToBytes32(config.solver),
      solver: config.solver as `0x${string}`,
      destinationChainId: config.destinationChainId,
    },
  }
}

/** Solver 合約的唯讀函式：在目標鏈上核對它確實指向目前部署的 Vault 與 Circle 的合約 */
export const SOLVER_VIEW_ABI = [
  { type: 'function', name: 'getVault', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { type: 'function', name: 'getUSDC', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { type: 'function', name: 'getTokenMessenger', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { type: 'function', name: 'localDomain', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint32' }] },
] as const

// ── 合約 ABI（只含本頁使用的函式）──────────────────────────────────────────

export const ERC20_ABI = [
  {
    type: 'function',
    name: 'balanceOf',
    stateMutability: 'view',
    inputs: [{ name: 'account', type: 'address' }],
    outputs: [{ type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'allowance',
    stateMutability: 'view',
    inputs: [
      { name: 'owner', type: 'address' },
      { name: 'spender', type: 'address' },
    ],
    outputs: [{ type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'approve',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'spender', type: 'address' },
      { name: 'amount', type: 'uint256' },
    ],
    outputs: [{ type: 'bool' }],
  },
] as const

export const TOKEN_MESSENGER_V2_ABI = [
  {
    type: 'function',
    name: 'depositForBurnWithHook',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'amount', type: 'uint256' },
      { name: 'destinationDomain', type: 'uint32' },
      { name: 'mintRecipient', type: 'bytes32' },
      { name: 'burnToken', type: 'address' },
      { name: 'destinationCaller', type: 'bytes32' },
      { name: 'maxFee', type: 'uint256' },
      { name: 'minFinalityThreshold', type: 'uint32' },
      { name: 'hookData', type: 'bytes' },
    ],
    outputs: [],
  },
] as const

export const SOLVER_SETTLE_ABI = [
  {
    type: 'function',
    name: 'settle',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'message', type: 'bytes' },
      { name: 'attestation', type: 'bytes' },
    ],
    outputs: [{ name: 'intentId', type: 'bytes32' }],
  },
] as const
