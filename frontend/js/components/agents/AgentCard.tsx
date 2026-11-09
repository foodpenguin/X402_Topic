'use client'
import { t } from '@/libs/i18n'

/**
 * 一個代理的資料（規劃 §4.3）。每一欄都有 loading、空、錯誤三種狀態，並標示資料來源：
 *   Vault 帳本（可用、圈存、待出金、有效憑證）  Gateway 的 GET /user/{address}/balance（帳本以 Indexer 套用為準）
 *   錢包的 USDC 與 ETH                           目標鏈的公開 RPC（Gateway 停機時照常顯示）
 *   最近一筆鏈上活動                              Gateway 的 GET /user/{address}/transactions
 * Gateway 無法使用時，帳本欄位顯示「無法取得」，不顯示 0。
 */
import { useState } from 'react'
import Link from 'next/link'
import { ArrowDownToLine, Trash2 } from 'lucide-react'
import { QueryFootnote } from '@/js/components/status/CardStatus'
import { AddressText, Stat, TxHashLink } from '@/js/components/ui/primitives'
import type { UserBalance } from '@/libs/api/types'
import { policySummary, type AgentEntry } from '@/libs/agents'
import { ERC20_ABI, VAULT_ABI } from '@/libs/contracts'
import { describeTx, relativeTime } from '@/libs/credentials'
import type { DataView } from '@/libs/data-view'
import { dateFromIso, formatCount, formatUnitsExact, formatUsdc } from '@/libs/format'
import { useChainRead } from '@/libs/hooks/useChainRead'
import type { useConsole } from '@/libs/hooks/useConsole'
import { useUserBalance, useUserTransactions } from '@/libs/hooks/useGatewayQueries'
import { readClient } from '@/libs/onchain'
import { queryKeys } from '@/libs/query-keys'

type ConsoleState = ReturnType<typeof useConsole>
type Address = `0x${string}`

interface StatShape {
  value: string | null
  unit?: string
  loading: boolean
}

/** 一個數值欄位的內容：載入中、無法取得（不顯示 0）、或數字 */
function statOf<T>(view: DataView<T>, available: boolean, waiting: boolean, pick: (data: T) => string | null, unit?: string): StatShape {
  if (!available) return waiting ? { value: null, loading: true } : { value: t("無法取得"), loading: false }
  switch (view.state) {
    case 'idle':
    case 'loading':
      return { value: null, loading: true }
    case 'error':
      return { value: t("無法取得"), loading: false }
    case 'ready': {
      const v = pick(view.data)
      return v === null ? { value: t("暫時無法取得"), loading: false } : { value: v, unit, loading: false }
    }
  }
}

/** 小數最多留 digits 位（捨去，不進位）；整數部分與千分位照舊 */
function trimDecimals(text: string, digits: number): string {
  const dot = text.lastIndexOf('.')
  return dot < 0 ? text : text.slice(0, dot + 1 + digits).replace(/\.?0+$/, '') || '0'
}

const ledger = (view: DataView<UserBalance>, available: boolean, waiting: boolean, pick: (b: UserBalance) => string | null) =>
  statOf(view, available, waiting, pick, 'USDC')

