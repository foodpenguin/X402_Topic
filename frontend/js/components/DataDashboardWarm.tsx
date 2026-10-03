'use client'

import { useState } from 'react'

export default function DataDashboardWarm() {
  const [showConfetti, setShowConfetti] = useState(false)

  const metrics = [
    {
      label: '跨鏈儲值',
      value: '10s',
      description: '即時可用',
      note: '傳統 CCTP 需 15 分鐘',
    },
    {
      label: '驗證延遲',
      value: '<1s',
      description: '毫秒級響應',
      note: '與 Web2 體驗相當',
    },
    {
      label: '經濟效益',
      value: '90%',
      description: '節省 Gas 成本',
      note: '批次結算機制',
    },
  ]

  const handleCardClick = () => {
    setShowConfetti(true)
    setTimeout(() => setShowConfetti(false), 2000)
  }

  return (
    <section className="section-lg bg-aura-solar">
      <div className="max-w-6xl mx-auto">
        <div className="text-center mb-16 animate-fade-float">
          <span className="badge-warm">核心實驗成果</span>
          <h2 className="text-h2 text-warm-primary mt-4 mb-4">量化數據儀表板</h2>
          <p className="text-body max-w-2xl mx-auto text-warm-secondary">
            三大關鍵性能指標，以等寬字體精準展示研究預期成果
          </p>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-8 mb-12">
          {metrics.map((metric, idx) => (
            <div
              key={idx}
              className="porcelain-card p-8 text-center cursor-pointer group transition-all"
              onClick={handleCardClick}
              style={{
                animation: `fadeFloatUp 0.8s ease-out ${0.1 + idx * 0.15}s both`,
              }}
            >
              <div className="data-metric">
                <div className="text-micro tracking-widest mb-3">
                  {metric.label}
                </div>

                <div className="metric-value">
                  {metric.value}
                </div>

                <div className="text-warm-secondary font-semibold mb-4">
                  {metric.description}
                </div>

                <div className="text-sm text-warm-muted italic pt-4 border-t border-warm-base/20">
                  {metric.note}
                </div>
              </div>

              {/* 懸停環境光吸附 */}
              <div
                className="absolute -inset-4 bg-gradient-to-r from-solar-flare/5 to-transparent rounded-2xl opacity-0 group-hover:opacity-100 transition-opacity -z-10 blur-xl"
                style={{
                  pointerEvents: 'none',
                }}
              />
            </div>
          ))}
        </div>

        {/* 慶祝紙屑效果 */}
        {showConfetti && (
          <>
            {Array.from({ length: 8 }).map((_, i) => (
              <div
                key={i}
                className="confetti"
                style={{
                  left: `${Math.random() * 100}%`,
                  top: '50%',
                  color: Math.random() > 0.5 ? '#F97316' : '#FBBF24',
                  fontSize: '1.5rem',
                }}
              >
                ✨
              </div>
            ))}
          </>
        )}
      </div>
    </section>
  )
}
