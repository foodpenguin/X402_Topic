import Link from 'next/link'
import Navbar from './Navbar'
import Footer from './Footer'
import {
  Zap, Shield, GitBranch, Globe, ChevronRight,
  ArrowRight, Cpu, Lock, Layers, BarChart2,
  CheckCircle, ExternalLink, Activity
} from 'lucide-react'

/* ─── Data ────────────────────────────────────────────── */
const stats = [
  { value: '$2.48M', label: '累積結算量', suffix: '' },
  { value: '12,400', label: '已完成訂單', suffix: '+' },
  { value: '0.00%', label: '平均手續費', suffix: '' },
  { value: '6', label: '支援鏈數', suffix: '' },
]

const features = [
  {
    icon: <Cpu size={20} />,
    title: 'x402 AI 微支付協議',
    desc: '基於 HTTP 402 狀態碼的原生 AI 代理支付協議，無需傳統帳戶即可完成機器對機器的微交易。',
    tags: ['HTTP 402', 'AI Agent', 'Autonomous'],
  },
  {
    icon: <Globe size={20} />,
    title: '跨鏈即時結算',
    desc: '透過跨鏈橋接與原子交換技術，在 Ethereum、Arbitrum、Base 等多鏈間實現毫秒級資金結算。',
    tags: ['Cross-Chain', 'Atomic Swap', 'Real-Time'],
  },
  {
    icon: <Shield size={20} />,
    title: '智能合約安全托管',
    desc: '資金由經過審計的智能合約托管，多簽機制與時間鎖保障供應商與用戶雙方資金安全。',
    tags: ['Smart Contract', 'Multi-Sig', 'Audited'],
  },
  {
    icon: <GitBranch size={20} />,
    title: 'AI 路由最佳化',
    desc: '大型語言模型驅動的智能路由引擎，即時分析鏈上流動性與手續費，自動選擇最優結算路徑。',
    tags: ['LLM-Powered', 'Routing', 'Gas Optimized'],
  },
  {
    icon: <Lock size={20} />,
    title: 'Privy 無摩擦登入',
    desc: '整合 Privy SDK，支援 Email、Social Login、MetaMask 等多種身份驗證，降低 Web3 進入門檻。',
    tags: ['Privy', 'Web3 Auth', 'EVM Compatible'],
  },
  {
    icon: <BarChart2 size={20} />,
    title: 'API 供應商生態',
    desc: '開放的服務供應商架構，AI 服務開發者可透過 API Key 註冊服務，接入龐大的微支付基礎設施。',
    tags: ['API Economy', 'Provider SDK', 'Revenue Share'],
  },
]

const steps = [
  {
    num: '01',
    title: '連接錢包 / 登入',
    desc: '透過 Privy 以 Email 或 Web3 錢包快速完成身份認證，無需繁雜 KYC 流程。',
  },
  {
    num: '02',
    title: '儲值 & 選擇服務',
    desc: '儲值 USDC 或原生代幣，瀏覽供應商服務列表，取得 API Key 開始使用 AI 服務。',
  },
  {
    num: '03',
    title: '即時微支付結算',
    desc: 'x402 協議在每次 AI API 呼叫時自動觸發鏈上微支付，結算紀錄永久可驗證。',
  },
]

const supportedChains = [
  { name: 'Ethereum', color: '#627EEA' },
  { name: 'Arbitrum', color: '#28A0F0' },
  { name: 'Base', color: '#0052FF' },
  { name: 'Optimism', color: '#FF0420' },
  { name: 'Polygon', color: '#8247E5' },
  { name: 'Avalanche', color: '#E84142' },
]

const tickerItems = [
  '⚡ x402 Protocol', '✦ Cross-Chain', '⬡ AI Micropayment',
  '◎ Zero Fee', '⟳ Real-Time Settlement', '⊕ Privy Auth',
  '⚡ x402 Protocol', '✦ Cross-Chain', '⬡ AI Micropayment',
  '◎ Zero Fee', '⟳ Real-Time Settlement', '⊕ Privy Auth',
]

