'use client'

/**
 * 帳戶餘額（GET /user/{addr}/balance；TASK-FE-A4）。
 *
 * 帳本分桶（規格 v3 §7）：鏈上餘額 = 可用 + 圈存 + 已消費待上鏈 + 待出金。
 * 可用餘額才能取得新憑證或出金；鏈上餘額要等 Indexer 依 safe 區塊同步後才會反映入金。
 * 未知（null）不顯示為 0。
 */
import { AlertTriangle } from 'lucide-react'
import { QueryFootnote } from '@/js/components/status/CardStatus'
import { Stat } from '@/js/components/ui/primitives'
import { formatBlock, formatCount, formatUsdc, isZeroAmount } from '@/libs/format'
import type { GatewayQuery } from '@/libs/hooks/useGatewayQueries'
import type { UserBalance } from '@/libs/api/types'

export default function BalanceOverview({
  balance,
  credentialTotal,
  waiting,
}: {
  balance: GatewayQuery<UserBalance>
  credentialTotal: GatewayQuery<number>
  /** 查詢條件還在準備中（環境或錢包尚未就緒） */
  waiting: boolean
}) {
  const view = balance.view
  const data = view.state === 'ready' ? view.data : null
  const loading = view.state === 'loading' || (view.state === 'idle' && waiting)
  const total = credentialTotal.view.state === 'ready' ? credentialTotal.view.data : null

  const extra: { label: string; value: string }[] = []
  if (data && isZeroAmount(data.withdrawPending) === false) extra.push({ label: '出金處理中', value: formatUsdc(data.withdrawPending) ?? '' })
  if (data && isZeroAmount(data.disputeReserved) === false) extra.push({ label: '爭議保留', value: formatUsdc(data.disputeReserved) ?? '' })
  if (data && isZeroAmount(data.bondHeld) === false) extra.push({ label: '爭議保證金', value: formatUsdc(data.bondHeld) ?? '' })

  return (
    <section className="card" aria-labelledby="balance-title">
      <div className="card-header">
        <h2 id="balance-title" className="card-title">
          Vault 餘額
        </h2>
        {data?.asOf?.appliedBlock !== undefined && data?.asOf?.appliedBlock !== null && (
          <span className="text-xs text-text-muted">反映至區塊 {formatBlock(data.asOf.appliedBlock)}</span>
        )}
      </div>

      <div className="grid grid-cols-2 gap-x-6 gap-y-6 px-5 py-5 lg:grid-cols-4">
        <div className="col-span-2 lg:col-span-1">
          <Stat
            label="可用餘額"
            value={data ? formatUsdc(data.availableBalance) : null}
            unit="USDC"
            loading={loading}
            emphasis
            hint="可用於取得憑證與出金"
          />
        </div>
        <Stat
          label="圈存中"
          value={data ? formatUsdc(data.lockedBalance) : null}
          unit="USDC"
          loading={loading}
          hint={data ? `${formatCount(data.activeMacaroons) ?? '—'} 張憑證進行中` : undefined}
        />
        <Stat
          label="已結算、待上鏈"
          value={data ? formatUsdc(data.spentUnposted) : null}
          unit="USDC"
          loading={loading}
          hint="每小時逐筆上鏈扣款"
        />
        <Stat
          label="Vault 鏈上餘額"
          value={data ? formatUsdc(data.onChainBalance) ?? '暫時無法取得' : null}
          unit={data && data.onChainBalance !== null ? 'USDC' : undefined}
          loading={loading}
          hint={total !== null ? `累計 ${formatCount(total)} 張憑證` : '鏈上實際持有的金額'}
        />
      </div>

      {(extra.length > 0 || data?.deficit) && (
        <div className="space-y-2 border-t border-line px-5 py-3">
          {extra.length > 0 && (
            <p className="flex flex-wrap gap-x-5 gap-y-1 text-xs text-text-secondary">
              {extra.map((item) => (
                <span key={item.label}>
                  {item.label} <span className="font-medium tabular-nums text-ink">{item.value} USDC</span>
                </span>
              ))}
            </p>
          )}
          {data?.deficit && (
            <p className="flex items-start gap-2 text-xs text-red-700">
              <AlertTriangle size={14} className="mt-0.5 shrink-0" aria-hidden />
              帳本與鏈上有差額（deficit），此帳戶的簽發與出金已暫停，請勿依目前數字操作資金。
            </p>
          )}
        </div>
      )}

      <div className="border-t border-line bg-surface-subtle px-5 py-3 text-xs text-text-muted">
        鏈上餘額 ＝ 可用 ＋ 圈存中 ＋ 已結算待上鏈 ＋ 出金處理中。入金要等區塊達到 safe finality 才會計入可用餘額。
        <QueryFootnote view={view} retry={balance.retry} />
      </div>
    </section>
  )
}
