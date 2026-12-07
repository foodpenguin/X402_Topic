'use client'

/**
 * Claude 怎麼付費：先把連接器加到 Claude → Claude 提出付款請求 → 你在主控台用錢包簽名核准 → 才簽發憑證並呼叫供應商。
 * 設了自主付款限額（支出委託）並開啟該連線的自主付款時，限額內不必逐筆核准。
 * 內容依據：Backend/agent-service/README.md（連接器、待簽請求、逐張憑證以錢包簽名核准、支出委託與自主付款）、
 * frontend/js/components/agent/ConnectorCard.tsx（連接器網址）、frontend/js/components/approvals/（核准頁）。
 */
import { t } from '@/libs/i18n'
import { Arrow, DiagramFrame, Lines, Node, Tag } from './shared'

const split = (s: string) => s.split('\n')

export default function ClaudeApprovalDiagram({ className }: { className?: string }) {
  const setupTitle = t("先設定一次")
  const setupWide = t("到主控台「Claude 代理」頁複製連接器網址，加到 Claude")
  const setupBody = split(t("到主控台「Claude 代理」頁\n複製連接器網址，加到 Claude"))
  const claudeSub = split(t("透過 Settle402\n連接器"))
  const youTitle = split(t("你核准"))
  const youSub = split(t("在主控台\n用錢包簽名"))
  const providerSub = split(t("收款、提供服務"))

  return (
    <DiagramFrame
      className={className}
      title={t("Claude 付費與核准流程圖")}
      caption={t("Claude 要付費時由誰決定？每一筆都要你用錢包簽名核准，才會簽發憑證；設了自主付款限額的話，限額內不必逐筆核准。")}
      narrow={{
        size: [340, 504],
        children: (
          <>
            {/* 先設定 */}
            <rect x={4} y={4} width={332} height={88} rx={12} strokeWidth={2} strokeDasharray="7 6" className="fill-surface-muted stroke-ink" />
            <Lines x={170} y={30} lines={[setupTitle]} size={15} className="fill-ink font-bold" />
            <Lines x={170} y={52} lines={setupBody} size={13.5} className="fill-text-secondary" />
            <Arrow pts={[[77, 92], [77, 128]]} />

            {/* 三個角色（垂直排列，左側） */}
            <Node x={4} y={128} w={146} h={72} tone="plain" title={["Claude"]} sub={claudeSub} titleSize={15} subSize={13.5} />
            <Node x={4} y={276} w={146} h={72} tone="user" title={youTitle} sub={youSub} titleSize={15} subSize={13.5} />
            <Node x={4} y={424} w={146} h={72} tone="provider" title={split(t("供應商"))} sub={providerSub} titleSize={15} subSize={13.5} />

            <Arrow pts={[[77, 200], [77, 276]]} />
            <Tag x={94} y={232} anchor="start" n={1} lines={split(t("提出付款請求"))} sub={split(t("要呼叫付費 API 時"))} size={14} />
            <Arrow pts={[[77, 348], [77, 424]]} />
            <Tag x={94} y={380} anchor="start" n={2} lines={split(t("核准後簽發憑證"))} sub={split(t("Claude 帶憑證呼叫"))} size={14} />

            {/* 自主付款：繞過逐筆核准 */}
            <Arrow pts={[[150, 164], [320, 164], [320, 460], [150, 460]]} dashed />
            <Tag
              x={306}
              y={282}
              anchor="end"
              lines={split(t("限額內不必\n逐筆核准"))}
              sub={split(t("先設定\n自主付款限額"))}
              size={14}
              mask
            />
          </>
        ),
      }}
      wide={{
        size: [720, 304],
        children: (
          <>
            <rect x={10} y={6} width={700} height={58} rx={12} strokeWidth={2} strokeDasharray="7 6" className="fill-surface-muted stroke-ink" />
            <Lines x={360} y={29} lines={[setupTitle]} size={15} className="fill-ink font-bold" />
            <Lines x={360} y={50} lines={[setupWide]} size={14} className="fill-text-secondary" />
            <Arrow pts={[[80, 64], [80, 118]]} />

            <Node x={10} y={118} w={140} h={80} tone="plain" title={["Claude"]} sub={claudeSub} titleSize={16} subSize={13.5} />
            <Node x={290} y={118} w={140} h={80} tone="user" title={youTitle} sub={youSub} titleSize={16} subSize={13.5} />
            <Node x={570} y={118} w={140} h={80} tone="provider" title={split(t("供應商"))} sub={providerSub} titleSize={16} subSize={13.5} />

            <Arrow pts={[[150, 158], [290, 158]]} />
            <Tag x={220} y={124} n={1} lines={split(t("提出\n付款請求"))} size={14} />
            <Lines x={220} y={182} lines={split(t("要付費時"))} size={13.5} className="fill-text-secondary" />
            <Arrow pts={[[430, 158], [570, 158]]} />
            <Tag x={500} y={140} n={2} lines={split(t("核准"))} size={14} />
            <Lines x={500} y={182} lines={split(t("簽發憑證，\nClaude 帶憑證呼叫"))} size={13.5} className="fill-text-secondary" />

            {/* 自主付款：繞過逐筆核准 */}
            <Arrow pts={[[80, 198], [80, 250], [640, 250], [640, 198]]} dashed />
            <Tag x={360} y={278} lines={split(t("設了自主付款限額：限額內不必逐筆核准"))} size={15} mask />
          </>
        ),
      }}
    />
  )
}
