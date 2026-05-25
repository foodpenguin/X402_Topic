'use client'

import Link from 'next/link'
import AgentSpiritGeometric from './AgentSpiritGeometric'
import { ArrowRight } from 'lucide-react'

export default function HeroSectionWarm() {
  return (
    <section className="relative min-h-screen pt-32 pb-20 px-6 overflow-hidden">
      {/* 太陽光掃 */}
      <div className="solar-sweep" />

      <div className="max-w-7xl mx-auto relative">
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-16 items-center">
          {/* 左側：信息主欄 */}
          <div className="animate-fade-float space-y-8">
            <div>
              <span className="badge-warm inline-block mb-6">
                x402 Protocol
              </span>

              <h1 className="text-h1 text-warm-primary leading-tight">
                <span className="block">Cross-Chain</span>
                <span className="block gradient-warm-text">Micropayments</span>
                <span className="block text-warm-secondary">for AI Agents</span>
              </h1>
            </div>

            <p className="text-body max-w-md text-warm-secondary">
              結合 <span className="font-semibold text-warm-primary">x402</span> 協議、
              <span className="font-semibold">Macaroons</span> 鏈下授權與 <span className="font-semibold">Intent Solver</span>，
              為 AI 微支付架構打造即時、透明、高效的支付體驗。
            </p>

            <div className="flex flex-col sm:flex-row gap-4 pt-4">
              <Link href="/login" className="btn-warm-primary flex items-center justify-center gap-2 w-full sm:w-auto border-2 border-intent-amber">
                開始使用
                <ArrowRight size={20} />
              </Link>
              <Link href="/docs" className="btn-outline-warm flex items-center justify-center gap-2 w-full sm:w-auto border-2 border-intent-amber">
                閱讀文件
              </Link>
            </div>

            {/* 快速統計 */}
            <div className="grid grid-cols-3 gap-4 pt-12 border-t border-warm-base/20">
              {[
                { label: '鏈支援', value: '6+' },
                { label: '儲值時間', value: '10s' },
                { label: 'Gas 節省', value: '90%' },
              ].map((stat, idx) => (
                <div key={idx} className="animate-fade-float" style={{ animationDelay: `${0.1 + idx * 0.1}s` }}>
                  <div className="font-mono font-bold text-xl text-intent-amber">{stat.value}</div>
                  <div className="text-micro text-warm-muted mt-1">{stat.label}</div>
                </div>
              ))}
            </div>
          </div>

          {/* 右側：九宮格晶格矩陣 */}
          <div className="relative h-96 lg:h-full min-h-96 grid-matrix rounded-2xl p-8 porcelain-card group overflow-hidden animate-fade-float delay-200">
            {/* 九宮格背景 */}
            <div className="absolute inset-0 grid grid-cols-3 grid-rows-3 gap-0 p-6">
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
            <div className="absolute inset-0 flex items-center justify-center z-10">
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
