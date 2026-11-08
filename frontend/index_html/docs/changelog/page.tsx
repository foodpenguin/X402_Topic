'use client'

import { t, lazy } from '@/libs/i18n'
import DocsLayout from '@/js/components/docs/DocsLayout'

/** 更新紀錄。依據：git 歷史、TODO.md §13～§15、IMPLEMENTATION_PROGRESS.md 的各階段交付紀錄。 */
const ENTRIES = lazy(() => ([
  {
    date: '2026-11-08',
    title: t("代理錢包"),
    items: [
      t("主控台新增「代理錢包」頁：登記代理、查看每個代理的餘額與活動、替代理入金、產生預算政策檔；尚待以真實錢包實際入金"),
      t("AI 代理可以透過 MCP server 查價與付費呼叫 API；每日圈存總額、單次價格與呼叫頻率的上限由程式強制，代理無法自行放寬"),
    ],
  },
  {
    date: '2026-11-06',
    title: t("跨鏈的免 gas 與 Zap"),
    items: [
      t("跨鏈入金頁新增付款方式：在來源鏈免 gas 簽名授權，或一筆交易把其他代幣換成 USDC 後燒毀；尚待以真實錢包實際入金"),
    ],
  },
  {
    date: '2026-11-05',
    title: t("自行結算、視覺風格與語言切換"),
    items: [
      t("結算證據頁可讀入證據檔直接送鏈結算，Gateway 停機時也能使用；尚待以真實錢包實際結算"),
      t("視覺風格改為街機帳本 × 焙火；新增主控台入口 /console，主控台改用計分板與票券明細"),
      t("所有頁面可切換繁體中文與 English"),
      t("併入釘選合約位址、Gateway 停機時的退路、證據整批匯出、Zap 報價獨立核對與 Exit 釋放挑戰"),
      t("修正 Gateway 停機時爭議頁的鏈上查詢無法使用"),
      t("網站文案註明測試網合約早於 2026-10-27 的修正，並更新測試數與管理者權限的說明"),
    ],
  },
  {
    date: '2026-10-22',
    title: t("介面調整與文件閱讀體驗"),
    items: [
      t("關於本計畫與更新紀錄移入文件區；側欄收合後 icon 維持原尺寸"),
      t("頁面說明文字精簡，原理說明集中在文件"),
      t("文件加寬，目錄標示目前段落，新增上一篇／下一篇、時間軸圖與 API 範例"),
    ],
  },
  {
    date: '2026-10-14',
    title: t("Settle402 主控台與資金操作介面"),
    items: [
      t("產品名稱定為 Settle402；首頁、頁尾與「關於本計畫」頁顯示計畫完整名稱"),
      t("官網與主控台分離：主控台改為左側導覽，手機為抽屜選單"),
      t("新增出金、鏈上退出、支付爭議、供應商註冊與證據備份；入金加入錢包、免 gas 與 Zap"),
      t("支付憑證改為可排序的表格與明細抽屜；需要簽名的流程尚待以真實錢包驗收"),
    ],
  },
  {
    date: '2026-10-07',
    title: t("測試網長時間運轉"),
    items: [
      t("Gateway 以正式進入點在 Base Sepolia 連續運轉 14 小時，30 次三方對帳無差異"),
      t("供應商參考實作新增自動自行結算；workers 重新啟動後立即執行第一輪結算"),
    ],
  },
  {
    date: '2026-10-05',
    title: t("Gasless、Zap 與 AI 代理參考實作"),
    items: [
      t("Gasless：使用者只簽 USDC 授權，由沒有鏈上特權的代送者送出入金、跨鏈燒毀與出金"),
      t("Zap：一筆交易把 ETH 或其他代幣經 Uniswap v3 換成 USDC 後入金或跨鏈"),
      t("無頭代理與供應商付款中介層、會話協議與端對端加密示範"),
      t("評估實驗：延遲、跨鏈等待時間、gas、吞吐量與安全性對照"),
    ],
  },
  {
    date: '2026-10-04',
    title: t("Base Sepolia 部署與跨鏈入金"),
    items: [
      t("核心合約部署到 Base Sepolia，核心流程與需要真實等待的情境完成驗收"),
      t("跨鏈入金以 Circle CCTP V2 加白名單 Solver 墊付重新實作，Solver 不持有任何 Vault 權限"),
      t("前端新增跨鏈入金頁"),
    ],
  },
  {
    date: '2026-10-04',
    title: t("協議 v3"),
    items: [
      t("結算改為逐筆驗證使用者、Gateway 與供應商三方簽名，任何人都能代送"),
      t("支付憑證改為 ECDSA 附署，供應商不需共享金鑰即可離線驗證"),
      t("PostgreSQL 成為鏈下權威帳本，Indexer 以 safe 區塊同步並處理重組"),
      t("前端串接真實資料、錢包登入與同步狀態"),
    ],
  },
  {
    date: '2026-10-03',
    title: t("完整審查與實作決策"),
    items: [t("後端與合約完整審查，採納 D1～D22 的實作方向")],
  },
  {
    date: '2026-07-21',
    title: t("資料庫與 Gateway 後端"),
    items: [t("PostgreSQL 與 Node.js Gateway 的初版實作")],
  },
]))

export default function ChangelogPage() {
  return (
    <>
      <DocsLayout title={t("更新紀錄")} description={t("協議、合約、後端與前端的主要里程碑。")}>
        <ol className="relative">
          {ENTRIES.map((entry, index) => (
            <li key={entry.date + entry.title} className="relative grid gap-2 pb-10 last:pb-0 sm:grid-cols-[8rem_1fr] sm:gap-6">
              <time className="whitespace-nowrap pt-0.5 font-mono text-sm text-text-muted sm:text-right">{entry.date}</time>
              <div className="relative border-l-2 border-dashed border-line-strong pl-6">
                <span
                  className={`absolute -left-[7px] top-1.5 h-3 w-3 rounded-[2px] ring-4 ring-surface-subtle ${
                    index === 0 ? 'bg-brand' : 'bg-line-strong'
                  }`}
                  aria-hidden
                />
                <h2 className="font-bold text-ink">{entry.title}</h2>
                <ul className="mt-2 space-y-1.5 text-sm text-text-secondary">
                  {entry.items.map((item) => (
                    <li key={item} className="flex gap-2">
                      <span className="mt-2 h-1.5 w-1.5 shrink-0 rounded-[1px] bg-brand" aria-hidden />
                      {item}
                    </li>
                  ))}
                </ul>
              </div>
            </li>
          ))}
        </ol>
      </DocsLayout>
    </>
  )
}
