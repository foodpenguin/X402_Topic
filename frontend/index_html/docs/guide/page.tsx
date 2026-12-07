'use client'

import Link from 'next/link'
import type { ReactNode } from 'react'
import { t, tn } from '@/libs/i18n'
import DocsLayout, { DocSection, DocTable } from '@/js/components/docs/DocsLayout'
import ClaudeApprovalDiagram from '@/js/components/docs/diagrams/ClaudeApprovalDiagram'

/**
 * 使用者教學：從登入、入金，到接上 Claude、核准付款、出金、爭議與 Exit。
 * 步驟與按鈕名稱對照主控台的實際畫面（js/components 下的各個 View）；
 * 時間與金額規則對照 Backend/docs/Protocol_Spec_v3.md。主控台各頁的說明圖示會連到本頁的段落 id。
 */

/** 編號步驟 */
function Steps({ children }: { children: ReactNode }) {
  return <ol className="list-decimal space-y-2.5 pl-5 marker:font-semibold marker:text-ink">{children}</ol>
}

/** 段落內的小標題 */
function Sub({ children }: { children: ReactNode }) {
  return <h3 className="pt-2 text-lg font-bold text-ink">{children}</h3>
}

/** 提醒框：info 是補充，warn 是要特別留意的事 */
function Note({ tone = 'info', title, children }: { tone?: 'info' | 'warn'; title?: string; children: ReactNode }) {
  const color = tone === 'warn' ? 'bg-amber-50 text-amber-900' : 'bg-surface-subtle text-text-secondary'
  return (
    <div className={`space-y-1.5 rounded-[12px] px-4 py-3 text-[0.9375rem] leading-relaxed ${color}`}>
      {title && <p className="font-semibold text-ink">{title}</p>}
      {children}
    </div>
  )
}

/** 連到主控台頁面 */
function Go({ href, children }: { href: string; children: ReactNode }) {
  return (
    <Link href={href} className="link">
      {children}
    </Link>
  )
}

