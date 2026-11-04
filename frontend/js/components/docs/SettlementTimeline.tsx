import { t, lazy } from '@/libs/i18n'
/**
 * 憑證時間線（規格 v3 §3）的橫向示意圖。
 * 以憑證到期時間 E 為基準；刻度是示意位置，不是等比例（E＋15 分鐘與 E 太近，等比例會擠在一起）。
 */

const STOPS = lazy(() => ([
  { label: t("簽發"), sub: t("E 之前（最長 1 小時）"), at: 0 },
  { label: 'E', sub: t("到期"), at: 22 },
  { label: t("E＋15 分"), sub: t("回報截止"), at: 36 },
  { label: t("E＋2 小時"), sub: t("階段一結束"), at: 62 },
  { label: t("E＋4 小時"), sub: t("結算期限"), at: 86 },
]))

const LANES = lazy(() => ([
  { label: t("憑證有效"), from: 0, to: 22, tone: 'bg-sky-100 text-sky-900' },
  { label: t("回報寬限"), from: 22, to: 36, tone: 'bg-marigold text-ink' },
  { label: t("階段一：需 Gateway 附署"), from: 22, to: 62, tone: 'bg-sage text-ink' },
  { label: t("階段二：供應商自行結算"), from: 62, to: 86, tone: 'bg-brand text-ink' },
  { label: t("不能結算"), from: 86, to: 100, tone: 'bg-surface-muted text-text-secondary' },
]))

export default function SettlementTimeline() {
  return (
    <figure className="rounded-[18px] bg-surface p-5">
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
            <div className="absolute inset-x-0 top-1/2 h-[3px] -translate-y-1/2 bg-ink" />
            {STOPS.map((stop) => (
              <span
                key={stop.label}
                className="absolute top-1/2 h-3 w-3 -translate-x-1/2 -translate-y-1/2 rounded-[2px] bg-brand first:translate-x-0"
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
                  className={`absolute inset-y-0 flex items-center overflow-hidden whitespace-nowrap rounded-[8px] px-3 text-xs font-semibold ${lane.tone}`}
                  style={{ left: `${lane.from}%`, width: `${lane.to - lane.from}%` }}
                >
                  {lane.label}
                </span>
              </li>
            ))}
          </ul>
        </div>
      </div>
      <figcaption className="mt-4 space-y-1 border-t-2 border-dashed border-line pt-3">
        <p className="text-sm text-text-secondary">
          <span className="font-medium text-ink">{t("重點：")}</span>
          {t("階段一任何人都能代送（需 Gateway 結算附署）；階段二供應商憑自存證據自行上鏈；超過 E＋4 小時不能再結算，未結算的圈存全額釋放。")}</p>
        <p className="text-xs text-text-muted">{t("示意圖，刻度不依實際比例。")}</p>
      </figcaption>
    </figure>
  )
}
