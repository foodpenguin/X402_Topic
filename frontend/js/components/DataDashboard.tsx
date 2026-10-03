'use client'

export default function DataDashboard() {
  const metrics = [
    {
      label: '跨鏈儲值',
      value: '10s',
      description: '即時可用',
      note: '傳統 CCTP 需 15 分鐘',
      color: 'from-core-blue',
    },
    {
      label: '驗證延遲',
      value: '<1s',
      description: '毫秒級響應',
      note: '與 Web2 體驗相當',
      color: 'from-agent-lime',
    },
    {
      label: '經濟效益',
      value: '90%',
      description: '節省成本',
      note: '鏈下虛擬記帳與批次結算',
      color: 'from-intent-amber',
    },
  ]

  return (
    <div className="w-full max-w-4xl mx-auto py-12">
      <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
        {metrics.map((metric, idx) => (
          <div
            key={idx}
            className="porcelain-card p-8 text-center group hover:shadow-card transition-all"
          >
            {/* 環境光吸附效果 */}
            <div
              className="absolute -inset-px bg-gradient-to-r rounded-lg opacity-0 group-hover:opacity-20 transition-opacity pointer-events-none blur-xl"
              style={{
                background: `linear-gradient(135deg, rgba(37, 99, 235, 0.1) 0%, transparent 100%)`,
              }}
            />

            <div className="relative z-10">
              <div className="text-xs uppercase tracking-widest text-text-muted mb-2 font-bold">
                {metric.label}
              </div>

              <div className={`bg-gradient-to-r ${metric.color} to-transparent bg-clip-text text-transparent text-4xl font-bold mb-2`}>
                {metric.value}
              </div>

              <div className="text-sm font-medium text-text-titanium mb-3">
                {metric.description}
              </div>

              <div className="text-xs text-text-muted italic border-t border-gray-100 pt-3">
                {metric.note}
              </div>
            </div>
          </div>
        ))}
      </div>

      {/* 晶格背景卡片示例 */}
      <div className="mt-12 porcelain-card p-8 lattice-pattern">
        <div className="relative z-10">
          <h3 className="font-display text-h3 text-text-titanium mb-4">
            無邊界晶格設計
          </h3>
          <p className="text-text-secondary leading-relaxed">
            這個卡片展示了精確的點狀矩陣（晶格），點與點間距 16px，營造科技感。
            每個設計元素都精準映射論文的核心概念與安全機制。
          </p>
        </div>
      </div>

      {/* 可撕式貼紙卡片示例 */}
      <div className="mt-8 macaroon-sticker p-8">
        <div className="flex items-center justify-between">
          <div>
            <h4 className="font-display text-lg text-text-titanium mb-2">
              Macaroons 鏈下授權憑證
            </h4>
            <p className="text-sm text-text-secondary max-w-md">
              可撕式貼紙卡片設計，郵票齒孔邊緣。滑鼠懸停時，右下角微翹角會伴隨動畫擺動。
            </p>
          </div>
          <div className="text-4xl">🎫</div>
        </div>
      </div>
    </div>
  )
}
