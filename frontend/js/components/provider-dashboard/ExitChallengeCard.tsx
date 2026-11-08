'use client'
import { t, lazy } from '@/libs/i18n'

/**
 * 以證據檔挑戰付款人的 Exit（FE-REQ-02；規格 v3 §3）。
 *
 * 正常情況由 Gateway 自動挑戰。Gateway 失聯時，付款人發起 Exit 後若供應商還有沒結算的圈存，
 * 供應商在挑戰期內出示「使用者簽名 + Gateway 圈存附署」，合約就會在領取時保留這筆上限，供應商之後仍能結算。
 *
 * 證據檔與「以證據檔自行結算」相同，只在瀏覽器讀取，不上傳。合約位址取自部署資訊（Gateway 停機時用建置時釘選的值），
 * 證據檔裡的 Vault 必須相同才會送出。任何錢包都能送出挑戰並支付 gas；同一張憑證在同一筆 Exit 只計一次，重送不會重複保留。
 */
import { useCallback, useEffect, useRef, useState, type ChangeEvent } from 'react'
import { FileUp, RefreshCw } from 'lucide-react'
import { BaseError, ContractFunctionRevertedError, encodeFunctionData, parseEventLogs, WaitForTransactionReceiptTimeoutError, type PublicClient } from 'viem'
import Notice from '@/js/components/status/Notice'
import { useActionGate } from '@/js/components/tx/ActionGate'
import FlowSteps from '@/js/components/tx/FlowSteps'
import TxActionButton from '@/js/components/tx/TxActionButton'
import { StatusBadge } from '@/js/components/ui/primitives'
import { EXIT_MANAGER_ABI, VAULT_ABI, withErrors } from '@/libs/contracts'
import { relativeTime, type Tone } from '@/libs/credentials'
import { featureAccess } from '@/libs/environment'
import {
  accountsOf,
  challengeArgs,
  challengeStateText,
  classifyChallenge,
  groupByAccount,
  type ChallengeState,
  type ChallengeStatus,
  type ChallengeTiming,
  type ExitInfo,
} from '@/libs/exit-challenge'
import { formatUsdc, shortAddress } from '@/libs/format'
import { useConsole } from '@/libs/hooks/useConsole'
import { useTxFlow, useWalletSession, waitForIndexer } from '@/libs/hooks/useTxFlow'
import { FlowError, flowErrorMessage, readClient, verifyDeployment } from '@/libs/onchain'
import { sameAddress } from '@/libs/relay'
import { MAX_BATCH_GAS, mapLimit, parseEvidenceFile, planBatches, type LockItem, type ParsedEvidenceFile, type SettlementEvidence } from '@/libs/self-settle'

type Address = `0x${string}`

const ABI = withErrors(EXIT_MANAGER_ABI)
const MAX_FILE_BYTES = 64 * 1024 * 1024
const MAX_ROWS = 200
const READ_CONCURRENCY = 4
const RECEIPT_TIMEOUT_MS = 180_000

const STEPS = lazy(() => ([
  { key: 'check', label: t("核對合約與模擬挑戰") },
  { key: 'send', label: t("送出挑戰交易") },
  { key: 'sync', label: t("Gateway 同步") },
]))

const TONE: Record<ChallengeState, Tone> = {
  challengeable: 'brand',
  already: 'success',
  'no-exit': 'neutral',
  'period-ended': 'neutral',
  'resolves-first': 'neutral',
  settled: 'success',
  'zero-cap': 'neutral',
  'wrong-chain': 'danger',
  invalid: 'danger',
  unknown: 'warning',
}

interface Row {
  evidence: SettlementEvidence
  status: ChallengeStatus
  /** 這次模擬或送出時被拒的原因 */
  rejected: string | null
}

interface ChainView {
  rows: Row[]
  exits: Map<string, ExitInfo | null>
  now: bigint | null
  checking: boolean
  error: string | null
}

const EMPTY_VIEW: ChainView = { rows: [], exits: new Map(), now: null, checking: false, error: null }

interface Contracts {
  vault: Address
  exitManager: Address
  chainId: number
}

