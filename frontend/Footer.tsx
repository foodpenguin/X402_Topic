import Link from 'next/link'
import { Zap, Github, Twitter, MessageCircle } from 'lucide-react'

const footerLinks = {
  協議: [
    { label: '文件', href: '/docs' },
    { label: '白皮書', href: '/docs/whitepaper' },
    { label: 'GitHub', href: 'https://github.com' },
    { label: '審計報告', href: '/docs/audit' },
  ],
  產品: [
    { label: '供應商列表', href: '/providers' },
    { label: '用戶儀表板', href: '/dashboard' },
    { label: '供應商儀表板', href: '/provider-dashboard' },
    { label: 'API 文件', href: '/docs/api' },
  ],
  社群: [
    { label: 'Twitter', href: 'https://twitter.com' },
    { label: 'Discord', href: 'https://discord.com' },
    { label: 'Telegram', href: 'https://telegram.org' },
    { label: '部落格', href: '/blog' },
  ],
}

const supportedChains = ['Ethereum', 'Arbitrum', 'Base', 'Optimism', 'Polygon', 'Avalanche']

export default function Footer() {
  return (
    <footer
      style={{ borderTop: '1px solid #1a2535' }}
      className="bg-bg-surface mt-24"
    >
      {/* Chain bar */}
      <div
        className="py-3 px-6 flex items-center gap-3 overflow-hidden"
        style={{ borderBottom: '1px solid #1a2535' }}
      >
        <span className="text-xs text-text-muted whitespace-nowrap font-mono">支援鏈</span>
        <div className="flex gap-4 flex-wrap">
          {supportedChains.map((chain) => (
            <span
              key={chain}
              className="text-xs font-mono px-2 py-0.5 rounded"
              style={{ background: 'rgba(0,212,170,0.08)', color: '#00d4aa' }}
            >
              {chain}
            </span>
          ))}
        </div>
      </div>

      <div className="max-w-7xl mx-auto px-6 py-14">
        <div className="grid grid-cols-1 md:grid-cols-5 gap-10">
          {/* Brand */}
          <div className="md:col-span-2">
            <div className="flex items-center gap-2.5 mb-4">
              <div
                className="w-8 h-8 rounded-lg flex items-center justify-center"
                style={{ background: 'rgba(0,212,170,0.15)', border: '1px solid rgba(0,212,170,0.3)' }}
              >
                <Zap size={16} className="text-teal-400" />
              </div>
              <span className="font-display font-bold text-lg text-text-primary">
                x<span className="text-teal-400">402</span> Network
              </span>
            </div>
            <p className="text-sm text-text-secondary leading-relaxed mb-5 max-w-xs">
              基於區塊鏈之 AI 微支付系統，結合 x402 協議與跨鏈即時資金結算機制，
              為 AI 服務提供商與用戶構建無摩擦的支付基礎設施。
            </p>
            <div className="flex gap-3">
              {[
                { icon: <Github size={16} />, href: 'https://github.com' },
                { icon: <Twitter size={16} />, href: 'https://twitter.com' },
                { icon: <MessageCircle size={16} />, href: 'https://discord.com' },
              ].map((social, i) => (
                <a
                  key={i}
                  href={social.href}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="w-8 h-8 rounded-lg flex items-center justify-center text-text-secondary hover:text-teal-400 transition-colors"
                  style={{ background: '#111820', border: '1px solid #1e2d40' }}
                >
                  {social.icon}
                </a>
              ))}
            </div>
          </div>

          {/* Links */}
          {Object.entries(footerLinks).map(([section, links]) => (
            <div key={section}>
              <h4 className="text-xs font-semibold tracking-widest uppercase text-text-secondary mb-4">
                {section}
              </h4>
              <ul className="space-y-2.5">
                {links.map((link) => (
                  <li key={link.label}>
                    <Link
                      href={link.href}
                      className="text-sm text-text-secondary hover:text-teal-400 transition-colors"
                    >
                      {link.label}
                    </Link>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>

        <div
          className="mt-12 pt-6 flex flex-col md:flex-row items-center justify-between gap-4"
          style={{ borderTop: '1px solid #1a2535' }}
        >
          <p className="text-xs text-text-muted font-mono">
            © 2025 x402 Network. 專題研究計畫 · 版權所有
          </p>
          <div className="flex items-center gap-4">
            <span className="text-xs text-text-muted">隱私政策</span>
            <span className="text-xs text-text-muted">服務條款</span>
            <div className="flex items-center gap-1.5">
              <div className="pulse-dot" style={{ width: 6, height: 6 }} />
              <span className="text-xs text-teal-400 font-mono">All systems operational</span>
            </div>
          </div>
        </div>
      </div>
    </footer>
  )
}
