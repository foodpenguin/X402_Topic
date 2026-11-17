'use client'
import { t, lazy } from '@/libs/i18n'

/**
 * 入金（四種方式並列為分頁）：
 *   錢包入金   Vault.deposit（同鏈，自付 gas）
 *   免 gas     EIP-3009 簽名＋代送（規格 §13.2）
 *   跨鏈       Ethereum Sepolia → Base Sepolia，Circle CCTP V2（規格 §12）；可錢包燒毀、免 gas 或用其他代幣（§13.2、§14）
 *   Zap        其他代幣經 Uniswap v3 換成 USDC 後入金（規格 §14）
 * 每種方式入帳都以 Vault 的 Deposit 事件為準；周邊合約對 Vault 沒有任何角色。
 */
import { useRouter, useSearchParams } from 'next/navigation'
import CrossChainDeposit from '@/js/components/deposit/CrossChainDeposit'
import GaslessDeposit from '@/js/components/deposit/GaslessDeposit'
import WalletDeposit from '@/js/components/deposit/WalletDeposit'
import ZapDeposit from '@/js/components/deposit/ZapDeposit'
import PageHeader from '@/js/components/PageHeader'
import EnvironmentNotice from '@/js/components/status/EnvironmentNotice'
import { useConsole } from '@/libs/hooks/useConsole'

const METHODS = lazy(() => ([
  { key: 'wallet', label: t("錢包入金"), note: t("同鏈 · 自付 gas") },
  { key: 'gasless', label: t("免 gas 入金"), note: t("簽名授權 · 代送") },
  { key: 'crosschain', label: t("跨鏈入金"), note: 'Ethereum Sepolia → Base' },
  { key: 'zap', label: t("其他代幣"), note: t("換成 USDC 後入金") },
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

  return (
    <>
      <PageHeader title={t("入金")} help="/docs/whitepaper#crosschain" />
      <div className="page space-y-5">
        <div className="space-y-3 empty:hidden">
          <EnvironmentNotice result={c.envResult} />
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
                <span className="flex items-center justify-between gap-2">
                  <span className={`text-sm font-medium ${active ? 'text-ink' : 'text-text-secondary'}`}>{m.label}</span>
                  {off && <span className="badge-neutral">{t("未啟用")}</span>}
                </span>
                <span className="mt-0.5 block text-xs text-text-muted">{m.note}</span>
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
      </div>
    </>
  )
}