export default function GuidePage() {
  return (
    <DocsLayout
      title={t("使用者教學")}
      description={t("一步一步照著做：登入、入金、讓 Claude 幫你付費呼叫 API，以及怎麼把錢拿回來。")}
      toc={[
        { id: 'intro', label: t("先看這裡") },
        { id: 'login', label: t("登入與錢包") },
        { id: 'deposit', label: t("入金") },
        { id: 'claude', label: t("接上 Claude") },
        { id: 'approvals', label: t("核准付款") },
        { id: 'mandate', label: t("自主付款限額") },
        { id: 'credentials', label: t("付款憑證") },
        { id: 'activity', label: t("活動與餘額") },
        { id: 'withdraw', label: t("出金") },
        { id: 'dispute', label: t("爭議") },
        { id: 'exit', label: t("Gateway 停擺時取回資金") },
        { id: 'faq', label: t("常見問題") },
      ]}
    >
      <DocSection id="intro" title={t("先看這裡")}>
        <p>{t("這份教學帶你用主控台完成常用的事。每一段先說這是做什麼的，再列出步驟，最後提醒要注意的地方。")}</p>
        <ul className="list-disc space-y-1.5 pl-5">
          <li>{t("目前只在 Base Sepolia 測試網運作，用的是測試用的 USDC 與 ETH，不涉及真實資金。")}</li>
          <li>{t("步驟裡寫的名稱，都是主控台畫面上真實的名稱：左側選單的項目、卡片標題與按鈕。")}</li>
          <li>{t("第一次使用，建議照順序讀：登入、入金，再決定要不要接上 Claude。")}</li>
        </ul>

        <Sub>{t("幾個會常看到的名詞")}</Sub>
        <DocTable
          head={[t("名詞"), t("白話意思")]}
          rows={[
            [t("Vault"), t("你存放 USDC 的鏈上保管合約。入金後，你的錢記在這個帳戶裡。")],
            [t("憑證"), t("付款授權。你簽給供應商的「消費上限」，不是已經付掉的錢。")],
            [t("圈存"), t("Gateway 在帳本上先把這筆上限保留起來，鏈上的錢沒有移動。沒用完的部分會退回可用餘額。")],
            [t("權杖"), t("Claude 連線後拿到的通行證，讓代理服務知道這個連線是你授權過的。撤銷連線，它就失效。")],
            [t("Solver"), t("跨鏈入金時先幫你墊款的業者（有白名單）。有它墊付，錢不用等 Circle 的轉帳完成就能入帳。")],
            [t("出金憑證"), t("Gateway 簽給你、讓 Vault 放行一筆出金的簽名。")],
            [t("仲裁者"), t("爭議的裁決者。目前由合約的管理者擔任，是需要信任的角色。")],
          ]}
        />
        <p className="text-sm text-text-muted">{t("「委派金鑰」與「會話授權」只在自主付款與核准付款時才會碰到，用到時再解釋。")}</p>
        <p className="text-sm text-text-muted">
          {tn(
            "想先了解整體怎麼運作，看{0}；測試網的限制與已知風險看{1}。",
            <Go key="overview" href="/docs/overview">{t("認識 Settle402")}</Go>,
            <Go key="risks" href="/docs/risks">{t("測試與已知風險")}</Go>
          )}
        </p>
      </DocSection>

      <DocSection id="login" title={t("登入與錢包")}>
        <p>{t("錢包是你在這個系統裡的帳戶。登入只用來取得錢包地址；之後每一筆會動到錢的操作，都要你自己在錢包簽名。")}</p>

        <Sub>{t("方法一：用 Email 登入（不用先裝錢包）")}</Sub>
        <Steps>
          <li>{t("打開登入頁，或按網站右上角的「連接錢包」。")}</li>
          <li>{t("按「Email 登入」。")}</li>
          <li>{t("在跳出的登入視窗輸入 Email，依視窗指示完成驗證。")}</li>
          <li>{t("第一次登入時，系統會幫你建立一個內建的「Email 嵌入式錢包」。完成後會自動進入「總覽」。")}</li>
        </Steps>

        <Sub>{t("方法二：連接自己的錢包")}</Sub>
        <Steps>
          <li>{t("打開登入頁，按「連接 Web3 錢包」。")}</li>
          <li>{t("在登入視窗選擇你的錢包（例如瀏覽器上的 MetaMask）。")}</li>
          <li>{t("錢包跳出連線要求時按同意。完成後會自動進入「總覽」。")}</li>
        </Steps>

        <Sub>{t("確認網路是 Base Sepolia")}</Sub>
        <Steps>
          <li>{t("看右上角的錢包按鈕。如果旁邊出現「錯誤網路」，代表錢包不在 Base Sepolia。")}</li>
          <li>{t("按一下錢包按鈕展開選單，按「切換至 Base Sepolia」，再到錢包裡同意切換。")}</li>
        </Steps>

        <Sub>{t("哪些操作需要 ETH")}</Sub>
        <p>{t("入金與付費用的是 USDC。ETH 只在你自己送出鏈上交易時，拿來付手續費（gas）。")}</p>
        <p className="font-medium text-ink">{t("需要少量 ETH（自己送出鏈上交易，自己付 gas）：")}</p>
        <ul className="list-disc space-y-1 pl-5">
          <li>{t("「錢包入金」、「其他代幣」入金。")}</li>
          <li>{t("跨鏈入金選「錢包燒毀」（要的是來源鏈的 ETH）。")}</li>
          <li>{t("出金選「以錢包自行送出」。")}</li>
          <li>{t("發起與領取 Exit、開啟爭議。")}</li>
          <li>{t("撤銷支出委託選「自己送出」。")}</li>
        </ul>
        <p className="font-medium text-ink">{t("不需要 ETH：")}</p>
        <ul className="list-disc space-y-1 pl-5">
          <li>{t("簽名登入代理服務。")}</li>
          <li>{t("「免 gas 入金」，以及跨鏈入金選「免 gas」（錢包裡要有 USDC，代送手續費從入金金額扣除）。")}</li>
          <li>{t("出金選「Gateway 免費代送（Gasless）」。")}</li>
          <li>{t("核准 Claude 的付款請求（只簽名）。")}</li>
          <li>{t("建立與撤銷支出委託（預設由 Gateway 代送）。")}</li>
        </ul>

        <Note tone="warn" title={t("注意")}>
          <ul className="list-disc space-y-1 pl-5">
            <li>{t("目前只支援一般錢包（EOA），不支援智慧合約錢包。")}</li>
            <li>{t("Email 嵌入式錢包也要有 ETH 才能自己送交易；而且它不能簽支出委託，那部分請改用外部錢包。")}</li>
            <li>{t("登入頁下方有「唯讀檢視」，可以只看任何地址的資料，不能做需要簽名的操作。")}</li>
          </ul>
        </Note>
      </DocSection>

      <DocSection id="deposit" title={t("入金")}>
        <p>{t("入金是把 USDC 存進你在 Vault（鏈上保管合約）的帳戶。付費呼叫、取得憑證（付款授權，見「付款憑證」）與出金，都用這個帳戶裡的「可用餘額」。")}</p>

        <Steps>
          <li>{t("在左側選單的「資金」群組按「入金」。")}</li>
          <li>{t("在頁面上方四張卡片（錢包入金、免 gas 入金、跨鏈入金、其他代幣）選一種，下表說明差別。卡片上標示「未啟用」的方式目前不能用。")}</li>
          <li>{t("輸入金額，按該方式的主要按鈕（見下表），依序在錢包確認。")}</li>
          <li>{t("看右側或下方的「進度」，等到最後一步「Gateway 入帳」完成。")}</li>
        </Steps>

        <DocTable
          head={[t("方式"), t("什麼時候用"), t("手續費與 gas")]}
          rows={[
            [t("錢包入金"), t("錢包在 Base Sepolia 上已有 USDC，最直接。按「授權並入金」，會先授權恰好這個金額，再送出入金。"), t("要少量 ETH 付 gas")],
            [t("免 gas 入金"), t("錢包有 USDC 但沒有 ETH。按「簽名並交給代送」，只簽一份授權，由 Gateway 代你送出交易。"), t("不需要 ETH；代送手續費從入金金額扣除，畫面會顯示實際存入多少")],
            [t("跨鏈入金"), t("USDC 在 Ethereum Sepolia 或 Arbitrum Sepolia。選「來源鏈」與「付款方式」（錢包燒毀、免 gas、其他代幣），再選「入帳方式」：「Solver 墊付」最快；「Circle 快速轉帳」不經 Solver，另收 Circle 的費用。按鈕依付款方式而不同：錢包燒毀按「送出入金」，免 gas 按「簽名並交給代送」，其他代幣按「換成 USDC 並跨鏈入金」。"), t("錢包燒毀要來源鏈的 ETH；免 gas 不需要；畫面上的報價會顯示預估入帳與各項費用")],
            [t("其他代幣"), t("手上不是 USDC。選代幣與數量，按「取得報價」，確認「最少收到」後按「換成 USDC 並入金」。一筆交易換成 USDC 並存入。測試網的交易池價格是任意的，報價只是試算。"), t("要少量 ETH 付 gas")],
          ]}
        />

        <Sub>{t("多久看得到餘額")}</Sub>
        <p>{t("交易在鏈上成功之後，Gateway 要等那個區塊達到 safe 狀態（比較不會被改動的區塊）才會把錢記進可用餘額。同鏈入金（錢包入金、免 gas 入金、其他代幣）實測通常幾分鐘；網路狀況差時可能到半小時左右。這不是保證時間，畫面上的「進度」會顯示目前卡在哪一步。")}</p>
        <p>{t("跨鏈入金要多等一段：「Solver 墊付」與「Circle 快速轉帳」在測試網實測，錢進到 Vault 約半分鐘到 1 分鐘，再等區塊達到 safe，合計約 3～4 分鐘後可用。如果進度顯示的是等 Circle 證明、而不是 Solver 墊付，要等約 15～20 分鐘。這些數字來自樣本不多的測試網量測，網路狀況不同會有出入。")}</p>

        <Note tone="warn" title={t("注意")}>
          <ul className="list-disc space-y-1 pl-5">
            <li>{t("跨鏈入金送出後，錢已經離開來源鏈；進度要等「來源鏈確認」「Vault 鏈上入帳」「Gateway 帳本同步」三步都完成。關掉頁面再回來，會接續顯示進度。")}</li>
            <li>{t("免 gas 入金如果顯示「你已經有一筆還沒上鏈的免 gas 入金」，請先等它完成，不要重複簽名，否則兩份授權都會生效。")}</li>
            <li>{t("「Vault 目前暫停出入金」時，入金會被擋下。")}</li>
          </ul>
        </Note>
      </DocSection>

      <DocSection id="claude" title={t("接上 Claude")}>
        <p>{t("接上之後，Claude（claude.ai、桌面版、手機或 Claude Code）可以幫你找供應商、查價格，並提出付款請求。Claude 只能提出請求；你簽名核准，錢才會動。")}</p>

        <Sub>{t("一、取得連接器網址")}</Sub>
        <Steps>
          <li>{t("在左側選單的「帳戶」群組按「Claude 代理」。")}</li>
          <li>{t("找到「把代理服務加到 Claude」卡片，按「複製網址」。")}</li>
        </Steps>

        <Sub>{t("二、把網址加到 Claude")}</Sub>
        <p>{t("依你用的 Claude 選一種。下面的 Claude 介面文字照官方英文原文寫，實際畫面可能因版本不同而有些差異。")}</p>

        <p className="font-medium text-ink">{t("Claude 網頁版與桌面版")}</p>
        <Steps>
          <li>{t("個人方案：到「Customize」>「Connectors」，按「+ Add」，選「Add custom connector」。")}</li>
          <li>{t("在「Server URL」貼上剛剛複製的連接器網址。名稱可以自己取，例如 Settle402。")}</li>
          <li>{t("登入方式選 OAuth。如果有「OAuth client」的選項，選「Automatic registration (DCR)」：代理服務支援動態註冊（DCR），沒有提供 client ID metadata document（CIMD），所以預設選項連不上時就改選這個。")}</li>
          <li>{t("按「Add」，再按「Connect」。瀏覽器會跳到 Settle402 的授權頁，用錢包登入並核准（下一小節說明）。")}</li>
        </Steps>
        <ul className="list-disc space-y-1 pl-5">
          <li>{t("Team 與 Enterprise 方案：只有組織的 Owner 可以新增自訂連接器（Enterprise 另有特定的自訂角色可以）。新增好之後，成員在自己的連接器頁按「Connect」即可。")}</li>
          <li>{t("Free 方案只能有 1 個自訂連接器。")}</li>
          <li>{t("手機 App：官方說明沒有提到能在手機上新增自訂連接器。請先在網頁版或桌面版新增，之後手機 App 就可以使用。")}</li>
        </ul>

        <p className="font-medium text-ink">{t("Claude Code")}</p>
        <Steps>
          <li>{t("在同一張卡片的「Claude Code 指令」按「複製指令」，貼到終端機執行。")}</li>
          <li>{t("到 Claude Code 裡輸入 /mcp，選這個伺服器（指令裡的名稱是 settle402），依瀏覽器的步驟登入授權。瀏覽器沒有自動開啟時，複製畫面上顯示的網址，自己貼到瀏覽器開啟。")}</li>
          <li>{t("也可以在終端機執行 claude mcp login settle402 來登入。")}</li>
        </Steps>
        <Note>
          <p>{t("非互動模式（claude -p）不能完成授權，要先在互動模式登入一次。")}</p>
        </Note>

        <Sub>{t("在對話中啟用")}</Sub>
        <Steps>
          <li>{t("在訊息框按「+」，選「Connectors」，找到剛加的連接器，把開關打開。")}</li>
          <li>{t("Claude 第一次要呼叫它的工具時，會問你要「Allow once」或「Always allow」。這只是讓 Claude 使用這些工具；付款還是要你用錢包簽名核准（除非你另外設了自主付款）。")}</li>
        </Steps>
        <p className="text-sm text-text-muted">
          {t("想看官方說明：")}
          <a className="link" href="https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp" target="_blank" rel="noopener noreferrer">
            {t("Claude 自訂連接器")}
          </a>
          {t("、")}
          <a className="link" href="https://code.claude.com/docs/en/mcp" target="_blank" rel="noopener noreferrer">
            {t("Claude Code 的 MCP 說明")}
          </a>
          {t("。")}
        </p>

        <Sub>{t("三、第一次連線的授權")}</Sub>
        <Steps>
          <li>{t("Claude 開始連線後，瀏覽器通常會自動跳到「授權 Claude 連線」頁。")}</li>
          <li>{t("如果還沒登入代理服務，按「用錢包登入」。錢包會跳出一則登入訊息，簽名即可；這不授權付款，也不花 gas。")}</li>
          <li>{t("在「這個客戶端要求連線」卡片看「轉址主機」：用 Claude 網頁版、桌面版或手機版應該是 claude.ai；用 Claude Code 會寫「本機 Claude Code」。")}</li>
          <li>{t("「客戶端自報的名稱」是對方自己填的，不可信。如果這不是你剛剛操作的連線，按「拒絕」。")}</li>
          <li>{t("決定要不要勾「允許自主付款」。預設關閉；怎麼用見「自主付款限額」。不確定就先不要勾。")}</li>
          <li>{t("按「同意」。頁面會把你帶回 Claude。")}</li>
        </Steps>
        <Note>
          <p>{t("授權請求只能用一次，10 分鐘內有效。過期或連結不正確時，請回到 Claude 重新連線。")}</p>
        </Note>

        <Sub>{t("連上之後，Claude 能做什麼")}</Sub>
        <ul className="list-disc space-y-1.5 pl-5">
          <li>{t("瀏覽供應商、查詢單次呼叫的價格。")}</li>
          <li>{t("唯讀查詢：白名單與暱稱、自主付款限額與委託狀態、待簽請求的狀態、這個錢包最近 50 筆請求與憑證歷史、錢包 USDC 與 Vault 可用餘額。")}</li>
          <li>{t("提出付款請求：要呼叫某個付費 API 時，建立一筆待簽請求等你核准。")}</li>
        </ul>

        <Sub>{t("Claude 不能做什麼")}</Sub>
        <ul className="list-disc space-y-1.5 pl-5">
          <li>{t("不能自己動用你的錢。代理服務沒有你的私鑰，沒有你的錢包簽名，就開不出憑證、付不出錢。")}</li>
          <li>{t("不能修改你的白名單、支出委託與各項設定。")}</li>
          <li>{t("例外只有一個：你另外設定了「自主付款限額」，Claude 才能在限額內自己付款（見「自主付款限額」）。")}</li>
        </ul>

        <Sub>{t("管理與撤銷連線")}</Sub>
        <Steps>
          <li>{t("回到「Claude 代理」頁，找到「已連線的客戶端」。")}</li>
          <li>{t("在要中止的連線按「撤銷」，再確認。")}</li>
        </Steps>
        <Note tone="warn" title={t("注意")}>
          <ul className="list-disc space-y-1 pl-5">
            <li>{t("撤銷後，這個連線的權杖（通行證）立即失效，這個連線核准的憑證也不能再付款。")}</li>
            <li>{t("已圈存（帳本上先保留起來）的資金照原規則到期釋放或結算。")}</li>
            <li>{t("Claude 寫的「理由」，以及供應商回傳的內容，都是不可信的文字。決定要不要核准時，看金額與供應商。")}</li>
          </ul>
        </Note>
      </DocSection>

      <DocSection id="approvals" title={t("核准付款")}>
        <p>{t("Claude 要付費呼叫 API 時，會先在主控台留下一筆請求。你檢查金額與供應商，用錢包簽名核准，付款才會進行；也可以直接拒絕。")}</p>

        <ClaudeApprovalDiagram />

        <Steps>
          <li>{t("在左側選單的「帳戶」群組按「待簽付款」。如果出現「登入代理服務」，先按「用錢包登入」。")}</li>
          <li>{t("在「等你處理的請求」清單找到那一筆。每一筆會顯示付款方式、主機與路徑、單次價格、提出時間與到期倒數。倒數歸零就失效，要請 Claude 重新發起。點進去。")}</li>
          <li>{t("看「請求內容」：供應商、收款地址、單次價格、圈存上限，以及模式。「嚴格」是上限等於單次價格、只試一次；「非嚴格」是憑證可重複使用到上限或到期。")}</li>
          <li>{t("按「在這個瀏覽器上處理」。這會把請求鎖定給這個瀏覽器約 5 分鐘，不需要簽名，也不會動用資金。系統會重新核對價格、端點與鏈上的供應商資料。")}</li>
          <li>{t("檢查「供應商（鏈上）」與「收款方」卡片。如果有警示，要勾選對應的確認才能核准；如果顯示「條件改變了，請重新確認」，先看清楚改了什麼。")}</li>
          <li>{t("用 Vault 圈存的請求，可以在「圈存上限」調低上限（Gateway 會在帳本上先保留這個金額，供應商最多只能取走這個上限）。確認 Vault 的可動用餘額夠用。")}</li>
          <li>{t("按「核准並簽名（2 次）」，在錢包依序簽兩次：先是圈存授權，再是會話授權（授權一把只用在這張憑證的臨時金鑰，之後每次呼叫由它簽名，不必每次問你的錢包；期限到就銷毀）。錢包顯示的是原始整數，1000000 等於 1 USDC。")}</li>
          <li>{t("簽完後看「進度」，最後會出現「已完成」，並顯示供應商的回應與累計花費。")}</li>
          <li>{t("不想付就按「拒絕」。Claude 會收到「已拒絕」。")}</li>
        </Steps>

        <Sub>{t("兩種付款方式")}</Sub>
        <DocTable
          head={[t("請求上的標示"), t("意思")]}
          rows={[
            [t("settle402-batch（Vault 圈存）"), t("先從 Vault 圈存上限，用多少結算多少，沒用完的退回。有 Exit 與爭議保障。要簽兩次。")],
            [t("exact（錢包直接付款）"), t("一次性付款，款項直接從錢包轉給收款方，不經 Vault，沒有 Exit 與爭議保障。只簽一次，核對收款地址要特別小心。")],
          ]}
        />

        <Sub>{t("Claude 等不到你時")}</Sub>
        <p>{t("Claude 發出請求後會等一小段時間（預設約 90 秒）。逾時還沒核准的話，Claude 會在回覆裡附上核准連結，你也可以直接點那個連結來處理這一筆。")}</p>

        <Sub>{t("推播通知")}</Sub>
        <p>{t("不想一直守在頁面上，可以開推播：到「Claude 代理」頁的「推播通知」卡片按「開啟通知」，有新的待簽付款時就會通知這個裝置。瀏覽器要允許這個網站的通知；有些裝置（例如 iPhone）要先把網站加入主畫面。如果卡片顯示「服務未啟用推播」，代表這個服務沒有開這項功能。")}</p>

        <Note tone="warn" title={t("注意")}>
          <ul className="list-disc space-y-1 pl-5">
            <li>{t("簽 Vault 圈存的請求時，你簽的是「供應商與最高金額」，看不到實際的請求內容。")}</li>
            <li>{t("處理中不要關閉或重新整理頁面。簽名中途取消不會送出任何東西，可以按「再簽一次」。")}</li>
            <li>{t("看到「結果不明」時，系統不會自動重送，因為請求可能已經送到供應商。到「支付憑證」查詢；有疑問走爭議。")}</li>
            <li>{t("用 Email 錢包核准時，簽名需要二次確認：頁面會要求先「註冊二次確認」。同一台裝置驗證後 15 分鐘內免再驗證。建議用手機或外部錢包核准。")}</li>
          </ul>
        </Note>
      </DocSection>

      <DocSection id="mandate" title={t("自主付款限額")}>
        <p>{t("預設每一筆付款都要你簽名。如果你信任某些供應商、想讓 Claude 在小額範圍內自己付款，可以設定「支出委託」：在你設的額度內，Claude 自己開憑證付款，不用逐筆等你。超出額度的，仍然回到逐筆核准。")}</p>

        <Note title={t("事前準備")}>
          <ul className="list-disc space-y-1 pl-5">
            <li>{t("用外部錢包（例如 MetaMask）登入。Email 嵌入式錢包不能簽委託與政策。")}</li>
            <li>{t("已在「Claude 代理」頁登入代理服務，Vault 裡有可用餘額。")}</li>
          </ul>
        </Note>

        <Sub>{t("設定步驟")}</Sub>
        <Steps>
          <li>{t("到「Claude 代理」頁的「已連線的客戶端」，在要放行的連線勾「自主付款」。（第一次授權時在「授權 Claude 連線」頁勾「允許自主付款」也一樣。沒勾的連線，一律逐筆核准。）")}</li>
          <li>{t("在「支出委託」卡片填三個欄位：「總額（USDC）」是這份委託最多能花的總和，「單張上限（USDC）」是每張憑證最多能圈存的金額，「期限（天）」是委託有效幾天。預設值是 5、1、7。")}</li>
          <li>{t("按「建立並簽名」，在錢包簽一次。系統會把委託登記到鏈上，由 Gateway 代送，不用 ETH。進度依序是：產生委派金鑰（代理服務替這份委託保管的金鑰，只能在你設的額度、期限內替 Claude 開新憑證，你撤銷委託它就失效）、錢包簽名、送出登記、交易確認、Gateway 已同步。")}</li>
          <li>{t("登記完成後，委託項目會提示「下一步：設定政策。沒有政策不能付款。」填寫政策：「允許的供應商」（清單是空的，Claude 就不能自主付款）、「每小時最多簽發（張）」、「每個供應商每小時（張）」、「單次價格上限（USDC）」、「每日最多呼叫（次）」、「單張憑證圈存上限（USDC）」。")}</li>
          <li>{t("按「簽名並送出」，在錢包簽名。完成後狀態會變成「使用中」，並顯示「總額」「已用」「占用中」「剩餘」「今天呼叫」。")}</li>
        </Steps>

        <p>{t("限額內的呼叫，Claude 自己開憑證付款。只要有一項不符，就退回逐筆核准：供應商不在允許清單、單次價格太高、今天的次數用完、剩餘額度不夠，或供應商不支援這種付款方式（供應商要在付款中介層開啟支援委託憑證，否則只能逐筆核准）。")}</p>
        <p>{t("另外，exact（錢包直接付款，Claude 用 pay_x402 提出的）一律要你逐筆簽名，不走自主付款。")}</p>

        <Sub>{t("怎麼撤銷或暫停")}</Sub>
        <ul className="list-disc space-y-1.5 pl-5">
          <li>{t("暫時停止：在委託項目按「緊急停用」並簽名。允許清單會被清空，從下一次呼叫起，Claude 就不能自主付款。之後可以按「改政策」恢復。")}</li>
          <li>{t("撤銷委託：按「撤銷」。預設選「撤銷（Gateway 代送）」，不用 ETH；也可以選「自己送出（要有 ETH）」，或「匯出簽好的撤銷」交給別人代送。撤銷後如果出現「銷毀金鑰」，也按一下，把這份委託的委派金鑰銷毀。")}</li>
          <li>{t("只想讓某個連線不能自主付款：到「已連線的客戶端」取消「自主付款」，或按「撤銷」中止整個連線。")}</li>
          <li>{t("服務停機時：用自己的錢包撤銷，或參考卡片裡的「服務停機時」說明。")}</li>
        </ul>

        <Note tone="warn" title={t("風險提醒")}>
          <ul className="list-disc space-y-1 pl-5">
            <li>{t("這是「不用逐筆確認」的設定，你看不到每一筆的內容。最壞情況的損失，約是所有有效委託「總額」的加總。建議從小額、短期限開始。")}</li>
            <li>{t("這裡限制的是總額、每張上限與每日「呼叫次數」，沒有「每日金額」上限。")}</li>
            <li>{t("每張憑證到結算期限前都占用委託額度，即使回報用量是 0 也一樣。結算期限是憑證到期後 4 小時，所以從簽發算起最長約 5 小時（憑證最長有效 1 小時）。這裡說的是委託額度；Vault 餘額的圈存不同，回報 0 時會立即釋放。")}</li>
            <li>{t("撤銷之前已簽發、仍在期限內的憑證，之後仍可能結算，最久約 5 小時 10 分鐘內。")}</li>
            <li>{t("事後有疑問，只能走爭議（見「爭議」）。")}</li>
          </ul>
        </Note>
      </DocSection>

      <DocSection id="credentials" title={t("付款憑證")}>
        <p>{t("每次付費呼叫都會產生一張付款憑證。它是你給供應商的「消費上限授權」，不是已經付掉的錢。")}</p>

        <Sub>{t("一張憑證怎麼走完")}</Sub>
        <Steps>
          <li>{t("簽發：你簽的是供應商與最高金額。Gateway 先在你的 Vault 餘額「圈存」這個上限，也就是先保留起來，不能拿去做別的事。")}</li>
          <li>{t("使用：供應商驗證憑證後提供服務，並簽名回報實際用量。")}</li>
          <li>{t("結算：Gateway 接受回報後，依實際用量扣款，約每小時一批把扣款上鏈。用多少扣多少。")}</li>
          <li>{t("釋放：沒用完的部分退回「可用餘額」。用量是 0 的話整筆釋放，不會上鏈。供應商如果一直沒回報，圈存會保留到結算期限再全額釋放；期間供應商自己把結算送上鏈的話，就依鏈上的金額扣款。結算期限是憑證到期後 4 小時（前 2 小時要 Gateway 結算附署，之後 2 小時供應商可自行送出）；憑證最長有效 1 小時，所以從簽發算起最長約 5 小時。")}</li>
        </Steps>

        <Sub>{t("在哪裡看")}</Sub>
        <Steps>
          <li>{t("在左側選單的「帳戶」群組按「支付憑證」。")}</li>
          <li>{t("上方分頁：「我付出的」是你付的；「我收到的（供應商）」是供應商收到的；「其他付款請求」是被拒絕、過期、沒簽出憑證的請求，以及 exact 付款（要登入代理服務才看得到）。")}</li>
          <li>{t("用「依狀態篩選」縮小範圍，表格有「狀態」「上限」「用量」「時間」「上鏈」幾欄。")}</li>
          <li>{t("點一列打開「憑證明細」，看「時間線」與「金額」（上限、實際用量、退回額度、手續費、上鏈交易）。")}</li>
        </Steps>

        <DocTable
          head={[t("狀態"), t("意思")]}
          rows={[
            [t("圈存中"), t("憑證還在使用，或正在等供應商回報。上限先保留著，沒有被花掉。")],
            [t("已結算"), t("已依實際用量扣款。扣款上鏈前，總覽會顯示在「已結算、待上鏈」。")],
            [t("已釋放"), t("沒有使用或已過期，圈存已經全額退回可用餘額。")],
          ]}
        />

        <Note tone="warn" title={t("注意")}>
          <ul className="list-disc space-y-1 pl-5">
            <li>{t("圈存中的金額暫時不能出金，也不能拿去簽發新憑證。")}</li>
            <li>{t("憑證明細裡有「結算證據」可以簽名下載。供應商在 Gateway 失聯時要靠它自行結算；一般使用者不需要。")}</li>
          </ul>
        </Note>
      </DocSection>

      <DocSection id="activity" title={t("活動與餘額")}>
        <p>{t("這裡看你的錢現在在哪裡，以及最近發生過什麼。")}</p>

        <Sub>{t("看餘額")}</Sub>
        <Steps>
          <li>{t("在左側選單的「帳戶」群組按「總覽」，找到「Vault 餘額」卡片。")}</li>
          <li>{t("「可用餘額」是可以取得憑證與出金的錢。")}</li>
          <li>{t("「圈存中」是為進行中的憑證先保留的錢，旁邊會寫有幾張憑證進行中。")}</li>
          <li>{t("「已結算、待上鏈」是已經確定要扣、還在等每小時一批上鏈的金額。")}</li>
          <li>{t("「Vault 鏈上餘額」是直接從區塊鏈讀到的餘額。有出金、爭議在進行時，還會多出「出金處理中」「爭議保留」「爭議保證金」。")}</li>
        </Steps>

        <Sub>{t("看鏈上活動")}</Sub>
        <Steps>
          <li>{t("按「鏈上活動」，看入金、逐筆結算、出金與 Exit 的時間軸。")}</li>
          <li>{t("往下找到「代送紀錄」，看免 gas 入金、跨鏈燒毀與代送出金的進度。狀態是失敗、過期或取消，都表示授權沒有被使用，資金沒有變動。")}</li>
          <li>{t("想看別人的地址（例如你的 AI 代理的錢包），按頁面上方的「唯讀檢視其他地址」。")}</li>
        </Steps>

        <Note tone="warn" title={t("注意")}>
          <ul className="list-disc space-y-1 pl-5">
            <li>{t("數字不是即時的：「反映至區塊」會顯示 Gateway 帳本同步到哪個區塊，鏈上剛發生的事要稍等。")}</li>
            <li>{t("如果畫面出現「帳本與鏈上有差額」的警告，這個帳戶的簽發與出金已暫停，請不要依目前的數字操作資金。")}</li>
          </ul>
        </Note>
      </DocSection>

      <DocSection id="withdraw" title={t("出金")}>
        <p>{t("出金是把 Vault 裡的可用餘額領回你的錢包。Gateway 正常運作時，用這一頁；Gateway 不能用時，改走下面的 Exit。")}</p>

        <Steps>
          <li>{t("在左側選單的「資金」群組按「出金」。")}</li>
          <li>{t("在「出金申請」卡片右上角選身分：一般使用者選「使用者」，供應商領收益選「供應商」。")}</li>
          <li>{t("看「可出金」。這只算已經在鏈上結算的餘額；「已結算、待上鏈」的部分要等下一批（每小時一批）上鏈後才算。")}</li>
          <li>{t("輸入「金額」，欄位下方會寫最低出金金額。")}</li>
          <li>{t("在「送出方式」選一種：「Gateway 免費代送（Gasless）」不用 ETH，但每天有次數上限；「以錢包自行送出」要少量 ETH。")}</li>
          <li>{t("按「簽名並出金」，錢包會要你簽一份出金申請。接著 Gateway 核對後簽出出金憑證，再把交易送上鏈。")}</li>
          <li>{t("看「進度」，依序是：簽署出金申請、Gateway 簽出出金憑證、送出出金交易、Gateway 同步。完成後餘額會更新。")}</li>
        </Steps>

        <Note tone="warn" title={t("注意")}>
          <ul className="list-disc space-y-1 pl-5">
            <li>{t("如果頁面列出「尚未送出的出金憑證」，可以按「以錢包送出這張憑證」自行送出。逾期沒用掉的憑證，Gateway 會在鏈上確認後把金額退回可用餘額。")}</li>
            <li>{t("免費代送沒有完成時，出金憑證在期限內仍可改為自行送出。")}</li>
            <li>{t("Vault 暫停出入金時，出金暫時不能進行；Exit 不受影響。")}</li>
            <li>{t("Gateway 停機或不理你時，拿不到新的出金憑證，請改用「Gateway 停擺時取回資金」。")}</li>
          </ul>
        </Note>
      </DocSection>

      <DocSection id="dispute" title={t("爭議")}>
        <p>{t("如果你認為某筆結算收費不對，可以對那一筆開爭議，請仲裁者（目前由合約的管理者擔任）判斷。結算上鏈後 72 小時內才能開，而且要先付一筆保證金。")}</p>

        <Sub>{t("誰、什麼時候可以開")}</Sub>
        <ul className="list-disc space-y-1.5 pl-5">
          <li>{t("只有付款的使用者本人（同一個錢包）可以開。")}</li>
          <li>{t("那張憑證必須已經在鏈上結算；結算上鏈後 72 小時內可以開。")}</li>
          <li>{t("每張憑證只能開一次。")}</li>
        </ul>

        <Sub>{t("保證金")}</Sub>
        <p>{t("保證金是 0.1 USDC 與爭議金額 10% 兩者取較大的。例如爭議 5 USDC，保證金是 0.5 USDC；爭議 0.5 USDC，保證金是 0.1 USDC。保證金從你的錢包付，不是從 Vault 餘額扣。")}</p>

        <Sub>{t("開爭議的步驟")}</Sub>
        <Steps>
          <li>{t("在左側選單按「支付憑證」，選「我付出的」，點開那一筆憑證。")}</li>
          <li>{t("在「憑證明細」的「鏈上結算與爭議」看「爭議窗口」的截止時間與全額爭議保證金。")}</li>
          <li>{t("按「對這筆結算提出爭議」。（也可以從「支付爭議」頁右上角的「從支付憑證提出爭議」進入。）")}</li>
          <li>{t("選「理由」：「收費超過實際用量」或「已結算但未交付」。")}</li>
          <li>{t("填「爭議金額」，不能超過「可爭議上限」，下方會顯示保證金。")}</li>
          <li>{t("在「說明與證據」寫下原因與你的紀錄。只有它的雜湊（指紋）會上鏈，原文請自己保存，仲裁時要拿出來。")}</li>
          <li>{t("按「支付保證金並開啟爭議」。錢包會先授權恰好保證金的 USDC，再送出爭議，需要少量 ETH。")}</li>
        </Steps>

        <Sub>{t("開了之後會怎樣")}</Sub>
        <ul className="list-disc space-y-1.5 pl-5">
          <li>{t("供應商帳戶上，被爭議的金額會先保留起來，不能出金。")}</li>
          <li>{t("進入證據期（目前測試網是 1 天）。供應商可以提交回應證據，你也可以補充證據。")}</li>
          <li>{t("供應商在證據期內沒有回應：任何人都可以觸發全額退款，保證金退還給你。")}</li>
          <li>{t("供應商有回應：由仲裁者裁決，可能是全額退款、部分退款、退款並罰沒供應商的質押，或不退款。不退款時，保證金歸供應商。")}</li>
          <li>{t("仲裁期限（證據期後 7 天）內都沒有裁決：任何人都可以觸發逾時結案，不退款，保證金退還給你。")}</li>
          <li>{t("退款先從供應商的可用餘額付；不夠再由供應商的質押補；仍然不夠的部分會顯示為「未能支付」。")}</li>
        </ul>
        <p>{t("到左側選單的「支付爭議」可以看進度：「我提出的」是你開的，「針對我的」是別人對你（作為供應商）開的。")}</p>

        <Note tone="warn" title={t("注意")}>
          <ul className="list-disc space-y-1 pl-5">
            <li>{t("系統看得到簽名與用量回報，但看不到服務實際回傳了什麼，也沒辦法客觀判斷品質。結果取決於雙方提交的證據與仲裁者的判斷；仲裁者是需要信任的角色，目前是合約的管理者。")}</li>
            <li>{t("裁決不退款時，保證金就拿不回來。開爭議前先確認你有證據。")}</li>
            <li>{t("超過 72 小時的窗口就不能再開。")}</li>
          </ul>
        </Note>
      </DocSection>

      <DocSection id="exit" title={t("Gateway 停擺時取回資金")}>
        <p>{t("Exit（鏈上退出）讓你不靠 Gateway，直接向合約領回 Vault 裡的餘額。平常用「出金」就好；只有在 Gateway 停機、不回應或不配合時才需要它。")}</p>

        <Sub>{t("什麼時候用")}</Sub>
        <ul className="list-disc space-y-1.5 pl-5">
          <li>{t("出金拿不到出金憑證，因為 Gateway 不能用。")}</li>
          <li>{t("頁面顯示「Gateway 停機中：只開放不需要 Gateway 的鏈上操作」。這時 Exit 仍可使用，它直接讀區塊鏈。")}</li>
        </ul>

        <Sub>{t("步驟")}</Sub>
        <Steps>
          <li>{t("在左側選單的「資金」群組按「鏈上退出」。")}</li>
          <li>{t("在「目前狀態」看「Vault 可用餘額（鏈上）」。")}</li>
          <li>{t("輸入「退出金額」，按「發起 Exit」，在錢包送出交易（要少量 ETH）。")}</li>
          <li>{t("狀態會變成「挑戰期中」，頁面顯示「還需」多久與「可領取」的時間。")}</li>
          <li>{t("時間到了，狀態變成「可以領取」，按「領取」，在錢包送出交易（要少量 ETH）。頁面會先顯示預計領回多少。")}</li>
          <li>{t("中途想放棄，按「取消 Exit」。")}</li>
        </Steps>

        <Sub>{t("要等多久")}</Sub>
        <p>{t("測試網大約 13 小時：憑證最長的有效期 1 小時，加上 12 小時的挑戰期。這段時間讓你已經簽出去的憑證有機會先結算完。實際的可領取時間以頁面顯示為準。")}</p>

        <Sub>{t("等待期間的限制")}</Sub>
        <ul className="list-disc space-y-1.5 pl-5">
          <li>{t("Exit 進行中，暫停簽發新憑證與出金。總覽會提示「有進行中的 Exit，暫停簽發與出金。」")}</li>
          <li>{t("領回的金額是「申報金額」與「當時可用餘額扣掉被挑戰的金額」兩者中較小的。")}</li>
          <li>{t("被挑戰的金額（仍可能被結算的圈存）會保留在 Vault，結算或過期後可以再出金或再 Exit。")}</li>
          <li>{t("如果你是被爭議的供應商，爭議保留的金額不能領。")}</li>
        </ul>

        <Note tone="warn" title={t("注意")}>
          <ul className="list-disc space-y-1 pl-5">
            <li>{t("發起與領取的 gas 都要自己付，所以要先備好一點 ETH。")}</li>
            <li>{t("Exit 是最後的退路，不是日常出金：要等十幾個小時，期間不能簽發新憑證。")}</li>
          </ul>
        </Note>
      </DocSection>

      <DocSection id="faq" title={t("常見問題")}>
        <div className="space-y-5">
          <div>
            <p className="font-semibold text-ink">{t("登入是不是就授權別人動用我的錢？")}</p>
            <p>{t("不是。登入只用來取得錢包地址，之後每一筆操作都由你逐次簽名。登入代理服務也只是簽一則文字訊息。")}</p>
          </div>
          <div>
            <p className="font-semibold text-ink">{t("入金成功了，餘額為什麼沒有增加？")}</p>
            <p>{t("鏈上交易成功後，Gateway 要等區塊達到 safe 才入帳，通常幾分鐘，最慢可能半小時左右。看「入金」頁的進度，或到「鏈上活動」查看。")}</p>
          </div>
          <div>
            <p className="font-semibold text-ink">{t("錢包簽名時看到一長串數字，是什麼意思？")}</p>
            <p>{t("錢包顯示的是原始整數，1000000 等於 1 USDC。")}</p>
          </div>
          <div>
            <p className="font-semibold text-ink">{t("Email 嵌入式錢包有什麼限制？")}</p>
            <p>{t("要自己付 gas 的操作還是要有 ETH；核准 Claude 的付款要先註冊二次確認；不能簽支出委託與政策。想用這些功能，請改用外部錢包。")}</p>
          </div>
          <div>
            <p className="font-semibold text-ink">{t("可以用智慧合約錢包嗎？")}</p>
            <p>{t("目前不行，只支援一般錢包（EOA）。")}</p>
          </div>
          <div>
            <p className="font-semibold text-ink">{t("看到「帳本與鏈上有差額」怎麼辦？")}</p>
            <p>{t("這個帳戶的簽發與出金已暫停，請不要依目前的數字操作資金。")}</p>
          </div>
          <div>
            <p className="font-semibold text-ink">{t("我想當供應商、收款？")}</p>
            <p>
              {tn(
                "請看{0}。",
                <Go key="provider" href="/docs/provider">{t("成為供應商")}</Go>
              )}
            </p>
          </div>
        </div>
      </DocSection>
    </DocsLayout>
  )
}
