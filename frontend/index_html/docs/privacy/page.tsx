'use client'

import { t, tn } from '@/libs/i18n'
import DocsLayout, { Code, DocSection, DocTable } from '@/js/components/docs/DocsLayout'

/**
 * 隱私說明。既有的公開讀取端點維持公開，本頁如實記錄其隱私影響。依據：
 * Backend/docs/Gateway_interface.yaml（各端點的認證方式）、
 * foundry/src/interface 的事件定義，以及前端本身寫入瀏覽器儲存空間的項目。
 */
export default function PrivacyPage() {
  return (
    <>
      <DocsLayout
        title={t("隱私說明")}
        description={t("哪些資料任何人都查得到、哪些需要本人簽名，以及哪些資訊本來就公開在鏈上。")}
        toc={[
          { id: 'summary', label: t("重點") },
          { id: 'public-api', label: t("公開的讀取端點") },
          { id: 'signed-api', label: t("需要本人簽名的資料") },
          { id: 'on-chain', label: t("鏈上公開的資訊") },
          { id: 'not-collected', label: t("不經手的資料") },
          { id: 'browser', label: t("存在你瀏覽器的資料") },
          { id: 'why', label: t("為什麼不加認證") },
          { id: 'reduce', label: t("降低曝露的作法") },
        ]}
      >
        <DocSection id="summary" title={t("重點")}>
          <ul className="list-disc space-y-2 pl-5">
            <li>{t("知道錢包地址的人，就能查到這個地址在本系統的餘額、支付憑證、鏈上活動、Exit、爭議與代送紀錄。Gateway 的讀取端點不需要登入或簽名。")}</li>
            <li>{t("入金、逐筆結算、出金、Exit 與爭議都是鏈上交易，本來就公開；Gateway 的讀取端點大多是把鏈上事件整理成好讀的形式。")}</li>
            <li>{t("結算證據（使用者授權、Gateway 附署、供應商簽名的完整內容）只給該憑證的使用者或供應商本人，下載前要用錢包簽名查詢。")}</li>
            <li>{t("協議只處理支付，不經手你呼叫的 API 內容、傳輸的資料或服務結果。")}</li>
          </ul>
        </DocSection>

        <DocSection id="public-api" title={t("公開的讀取端點")}>
          <p>{t("以下端點任何人都能呼叫，只受限流（以連線來源計算請求次數）限制。輸入一個地址或編號，就能讀到對應的資料：")}</p>
          <DocTable
            head={[t("端點"), t("看得到的內容")]}
            rows={[
              [<Code key="a">/user/{'{address}'}/balance</Code>, t("可用、圈存中、已結算待上鏈、出金處理中等各項餘額，以及鏈上餘額")],
              [<Code key="b">/user/{'{address}'}/macaroons</Code>, t("這個地址付出的支付憑證：供應商、上限、實際用量、狀態、到期與結算時間")],
              [<Code key="c">/provider/{'{address}'}/macaroons</Code>, t("供應商收到的支付憑證與付款人")],
              [<Code key="d">/user/{'{address}'}/transactions</Code>, t("入金、逐筆結算、出金與 Exit 的鏈上紀錄")],
              [<Code key="e">/provider/{'{address}'}/balance</Code>, t("供應商的收益與可提領金額")],
              [<Code key="f">/user/{'{address}'}/exit</Code>, t("Exit 的申報金額、可領取時間與挑戰")],
              [<Code key="g">/settlements/{'{id}'}</Code>, t("單張憑證的結算狀態、上鏈金額與爭議")],
              [<Code key="h">/disputes</Code>, t("爭議清單與明細：理由、金額、證據雜湊與結案結果")],
              [<Code key="i">/user/{'{address}'}/crosschain/deposits</Code>, t("跨鏈入金：來源鏈的地址與交易、金額與進度")],
              [<Code key="j">/user/{'{address}'}/gasless/requests</Code>, t("代送請求：免 gas 入金、跨鏈燒毀與代送出金")],
              [<Code key="k">/providers</Code>, t("已註冊供應商的端點網址、公鑰、質押與 OpenAPI 網址，以及供應商自己填寫並簽名的商家資料（名稱、說明、參考單價、官網）")],
            ]}
          />
          <p className="text-sm text-text-muted">{t("營運管理用的端點（指標與死信清單）需要管理者金鑰，不在此列。")}</p>
        </DocSection>

        <DocSection id="signed-api" title={t("需要本人簽名的資料")}>
          <p>
            {tn(
              "結算證據包含使用者的授權簽名、Gateway 的圈存附署、供應商的用量回報與簽名，可以直接拿去鏈上結算或舉證。因此 {0} 與 {1} 要先以錢包簽一份 {2}（帳戶、憑證編號、時間），Gateway 確認簽署者是該憑證的使用者或供應商本人才會回應。",
              <Code key="a">/macaroons/{'{id}'}/evidence</Code>,
              <Code key="b">/provider/{'{address}'}/evidence</Code>,
              <Code key="c">AuthQuery</Code>
            )}
          </p>
          <p>{t("這份簽名只用於這一次查詢，5 分鐘後失效，不授權任何資金操作。下載的證據檔存在你的電腦，請自行妥善保管。")}</p>
        </DocSection>

        <DocSection id="on-chain" title={t("鏈上公開的資訊")}>
          <p>{t("下列資訊寫在合約事件或交易內容裡，任何人都能從區塊鏈讀到，與 Gateway 是否公開無關，也無法刪除：")}</p>
          <DocTable
            head={[t("動作"), t("公開的內容")]}
            rows={[
              [t("入金"), t("存入的地址與金額")],
              [t("逐筆結算"), t("憑證編號、使用者、供應商、結算金額與手續費。結算交易的內容另含完整的授權（上限、到期時間）與用量回報")],
              [t("出金"), t("出金的地址與金額")],
              ['Exit', t("發起的帳戶、申報金額、可領取時間、被挑戰的憑證與最後領取的金額")],
              [t("爭議"), t("憑證編號、使用者、供應商、理由、金額、保證金、證據雜湊與結案結果")],
              [t("供應商註冊"), t("地址、服務端點網址、公鑰、質押金額與 OpenAPI 網址")],
              [t("跨鏈入金"), t("來源鏈的燒毀交易、受益人地址與金額；Circle 的跨鏈訊息也是公開的")],
            ]}
          />
          <p>{t("爭議只把證據的雜湊寫上鏈，證據內容本身不上鏈。")}</p>
        </DocSection>

        <DocSection id="not-collected" title={t("不經手的資料")}>
          <ul className="list-disc space-y-2 pl-5">
            <li>{t("服務內容：你呼叫 API 的請求、回應與傳輸的資料，只在你和供應商之間往來。協議只處理支付，看不到也不保存這些內容。")}</li>
            <li>{t("私鑰：簽名都在你的錢包裡完成，網站與 Gateway 只收到簽名結果。")}</li>
            <li>{t("Email：以 Email 登入時，帳號與嵌入式錢包由第三方服務 Privy 提供，Email 由 Privy 處理；本網站與 Gateway 只會拿到錢包地址。")}</li>
          </ul>
        </DocSection>

        <DocSection id="browser" title={t("存在你瀏覽器的資料")}>
          <p>{t("下列項目只存在你的瀏覽器，不會上傳；清除網站資料就會消失：")}</p>
          <DocTable
            head={[t("項目"), t("用途")]}
            rows={[
              [t("介面語言、淺色／深色模式、側欄收合、上次選的身分"), t("下次開啟時沿用")],
              [t("這次使用的錢包來源"), t("同一個分頁裡換頁時沿用；關閉分頁就會清除")],
              [t("尚未送出的出金憑證"), t("離開頁面後仍能自行送出。清除後期限一過，Gateway 會在鏈上確認未使用後收回帳本")],
              [t("已簽名但還沒送到 Gateway 的商家資料"), t("送出失敗時不必重簽，按「重新送出」即可；7 天後過期")],
              [t("跨鏈入金與代送的交易雜湊、請求編號"), t("重新整理後接續追蹤；關閉分頁就會清除")],
              [t("上次匯出證據的時間與筆數"), t("提醒供應商多久沒有備份")],
            ]}
          />
        </DocSection>

        <DocSection id="why" title={t("為什麼不加認證")}>
          <p>{t("讀取端點維持公開是設計決定，原因有二：")}</p>
          <ul className="list-disc space-y-2 pl-5">
            <li>{t("這些資料大多已經公開在鏈上。為讀取端點加上認證，擋不住任何人直接讀區塊鏈。")}</li>
            <li>{t("安全不能靠「別人不知道編號」：憑證編號也會經過供應商與各種紀錄流出。支付的安全來自簽名驗證與冪等檢查，而不是隱藏編號。")}</li>
          </ul>
          <p>{t("例外是結算證據：它可以直接拿去鏈上結算或舉證，所以只給當事人。")}</p>
        </DocSection>

        <DocSection id="reduce" title={t("降低曝露的作法")}>
          <ul className="list-disc space-y-2 pl-5">
            <li>{t("用專門付款的錢包地址，不要和存放其他資產或有實名紀錄的地址共用。")}</li>
            <li>{t("供應商的端點網址與 OpenAPI 網址會公開在鏈上，不要放入個人資料或內部網址。")}</li>
            <li>{t("證據檔含有完整的簽名，請存放在安全的地方，不要公開分享。")}</li>
            <li>{t("目前是測試網，請勿存入有價值的資產。")}</li>
          </ul>
        </DocSection>
      </DocsLayout>
    </>
  )
}
