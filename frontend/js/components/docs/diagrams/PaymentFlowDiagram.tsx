'use client'

/**
 * 一次付費呼叫怎麼完成：你（或 AI 代理）、供應商、Gateway、鏈上 Vault 四個角色與五個動作。
 * 內容依據：Backend/README.md 的帳本與圈存、憑證簽發、供應商驗證與回報用量各節。
 * 服務內容只在代理與供應商之間傳送，不經過 Gateway。
 */
import { t } from '@/libs/i18n'
import { Arrow, DiagramFrame, Lines, Node, Tag } from './shared'

const split = (s: string) => s.split('\n')

export default function PaymentFlowDiagram({ className }: { className?: string }) {
  const agent = split(t("你或\nAI 代理"))
  const provider = split(t("供應商"))
  const vault = split(t("Vault"))

  return (
    <DiagramFrame
      className={className}
      title={t("一次付費呼叫的流程圖")}
      caption={t("一次付費呼叫要經過哪些角色？服務內容只在你和供應商之間傳送；錢先放在 Vault；用量回報後先記在 Gateway 的帳本，定期結算上鏈時，鏈上餘額才從你移到供應商。圖只畫到結算，出金見下一節「錢放在哪裡」。")}
      narrow={{
        size: [340, 352],
        children: (
          <>
            {/* 方塊 */}
            <Node x={4} y={6} w={104} h={64} tone="user" title={agent} sub={split(t("付款方"))} titleSize={15} subSize={13.5} />
            <Node x={232} y={6} w={104} h={64} tone="provider" title={provider} sub={split(t("收款方"))} titleSize={15} subSize={13.5} />
            <Node x={4} y={266} w={104} h={64} tone="vault" title={vault} sub={split(t("鏈上保管"))} titleSize={15} subSize={13.5} />
            <Node x={232} y={266} w={104} h={64} tone="gateway" title={split(t("Gateway"))} sub={split(t("記帳、發憑證"))} titleSize={15} subSize={13.5} />

            {/* 箭頭 */}
            <Arrow pts={[[56, 70], [56, 266]]} />
            <Arrow pts={[[100, 70], [244, 266]]} both />
            <Arrow pts={[[108, 44], [232, 44]]} />
            <Arrow pts={[[284, 70], [284, 266]]} />
            <Arrow pts={[[232, 302], [108, 302]]} />

            {/* 標籤 */}
            <Tag x={170} y={17} n={3} lines={split(t("帶憑證呼叫\n供應商"))} size={14} />
            <Lines x={170} y={66} lines={split(t("服務內容\n不經過 Gateway"))} size={13.5} className="fill-text-secondary" />
            <Tag x={56} y={118} n={1} lines={split(t("先存入\nUSDC"))} size={14} mask />
            <Tag x={284} y={118} n={4} lines={split(t("回報\n實際用量"))} size={14} mask />
            <Tag x={185} y={186} n={2} lines={split(t("保留一筆額度\n發付款憑證"))} size={14} mask />
            <Tag x={170} y={324} n={5} lines={split(t("定期結算\n上鏈"))} size={14} />
          </>
        ),
      }}
      wide={{
        size: [720, 330],
        children: (
          <>
            <Node x={10} y={24} w={170} h={74} tone="user" title={agent.length > 1 ? [agent.join(' ')] : agent} sub={split(t("付款的一方"))} titleSize={17} subSize={14} />
            <Node x={540} y={24} w={170} h={74} tone="provider" title={provider} sub={split(t("提供服務、收款"))} titleSize={17} subSize={14} />
            <Node x={10} y={236} w={170} h={74} tone="vault" title={vault} sub={split(t("鏈上保管"))} titleSize={17} subSize={14} />
            <Node x={540} y={236} w={170} h={74} tone="gateway" title={split(t("Gateway"))} sub={split(t("記帳、簽發憑證"))} titleSize={17} subSize={14} />

            <Arrow pts={[[95, 98], [95, 236]]} />
            <Arrow pts={[[170, 98], [550, 236]]} both />
            <Arrow pts={[[180, 61], [540, 61]]} />
            <Arrow pts={[[625, 98], [625, 236]]} />
            <Arrow pts={[[540, 273], [180, 273]]} />

            <Tag x={360} y={44} n={3} lines={split(t("帶憑證呼叫供應商"))} size={15} />
            <Lines x={360} y={86} lines={split(t("服務內容只在雙方之間，不經過 Gateway"))} size={14} className="fill-text-secondary" />
            <Tag x={95} y={163} n={1} lines={split(t("先存入\nUSDC"))} size={15} mask />
            <Tag x={625} y={163} n={4} lines={split(t("回報\n實際用量"))} size={15} mask />
            <Tag x={372} y={158} n={2} lines={split(t("保留一筆額度\n發付款憑證給你"))} size={15} mask />
            <Tag x={360} y={256} n={5} lines={split(t("定期把結算送上鏈"))} size={15} />
            <Lines x={360} y={298} lines={split(t("鏈上餘額從你移到供應商"))} size={14} className="fill-text-secondary" />
          </>
        ),
      }}
    />
  )
}
