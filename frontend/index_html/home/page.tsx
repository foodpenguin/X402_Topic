import PageShell from '@/js/components/PageShell'
import HeroSectionWarm from '@/js/components/HeroSectionWarm'
import StatsDisplayWarm from '@/js/components/StatsDisplayWarm'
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

      {/* 新的統計顯示區域 - 醒目展示 */}
      <StatsDisplayWarm />

      {/* 核心功能展示 */}
      <section className="w-full py-12 md:py-16 lg:py-24 px-4 md:px-6 lg:px-8 bg-white">
        <div className="max-w-7xl mx-auto">
          <div className="text-center mb-12 md:mb-14 lg:mb-16 animate-fade-float">
            <span className="badge-warm">技術優勢</span>
            <h2 className="text-3xl md:text-4xl lg:text-5xl font-display font-bold text-warm-primary mt-4 mb-4">
              為什麼選擇 x402
            </h2>
            <p className="text-base md:text-lg text-warm-secondary max-w-2xl mx-auto">
              融合輕金融通透感與沉浸式科技視覺，重新定義 AI 服務支付基礎設施
            </p>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4 md:gap-5 lg:gap-6">
            {features.map((feature, idx) => {
              const Icon = feature.icon
              return (
                <div
                  key={idx}
                  className="porcelain-card p-6 md:p-7 lg:p-8 text-center hover:shadow-porcelain-md transition-all group"
                  style={{
                    animation: `fadeFloatUp 0.8s ease-out ${0.1 + idx * 0.1}s both`,
                  }}
                >
                  <div className="inline-flex w-12 h-12 md:w-14 md:h-14 items-center justify-center rounded-lg bg-gradient-to-br from-solar-flare to-intent-amber text-white mb-4 group-hover:shadow-glow-amber transition-shadow">
                    <Icon size={24} />
                  </div>
                  <h3 className="text-lg md:text-xl font-display font-bold text-warm-primary mb-2">
                    {feature.title}
                  </h3>
                  <p className="text-sm md:text-base text-warm-secondary leading-relaxed">
                    {feature.desc}
                  </p>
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
      <section className="w-full py-12 md:py-16 lg:py-24 px-4 md:px-6 lg:px-8 bg-aura-solar-light">
        <div className="max-w-5xl mx-auto text-center">
          <span className="badge-warm">支援的區塊鏈</span>
          <h2 className="text-3xl md:text-4xl lg:text-5xl font-display font-bold text-warm-primary mt-4 mb-10 md:mb-12 lg:mb-14">
            跨越多個生態
          </h2>

          <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-3 md:gap-4 lg:gap-5">
            {['Ethereum', 'Polygon', 'Arbitrum', 'Optimism', 'Base', 'Solana'].map((chain, idx) => (
              <div
                key={chain}
                className="porcelain-card px-3 md:px-4 lg:px-6 py-4 md:py-5 lg:py-6 text-center hover:shadow-porcelain-md transition-all"
                style={{
                  animation: `fadeFloatUp 0.8s ease-out ${0.1 + idx * 0.1}s both`,
                }}
              >
                <div className="font-display font-bold text-sm md:text-base lg:text-lg text-warm-primary">
                  {chain}
                </div>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* CTA 結尾 */}
      <section className="w-full py-12 md:py-16 lg:py-24 px-4 md:px-6 lg:px-8 bg-canvas-base">
        <div className="max-w-3xl mx-auto animate-fade-float">
          <div className="porcelain-card p-8 md:p-10 lg:p-12 text-center">
            <h2 className="text-3xl md:text-4xl lg:text-5xl font-display font-bold text-warm-primary mb-4 md:mb-6">
              準備好開始了嗎？
            </h2>
            <p className="text-base md:text-lg text-warm-secondary max-w-md mx-auto mb-8 md:mb-10">
              連接您的錢包，探索 x402 AI 微支付協議的無限可能。
              即時、透明、高效的跨鏈支付體驗正在等待您。
            </p>

            <div className="flex flex-col sm:flex-row gap-3 md:gap-4 justify-center mb-8 md:mb-10">
              <Link href="/login" className="btn-warm-primary flex items-center justify-center gap-2 border-2 border-white/80 text-base md:text-lg px-6 md:px-8 py-3 md:py-4">
                立即開始
                <ArrowRight size={20} />
              </Link>
              <Link href="/docs" className="btn-outline-warm flex items-center justify-center gap-2 border-2 border-intent-amber text-base md:text-lg px-6 md:px-8 py-3 md:py-4">
                查看文件
              </Link>
            </div>

            <div className="flex flex-wrap justify-center gap-4 md:gap-6 text-sm md:text-base text-warm-secondary border-t border-warm-base/20 pt-6 md:pt-8 lg:pt-10">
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
