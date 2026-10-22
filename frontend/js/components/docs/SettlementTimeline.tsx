/**
 * 憑證時間線（規格 v3 §3）的橫向示意圖。
 * 以憑證到期時間 E 為基準；刻度是示意位置，不是等比例（E＋15 分鐘與 E 太近，等比例會擠在一起）。
 */

const STOPS = [
  { label: '簽發', sub: 'E 之前（最長 1 小時）', at: 0 },
  { label: 'E', sub: '到期', at: 22 },
  { label: 'E＋15 分', sub: '回報截止', at: 36 },
  { label: 'E＋2 小時', sub: '階段一結束', at: 62 },
  { label: 'E＋4 小時', sub: '結算期限', at: 86 },
]

const LANES = [
  { label: '憑證有效', from: 0, to: 22, tone: 'bg-emerald-100 text-emerald-900 ring-emerald-200' },
  { label: '回報寬限', from: 22, to: 36, tone: 'bg-sky-100 text-sky-900 ring-sky-200' },
  { label: '階段一：需 Gateway 附署', from: 22, to: 62, tone: 'bg-indigo-100 text-indigo-900 ring-indigo-200' },
  { label: '階段二：供應商自行結算', from: 62, to: 86, tone: 'bg-amber-100 text-amber-900 ring-amber-200' },
  { label: '不能結算', from: 86, to: 100, tone: 'bg-surface-muted text-text-muted ring-line' },
]

export default function SettlementTimeline() {
  return (
    <figure className="rounded-2xl border border-line/80 bg-surface p-5 shadow-card">
      <div className="overflow-x-auto">
        <div className="relative min-w-[40rem] pb-2">
          {/* 刻度 */}
          <div className="relative h-14">
            {STOPS.map((stop) => (
              <div
                key={stop.label}
                className="absolute top-0 flex -translate-x-1/2 flex-col items-center whitespace-nowrap first:translate-x-0 first:items-start"
                style={{ left: `${stop.at}%` }}
              >
                <span className="text-sm font-semibold text-ink">{stop.label}</span>
                <span className="text-xs text-text-muted">{stop.sub}</span>
              </div>
            ))}
          </div>
          {/* 軸線與刻度點 */}
          <div className="relative mb-4 h-3">
            <div className="absolute inset-x-0 top-1/2 h-px -translate-y-1/2 bg-line-strong" />
            {STOPS.map((stop) => (
              <span
                key={stop.label}
                className="absolute top-1/2 h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-surface bg-ink first:translate-x-0"
                style={{ left: `${stop.at}%` }}
                aria-hidden
              />
            ))}
          </div>
          {/* 各階段 */}
          <ul className="space-y-2">
            {LANES.map((lane) => (
              <li key={lane.label} className="relative h-8">
                <span
                  className={`absolute inset-y-0 flex items-center overflow-hidden whitespace-nowrap rounded-full px-3 text-xs font-medium ring-1 ring-inset ${lane.tone}`}
                  style={{ left: `${lane.from}%`, width: `${lane.to - lane.from}%` }}
                >
                  {lane.label}
                </span>
              </li>
            ))}
          </ul>
        </div>
      </div>
      <figcaption className="mt-3 text-xs text-text-muted">示意圖，刻度不依實際比例。</figcaption>
    </figure>
  )
}
