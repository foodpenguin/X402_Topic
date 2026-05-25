import PageShell from '@/js/components/PageShell'
import HeroSectionWarm from '@/js/components/HeroSectionWarm'
import DataDashboardWarm from '@/js/components/DataDashboardWarm'
import MacaroonPoCWarm from '@/js/components/MacaroonPoCWarm'
import Link from 'next/link'
import { ArrowRight, Shield, Zap, TrendingUp, Lock } from 'lucide-react'

export default function NewHomePage() {
  const features = [
    {
      icon: Zap,
      title: '閃電般的速度',
      desc: '10 秒內完成跨鏈儲值，比傳統 CCTP 快 90 倍',
    },
    {
      icon: Shield,
      title: '鏈下隱私',
      desc: 'AI 代理點對點直連，數據流不經過任何中心化閘道器',
    },
    {
      icon: TrendingUp,
      title: '無感支付',
      desc: '帳戶抽象與 Paymaster 機制，用戶零 Gas 費用感受',
    },
    {
      icon: Lock,
      title: 'Macaroons 授權',
      desc: '能力型鏈下憑證，細粒度權限控制與批准委派',
    },
  ]

  return (
    <PageShell>
      {/* Hero 部分 */}
      <HeroSectionWarm />

      {/* 核心功能展示 */}
      <section className="section-lg bg-white">
        <div className="max-w-6xl mx-auto">
          <div className="text-center mb-16 animate-fade-float">
            <span className="badge-warm">技術優勢</span>
            <h2 className="text-h2 text-warm-primary mt-4 mb-4">為什麼選擇 x402</h2>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-6">
            {features.map((feature, idx) => {
              const Icon = feature.icon
              return (
                <div
                  key={idx}
                  className="porcelain-card p-6 text-center hover:shadow-porcelain-md transition-all group"
                  style={{
                    animation: `fadeFloatUp 0.8s ease-out ${0.1 + idx * 0.1}s both`,
                  }}
                >
                  <div className="inline-flex w-12 h-12 items-center justify-center rounded-lg bg-gradient-to-br from-solar-flare to-intent-amber text-white mb-4 group-hover:shadow-glow-amber transition-shadow">
                    <Icon size={24} />
                  </div>
                  <h3 className="text-lg font-display text-warm-primary mb-2">{feature.title}</h3>
                  <p className="text-sm text-warm-secondary leading-relaxed">{feature.desc}</p>
                </div>
              )
            })}
          </div>
        </div>
      </section>

      {/* 數據儀表板 */}
      <DataDashboardWarm />

      {/* PoC 互動演示 */}
      <MacaroonPoCWarm />

      {/* 支援的鏈 */}
      <section className="section-lg bg-aura-solar-light">
        <div className="max-w-4xl mx-auto text-center">
          <span className="badge-warm">支援的區塊鏈</span>
          <h2 className="text-h2 text-warm-primary mt-4 mb-12">跨越多個生態</h2>

          <div className="flex flex-wrap justify-center gap-4">
            {['Ethereum', 'Polygon', 'Arbitrum', 'Optimism', 'Base', 'Solana'].map((chain, idx) => (
              <div
                key={chain}
                className="porcelain-card px-6 py-4 text-center hover:shadow-porcelain-md transition-all"
                style={{
                  animation: `fadeFloatUp 0.8s ease-out ${0.1 + idx * 0.1}s both`,
                }}
              >
                <div className="font-display font-bold text-warm-primary">{chain}</div>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* CTA 結尾 */}
      <section className="section-lg bg-canvas-base">
        <div className="max-w-3xl mx-auto animate-fade-float">
          <div className="porcelain-card p-12 text-center">
            <h2 className="text-h2 text-warm-primary mb-4">準備好開始了嗎？</h2>
            <p className="text-body max-w-md mx-auto text-warm-secondary mb-8">
              連接您的錢包，探索 x402 AI 微支付協議的無限可能。
              即時、透明、高效的跨鏈支付體驗正在等待您。
            </p>

            <div className="flex flex-col sm:flex-row gap-4 justify-center">
              <Link href="/login" className="btn-warm-primary flex items-center justify-center gap-2 border-2 border-white/80">
                立即開始
                <ArrowRight size={20} />
              </Link>
              <Link href="/docs" className="btn-outline-warm flex items-center justify-center gap-2 border-2 border-intent-amber">
                查看文件
              </Link>
            </div>

            <div className="mt-10 flex flex-wrap justify-center gap-6 text-sm text-warm-secondary border-t border-warm-base/20 pt-8">
              <div>✓ 免費連接</div>
              <div>✓ 無需 KYC</div>
              <div>✓ 即時結算</div>
              <div>✓ 企業級安全</div>
            </div>
          </div>
        </div>
      </section>
    </PageShell>
  )
}
