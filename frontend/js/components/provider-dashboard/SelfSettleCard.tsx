'use client'
import { t, tn, lazy } from '@/libs/i18n'

/**
 * 以證據檔自行送鏈結算。Gateway 停機時不必寫程式也能收回應得的款項。
 *
 * 檔案只在瀏覽器讀取，不上傳。合約位址取自部署資訊，Gateway 停機時用建置時釘選的值；證據檔裡的 Vault 必須相同才會送出。
 * 付 gas 的帳戶不必是供應商本人（任何人都能代送），款項一律入憑證上的供應商帳戶。
 * 交易由使用者的錢包送出，加價與重送由錢包處理；結果不明時重新檢查即可，鏈上以憑證編號去重，不會重複扣款。
 */
import { useCallback, useEffect, useRef, useState, type ChangeEvent } from 'react'
import { FileUp, RefreshCw } from 'lucide-react'
import Link from 'next/link'
import { encodeFunctionData, parseEventLogs, WaitForTransactionReceiptTimeoutError, type PublicClient } from 'viem'
import Notice from '@/js/components/status/Notice'
import { useActionGate } from '@/js/components/tx/ActionGate'
import FlowSteps from '@/js/components/tx/FlowSteps'
import TxActionButton from '@/js/components/tx/TxActionButton'
import { StatusBadge } from '@/js/components/ui/primitives'
import { VAULT_ABI, withErrors } from '@/libs/contracts'
import { relativeTime } from '@/libs/credentials'
import type { Tone } from '@/libs/credentials'
import { featureAccess } from '@/libs/environment'
import { formatUsdc, shortAddress } from '@/libs/format'
import { useConsole } from '@/libs/hooks/useConsole'
import { useTxFlow, useWalletSession, waitForIndexer } from '@/libs/hooks/useTxFlow'
import { FlowError, readClient, verifyDeployment } from '@/libs/onchain'
import { sameAddress } from '@/libs/relay'
import {
  MAX_BATCH_GAS,
  byExpiry,
  classifyEvidence,
  isReady,
  mapLimit,
  parseEvidenceFile,
  planBatches,
  rejectReasonText,
  type EvidenceState,
  type EvidenceStatus,
  type EvidenceTiming,
  type ParsedEvidenceFile,
  type SettlementEvidence,
  type SettlementItem,
} from '@/libs/self-settle'

type Address = `0x${string}`

const ABI = withErrors(VAULT_ABI)
const MAX_FILE_BYTES = 64 * 1024 * 1024
const MAX_ROWS = 200
const READ_CONCURRENCY = 4
const RECEIPT_TIMEOUT_MS = 180_000
/** 結算期限只剩這麼久時標示提醒 */
const DEADLINE_WARN_SEC = BigInt(30 * 60)

const STEPS = lazy(() => ([
  { key: 'check', label: t("核對合約與模擬結算") },
  { key: 'send', label: t("送出結算交易") },
  { key: 'sync', label: t("Gateway 同步") },
]))

const STATE_VIEW: Record<EvidenceState, { tone: Tone; label: () => string }> = {
  'ready-phase1': { tone: 'brand', label: () => t("可送出（階段一）") },
  'ready-phase2': { tone: 'brand', label: () => t("可送出（階段二）") },
  waiting: { tone: 'info', label: () => t("等待階段二") },
  settled: { tone: 'success', label: () => t("已在鏈上結算") },
  'deadline-passed': { tone: 'danger', label: () => t("已過結算期限") },
  zero: { tone: 'neutral', label: () => t("用量為 0，不需上鏈") },
  'no-report': { tone: 'neutral', label: () => t("沒有已簽名的用量回報") },
  invalid: { tone: 'danger', label: () => t("證據內容有誤") },
  unknown: { tone: 'warning', label: () => t("讀不到鏈上狀態") },
}

interface Row {
  evidence: SettlementEvidence
  status: EvidenceStatus
  /** 這次送出後合約拒絕的原因 */
  rejected: string | null
}

interface ChainView {
  rows: Row[]
  now: bigint | null
  checking: boolean
  error: string | null
}

