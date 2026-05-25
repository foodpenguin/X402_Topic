'use client'

import { useState } from 'react'

export default function MacaroonPoCWarm() {
  const [isLaunching, setIsLaunching] = useState(false)
  const [caveats, setCaveats] = useState<string[]>([])
  const [ripples, setRipples] = useState<Array<{ id: number; x: number; y: number }>>([])

  const caveatOptions = [
    { label: '時間限制', value: '24h' },
    { label: '次數限制', value: '100x' },
    { label: '金額限制', value: '$1k' },
    { label: '用途限制', value: 'AI Only' },
  ]

  const handleAddCaveat = (caveat: string) => {
    if (!caveats.includes(caveat)) {
      setCaveats([...caveats, caveat])
    }
  }

  const handleLaunch = () => {
    setIsLaunching(true)

    // 創建波紋
    const newRipples = Array.from({ length: 5 }, (_, i) => ({
      id: Date.now() + i,
      x: Math.random() * 100 - 50,
      y: Math.random() * 100 - 50,
    }))
    setRipples(newRipples)

    setTimeout(() => {
      setIsLaunching(false)
      setRipples([])
    }, 10000)
  }

  return (
    <section className="section-lg bg-canvas-base">
      <div className="max-w-6xl mx-auto">
        <div className="text-center mb-16 animate-fade-float">
          <span className="badge-warm">互動 PoC 概念驗證</span>
          <h2 className="text-h2 text-warm-primary mt-4 mb-4">Macaroons 憑證與意圖求解</h2>
          <p className="text-body max-w-2xl mx-auto text-warm-secondary">
            樂高積木憑證生成 + 物理彈珠台跨鏈流動性展示
          </p>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-12">
          {/* 左側：憑證生成 */}
          <div className="animate-fade-float">
            <h3 className="text-h3 text-warm-primary mb-6">生成 Macaroons 憑證</h3>

            <div className="space-y-4 mb-8">
              <p className="text-warm-secondary text-sm">
                選擇限制條件，像組裝樂高積木一樣構建憑證：
              </p>

              <div className="flex flex-wrap gap-2">
                {caveatOptions.map((option) => (
                  <button
                    key={option.value}
                    onClick={() => handleAddCaveat(option.value)}
                    className="lego-block cursor-pointer text-white"
                    disabled={caveats.includes(option.value)}
                    style={{
                      opacity: caveats.includes(option.value) ? 0.7 : 1,
                    }}
                  >
                    + {option.label}
                  </button>
                ))}
              </div>
            </div>

            {/* 憑證預覽 */}
            <div className="macaroon-sticker p-6">
              <div className="flex items-center justify-between mb-4">
                <div>
                  <h4 className="font-display text-lg text-warm-primary">Macaroon Token</h4>
                  <p className="text-xs text-warm-muted mt-1">
                    {caveats.length === 0 ? '未添加限制' : `${caveats.length} 個限制條件`}
                  </p>
                </div>
                <div className="text-3xl">🎫</div>
              </div>

              {caveats.length > 0 && (
                <div className="border-t border-warm-base/20 pt-4">
                  <div className="flex flex-wrap gap-2">
                    {caveats.map((caveat) => (
                      <span key={caveat} className="text-xs bg-intent-amber/10 text-intent-amber px-3 py-1 rounded-full font-mono">
                        {caveat}
                      </span>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* 右側：彈珠台 */}
          <div className="animate-fade-float delay-200">
            <h3 className="text-h3 text-warm-primary mb-6">跨鏈意圖求解</h3>

            <div className="relative h-80 porcelain-card p-8 overflow-hidden bg-white/50">
              {/* 軌道背景 */}
              <svg className="absolute inset-0 w-full h-full opacity-20" style={{ filter: 'opacity(0.1)' }}>
                <path d="M 20% 20% Q 50% 50% 80% 80%" stroke="#F97316" strokeWidth="2" fill="none" />
              </svg>

              {/* 源鏈 */}
              <div className="absolute left-8 top-1/2 transform -translate-y-1/2 flex flex-col items-center animate-fade-float">
                <div className="w-14 h-14 bg-gradient-to-br from-yellow-300 to-amber-400 rounded-lg flex items-center justify-center text-white font-bold text-sm shadow-porcelain">
                  Chain A
                </div>
                <div className="text-micro mt-2">來源</div>
              </div>

              {/* 彈弓 */}
              {!isLaunching && (
                <div
                  className="absolute left-24 top-1/2 transform -translate-y-1/2 w-6 h-12 bg-gradient-to-b from-intent-amber to-orange-600 rounded-full"
                  style={{
                    boxShadow: '0 4px 12px rgba(249, 115, 22, 0.3), inset 0 1px 2px rgba(255, 255, 255, 0.5)',
                  }}
                />
              )}

              {/* 飛行球 */}
              {isLaunching && (
                <div
                  className="absolute w-5 h-5 bg-gradient-to-br from-intent-amber to-orange-500 rounded-full projectile-flying"
                  style={{
                    left: '24%',
                    top: '50%',
                    transform: 'translateY(-50%)',
                    boxShadow: '0 8px 20px rgba(249, 115, 22, 0.4)',
                  }}
                />
              )}

              {/* 波紋效果 */}
              {ripples.map((ripple) => (
                <div
                  key={ripple.id}
                  className="absolute w-2 h-2 bg-intent-amber rounded-full opacity-60"
                  style={{
                    left: 'calc(80% + ' + ripple.x + 'px)',
                    top: 'calc(50% + ' + ripple.y + 'px)',
                    animation: `confettiFall 1.5s ease-out forwards`,
                  }}
                />
              ))}

              {/* 目標鏈漏斗 */}
              <div className="absolute right-8 top-1/2 transform -translate-y-1/2 flex flex-col items-center animate-fade-float">
                <div className="w-14 h-14 bg-gradient-to-br from-green-300 to-emerald-400 rounded-lg flex items-center justify-center text-white font-bold text-sm shadow-porcelain">
                  Chain B
                </div>
                <div className="text-micro mt-2">目標</div>
              </div>
            </div>

            <button
              onClick={handleLaunch}
              disabled={isLaunching || caveats.length === 0}
              className="btn-warm-primary w-full mt-6 disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {isLaunching ? '飛行中...' : '發起意圖'}
            </button>
          </div>
        </div>
      </div>
    </section>
  )
}
