'use client'

export default function AgentSpiritGeometric() {
  return (
    <div className="flex items-center justify-center w-full h-full">
      <div className="relative w-40 h-40 agent-spirit">
        {/* 外圈光暈 */}
        <div
          className="absolute inset-0 rounded-lg"
          style={{
            background: 'radial-gradient(circle, rgba(251, 191, 36, 0.15) 0%, transparent 70%)',
          }}
        />

        {/* 主體 - 幾何方塊 */}
        <div className="absolute inset-3 bg-gradient-to-br from-solar-flare via-yellow-300 to-amber-400 rounded-xl flex items-center justify-center"
          style={{
            boxShadow: '0 15px 50px rgba(251, 191, 36, 0.12), inset 0 1px 3px rgba(255, 255, 255, 0.8)',
            borderTop: '2px solid rgba(255, 255, 255, 0.6)',
          }}
        >
          {/* 眼睛容器 */}
          <div className="flex gap-4 relative z-10">
            {/* 左眼 */}
            <div className="relative w-6 h-8 flex items-center justify-center">
              <div className="agent-wink w-6 h-8 bg-black rounded-full relative flex items-center justify-center overflow-hidden">
                <div className="absolute inset-1 bg-gradient-to-b from-white/40 to-transparent rounded-full" />
              </div>
            </div>

            {/* 右眼 */}
            <div className="w-6 h-8 bg-black rounded-full flex items-center justify-center relative">
              <div className="absolute inset-1 bg-gradient-to-b from-white/40 to-transparent rounded-full" />
            </div>
          </div>
        </div>

        {/* 笑臉 */}
        <div className="absolute bottom-3 left-1/2 transform -translate-x-1/2 text-2xl font-bold text-black">
          ∿
        </div>

        {/* 高光線 */}
        <div className="absolute top-2 left-4 w-16 h-1 bg-gradient-to-r from-white via-white/50 to-transparent rounded-full opacity-70" />
      </div>
    </div>
  )
}
