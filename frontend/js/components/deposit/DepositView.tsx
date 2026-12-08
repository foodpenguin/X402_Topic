'use client'
import { t, lazy } from '@/libs/i18n'

/**
 * 入金（四種方式並列為分頁）：
 *   錢包入金   Vault.deposit（同鏈，自付 gas）
 *   免 gas     EIP-3009 簽名＋代送（同鏈）
 *   跨鏈       來源鏈（見 libs/chains.ts 的 SOURCE_CHAINS）→ 目標鏈，Circle CCTP V2；可錢包燒毀、免 gas 或用其他代幣
 *   其他代幣   經 Uniswap v3 換成 USDC 後入金（同鏈）
 * 上層四個分頁的副說明標出「同鏈」或「跨鏈」，與跨鏈分頁裡的付款方式（錢包燒毀／免 gas／其他代幣）區分層級。
 * 每種方式入帳都以 Vault 的 Deposit 事件為準；周邊合約對 Vault 沒有任何角色。
 */
import { useRouter, useSearchParams } from 'next/navigation'
import CrossChainDeposit from '@/js/components/deposit/CrossChainDeposit'
import GaslessDeposit from '@/js/components/deposit/GaslessDeposit'
import WalletDeposit from '@/js/components/deposit/WalletDeposit'
import ZapDeposit from '@/js/components/deposit/ZapDeposit'
import PageHeader from '@/js/components/PageHeader'
import EnvironmentNotice, { ContractSourceNote } from '@/js/components/status/EnvironmentNotice'
import WalletNotice from '@/js/components/status/WalletNotice'
import { chainDisplayName, crossChainSourceChains } from '@/libs/chains'
import { useConsole } from '@/libs/hooks/useConsole'

const METHODS = lazy(() => ([
  { key: 'wallet', label: t("錢包入金"), note: t("同鏈 · 自付 gas") },
  { key: 'gasless', label: t("免 gas 入金"), note: t("同鏈 · 簽名後由 Gateway 代送") },
  { key: 'crosschain', label: t("跨鏈入金"), note: '' },
  { key: 'zap', label: t("其他代幣"), note: t("同鏈 · 換成 USDC 後入金") },
] as const))

type Method = (typeof METHODS)[number]['key']

export default function DepositView() {
  const c = useConsole()
  const params = useSearchParams()
  const router = useRouter()
  const raw = params?.get('method')
  const method: Method = METHODS.some((m) => m.key === raw) ? (raw as Method) : 'wallet'
  const select = (key: Method) => router.replace(key === 'wallet' ? '/deposit' : `/deposit?method=${key}`, { scroll: false })

  const available: Record<Method, boolean | null> = {
    wallet: true,
    gasless: c.meta ? c.meta.features.gasless?.deposit ?? null : null,
    crosschain: c.meta ? c.meta.features.crosschain : null,
    zap: c.meta ? c.meta.features.zap?.destination ?? null : null,
  }

  // 跨鏈分頁的副說明：來源鏈取自前端內建的清單（與跨鏈入金頁可選的來源鏈一致），目標鏈是 Gateway 回報的網路
  const sourceNames = crossChainSourceChains(c.meta?.chainId).map((chain) => chainDisplayName(chain.id))
  const crossNote =
    c.meta && sourceNames.length > 0 ? t("跨鏈 · {0} → {1}", sourceNames.join(' / '), chainDisplayName(c.meta.chainId)) : t("跨鏈 · 從其他網路的 USDC")

  return (
    <>
      <PageHeader
        title={t("入金")}
        description={t("把 USDC 存進 Vault 才能取得支付憑證。錢包入金自付少量 ETH 當 gas；免 gas 入金由 Gateway 代送，費用從入金金額扣除。交易確認後，通常還要再等幾分鐘的區塊確認，才會計入可用餘額。")}
        help="/docs/guide#deposit"
      />
      <div className="page space-y-5">
        <div className="space-y-3 empty:hidden">
          <EnvironmentNotice result={c.envResult} />
          <WalletNotice wallet={c.account.wallet} />
        </div>
        <div role="tablist" aria-label={t("入金方式")} className="grid grid-cols-2 gap-2 md:grid-cols-4">
          {METHODS.map((m) => {
            const active = method === m.key
            const off = available[m.key] === false
            return (
              <button
                key={m.key}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => select(m.key)}
                className={`rounded-[14px] px-4 py-3 text-left transition-colors ${
                  active ? 'bg-brand-soft shadow-[inset_4px_0_0_rgb(var(--c-brand)),inset_0_0_0_1.5px_rgb(var(--c-brand)/var(--selected-ring))]' : 'bg-surface-subtle hover:bg-surface-muted'
                }`}
              >
                <span className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
                  <span className={`whitespace-nowrap text-sm font-medium ${active ? 'text-ink' : 'text-text-secondary'}`}>{m.label}</span>
                  {off && <span className="badge-neutral">{t("未啟用")}</span>}
                </span>
                <span className="mt-0.5 block text-xs text-text-muted">{m.key === 'crosschain' ? crossNote : m.note}</span>
              </button>
            )
          })}
        </div>
        <div role="tabpanel">
          {method === 'wallet' && <WalletDeposit />}
          {method === 'gasless' && <GaslessDeposit />}
          {method === 'crosschain' && <CrossChainDeposit />}
          {method === 'zap' && <ZapDeposit />}
        </div>
        <ContractSourceNote result={c.envResult} />
      </div>
    </>
  )
}
