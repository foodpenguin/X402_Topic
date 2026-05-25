'use client'

export default function StatsDisplayWarm() {
  const stats = [
    {
      value: '6+',
      label: '鏈支援',
      description: 'Supported Networks',
      color: 'from-orange-400 to-orange-500',
    },
    {
      value: '10s',
      label: '儲值時間',
      description: 'Cross-Chain Settlement',
      color: 'from-amber-400 to-amber-500',
    },
    {
      value: '90%',
      label: 'GAS 節省',
      description: 'Cost Reduction',
      color: 'from-yellow-400 to-amber-400',
    },
  ]

  return (
    <section className="w-full py-16 md:py-24 px-4 md:px-6 lg:px-8 bg-aura-solar">
      <div className="max-w-7xl mx-auto">
        {/* 標題 */}
        <div className="text-center mb-12 md:mb-16 lg:mb-20 animate-fade-float">
          <h2 className="text-3xl md:text-4xl lg:text-5xl font-display font-bold text-warm-primary mb-4">
            核心性能指標
          </h2>
          <p className="text-base md:text-lg text-warm-secondary max-w-2xl mx-auto">
            x402 協議的三大關鍵成果，以數據說話
          </p>
        </div>

        {/* 統計卡片網格 */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4 md:gap-6 lg:gap-8">
          {stats.map((stat, idx) => (
            <div
              key={idx}
              className="group relative overflow-hidden rounded-2xl md:rounded-3xl"
              style={{
                animation: `fadeFloatUp 0.8s ease-out ${0.1 + idx * 0.15}s both`,
              }}
            >
              {/* 背景漸層卡片 */}
              <div className={`bg-gradient-to-br ${stat.color} p-1 rounded-2xl md:rounded-3xl`}>
                {/* 內部白色容器 */}
                <div className="bg-white rounded-xl md:rounded-2xl p-6 md:p-8 lg:p-12 h-full flex flex-col items-center justify-center text-center">
                  {/* 大數字 */}
                  <div className="text-4xl md:text-5xl lg:text-7xl font-bold bg-gradient-to-r from-orange-500 via-amber-400 to-yellow-500 bg-clip-text text-transparent mb-2 md:mb-3 lg:mb-4 leading-tight">
                    {stat.value}
                  </div>

                  {/* 主標籤 */}
                  <div className="text-base md:text-lg lg:text-2xl font-display font-bold text-warm-primary mb-2 md:mb-3">
                    {stat.label}
                  </div>

                  {/* 副標籤 */}
                  <div className="text-xs md:text-sm lg:text-base text-warm-secondary font-medium">
                    {stat.description}
                  </div>

                  {/* 裝飾性虛線 */}
                  <div className="w-8 md:w-12 h-0.5 bg-gradient-to-r from-transparent via-orange-400 to-transparent mt-4 md:mt-5 lg:mt-6 opacity-60" />
                </div>
              </div>

              {/* 懸停發光效果 */}
              <div className="absolute inset-0 bg-gradient-to-r from-orange-400/0 via-orange-400/10 to-amber-400/0 opacity-0 group-hover:opacity-100 transition-opacity duration-300 rounded-2xl md:rounded-3xl" />
            </div>
          ))}
        </div>

        {/* 底部說明文本 */}
        <div className="mt-12 md:mt-16 lg:mt-20 text-center">
          <p className="text-xs md:text-sm text-warm-muted uppercase tracking-widest font-bold mb-2">
            實驗證實
          </p>
          <p className="text-sm md:text-base text-warm-secondary max-w-xl mx-auto">
            基於最新的跨鏈即時結算機制與鏈下虛擬記帳系統，
            <span className="font-semibold text-warm-primary">實現前所未有的性能突破</span>
          </p>
        </div>
      </div>
    </section>
  )
}
