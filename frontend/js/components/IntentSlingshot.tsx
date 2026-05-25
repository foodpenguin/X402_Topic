'use client'
import { useState } from 'react'

interface Ripple {
  id: number
  x: number
  y: number
}

export default function IntentSlingshot() {
  const [isLaunched, setIsLaunched] = useState(false)
  const [ripples, setRipples] = useState<Ripple[]>([])

  const handleLaunch = () => {
    setIsLaunched(true)
    setTimeout(() => {
      setIsLaunched(false)
      // 生成波紋
      const newRipples = Array.from({ length: 3 }, (_, i) => ({
        id: Date.now() + i,
        x: Math.random() * 60 - 30,
        y: Math.random() * 60 - 30,
      }))
      setRipples(newRipples)
      setTimeout(() => setRipples([]), 1000)
    }, 10000)
  }

  return (
    <div className="flex flex-col items-center justify-center gap-8 py-12">
      <div className="relative w-96 h-48 bg-white rounded-lg porcelain-card overflow-hidden">
        {/* 源鏈 */}
        <div className="absolute left-8 top-1/2 transform -translate-y-1/2 flex flex-col items-center">
          <div className="w-16 h-16 bg-gradient-to-br from-blue-400 to-blue-500 rounded-lg flex items-center justify-center text-white text-sm font-bold shadow-glow">
            Source
          </div>
          <div className="text-xs text-text-muted mt-2">Chain 1</div>
        </div>

        {/* 彈弓 */}
        <div
          className="absolute left-24 top-1/2 transform -translate-y-1/2 w-8 h-16 bg-gradient-to-b from-intent-amber to-orange-600 rounded"
          style={{
            animation: isLaunched ? 'slingPull 0.3s ease-in-out reverse' : 'none',
          }}
        />

        {/* 飛行金球 */}
        {isLaunched && (
          <div
            className="absolute w-6 h-6 bg-gradient-to-br from-intent-amber to-yellow-500 rounded-full shadow-glow-amber"
            style={{
              animation: 'slingRelease 10s cubic-bezier(0.25, 0.46, 0.45, 0.94)',
              left: '32px',
              top: '50%',
              transform: 'translateY(-50%)',
            }}
          />
        )}

        {/* 目標鏈漏斗 */}
        <div className="absolute right-8 top-1/2 transform -translate-y-1/2 flex flex-col items-center">
          <div className="w-16 h-16 bg-gradient-to-br from-green-400 to-green-500 rounded-lg flex items-center justify-center text-white text-sm font-bold shadow-glow">
            Target
          </div>
          <div className="text-xs text-text-muted mt-2">Chain 2</div>
        </div>

        {/* 波紋 */}
        {ripples.map((ripple) => (
          <div
            key={ripple.id}
            className="wave-ripple"
            style={{
              left: 'calc(100% - 64px)',
              top: '50%',
              transform: `translate(${ripple.x}px, ${ripple.y}px)`,
            }}
          />
        ))}
      </div>

      <div className="text-center">
        <p className="text-text-titanium font-semibold mb-4">
          🚀 10 秒內完成跨鏈墊付 (vs 傳統 CCTP 15 分鐘)
        </p>
        <button
          onClick={handleLaunch}
          disabled={isLaunched}
          className="px-6 py-3 bg-gradient-to-r from-core-blue to-intent-amber text-white rounded-lg font-bold disabled:opacity-50 disabled:cursor-not-allowed hover:shadow-glow transition-all"
        >
          {isLaunched ? '正在飛行中...' : '發起意圖'}
        </button>
      </div>
    </div>
  )
}
