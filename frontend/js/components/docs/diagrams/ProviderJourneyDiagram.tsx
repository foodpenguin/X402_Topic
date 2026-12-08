'use client'

/**
 * 供應商從開始到收到錢的六個步驟：備好錢包與 USDC → 質押註冊 → 掛上付款中介層（設定一次）；
 * 有人付費呼叫時中介層驗證並計費 → 自動回報用量、Gateway 定期結算入帳 → 出金到錢包（之後每次收款）。
 * 內容依據：frontend/js/components/provider-dashboard/ProviderSettingsView.tsx（質押註冊頁，無須許可）、
 * Backend/sdk/provider/index.js（付款中介層、回報用量與結算入帳）、
 * frontend/js/components/provider-dashboard/IntegrationGuideView.tsx（整合教學的八步，這張圖是其中的概要，只用在公開的供應商頁）。
 */
import { t } from '@/libs/i18n'
import { Arrow, Badge, DiagramFrame, Lines, TONES, wrapText, type Tone } from './shared'

type Step = { title: string; sub: string; tone: Tone }

type Card = { step: Step; title: string[]; sub: string[]; h: number }

const TITLE_LH = 20
const SUB_LH = 17
const PAD = 14

/** 依可用寬度折行並算出卡片高度（中英文行數不同，高度跟著變）。 */
function measure(step: Step, innerW: number, titleSize: number, subSize: number, minH: number): Card {
  const title = wrapText(step.title, innerW, titleSize + 1)
  const sub = wrapText(step.sub, innerW, subSize)
  const h = Math.max(minH, PAD * 2 + title.length * TITLE_LH + 4 + sub.length * SUB_LH)
  return { step, title, sub, h }
}

/** 一張步驟卡：左側編號圓章，右側標題與說明，文字在卡片內垂直置中。 */
function StepCard({ n, card, x, y, w, h, textX }: { n: number; card: Card; x: number; y: number; w: number; h: number; textX: number }) {
  const style = TONES[card.step.tone]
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

/**
 * 共用外框在容器寬 660px 以上才用橫式；這張圖的橫式（兩列各三張）高度只有直式的一半左右，
 * 所以提早到 600px（畫面縮到約 83%，字級仍有 11px 以上），避免桌面上目錄欄擠窄內容區時掉回很高的直式。
 */
const WIDE_FROM_600 = '@container (min-width:600px){.pj-diagram .dgf-narrow{display:none}.pj-diagram .dgf-wide{display:block}}'

export default function ProviderJourneyDiagram({ className }: { className?: string }) {
  const steps: Step[] = [
    { title: t("備好錢包與 USDC"), sub: t("USDC 用來質押，ETH 付手續費"), tone: 'plain' },
    { title: t("在主控台質押註冊"), sub: t("質押 USDC 即可上架，不需審核"), tone: 'plain' },
    { title: t("掛上付款中介層"), sub: t("在主控台下載，掛到你的 API 上"), tone: 'plain' },
    { title: t("有人付費呼叫"), sub: t("中介層驗證憑證並計費"), tone: 'provider' },
    { title: t("自動回報與結算"), sub: t("回報實際用量，Gateway 定期結算入帳"), tone: 'provider' },
    { title: t("出金到錢包"), sub: t("在主控台提領收入"), tone: 'provider' },
  ]
  const onceLabel = t("只要設定一次")
  const afterLabel = t("之後每次收款")

  // ── 直式：六張卡片由上往下 ──
  const NW = 332
  const nCards = steps.map((s) => measure(s, NW - 56 - 10, 15, 13.5, 60))
  const nPos: number[] = []
  let ny = 26
  nCards.forEach((c, i) => {
    nPos.push(ny)
    ny += c.h + (i === 2 ? 46 : 28)
  })
  const nHeight = ny - 28 + 4

  // ── 橫式：兩列各三張 ──
  const CW = 216
  const WX = [10, 252, 494]
  const wCards = steps.map((s) => measure(s, CW - 56 - 8, 15, 13.5, 92))
  const rowH = [Math.max(...wCards.slice(0, 3).map((c) => c.h)), Math.max(...wCards.slice(3).map((c) => c.h))]
  const row1Y = 28
  const row2Y = row1Y + rowH[0] + 70
  const wHeight = row2Y + rowH[1] + 6
  const elbowY = row1Y + rowH[0] + 24

  return (
    <>
      <style>{WIDE_FROM_600}</style>
      <DiagramFrame
        className={`pj-diagram ${className ?? ''}`}
        title={t("供應商從註冊到收款的流程圖")}
        caption={t("成為供應商要做哪些事？前三步只要設定一次，之後有人付費呼叫，驗證、回報與結算都自動進行，你只需要把收入提領出來。")}
        narrow={{
          size: [340, nHeight],
          children: (
            <>
              <Lines x={6} y={14} lines={[onceLabel]} size={13.5} anchor="start" className="fill-text-secondary font-semibold" />
              {nCards.map((c, i) => (
                <StepCard key={i} n={i + 1} card={c} x={4} y={nPos[i]} w={NW} h={c.h} textX={52} />
              ))}
              {nCards.slice(0, -1).map((c, i) => (
                <Arrow key={i} pts={[[170, nPos[i] + c.h], [170, nPos[i + 1]]]} />
              ))}
              <Lines
                x={184}
                y={nPos[2] + nCards[2].h + 29}
                lines={[afterLabel]}
                size={13.5}
                anchor="start"
                className="fill-text-secondary font-semibold"
              />
            </>
          ),
        }}
        wide={{
          size: [720, wHeight],
          children: (
            <>
              <Lines x={360} y={16} lines={[onceLabel]} size={14} className="fill-text-secondary font-semibold" />
              {wCards.slice(0, 3).map((c, i) => (
                <StepCard key={i} n={i + 1} card={c} x={WX[i]} y={row1Y} w={CW} h={rowH[0]} textX={WX[i] + 50} />
              ))}
              <Arrow pts={[[WX[0] + CW, row1Y + rowH[0] / 2], [WX[1], row1Y + rowH[0] / 2]]} />
              <Arrow pts={[[WX[1] + CW, row1Y + rowH[0] / 2], [WX[2], row1Y + rowH[0] / 2]]} />
  
              <Arrow pts={[[WX[2] + CW / 2, row1Y + rowH[0]], [WX[2] + CW / 2, elbowY], [WX[0] + CW / 2, elbowY], [WX[0] + CW / 2, row2Y]]} />
              <Lines x={360} y={row2Y - 14} lines={[afterLabel]} size={14} className="fill-text-secondary font-semibold" />
  
              {wCards.slice(3).map((c, i) => (
                <StepCard key={i} n={i + 4} card={c} x={WX[i]} y={row2Y} w={CW} h={rowH[1]} textX={WX[i] + 50} />
              ))}
              <Arrow pts={[[WX[0] + CW, row2Y + rowH[1] / 2], [WX[1], row2Y + rowH[1] / 2]]} />
              <Arrow pts={[[WX[1] + CW, row2Y + rowH[1] / 2], [WX[2], row2Y + rowH[1] / 2]]} />
            </>
          ),
        }}
      />
    </>
  )
}
