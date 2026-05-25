import Link from 'next/link'
import PageShell from '@/js/components/PageShell'
import PhotonSweep from '@/js/components/PhotonSweep'
import AgentSpirit from '@/js/components/AgentSpirit'
import IntentSlingshot from '@/js/components/IntentSlingshot'
import DataDashboard from '@/js/components/DataDashboard'
import { ArrowRight, Sparkles } from 'lucide-react'

export default function DesignShowcase() {
  return (
    <PageShell>
      <PhotonSweep />

      {/* ── Hero: 新風格展示 ──────────────────────────────── */}
      <section className="relative pt-32 pb-24 px-6 overflow-hidden min-h-[90vh] flex items-center">
        <div className="max-w-6xl mx-auto relative w-full text-center animate-fade-up">
          <h1 className="text-h1 text-text-titanium mb-6 font-display">
            Infini-Lattice Design
          </h1>
          <p className="text-text-secondary text-xl max-w-3xl mx-auto mb-8 leading-relaxed">
            無邊界高維晶格——流體光流與物理童趣。
            將金融協議的極致嚴謹與前沿科技的童趣靈魂完美融合。
          </p>

          <div className="flex justify-center gap-4 mb-12">
            <Link
              href="/docs"
              className="btn-primary px-8 py-4 flex items-center gap-2"
            >
              查看規範
              <ArrowRight size={18} />
            </Link>
            <Link
              href="/"
              className="btn-outline px-8 py-4"
            >
              返回主頁
            </Link>
          </div>
        </div>
      </section>

      {/* ── 色彩系統 ────────────────────────────────────── */}
      <section className="py-20 px-6 bg-aura-light">
        <div className="max-w-6xl mx-auto">
          <h2 className="text-h2 text-text-titanium mb-12 font-display text-center">
            色彩計畫
          </h2>

          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-5 gap-4">
            {[
              { name: 'Canvas Base', code: '#FAFAFC', desc: '冷極簡白' },
              { name: 'Aura Light', code: '#EEF2FF', desc: '浅藍光暈' },
              { name: 'Core Logic', code: '#2563EB', desc: '安全藍' },
              { name: 'Agent Lime', code: '#39FF14', desc: '果凍螢光綠' },
              { name: 'Intent Amber', code: '#D97706', desc: '琥珀金' },
            ].map((color) => (
              <div
                key={color.code}
                className="porcelain-card p-6 text-center"
              >
                <div
                  className="w-full h-32 rounded-lg mb-4 shadow-porcelain"
                  style={{ backgroundColor: color.code }}
                />
                <h4 className="font-semibold text-text-titanium mb-1">
                  {color.name}
                </h4>
                <p className="text-mono-data text-sm text-text-muted mb-2">
                  {color.code}
                </p>
                <p className="text-xs text-text-secondary">{color.desc}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* ── 組件展示 ────────────────────────────────────── */}
      <section className="py-20 px-6">
        <div className="max-w-6xl mx-auto">
          <h2 className="text-h2 text-text-titanium mb-12 font-display text-center">
            核心組件
          </h2>

          {/* 按鈕展示 */}
          <div className="mb-16 porcelain-card p-12">
            <h3 className="text-lg font-semibold text-text-titanium mb-6">
              按鈕風格
            </h3>
            <div className="flex flex-wrap gap-4">
              <button className="btn-primary px-6 py-3">主按鈕</button>
              <button className="btn-outline px-6 py-3">輪廓按鈕</button>
              <button className="btn-ghost px-6 py-3">幽靈按鈕</button>
              <button className="btn-agent px-6 py-3">AI Agent 按鈕</button>
            </div>
          </div>

          {/* 徽章展示 */}
          <div className="mb-16 porcelain-card p-12">
            <h3 className="text-lg font-semibold text-text-titanium mb-6">
              徽章與標籤
            </h3>
            <div className="flex flex-wrap gap-3">
              <span className="badge-core">Core Logic</span>
              <span className="badge-core badge-lime">Agent Lime</span>
              <span className="badge-core badge-amber">Intent Amber</span>
            </div>
          </div>

          {/* 數據儀表板 */}
          <div className="mb-16">
            <h3 className="text-lg font-semibold text-text-titanium mb-6">
              量化實驗數據區
            </h3>
            <DataDashboard />
          </div>

          {/* AI Agent 精靈 */}
          <div className="mb-16 porcelain-card p-12">
            <h3 className="text-lg font-semibold text-text-titanium mb-6">
              AI Agent 眨眼小精靈
            </h3>
            <AgentSpirit isActive={true} />
          </div>

          {/* Intent Slingshot */}
          <div className="mb-16">
            <h3 className="text-lg font-semibold text-text-titanium mb-6">
              物理彈弓與流動性動畫
            </h3>
            <IntentSlingshot />
          </div>
        </div>
      </section>

      {/* ── 設計原則 ────────────────────────────────────── */}
      <section className="py-20 px-6 bg-aura-dark">
        <div className="max-w-4xl mx-auto">
          <h2 className="text-h2 text-text-titanium mb-12 font-display">
            設計原則
          </h2>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-8">
            {[
              {
                title: '無邊界設計',
                desc: '去掉所有框線與邊框。使用浅色陰影實現浮動感。',
              },
              {
                title: '晶格點陣',
                desc: '16px 間距的點狀矩陣，代替網格線。營造科技質感。',
              },
              {
                title: '物理童趣',
                desc: '將鏈下 AI 代理、跨鏈流動性轉化為積木、彈珠與精靈。',
              },
              {
                title: '數據可視化',
                desc: '每個動態都映射論文概念。10 秒跨鏈、1 秒驗證、90% Gas 節省。',
              },
              {
                title: 'Stripe 質感',
                desc: '採用極簡、專業的金融級設計。色彩精確、排版嚴謹。',
              },
              {
                title: 'Figma 靈魂',
                desc: '童趣細節與表情精靈。讓極度硬核的技術活靈活現。',
              },
            ].map((principle, idx) => (
              <div key={idx} className="porcelain-card p-6">
                <h4 className="font-semibold text-text-titanium mb-2">
                  {principle.title}
                </h4>
                <p className="text-sm text-text-secondary">{principle.desc}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* ── CTA ─────────────────────────────────────────── */}
      <section className="py-20 px-6">
        <div className="max-w-3xl mx-auto text-center porcelain-card p-12">
          <div className="flex justify-center mb-6">
            <div className="w-16 h-16 bg-gradient-to-br from-core-blue to-intent-amber rounded-lg flex items-center justify-center">
              <Sparkles size={32} className="text-white" />
            </div>
          </div>
          <h2 className="text-h2 text-text-titanium mb-4 font-display">
            準備好進入新維度了嗎？
          </h2>
          <p className="text-text-secondary mb-8">
            這套設計規範已全面應用於 x402 AI 微支付協議網頁。
            通過嚴謹的色彩系統、動態特效與物理童趣，
            打造學術級與產品級的完美融合。
          </p>
          <Link
            href="/login"
            className="inline-flex items-center gap-2 btn-primary px-8 py-4"
          >
            開始使用
            <ArrowRight size={18} />
          </Link>
        </div>
      </section>
    </PageShell>
  )
}