async function readTiming(reader: PublicClient, vault: Address): Promise<EvidenceTiming> {
  const [grace, selfWindow, block] = await Promise.all([
    reader.readContract({ address: vault, abi: VAULT_ABI, functionName: 'SETTLEMENT_GRACE' }),
    reader.readContract({ address: vault, abi: VAULT_ABI, functionName: 'SELF_SETTLE_WINDOW' }),
    reader.getBlock(),
  ])
  return { now: block.timestamp, grace, selfWindow }
}

/** 讀鏈上狀態並分類。單筆讀不到時標為「讀不到」，不當成失敗。 */
async function readStatuses(reader: PublicClient, vault: Address, evidences: readonly SettlementEvidence[]) {
  const timing = await readTiming(reader, vault)
  const settled = await mapLimit(evidences, READ_CONCURRENCY, (e) =>
    e.item ? reader.readContract({ address: vault, abi: VAULT_ABI, functionName: 'isSettled', args: [e.macaroonId] }) : Promise.resolve(false)
  )
  return { timing, statuses: evidences.map((e, i) => classifyEvidence(e, timing, settled[i])) }
}

const itemBytes = (item: SettlementItem) => (encodeFunctionData({ abi: VAULT_ABI, functionName: 'postSettlement', args: [[item]] }).length - 2) / 2

