'use client'
import { t } from '@/libs/i18n'

/**
 * 跨鏈入金（規格 v3 §12）：在來源鏈燒毀 USDC，由 Solver 墊付或在 Circle 證明後入帳到目標鏈的 Vault。
 *
 * 這是本前端第一個會送出交易的頁面。原則：
 * - 交易由使用者的錢包簽名送出；Gateway 不經手資金，也不需要任何簽名。
 * - 受益人固定為目前連線的地址，寫在燒毀交易的 hookData 內；之後沒有人能更改。
 * - 金額一律以 BigInt（USDC 最小單位）計算。報價來自 Gateway，實際入帳以鏈上為準。
 * - 四件事分開顯示：來源鏈確認、Vault 鏈上入帳、Gateway 帳本同步、Solver 取回資金。
 *   「交易已送出」不等於「已入帳」；「鏈上已入帳」不等於「帳本已反映」。
 * - 送出後交易雜湊立即存入 sessionStorage：重新整理後憑雜湊向 Gateway 登記並接續進度。
 * - Gateway 沒有代送入帳交易時，使用者可取得 Circle 的證明後自行送出（selfSettle）。
 *   Gateway 停機時也可以（FIX_PLAN FP-3、N-8）：入金紀錄拿不到就用 sessionStorage 保存的雜湊，或手動輸入來源鏈的雜湊；
 *   跨鏈設定（Solver、來源 domain、Circle 證明服務）改用建置時釘選的值。Circle 的服務無法從瀏覽器存取時，
 *   畫面另列指令列的做法。
 * - 有釘選部署位址時，Gateway 回報的 Solver 與來源鏈設定必須與釘選值一致，否則停用入金。
 * - 送出任何交易前，在要簽名的那條鏈上確認錢包是 EOA（D12、FP-10）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { ArrowDownToLine, Check, CircleDashed, Loader2, XCircle } from 'lucide-react'
import { createPublicClient, createWalletClient, custom, http, type Chain } from 'viem'
import Notice, { TextButton } from '@/js/components/status/Notice'
import SyncStatus from '@/js/components/status/SyncStatus'
import WalletNotice from '@/js/components/status/WalletNotice'
import { dataText, depositText as text } from '@/lang/app'
import { registerCrossChainDeposit } from '@/libs/api/crosschain'
import { describeApiError, toApiError } from '@/libs/api/errors'
import { appConfig } from '@/libs/config'
import type { CrossChainConfig, CrossChainDeposit as Deposit, CrossChainMode, CrossChainSource } from '@/libs/api/types'
import { cctpPin, chainDisplayName, getKnownChain, isLocalChain } from '@/libs/chains'
import {
  ERC20_ABI,
  SOLVER_SETTLE_ABI,
  SOLVER_VIEW_ABI,
  TOKEN_MESSENGER_V2_ABI,
  addressToBytes32,
  canSelfSettle,
  crossChainConfigProblems,
  depositSteps,
  encodeHookData,
  parseUsdcInput,
  pinnedCrossChainProblems,
  randomSalt,
  selfSettleConfig,
  selfSettleRequest,
  selfSettleTxHash,
  type StepState,
} from '@/libs/crosschain'
import { fetchCircleProof } from '@/libs/crosschain/proof'
import { dateFromUnixSeconds, formatDateTime, formatUsdc, shortAddress } from '@/libs/format'
import { useActiveWallet } from '@/libs/hooks/useActiveWallet'
import { useCrossChainConfig, useCrossChainDeposit, useCrossChainDeposits, useCrossChainQuote } from '@/libs/hooks/useCrossChain'
import { chainDeployment } from '@/libs/environment'
import { useEnvironment } from '@/libs/hooks/useEnvironment'
import { queryKeys, type DeploymentScope } from '@/libs/query-keys'
import { sameAddress, sleep } from '@/libs/relay'
import { confirmEoa, isUserRejection } from '@/libs/wallet-select'

type EnabledConfig = Extract<CrossChainConfig, { enabled: true }>

type Flow =
  | { step: 'idle' }
  | { step: 'verifying' | 'switching' | 'checking' | 'approving' | 'burning' }
  | { step: 'confirming' | 'registering'; txHash: string }
  | { step: 'register-failed'; txHash: string; message: string }
  | { step: 'error'; message: string }

interface PendingRecord {
  sourceChainId: number
  txHash: string
  depositId: string | null
}

// 粗框卡片（css/globals.css）
const CARD = 'card p-6'

const REGISTER_ATTEMPTS = 20
const REGISTER_INTERVAL_MS = 3_000

function storageKey(scope: DeploymentScope, address: string): string {
  return `x402:crosschain-pending:${scope.chainId}:${scope.vault.toLowerCase()}:${address.toLowerCase()}`
}

function readPending(key: string): PendingRecord | null {
  try {
    const raw = window.sessionStorage.getItem(key)
    if (!raw) return null
    const value = JSON.parse(raw) as Partial<PendingRecord>
    if (typeof value.txHash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(value.txHash)) return null
    if (typeof value.sourceChainId !== 'number') return null
    return { sourceChainId: value.sourceChainId, txHash: value.txHash, depositId: typeof value.depositId === 'string' ? value.depositId : null }
  } catch {
    return null
  }
}

function writePending(key: string, record: PendingRecord | null): void {
  try {
    if (record === null) window.sessionStorage.removeItem(key)
    else window.sessionStorage.setItem(key, JSON.stringify(record))
  } catch {
    // sessionStorage 不可用時只是重新整理後無法自動接續；入金清單仍可找到這筆入金。
  }
}

function errorText(error: unknown): string {
  if (isUserRejection(error)) return text.rejected
  const record = error as { shortMessage?: unknown; message?: unknown } | null
  const message = typeof record?.shortMessage === 'string' ? record.shortMessage : typeof record?.message === 'string' ? record.message : ''
  return message ? message.slice(0, 200) : dataText.unknown
}

const usdc = (value: string | null | undefined): string => formatUsdc(value) ?? dataText.placeholder
const reason = (code: string | null): string => (code ? text.reasonLabel[code] ?? code : dataText.unknown)

function StepIcon({ state }: { state: StepState }) {
  if (state === 'done') return <Check size={16} className="text-emerald-600" aria-hidden />
  if (state === 'active') return <Loader2 size={16} className="text-brand animate-spin" aria-hidden />
  if (state === 'failed') return <XCircle size={16} className="text-red-600" aria-hidden />
  return <CircleDashed size={16} className="text-text-muted" aria-hidden />
}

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
        {usdc(deposit.amount)} USDC · {text.phaseLabel[deposit.phase] ?? deposit.phase}
        {deposit.credit.userAmount !== null && ` · ${text.credited(usdc(deposit.credit.userAmount))}`}
      </p>
      <ol className="space-y-3">
        {steps.map((step) => {
          const tx = txOf(step.key)
          const note = detail(step.key, step.state)
          return (
            <li key={step.key} className="flex items-start gap-3">
              <span className="mt-0.5">
                <StepIcon state={step.state} />
              </span>
              <div className="min-w-0 text-sm">
                <p className={step.state === 'pending' ? 'text-text-muted' : 'text-text-primary'}>{title[step.key]}</p>
                {note && <p className="text-xs text-text-secondary">{note}</p>}
                {tx.hash && (
                  <p className="text-xs text-text-muted">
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
        <div className="pt-3 border-t border-line space-y-2">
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
  const source: CrossChainSource | null = config?.sources[0] ?? null
  const sourceChain = source ? getKnownChain(source.chainId) : null
  const destChain = config ? getKnownChain(config.destination.chainId) : null
  // Gateway 回報的位址必須與前端可獨立核對的資料一致；否則不送出任何交易
  const configProblems = useMemo(
    () => (config && scope ? [...crossChainConfigProblems(config, scope), ...pinnedCrossChainProblems(config, appConfig.deployment)] : []),
    [config, scope]
  )
  // 自行入帳的參數：Gateway 的設定通過核對才用，否則（含 Gateway 停機）改用建置時釘選的值
  const settleSource = useMemo(() => selfSettleConfig(config && configProblems.length === 0 ? config : null, appConfig.deployment), [config, configProblems])

  // ── 表單 ──
  const [amountText, setAmountText] = useState('')
  const [mode, setMode] = useState<CrossChainMode>('solver')
  const amount = useMemo(() => parseUsdcInput(amountText), [amountText])
  const amountValid = amount !== null && amount > BigInt(0)
  const quoteQuery = useCrossChainQuote(scope && config ? scope : null, amountValid ? amount.toString() : null, mode)
  const quote = quoteQuery.view.state === 'ready' ? quoteQuery.view.data : null

  // ── 進行中的入金（重新整理後接續）──
  const [flow, setFlow] = useState<Flow>({ step: 'idle' })
  const [trackedId, setTrackedId] = useState<string | null>(null)
  // sessionStorage 中保存的進行中入金（Gateway 的入金紀錄拿不到時，自行入帳仍可用它的雜湊）
  const [storedPending, setStoredPending] = useState<PendingRecord | null>(null)
  const busy = useRef(false)
  const pendingKey = chainScope && address ? storageKey(chainScope, address) : null

  const register = useCallback(
    async (sourceChainId: number, txHash: string, key: string | null): Promise<void> => {
      setFlow({ step: 'registering', txHash })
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
            return
          }
          // found=true 但沒有入金：這筆交易不是指向本部署的燒毀
          if (result.found) {
            setFlow({ step: 'error', message: text.phaseUnsupported })
            return
          }
          lastError = null
        } catch (error) {
          lastError = describeApiError(toApiError(error))
        }
        await sleep(REGISTER_INTERVAL_MS)
      }
      setFlow({ step: 'register-failed', txHash, message: lastError ?? text.registerPending })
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
    if (!config || !source || !sourceChain || !address || !quote || !amountValid || !pendingKey) return
    if (BigInt(quote.amount) !== amount) return // 報價與輸入不一致（輸入剛改變）：等新的報價
    if (configProblems.length > 0 || !scope) return
    busy.current = true
    try {
      // 在目標鏈上核對 Solver 合約：它必須指向目前部署的 Vault 與 Circle 的合約。
      // 以公開 RPC 讀取（此時錢包可能在別的鏈上）；讀不到就不送出。本機測試鏈沒有公開 RPC，略過。
      if (!isLocalChain(config.destination.chainId)) {
        setFlow({ step: 'verifying' })
        if (!destChain) throw new Error(text.solverUnverified)
        const pin = cctpPin(config.destination.chainId)
        const solverAddress = config.destination.solver as `0x${string}`
        let onChain: readonly [string, string, string, number]
        try {
          const reader = createPublicClient({ chain: destChain, transport: http() })
          onChain = await Promise.all([
            reader.readContract({ address: solverAddress, abi: SOLVER_VIEW_ABI, functionName: 'getVault' }),
            reader.readContract({ address: solverAddress, abi: SOLVER_VIEW_ABI, functionName: 'getUSDC' }),
            reader.readContract({ address: solverAddress, abi: SOLVER_VIEW_ABI, functionName: 'getTokenMessenger' }),
            reader.readContract({ address: solverAddress, abi: SOLVER_VIEW_ABI, functionName: 'localDomain' }),
          ])
        } catch {
          setFlow({ step: 'error', message: text.solverUnverified })
          return
        }
        const same = sameAddress
        const ok =
          same(onChain[0], scope.vault) &&
          pin !== null &&
          same(onChain[1], pin.usdc) &&
          same(onChain[2], pin.tokenMessenger) &&
          onChain[3] === pin.domain
        if (!ok) {
          setFlow({ step: 'error', message: text.solverMismatch })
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
          quote.minFinalityThreshold,
          encodeHookData(address, randomSalt()),
        ],
      })
      // 交易已送出：先記下雜湊，之後任何一步失敗都能憑它接續
      writePending(pendingKey, { sourceChainId: source.chainId, txHash, depositId: null })
      setStoredPending({ sourceChainId: source.chainId, txHash, depositId: null })
      setTrackedId(null)
      setFlow({ step: 'confirming', txHash })
      // 使用者可能在錢包加速（同一筆交易換 gas 價格）或取消（換成另一筆交易）。
      // 加速：以實際上鏈的雜湊接續。取消或被取代：這筆入金沒有發生。
      let replacedBy: string | null = null
      const receipt = await publicClient.waitForTransactionReceipt({
        hash: txHash,
        onReplaced: (replacement) => {
          replacedBy = replacement.reason
        },
      })
      if (replacedBy !== null && replacedBy !== 'repriced') {
        writePending(pendingKey, null)
        setFlow({ step: 'error', message: text.txReplaced })
        return
      }
      if (receipt.status !== 'success') {
        writePending(pendingKey, null)
        setFlow({ step: 'error', message: text.txReverted })
        return
      }
      const minedHash = receipt.transactionHash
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
          ? { step: 'register-failed', txHash: current.txHash, message: errorText(error) }
          : { step: 'error', message: errorText(error) }
      )
    } finally {
      busy.current = false
    }
  }, [config, source, sourceChain, destChain, address, quote, amountValid, amount, pendingKey, wallet, register, scope, queryClient, configProblems])

  const retryRegister = useCallback(() => {
    if (busy.current || flow.step !== 'register-failed' || !source) return
    busy.current = true
    void register(source.chainId, flow.txHash, pendingKey).finally(() => {
      busy.current = false
    })
  }, [flow, source, register, pendingKey])

  // ── 追蹤 ──
  const depositQuery = useCrossChainDeposit(scope, trackedId)
  const deposit = depositQuery.view.state === 'ready' ? depositQuery.view.data : null
  const listQuery = useCrossChainDeposits(scope && config ? scope : null, address)

  // ── 自行送出入帳交易 ──
  const [selfSettle, setSelfSettle] = useState<{ state: 'idle' | 'pending' | 'done' | 'error'; message?: string; txHash?: string }>({
    state: 'idle',
  })
  useEffect(() => setSelfSettle({ state: 'idle' }), [trackedId])

  // 要自行入帳的來源鏈交易：手動輸入 → Gateway 的入金紀錄 → 本頁剛送出的 → sessionStorage 保存的（N-8）
  const [manualTxHash, setManualTxHash] = useState('')
  const txChoice = selfSettleTxHash({
    manual: manualTxHash,
    deposit: deposit ? deposit.source.txHash : null,
    flow: flow.step === 'register-failed' || flow.step === 'confirming' || flow.step === 'registering' ? flow.txHash : null,
    session: storedPending?.txHash ?? null,
  })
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
    !!address &&
    configProblems.length === 0 &&
    wallet.accountKind !== 'contract' &&
    amountValid &&
    !!quote &&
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
        {config && source && !sourceChain && <Notice tone="warning">{text.noSourceChain}</Notice>}
        {configProblems.length > 0 && (
          <Notice tone="error" title={text.configMismatch}>
            {configProblems.map((problem) => (
              <p key={problem}>{problem}</p>
            ))}
          </Notice>
        )}
      </div>

      <div className="space-y-6">
        <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_24rem] lg:items-start">
        <div className={CARD}>
          <div className="space-y-5">
            <div className="flex items-center gap-3">
              <ArrowDownToLine size={20} className="text-ink" aria-hidden />
              <h2 className="font-display text-xl text-text-primary">{text.formTitle}</h2>
            </div>

            <dl className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-sm">
              <div>
                <dt className="text-micro text-text-muted mb-1">{text.from}</dt>
                <dd className="text-text-primary">{source ? source.name : dataText.placeholder}</dd>
              </div>
              <div>
                <dt className="text-micro text-text-muted mb-1">{text.to}</dt>
                <dd className="text-text-primary">
                  {config && address
                    ? text.toVault(chainDisplayName(config.destination.chainId), shortAddress(address) ?? address)
                    : dataText.placeholder}
                </dd>
              </div>
            </dl>

            <div>
              <label htmlFor="deposit-amount" className="block text-micro text-text-muted mb-1">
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
                disabled={!config || inFlight}
                aria-invalid={amountText !== '' && !amountValid}
                className="input font-mono text-base"
              />
              {amountText !== '' && !amountValid && <p className="text-xs text-red-700 mt-1">{text.amountInvalid}</p>}
            </div>

            <fieldset className="space-y-2" disabled={!config || inFlight}>
              <legend className="text-micro text-text-muted mb-1">{text.mode}</legend>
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
                    <span className="text-text-primary">{label}</span>
                    <span className="block text-xs text-text-secondary">{hint}</span>
                  </span>
                </label>
              ))}
            </fieldset>

            {amountValid && config && (
              <div className="rounded-lg border border-line bg-surface-subtle p-4 text-sm space-y-2" aria-live="polite">
                <p className="text-micro text-text-muted">{text.quoteTitle}</p>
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
                        <p className="text-text-primary">
                          {text.receive} <span className="stat-number">{usdc(quote.fronted.userAmount)}</span> USDC
                          {quote.fronted.estimatedSeconds !== null && ` · ${text.eta(quote.fronted.estimatedSeconds)}`}
                        </p>
                        <p className="text-xs text-text-muted">
                          {text.platformFee} {usdc(quote.fronted.platformFee)}  {t("／")} {text.solverSpread} {usdc(quote.fronted.solverSpread)}  {t("／")}{' '}
                          {text.cctpFee} {usdc(quote.maxFee)}
                        </p>
                      </div>
                    ) : (
                      mode === 'solver' && <p className="text-amber-900">{text.frontUnavailable(reason(quote.fronted.reason))}</p>
                    )}
                    <div>
                      <p className="text-text-secondary">{text.directRow}</p>
                      <p className="text-text-primary">
                        {text.receive} <span className="stat-number">{usdc(quote.direct.userAmount)}</span> USDC
                        {quote.direct.estimatedSeconds !== null && ` · ${text.eta(quote.direct.estimatedSeconds)}`}
                      </p>
                      <p className="text-xs text-text-muted">
                        {text.platformFee} {usdc(quote.direct.platformFee)}  {t("／")} {text.cctpFee} {usdc(quote.direct.cctpMaxFee)}
                      </p>
                    </div>
                    <p className="text-xs text-text-muted">{text.etaNote}</p>
                    {config.fees.cctpFeeSource === 'fallback' && <p className="text-xs text-amber-900">{text.feeFallback}</p>}
                  </>
                )}
              </div>
            )}

            <p className="text-xs text-text-muted">{text.ledgerNote}</p>
            {source && <p className="text-xs text-text-muted">{text.gasNote(source.name)}</p>}

            <button
              type="button"
              className="btn-warm-primary w-full flex items-center justify-center gap-2 disabled:opacity-60 disabled:cursor-not-allowed"
              onClick={() => void start()}
              disabled={!canSubmit}
            >
              {inFlight && <Loader2 size={18} className="animate-spin" aria-hidden />}
              {address ? text.submit : text.needWallet}
            </button>
            {wallet.accountKind === 'contract' && <p className="text-xs text-red-700">{text.contractWallet}</p>}

            <div aria-live="polite" className="space-y-2 empty:hidden">
              {flowMessage && <p className="text-sm text-text-secondary">{flowMessage}</p>}
              {(flow.step === 'confirming' || flow.step === 'registering' || flow.step === 'register-failed') && (
                <p className="text-xs text-text-muted">
                  {text.sourceTx} <TxLink chain={sourceChain} hash={flow.txHash} />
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
          <h2 className="font-display text-lg text-text-primary">{text.progressTitle}</h2>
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
              sourceChain={sourceChain}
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
            <h2 className="font-display text-lg text-text-primary">{text.manualTitle}</h2>
            <p className="text-xs text-text-secondary">{text.manualHint}</p>
            <div>
              <label htmlFor="selfsettle-tx" className="block text-micro text-text-muted mb-1">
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
                <pre className="mt-2 overflow-x-auto rounded-lg bg-surface-subtle p-3 font-mono text-2xs">{cliCommands}</pre>
              </details>
            )}
          </div>
        )}
        {!settleSource && gatewayUnusable && (
          <div className={`${CARD} text-sm text-text-secondary`}>{text.manualUnavailable}</div>
        )}

        {address && config && (
          <div className={`${CARD} space-y-4`}>
            <h2 className="font-display text-lg text-text-primary">{text.historyTitle}</h2>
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
              <ul className="divide-y divide-line text-sm">
                {listQuery.view.data.data.map((item) => (
                  <li key={item.id} className="py-3 flex flex-wrap items-center justify-between gap-2">
                    <span className="text-text-primary">
                      {usdc(item.amount)} USDC
                      <span className="text-text-muted">
                        {' · '}
                        {formatDateTime(dateFromUnixSeconds(item.createdAt)) ?? dataText.placeholder}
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