/** 讀鏈上狀態並分類。單筆讀不到時標為「讀不到」，不當成失敗。 */
async function readStatuses(reader: PublicClient, k: Contracts, evidences: readonly SettlementEvidence[]) {
  const [grace, selfWindow, block] = await Promise.all([
    reader.readContract({ address: k.vault, abi: VAULT_ABI, functionName: 'SETTLEMENT_GRACE' }),
    reader.readContract({ address: k.vault, abi: VAULT_ABI, functionName: 'SELF_SETTLE_WINDOW' }),
    reader.getBlock(),
  ])
  const timing: ChallengeTiming = { now: block.timestamp, grace, selfWindow }
  const accounts = accountsOf(evidences)
  const exitList = await mapLimit(accounts, READ_CONCURRENCY, async (account) => {
    const x = await reader.readContract({ address: k.exitManager, abi: EXIT_MANAGER_ABI, functionName: 'getExit', args: [account] })
    return { exitId: x.exitId, status: Number(x.status), claimableAt: x.claimableAt, amount: x.amount } satisfies ExitInfo
  })
  const exits = new Map<string, ExitInfo | null>(accounts.map((a, i) => [a.toLowerCase(), exitList[i]]))
  const exitOf = (e: SettlementEvidence) => (e.lock ? exits.get(e.lock.auth.user.toLowerCase()) ?? null : null)
  // 只對付款人有進行中 Exit 的憑證讀「是否已結算／已挑戰」，減少 RPC 呼叫
  const needsRead = (e: SettlementEvidence) => {
    const x = exitOf(e)
    return !!e.lock && !!x && x.status === 1 && timing.now < x.claimableAt
  }
  const settled = await mapLimit(evidences, READ_CONCURRENCY, (e) =>
    needsRead(e) ? reader.readContract({ address: k.vault, abi: VAULT_ABI, functionName: 'isSettled', args: [e.macaroonId] }) : Promise.resolve(false)
  )
  const challenged = await mapLimit(evidences, READ_CONCURRENCY, (e) => {
    const x = exitOf(e)
    return needsRead(e) && x
      ? reader.readContract({ address: k.exitManager, abi: EXIT_MANAGER_ABI, functionName: 'isChallenged', args: [x.exitId, e.macaroonId] })
      : Promise.resolve(false)
  })
  const statuses = evidences.map((e, i) => classifyChallenge(e, k.chainId, timing, exitOf(e), settled[i], challenged[i]))
  return { timing, exits, statuses }
}

const lockBytes = (account: Address, lock: LockItem) =>
  (encodeFunctionData({ abi: EXIT_MANAGER_ABI, functionName: 'challenge', args: challengeArgs(account, [lock]) }).length - 2) / 2