export default function SelfSettleCard() {
  const c = useConsole()
  const gate = useActionGate(c.env, c.account, 'self-settle')
  const getSession = useWalletSession()
  const flow = useTxFlow(STEPS)
  const access = featureAccess(c.env, 'self-settle')
  const deployment = access.ok ? access.deployment : null
  const vault = (deployment?.contracts.vault ?? null) as Address | null
  const chainId = deployment?.chainId ?? null

  const [fileName, setFileName] = useState<string | null>(null)
  const [file, setFile] = useState<ParsedEvidenceFile | null>(null)
  const [fileError, setFileError] = useState<string | null>(null)
  const [view, setView] = useState<ChainView>({ rows: [], now: null, checking: false, error: null })
  const rejectedRef = useRef<Map<string, string>>(new Map())
  const requestRef = useRef(0)

  const mismatch =
    file !== null && deployment !== null && (file.chainId !== deployment.chainId || !sameAddress(file.vault, deployment.contracts.vault))

  const refresh = useCallback(
    async (parsed: ParsedEvidenceFile) => {
      if (!vault || chainId === null || parsed.chainId !== chainId || !sameAddress(parsed.vault, vault)) return
      const request = ++requestRef.current
      setView((v) => ({ ...v, checking: true, error: null }))
      try {
        const { timing, statuses } = await readStatuses(readClient(chainId), vault, parsed.evidences)
        if (request !== requestRef.current) return
        setView({
          rows: parsed.evidences.map((evidence, i) => ({ evidence, status: statuses[i], rejected: rejectedRef.current.get(evidence.macaroonId.toLowerCase()) ?? null })),
          now: timing.now,
          checking: false,
          error: null,
        })
      } catch {
        if (request !== requestRef.current) return
        setView((v) => ({ ...v, checking: false, error: t("無法讀取鏈上狀態（RPC 暫時無法連線），請稍後重新檢查。") }))
      }
    },
    [vault, chainId]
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
    setView({ rows: [], now: null, checking: false, error: null })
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
  const readyRows = rows.filter((row) => isReady(row.status.state))
  const counts = rows.reduce<Partial<Record<EvidenceState, number>>>((acc, row) => {
    acc[row.status.state] = (acc[row.status.state] ?? 0) + 1
    return acc
  }, {})
  const readyAmount = readyRows.reduce((sum, row) => sum + (row.evidence.amount ?? BigInt(0)), BigInt(0))
  const wallet = c.account.mode === 'wallet' ? c.address : null
  const othersProvider = wallet !== null && rows.some((row) => row.evidence.provider && !sameAddress(row.evidence.provider, wallet))

  const submit = () =>
    file &&
    void flow
      .run(async (ctx) => {
        const current = featureAccess(c.env, 'self-settle')
        if (!current.ok) throw new FlowError(current.message)
        const target = current.deployment
        const address = target.contracts.vault as Address
        if (file.chainId !== target.chainId || !sameAddress(file.vault, address)) throw new FlowError(t("證據檔屬於另一個部署，沒有送出。"))
        const session = await getSession(target.chainId)
        const candidates = await ctx.step('check', async () => {
          await verifyDeployment(session.publicClient, target.chainId, target.contracts)
          // 以送交易的節點重新判定：階段可能已經改變，或憑證已被別人結算
          const { statuses } = await readStatuses(session.publicClient, address, file.evidences)
          const ready = file.evidences.filter((_, i) => isReady(statuses[i].state))
          // 每一筆先單獨模擬，會被拒的不送（單筆錯誤不會毒化整批，但會白付 gas）
          const simulated = await mapLimit(ready, READ_CONCURRENCY, async (e) => {
            const { result } = await session.publicClient.simulateContract({
              account: session.account,
              address,
              abi: ABI,
              functionName: 'postSettlement',
              args: [[e.item as SettlementItem]],
            })
            return result[0] === BigInt(1)
          })
          const passed = ready.filter((_, i) => simulated[i] === true)
          ready.forEach((e, i) => {
            const key = e.macaroonId.toLowerCase()
            if (simulated[i] === true) rejectedRef.current.delete(key)
            // null 是節點出錯：結果未知，不能說成合約會拒絕
            else if (simulated[i] === null) rejectedRef.current.set(key, t("節點暫時無法模擬，這次沒有送出；稍後重新檢查"))
            else rejectedRef.current.set(key, t("模擬未通過：簽名無效或付款人的鏈上餘額不足"))
          })
          if (passed.length === 0) {
            if (simulated.some((x) => x === null)) throw new FlowError(t("節點暫時無法模擬，沒有送出交易；稍後重新檢查。"))
            throw new FlowError(t("沒有可送出的憑證，沒有送出交易。"))
          }
          ctx.detail('check', t("可送出 {0} 筆；模擬未通過 {1} 筆", passed.length, ready.length - passed.length))
          return [...passed].sort(byExpiry)
        })

        const lastBlock = await ctx.step('send', async () => {
          const queue = planBatches(candidates, (e) => itemBytes(e.item as SettlementItem))
          let sent = 0
          let applied = 0
          let rejected = 0
          let block: bigint | null = null
          while (queue.length > 0) {
            const batch = queue.shift() as SettlementEvidence[]
            const items = batch.map((e) => e.item as SettlementItem)
            const request = { account: session.account, address, abi: ABI, functionName: 'postSettlement', args: [items] } as const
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
            ctx.detail('send', t("第 {0} 筆交易：{1} 張憑證，請在錢包確認", sent, batch.length))
            const hash = await session.walletClient.writeContract({ ...request, chain: session.chain })
            ctx.tx('send', hash)
            let receipt
            try {
              receipt = await session.publicClient.waitForTransactionReceipt({ hash, timeout: RECEIPT_TIMEOUT_MS })
            } catch (error) {
              if (error instanceof WaitForTransactionReceiptTimeoutError) {
                throw new FlowError(t("交易還沒確認，不代表失敗。稍後重新檢查；鏈上以憑證編號去重，重送也不會重複扣款。"))
              }
              throw error
            }
            if (receipt.status !== 'success') throw new FlowError(t("交易已上鏈但執行失敗（revert），這一批沒有結算。"))
            block = receipt.blockNumber
            const logs = receipt.logs.filter((log) => sameAddress(log.address, address))
            applied += parseEventLogs({ abi: VAULT_ABI, eventName: 'SettlementItemApplied', logs }).length
            for (const log of parseEventLogs({ abi: VAULT_ABI, eventName: 'SettlementItemRejected', logs })) {
              rejected += 1
              rejectedRef.current.set(log.args.macaroonId.toLowerCase(), rejectReasonText(Number(log.args.reason)))
            }
          }
          ctx.detail('send', t("已上鏈 {0} 張，被拒 {1} 張", applied, rejected))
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
      <section className="card" aria-labelledby="self-settle">
        <div className="card-header">
          <h2 id="self-settle" className="card-title">
            {t("以證據檔自行結算")}
          </h2>
          {fileName && <span className="truncate text-xs text-text-muted">{fileName}</span>}
        </div>
        <div className="card-body space-y-4">
          <p className="text-xs text-text-muted">
            {t("讀入備份的證據檔，直接送鏈結算。到期後 2 小時內需要 Gateway 的結算附署，之後的 2 小時不需要；再晚就不能結算。檔案只在瀏覽器讀取，不會上傳。")}
          </p>
          {gate.notice}
          {c.env.status === 'unavailable' && (
            <p className="text-xs text-text-muted">
              {tn(
                "這個網站沒有內建合約位址，Gateway 停機時無法確認要送到哪個合約。請改用付款中介層的自行結算功能（見{0}的步驟 7）。",
                <Link key="guide" href="/provider-dashboard/integration" className="underline underline-offset-2 hover:text-ink">{t("整合教學")}</Link>
              )}
            </p>
          )}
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
              <p>{t("備份時沒有取得全部憑證，檔案以外的憑證不會被結算。Gateway 恢復後請重新備份。")}</p>
            </Notice>
          )}
          {othersProvider && <p className="text-xs text-text-muted">{t("目前的錢包不是部分憑證的供應商：仍可代送並支付 gas，款項一律入憑證上的供應商帳戶。")}</p>}

          {rows.length > 0 && (
            <>
              <p className="text-sm text-text-secondary">
                {t("共 {0} 張：可送出 {1} 張（{2} USDC）、等待階段二 {3} 張、已結算 {4} 張、已過期限 {5} 張", rows.length, readyRows.length, formatUsdc(readyAmount.toString()), counts.waiting ?? 0, counts.settled ?? 0, counts['deadline-passed'] ?? 0)}
              </p>
              <ul className="max-h-80 divide-y-2 divide-dashed divide-line overflow-y-auto rounded-[12px] bg-surface-subtle">
                {rows.slice(0, MAX_ROWS).map((row) => {
                  const look = STATE_VIEW[row.status.state]
                  const urgent = view.now !== null && isReady(row.status.state) && row.status.deadline !== null && row.status.deadline - view.now <= DEADLINE_WARN_SEC
                  return (
                    <li key={row.evidence.macaroonId} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-3 py-2.5 text-xs">
                      <span className="font-mono text-text-secondary" title={row.evidence.macaroonId}>
                        {row.evidence.macaroonId.slice(0, 10)}…{row.evidence.macaroonId.slice(-6)}
                      </span>
                      <span className="text-text-muted">{shortAddress(row.evidence.provider ?? '') ?? '—'}</span>
                      <span className="tabular-nums text-ink">{row.evidence.amount !== null ? `${formatUsdc(row.evidence.amount.toString())} USDC` : '—'}</span>
                      <span className="flex flex-wrap items-center gap-2">
                        {view.now !== null && row.status.state === 'waiting' && row.status.phase2At !== null && (
                          <span className="text-text-muted">{t("{0}可送出", relativeTime(Number(row.status.phase2At), Number(view.now)) ?? '')}</span>
                        )}
                        {view.now !== null && isReady(row.status.state) && row.status.deadline !== null && (
                          <span className={urgent ? 'font-medium text-red-700' : 'text-text-muted'}>{t("{0}截止", relativeTime(Number(row.status.deadline), Number(view.now)) ?? '')}</span>
                        )}
                        {row.rejected && row.status.state !== 'settled' ? <StatusBadge tone="danger">{row.rejected}</StatusBadge> : <StatusBadge tone={look.tone}>{look.label()}</StatusBadge>}
                      </span>
                    </li>
                  )
                })}
              </ul>
              {rows.length > MAX_ROWS && <p className="text-xs text-text-muted">{t("只列出前 {0} 張；送出時會處理全部可送出的憑證。", MAX_ROWS)}</p>}
            </>
          )}

          <TxActionButton status={flow.status} steps={flow.steps} onClick={submit} disabled={!gate.ok || flow.busy || view.checking || readyRows.length === 0 || mismatch}>
            {readyRows.length > 0 ? t("送出 {0} 張憑證的結算", readyRows.length) : t("送出結算")}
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
