import Link from 'next/link'
import BrandMark from '@/js/components/BrandMark'
import { footerLinks, supportedChains } from '@/lang/zh-TW'

export default function Footer() {
  return (
    <footer className="mt-20 border-t border-line bg-surface">
      <div className="page grid grid-cols-2 gap-8 py-12 md:grid-cols-5">
        <div className="col-span-2 space-y-4">
          <BrandMark />
          <p className="max-w-xs text-sm text-text-secondary">
            AI API 的 USDC 微支付協議：預存資金、離線驗證憑證、逐筆上鏈結算，並保留不需 Gateway 的鏈上退出路徑。
          </p>
          <ul className="space-y-1">
            {supportedChains.map((chain) => (
              <li key={chain.name} className="flex items-center gap-2 text-xs text-text-muted">
                <span className="dot text-emerald-600" aria-hidden />
                <span className="font-medium text-text-secondary">{chain.name}</span>
                <span>· {chain.role}</span>
              </li>
            ))}
          </ul>
        </div>

        {Object.entries(footerLinks).map(([section, links]) => (
          <div key={section}>
            <h2 className="eyebrow mb-3">{section}</h2>
            <ul className="space-y-2">
              {links.map((link) => (
                <li key={link.label}>
                  {link.href.startsWith('http') ? (
                    <a href={link.href} target="_blank" rel="noopener noreferrer" className="text-sm text-text-secondary hover:text-ink">
                      {link.label}
                    </a>
                  ) : (
                    <Link href={link.href} className="text-sm text-text-secondary hover:text-ink">
                      {link.label}
                    </Link>
                  )}
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
      <div className="border-t border-line">
        <div className="page flex flex-col gap-2 py-5 text-xs text-text-muted sm:flex-row sm:items-center sm:justify-between">
          <p>© 2026 x402 · 專題研究計畫</p>
          <p>目前為測試網部署，合約治理為單一管理者、尚未部署 timelock，請勿存入有價值的資產。</p>
        </div>
      </div>
    </footer>
  )
}
