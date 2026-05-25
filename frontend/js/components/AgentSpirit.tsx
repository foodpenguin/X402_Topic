'use client'
import { useState } from 'react'

export default function AgentSpirit({ isActive = false }) {
  const [isBlinking, setIsBlinking] = useState(false)

  const handleWink = () => {
    setIsBlinking(true)
    setTimeout(() => setIsBlinking(false), 400)
  }

  return (
    <div className="flex items-center justify-center">
      <div className="relative w-24 h-24">
        {/* 外圈光暈 */}
        <div
          className="absolute inset-0 rounded-full"
          style={{
            background: 'radial-gradient(circle, rgba(57, 255, 20, 0.15) 0%, transparent 70%)',
            animation: 'agentBreathe 3s ease-in-out infinite',
          }}
        />

        {/* 主體 - 幾何方塊 */}
        <div
          className="absolute inset-2 bg-gradient-to-br from-agent-lime to-green-400 rounded-lg flex items-center justify-center shadow-glow-lime"
          style={{
            animation: isActive ? 'agentBreathe 3s ease-in-out infinite' : 'none',
          }}
        >
          {/* 眼睛 */}
          <div className="flex gap-3 relative z-10">
            <div
              className="w-3 h-3 bg-black rounded-full"
              style={{
                animation: isBlinking ? 'agentBlink 0.4s ease-in-out' : 'none',
              }}
            />
            <div className="w-3 h-3 bg-black rounded-full" />
          </div>
        </div>

        {/* 笑臉 */}
        <div
          className="absolute bottom-2 left-1/2 transform -translate-x-1/2 text-xs font-bold text-black"
          style={{
            transform: 'translateX(-50%)',
          }}
        >
          :)
        </div>
      </div>

      <button
        onClick={handleWink}
        className="ml-4 px-4 py-2 bg-agent-lime text-black rounded-lg text-sm font-bold hover:shadow-glow-lime transition-all"
      >
        {isActive ? '眨眼' : 'Activate'}
      </button>
    </div>
  )
}
