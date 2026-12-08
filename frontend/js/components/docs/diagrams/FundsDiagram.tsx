'use client'

/**
 * 錢放在哪裡、怎麼拿回來：USDC 存進鏈上的 Vault；一般出金要 Gateway 簽出金憑證；
 * Gateway 不配合或停擺時，使用者可以自己在鏈上發起 Exit，等候期結束後領回（供應商的收入也在 Vault，取回方式相同，圖以使用者為例）。
 * 內容依據：Backend/docs/Protocol_Spec_v3.md 的 Gateway 停機時的退路（測試網 Exit 最早 13 小時）、
 * foundry/src/ExitManager.sol（requestExit、等候期）、Backend/README.md 的出金與 Exit 說明。
 * 供應商的質押由 Registry 保管，這張圖不畫。
 */
import { t } from '@/libs/i18n'
import { Arrow, DiagramFrame, Lines, Node, Tag } from './shared'

const split = (s: string) => s.split('\n')

export default function FundsDiagram({ className }: { className?: string }) {
  return (
    <DiagramFrame
      className={className}
      title={t("資金存取流程圖")}
      caption={t("錢放在哪裡、怎麼拿回來？存進 Vault 之後，一般出金靠 Gateway 簽出金憑證；Gateway 停擺時，你可以自己發起 Exit 領回。供應商的收入也在 Vault，取回方式相同。")}
      narrow={{
        size: [340, 340],
        children: (
          <>
            <Node x={4} y={4} w={80} h={332} tone="user" title={split(t("你的\n錢包"))} titleSize={15} />
            <Node x={256} y={4} w={80} h={332} tone="vault" title={split(t("Vault"))} sub={split(t("鏈上\n保管"))} titleSize={15} subSize={13.5} />

            {/* ① 存入 */}
            <Tag x={170} y={22} n={1} lines={split(t("存入 USDC"))} sub={split(t("存進鏈上的\nVault"))} size={14} />
            <Arrow pts={[[84, 84], [256, 84]]} />

            {/* ② 一般出金 */}
            <Tag x={170} y={128} n={2} lines={split(t("一般出金"))} sub={split(t("Gateway 簽\n出金憑證\n可免 gas 代送"))} size={14} />
            <Arrow pts={[[256, 204], [84, 204]]} />

            {/* ③ Exit */}
            <Tag x={170} y={240} n={3} lines={split(t("Exit 自行退出"))} sub={split(t("不經過 Gateway\n自己在鏈上發起\n約 13 小時後領回\n（測試網）"))} size={14} />
            <Arrow pts={[[256, 332], [84, 332]]} dashed />
          </>
        ),
      }}
      wide={{
        size: [720, 356],
        children: (
          <>
            <Node x={10} y={8} w={150} h={340} tone="user" title={split(t("你的錢包"))} titleSize={17} />
            <Node x={560} y={8} w={150} h={340} tone="vault" title={split(t("Vault"))} sub={split(t("鏈上保管\nUSDC 放在這裡"))} titleSize={17} subSize={14} />

            {/* ① 存入 */}
            <Tag x={360} y={59} n={1} lines={split(t("存入 USDC"))} size={15.5} />
            <Arrow pts={[[160, 75], [560, 75]]} />
            <Lines x={360} y={97} lines={split(t("USDC 從你的錢包存進 Vault"))} size={14} className="fill-text-secondary" />

            {/* ② 一般出金 */}
            <Tag x={360} y={164} n={2} lines={split(t("一般出金"))} size={15.5} />
            <Arrow pts={[[560, 180], [160, 180]]} />
            <Lines x={360} y={202} lines={split(t("Gateway 簽一張出金憑證，可免 gas 代送"))} size={14} className="fill-text-secondary" />

            {/* ③ Exit */}
            <Tag x={360} y={269} n={3} lines={split(t("Exit：Gateway 停擺時自己退出"))} size={15.5} />
            <Arrow pts={[[560, 285], [160, 285]]} dashed />
            <Lines
              x={360}
              y={307}
              lines={split(t("不需要 Gateway，自己在鏈上發起\n等候期結束後領回（測試網約 13 小時）"))}
              size={14}
              className="fill-text-secondary"
            />
          </>
        ),
      }}
    />
  )
}
