'use client'
import { t, lazy } from '@/libs/i18n'

/**
 * 舉證雙簽（FE-REQ-03；規格 v3 §6.4、D14）。
 *
 * 供應商對同一張憑證簽了兩個不同金額時，任何人可出示兩份簽名呼叫 Dispute.slashEquivocation：合約記下較低的金額，
 * 憑證已上鏈且沒有進行中的爭議時當場補償使用者，並對已註冊的供應商罰沒一次質押（10%）。
 *
 * 兩個步驟：
 *   1. 取得並核對：以錢包簽名查詢（使用者或供應商本人）取得 Gateway 收過的全部回報，另讀憑證上鏈交易中的那份；
 *      在本機以 EIP-712 還原簽署者，只採用供應商本人簽的，挑出金額最低與最高的一對。這一步不送交易。
 *   2. 送出舉證：核對合約、模擬後送出。重複舉證不會重複罰沒（合約只會更新較低金額）。
 */
import { useState } from 'react'
import { AlertTriangle, Search } from 'lucide-react'
import { parseEventLogs, WaitForTransactionReceiptTimeoutError, type Hex } from 'viem'
import Notice from '@/js/components/status/Notice'
import { useActionGate } from '@/js/components/tx/ActionGate'
import FlowSteps from '@/js/components/tx/FlowSteps'
import TxActionButton from '@/js/components/tx/TxActionButton'
import { fetchMacaroonEvidence } from '@/libs/api/funds'
import { DISPUTE_ABI, withErrors } from '@/libs/contracts'
import { featureAccess } from '@/libs/environment'
import { findEquivocation, parseEvidenceResponse, reportFromSettlementInput, reportSourceText, type EquivocationPair } from '@/libs/equivocation'
import { formatUsdc, shortAddress } from '@/libs/format'
import { useAuthQuery } from '@/libs/hooks/useAuthQuery'
import { useConsole } from '@/libs/hooks/useConsole'
import { useTxFlow, useWalletSession, waitForIndexer } from '@/libs/hooks/useTxFlow'
import { FlowError, flowErrorMessage, isMissingContractFunction, readClient, verifyDeployment } from '@/libs/onchain'
import { sameAddress } from '@/libs/relay'

type Address = `0x${string}`

const ABI = withErrors(DISPUTE_ABI)
const RECEIPT_TIMEOUT_MS = 180_000

const STEPS = lazy(() => ([
  { key: 'check', label: t("核對合約與模擬舉證") },
  { key: 'send', label: t("送出舉證交易") },
  { key: 'sync', label: t("Gateway 同步") },
]))

interface Found {
  macaroonId: Hex
  provider: Address
  chainId: number
  vault: Address
  pair: EquivocationPair | null
  /** 採用的回報份數（簽署者是供應商且不重複）與全部份數 */
  total: number
  /** 讀不到上鏈交易時的說明 */
  chainNote: string | null
  /** 鏈上已證明的較低金額；舊版合約或讀不到時為 null */
  provenLower: bigint | null
  punished: boolean | null
}

