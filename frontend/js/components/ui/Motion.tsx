'use client'

/**
 * 像素印刷風格的微互動（STYLE_DESIGN §8.1）：像素迸發、投幣翻轉、像素進度條。
 * 只動 transform 與 opacity；系統要求減少動態時由 globals.css 停用動畫。
 */
import { useEffect, useState } from 'react'

const BURST_COLORS = ['rgb(var(--c-brand))', 'rgb(var(--c-sage))', 'rgb(var(--c-marigold))', 'rgb(var(--c-ink))']

function burstParticles(count: number, radius: number) {
  return Array.from({ length: count }, (_, i) => {
    const angle = (2 * Math.PI * i) / count + 0.3
    const r = i % 2 === 0 ? radius : radius * 0.65
    return { dx: `${Math.round(Math.cos(angle) * r)}px`, dy: `${Math.round(Math.sin(angle) * r)}px`, color: BURST_COLORS[i % BURST_COLORS.length] }
  })
}

/** 播放一次就消失；要再播一次請換 key 重新掛載。 */
function usePlayOnce(ms: number): boolean {
  const [visible, setVisible] = useState(true)
  useEffect(() => {
    const timer = setTimeout(() => setVisible(false), ms)
    return () => clearTimeout(timer)
  }, [ms])
  return visible
}

/** 方形像素從中心迸開（成功時）。放在 position: relative 的容器裡。 */
export function PixelBurst({ count = 12, radius = 46 }: { count?: number; radius?: number }) {
  const visible = usePlayOnce(900)
  if (!visible) return null
  return (
    <span className="pixel-burst" aria-hidden>
      {burstParticles(count, radius).map((p, i) => (
        <i key={i} style={{ ['--dx' as string]: p.dx, ['--dy' as string]: p.dy, background: p.color }} />
      ))}
    </span>
  )
}

/** 金幣從按鈕上方彈出、翻兩圈後落回（入金成功時）。放在 position: relative 的容器裡。 */
export function CoinFlip() {
  const visible = usePlayOnce(1000)
  if (!visible) return null
  return (
    <span className="coin-flip" aria-hidden>
      U
    </span>
  )
}

/** 交易進行中：按鈕收成深色進度條，10 格像跑馬燈輪流點亮。 */
export function PixelProgress({ label, className = '' }: { label: string; className?: string }) {
  return (
    <div className={`pixel-progress ${className}`} role="progressbar" aria-busy="true" aria-label={label}>
      <span className="pixel-progress-segs" aria-hidden>
        {Array.from({ length: 10 }, (_, i) => (
          <span key={i} style={{ animationDelay: `${(i * 0.1).toFixed(1)}s` }} />
        ))}
      </span>
      <span className="truncate">{label}</span>
    </div>
  )
}