export default function ExitChallengeCard() {
  const c = useConsole()
  const gate = useActionGate(c.env, c.account, 'exit')
  const getSession = useWalletSession()
  const flow = useTxFlow(STEPS)
  const access = featureAccess(c.env, 'exit')
  const deployment = access.ok ? access.deployment : null
  const contracts: Contracts | null = deployment
    ? { vault: deployment.contracts.vault as Address, exitManager: deployment.contracts.exitManager as Address, chainId: deployment.chainId }
    : null

  const [fileName, setFileName] = useState<string | null>(null)
  const [file, setFile] = useState<ParsedEvidenceFile | null>(null)
  const [fileError, setFileError] = useState<string | null>(null)
  const [view, setView] = useState<ChainView>(EMPTY_VIEW)
  const rejectedRef = useRef<Map<string, string>>(new Map())
  const requestRef = useRef(0)

  const mismatch =
    file !== null && deployment !== null && (file.chainId !== deployment.chainId || !sameAddress(file.vault, deployment.contracts.vault))
  const vault = contracts?.vault ?? null
  const exitManager = contracts?.exitManager ?? null
  const chainId = contracts?.chainId ?? null

  const refresh = useCallback(
    async (parsed: ParsedEvidenceFile) => {
      if (!vault || !exitManager || chainId === null || parsed.chainId !== chainId || !sameAddress(parsed.vault, vault)) return
      const request = ++requestRef.current
      setView((v) => ({ ...v, checking: true, error: null }))
      try {
        const { timing, exits, statuses } = await readStatuses(readClient(chainId), { vault, exitManager, chainId }, parsed.evidences)
        if (request !== requestRef.current) return
        setView({
          rows: parsed.evidences.map((evidence, i) => ({
            evidence,
            status: statuses[i],
            rejected: rejectedRef.current.get(evidence.macaroonId.toLowerCase()) ?? null,
          })),
          exits,
          now: timing.now,
          checking: false,
          error: null,
        })
      } catch {
        if (request !== requestRef.current) return
        setView((v) => ({ ...v, checking: false, error: t("無法讀取鏈上狀態（RPC 暫時無法連線），請稍後重新檢查。") }))
      }
    },
    [vault, exitManager, chainId]
  )

  useEffect(() => {
    if (file) void refresh(file)
  }, [file, refresh])

  const onFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const selected = event.target.files?.[0]
    event.target.value = ''
    if (!selected) return
    rejectedRef.current = new Map()
    flow.reset()
    setFile(null)
    setFileError(null)
    setFileName(selected.name)
    setView(EMPTY_VIEW)
    try {
      if (selected.size > MAX_FILE_BYTES) throw new Error(t("檔案太大（上限 64 MB）。"))
      let raw: unknown
      try {
        raw = JSON.parse(await selected.text())
      } catch {
        throw new Error(t("不是合法的 JSON 檔案。"))
      }
      setFile(parseEvidenceFile(raw))
    } catch (error) {
      setFileError(error instanceof Error ? error.message : String(error))
    }
  }

  const rows = view.rows
  const ready = rows.filter((row) => row.status.state === 'challengeable' && row.evidence.lock)
  const groups = groupByAccount(ready.map((row) => ({ ...row, lock: row.evidence.lock as LockItem })))
  const readyTotal = groups.reduce((sum, g) => sum + g.total, BigInt(0))
  // 有進行中 Exit 的付款人（不論能否挑戰），讓供應商看到誰正在退出
  const activeExits = Array.from(view.exits.entries()).filter(
    (entry): entry is [string, ExitInfo] => entry[1] !== null && entry[1].status === 1 && view.now !== null && view.now < entry[1].claimableAt
  )

  const submit = () =>
    file &&
    void flow
      .run(async (ctx) => {
        const current = featureAccess(c.env, 'exit')
        if (!current.ok) throw new FlowError(current.message)
        const target = current.deployment
        const k: Contracts = { vault: target.contracts.vault as Address, exitManager: target.contracts.exitManager as Address, chainId: target.chainId }
        if (file.chainId !== target.chainId || !sameAddress(file.vault, k.vault)) throw new FlowError(t("證據檔屬於另一個部署，沒有送出。"))
        const session = await getSession(target.chainId)

        const plan = await ctx.step('check', async () => {
          await verifyDeployment(session.publicClient, target.chainId, target.contracts)
          // 以送交易的節點重新判定：Exit 可能已取消、已到領取時間，或憑證已被結算
          const { statuses } = await readStatuses(session.publicClient, k, file.evidences)
          const candidates = file.evidences.filter((e, i) => statuses[i].state === 'challengeable' && e.lock)
          // 合約只要有一筆不合格就整批 revert：每一筆先單獨模擬，被拒的不送
          const simulated = await mapLimit(candidates, READ_CONCURRENCY, async (e) => {
            const lock = e.lock as LockItem
            try {
              await session.publicClient.simulateContract({
                account: session.account,
                address: k.exitManager,
                abi: ABI,
                functionName: 'challenge',
                args: challengeArgs(lock.auth.user, [lock]),
              })
              return { ok: true as const }
            } catch (error) {
              // 只有合約 revert 才算被拒；節點錯誤往外拋，由 mapLimit 記為 null（結果未知）
              const reverted = error instanceof BaseError && error.walk((e) => e instanceof ContractFunctionRevertedError) !== null
              if (!reverted) throw error
              return { ok: false as const, reason: flowErrorMessage(error) }
            }
          })
          const passed = candidates.filter((_, i) => simulated[i]?.ok === true)
          candidates.forEach((e, i) => {
            const key = e.macaroonId.toLowerCase()
            const r = simulated[i]
            if (r?.ok) rejectedRef.current.delete(key)
            // null 是節點出錯：結果未知，不能說成合約會拒絕
            else if (r === null) rejectedRef.current.set(key, t("節點暫時無法模擬，這次沒有送出；稍後重新檢查"))
            else rejectedRef.current.set(key, t("模擬未通過：{0}", r.reason))
          })
          if (passed.length === 0) {
            if (simulated.some((x) => x === null)) throw new FlowError(t("節點暫時無法模擬，沒有送出交易；稍後重新檢查。"))
            throw new FlowError(t("沒有可挑戰的憑證，沒有送出交易。"))
          }
          ctx.detail('check', t("可挑戰 {0} 筆；模擬未通過 {1} 筆", passed.length, candidates.length - passed.length))
          return groupByAccount(passed.map((e) => ({ lock: e.lock as LockItem })))
        })

        const lastBlock = await ctx.step('send', async () => {
          let sent = 0
          let recorded = 0
          let reserved = BigInt(0)
          let block: bigint | null = null
          for (const group of plan) {
            const queue = planBatches(group.items, (x) => lockBytes(group.account, x.lock))
            while (queue.length > 0) {
              const batch = queue.shift() as { lock: LockItem }[]
              const request = {
                account: session.account,
                address: k.exitManager,
                abi: ABI,
                functionName: 'challenge',
                args: challengeArgs(group.account, batch.map((x) => x.lock)),
              } as const
              let gas: bigint | null = null
              try {
                gas = await session.publicClient.estimateContractGas(request)
              } catch (error) {
                if (batch.length === 1) throw error
              }
              // 太大時對半切（每一筆都已單獨模擬通過，估算失敗或超過上限代表整批太大）
              if (batch.length > 1 && (gas === null || gas > MAX_BATCH_GAS)) {
                const mid = Math.ceil(batch.length / 2)
                queue.unshift(batch.slice(0, mid), batch.slice(mid))
                continue
              }
              sent += 1
              ctx.detail('send', t("第 {0} 筆交易：挑戰 {1} 的 Exit，{2} 張憑證，請在錢包確認", sent, shortAddress(group.account) ?? group.account, batch.length))
              const hash = await session.walletClient.writeContract({ ...request, chain: session.chain })
              ctx.tx('send', hash)
              let receipt
              try {
                receipt = await session.publicClient.waitForTransactionReceipt({ hash, timeout: RECEIPT_TIMEOUT_MS })
              } catch (error) {
                if (error instanceof WaitForTransactionReceiptTimeoutError) {
                  throw new FlowError(t("交易還沒確認，不代表失敗。稍後重新檢查；同一張憑證在同一筆 Exit 只計一次，重送也不會重複保留。"))
                }
                throw error
              }
              if (receipt.status !== 'success') throw new FlowError(t("交易已上鏈但執行失敗（revert），這一批沒有記錄挑戰。"))
              block = receipt.blockNumber
              const logs = receipt.logs.filter((log) => sameAddress(log.address, k.exitManager))
              for (const log of parseEventLogs({ abi: EXIT_MANAGER_ABI, eventName: 'ExitChallengeRecorded', logs })) {
                recorded += 1
                reserved += log.args.cap
              }
            }
          }
          ctx.detail('send', t("已記錄 {0} 張憑證的挑戰，保留 {1} USDC", recorded, formatUsdc(reserved.toString())))
          return block
        })

        if (target.offline) {
          ctx.skip('sync', t("Gateway 無法使用，略過同步；Gateway 恢復後會依鏈上事件更新"))
        } else if (lastBlock !== null) {
          await ctx.step('sync', async () => {
            const synced = await waitForIndexer(lastBlock)
            if (!synced) ctx.detail('sync', t("交易已生效，Gateway 尚未同步；稍後會自動更新。"))
          })
        }
      })
      .then(() => refresh(file))

  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_22rem]">
      <section className="card" aria-labelledby="exit-challenge">
        <div className="card-header">
          <h2 id="exit-challenge" className="card-title">
            {t("挑戰付款人的 Exit")}
          </h2>
          {fileName && <span className="truncate text-xs text-text-muted">{fileName}</span>}
        </div>
        <div className="card-body space-y-4">
          <p className="text-xs text-text-muted">
            {t("付款人發起 Exit 後，若你還有沒結算的憑證，可在挑戰期內出示憑證，讓合約在領取時保留這筆上限，之後仍能結算。正常情況由 Gateway 自動挑戰；Gateway 失聯時才需要在這裡操作。可使用與自行結算相同的證據檔，檔案只在瀏覽器讀取。")}
          </p>
          {gate.notice}
          <div className="flex flex-wrap items-center gap-2">
            <label className={`btn-secondary cursor-pointer ${flow.busy ? 'pointer-events-none opacity-60' : ''}`}>
              <FileUp size={16} aria-hidden />
              {t("選擇證據檔")}
              <input type="file" accept=".json,application/json" className="sr-only" onChange={onFile} disabled={flow.busy} />
            </label>
            {file && !mismatch && (
              <button type="button" className="btn-secondary" onClick={() => void refresh(file)} disabled={view.checking || flow.busy}>
                <RefreshCw size={16} aria-hidden />
                {view.checking ? t("檢查中…") : t("重新檢查")}
              </button>
            )}
          </div>

          {fileError && <Notice tone="error" title={t("無法讀取這個檔案")}><p>{fileError}</p></Notice>}
          {mismatch && <Notice tone="error" title={t("證據檔屬於另一個部署")}><p>{t("檔案裡的鏈或 Vault 與目前的部署不同，不會送出。")}</p></Notice>}
          {view.error && <Notice tone="warning" title={t("讀不到鏈上狀態")}><p>{view.error}</p></Notice>}
          {file?.complete === false && (
            <Notice tone="warning" title={t("這份檔案標示為不完整")}>
              <p>{t("匯出時沒有取得全部憑證，檔案以外的憑證不會被拿來挑戰。Gateway 恢復後請重新匯出。")}</p>
            </Notice>
          )}

          {file && !view.checking && !view.error && rows.length > 0 && activeExits.length === 0 && (
            <p className="text-sm text-text-secondary">{t("證據檔裡的付款人目前都沒有進行中的 Exit，不需要挑戰。")}</p>
          )}

          {activeExits.length > 0 && (
            <>
              <ul className="space-y-1 text-sm text-text-secondary">
                {activeExits.map(([key, x]) => {
                  const group = groups.find((g) => g.account.toLowerCase() === key)
                  return (
                    <li key={key}>
                      {t(
                        "{0} 的 Exit 申報 {1} USDC，{2}可領取；可挑戰 {3} 張（保留 {4} USDC）",
                        shortAddress(key) ?? key,
                        formatUsdc(x.amount.toString()),
                        relativeTime(Number(x.claimableAt), Number(view.now)) ?? '',
                        group?.items.length ?? 0,
                        formatUsdc((group?.total ?? BigInt(0)).toString())
                      )}
                    </li>
                  )
                })}
              </ul>
              <ul className="max-h-80 divide-y-2 divide-dashed divide-line overflow-y-auto rounded-[12px] bg-surface-subtle">
                {rows
                  .filter((row) => row.evidence.lock && activeExits.some(([key]) => key === row.evidence.lock?.auth.user.toLowerCase()))
                  .slice(0, MAX_ROWS)
                  .map((row) => {
                    const lock = row.evidence.lock as LockItem
                    return (
                      <li key={row.evidence.macaroonId} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-3 py-2.5 text-xs">
                        <span className="font-mono text-text-secondary" title={row.evidence.macaroonId}>
                          {row.evidence.macaroonId.slice(0, 10)}…{row.evidence.macaroonId.slice(-6)}
                        </span>
                        <span className="text-text-muted">{t("付款人 {0}", shortAddress(lock.auth.user) ?? '—')}</span>
                        <span className="tabular-nums text-ink">{t("上限 {0} USDC", formatUsdc(lock.auth.maxCap.toString()))}</span>
                        {row.rejected && row.status.state === 'challengeable' ? (
                          <StatusBadge tone="danger">{row.rejected}</StatusBadge>
                        ) : (
                          <StatusBadge tone={TONE[row.status.state]}>{challengeStateText(row.status.state)}</StatusBadge>
                        )}
                      </li>
                    )
                  })}
              </ul>
            </>
          )}

          <TxActionButton status={flow.status} steps={flow.steps} onClick={submit} disabled={!gate.ok || flow.busy || view.checking || ready.length === 0 || mismatch}>
            {ready.length > 0 ? t("挑戰 {0} 張憑證（保留 {1} USDC）", ready.length, formatUsdc(readyTotal.toString())) : t("挑戰 Exit")}
          </TxActionButton>
        </div>
      </section>

      <aside className="space-y-4">
        <div className="card card-body">
          <p className="mb-3 text-sm font-medium text-ink">{t("進度")}</p>
          <FlowSteps steps={flow.steps} status={flow.status} error={flow.error} explorer={c.explorer} />
        </div>
      </aside>
    </div>
  )
}