/* ─── Page ────────────────────────────────────────────── */
export default function HomePage() {
  return (
    <main className="min-h-screen bg-bg-base text-text-primary">
      <Navbar />

      {/* ── Hero ───────────────────────────────────────── */}
      <section className="relative pt-32 pb-20 px-6 overflow-hidden bg-grid">
        {/* Mesh glow */}
        <div
          className="absolute inset-0 pointer-events-none"
          style={{
            background: `
              radial-gradient(ellipse 70% 50% at 20% 50%, rgba(0,212,170,0.07) 0%, transparent 60%),
              radial-gradient(ellipse 50% 40% at 80% 50%, rgba(123,94,167,0.08) 0%, transparent 55%)
            `,
          }}
        />

        <div className="max-w-6xl mx-auto relative">
          {/* Badge */}
          <div className="flex justify-center mb-6">
            <span
              className="inline-flex items-center gap-2 text-xs font-mono px-4 py-1.5 rounded-full"
              style={{ background: 'rgba(0,212,170,0.08)', border: '1px solid rgba(0,212,170,0.25)', color: '#00d4aa' }}
            >
              <span className="pulse-dot" style={{ width: 6, height: 6 }} />
              基於 HTTP 402 · AI Native Micropayment Protocol
            </span>
          </div>

          {/* Headline */}
          <h1 className="font-display text-center font-extrabold leading-none mb-6">
            <span className="block text-5xl md:text-7xl lg:text-8xl text-text-primary tracking-tight">
              Zero-Fee
            </span>
            <span
              className="block text-5xl md:text-7xl lg:text-8xl tracking-tight"
              style={{
                background: 'linear-gradient(135deg, #00d4aa 0%, #4dd9c0 40%, #7b5ea7 100%)',
                WebkitBackgroundClip: 'text',
                WebkitTextFillColor: 'transparent',
                backgroundClip: 'text',
              }}
            >
              AI Micropayments.
            </span>
            <span className="block text-4xl md:text-5xl lg:text-6xl text-text-secondary mt-2 font-semibold">
              跨鏈。即時。鏈上。
            </span>
          </h1>

          <p className="text-center text-text-secondary text-lg md:text-xl max-w-2xl mx-auto mb-10 leading-relaxed">
            結合 <span className="text-teal-400 font-mono">x402</span> 協議與跨鏈即時結算機制，
            為 AI 服務提供商與用戶打造無摩擦的微支付基礎設施。
          </p>

          {/* CTA */}
          <div className="flex flex-col sm:flex-row items-center justify-center gap-4 mb-16">
            <Link href="/login" className="btn-teal px-7 py-3.5 text-base flex items-center gap-2">
              開始使用
              <ArrowRight size={18} />
            </Link>
            <Link href="/docs" className="btn-ghost px-7 py-3.5 text-base flex items-center gap-2">
              閱讀文件
              <ExternalLink size={16} />
            </Link>
            <Link href="/providers" className="btn-outline px-7 py-3.5 text-base">
              探索供應商
            </Link>
          </div>

          {/* Stats */}
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
            {stats.map((stat) => (
              <div
                key={stat.label}
                className="glass-card p-5 text-center glass-card-hover"
              >
                <div
                  className="stat-number text-2xl md:text-3xl font-bold mb-1"
                  style={{ color: '#00d4aa' }}
                >
                  {stat.value}{stat.suffix}
                </div>
                <div className="text-xs text-text-secondary">{stat.label}</div>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* ── Chain Ticker ─────────────────────────────────── */}
      <div
        className="py-4 ticker-wrap"
        style={{ borderTop: '1px solid #1a2535', borderBottom: '1px solid #1a2535', background: 'rgba(12,18,25,0.8)' }}
      >
        <div className="ticker-content gap-12">
          {tickerItems.map((item, i) => (
            <span
              key={i}
              className="text-sm font-mono whitespace-nowrap px-2"
              style={{ color: i % 3 === 0 ? '#00d4aa' : '#3d5266' }}
            >
              {item}
            </span>
          ))}
        </div>
      </div>

      {/* ── Features ─────────────────────────────────────── */}
      <section className="py-24 px-6">
        <div className="max-w-6xl mx-auto">
          <div className="text-center mb-14">
            <p className="text-xs font-mono text-teal-400 tracking-widest uppercase mb-3">核心功能</p>
            <h2 className="font-display text-3xl md:text-4xl font-bold text-text-primary mb-3">
              重新定義 AI 服務支付基礎設施
            </h2>
            <p className="text-text-secondary max-w-xl mx-auto">
              x402 Network 融合協議創新、跨鏈技術與 AI 智能，打造下一代去中心化微支付層。
            </p>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5">
            {features.map((f) => (
              <div
                key={f.title}
                className="glass-card p-6 glass-card-hover group"
              >
                <div
                  className="w-10 h-10 rounded-lg flex items-center justify-center mb-4 text-teal-400 transition-all group-hover:scale-110"
                  style={{ background: 'rgba(0,212,170,0.1)', border: '1px solid rgba(0,212,170,0.2)' }}
                >
                  {f.icon}
                </div>
                <h3 className="font-display font-bold text-text-primary mb-2 text-base">{f.title}</h3>
                <p className="text-sm text-text-secondary leading-relaxed mb-4">{f.desc}</p>
                <div className="flex flex-wrap gap-1.5">
                  {f.tags.map((tag) => (
                    <span
                      key={tag}
                      className="text-xs font-mono px-2 py-0.5 rounded"
                      style={{ background: 'rgba(30,45,64,0.8)', color: '#7a8fa6', border: '1px solid #1e2d40' }}
                    >
                      {tag}
                    </span>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* ── How it Works ─────────────────────────────────── */}
      <section
        className="py-24 px-6"
        style={{ background: 'rgba(12,18,25,0.6)', borderTop: '1px solid #1a2535', borderBottom: '1px solid #1a2535' }}
      >
        <div className="max-w-4xl mx-auto">
          <div className="text-center mb-14">
            <p className="text-xs font-mono text-teal-400 tracking-widest uppercase mb-3">使用流程</p>
            <h2 className="font-display text-3xl md:text-4xl font-bold text-text-primary">
              三步驟開始使用
            </h2>
          </div>

          <div className="relative">
            {/* Connector line */}
            <div
              className="hidden md:block absolute top-10 left-0 right-0 h-px mx-32"
              style={{ background: 'linear-gradient(90deg, transparent, #1e2d40 20%, #00d4aa40 50%, #1e2d40 80%, transparent)' }}
            />

            <div className="grid grid-cols-1 md:grid-cols-3 gap-8">
              {steps.map((step, idx) => (
                <div key={idx} className="relative">
                  <div className="flex flex-col items-center text-center">
                    <div
                      className="w-20 h-20 rounded-2xl flex items-center justify-center mb-5 font-display font-extrabold text-2xl relative z-10"
                      style={{
                        background: idx === 1
                          ? 'rgba(0,212,170,0.15)'
                          : 'rgba(17,24,32,0.9)',
                        border: idx === 1
                          ? '1px solid rgba(0,212,170,0.4)'
                          : '1px solid #1e2d40',
                        color: idx === 1 ? '#00d4aa' : '#3d5266',
                        boxShadow: idx === 1 ? '0 0 30px rgba(0,212,170,0.15)' : 'none',
                      }}
                    >
                      {step.num}
                    </div>
                    <h3 className="font-display font-bold text-text-primary mb-2">{step.title}</h3>
                    <p className="text-sm text-text-secondary leading-relaxed">{step.desc}</p>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      </section>

      {/* ── Supported Chains ─────────────────────────────── */}
      <section className="py-20 px-6">
        <div className="max-w-4xl mx-auto text-center">
          <p className="text-xs font-mono text-text-muted tracking-widest uppercase mb-6">支援的區塊鏈網路</p>
          <div className="flex flex-wrap justify-center gap-3">
            {supportedChains.map((chain) => (
              <div
                key={chain.name}
                className="flex items-center gap-2 px-4 py-2.5 rounded-xl glass-card-hover"
                style={{ background: '#111820', border: '1px solid #1e2d40' }}
              >
                <div className="w-2.5 h-2.5 rounded-full" style={{ background: chain.color }} />
                <span className="text-sm font-mono text-text-secondary">{chain.name}</span>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* ── CTA ──────────────────────────────────────────── */}
      <section className="py-24 px-6">
        <div className="max-w-3xl mx-auto">
          <div
            className="relative rounded-2xl p-10 text-center overflow-hidden"
            style={{
              background: 'rgba(17,24,32,0.9)',
              border: '1px solid rgba(0,212,170,0.2)',
              boxShadow: '0 0 60px rgba(0,212,170,0.08)',
            }}
          >
            <div
              className="absolute inset-0 pointer-events-none"
              style={{
                background: 'radial-gradient(ellipse 70% 60% at 50% 0%, rgba(0,212,170,0.06) 0%, transparent 60%)',
              }}
            />
            <div className="relative">
              <div className="flex justify-center mb-4">
                <Activity size={32} className="text-teal-400" />
              </div>
              <h2 className="font-display text-3xl md:text-4xl font-extrabold text-text-primary mb-4">
                準備好開始了嗎？
              </h2>
              <p className="text-text-secondary mb-8 text-lg">
                立即連接錢包，探索 x402 AI 微支付協議的無限可能。
              </p>
              <div className="flex flex-col sm:flex-row justify-center gap-4">
                <Link href="/login" className="btn-teal px-8 py-3.5 text-base flex items-center justify-center gap-2">
                  立即開始
                  <ChevronRight size={18} />
                </Link>
                <Link href="/providers" className="btn-ghost px-8 py-3.5 text-base">
                  供應商入駐
                </Link>
              </div>

              {/* Features list */}
              <div className="mt-8 flex flex-wrap justify-center gap-4">
                {['免費連接', '無需 KYC', '即時結算', '6+ 支援鏈'].map((item) => (
                  <div key={item} className="flex items-center gap-1.5 text-sm text-text-secondary">
                    <CheckCircle size={14} className="text-teal-400" />
                    {item}
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      </section>

      <Footer />
    </main>
  )
}
