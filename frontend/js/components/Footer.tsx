import Link from 'next/link'
import BrandMark from '@/js/components/brand/BrandMark'
import { footerLinks, project, supportedChains } from '@/lang/zh-TW'

export default function Footer() {
  return (
    <footer className="mt-20 border-t border-line bg-surface">
      <div className="page grid grid-cols-2 gap-8 py-12 md:grid-cols-5">
        <div className="col-span-2 space-y-4">
          <BrandMark withTagline />
          <p className="max-w-xs text-sm text-text-secondary">
            給 AI 代理與 API 服務的 USDC 微支付：預存資金、離線驗證憑證、逐筆上鏈結算，並保留不需 Gateway 的鏈上退出路徑。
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
                  <Link href={link.href} className="text-sm text-text-secondary hover:text-ink">
                    {link.label}
                  </Link>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>

      {/* 計畫完整名稱（中英文） */}
      <div className="border-t border-line">
        <div className="page py-5">
          <p className="eyebrow mb-1.5">研究計畫</p>
          <p className="text-sm font-medium text-ink">{project.titleZh}</p>
          <p className="mt-0.5 text-xs text-text-muted">{project.titleEn}</p>
        </div>
      </div>

      <div className="border-t border-line">
        <div className="page flex flex-col gap-2 py-5 text-xs text-text-muted sm:flex-row sm:items-center sm:justify-between">
          <p>© 2026 Settle402 · 研究計畫原型</p>
          <p>目前為測試網部署，合約治理為單一管理者、尚未部署 timelock，請勿存入有價值的資產。</p>
        </div>
      </div>
    </footer>
  )
}
