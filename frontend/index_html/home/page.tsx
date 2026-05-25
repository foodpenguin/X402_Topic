import Link from 'next/link'
import PageShell from '@/js/components/PageShell'
import DecorativeBackground from '@/js/components/DecorativeBackground'
import HexArrows from '@/js/components/HexArrows'
import HeroVisual from '@/js/components/HeroVisual'
import PhotonSweep from '@/js/components/PhotonSweep'
import AgentSpirit from '@/js/components/AgentSpirit'
import {
  Shield, GitBranch, Globe, ChevronRight,
  ArrowRight, Cpu, Lock, BarChart2,
  CheckCircle, ExternalLink, Sparkles,
} from 'lucide-react'
import {
  homeStats,
  homeFeatures,
  homeSteps,
  homeChains,
  homeTickerItems,
} from '@/js/data/home'

const featureIcons = {
  cpu: Cpu,
  globe: Globe,
  shield: Shield,
  'git-branch': GitBranch,
  lock: Lock,
  'bar-chart': BarChart2,
} as const

export default function HomePage() {
  return (
    <PageShell>
      <PhotonSweep />

      {/* ── Hero ───────────────────────────────────────── */}
      <section className="relative pt-36 pb-24 px-6 overflow-hidden min-h-[90vh] flex items-center">
        <div className="max-w-7xl mx-auto relative w-full">
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-16 items-center">
            <div className="text-center lg:text-left animate-fade-up">
              <span className="badge-core mb-8 inline-flex">
                <span className="pulse-dot" style={{ width: 6, height: 6 }} />
                HTTP 402 · AI Native Micropayment
              </span>

              <h1 className="font-display leading-[1.02] mb-6">
                <span className="block text-h1 text-text-titanium tracking-tight">
                  Trade-Like
                </span>
                <span className="block text-[clamp(2.75rem,6vw,4.5rem)] font-semibold text-text-gradient-core uppercase tracking-tight">
                  Zero-Fee
                </span>
                <span className="block text-[clamp(1.75rem,4vw,2.75rem)] font-semibold text-text-secondary mt-2">
                  AI 微支付協議
                </span>
              </h1>

              <p className="text-body text-lg md:text-xl max-w-xl mx-auto lg:mx-0 mb-10">
                結合 <span className="font-semibold text-core-blue">x402</span> 與跨鏈即時結算，
                為 AI 服務打造<span className="text-text-titanium font-medium"> 亮面、通透、高轉換 </span>的支付體驗。
              </p>

              <div className="flex flex-col sm:flex-row items-center lg:items-start justify-center lg:justify-start gap-4 mb-6">
                <Link href="/login" className="btn-primary px-8 py-4 text-base flex items-center gap-2 w-full sm:w-auto justify-center">
                  開始使用
                  <ArrowRight size={18} />
                </Link>
                <Link href="/docs" className="btn-outline px-8 py-4 text-base flex items-center gap-2 w-full sm:w-auto justify-center">
                  閱讀文件
                  <ExternalLink size={16} />
                </Link>
              </div>

              <HexArrows />
            </div>

            <div className="flex items-center justify-center">
              <AgentSpirit isActive={true} />
            </div>
          </div>

          <div className="grid grid-cols-2 md:grid-cols-4 gap-4 mt-20 animate-fade-up animate-delay-200">
            {homeStats.map((stat) => (
              <div key={stat.label} className="porcelain-card p-6 text-center hover:shadow-card transition-all">
                <div className="data-value text-text-gradient-core mb-1">
                  {stat.value}{stat.suffix}
                </div>
                <div className="data-label">{stat.label}</div>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* ── Ticker ─────────────────────────────────────── */}
      <div className="ticker-wrap py-5 bg-white">
        <div className="ticker-content gap-16 px-4">
          {homeTickerItems.map((item, i) => (
            <span
              key={i}
              className="text-sm font-mono font-medium whitespace-nowrap"
              style={{ color: i % 3 === 0 ? 'var(--core-blue)' : 'var(--text-muted)' }}
            >
              {item}
            </span>
          ))}
        </div>
      </div>

      {/* ── Features (3-col) ─────────────────────────── */}
      <section className="py-24 px-6 bg-aura-light">
        <div className="max-w-6xl mx-auto">
          <div className="text-center mb-16 max-w-2xl mx-auto">
            <p className="badge-core mb-4 w-fit mx-auto">核心功能</p>
            <h2 className="font-display text-h2 text-text-titanium mb-4">
              Why Builders Choose x402
            </h2>
            <p className="text-body text-lg">
              融合輕金融通透感與沉浸式科技視覺，重新定義 AI 服務支付基礎設施。
            </p>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
            {homeFeatures.map((f) => {
              const Icon = featureIcons[f.icon]
              return (
                <div key={f.title} className="porcelain-card p-8 hover:shadow-card group transition-all">
                  <div className="w-12 h-12 bg-gradient-to-br from-core-blue to-intent-amber rounded-lg flex items-center justify-center mb-5 group-hover:shadow-glow transition-shadow">
                    <Icon size={22} className="text-white" />
                  </div>
                  <h3 className="font-display text-h3 text-text-titanium mb-3">{f.title}</h3>
                  <p className="text-sm text-text-secondary leading-relaxed mb-5">{f.desc}</p>
                  <div className="flex flex-wrap gap-2">
                    {f.tags.map((tag) => (
                      <span key={tag} className="text-xs px-3 py-1 bg-aura-light rounded-full text-text-secondary font-medium">{tag}</span>
                    ))}
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      </section>

      {/* ── Steps (guided flow) ────────────────────────── */}
      <section className="py-24 px-6 bg-white relative overflow-hidden">
        <div className="max-w-5xl mx-auto relative">
          <div className="text-center mb-16">
            <p className="badge-core mb-4 w-fit mx-auto">使用流程</p>
            <h2 className="font-display text-h2 text-text-titanium">
              Join the Next-Gen Payment Layer
            </h2>
            <p className="text-body mt-3">四步驟思維，三步驟完成 — 降低認知門檻，提升轉換率。</p>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-10">
            {homeSteps.map((step, idx) => (
              <div key={idx} className="text-center">
                <div className={`w-20 h-20 rounded-lg flex items-center justify-center font-display font-bold text-xl mx-auto mb-6 transition-all ${
                  idx === 1
                    ? 'bg-gradient-to-br from-core-blue to-intent-amber text-white shadow-glow'
                    : 'bg-white text-text-muted border border-gray-200 shadow-porcelain'
                }`}>
                  {step.num}
                </div>
                <h3 className="font-display text-h3 text-text-titanium mb-2">{step.title}</h3>
                <p className="text-sm text-text-secondary leading-relaxed max-w-xs mx-auto">{step.desc}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* ── Chains ───────────────────────────────────── */}
      <section className="py-24 px-6 bg-aura-dark">
        <div className="max-w-4xl mx-auto text-center">
          <p className="text-micro text-text-muted mb-8">支援的區塊鏈網路</p>
          <div className="flex flex-wrap justify-center gap-3">
            {homeChains.map((chain) => (
              <div
                key={chain.name}
                className="flex items-center gap-2.5 px-5 py-3 rounded-lg bg-white border-none shadow-porcelain hover:shadow-card transition-all porcelain-card"
              >
                <div className="w-3 h-3 rounded-full shadow-glow" style={{ background: chain.color }} />
                <span className="text-sm font-mono font-medium text-text-secondary">{chain.name}</span>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* ── CTA glow card ─────────────────────────────── */}
      <section className="py-24 px-6">
        <div className="max-w-3xl mx-auto">
          <div className="porcelain-card p-14 text-center">
            <div className="flex justify-center mb-5">
              <div className="w-16 h-16 bg-gradient-to-br from-core-blue to-intent-amber rounded-lg flex items-center justify-center shadow-glow">
                <Sparkles size={32} className="text-white" />
              </div>
            </div>
            <h2 className="font-display text-h2 text-text-titanium mb-4">
              準備好進入新維度了嗎？
            </h2>
            <p className="text-body text-lg mb-8 max-w-md mx-auto">
              立即連接錢包，探索 x402 AI 微支付協議的無限可能。
            </p>
            <div className="flex flex-col sm:flex-row justify-center gap-4">
              <Link href="/login" className="btn-primary px-8 py-4 text-base flex items-center justify-center gap-2">
                立即開始
                <ChevronRight size={18} />
              </Link>
              <Link href="/providers" className="btn-ghost px-8 py-4 text-base">
                供應商入駐
              </Link>
            </div>
            <div className="mt-10 flex flex-wrap justify-center gap-5">
              {['免費連接', '無需 KYC', '即時結算', '6+ 支援鏈'].map((item) => (
                <div key={item} className="flex items-center gap-2 text-sm text-text-secondary">
                  <CheckCircle size={16} className="text-core-blue" />
                  {item}
                </div>
              ))}
            </div>
          </div>
        </div>
      </section>
    </PageShell>
  )
}
