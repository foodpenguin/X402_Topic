import Link from 'next/link'
import { Zap, Github, Twitter, MessageCircle } from 'lucide-react'
import { footerLinks, supportedChains } from '@/lang/zh-TW'

export default function Footer() {
  return (
    <footer className="mt-24 bg-bg-alt border-t border-border-dim relative overflow-hidden">
      <div className="absolute inset-0 hex-pattern opacity-50 pointer-events-none" aria-hidden />
      <div
        className="relative py-4 px-6 flex items-center gap-3 overflow-hidden border-b border-border-dim"
        style={{ background: 'var(--gradient-prism-soft)' }}
      >
        <span className="text-micro text-prism-purple">支援鏈</span>
        <div className="flex gap-2 flex-wrap">
          {supportedChains.map((chain) => (
            <span
              key={chain}
              className="text-xs font-mono px-2.5 py-1 rounded-full bg-white/80 text-text-secondary border border-border-dim shadow-soft"
            >
              {chain}
            </span>
          ))}
        </div>
      </div>

      <div className="max-w-7xl mx-auto px-6 py-16 relative">
        <div className="grid grid-cols-1 md:grid-cols-5 gap-12">
          <div className="md:col-span-2">
            <div className="flex items-center gap-3 mb-5">
              <div className="brand-cube text-xs w-12 h-12 rounded-xl">x4</div>
              <span className="font-display font-bold text-xl text-text-primary">
                x<span className="text-gradient-prism">402</span> Network
              </span>
            </div>
            <p className="text-sm text-text-secondary leading-relaxed mb-6 max-w-sm">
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
                  className="w-10 h-10 rounded-xl flex items-center justify-center text-text-secondary hover:text-prism-purple bg-white border border-border-dim shadow-soft hover:shadow-card transition-all"
                >
                  {social.icon}
                </a>
              ))}
            </div>
          </div>

          {Object.entries(footerLinks).map(([section, links]) => (
            <div key={section}>
              <h4 className="text-micro text-text-muted mb-4">{section}</h4>
              <ul className="space-y-3">
                {links.map((link) => (
                  <li key={link.label}>
                    <Link
                      href={link.href}
                      className="text-sm text-text-secondary hover:text-prism-purple font-medium transition-colors"
                    >
                      {link.label}
                    </Link>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>

        <div className="mt-14 pt-8 border-t border-border-dim flex flex-col md:flex-row items-center justify-between gap-4">
          <p className="text-xs text-text-muted">
            © 2025 x402 Network. 專題研究計畫 · 版權所有
          </p>
          <div className="flex items-center gap-5">
            <span className="text-xs text-text-muted hover:text-text-secondary cursor-pointer">隱私政策</span>
            <span className="text-xs text-text-muted hover:text-text-secondary cursor-pointer">服務條款</span>
            <div className="flex items-center gap-2 px-3 py-1.5 rounded-full bg-white border border-border-dim shadow-soft">
              <div className="pulse-dot" style={{ width: 6, height: 6 }} />
              <span className="text-xs font-mono font-medium text-prism-cyan">All systems operational</span>
            </div>
          </div>
        </div>
      </div>
    </footer>
  )
}
