'use client'

/**
 * 文件圖表共用的手寫 SVG 零件。
 *
 * - 每張圖有兩個版面：直式（手機，viewBox 約 340 寬，字級在 375px 螢幕上縮放後仍約 12px 以上）
 *   與橫式（容器寬度 ≥ 660px）。切換用容器查詢（以圖表自己的寬度為準，不是視窗寬度，
 *   因為文件頁左右有目錄欄）；不支援容器查詢的舊瀏覽器只顯示直式。
 * - 顏色只用設計 token（tailwind.config.ts 引用 css/globals.css 的 --c-* 變數），深淺色主題自動切換。
 * - 標籤寬度以字元數估算（中文 1 個字寬、英文約 0.6 個字寬），遮罩底板依此算出，中英文都不會被切到。
 */
import { useId, type ReactNode } from 'react'

export type Tone = 'user' | 'gateway' | 'provider' | 'vault' | 'plain'

/** 方塊的底色與字色。亮色塊（萬壽菊、鼠尾草、烘焙橘）上固定用可可棕字；其餘跟隨主題文字色。 */
export const TONES: Record<Tone, { box: string; text: string }> = {
  user: { box: 'fill-marigold', text: 'fill-cocoa' },
  gateway: { box: 'fill-sage', text: 'fill-cocoa' },
  provider: { box: 'fill-sky-100', text: 'fill-ink' },
  vault: { box: 'fill-brand', text: 'fill-cocoa' },
  plain: { box: 'fill-surface-muted', text: 'fill-ink' },
}

/** 估算一行文字的寬度（使用者單位）。 */
export function textWidth(text: string, size: number): number {
  let width = 0
  for (const ch of text) width += (ch.codePointAt(0) ?? 0) > 0x2000 ? size : size * 0.6
  return width
}

/** 不能放在行首的標點（附在前一個字後面） */
const NO_LINE_START = '，。、；：！？）」』…,.;:!?)'

/**
 * 依最大寬度折行：中文逐字、英文逐詞（空白保留在詞後）。標點不會落在行首。
 * 卡片文字不在翻譯鍵裡手動斷行，中英文都靠這個折成合適的行數。
 */
export function wrapText(text: string, maxWidth: number, size: number): string[] {
  const tokens: string[] = []
  const chars = Array.from(text)
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i]
    if ((ch.codePointAt(0) ?? 0) > 0x2000) {
      if (NO_LINE_START.includes(ch) && tokens.length) tokens[tokens.length - 1] += ch
      else tokens.push(ch)
    } else if (ch === ' ') {
      if (tokens.length) tokens[tokens.length - 1] += ' '
    } else {
      const last = tokens[tokens.length - 1]
      // 連續的非中文字元併成同一個詞；前一個 token 以空白結尾或是中文時另起一個詞
      if (last && !last.endsWith(' ') && (last.codePointAt(last.length - 1) ?? 0) <= 0x2000) tokens[tokens.length - 1] += ch
      else tokens.push(ch)
    }
  }
  const lines: string[] = []
  let current = ''
  for (const token of tokens) {
    if (current && textWidth((current + token).trimEnd(), size) > maxWidth) {
      lines.push(current.trimEnd())
      current = token
    } else {
      current += token
    }
  }
  if (current) lines.push(current.trimEnd())
  return lines
}

type LinesProps = {
  x: number
  /** 第一行的基線 */
  y: number
  lines: string[]
  size: number
  lineHeight?: number
  anchor?: 'start' | 'middle' | 'end'
  className?: string
}

/** 多行文字（以 tspan 換行）。 */
export function Lines({ x, y, lines, size, lineHeight, anchor = 'middle', className = 'fill-ink' }: LinesProps) {
  const lh = lineHeight ?? Math.round(size * 1.3)
  return (
    <text x={x} y={y} fontSize={size} textAnchor={anchor} className={className}>
      {lines.map((line, i) => (
        <tspan key={i} x={x} dy={i === 0 ? 0 : lh}>
          {line}
        </tspan>
      ))}
    </text>
  )
}

