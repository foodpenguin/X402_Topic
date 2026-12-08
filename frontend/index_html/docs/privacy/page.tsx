'use client'

import { t, tn } from '@/libs/i18n'
import Link from 'next/link'
import DocsLayout, { Code, DocSection, DocTable } from '@/js/components/docs/DocsLayout'

/**
 * 隱私說明。公開讀取端點維持公開，本頁如實記錄其隱私影響。依據：
 * Backend/docs/Protocol_Spec_v3.md 的資料可見範圍、Backend/docs/Gateway_interface.yaml（各端點的認證方式）、
 * Backend/agent-service/README.md（代理服務存的資料；請求內容與結果的保存期限見 deliver 說明、加密欄位與 RESULT_RETENTION_SECONDS，預設 2 小時、至少 1 小時），以及前端寫入瀏覽器儲存空間的項目
 * （libs/pending-store.ts、libs/pending-withdraw.ts、libs/agent-approvals.ts、libs/agent-evidence-store.ts、libs/hooks/useActiveWallet.ts、libs/role.ts）。
 */

export default function PrivacyPage() {
  /** 給開發者看的讀取網址：每筆是白話名稱加對應的路徑 */
  const readPaths: [string, string][] = [
    [t("使用者餘額"), '/user/{address}/balance'],
    [t("使用者的支付憑證"), '/user/{address}/macaroons'],
    [t("供應商收到的憑證"), '/provider/{address}/macaroons'],
    [t("鏈上活動"), '/user/{address}/transactions'],
    [t("供應商收益"), '/provider/{address}/balance'],
    ['Exit', '/user/{address}/exit'],
    [t("單張憑證的結算"), '/settlements/{id}'],
    [t("爭議"), '/disputes'],
    [t("跨鏈入金"), '/user/{address}/crosschain/deposits'],
    [t("免 gas 代送"), '/user/{address}/gasless/requests'],
    [t("供應商目錄"), '/providers'],
    [t("支出委託"), '/mandates'],
    [t("代理政策"), '/policies/{mandateHash}'],
  ]

  return (
    <DocsLayout
      title={t("隱私說明")}
      description={t("哪些資料任何人都查得到、哪些需要你本人簽名、哪些存在服務端，以及哪些只存在你的瀏覽器。")}
      toc={[
        { id: 'summary', label: t("重點") },
        { id: 'public-api', label: t("任何人都查得到的資料") },
        { id: 'signed-api', label: t("需要你簽名的資料") },
        { id: 'on-chain', label: t("鏈上公開的資訊") },
        { id: 'agent-service', label: t("代理服務存的資料") },
        { id: 'not-collected', label: t("不經手的資料") },
        { id: 'browser', label: t("存在你瀏覽器的資料") },
        { id: 'why', label: t("為什麼不加認證") },
        { id: 'reduce', label: t("降低曝露的作法") },
      ]}
    >
      <DocSection id="summary" title={t("重點")}>
        <p className="font-medium text-ink">
          {t("簡單說：付款紀錄與餘額任何人都查得到；只有你的錢包能簽名；用代管的代理服務時，內容會暫存在該服務；瀏覽器只存方便你使用的資料。")}
        </p>
        <ul className="list-disc space-y-2 pl-5">
          <li>{t("只要知道錢包地址，任何人就能查到這個地址在 Settle402 的餘額、支付憑證、鏈上活動、Exit、爭議與代送紀錄。這些查詢不需要登入或簽名。")}</li>
          <li>{t("入金、結算、出金、Exit 與爭議都是鏈上交易，本來就公開；Gateway 的查詢大多只是把鏈上事件整理成好讀的形式，但也包含還沒上鏈的憑證。")}</li>
          <li>{t("含簽名的結算證據，只給那張憑證的使用者或供應商本人，下載前要用錢包簽名。")}</li>
          <li>{t("API 內容在直接呼叫供應商時不經過我們；透過代管的代理服務時例外，見「代理服務存的資料」。")}</li>
          <li>{t("隱私不是這個協議的目標。不要期待付款對象與金額不被第三方看到。")}</li>
        </ul>
      </DocSection>

      <DocSection id="public-api" title={t("任何人都查得到的資料")}>
        <p>{t("下列資料任何人都能查：只要知道對應的錢包地址或編號就讀得到，不用登入，也不會確認查詢的人是不是你本人。查詢次數有上限，用來防止濫用。")}</p>
        <DocTable
          head={[t("資料"), t("看得到的內容")]}
          rows={[
            [t("使用者餘額"), t("可用、圈存中、已結算待上鏈、出金處理中等各項餘額，以及鏈上餘額。")],
            [t("使用者的支付憑證"), t("這個地址付出的憑證：供應商、上限、實際用量、狀態、到期與結算時間。不含簽名。")],
            [t("供應商收到的憑證"), t("供應商收到的憑證與付款人。不含簽名。")],
            [t("鏈上活動"), t("入金、結算、出金與 Exit 的鏈上紀錄。")],
            [t("供應商收益"), t("供應商的累計收益、待上鏈金額與可提領金額。")],
            ['Exit', t("Exit 的申報金額、可領取時間與被挑戰的憑證。")],
            [t("單張憑證的結算"), t("結算狀態、上鏈金額與爭議。")],
            [t("爭議"), t("爭議清單與明細：理由、金額、雙方提交的證據（以雜湊，也就是證據內容的數位指紋表示）與結案結果。")],
            [t("跨鏈入金"), t("來源鏈的地址與交易、金額與進度。")],
            [t("免 gas 代送"), t("免 gas 入金、跨鏈燒毀與代送出金的請求。")],
            [t("供應商目錄"), t("已註冊供應商的服務網址、公鑰、質押與 OpenAPI 網址，以及供應商自己填寫並簽名的商家資料（名稱、說明、參考單價、官網）。")],
            [t("支出委託（授權 AI 代理在額度內自己付款）"), t("你授權給 AI 代理的額度、期限、已用額度與兩份簽名。")],
            [t("代理政策（你替代理設定的使用規則）"), t("你替代理設定的整份政策，包含 Gateway 不執行的部分：每日呼叫上限、單次價格上限與自主簽發門檻。")],
          ]}
        />
        <p className="text-sm text-text-muted">{t("營運管理用的查詢需要管理者金鑰，不在此列。")}</p>
        <details className="rounded-[14px] bg-surface-muted px-4 py-3 text-sm text-text-secondary">
          <summary className="cursor-pointer select-none font-medium text-ink">{t("給開發者：對應的讀取網址")}</summary>
          <dl className="mt-3 space-y-2">
            {readPaths.map(([name, path]) => (
              <div key={path}>
                <dt className="font-medium text-ink">{name}</dt>
                <dd className="break-all"><Code>{path}</Code></dd>
              </div>
            ))}
          </dl>
        </details>
      </DocSection>

      <DocSection id="signed-api" title={t("需要你簽名的資料")}>
        <p>{t("結算證據包含你的授權簽名、Gateway 的附署（加簽），以及供應商的用量回報與簽名，可以直接拿去鏈上結算或舉證。所以下載單張憑證的證據、或供應商整批匯出證據時，要先用錢包簽一份查詢簽名（內含帳戶、憑證編號與時間）；Gateway 確認簽署者是該憑證的使用者或供應商本人，才會回應。整批匯出只有供應商本人能做。")}</p>
        <p>{t("這份簽名只用於這一次查詢，5 分鐘後失效，不授權任何資金操作。下載的證據檔存在你的電腦，請自行妥善保管。")}</p>
        <p className="text-sm text-text-muted">{t("這層保護只針對還沒上鏈的證據。結算一上鏈，簽名就寫在交易內容裡，任何人都讀得到。")}</p>
      </DocSection>

      <DocSection id="on-chain" title={t("鏈上公開的資訊")}>
        <p>{t("下列資訊寫在合約事件或交易內容裡，任何人都能從區塊鏈讀到，與 Gateway 是否公開無關，也無法刪除：")}</p>
        <DocTable
          head={[t("動作"), t("公開的內容")]}
          rows={[
            [t("入金"), t("存入的地址與金額。")],
            [t("結算"), t("憑證編號、使用者、供應商、結算金額與手續費。交易內容另含完整的授權（上限、到期時間）、用量回報與各方簽名。")],
            [t("出金"), t("出金的地址與金額。")],
            ['Exit', t("發起的帳戶、申報金額、可領取時間、被挑戰的憑證與最後領取的金額。")],
            [t("爭議"), t("憑證編號、使用者、供應商、理由、金額、保證金、證據雜湊與結案結果。")],
            [t("供應商註冊"), t("地址、服務網址、公鑰、質押金額與 OpenAPI 網址。")],
            [t("跨鏈入金"), t("來源鏈的燒毀交易、受益人地址與金額；Circle 的跨鏈訊息也是公開的。")],
            [t("支出委託"), t("擁有者、代理的委派地址、額度與期限。")],
          ]}
        />
        <p>{t("爭議只把證據的雜湊寫上鏈，證據內容本身不上鏈。")}</p>
      </DocSection>

      <DocSection id="agent-service" title={t("代理服務存的資料")}>
        <p>{t("如果你讓 Claude 或其他 AI 代理透過代管的代理服務付款，這個服務（需要用錢包簽名登入）會保存：")}</p>
        <ul className="list-disc space-y-2 pl-5">
          <li>{t("付款請求與它們的處理狀態、你核准後開出的憑證，以及你設定的收款對象白名單與通知訂閱。")}</li>
          <li>{t("會話金鑰：只能簽付款收據，以加密方式保存，期限到就銷毀。")}</li>
          <li>{t("委派金鑰：只有你設定了自主付款的額度時才會產生，以加密方式保存，用來在額度內代簽憑證。")}</li>
          <li>{t("付款證據（付款收據、供應商回簽的票根），讓你在需要時能拿去舉證。")}</li>
          <li>{t("代你呼叫供應商時的內容（見下一段）。")}</li>
        </ul>
        <p>{t("服務內容的處理：請求內容加密暫存，執行完就刪除；供應商的回應加密保存 2 小時（營運方可調整，最短 1 小時），讓你取回結果，之後不再保留。這段期間內容會經過代理服務，也不是端到端加密；不想讓內容經手，請改用直接呼叫供應商。Gateway 與合約仍然不經手。")}</p>
        <p>{t("代理服務沒有你的錢包私鑰，沒有你的核准簽名，就開不出憑證。要注意的是：同一個擁有者的任何一個代理連線，都讀得到這個擁有者所有連線最近的付款請求、白名單、委託額度與政策摘要；不想讓某個代理看到，請撤銷那個連線。")}</p>
      </DocSection>

      <DocSection id="not-collected" title={t("不經手的資料")}>
        <ul className="list-disc space-y-2 pl-5">
          <li>{t("直接呼叫供應商時的服務內容：你呼叫 API 的請求、回應與傳輸的資料，只在你和供應商之間往來。Gateway 與合約只處理付款，看不到也不保存這些內容。透過代管的代理服務呼叫時例外，見「代理服務存的資料」。")}</li>
          <li>{t("私鑰：簽名都在你的錢包裡完成，網站與 Gateway 只收到簽名結果。")}</li>
          <li>{t("Email：以 Email 登入時，帳號與嵌入式錢包由第三方服務 Privy 提供，Email 由 Privy 處理；本網站與 Gateway 只會拿到錢包地址。")}</li>
        </ul>
      </DocSection>

      <DocSection id="browser" title={t("存在你瀏覽器的資料")}>
        <p>{t("下列項目只存在你的瀏覽器，不會自動上傳；清除網站資料就會消失。除非另外說明，它們只是為了方便，不是權威資料：")}</p>
        <DocTable
          head={[t("項目"), t("用途與保存時間")]}
          rows={[
            [t("介面語言、淺色／深色模式、側欄收合、上次選的身分"), t("下次開啟時沿用。")],
            [t("這次使用的錢包來源"), t("同一個分頁裡換頁時沿用；關閉分頁就會清除。")],
            [t("是否為已註冊供應商的判斷結果"), t("避免換頁時重複查詢；關閉分頁就會清除。")],
            [t("尚未送出的出金憑證"), t("出金憑證是 Gateway 簽給你、讓你提領的簽名。存起來後，離開頁面仍能自行送出。清除後，期限一過 Gateway 會在鏈上確認未使用才收回帳本。")],
            [t("已簽名但還沒送到 Gateway 的商家資料"), t("送出失敗時不必重簽，按「重新送出」即可；7 天後過期。")],
            [t("跨鏈入金與免 gas 代送的交易雜湊、請求編號"), t("關掉分頁再回來仍能接續追蹤進度；7 天後過期。清除後也能向 Gateway 查詢進行中的入金。")],
            [t("代理付款的證據備份"), t("登入代理服務後，自動把付款證據抄一份到瀏覽器，只增不刪，之後可匯出成檔案。瀏覽器不支援時只留在這個分頁的記憶體。")],
            [t("裝置識別碼與「核准後自動登出」的偏好"), t("核准代理付款時，用來把請求鎖定在同一個瀏覽器處理。識別碼是隨機產生的，會送到代理服務。")],
            [t("上次匯出證據的時間與筆數"), t("提醒供應商多久沒有備份。")],
          ]}
        />
        <p className="text-sm text-text-muted">{t("登入代理服務的登入憑據只放在這個分頁的記憶體，不寫入瀏覽器儲存空間；重新整理頁面後要重新登入。")}</p>
      </DocSection>

      <DocSection id="why" title={t("為什麼不加認證")}>
        <p>{t("讀取查詢維持公開是設計上的取捨，原因有二：")}</p>
        <ul className="list-disc space-y-2 pl-5">
          <li>{t("這些資料大多已經公開在鏈上。替查詢加上認證，擋不住任何人直接讀區塊鏈。")}</li>
          <li>{t("安全不能靠「別人不知道編號」：憑證編號也會經過供應商與各種紀錄流出。付款的安全來自簽名驗證與重複送出的檢查，而不是隱藏編號。")}</li>
        </ul>
        <p>{t("例外是結算證據：它可以直接拿去鏈上結算或舉證，所以上鏈前只給當事人。")}</p>
      </DocSection>

      <DocSection id="reduce" title={t("降低曝露的作法")}>
        <ul className="list-disc space-y-2 pl-5">
          <li>{t("用專門付款的錢包地址，不要和存放其他資產或有實名紀錄的地址共用。")}</li>
          <li>{t("供應商的服務網址與 OpenAPI 網址會公開在鏈上，不要放入個人資料或內部網址。")}</li>
          <li>{t("證據檔含有完整的簽名，請存放在安全的地方，不要公開分享。")}</li>
          <li>{t("設定代理政策時要知道：每日呼叫上限、單次價格上限與自主簽發門檻會被任何人讀到。")}</li>
          <li>
            {tn(
              "目前是測試網，請勿存入有價值的資產；其他限制見 {0}。",
              <Link href="/docs/risks" className="font-medium text-ink underline underline-offset-2">{t("測試與已知風險")}</Link>
            )}
          </li>
        </ul>
      </DocSection>
    </DocsLayout>
  )
}
