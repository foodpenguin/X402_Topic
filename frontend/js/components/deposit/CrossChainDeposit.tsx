'use client'
import { t, tn } from '@/libs/i18n'

/**
 * 跨鏈入金（規格 v3 §12）：在來源鏈燒毀 USDC，由 Solver 墊付或在 Circle 證明後入帳到目標鏈的 Vault。
 *
 * 這是本前端第一個會送出交易的頁面。原則：
 * - 交易由使用者的錢包簽名送出；Gateway 不經手資金，也不需要任何簽名。
 * - 受益人固定為目前連線的地址，寫在燒毀交易的 hookData 內；之後沒有人能更改。
 * - 金額一律以 BigInt（USDC 最小單位）計算。報價來自 Gateway，實際入帳以鏈上為準。
 * - 四件事分開顯示：來源鏈確認、Vault 鏈上入帳、Gateway 帳本同步、Solver 取回資金。
 *   「交易已送出」不等於「已入帳」；「鏈上已入帳」不等於「帳本已反映」。
 * - 送出後交易雜湊立即存入 localStorage（libs/pending-store.ts，7 天過期）：重新整理或關掉分頁後回來，都憑雜湊向 Gateway 登記並接續進度。
 *   本機沒有紀錄時（換了瀏覽器或裝置），自動顯示入金紀錄中最新一筆 24 小時內、尚未完成的入金；Gateway 上有進行中的
 *   免 gas 代送時切到免 gas 並接續，避免使用者看不到進度而再簽一次（libs/resume.ts；2026-12-02 真人測試 2.5）。
 * - Gateway 沒有代送入帳交易時，使用者可取得 Circle 的證明後自行送出（selfSettle）。
 *   Gateway 停機時也可以（FIX_PLAN FP-3、N-8）：入金紀錄拿不到就用本機（localStorage）保存的雜湊，或手動輸入來源鏈的雜湊；
 *   跨鏈設定（Solver、來源 domain、Circle 證明服務）改用建置時釘選的值。Circle 的服務無法從瀏覽器存取時，
 *   畫面另列指令列的做法。
 * - 有釘選部署位址時，Gateway 回報的 Solver 與來源鏈設定必須與釘選值一致，否則停用入金。
 * - 來源鏈可以有多條（例如 Ethereum Sepolia 與 Arbitrum Sepolia）：預設第一條可用的，多條時顯示選擇器。
 *   所選的來源鏈決定錢包切換的鏈、approve／燒毀的合約與 USDC、報價與登記帶的 sourceChainId、免 gas 與 Zap 用的那一筆設定。
 *   每條來源鏈各自核對（Gateway 回報的狀態、Circle 位址、釘選值），不符的只停用那一條；釘選中沒有的來源鏈不提供。
 *   換來源鏈時清掉與鏈有關的輸入（免 gas 與 Zap 表單以來源鏈為 key 重新掛載）；已送出的交易依它自己的來源鏈追蹤。
 * - 送出任何交易前，在要簽名的那條鏈上確認錢包是 EOA（D12、FP-10）。
 *
 * 付款方式有三種，都是同一筆 CCTP 入金，共用下面的進度、入金紀錄與自行入帳的退路：
 *   錢包燒毀   使用者送出 depositForBurnWithHook，自付來源鏈的 gas（本檔）
 *   免 gas     簽 USDC 授權，代送者經 SourceRouter 燒毀（CrossChainGaslessForm，規格 §13.2）
 *   其他代幣   一筆交易換成 USDC 並燒毀（CrossChainZapForm，規格 §14）
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { Loader2 } from 'lucide-react'
import CrossChainGaslessForm, { hasPendingRelay } from '@/js/components/deposit/CrossChainGaslessForm'
import CrossChainZapForm from '@/js/components/deposit/CrossChainZapForm'
import { StepIndex } from '@/js/components/tx/FlowSteps'
import { createPublicClient, createWalletClient, custom, type Chain } from 'viem'
import Notice, { TextButton } from '@/js/components/status/Notice'
import SyncStatus from '@/js/components/status/SyncStatus'
import WalletNotice from '@/js/components/status/WalletNotice'
import { dataText, depositText as text } from '@/lang/app'
import { registerCrossChainDeposit } from '@/libs/api/crosschain'
import { describeApiError, toApiError } from '@/libs/api/errors'
import { appConfig } from '@/libs/config'
import type { CrossChainConfig, CrossChainDeposit as Deposit, CrossChainMode, CrossChainSource } from '@/libs/api/types'
import { chainDisplayName, getKnownChain, isLocalChain } from '@/libs/chains'
import {
  ERC20_ABI,
  SOLVER_SETTLE_ABI,
  TOKEN_MESSENGER_V2_ABI,
  addressToBytes32,
  canSelfSettle,
  crossChainConfigProblems,
  crossChainSourceOptions,
  depositSteps,
  encodeHookData,
  parseUsdcInput,
  pinnedCrossChainProblems,
  randomSalt,
  selectSourceOption,
  selfSettleConfig,
  selfSettleRequest,
  selfSettleTxHash,
  sourceFeeSource,
  type StepState,
} from '@/libs/crosschain'
import { sourceFeatureEnabled } from '@/libs/api/validate'
import { fetchCircleProof } from '@/libs/crosschain/proof'
import { burnTermsProblems, finalityFor } from '@/libs/crosschain/source-router'
import { verifySolver, waitForBurn, type BurnHandlers, type RegisterResult } from '@/libs/crosschain/verify'
import { dateFromUnixSeconds, formatDateTime, formatUsdc, shortAddress } from '@/libs/format'
import { useActiveWallet } from '@/libs/hooks/useActiveWallet'
import { useCrossChainConfig, useCrossChainDeposit, useCrossChainDeposits, useCrossChainQuote } from '@/libs/hooks/useCrossChain'
import { chainDeployment } from '@/libs/environment'
import { useEnvironment } from '@/libs/hooks/useEnvironment'
import { useUserRelayRequests } from '@/libs/hooks/useGatewayQueries'
import { clearStored, readStored, writeStored } from '@/libs/pending-store'
import { queryKeys, type DeploymentScope } from '@/libs/query-keys'
import { sleep } from '@/libs/relay'
import { decideAutoPick, pickActiveRelay } from '@/libs/resume'
import { confirmEoa, isUserRejection } from '@/libs/wallet-select'

type EnabledConfig = Extract<CrossChainConfig, { enabled: true }>

// 有交易雜湊的狀態另記來源鏈：重試登記與瀏覽器連結依交易所在的鏈，不依畫面上目前選的來源鏈
type Flow =
  | { step: 'idle' }
  | { step: 'verifying' | 'switching' | 'checking' | 'approving' | 'burning' }
  | { step: 'confirming' | 'registering'; txHash: string; sourceChainId: number }
  | { step: 'register-failed'; txHash: string; sourceChainId: number; message: string }
  | { step: 'error'; message: string }

/** 來源鏈上的付款方式 */
type PayMethod = 'wallet' | 'gasless' | 'zap'