export default function EquivocationCard({ macaroonId }: { macaroonId: string }) {
  const c = useConsole()
  const gate = useActionGate(c.env, c.account)
  const authQuery = useAuthQuery(c.env)
  const getSession = useWalletSession()
  const flow = useTxFlow(STEPS)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [found, setFound] = useState<Found | null>(null)

  const lookup = async () => {
    setLoading(true)
    setError(null)
    setFound(null)
    flow.reset()
    try {
      const auth = await authQuery(macaroonId)
      const info = parseEvidenceResponse(await fetchMacaroonEvidence(macaroonId, auth))
      const access = featureAccess(c.env, 'dispute')
      if (!access.ok) throw new FlowError(access.message)
      const deployment = access.deployment
      if (info.chainId !== deployment.chainId || !sameAddress(info.vault, deployment.contracts.vault)) {
        throw new FlowError(t("這張憑證屬於另一個部署，不能在這裡舉證。"))
      }
      const reader = readClient(deployment.chainId)
      const reports = [...info.reports]
      let chainNote: string | null = null
      if (info.onChainTxHash) {
        try {
          const tx = await reader.getTransaction({ hash: info.onChainTxHash })
          const onChain = reportFromSettlementInput(tx.input, info.macaroonId)
          if (onChain) reports.push(onChain)
          else chainNote = t("上鏈交易不是直接呼叫 Vault 的結算函式，無法從中取出回報。")
        } catch {
          chainNote = t("讀不到憑證的上鏈交易（RPC 暫時無法連線），只用 Gateway 收過的回報核對。")
        }
      }
      const pair = await findEquivocation(reports, info)
      // 舊版合約沒有這兩個讀取函式：略過，不影響舉證
      let provenLower: bigint | null = null
      let punished: boolean | null = null
      const dispute = deployment.contracts.dispute as Address
      try {
        const [proven, amount] = await reader.readContract({ address: dispute, abi: DISPUTE_ABI, functionName: 'getProvenLowerAmount', args: [info.macaroonId, info.provider] })
        provenLower = proven ? amount : null
        punished = await reader.readContract({ address: dispute, abi: DISPUTE_ABI, functionName: 'isEquivocationPunished', args: [info.macaroonId, info.provider] })
      } catch (readError) {
        if (!isMissingContractFunction(readError)) chainNote = chainNote ?? t("讀不到合約上的舉證紀錄，仍可送出（模擬會先核對）。")
      }
      setFound({
        macaroonId: info.macaroonId,
        provider: info.provider,
        chainId: info.chainId,
        vault: info.vault,
        pair,
        total: reports.length,
        chainNote,
        provenLower,
        punished,
      })
    } catch (lookupError) {
      setError(flowErrorMessage(lookupError))
    } finally {
      setLoading(false)
    }
  }

  const pair = found?.pair ?? null
  // 鏈上已記下的較低金額不高於這次的：再舉證只會多一筆紀錄，不會增加補償
  const nothingNew = pair !== null && found?.provenLower !== null && found?.provenLower !== undefined && found.provenLower <= pair.lower

  const submit = () =>
    found &&
    pair &&
    void flow.run(async (ctx) => {
      const access = featureAccess(c.env, 'dispute')
      if (!access.ok) throw new FlowError(access.message)
      const target = access.deployment
      if (found.chainId !== target.chainId || !sameAddress(found.vault, target.contracts.vault)) throw new FlowError(t("這張憑證屬於另一個部署，沒有送出。"))
      const session = await getSession(target.chainId)
      const dispute = target.contracts.dispute as Address
      const request = {
        account: session.account,
        address: dispute,
        abi: ABI,
        functionName: 'slashEquivocation',
        args: [pair.a.report, pair.a.signature, pair.b.report, pair.b.signature],
      } as const
      await ctx.step('check', async () => {
        await verifyDeployment(session.publicClient, target.chainId, target.contracts, { dispute: true })
        await session.publicClient.simulateContract(request)
      })
      const block = await ctx.step('send', async () => {
        const hash = await session.walletClient.writeContract({ ...request, chain: session.chain })
        ctx.tx('send', hash)
        let receipt
        try {
          receipt = await session.publicClient.waitForTransactionReceipt({ hash, timeout: RECEIPT_TIMEOUT_MS })
        } catch (waitError) {
          if (waitError instanceof WaitForTransactionReceiptTimeoutError) {
            throw new FlowError(t("交易還沒確認，不代表失敗。稍後重新整理；重複舉證不會重複罰沒。"))
          }
          throw waitError
        }
        if (receipt.status !== 'success') throw new FlowError(t("交易已上鏈但執行失敗（revert），舉證沒有成立。"))
        const logs = receipt.logs.filter((log) => sameAddress(log.address, dispute))
        try {
          const [event] = parseEventLogs({ abi: DISPUTE_ABI, eventName: 'EquivocationSlashed', logs })
          if (event) {
            ctx.detail('send', t("已舉證：罰沒 {0} USDC，補償使用者 {1} USDC", formatUsdc(event.args.slashAmount.toString()), formatUsdc(event.args.compensation.toString())))
          }
        } catch {
          // 舊版合約的事件欄位不同：交易已成功，只是不顯示金額
        }
        return receipt.blockNumber
      })
      if (target.offline) ctx.skip('sync', t("Gateway 無法使用，略過同步；Gateway 恢復後會依鏈上事件更新"))
      else
        await ctx.step('sync', async () => {
          const synced = await waitForIndexer(block)
          if (!synced) ctx.detail('sync', t("交易已生效，Gateway 尚未同步；稍後會自動更新。"))
        })
    })

  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_16rem]">
      <section className="card" aria-labelledby="equivocation">
        <div className="card-header">
          <h2 id="equivocation" className="card-title">
            {t("舉證雙簽")}
          </h2>
          <span className="truncate font-mono text-xs text-text-muted" title={macaroonId}>
            {macaroonId.length > 20 ? `${macaroonId.slice(0, 10)}…${macaroonId.slice(-6)}` : macaroonId}
          </span>
        </div>
        <div className="card-body space-y-4">
          <p className="text-xs text-text-muted">
            {t("供應商對同一張憑證簽了兩個不同金額時，出示兩份簽名即可舉證：合約記下較低的金額並據此補償使用者，對已註冊的供應商罰沒一次質押（10%）。取得簽名需要使用者或供應商本人的錢包簽名查詢，這一步不會送出交易。")}
          </p>
          {gate.notice}
          <button type="button" className="btn-secondary" onClick={() => void lookup()} disabled={!gate.ok || loading || flow.busy}>
            <Search size={16} aria-hidden />
            {loading ? t("取得中…") : found ? t("重新取得並核對") : t("取得並核對簽名")}
          </button>

          {error && <Notice tone="error" title={t("無法取得簽名")}><p>{error}</p></Notice>}
          {found?.chainNote && <p className="text-xs text-text-muted">{found.chainNote}</p>}

          {found && !pair && (
            <Notice tone="info" title={t("找不到可舉證的兩份簽名")}>
              <p>{t("共核對 {0} 份回報：沒有兩份由供應商本人簽署、金額不同的回報。金額相同只差回報時間是合法重試，不算雙簽。", found.total)}</p>
            </Notice>
          )}

          {found && pair && (
            <div className="space-y-2 rounded-[12px] bg-surface-subtle p-3 text-sm">
              <p className="flex items-start gap-2 text-red-700">
                <AlertTriangle size={15} className="mt-0.5 shrink-0" aria-hidden />
                {t("供應商 {0} 對這張憑證簽了兩個金額。", shortAddress(found.provider) ?? found.provider)}
              </p>
              <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-xs">
                {[pair.a, pair.b].map((r, i) => (
                  <div key={r.signature} className="contents">
                    <dt className="text-text-muted">{i === 0 ? t("較低的金額") : t("另一個金額")}</dt>
                    <dd className="text-ink">
                      <span className="tabular-nums">{formatUsdc(r.report.actualAmount.toString())} USDC</span>
                      <span className="ml-2 text-text-muted">{reportSourceText(r.source)}</span>
                    </dd>
                  </div>
                ))}
              </dl>
              {found.punished && <p className="text-xs text-text-muted">{t("這個供應商已因這張憑證被罰沒過，再舉證不會重複罰沒。")}</p>}
              {nothingNew && <p className="text-xs text-text-muted">{t("鏈上已記下不高於這次的較低金額，再舉證不會增加補償。")}</p>}
            </div>
          )}

          <TxActionButton status={flow.status} steps={flow.steps} onClick={submit} disabled={!gate.ok || flow.busy || loading || !pair || nothingNew}>
            {t("送出舉證")}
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