type NodeProps = {
  x: number
  y: number
  w: number
  h: number
  tone: Tone
  title: string[]
  sub?: string[]
  titleSize?: number
  subSize?: number
}

/** 角色方塊：粗體標題加一兩行小字說明，內容在方塊內垂直置中。 */
export function Node({ x, y, w, h, tone, title, sub = [], titleSize = 16, subSize = 13.5 }: NodeProps) {
  const style = TONES[tone]
  const titleLh = Math.round(titleSize * 1.25)
  const subLh = Math.round(subSize * 1.3)
  const gap = sub.length ? 5 : 0
  const total = titleLh * title.length + gap + subLh * sub.length
  const top = y + (h - total) / 2
  const cx = x + w / 2
  return (
    <g>
      <rect x={x} y={y} width={w} height={h} rx={12} strokeWidth={2} className={`${style.box} stroke-ink`} />
      <Lines
        x={cx}
        y={top + titleSize * 0.95}
        lines={title}
        size={titleSize}
        lineHeight={titleLh}
        className={`${style.text} font-bold`}
      />
      {sub.length > 0 && (
        <Lines
          x={cx}
          y={top + titleLh * title.length + gap + subSize * 0.95}
          lines={sub}
          size={subSize}
          lineHeight={subLh}
          className={style.text}
        />
      )}
    </g>
  )
}

type ArrowProps = {
  /** 折線經過的點；箭頭在最後一段的終點 */
  pts: [number, number][]
  dashed?: boolean
  /** 兩端都有箭頭 */
  both?: boolean
}

const HEAD_LEN = 11
const HEAD_HALF = 6.5

function head(x: number, y: number, ux: number, uy: number): string {
  const bx = x - ux * HEAD_LEN
  const by = y - uy * HEAD_LEN
  return `${x},${y} ${bx - uy * HEAD_HALF},${by + ux * HEAD_HALF} ${bx + uy * HEAD_HALF},${by - ux * HEAD_HALF}`
}

/** 線加三角箭頭；多個點時為折線（轉角圓滑）。 */
export function Arrow({ pts, dashed = false, both = false }: ArrowProps) {
  const first = pts[0]
  const second = pts[1]
  const last = pts[pts.length - 1]
  const prev = pts[pts.length - 2]
  const dir = (a: [number, number], b: [number, number]) => {
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1
    return [(b[0] - a[0]) / len, (b[1] - a[1]) / len] as const
  }
  const [ex, ey] = dir(prev, last)
  const [sx, sy] = dir(second, first)
  const line = pts.map((p) => [...p] as [number, number])
  line[line.length - 1] = [last[0] - ex * (HEAD_LEN - 2), last[1] - ey * (HEAD_LEN - 2)]
  if (both) line[0] = [first[0] - sx * (HEAD_LEN - 2), first[1] - sy * (HEAD_LEN - 2)]
  return (
    <g>
      <polyline
        points={line.map((p) => p.join(',')).join(' ')}
        fill="none"
        strokeWidth={2.5}
        strokeLinejoin="round"
        strokeLinecap="butt"
        strokeDasharray={dashed ? '7 6' : undefined}
        className="stroke-ink"
      />
      <polygon points={head(last[0], last[1], ex, ey)} className="fill-ink" />
      {both && <polygon points={head(first[0], first[1], sx, sy)} className="fill-ink" />}
    </g>
  )
}

type TagProps = {
  x: number
  /** 第一行的基線 */
  y: number
  anchor?: 'start' | 'middle' | 'end'
  /** 步驟編號（畫成圓章） */
  n?: number
  lines: string[]
  /** 淡一階的補充說明，接在 lines 後面 */
  sub?: string[]
  size?: number
  /** 以頁面底色遮住底下的線（標籤壓在線上時使用） */
  mask?: boolean
}

const BADGE_R = 11