interface PendingRecord {
  sourceChainId: number
  txHash: string
  depositId: string | null
}

// 粗框卡片（css/globals.css）
const CARD = 'card card-body'

/** 卡片標題列：與其他入金方式的 card-header 相同（抵銷 card-body 的留白，讓分隔線貼齊卡片） */
function CardTitle({ children }: { children: ReactNode }) {
  return (
    <div className="card-header -mx-5 -mt-4 mb-4">
      <h2 className="card-title">{children}</h2>
    </div>
  )
}

const REGISTER_ATTEMPTS = 20
const REGISTER_INTERVAL_MS = 3_000
/** 找進行中代送時讀 Gateway 代送紀錄的第一頁（由新到舊）；只看 24 小時內的，這個數量足夠 */
const RELAY_SCAN_SIZE = 20

function storageKey(scope: DeploymentScope, address: string): string {
  return `x402:crosschain-pending:${scope.chainId}:${scope.vault.toLowerCase()}:${address.toLowerCase()}`
}

function validatePending(raw: unknown): PendingRecord | null {
  const value = (raw ?? {}) as Partial<PendingRecord>
  if (typeof value.txHash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(value.txHash)) return null
  if (typeof value.sourceChainId !== 'number') return null
  return { sourceChainId: value.sourceChainId, txHash: value.txHash, depositId: typeof value.depositId === 'string' ? value.depositId : null }
}

// 存在 localStorage（libs/pending-store.ts）：關掉分頁後回來仍能接續；舊版 sessionStorage 的紀錄會搬過來
function readPending(key: string): PendingRecord | null {
  return readStored(key, { validate: validatePending, legacy: (raw) => validatePending(JSON.parse(raw)) })
}

function writePending(key: string, record: PendingRecord | null): void {
  // 無法儲存只是失去自動接續；入金頁仍會向 Gateway 查詢進行中的入金（libs/resume.ts）
  if (record === null) clearStored(key)
  else writeStored(key, record)
}

function errorText(error: unknown): string {
  if (isUserRejection(error)) return text.rejected
  const record = error as { shortMessage?: unknown; message?: unknown } | null
  const message = typeof record?.shortMessage === 'string' ? record.shortMessage : typeof record?.message === 'string' ? record.message : ''
  return message ? message.slice(0, 200) : dataText.unknown
}

const usdc = (value: string | null | undefined): string => formatUsdc(value) ?? dataText.placeholder
const reason = (code: string | null): string => (code ? text.reasonLabel[code] ?? code : dataText.unknown)

function explorerTx(chain: Chain | null, hash: string | null): string | null {
  const base = chain?.blockExplorers?.default?.url
  return base && hash ? `${base}/tx/${hash}` : null
}

function TxLink({ chain, hash }: { chain: Chain | null; hash: string | null }) {
  if (!hash) return null
  const href = explorerTx(chain, hash)
  const label = `${hash.slice(0, 10)}…${hash.slice(-6)}`
  return href ? (
    <a href={href} target="_blank" rel="noreferrer" className="underline underline-offset-2 font-mono">
      {label}
    </a>
  ) : (
    <span className="font-mono">{label}</span>
  )
}

// ── 進度 ────────────────────────────────────────────────────────────────────

function Progress({
  deposit,
  sourceChain,
  destChain,
  onSelfSettle,
  selfSettle,
}: {
  deposit: Deposit
  sourceChain: Chain | null
  destChain: Chain | null
  onSelfSettle: () => void
  selfSettle: { state: 'idle' | 'pending' | 'done' | 'error'; message?: string; txHash?: string }
}) {
  const steps = depositSteps(deposit)
  const detail = (key: string, state: StepState): string | null => {
    if (key === 'source') {
      return state === 'done' ? null : text.stepSourceDetail(deposit.source.confirmations, deposit.source.requiredConfirmations)
    }
    if (key === 'vault') {
      if (state !== 'done') return state === 'active' ? text.stepVaultWaiting : null
      return deposit.path === 'SOLVER' ? text.stepVaultSolver : deposit.path === 'DIRECT' ? text.stepVaultDirect : null
    }
    if (key === 'ledger') return state === 'done' ? text.stepLedgerDone : state === 'active' ? text.stepLedgerWaiting : null
    return state === 'done' ? null : text.stepReimburseWaiting
  }
  const title: Record<string, string> = {
    source: text.stepSource,
    vault: text.stepVault,
    ledger: text.stepLedger,
    reimburse: text.stepReimburse,
  }
  const txOf = (key: string): { chain: Chain | null; hash: string | null } => {
    if (key === 'source') return { chain: sourceChain, hash: deposit.source.txHash }
    if (key === 'vault') return { chain: destChain, hash: deposit.credit.txHash }
    if (key === 'reimburse') return { chain: destChain, hash: deposit.settlement.txHash }
    return { chain: null, hash: null }
  }

  return (
    <div className="space-y-4">
      <p className="text-sm text-text-secondary">
        <span className="tabular-nums">{usdc(deposit.amount)}</span> USDC · {text.phaseLabel[deposit.phase] ?? deposit.phase}
        {deposit.credit.userAmount !== null && <> · {tn("實收 {0} USDC", <span className="tabular-nums">{usdc(deposit.credit.userAmount)}</span>)}</>}
      </p>
      <ol className="space-y-0">
        {steps.map((step, index) => {
          const tx = txOf(step.key)
          const note = detail(step.key, step.state)
          return (
            <li key={step.key} className="relative flex gap-3 pb-5 last:pb-0">
              {index < steps.length - 1 && (
                <span className={`absolute left-[11px] top-7 h-[calc(100%-1.5rem)] border-l-[3px] ${step.state === 'done' ? 'border-ink' : 'border-dotted border-line-strong'}`} aria-hidden />
              )}
              <StepIndex step={step} index={index} />
              <div className="min-w-0 flex-1 pt-0.5">
                <p className={`text-sm ${step.state === 'pending' ? 'text-text-muted' : 'font-medium text-ink'}`}>{title[step.key]}</p>
                {note && <p className="mt-0.5 text-xs text-text-muted">{note}</p>}
                {tx.hash && (
                  <p className="mt-1 text-xs text-text-muted">
                    <TxLink chain={tx.chain} hash={tx.hash} />
                  </p>
                )}
              </div>
            </li>
          )
        })}
      </ol>

      {deposit.phase === 'REORGED' && <Notice tone="warning">{text.phaseReorged}</Notice>}
      {deposit.phase === 'UNSUPPORTED' && <Notice tone="error">{text.phaseUnsupported}</Notice>}
      {deposit.phase === 'NEEDS_ATTENTION' && <Notice tone="error">{text.phaseAttention}</Notice>}
      {deposit.phase === 'UNKNOWN' && <Notice tone="warning">{text.phaseUnknown}</Notice>}
      {deposit.fronting.skipReason && deposit.path !== 'SOLVER' && (
        <p className="text-xs text-text-muted">{text.frontUnavailable(reason(deposit.fronting.skipReason))}</p>
      )}

      {canSelfSettle(deposit) && (
        <div className="pt-3 border-t-2 border-dashed border-line space-y-2">
          <p className="text-xs text-text-secondary">{text.selfSettleHint}</p>
          <TextButton onClick={onSelfSettle} disabled={selfSettle.state === 'pending'}>
            {selfSettle.state === 'pending' ? text.selfSettleSending : text.selfSettle}
          </TextButton>
          {selfSettle.state === 'error' && <p className="text-xs text-red-700">{selfSettle.message}</p>}
        </div>
      )}
      {selfSettle.state === 'done' && (
        <p className="text-xs text-text-secondary">
          {text.selfSettleDone} <TxLink chain={destChain} hash={selfSettle.txHash ?? null} />
        </p>
      )}
    </div>
  )
}

