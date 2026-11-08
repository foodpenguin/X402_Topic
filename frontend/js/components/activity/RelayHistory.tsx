'use client'
import { t } from '@/libs/i18n'

/**
 * 代送紀錄（FE-REQ-06；規格 v3 §13.4）：免 gas 入金、跨鏈燒毀與代送出金的請求清單（GET /user/{addr}/gasless/requests）。
 *
 * 入金與出金頁只在當次流程中追蹤進度；離開頁面後在這裡仍看得到每一筆走到哪一步。
 * 有未完成的請求時每 10 秒更新，全部完成後改為每 60 秒。失敗、過期與取消都表示授權沒有被使用、資金沒有變動。
 */
import { useEffect, useState } from 'react'
import Link from 'next/link'
import { Send } from 'lucide-react'
import { QueryFootnote } from '@/js/components/status/CardStatus'
import { EmptyState, Pagination, StatusBadge, TxHashLink } from '@/js/components/ui/primitives'
import type { RelayRequest } from '@/libs/api/funds'
import { explorerUrl } from '@/libs/chains'
import { relativeTime } from '@/libs/credentials'
import { formatUsdc } from '@/libs/format'
import { useUserRelayRequests } from '@/libs/hooks/useGatewayQueries'
import type { DeploymentScope } from '@/libs/query-keys'
import { isRelayActive, relayKindText, relayNeedsReview, relayPhase, relayPhaseView } from '@/libs/relay-status'

const PAGE_SIZE = 10

function Row({ r, nowSec }: { r: RelayRequest; nowSec: number }) {
  const phase = relayPhase(r)
  const view = relayPhaseView(phase, r.kind)
  return (
    <li className="space-y-1.5 px-5 py-3.5">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
        <span className="text-sm font-medium text-ink">{relayKindText(r.kind)}</span>
        <StatusBadge tone={view.tone}>{view.label}</StatusBadge>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-xs text-text-muted">
        <span className="tabular-nums">
          {t("金額 {0} USDC · 手續費 {1} · 實收 {2}", formatUsdc(r.amount), formatUsdc(r.fee), formatUsdc(r.netAmount))}
        </span>
        <span>{r.createdAt !== null ? relativeTime(r.createdAt, nowSec) : '—'}</span>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-xs">
        <TxHashLink hash={r.txHash} explorer={explorerUrl(r.chainId)} />
        {r.external && <span className="text-text-muted">{t("由其他人以同一份簽名送出")}</span>}
      </div>
      {phase === 'failed' && r.lastError && <p className="text-xs text-red-700">{t("原因：{0}", r.lastError)}</p>}
      {relayNeedsReview(r) && <p className="text-xs text-amber-800">{t("出金紀錄需要人工核對，請聯絡營運者。")}</p>}
      {r.kind === 'BURN' && phase === 'done' && (
        <Link href="/deposit?method=crosschain" className="link text-xs">
          {t("到跨鏈入金查看到帳")}
        </Link>
      )}
    </li>
  )
}

export default function RelayHistory({
  scope,
  address,
  nowSec,
  idleMessage,
  waiting,
}: {
  scope: DeploymentScope | null
  address: string | null
  nowSec: number
  idleMessage: string
  waiting: boolean
}) {
  const [page, setPage] = useState(1)
  const [active, setActive] = useState(false)
  useEffect(() => setPage(1), [address])
  const query = useUserRelayRequests(scope, address, page, PAGE_SIZE, active)
  const view = query.view
  const list = view.state === 'ready' ? view.data : null

  // 這一頁有未完成的請求時，輪詢較密
  useEffect(() => {
    setActive(list ? list.data.some((r) => isRelayActive(relayPhase(r))) : false)
  }, [list])

  return (
    <section className="card overflow-hidden" aria-labelledby="relay-history">
      <div className="card-header">
        <h2 id="relay-history" className="card-title">
          {t("代送紀錄")}
        </h2>
        {active && <span className="text-xs text-text-muted">{t("有進行中的請求，自動更新中")}</span>}
      </div>
      <p className="px-5 pt-4 text-xs text-text-muted">
        {t("免 gas 入金、跨鏈燒毀與代送出金的進度。失敗、過期與取消都表示授權沒有被使用，資金沒有變動。")}
      </p>

      {(view.state === 'loading' || (view.state === 'idle' && waiting)) && (
        <div className="space-y-3 px-5 py-5" aria-busy="true">
          <div className="skeleton h-12" />
          <div className="skeleton h-12" />
        </div>
      )}
      {view.state === 'idle' && !waiting && <EmptyState icon={<Send size={18} />} title={idleMessage} />}
      <div className="px-5 empty:hidden">
        <QueryFootnote view={view} retry={query.retry} />
      </div>
      {list && list.data.length === 0 && <EmptyState icon={<Send size={18} />} title={t("沒有代送請求")} />}
      {list && list.data.length > 0 && (
        <>
          <ul className="mt-2 divide-y-2 divide-dashed divide-line">
            {list.data.map((r) => (
              <Row key={r.id} r={r} nowSec={nowSec} />
            ))}
          </ul>
          {list.pagination.totalPages > 1 && (
            <div className="border-t-2 border-dashed border-line px-5 py-3">
              <Pagination page={page} totalPages={list.pagination.totalPages} totalItems={list.pagination.totalItems} onChange={setPage} />
            </div>
          )}
        </>
      )}
    </section>
  )
}