export default function AgentCard({
  entry,
  c,
  onFund,
  onRemove,
  canFund,
}: {
  entry: AgentEntry
  c: ConsoleState
  onFund: (address: string) => void
  onRemove: (address: string) => void
  canFund: boolean
}) {
  const [confirmRemove, setConfirmRemove] = useState(false)
  const deployment = c.deployment
  const usdc = deployment?.contracts.usdc ?? null
  const address = entry.address as Address
  const gatewayReady = c.env.status === 'ready'

  const balance = useUserBalance(c.scope, entry.address)
  const activity = useUserTransactions(c.scope, entry.address, 1, 1)
  const walletUsdc = useChainRead<bigint>(
    c.chainScope && deployment ? queryKeys.chainAccount(c.chainScope, entry.address, 'wallet-usdc') : null,
    async () => {
      const reader = readClient(deployment!.chainId)
      // Gateway 停機且有釘選時沒有 USDC 位址：由 Vault 在鏈上讀取（與送交易前核對用的來源相同）
      const token = (usdc ?? (await reader.readContract({ address: deployment!.contracts.vault as Address, abi: VAULT_ABI, functionName: 'getUSDCAddress' }))) as Address
      return reader.readContract({ address: token, abi: ERC20_ABI, functionName: 'balanceOf', args: [address] })
    }
  )
  const walletEth = useChainRead<bigint>(
    c.chainScope && deployment ? queryKeys.chainAccount(c.chainScope, entry.address, 'wallet-eth') : null,
    () => readClient(deployment!.chainId).getBalance({ address })
  )
  const chainAvailable = deployment !== null

  const available = statOf(balance.view, gatewayReady, c.waiting, (b) => formatUsdc(b.availableBalance), 'USDC')
  const locked = ledger(balance.view, gatewayReady, c.waiting, (b) => formatUsdc(b.lockedBalance))
  const pending = ledger(balance.view, gatewayReady, c.waiting, (b) => (b.withdrawPending === null ? null : formatUsdc(b.withdrawPending)))
  const credentials = statOf(balance.view, gatewayReady, c.waiting, (b) => formatCount(b.activeMacaroons))
  const chainWaiting = c.waiting
  const usdcStat = statOf(walletUsdc.view, chainAvailable, chainWaiting, (v) => formatUnitsExact(v, 6), 'USDC')
  const ethStat = statOf(walletEth.view, chainAvailable, chainWaiting, (v) => trimDecimals(formatUnitsExact(v, 18), 6), 'ETH')

  const last = activity.view.state === 'ready' ? activity.view.data.data[0] ?? null : null
  const lastInfo = last ? describeTx(last, entry.address) : null
  const lastDate = last ? dateFromIso(last.createdAt) : null
  const lastTs = lastDate ? Math.floor(lastDate.getTime() / 1000) : null

  const q = `?address=${entry.address}`
  const added = entry.addedAt > 0 ? new Date(entry.addedAt).toLocaleDateString() : null

  return (
    <article className="card" aria-label={entry.label}>
      <div className="card-header">
        <div className="min-w-0">
          <h3 className="card-title truncate">{entry.label}</h3>
          <p className="mt-0.5 text-xs text-text-muted">
            <AddressText address={entry.address} full />
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <button type="button" className="btn-secondary btn-sm" onClick={() => onFund(entry.address)} disabled={!canFund} title={canFund ? undefined : t("連接錢包後才能替代理入金")}>
            <ArrowDownToLine size={14} aria-hidden />
            {t("入金")}
          </button>
          {confirmRemove ? (
            <span className="flex items-center gap-1.5 text-xs text-text-secondary" role="group" aria-label={t("確認移除")}>
              {t("只從這個瀏覽器的清單移除")}
              <button type="button" className="btn-secondary btn-sm" onClick={() => onRemove(entry.address)}>
                {t("移除")}
              </button>
              <button type="button" className="btn-ghost btn-sm" onClick={() => setConfirmRemove(false)}>
                {t("取消")}
              </button>
            </span>
          ) : (
            <button type="button" className="btn-ghost btn-sm" onClick={() => setConfirmRemove(true)} aria-label={t("從清單移除 {0}", entry.label)}>
              <Trash2 size={14} aria-hidden />
            </button>
          )}
        </div>
      </div>

      <div className="grid grid-cols-2 gap-x-4 gap-y-5 px-5 py-5 md:grid-cols-4">
        <Stat label={t("Vault 可用")} value={available.value} unit={available.unit} loading={available.loading} hint={t("Gateway 帳本")} />
        <Stat label={t("圈存中")} value={locked.value} unit={locked.unit} loading={locked.loading} />
        <Stat label={t("出金處理中")} value={pending.value} unit={pending.unit} loading={pending.loading} />
        <Stat label={t("有效憑證")} value={credentials.value} loading={credentials.loading} hint={t("進行中的支付憑證")} />
        <Stat label={t("錢包 USDC")} value={usdcStat.value} unit={usdcStat.unit} loading={usdcStat.loading} hint={t("鏈上讀取")} />
        <Stat label={t("錢包 ETH")} value={ethStat.value} unit={ethStat.unit} loading={ethStat.loading} hint={t("鏈上讀取")} />
        <div className="col-span-2 min-w-0 space-y-1.5">
          <p className="label">{t("最近一筆鏈上活動")}</p>
          {(activity.view.state === 'loading' || (activity.view.state === 'idle' && gatewayReady)) && (
            <div className="skeleton h-6 w-48" aria-busy="true">
              <span className="sr-only">{t("載入中")}</span>
            </div>
          )}
          {!gatewayReady && activity.view.state === 'idle' && (c.waiting ? <div className="skeleton h-6 w-48" aria-busy="true" /> : <p className="text-sm text-text-secondary">{t("無法取得")}</p>)}
          {activity.view.state === 'error' && <p className="text-sm text-text-secondary">{t("無法取得")}</p>}
          {activity.view.state === 'ready' && !last && <p className="text-sm text-text-secondary">{t("尚無鏈上活動")}</p>}
          {last && lastInfo && (
            <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-ink">
              <span className="font-medium">{lastInfo.label}</span>
              {formatUsdc(lastInfo.amount) && <span className="tabular-nums">{formatUsdc(lastInfo.amount)} USDC</span>}
              {lastTs !== null && <span className="text-xs text-text-muted">{relativeTime(lastTs, c.nowSec) ?? lastDate?.toLocaleString()}</span>}
              <TxHashLink hash={last.txHash} explorer={c.explorer} />
            </p>
          )}
        </div>
      </div>

      <div className="space-y-2 border-t-2 border-dashed border-line px-5 py-3 empty:hidden">
        <QueryFootnote view={balance.view} retry={balance.retry} />
        <QueryFootnote view={walletUsdc.view} retry={walletUsdc.retry} />
        <QueryFootnote view={walletEth.view} retry={walletEth.retry} />
        <QueryFootnote view={activity.view} retry={activity.retry} />
      </div>

      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t-2 border-dashed border-line px-5 py-3 text-sm">
        <span className="text-xs text-text-muted">{t("唯讀檢視")}</span>
        <Link href={`/dashboard${q}`} className="link">
          {t("總覽")}
        </Link>
        <Link href={`/credentials${q}`} className="link">
          {t("支付憑證")}
        </Link>
        <Link href={`/activity${q}`} className="link">
          {t("鏈上活動")}
        </Link>
        {added && <span className="ml-auto text-xs text-text-muted">{t("加入於 {0}", added)}</span>}
      </div>

      <details className="border-t-2 border-dashed border-line px-5 py-3 text-sm">
        <summary className="cursor-pointer text-text-secondary">{entry.policy ? t("預算政策摘要") : t("尚未附預算政策")}</summary>
        {entry.policy ? (
          <dl className="mt-3 grid grid-cols-1 gap-x-6 gap-y-1.5 text-xs sm:grid-cols-2">
            {policySummary(entry.policy).map((line) => (
              <div key={line.label} className="flex justify-between gap-3">
                <dt className="text-text-muted">{line.label}</dt>
                <dd className="text-right tabular-nums text-ink">{line.value}</dd>
              </div>
            ))}
          </dl>
        ) : (
          <p className="mt-2 text-xs text-text-muted">{t("在下方「預算政策檔」產生並附到這個代理，這裡就會顯示摘要。政策只是你產生的檔案，不會送到任何地方。")}</p>
        )}
      </details>
    </article>
  )
}