// ── 主元件 ──────────────────────────────────────────────────────────────────

export default function CrossChainDeposit() {
  const envResult = useEnvironment()
  const wallet = useActiveWallet()
  const queryClient = useQueryClient()
  const scope = envResult.environment.status === 'ready' ? envResult.environment.scope : null
  // 進行中的入金以「部署」為範圍保存；Gateway 停機但有釘選時仍讀得到（N-8）
  const chainScope = chainDeployment(envResult.environment)?.scope ?? null
  // Gateway 停機或與釘選的部署不符：只能走自行入帳
  const gatewayUnusable = chainDeployment(envResult.environment)?.offline ?? false
  const gatewayReady = scope !== null
  const address = wallet.status === 'connected' ? wallet.address : null

  const configQuery = useCrossChainConfig(scope)
  const config: EnabledConfig | null =
    configQuery.view.state === 'ready' && configQuery.view.data.enabled ? configQuery.view.data : null
  const disabled = configQuery.view.state === 'ready' && !configQuery.view.data.enabled
  const destChain = config ? getKnownChain(config.destination.chainId) : null
  // Gateway 回報的位址必須與前端可獨立核對的資料一致；否則不送出任何交易。
  // 這裡是整個跨鏈入金共用的部分（目標鏈、Vault、Solver）；每條來源鏈各自核對，不符的只停用那一條
  const configProblems = useMemo(
    () => (config && scope ? [...crossChainConfigProblems(config, scope), ...pinnedCrossChainProblems(config, appConfig.deployment)] : []),
    [config, scope]
  )

  // ── 來源鏈 ──
  // 可選的來源鏈：Gateway 的設定（有釘選時只列釘選中有的）；Gateway 停機時列釘選的來源鏈（只供自行入帳）
  const { options: sourceOptions, ignored: ignoredSources } = useMemo(() => crossChainSourceOptions(config, appConfig.deployment), [config])
  const [requestedSource, setRequestedSource] = useState<number | null>(null)
  const selected = selectSourceOption(sourceOptions, requestedSource)
  const source: CrossChainSource | null = selected?.source ?? null
  const sourceUsable = selected?.usable === true
  const sourceChain = source ? getKnownChain(source.chainId) : null

  // ── 表單 ──
  const [amountText, setAmountText] = useState('')
  const [mode, setMode] = useState<CrossChainMode>('solver')
  const [payMethod, setPayMethod] = useState<PayMethod>('wallet')
  // 免 gas 或 Zap 的流程進行中：不能切換付款方式或入帳方式（表單卸載後就不再追蹤）
  const [formBusy, setFormBusy] = useState(false)
  const features = envResult.environment.status === 'ready' ? envResult.environment.meta.features : null
  // 與表單相同的判斷：/meta 明確啟用這條來源鏈才可選（舊版 Gateway 沒有清單時，布林值只代表第一條來源鏈）
  const isFirstSource = !!source && config?.sources[0]?.chainId === source.chainId
  const gaslessBurnEnabled = !!source && sourceFeatureEnabled(features?.gasless?.burn, features?.gasless?.burnSourceChainIds, source.chainId, isFirstSource)
  const zapSourceEnabled = !!source && sourceFeatureEnabled(features?.zap?.source, features?.zap?.sourceChainIds, source.chainId, isFirstSource)
  // 重新整理後有進行中的代送：切到免 gas 接續追蹤
  useEffect(() => {
    if (gaslessBurnEnabled && scope && address && hasPendingRelay(scope, address)) setPayMethod('gasless')
  }, [scope, address, gaslessBurnEnabled])
  // 換到沒有這種付款方式的來源鏈：回到錢包燒毀
  useEffect(() => {
    if ((payMethod === 'gasless' && !gaslessBurnEnabled) || (payMethod === 'zap' && !zapSourceEnabled)) {
      if (source) setPayMethod('wallet')
    }
  }, [payMethod, gaslessBurnEnabled, zapSourceEnabled, source])
  const amount = useMemo(() => parseUsdcInput(amountText), [amountText])
  const amountValid = amount !== null && amount > BigInt(0)
  const quoteQuery = useCrossChainQuote(scope && config && source && sourceUsable ? scope : null, amountValid ? amount.toString() : null, mode, source?.chainId ?? null)
  const quote = quoteQuery.view.state === 'ready' ? quoteQuery.view.data : null
  // 燒毀條件寫在交易裡、送出後不能更改：與免 gas、Zap 相同，finality 依你選的方式，Circle 費用上限不得超過燒毀金額的 0.25%
  const termsProblems = useMemo(
    () => (quote ? burnTermsProblems({ amount: BigInt(quote.amount), maxFee: BigInt(quote.maxFee), minFinalityThreshold: quote.minFinalityThreshold, mode }) : []),
    [quote, mode]
  )

  // ── 進行中的入金（重新整理後接續）──
  const [flow, setFlow] = useState<Flow>({ step: 'idle' })
  const [trackedId, setTrackedId] = useState<string | null>(null)
  // 本機（localStorage）保存的進行中入金（Gateway 的入金紀錄拿不到時，自行入帳仍可用它的雜湊）
  const [storedPending, setStoredPending] = useState<PendingRecord | null>(null)
  const busy = useRef(false)
  const pendingKey = chainScope && address ? storageKey(chainScope, address) : null

  const register = useCallback(
    async (sourceChainId: number, txHash: string, key: string | null): Promise<RegisterResult> => {
      setFlow({ step: 'registering', txHash, sourceChainId })
      let lastError: string | null = null
      for (let attempt = 0; attempt < REGISTER_ATTEMPTS; attempt++) {
        try {
          const result = await registerCrossChainDeposit(sourceChainId, txHash)
          if (result.deposits.length > 0) {
            const id = result.deposits[0].id
            if (key) writePending(key, { sourceChainId, txHash, depositId: id })
            setStoredPending({ sourceChainId, txHash, depositId: id })
            setTrackedId(id)
            setFlow({ step: 'idle' })
            return { ok: true }
          }
          // found=true 但沒有入金：這筆交易不是指向本部署的燒毀
          if (result.found) {
            setFlow({ step: 'error', message: text.phaseUnsupported })
            return { ok: false, message: text.phaseUnsupported }
          }
          lastError = null
        } catch (error) {
          lastError = describeApiError(toApiError(error))
        }
        await sleep(REGISTER_INTERVAL_MS)
      }
      const message = lastError ?? text.registerPending
      setFlow({ step: 'register-failed', txHash, sourceChainId, message })
      return { ok: false, message }
    },
    []
  )

  useEffect(() => {
    // 換帳戶或換部署：畫面上的進行中狀態不再適用
    setTrackedId(null)
    setFlow({ step: 'idle' })
    if (!pendingKey) return setStoredPending(null)
    const pending = readPending(pendingKey)
    setStoredPending(pending)
    if (!pending) return
    if (pending.depositId) setTrackedId(pending.depositId)
    else if (!busy.current && gatewayReady) {
      busy.current = true
      void register(pending.sourceChainId, pending.txHash, pendingKey).finally(() => {
        busy.current = false
      })
    }
  }, [pendingKey, register, gatewayReady])

  const start = useCallback(async () => {
    if (busy.current) return
    if (!config || !source || !sourceUsable || !sourceChain || !address || !quote || !amountValid || !pendingKey) return
    if (BigInt(quote.amount) !== amount) return // 報價與輸入不一致（輸入剛改變）：等新的報價
    if (quote.sourceChainId !== null && quote.sourceChainId !== source.chainId) return // 報價屬於另一條來源鏈：等新的報價
    if (configProblems.length > 0 || !scope) return
    if (termsProblems.length > 0) {
      setFlow({ step: 'error', message: termsProblems.join(t("；")) })
      return
    }
    busy.current = true
    try {
      // 在目標鏈上核對 Solver 合約：它必須指向目前部署的 Vault 與 Circle 的合約。
      // 以公開 RPC 讀取（此時錢包可能在別的鏈上）；讀不到就不送出。本機測試鏈沒有公開 RPC，略過。
      if (!isLocalChain(config.destination.chainId)) {
        setFlow({ step: 'verifying' })
        const solver = await verifySolver({ destinationChainId: config.destination.chainId, solver: config.destination.solver, vault: scope.vault })
        if (solver !== 'ok') {
          setFlow({ step: 'error', message: solver === 'mismatch' ? text.solverMismatch : text.solverUnverified })
          return
        }
      }

      setFlow({ step: 'switching' })
      if (wallet.chainId !== source.chainId) await wallet.switchToChain(source.chainId)
      const provider = await wallet.getProvider()
      if (!provider) throw new Error(text.needWallet)

      const account = address as `0x${string}`
      const transport = custom(provider)
      const publicClient = createPublicClient({ chain: sourceChain, transport })
      const walletClient = createWalletClient({ account, chain: sourceChain, transport })
      const usdcAddress = source.usdc as `0x${string}`
      const messenger = source.tokenMessenger as `0x${string}`

      // 錢包實際所在的鏈必須是來源鏈；否則不送任何交易
      const walletChainId = await publicClient.getChainId()
      if (walletChainId !== source.chainId) throw new Error(text.stepSwitching(chainDisplayName(source.chainId)))
      // 合約錢包的程式碼逐鏈部署：在來源鏈上確認是 EOA 才送交易（FP-10）
      if (!wallet.isEmbedded) await confirmEoa((args) => provider.request(args), account)

      setFlow({ step: 'checking' })
      const balance = await publicClient.readContract({ address: usdcAddress, abi: ERC20_ABI, functionName: 'balanceOf', args: [account] })
      if (balance < amount) {
        setFlow({ step: 'error', message: text.insufficient(usdc(balance.toString())) })
        return
      }
      const allowance = await publicClient.readContract({
        address: usdcAddress,
        abi: ERC20_ABI,
        functionName: 'allowance',
        args: [account, messenger],
      })
      if (allowance < amount) {
        setFlow({ step: 'approving' })
        const approveHash = await walletClient.writeContract({
          address: usdcAddress,
          abi: ERC20_ABI,
          functionName: 'approve',
          args: [messenger, amount],
        })
        const approveReceipt = await publicClient.waitForTransactionReceipt({ hash: approveHash })
        if (approveReceipt.status !== 'success') {
          setFlow({ step: 'error', message: text.txReverted })
          return
        }
      }

      setFlow({ step: 'burning' })
      const solver32 = addressToBytes32(config.destination.solver)
      const txHash = await walletClient.writeContract({
        address: messenger,
        abi: TOKEN_MESSENGER_V2_ABI,
        functionName: 'depositForBurnWithHook',
        args: [
          amount,
          config.destination.domain,
          solver32,
          usdcAddress,
          solver32,
          BigInt(quote.maxFee),
          finalityFor(mode),
          encodeHookData(address, randomSalt()),
        ],
      })
      // 交易已送出：先記下雜湊，之後任何一步失敗都能憑它接續
      writePending(pendingKey, { sourceChainId: source.chainId, txHash, depositId: null })
      setStoredPending({ sourceChainId: source.chainId, txHash, depositId: null })
      setTrackedId(null)
      setFlow({ step: 'confirming', txHash, sourceChainId: source.chainId })
      // 使用者可能在錢包加速（以實際上鏈的雜湊接續）或取消（這筆入金沒有發生）
      const burned = await waitForBurn(publicClient, txHash)
      if (burned.status !== 'mined') {
        writePending(pendingKey, null)
        setFlow({ step: 'error', message: burned.status === 'replaced' ? text.txReplaced : text.txReverted })
        return
      }
      const minedHash = burned.txHash
      if (minedHash !== txHash) {
        writePending(pendingKey, { sourceChainId: source.chainId, txHash: minedHash, depositId: null })
        setStoredPending({ sourceChainId: source.chainId, txHash: minedHash, depositId: null })
      }
      setAmountText('')
      await register(source.chainId, minedHash, pendingKey)
      if (scope) void queryClient.invalidateQueries({ queryKey: queryKeys.crossChainDeposits(scope, address) })
    } catch (error) {
      setFlow((current) =>
        // 交易已送出後的錯誤（例如等待收據時 RPC 中斷）：保留雜湊，讓使用者重試登記而不是重送交易
        current.step === 'confirming'
          ? { step: 'register-failed', txHash: current.txHash, sourceChainId: current.sourceChainId, message: errorText(error) }
          : { step: 'error', message: errorText(error) }
      )
    } finally {
      busy.current = false
    }
  }, [config, source, sourceUsable, sourceChain, address, quote, amountValid, amount, pendingKey, wallet, register, scope, queryClient, configProblems, termsProblems, mode])

  // 免 gas 與 Zap 的燒毀交給同一套進度追蹤（來源鏈由表單依交易所在的鏈傳入）
  const burnHandlers = useMemo<BurnHandlers>(() => {
    const remember = (txHash: string, sourceChainId: number) => {
      const record: PendingRecord = { sourceChainId, txHash, depositId: null }
      if (pendingKey) writePending(pendingKey, record)
      setStoredPending(record)
      setTrackedId(null)
    }
    return {
      onBroadcast: remember,
      onCancelled: () => {
        if (pendingKey) writePending(pendingKey, null)
        setStoredPending(null)
      },
      onBurned: async (txHash, sourceChainId) => {
        remember(txHash, sourceChainId)
        busy.current = true
        try {
          const result = await register(sourceChainId, txHash, pendingKey)
          if (scope && address) void queryClient.invalidateQueries({ queryKey: queryKeys.crossChainDeposits(scope, address) })
          return result
        } finally {
          busy.current = false
        }
      },
    }
  }, [pendingKey, register, scope, address, queryClient])

  const retryRegister = useCallback(() => {
    if (busy.current || flow.step !== 'register-failed') return
    busy.current = true
    void register(flow.sourceChainId, flow.txHash, pendingKey).finally(() => {
      busy.current = false
    })
  }, [flow, register, pendingKey])

  /** 換來源鏈：與鏈有關的輸入、報價與錯誤一律重置（免 gas 與 Zap 表單以來源鏈為 key 重新掛載）；已送出的交易照舊追蹤 */
  const chooseSource = useCallback((chainId: number) => {
    setRequestedSource(chainId)
    setAmountText('')
    setManualTxHash('')
    setSelfSettle({ state: 'idle' })
    setFlow((current) => (current.step === 'error' ? { step: 'idle' } : current))
  }, [])

  // ── 追蹤 ──
  const depositQuery = useCrossChainDeposit(scope, trackedId)
  const deposit = depositQuery.view.state === 'ready' ? depositQuery.view.data : null
  const listQuery = useCrossChainDeposits(scope && config ? scope : null, address)

  // ── 本機沒有紀錄時從 Gateway 接續（關掉分頁、換瀏覽器或裝置；libs/resume.ts）──
  // 每個帳戶／部署只自動帶出一次：之後使用者自己在入金紀錄點選，不會被改掉
  const autoPicked = useRef<string | null>(null)
  const listView = listQuery.view
  useEffect(() => {
    if (!pendingKey) return
    const decision = decideAutoPick({
      alreadyDecided: autoPicked.current === pendingKey,
      tracking: trackedId !== null,
      hasStoredPending: storedPending !== null,
      busy: flow.step !== 'idle',
      deposits: listView.state === 'ready' ? listView.data.data : null,
      nowSeconds: Math.floor(Date.now() / 1000),
    })
    if (!decision.done) return
    autoPicked.current = pendingKey
    if (decision.depositId) setTrackedId(decision.depositId)
  }, [pendingKey, trackedId, storedPending, flow.step, listView])

  // Gateway 上有這個帳戶進行中的免 gas 燒毀（本機紀錄已不在）：切到免 gas，表單會接續追蹤並擋下重複簽名
  const relayQuery = useUserRelayRequests(scope && config ? scope : null, address, 1, RELAY_SCAN_SIZE, false)
  const activeBurn = useMemo(
    () => (relayQuery.view.state === 'ready' && address ? pickActiveRelay(relayQuery.view.data.data, 'BURN', address, Math.floor(Date.now() / 1000)) : null),
    [relayQuery.view, address]
  )
  const activeBurnId = activeBurn?.id ?? null
  useEffect(() => {
    if (activeBurnId && gaslessBurnEnabled && !formBusy && flow.step === 'idle') setPayMethod('gasless')
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只在出現新的進行中代送時切換一次，之後使用者可以自己切回
  }, [activeBurnId, gaslessBurnEnabled])

  // ── 自行送出入帳交易 ──
  const [selfSettle, setSelfSettle] = useState<{ state: 'idle' | 'pending' | 'done' | 'error'; message?: string; txHash?: string }>({
    state: 'idle',
  })
  useEffect(() => setSelfSettle({ state: 'idle' }), [trackedId])

  // 要自行入帳的來源鏈交易：手動輸入 → Gateway 的入金紀錄 → 本頁剛送出的 → 本機（localStorage）保存的（N-8）
  const [manualTxHash, setManualTxHash] = useState('')
  const txChoice = selfSettleTxHash({
    manual: manualTxHash,
    deposit: deposit ? deposit.source.txHash : null,
    flow: flow.step === 'register-failed' || flow.step === 'confirming' || flow.step === 'registering' ? flow.txHash : null,
    session: storedPending?.txHash ?? null,
  })
  // 那筆燒毀交易所在的來源鏈（決定向 Circle 查詢的 domain）：手動輸入時用目前選的來源鏈
  const settleSourceChainId: number | null = (() => {
    if (txChoice && txChoice.ok) {
      if (txChoice.origin === 'gateway' && deposit) return deposit.source.chainId
      if (txChoice.origin === 'flow' && 'sourceChainId' in flow) return flow.sourceChainId
      if (txChoice.origin === 'session' && storedPending) return storedPending.sourceChainId
    }
    return selected?.chainId ?? null
  })()
  // 自行入帳的參數：Gateway 的設定通過核對才用，否則（含 Gateway 停機）改用建置時釘選的值
  const settleSource = useMemo(
    () => selfSettleConfig(config && configProblems.length === 0 ? config : null, appConfig.deployment, settleSourceChainId),
    [config, configProblems, settleSourceChainId]
  )
  const settleChain = settleSource ? getKnownChain(settleSource.destinationChainId) : null

  const runSelfSettle = useCallback(async () => {
    if (busy.current || !settleSource || !address) return
    if (!txChoice || !txChoice.ok) {
      setSelfSettle({ state: 'error', message: txChoice && !txChoice.ok ? txChoice.error : t("請輸入來源鏈的交易雜湊。") })
      return
    }
    if (!settleChain) {
      setSelfSettle({ state: 'error', message: t("前端沒有 {0} 的鏈設定，無法送出入帳交易。", chainDisplayName(settleSource.destinationChainId)) })
      return
    }
    const assembled = selfSettleRequest(settleSource, txChoice.txHash)
    busy.current = true
    setSelfSettle({ state: 'pending' })
    try {
      // 優先直接向 Circle 取：快速轉帳的證明有期限，Gateway 保存的那一份可能已經過期。
      // Circle 的服務連不上時才退而使用 Gateway 提供的（只在它就是這筆交易時）。
      let proof: { message: `0x${string}`; attestation: `0x${string}` } | null = null
      if (assembled.ok) {
        try {
          proof = await fetchCircleProof({
            attestationApi: assembled.request.attestationApi,
            sourceDomain: assembled.request.sourceDomain,
            txHash: assembled.request.txHash,
            mintRecipient: assembled.request.mintRecipient,
          })
        } catch {
          proof = null
        }
      }
      if (
        !proof &&
        deposit &&
        deposit.attestation.message &&
        deposit.attestation.attestation &&
        deposit.source.txHash?.toLowerCase() === txChoice.txHash.toLowerCase()
      ) {
        proof = { message: deposit.attestation.message as `0x${string}`, attestation: deposit.attestation.attestation as `0x${string}` }
      }
      if (!proof) {
        setSelfSettle({ state: 'error', message: assembled.ok ? text.selfSettleNoProof : assembled.error })
        return
      }
      if (wallet.chainId !== settleSource.destinationChainId) await wallet.switchToChain(settleSource.destinationChainId)
      const provider = await wallet.getProvider()
      if (!provider) throw new Error(text.needWallet)
      const transport = custom(provider)
      const publicClient = createPublicClient({ chain: settleChain, transport })
      if ((await publicClient.getChainId()) !== settleSource.destinationChainId) {
        throw new Error(text.stepSwitching(chainDisplayName(settleSource.destinationChainId)))
      }
      // 簽名前在目標鏈確認是 EOA（FP-10）
      if (!wallet.isEmbedded) await confirmEoa((args) => provider.request(args), address)
      const walletClient = createWalletClient({ account: address as `0x${string}`, chain: settleChain, transport })
      const hash = await walletClient.writeContract({
        address: settleSource.solver as `0x${string}`,
        abi: SOLVER_SETTLE_ABI,
        functionName: 'settle',
        args: [proof.message, proof.attestation],
      })
      const receipt = await publicClient.waitForTransactionReceipt({ hash })
      if (receipt.status !== 'success') {
        setSelfSettle({ state: 'error', message: text.txReverted })
        return
      }
      setSelfSettle({ state: 'done', txHash: hash })
      depositQuery.retry()
    } catch (error) {
      setSelfSettle({ state: 'error', message: errorText(error) })
    } finally {
      busy.current = false
    }
  }, [txChoice, deposit, settleSource, settleChain, address, wallet, depositQuery])

  /** 指令列的替代做法（Circle 的證明服務無法從瀏覽器存取，或沒有證明服務的網址時） */
  const cliCommands = settleSource
    ? [
        `curl -s "${settleSource.attestationApi ?? t("<Circle 證明服務網址>")}/v2/messages/${settleSource.sourceDomain}?transactionHash=${txChoice && txChoice.ok ? txChoice.txHash : t("<來源鏈交易雜湊>")}"`,
        t("# 取回應中 status 為 complete 的 message 與 attestation，再在 {0} 送出：", chainDisplayName(settleSource.destinationChainId)),
        `cast send ${settleSource.solver} "settle(bytes,bytes)" <message> <attestation> --rpc-url <${chainDisplayName(settleSource.destinationChainId)} RPC> --interactive`,
      ].join('\n')
    : null
  // 只在需要退路時顯示：Gateway 停機、本頁有保存的進行中入金，或入金紀錄取不到
  const showManual =
    settleSource !== null &&
    address !== null &&
    !deposit &&
    depositQuery.view.state !== 'loading' &&
    (gatewayUnusable || storedPending !== null || depositQuery.view.state === 'error')

  // ── 畫面 ──
  const inFlight = flow.step !== 'idle' && flow.step !== 'error' && flow.step !== 'register-failed'
  const canSubmit =
    !!config &&
    !!source &&
    !!sourceChain &&
    sourceUsable &&
    !!address &&
    configProblems.length === 0 &&
    wallet.accountKind !== 'contract' &&
    amountValid &&
    !!quote &&
    termsProblems.length === 0 &&
    !inFlight
  const flowMessage: string | null = (() => {
    switch (flow.step) {
      case 'verifying':
        return text.verifyingSolver
      case 'switching':
        return source ? text.stepSwitching(chainDisplayName(source.chainId)) : null
      case 'checking':
        return text.stepChecking
      case 'approving':
        return text.stepApproving
      case 'burning':
        return text.stepBurning
      case 'confirming':
        return text.stepConfirming
      case 'registering':
        return text.stepRegistering
      default:
        return null
    }
  })()

  return (
    <>
      <div className="mb-6 space-y-3 empty:hidden">
        {/* 部署環境的提示由入金頁（DepositView）統一顯示 */}
        <WalletNotice wallet={wallet} />
        {disabled && <Notice tone="info">{text.disabled}</Notice>}
        {configQuery.view.state === 'error' && (
          <Notice tone="error" action={<TextButton onClick={configQuery.retry}>{t("重試")}</TextButton>}>
            {describeApiError(configQuery.view.error)}
          </Notice>
        )}
        {config && configProblems.length === 0 && selected && !sourceUsable && (
          <Notice tone="warning" title={t("{0} 目前不能使用，不能從這條來源鏈入金", selected.name)}>
            {selected.problems.map((problem) => (
              <p key={problem}>{problem}</p>
            ))}
          </Notice>
        )}
        {config && configProblems.length === 0 && sourceOptions.length === 0 && <Notice tone="warning">{t("沒有可以核對的來源鏈，無法跨鏈入金。")}</Notice>}
        {ignoredSources.length > 0 && (
          <Notice tone="info">
            {t("Gateway 另外回報了建置時沒有釘選的來源鏈（{0}），無法核對，不提供。", ignoredSources.map((id) => chainDisplayName(id)).join(t("、")))}
          </Notice>
        )}
        {configProblems.length > 0 && (
          <Notice tone="error" title={text.configMismatch}>
            {configProblems.map((problem) => (
              <p key={problem}>{problem}</p>
            ))}
          </Notice>
        )}
      </div>

      <div className="space-y-6">
        <div className="grid grid-cols-[minmax(0,1fr)] gap-6 lg:grid-cols-[minmax(0,1fr)_16rem] lg:items-start">
        <div className={CARD}>
          <div className="space-y-5">
            <CardTitle>{text.formTitle}</CardTitle>

            <dl className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-sm">
              <div>
                <dt className="label mb-1">
                  {sourceOptions.length > 1 ? <label htmlFor="deposit-source">{text.from}</label> : text.from}
                </dt>
                <dd className="text-ink">
                  {sourceOptions.length > 1 ? (
                    // 多條來源鏈才顯示選擇器；只有一條時維持原本只顯示名稱
                    <select
                      id="deposit-source"
                      className="input"
                      value={selected?.chainId ?? ''}
                      onChange={(event) => chooseSource(Number(event.target.value))}
                      disabled={inFlight || formBusy}
                    >
                      {sourceOptions.map((option) => (
                        <option key={option.chainId} value={option.chainId}>
                          {option.usable || !option.source ? option.name : t("{0}（暫不可用）", option.name)}
                        </option>
                      ))}
                    </select>
                  ) : (
                    selected?.name ?? dataText.placeholder
                  )}
                </dd>
              </div>
              <div>
                <dt className="label mb-1">{text.to}</dt>
                <dd className="text-ink">
                  {config && address
                    ? text.toVault(chainDisplayName(config.destination.chainId), shortAddress(address) ?? address)
                    : dataText.placeholder}
                </dd>
              </div>
            </dl>

            <div className="space-y-1.5">
              <p className="label">{t("付款方式")}</p>
              <div className="segmented" role="group" aria-label={t("付款方式")}>
                {(
                  [
                    ['wallet', t("錢包燒毀"), true],
                    ['gasless', t("免 gas"), gaslessBurnEnabled],
                    ['zap', t("其他代幣"), zapSourceEnabled],
                  ] as const
                ).map(([value, label, available]) => (
                  <button
                    key={value}
                    type="button"
                    aria-pressed={payMethod === value}
                    onClick={() => setPayMethod(value)}
                    disabled={!available || !config || !sourceUsable || inFlight || formBusy}
                    title={available ? undefined : t("此部署未啟用")}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            <fieldset className="space-y-2" disabled={!config || inFlight || formBusy}>
              <legend className="label mb-1">{text.mode}</legend>
              {(
                [
                  ['solver', text.modeSolver, text.modeSolverHint],
                  ['fast', text.modeFast, text.modeFastHint],
                ] as const
              ).map(([value, label, hint]) => (
                <label key={value} className="flex items-start gap-3 text-sm cursor-pointer">
                  <input
                    type="radio"
                    name="deposit-mode"
                    className="mt-1"
                    checked={mode === value}
                    onChange={() => setMode(value)}
                  />
                  <span>
                    <span className="text-ink">{label}</span>
                    <span className="block text-xs text-text-secondary">{hint}</span>
                  </span>
                </label>
              ))}
            </fieldset>

            {/* key＝來源鏈：換來源鏈時表單重新掛載，不會拿 A 鏈的授權或報價去 B 鏈 */}
            {payMethod === 'gasless' && config && source && sourceUsable && configProblems.length === 0 && (
              <CrossChainGaslessForm
                key={source.chainId}
                config={config}
                source={source}
                mode={mode}
                handlers={burnHandlers}
                onBusyChange={setFormBusy}
                activeRelay={activeBurn}
              />
            )}
            {payMethod === 'zap' && config && source && sourceUsable && configProblems.length === 0 && (
              <CrossChainZapForm key={source.chainId} config={config} source={source} mode={mode} handlers={burnHandlers} onBusyChange={setFormBusy} />
            )}

            {payMethod === 'wallet' && (
            <>
            <div>
              <label htmlFor="deposit-amount" className="label mb-1 block">
                {text.amount}
              </label>
              <input
                id="deposit-amount"
                type="text"
                inputMode="decimal"
                autoComplete="off"
                value={amountText}
                onChange={(event) => setAmountText(event.target.value)}
                placeholder={text.amountPlaceholder}
                disabled={!config || !sourceUsable || inFlight}
                aria-invalid={amountText !== '' && !amountValid}
                className="input font-mono text-base"
              />
              {amountText !== '' && !amountValid && <p className="text-xs text-red-700 mt-1">{text.amountInvalid}</p>}
            </div>

            {amountValid && config && sourceUsable && (
              <div className="rounded-[12px] bg-surface-subtle p-4 text-sm space-y-2" aria-live="polite">
                <p className="label">{text.quoteTitle}</p>
                {quoteQuery.view.state === 'loading' && <p className="text-text-secondary">{text.quoteLoading}</p>}
                {quoteQuery.view.state === 'error' && (
                  <p className="text-red-700">
                    {describeApiError(quoteQuery.view.error)} <TextButton onClick={quoteQuery.retry}>{t("重試")}</TextButton>
                  </p>
                )}
                {quote && (
                  <>
                    {quote.fronted.available ? (
                      <div>
                        <p className="text-text-secondary">{text.frontedRow}</p>
                        <p className="text-ink">
                          {text.receive} <span className="stat-number">{usdc(quote.fronted.userAmount)}</span> USDC
                          {quote.fronted.estimatedSeconds !== null && ` · ${text.eta(quote.fronted.estimatedSeconds)}`}
                        </p>
                        <p className="text-xs text-text-muted">
                          {text.platformFee} <span className="tabular-nums">{usdc(quote.fronted.platformFee)}</span>  {t("／")} {text.solverSpread} <span className="tabular-nums">{usdc(quote.fronted.solverSpread)}</span>  {t("／")}{' '}
                          {text.cctpFee} <span className="tabular-nums">{usdc(quote.maxFee)}</span>
                        </p>
                      </div>
                    ) : (
                      mode === 'solver' && <p className="text-amber-900">{text.frontUnavailable(reason(quote.fronted.reason))}</p>
                    )}
                    <div>
                      <p className="text-text-secondary">{text.directRow}</p>
                      <p className="text-ink">
                        {text.receive} <span className="stat-number">{usdc(quote.direct.userAmount)}</span> USDC
                        {quote.direct.estimatedSeconds !== null && ` · ${text.eta(quote.direct.estimatedSeconds)}`}
                      </p>
                      <p className="text-xs text-text-muted">
                        {text.platformFee} <span className="tabular-nums">{usdc(quote.direct.platformFee)}</span>  {t("／")} {text.cctpFee} <span className="tabular-nums">{usdc(quote.direct.cctpMaxFee)}</span>
                      </p>
                    </div>
                    <p className="text-xs text-text-muted">{text.etaNote}</p>
                    {sourceFeeSource(config, source) === 'fallback' && <p className="text-xs text-amber-900">{text.feeFallback}</p>}
                    {termsProblems.length > 0 && (
                      <div className="space-y-0.5 text-xs text-red-700">
                        <p className="font-medium">{t("報價沒有通過核對，不能送出：")}</p>
                        {termsProblems.map((problem) => (
                          <p key={problem}>{problem}</p>
                        ))}
                      </div>
                    )}
                  </>
                )}
              </div>
            )}

            {source && <p className="text-xs text-text-muted">{text.gasNote(source.name)}</p>}

            <button
              type="button"
              className="btn-primary w-full"
              onClick={() => void start()}
              disabled={!canSubmit}
            >
              {inFlight && <Loader2 size={18} className="animate-spin" aria-hidden />}
              {address ? text.submit : text.needWallet}
            </button>
            {wallet.accountKind === 'contract' && <p className="text-xs text-red-700">{text.contractWallet}</p>}
            </>
            )}

            <p className="text-xs text-text-muted">{text.ledgerNote}</p>

            <div aria-live="polite" className="space-y-2 empty:hidden">
              {flowMessage && <p className="text-sm text-text-secondary">{flowMessage}</p>}
              {(flow.step === 'confirming' || flow.step === 'registering' || flow.step === 'register-failed') && (
                <p className="text-xs text-text-muted">
                  {text.sourceTx} <TxLink chain={getKnownChain(flow.sourceChainId)} hash={flow.txHash} />
                </p>
              )}
              {flow.step === 'error' && <p className="text-sm text-red-700">{text.failed(flow.message)}</p>}
              {flow.step === 'register-failed' && (
                <Notice tone="warning" action={<TextButton onClick={retryRegister}>{text.retryRegister}</TextButton>}>
                  <p>{text.registerFailed}</p>
                  <p className="text-xs">{flow.message}</p>
                  {settleSource && settleChain && (
                    <p className="text-xs">
                      {text.selfSettleHint}{' '}
                      <TextButton onClick={() => void runSelfSettle()} disabled={selfSettle.state === 'pending'}>
                        {selfSettle.state === 'pending' ? text.selfSettleSending : text.selfSettle}
                      </TextButton>
                    </p>
                  )}
                  {selfSettle.state === 'error' && <p className="text-xs text-red-700">{selfSettle.message}</p>}
                  {selfSettle.state === 'done' && (
                    <p className="text-xs">
                      {text.selfSettleDone} <TxLink chain={destChain} hash={selfSettle.txHash ?? null} />
                    </p>
                  )}
                </Notice>
              )}
            </div>
          </div>
        </div>

        <div className="space-y-6">
        <div className={`${CARD} space-y-4`}>
          <CardTitle>{text.progressTitle}</CardTitle>
          {!trackedId && <p className="text-sm text-text-secondary">{text.progressEmpty}</p>}
          {trackedId && depositQuery.view.state === 'loading' && <p className="text-sm text-text-secondary">{dataText.placeholder}</p>}
          {trackedId && depositQuery.view.state === 'error' && (
            <p className="text-sm text-red-700">
              {describeApiError(depositQuery.view.error)} <TextButton onClick={depositQuery.retry}>{t("重試")}</TextButton>
            </p>
          )}
          {deposit && (
            <Progress
              deposit={deposit}
              sourceChain={getKnownChain(deposit.source.chainId)}
              destChain={destChain}
              onSelfSettle={() => void runSelfSettle()}
              selfSettle={selfSettle}
            />
          )}
          {depositQuery.view.state === 'ready' && depositQuery.view.stale && (
            <p className="text-xs text-amber-900">
              {dataText.staleSince(formatDateTime(new Date(depositQuery.view.updatedAt)) ?? dataText.placeholder)}
            </p>
          )}
        </div>

        {showManual && settleSource && (
          <div className={`${CARD} space-y-3`}>
            <CardTitle>{text.manualTitle}</CardTitle>
            <p className="text-xs text-text-secondary">{text.manualHint}</p>
            <div>
              <label htmlFor="selfsettle-tx" className="label mb-1 block">
                {text.manualTxHash}
              </label>
              <input
                id="selfsettle-tx"
                type="text"
                autoComplete="off"
                spellCheck={false}
                value={manualTxHash}
                onChange={(event) => setManualTxHash(event.target.value)}
                placeholder={text.manualTxHashPlaceholder(storedPending?.txHash ?? null)}
                className="input font-mono text-xs"
                aria-invalid={txChoice !== null && !txChoice.ok}
              />
              {txChoice && !txChoice.ok && <p className="text-xs text-red-700 mt-1">{txChoice.error}</p>}
              {txChoice && txChoice.ok && txChoice.origin !== 'manual' && (
                <p className="text-xs text-text-muted mt-1">{text.manualSource(text.manualOrigin[txChoice.origin] ?? txChoice.origin)}</p>
              )}
            </div>
            <TextButton onClick={() => void runSelfSettle()} disabled={selfSettle.state === 'pending' || !txChoice || !txChoice.ok}>
              {selfSettle.state === 'pending' ? text.selfSettleSending : text.selfSettle}
            </TextButton>
            {selfSettle.state === 'error' && <p className="text-xs text-red-700">{selfSettle.message}</p>}
            {selfSettle.state === 'done' && (
              <p className="text-xs text-text-secondary">
                {text.selfSettleDone} <TxLink chain={settleChain} hash={selfSettle.txHash ?? null} />
              </p>
            )}
            {cliCommands && (
              <details className="text-xs text-text-secondary">
                <summary className="cursor-pointer">{text.cliTitle}</summary>
                <p className="mt-2">{text.cliHint}</p>
                <pre className="mt-2 overflow-x-auto rounded-[12px] bg-surface-subtle p-3 font-mono text-2xs">{cliCommands}</pre>
              </details>
            )}
          </div>
        )}
        {!settleSource && gatewayUnusable && (
          <div className={`${CARD} text-sm text-text-secondary`}>{text.manualUnavailable}</div>
        )}

        {address && config && (
          <div className={`${CARD} space-y-4`}>
            <CardTitle>{text.historyTitle}</CardTitle>
            {listQuery.view.state === 'loading' && <p className="text-sm text-text-secondary">{dataText.placeholder}</p>}
            {listQuery.view.state === 'error' && (
              <p className="text-sm text-red-700">
                {describeApiError(listQuery.view.error)} <TextButton onClick={listQuery.retry}>{t("重試")}</TextButton>
              </p>
            )}
            {listQuery.view.state === 'ready' && listQuery.view.data.data.length === 0 && (
              <p className="text-sm text-text-secondary">{text.historyEmpty}</p>
            )}
            {listQuery.view.state === 'ready' && listQuery.view.data.data.length > 0 && (
              <ul className="divide-y-2 divide-dashed divide-line text-sm">
                {listQuery.view.data.data.map((item) => (
                  <li key={item.id} className="py-3 flex flex-wrap items-center justify-between gap-2">
                    <span className="text-ink">
                      <span className="tabular-nums">{usdc(item.amount)}</span> USDC
                      <span className="text-text-muted">
                        {' · '}
                        <span className="tabular-nums">{formatDateTime(dateFromUnixSeconds(item.createdAt)) ?? dataText.placeholder}</span>
                      </span>
                    </span>
                    <span className="flex items-center gap-3">
                      <span className="text-text-secondary">{text.phaseLabel[item.phase] ?? item.phase}</span>
                      <TextButton onClick={() => setTrackedId(item.id)} disabled={trackedId === item.id}>
                        {text.view}
                      </TextButton>
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        </div>
        </div>
        <SyncStatus result={envResult} />
      </div>
    </>
  )
}
