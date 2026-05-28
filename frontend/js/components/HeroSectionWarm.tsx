'use client'

import Link from 'next/link'
import AgentSpiritGeometric from './AgentSpiritGeometric'
import { ArrowRight } from 'lucide-react'

export default function HeroSectionWarm() {
  return (
    <section className="relative min-h-screen pt-20 md:pt-28 lg:pt-32 pb-12 md:pb-16 lg:pb-20 px-4 md:px-6 lg:px-8 overflow-hidden">
      {/* 太陽光掃 */}
      <div className="solar-sweep" />

      <div className="max-w-7xl mx-auto relative">
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-8 md:gap-12 lg:gap-16 items-center">
          {/* 左側：信息主欄 */}
          <div className="animate-fade-float space-y-6 md:space-y-8">
            <div>
              <span className="badge-warm inline-block mb-4 md:mb-6 text-xs md:text-sm">
                x402 Protocol
              </span>

              <h1 className="text-3xl md:text-4xl lg:text-5xl xl:text-6xl font-display font-bold leading-tight text-warm-primary">
                <span className="block">Cross-Chain</span>
                <span className="block gradient-warm-text">Micropayments</span>
                <span className="block text-lg md:text-2xl lg:text-3xl text-warm-secondary font-semibold">
                  for AI Agents
                </span>
              </h1>
            </div>

            <p className="text-base md:text-lg text-warm-secondary max-w-md leading-relaxed">
              結合 <span className="font-semibold text-warm-primary">x402</span> 協議、
              <span className="font-semibold">Macaroons</span> 鏈下授權與 <span className="font-semibold">Intent Solver</span>，
              為 AI 微支付架構打造即時、透明、高效的支付體驗。
            </p>

            <div className="flex flex-col sm:flex-row gap-3 md:gap-4 pt-2 md:pt-4">
              <Link href="/login" className="btn-warm-primary flex items-center justify-center gap-2 w-full sm:w-auto border-2 border-white/80 text-sm md:text-base px-6 md:px-8 py-2.5 md:py-3">
                開始使用
                <ArrowRight size={18} />
              </Link>
              <Link href="/docs" className="btn-outline-warm flex items-center justify-center gap-2 w-full sm:w-auto border-2 border-intent-amber text-sm md:text-base px-6 md:px-8 py-2.5 md:py-3">
                閱讀文件
              </Link>
            </div>

            {/* 快速統計 */}
            <div className="grid grid-cols-3 gap-3 md:gap-4 pt-6 md:pt-8 lg:pt-10 border-t border-warm-base/20">
              {[
                { label: '鏈支援', value: '6+' },
                { label: '儲值時間', value: '10s' },
                { label: 'Gas 節省', value: '90%' },
              ].map((stat, idx) => (
                <div key={idx} className="animate-fade-float" style={{ animationDelay: `${0.1 + idx * 0.1}s` }}>
                  <div className="font-mono font-bold text-lg md:text-2xl lg:text-3xl text-intent-amber">
                    {stat.value}
                  </div>
                  <div className="text-xs md:text-sm text-warm-muted mt-1 font-semibold">
                    {stat.label}
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* 右側：九宮格晶格矩陣 */}
          <div className="relative h-64 md:h-80 lg:h-96 grid-matrix rounded-xl md:rounded-2xl lg:rounded-3xl p-4 md:p-6 lg:p-8 porcelain-card group overflow-hidden animate-fade-float delay-200">
            {/* 九宮格背景 */}
            <div className="absolute inset-0 grid grid-cols-3 grid-rows-3 gap-0 p-4 md:p-6 lg:p-8">
              {Array.from({ length: 9 }).map((_, idx) => (
                <div
                  key={idx}
                  className="border border-amber-100/30 rounded-lg transition-all hover:bg-amber-50/50 hover:border-amber-200/50"
                  style={{
                    animation: `fadeFloatUp 0.8s ease-out ${0.2 + idx * 0.08}s both`,
                  }}
                />
              ))}
            </div>

            {/* 中央 AI 精靈 */}
            <div className="absolute inset-0 flex items-center justify-center z-10 scale-75 md:scale-90 lg:scale-100">
              <AgentSpiritGeometric />
            </div>

            {/* 資料流視覺化 */}
            {[0, 1, 2].map((row) =>
              [0, 1, 2].map((col) => (
                <div
                  key={`${row}-${col}`}
                  className="absolute w-2 h-2 bg-intent-amber rounded-full opacity-40"
                  style={{
                    left: `${20 + col * 30}%`,
                    top: `${20 + row * 30}%`,
                    animation: `agentBreathe 3s ease-in-out infinite`,
                    animationDelay: `${row * 0.1 + col * 0.15}s`,
                  }}
                />
              ))
            )}
          </div>
        </div>
      </div>
    </section>
  )
}
