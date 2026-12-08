'use client'

/**
 * Gateway 停擺時的退路：使用者自己發起 Exit，等候期結束後領回；
 * 供應商用事先保存的證據自行送上鏈結算（憑證到期後 2 小時寬限期過後、4 小時內），再發起 Exit 領回。
 * 內容依據：Backend/docs/Protocol_Spec_v3.md 的 Gateway 停機時的退路（測試網 Exit 約 13 小時、結算期限為憑證到期後 4 小時、
 * 前 2 小時為寬限期）、foundry/src/ExitManager.sol（requestExit、等候期）。這張圖只畫停擺時的退路，不含需要 Gateway 的一般出金。
 */
import { t } from '@/libs/i18n'
import { Arrow, Badge, DiagramFrame, Lines, TONES, wrapText, type Tone } from './shared'

type Step = { title: string; sub: string }

type Card = { title: string[]; sub: string[]; h: number }

const TITLE_LH = 20
const SUB_LH = 17
const PAD = 14

/** 依可用寬度折行並算出卡片高度（中英文行數不同，高度跟著變）。 */
function measure(step: Step, innerW: number, minH: number): Card {
  const title = wrapText(step.title, innerW, 16)
  const sub = wrapText(step.sub, innerW, 13.5)
  const h = Math.max(minH, PAD * 2 + title.length * TITLE_LH + 4 + sub.length * SUB_LH)
  return { title, sub, h }
}

/** 一張步驟卡：左側編號圓章，右側標題與說明，文字在卡片內垂直置中。 */
function StepCard({ n, card, tone, x, y, w, h, textX }: { n: number; card: Card; tone: Tone; x: number; y: number; w: number; h: number; textX: number }) {
  const style = TONES[tone]
  const total = card.title.length * TITLE_LH + 4 + card.sub.length * SUB_LH
  const top = y + (h - total) / 2
  return (
    <g>
      <rect x={x} y={y} width={w} height={h} rx={12} strokeWidth={2} className={`${style.box} stroke-ink`} />
      <Badge cx={x + 26} cy={y + h / 2} n={n} r={13} />
      <Lines x={textX} y={top + 15} lines={card.title} size={16} lineHeight={TITLE_LH} anchor="start" className={`${style.text} font-bold`} />
      <Lines
        x={textX}
        y={top + card.title.length * TITLE_LH + 4 + 13}
        lines={card.sub}
        size={13.5}
        lineHeight={SUB_LH}
        anchor="start"
        className={style.text}
      />
    </g>
  )
}

export default function ExitFallbackDiagram({ className }: { className?: string }) {
  const userSteps: Step[] = [
    { title: t("發起 Exit"), sub: t("不需要 Gateway，自己在鏈上送出") },
    { title: t("等候期約 13 小時"), sub: t("測試網的參數；被挑戰的部分暫時扣下") },
    { title: t("領回餘額"), sub: t("不超過你申報的金額") },
  ]
  const providerSteps: Step[] = [
    { title: t("等寬限期結束"), sub: t("憑證到期後 2 小時內需要 Gateway 附署，拿不到就等") },
    { title: t("自行送出結算"), sub: t("用保存的證據，在到期後第 2 到第 4 小時之間") },
    { title: t("發起 Exit 領回"), sub: t("約 13 小時後領回，最壞是到期後 17 小時") },
  ]
  const userLabel = t("使用者")
  const providerLabel = t("供應商")

  // ── 直式：兩組各三張卡片由上往下 ──
  const NW = 332
  const nUser = userSteps.map((s) => measure(s, NW - 56 - 10, 60))
  const nProv = providerSteps.map((s) => measure(s, NW - 56 - 10, 60))
  const GAP = 28
  const LABEL_H = 26
  const nUserPos: number[] = []
  let ny = LABEL_H
  nUser.forEach((c) => {
    nUserPos.push(ny)
    ny += c.h + GAP
  })
  const provLabelY = ny - GAP + 28
  ny = provLabelY + 12
  const nProvPos: number[] = []
  nProv.forEach((c) => {
    nProvPos.push(ny)
    ny += c.h + GAP
  })
  const nHeight = ny - GAP + 4

  // ── 橫式：兩列各三張 ──
  const CW = 216
  const WX = [10, 252, 494]
  const wUser = userSteps.map((s) => measure(s, CW - 56 - 8, 92))
  const wProv = providerSteps.map((s) => measure(s, CW - 56 - 8, 92))
  const rowH = [Math.max(...wUser.map((c) => c.h)), Math.max(...wProv.map((c) => c.h))]
  const row1Y = 30
  const row2Y = row1Y + rowH[0] + 62
  const wHeight = row2Y + rowH[1] + 6

  return (
    <DiagramFrame
      className={className}
      title={t("Gateway 停擺時的退路流程圖")}
      caption={t("Gateway 停擺時只靠鏈上：使用者自己發起 Exit，約 13 小時後領回；供應商用自己保存的證據自行結算，再發起 Exit。時間以測試網的參數計算。")}
      narrow={{
        size: [340, nHeight],
        children: (
          <>
            <Lines x={6} y={14} lines={[userLabel]} size={14} anchor="start" className="fill-text-secondary font-semibold" />
            {nUser.map((c, i) => (
              <StepCard key={i} n={i + 1} card={c} tone="user" x={4} y={nUserPos[i]} w={NW} h={c.h} textX={52} />
            ))}
            {nUser.slice(0, -1).map((c, i) => (
              <Arrow key={i} pts={[[170, nUserPos[i] + c.h], [170, nUserPos[i + 1]]]} />
            ))}
            <Lines x={6} y={provLabelY} lines={[providerLabel]} size={14} anchor="start" className="fill-text-secondary font-semibold" />
            {nProv.map((c, i) => (
              <StepCard key={i} n={i + 1} card={c} tone="provider" x={4} y={nProvPos[i]} w={NW} h={c.h} textX={52} />
            ))}
            {nProv.slice(0, -1).map((c, i) => (
              <Arrow key={i} pts={[[170, nProvPos[i] + c.h], [170, nProvPos[i + 1]]]} />
            ))}
          </>
        ),
      }}
      wide={{
        size: [720, wHeight],
        children: (
          <>
            <Lines x={10} y={16} lines={[userLabel]} size={14} anchor="start" className="fill-text-secondary font-semibold" />
            {wUser.map((c, i) => (
              <StepCard key={i} n={i + 1} card={c} tone="user" x={WX[i]} y={row1Y} w={CW} h={rowH[0]} textX={WX[i] + 50} />
            ))}
            <Arrow pts={[[WX[0] + CW, row1Y + rowH[0] / 2], [WX[1], row1Y + rowH[0] / 2]]} />
            <Arrow pts={[[WX[1] + CW, row1Y + rowH[0] / 2], [WX[2], row1Y + rowH[0] / 2]]} />

            <Lines x={10} y={row2Y - 14} lines={[providerLabel]} size={14} anchor="start" className="fill-text-secondary font-semibold" />
            {wProv.map((c, i) => (
              <StepCard key={i} n={i + 1} card={c} tone="provider" x={WX[i]} y={row2Y} w={CW} h={rowH[1]} textX={WX[i] + 50} />
            ))}
            <Arrow pts={[[WX[0] + CW, row2Y + rowH[1] / 2], [WX[1], row2Y + rowH[1] / 2]]} />
            <Arrow pts={[[WX[1] + CW, row2Y + rowH[1] / 2], [WX[2], row2Y + rowH[1] / 2]]} />
          </>
        ),
      }}
    />
  )
}