/** 箭頭旁的標籤：可帶步驟編號圓章與補充說明。 */
export function Tag({ x, y, anchor = 'middle', n, lines, sub = [], size = 14, mask = false }: TagProps) {
  const lh = Math.round(size * 1.32)
  const textW = Math.max(0, ...lines.map((l) => textWidth(l, size)), ...sub.map((l) => textWidth(l, size - 0.5)))
  const indent = n === undefined ? 0 : BADGE_R * 2 + 6
  const width = textW + indent
  const left = anchor === 'middle' ? x - width / 2 : anchor === 'start' ? x : x - width
  const count = lines.length + sub.length
  const pad = 6
  return (
    <g>
      {mask && (
        <rect
          x={left - pad}
          y={y - size - 1 - (n === undefined ? 0 : 2)}
          width={width + pad * 2}
          height={lh * (count - 1) + size + 8 + (n === undefined ? 0 : 4)}
          rx={6}
          className="fill-surface"
        />
      )}
      {n !== undefined && <Badge cx={left + BADGE_R} cy={y - size * 0.32} n={n} />}
      <Lines x={left + indent} y={y} lines={lines} size={size} lineHeight={lh} anchor="start" className="fill-ink font-semibold" />
      {sub.length > 0 && (
        <Lines
          x={left + indent}
          y={y + lh * lines.length}
          lines={sub}
          size={size - 0.5}
          lineHeight={lh}
          anchor="start"
          className="fill-text-secondary"
        />
      )}
    </g>
  )
}

/** 步驟編號圓章：深色圓底（跟隨主題文字色）、反色數字。 */
export function Badge({ cx, cy, n, r = BADGE_R }: { cx: number; cy: number; n: number; r?: number }) {
  return (
    <g>
      <circle cx={cx} cy={cy} r={r} className="fill-ink" />
      <text x={cx} y={cy + r * 0.38} fontSize={r * 1.2} fontWeight={700} textAnchor="middle" className="fill-surface">
        {n}
      </text>
    </g>
  )
}

type SvgSpec = {
  /** viewBox 的寬與高 */
  size: [number, number]
  children: ReactNode
}

type FrameProps = {
  /** 圖的標題（給輔助技術讀；視覺上不顯示） */
  title: string
  /** 圖說：這張圖回答什麼問題 */
  caption: ReactNode
  narrow: SvgSpec
  wide: SvgSpec
  className?: string
}

// 容器寬度 ≥ 660px 才用橫式；之前一律直式
const CSS = `.dgf-box{container-type:inline-size}.dgf-wide{display:none}@container (min-width:660px){.dgf-narrow{display:none}.dgf-wide{display:block}}`

/** 圖表外框：figure、兩個版面的 SVG（含 title 與 aria）、圖說。 */
export function DiagramFrame({ title, caption, narrow, wide, className = '' }: FrameProps) {
  const id = useId()
  return (
    <figure className={`m-0 rounded-[18px] bg-surface p-4 sm:p-5 ${className}`}>
      <style>{CSS}</style>
      <div className="dgf-box">
        <div className="dgf-narrow">
          <svg
            viewBox={`0 0 ${narrow.size[0]} ${narrow.size[1]}`}
            role="img"
            aria-labelledby={`${id}n`}
            className="mx-auto block h-auto w-full max-w-[420px]"
          >
            <title id={`${id}n`}>{title}</title>
            {narrow.children}
          </svg>
        </div>
        <div className="dgf-wide">
          <svg
            viewBox={`0 0 ${wide.size[0]} ${wide.size[1]}`}
            role="img"
            aria-labelledby={`${id}w`}
            className="mx-auto block h-auto w-full max-w-[860px]"
          >
            <title id={`${id}w`}>{title}</title>
            {wide.children}
          </svg>
        </div>
      </div>
      <figcaption className="mt-4 border-t-2 border-dashed border-line pt-3 text-sm text-text-secondary">{caption}</figcaption>
    </figure>
  )
}
