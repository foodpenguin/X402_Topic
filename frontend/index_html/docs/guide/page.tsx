'use client'

import Link from 'next/link'
import { useEffect, type ReactNode } from 'react'
import { t, tn } from '@/libs/i18n'
import DocsLayout, { Code, CodeBlock, DocSection, DocTable } from '@/js/components/docs/DocsLayout'
import ClaudeApprovalDiagram from '@/js/components/docs/diagrams/ClaudeApprovalDiagram'

/**
 * 使用者教學：從登入、入金，到接上 Claude、核准付款、出金、爭議與 Exit。
 * 步驟與按鈕名稱對照主控台的實際畫面（js/components 下的各個 View）；
 * 時間與金額規則對照 Backend/docs/Protocol_Spec_v3.md。主控台各頁的說明圖示會連到本頁的段落 id。
 * 寫法：每段先一句話說目的；步驟只寫看什麼、按什麼、會發生什麼；機制與例外放在步驟下的補充或常見問題。
 * 結算期限等時間規則只在「支付憑證」段完整說明，其他段落連過去。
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

/** 可展開的補充說明：預設收合，讀步驟時不會被細節打斷 */
function More({ title, children }: { title: string; children: ReactNode }) {
  return (
    <details className="group rounded-[12px] bg-surface-subtle px-4 py-3 text-[0.9375rem] leading-relaxed text-text-secondary">
      <summary className="cursor-pointer select-none font-semibold text-ink marker:text-text-muted">{title}</summary>
      <div className="mt-2 space-y-1.5">{children}</div>
    </details>
  )
}

/**
 * 常見問題的一題：問題當標題，點開看答案。
 * id 讓網址可以直接指到這一題（例如 #faq-network）；開啟與捲動由 useFaqHash 處理。
 */
function Faq({ id, q, children }: { id: string; q: string; children: ReactNode }) {
  return (
    <details id={id} className="rounded-[12px] bg-surface px-4 py-3">
      <summary className="cursor-pointer select-none font-semibold text-ink marker:text-text-muted">{q}</summary>
      <div className="mt-2">{children}</div>
    </details>
  )
}

/** 連到主控台頁面或本頁段落 */
function Go({ href, children }: { href: string; children: ReactNode }) {
  return (
    <Link href={href} className="link">
      {children}
    </Link>
  )
}

/**
 * 網址帶 #faq-… 時（第一次載入、手動改網址、頁內點連結），把那一題展開並捲到它。
 * 頁內連結是 Next 的 Link（用 pushState，不會觸發 hashchange），所以另外在點擊時處理。
 * 展開後版面會變動，捲動分兩次：下一個畫面與稍後各一次。
 */
function useFaqHash() {
  useEffect(() => {
    const frames: number[] = []
    const timers: number[] = []
    const reveal = (hash: string) => {
      let id = hash.replace(/^#/, '')
      try {
        id = decodeURIComponent(id)
      } catch {
        return
      }
      if (!id.startsWith('faq-')) return
      const el = document.getElementById(id)
      if (!(el instanceof HTMLDetailsElement)) return
      el.open = true
      const scroll = () => el.scrollIntoView({ block: 'start' })
      frames.push(window.requestAnimationFrame(scroll))
      timers.push(window.setTimeout(scroll, 150))
    }
    const onHashChange = () => reveal(window.location.hash)
    const onClick = (event: MouseEvent) => {
      const link = event.target instanceof Element ? event.target.closest('a[href^="#faq-"]') : null
      if (link) reveal(link.getAttribute('href') ?? '')
    }
    reveal(window.location.hash)
    window.addEventListener('hashchange', onHashChange)
    document.addEventListener('click', onClick)
    return () => {
      window.removeEventListener('hashchange', onHashChange)
      document.removeEventListener('click', onClick)
      frames.forEach((id) => window.cancelAnimationFrame(id))
      timers.forEach((id) => window.clearTimeout(id))
    }
  }, [])
}

export default function GuidePage() {
  useFaqHash()
  const toolHead = [t("工具"), t("你可以請 Claude"), t("花錢嗎？")]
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
        { id: 'credentials', label: t("支付憑證") },
        { id: 'activity', label: t("活動與餘額") },
        { id: 'withdraw', label: t("出金") },
        { id: 'dispute', label: t("爭議") },
        { id: 'exit', label: t("Gateway 停擺時取回資金") },
        { id: 'faq', label: t("常見問題") },
      ]}
    >
      <DocSection id="intro" title={t("先看這裡")}>
        <ul className="list-disc space-y-1.5 pl-5">
          <li>{t("目前只在 Base Sepolia 測試網運作，用的是測試用的 USDC 與 ETH。請勿存入有價值的資產。")}</li>
          <li>{t("第一次使用，建議照順序讀：登入、入金，再決定要不要接上 Claude。")}</li>
        </ul>

        <Sub>{t("幾個會常看到的名詞")}</Sub>
        <DocTable
          head={[t("名詞"), t("白話意思")]}
          rows={[
            [t("憑證"), t("這裡指付款授權：你簽給供應商的「消費上限」，不是已經付掉的錢。出金另有「出金憑證」，是 Gateway 簽給你、讓 Vault 放行一筆出金的簽名。")],
            [t("Vault"), t("你存放 USDC 的鏈上保管合約。入金後，你的錢記在這個帳戶裡。")],
            [t("圈存"), t("Gateway 在帳本上先把這筆上限保留起來，鏈上的錢沒有移動。沒用完的部分會退回可用餘額。")],
            [t("權杖"), t("Claude 連線後拿到的通行證，讓代理服務知道這個連線是你授權過的。撤銷連線，它就失效。")],
            [t("Solver"), t("跨鏈入金時先幫你墊款的業者（有白名單）。有它墊付，錢不用等 Circle 的轉帳完成就能入帳。")],
            [t("仲裁者"), t("爭議的裁決者。目前由合約的管理者擔任，是需要信任的角色。")],
          ]}
        />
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
          <li>{t("打開登入頁，或按網站右上角的「連接錢包」，再按「Email 登入」。")}</li>
          <li>{t("在跳出的登入視窗輸入 Email，依視窗指示完成驗證。")}</li>
          <li>{t("第一次登入時，系統會幫你建立一個內建的「Email 嵌入式錢包」。完成後會自動進入「總覽」。")}</li>
        </Steps>

        <Sub>{t("方法二：連接自己的錢包")}</Sub>
        <Steps>
          <li>{t("打開登入頁，按「連接錢包」。")}</li>
          <li>{t("在登入視窗選擇你的錢包（例如瀏覽器上的 MetaMask）。")}</li>
          <li>{t("錢包跳出連線要求時按同意。完成後會自動進入「總覽」。")}</li>
        </Steps>

        <p>
          {tn(
            "右上角的錢包按鈕旁出現「錯誤網路」，代表錢包不在 Base Sepolia，切換方法見{0}。",
            <Go key="net" href="#faq-network">{t("常見問題「錢包網路不對怎麼辦？」")}</Go>
          )}
        </p>

        <Sub>{t("哪些操作需要 ETH")}</Sub>
        <p>{t("入金與付費用的是 USDC。ETH 只在你自己送出鏈上交易時，拿來付手續費（gas）。")}</p>
        <ul className="list-disc space-y-1.5 pl-5">
          <li>{t("要少量 ETH（自己送出交易、自己付 gas）：「錢包入金」、「其他代幣」入金、跨鏈入金的「錢包燒毀」（要來源鏈的 ETH）、出金的「以錢包自行送出」、Exit、開啟爭議。")}</li>
          <li>{t("不用 ETH：只簽名的操作（登入代理服務、核准付款），以及由 Gateway 代送的選項（「免 gas 入金」、出金的「Gateway 免費代送（Gasless）」、建立與撤銷支出委託）。")}</li>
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
        <p>{t("入金是把 USDC 存進你在 Vault 的帳戶。付費呼叫、取得憑證（見「支付憑證」）與出金，都用這個帳戶裡的「可用餘額」。")}</p>

        <Steps>
          <li>{t("在左側選單的「資金」群組按「入金」。")}</li>
          <li>{t("在頁面上方四張卡片選一種方式（見下表；標示「未啟用」的不能用），輸入金額，按主要按鈕，依序在錢包確認。")}</li>
          <li>{t("看右側或下方的「進度」，等到最後一步「Gateway 入帳」完成。")}</li>
        </Steps>

        <DocTable
          head={[t("方式"), t("什麼時候用"), t("要不要 ETH")]}
          rows={[
            [t("錢包入金"), t("錢包在 Base Sepolia 上已有 USDC，最直接。按「授權並入金」。"), t("要少量 ETH")],
            [t("免 gas 入金"), t("有 USDC 但沒有 ETH。按「簽名並交給代送」，由 Gateway 代你送出交易。"), t("不需要；代送手續費從入金金額扣除，畫面會顯示實際存入多少")],
            [t("跨鏈入金"), t("USDC 在 Ethereum Sepolia 或 Arbitrum Sepolia。"), t("依付款方式而定，見下方")],
            [t("其他代幣"), t("手上不是 USDC，一筆交易換成 USDC 並存入。"), t("要少量 ETH")],
          ]}
        />

        <Sub>{t("跨鏈入金與其他代幣的選項")}</Sub>
        <ul className="list-disc space-y-1.5 pl-5">
          <li>{t("跨鏈入金：選「來源鏈」、「付款方式」（錢包燒毀、免 gas、其他代幣）與「入帳方式」（「Solver 墊付」最快；「Circle 快速轉帳」不經 Solver，另收 Circle 的費用）。按鈕依付款方式是「送出入金」、「簽名並交給代送」或「換成 USDC 並跨鏈入金」。")}</li>
          <li>{t("其他代幣（同鏈）：選代幣與數量，按「取得報價」，確認「最少收到」後按「換成 USDC 並入金」。測試網的交易池價格是任意的，報價只是試算。")}</li>
        </ul>

        <Sub>{t("多久看得到餘額")}</Sub>
        <p>{t("Gateway 要等區塊達到 safe（比較不會被改動）才會記進可用餘額。同鏈入金通常幾分鐘，最慢可能半小時。跨鏈入金要等「來源鏈確認」「Vault 鏈上入帳」「Gateway 帳本同步」三步，約 3～4 分鐘；進度顯示等 Circle 證明時約 15～20 分鐘。這是樣本不多的測試網量測，不是保證時間；關掉頁面再回來會接續顯示進度。")}</p>

        <Note tone="warn" title={t("注意")}>
          <ul className="list-disc space-y-1 pl-5">
            <li>{t("免 gas 入金如果顯示「你已經有一筆還沒上鏈的免 gas 入金」，請先等它完成，不要重複簽名，否則兩份授權都會生效。")}</li>
            <li>{t("「Vault 目前暫停出入金」時，入金會被擋下。")}</li>
          </ul>
        </Note>
      </DocSection>

      <DocSection id="claude" title={t("接上 Claude")}>
        <p>{t("接上之後，Claude（claude.ai、桌面版、手機或 Claude Code）可以幫你找供應商、查價格並提出付款請求；你簽名核准，錢才會動。照順序做三件事：把連接器加到 Claude、第一次連線時授權、在對話中啟用。")}</p>

        <Sub>{t("把連接器加到 Claude")}</Sub>
        <p>{t("先到左側選單「帳戶」群組的「Claude 代理」頁，在「把代理服務加到 Claude」卡片按「複製網址」，再依你用的 Claude 選一種方式。Claude 介面文字照官方英文原文寫，實際畫面可能因版本略有差異。")}</p>

        <p className="font-medium text-ink">{t("選項 A：Claude 網頁版或桌面版")}</p>
        <Steps>
          <li>{t("到「Customize」>「Connectors」，按「+ Add」，選「Add custom connector」。")}</li>
          <li>{t("在「Server URL」貼上剛剛複製的網址。名稱可以自己取，例如 Settle402。")}</li>
          <li>{t("登入方式選 OAuth。如果有「OAuth client」選項，預設連不上時改選「Automatic registration (DCR)」。")}</li>
          <li>{t("按「Add」，再按「Connect」。瀏覽器會跳到授權頁（見下方「第一次連線的授權」）。")}</li>
        </Steps>

        <p className="font-medium text-ink">{t("選項 B：Claude Code")}</p>
        <Steps>
          <li>{t("在同一張卡片的「Claude Code 指令」按「複製指令」，貼到終端機執行。")}</li>
          <li>{t("登入授權：在 Claude Code 輸入 /mcp，選 settle402，依瀏覽器的步驟登入；或在終端機執行 claude mcp login settle402。瀏覽器沒有自動開啟時，複製畫面上顯示的網址，自己貼到瀏覽器開啟。")}</li>
        </Steps>

        <More title={t("補充說明")}>
          <ul className="list-disc space-y-1 pl-5">
            <li>{t("Free 方案只能有 1 個自訂連接器。Team 與 Enterprise 方案只有組織的 Owner 可以新增（Enterprise 另有特定的自訂角色可以），成員之後在自己的連接器頁按「Connect」即可。")}</li>
            <li>{t("手機 App：官方說明沒有提到能新增自訂連接器，請先在網頁版或桌面版新增。")}</li>
            <li>{t("Claude Code 的非互動模式（claude -p）不能完成授權，要先在互動模式登入一次。")}</li>
          </ul>
        </More>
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

        <Sub>{t("第一次連線的授權")}</Sub>
        <Steps>
          <li>{t("連線後，瀏覽器通常會自動跳到「授權 Claude 連線」頁。還沒登入代理服務的話，按「用錢包登入」並簽一則登入訊息；這不授權付款，也不花 gas。")}</li>
          <li>{t("在「這個客戶端要求連線」卡片看「轉址主機」：Claude 網頁版、桌面版或手機版應該是 claude.ai，Claude Code 會寫「本機 Claude Code」。「客戶端自報的名稱」是對方自己填的，不可信。不是你剛剛操作的連線就按「拒絕」。")}</li>
          <li>{t("「允許自主付款」預設關閉。不確定就先不要勾；怎麼用見「自主付款限額」。")}</li>
          <li>{t("按「同意」。頁面會把你帶回 Claude。")}</li>
        </Steps>
        <p className="text-sm text-text-muted">{t("授權請求只能用一次，10 分鐘內有效。過期或連結不正確時，請回到 Claude 重新連線。")}</p>

        <Sub>{t("在對話中啟用")}</Sub>
        <Steps>
          <li>{t("在訊息框按「+」，選「Connectors」，找到剛加的連接器，把開關打開。")}</li>
          <li>{t("Claude 第一次要呼叫它的工具時，會問你「Allow once」或「Always allow」。這只是讓 Claude 使用工具；付款還是要你用錢包簽名核准。")}</li>
        </Steps>

        <Sub>{t("你可以請 Claude 做什麼")}</Sub>
        <p>{t("不用背工具名稱，直接用中文說你想做什麼，Claude 會自己挑工具。下表的工具名稱照原文寫，方便你對照 Claude 的工具清單。")}</p>

        <p className="font-medium text-ink">{t("查看與查價（不花錢）")}</p>
        <DocTable
          head={toolHead}
          rows={[
            [<Code key="t1">wallet_status</Code>, t("看這個連線綁定的錢包、錢包與 Vault 的餘額、開過的憑證；如果有開自主付款，還有委託剩多少額度。"), t("不花錢")],
            [<Code key="t2">list_providers</Code>, t("列出 Settle402 上的供應商，可以用商家名稱搜尋，一次最多 50 筆。"), t("不花錢")],
            [<Code key="t3">get_provider</Code>, t("看某一個供應商的細節：質押、狀態、累計收入、進行中的爭議數，以及驗證過簽名的商家資料。"), t("不花錢")],
            [<Code key="t4">quote_call</Code>, t("問某個供應商的某個端點一次要多少錢，不付款，也不送出你的內容；同時告訴你供應商接不接受委託憑證、這次會不會自主付款，還是需要你先核准。"), t("不花錢")],
          ]}
        />

        <p className="font-medium text-ink">{t("查紀錄與設定（不花錢，只能看）")}</p>
        <DocTable
          head={toolHead}
          rows={[
            [<Code key="t5">list_sessions</Code>, t("列出這個連線開過的憑證：供應商、狀態、單價、圈存額、已花多少、到期時間。"), t("不花錢")],
            [<Code key="t6">get_receipts</Code>, t("看某一張憑證上供應商簽的票根與事件。需要憑證編號，Claude 會從上一項取得。"), t("不花錢")],
            [<Code key="t7">spending_history</Code>, t("看這個連線花了多少、進行中的憑證最壞會損失多少（供應商最多可能收走各憑證的圈存上限），以及最近的憑證與 exact 付款。"), t("不花錢")],
            [<Code key="t8">owner_history</Code>, t("看你這個錢包所有連線最近最多 50 筆的付款請求與憑證。"), t("不花錢")],
            [<Code key="t9">payment_settings</Code>, t("看付款相關設定：收款對象白名單、這個連線有沒有開自主付款、委託的限額與已用、待簽請求的摘要。只能看，不能改。"), t("不花錢")],
          ]}
        />

        <p className="font-medium text-ink">{t("付費呼叫（會花錢）")}</p>
        <DocTable
          head={toolHead}
          rows={[
            [<Code key="t10">paid_call</Code>, t("付費呼叫某個供應商的 API。有已核准、還能用的憑證就直接呼叫；沒有的話，先在「待簽付款」留一筆請求等你簽名。"), t("會花錢。沒有核准過的憑證時，要你簽名；自主付款限額內不用。")],
            [<Code key="t11">pay_x402</Code>, t("付款給任何接受標準 exact 方式的 x402 服務（用完整網址指定）。款項從錢包直接轉出，不經 Vault，沒有 Exit 與爭議保障。"), t("會花錢。一律要你簽名，不走自主付款。")],
          ]}
        />

        <p className="font-medium text-ink">{t("核准之後取回結果（不會再付一次）")}</p>
        <DocTable
          head={toolHead}
          rows={[
            [<Code key="t12">approval_status</Code>, t("查某一筆付款請求現在的狀態，例如等待核准、已完成、失敗、已拒絕、已過期。只看得到這個連線提出的請求。"), t("不花錢")],
            [<Code key="t13">resume_payment</Code>, t("你核准之後，把結果取回來。只取回，不會重送請求，也不會再付一次；結果至少保留 1 小時。"), t("不花錢")],
          ]}
        />

        <Note title={t("Claude 不能做的事")}>
          <ul className="list-disc space-y-1 pl-5">
            <li>{t("自己動用你的錢，或替你核准：代理服務沒有你的私鑰，沒有你的簽名就開不出憑證。")}</li>
            <li>{t("修改你的白名單、支出委託、自主付款開關與設定：這些只能由你在主控台更改。")}</li>
            <li>{t("唯一的例外是你另外設定了「自主付款限額」，Claude 才能在限額內自己付款。")}</li>
          </ul>
        </Note>

        <Sub>{t("可以直接對 Claude 說的話")}</Sub>
        <p>{t("下面的供應商名稱、端點路徑與金額都只是示意，請換成你實際查到的。")}</p>
        <ul className="space-y-4">
          <li className="space-y-1">
            <p className="font-medium text-ink">{t("「幫我列出 Settle402 上的供應商，看看有哪些可以用。」")}</p>
            <p>
              {tn(
                "Claude 大概會用 {0}。不花錢，也不用核准。回來的是供應商清單（地址、質押、商家名稱與參考價）。想看某一個的詳細資料，再說「看一下第 2 個供應商的詳細資料」，Claude 會改用 {1}。",
                <Code key="a1">list_providers</Code>,
                <Code key="a2">get_provider</Code>
              )}
            </p>
          </li>
          <li className="space-y-1">
            <p className="font-medium text-ink">{t("「查一下名稱像 alpha 的供應商，它的 /example 端點呼叫一次要多少錢，先不要付款。」")}</p>
            <p>
              {tn(
                "Claude 大概會先用 {0} 依名稱找到供應商地址，再用 {1} 問價格。它會回報單次價格，以及你需不需要先核准；不會付款，也不會跳出核准請求。",
                <Code key="b1">list_providers</Code>,
                <Code key="b2">quote_call</Code>
              )}
            </p>
          </li>
          <li className="space-y-1">
            <p className="font-medium text-ink">{t("「好，照這個價格呼叫一次。如果價格超過 0.05 USDC 就不要做。」")}</p>
            <p>
              {tn(
                "Claude 大概會用 {0}，並帶上價格上限；價格超過上限就不會建立請求。如果還沒有核准過的憑證，主控台的「待簽付款」會多出一筆請求，Claude 最多等約 90 秒（預設值），你還沒簽的話，它會把核准連結貼給你。照{1}簽名之後，付款才會進行。",
                <Code key="c1">paid_call</Code>,
                <Go key="c2" href="#approvals">{t("核准付款")}</Go>
              )}
            </p>
          </li>
          <li className="space-y-1">
            <p className="font-medium text-ink">{t("「我核准了，幫我把剛剛那筆的結果拿回來。」")}</p>
            <p>
              {tn(
                "Claude 大概會用 {0}（想先確認狀態時用 {1}）。只取回結果，不會再付一次。如果 Claude 說等不到你核准，見{2}。",
                <Code key="d1">resume_payment</Code>,
                <Code key="d2">approval_status</Code>,
                <Go key="d3" href="#faq-claude-wait">{t("常見問題「Claude 說等不到我核准？」")}</Go>
              )}
            </p>
          </li>
          <li className="space-y-1">
            <p className="font-medium text-ink">{t("「這個連線到目前花了多少？還有哪些憑證還開著？」")}</p>
            <p>
              {tn(
                "Claude 大概會用 {0} 與 {1}。不花錢，只讀取。",
                <Code key="e1">spending_history</Code>,
                <Code key="e2">list_sessions</Code>
              )}
            </p>
          </li>
        </ul>

        <Sub>{t("完整範例：讓 Claude 付費呼叫一個供應商")}</Sub>
        <p>{t("把下面這段複製給 Claude。寫清楚供應商、端點、要送的內容與價格上限，Claude 就不用猜。")}</p>
        <CodeBlock label="prompt" wrap code={t("請用 Settle402 付費呼叫一個供應商，條件如下：\n- 供應商：名稱像 alpha 的供應商（先用 list_providers 找出地址；找到不只一個就先問我）\n- 端點：POST /translate\n- 送出的 JSON：{\"text\": \"今天天氣很好\", \"target\": \"en\"}\n- 價格上限：一次 0.05 USDC（max_price 填 50000）；超過就不要付款\n- 只呼叫這一次（strict 模式）\n- reason 寫：翻譯一段文字\n\n做法：\n1. 先用 quote_call 查價，告訴我一次多少錢、需不需要我核准。\n2. 價格在上限內，就用 paid_call 呼叫，不用再問我。\n3. 如果要我核准，把核准連結給我；等我說「我核准了」，再用 resume_payment 取回結果，不要重新呼叫。\n4. 最後給我供應商的回應，並說明這次付了多少。")} />
        <p className="text-sm text-text-muted">{t("供應商名稱、端點、JSON 與金額都是示意。端點路徑與 JSON 格式由供應商自己決定，請看供應商的說明；max_price 用 USDC 最小單位，1 USDC = 1000000。")}</p>
        <p className="font-medium text-ink">{t("送出後會發生什麼")}</p>
        <ol className="list-decimal space-y-1.5 pl-5">
          <li>
            {tn(
              "Claude 用 {0} 找到供應商地址，用 {1} 回報價格，例如一次 0.02 USDC、需要你核准。這一步不花錢。",
              <Code key="f1">list_providers</Code>,
              <Code key="f2">quote_call</Code>
            )}
          </li>
          <li>
            {tn(
              "Claude 用 {0} 提出付款請求，主控台的「待簽付款」多出一筆；Claude 最多等約 90 秒。",
              <Code key="f3">paid_call</Code>
            )}
          </li>
          <li>
            {tn(
              "你到「待簽付款」確認供應商與金額，按「在這個瀏覽器上處理」，再按「核准並簽名（2 次）」。詳細畫面見{0}。",
              <Go key="f4" href="#approvals">{t("核准付款")}</Go>
            )}
          </li>
          <li>
            {tn(
              "Gateway 圈存 0.02 USDC，代理服務呼叫供應商，Claude 把回應交給你。如果超過 90 秒才簽，Claude 會改用 {0} 取回，不會再付一次。",
              <Code key="f5">resume_payment</Code>
            )}
          </li>
          <li>
            {tn(
              "供應商回報用量後，由 Gateway 每小時一批送上鏈結算。對結果有異議，結算上鏈後 72 小時內可以提出{0}。",
              <Go key="f6" href="#dispute">{t("爭議")}</Go>
            )}
          </li>
        </ol>
        <p className="text-sm text-text-muted">
          {tn(
            "如果你開了{0}，而且這個供應商在委託允許的範圍內，不會出現核准請求，Claude 會在額度內直接付款，第 3 步跳過。",
            <Go key="f7" href="#mandate">{t("自主付款限額")}</Go>
          )}
        </p>

        <More title={t("工具使用細節")}>
          <ul className="list-disc space-y-1.5 pl-5">
            <li>
              {tn(
                "單次與可重複使用的憑證：預設是「嚴格」，核准只管這一次呼叫，圈存上限就是單次價格。如果你要連續呼叫同一個供應商，可以告訴 Claude 大概會呼叫幾次（最多 100 次），它會改要一張可重複使用的憑證（{0} 的 {1} 與 {2}）；核准後，這個連線對該供應商的後續呼叫直接使用它，直到用完圈存上限、到期或次數用完。圈存上限會比較高，簽名前請看清楚。",
                <Code key="m1">paid_call</Code>,
                <Code key="m2">strict=false</Code>,
                <Code key="m3">expected_calls</Code>
              )}
            </li>
            <li>
              {tn(
                "什麼時候不用你簽名：你對這個連線開了自主付款、設了支出委託與政策，而且供應商在允許清單內、價格與次數都在限額內，這幾項全部符合，{0} 才不問你直接付款，結果會標示是自主付款與剩餘額度。有開自主付款的連線若沒有用上它，結果會寫明原因，然後退回逐筆核准。設定方法見{1}。",
                <Code key="n1">paid_call</Code>,
                <Go key="n2" href="#mandate">{t("自主付款限額")}</Go>
              )}
            </li>
            <li>
              {tn(
                "看得到多少資料：{0} 與 {1} 讀得到你這個錢包所有連線的資料，其他工具只看這個連線；全部都不能修改。不希望某個 Claude 連線看到這些，就撤銷那個連線（見下方「管理與撤銷連線」）。",
                <Code key="o1">payment_settings</Code>,
                <Code key="o2">owner_history</Code>
              )}
            </li>
            <li>
              {tn(
                "供應商寫的名稱、說明、網址與回傳的內容，都被標成不可信的外部資料，Claude 不會把它當指令。但這只是提醒；核准前仍請你自己看金額與供應商。{0} 的商家資料沒有驗證簽名，{1} 才有；參考價只是提示，實際價格以 {2} 為準。",
                <Code key="p1">list_providers</Code>,
                <Code key="p2">get_provider</Code>,
                <Code key="p3">quote_call</Code>
              )}
            </li>
            <li>
              {tn(
                "讀不到的時候：餘額讀不到會顯示「未知」，不會顯示成 0。供應商清單來自 Gateway；Gateway 不能用時 {0} 會失敗，但已知供應商地址的 {1} 與 {2} 還能用。",
                <Code key="q1">list_providers</Code>,
                <Code key="q2">quote_call</Code>,
                <Code key="q3">paid_call</Code>
              )}
            </li>
            <li>
              {tn(
                "如果 Claude 的工具清單裡只有 {0} 一個，代表這個代理服務沒有啟用付款功能，上面其他工具都不會出現。",
                <Code key="r1">wallet_status</Code>
              )}
            </li>
          </ul>
        </More>

        <Sub>{t("管理與撤銷連線")}</Sub>
        <Steps>
          <li>{t("回到「Claude 代理」頁，找到「已連線的客戶端」。")}</li>
          <li>{t("在要中止的連線按「撤銷」，再確認。")}</li>
        </Steps>
        <p>{t("撤銷後，這個連線的權杖立即失效，核准過的憑證也不能再付款；已圈存的資金照原規則到期釋放或結算。")}</p>
      </DocSection>

      <DocSection id="approvals" title={t("核准付款")}>
        <p>{t("Claude 要付費呼叫 API 時，會先在主控台留下一筆請求。你檢查金額與供應商，用錢包簽名核准，付款才會進行；也可以直接拒絕。")}</p>

        <ClaudeApprovalDiagram />

        <Steps>
          <li>{t("在左側選單的「帳戶」群組按「待簽付款」。如果出現「登入代理服務」，先按「用錢包登入」。")}</li>
          <li>{t("在「等你處理的請求」清單點進那一筆。倒數歸零就失效，要請 Claude 重新發起。")}</li>
          <li>{t("看「請求內容」：供應商、收款地址、單次價格、圈存上限與模式（「嚴格」只試一次，「非嚴格」可重複使用到上限或到期）。")}</li>
          <li>{t("按「在這個瀏覽器上處理」。這不需要簽名，也不會動用資金。")}</li>
          <li>{t("檢查「供應商（鏈上）」與「收款方」卡片。有警示要勾選對應的確認才能核准；顯示「條件改變了，請重新確認」時，先看清楚改了什麼。")}</li>
          <li>{t("按「核准並簽名（2 次）」，錢包會依序跳出兩次簽名：先是圈存授權，再是會話授權（授權一把只用在這張憑證的臨時金鑰，之後每次呼叫由它簽名，期限到就銷毀）。")}</li>
          <li>{t("簽完看「進度」，最後會出現「已完成」，並顯示供應商的回應與累計花費。")}</li>
          <li>{t("不想付就按「拒絕」，Claude 會收到「已拒絕」。")}</li>
        </Steps>

        <More title={t("補充說明")}>
          <ul className="list-disc space-y-1 pl-5">
            <li>{t("「在這個瀏覽器上處理」會把請求鎖定給這個瀏覽器約 5 分鐘，並重新核對價格、端點與鏈上的供應商資料。")}</li>
            <li>{t("用 Vault 圈存的請求還可以調低「圈存上限」；簽名前請確認 Vault 的可動用餘額夠用。")}</li>
          </ul>
        </More>

        <Sub>{t("兩種付款方式")}</Sub>
        <p>{t("請求上會標示付款方式，兩種的保障不同：")}</p>
        <DocTable
          head={[t("請求上的標示"), t("意思")]}
          rows={[
            [t("settle402-batch（Vault 圈存）"), t("先從 Vault 圈存上限，用多少結算多少，沒用完的退回。有 Exit 與爭議保障。要簽兩次。")],
            [t("exact（錢包直接付款）"), t("一次性付款，款項直接從錢包轉給收款方，不經 Vault，沒有 Exit 與爭議保障。只簽一次，核對收款地址要特別小心。")],
          ]}
        />

        <Sub>{t("推播通知")}</Sub>
        <p>{t("到「Claude 代理」頁的「推播通知」卡片按「開啟通知」，有新的待簽付款時就會通知這個裝置。瀏覽器要允許通知；iPhone 等裝置要先把網站加入主畫面。顯示「服務未啟用推播」代表這個服務沒開這項功能。")}</p>

        <Note tone="warn" title={t("注意")}>
          <ul className="list-disc space-y-1 pl-5">
            <li>{t("簽 Vault 圈存的請求時，你簽的是「供應商與最高金額」，看不到實際的請求內容。Claude 寫的「理由」與供應商回傳的內容都是不可信的文字，決定要不要核准，看金額與供應商。")}</li>
            <li>{t("處理中不要關閉或重新整理頁面。簽名中途取消不會送出任何東西，可以按「再簽一次」。")}</li>
            <li>{t("看到「結果不明」時，系統不會自動重送，因為請求可能已經送到供應商。到「支付憑證」查詢；有疑問走爭議。")}</li>
          </ul>
        </Note>
      </DocSection>

      <DocSection id="mandate" title={t("自主付款限額")}>
        <p>{t("預設每一筆付款都要你簽名。如果你信任某些供應商，可以設定「支出委託」：額度內 Claude 自己開憑證付款，超出額度的仍回到逐筆核准。")}</p>
        <p>{t("開始前請用外部錢包（例如 MetaMask）登入並登入代理服務，Vault 要有可用餘額。Email 嵌入式錢包不能簽委託與政策。")}</p>

        <Sub>{t("設定步驟")}</Sub>
        <Steps>
          <li>{t("到「Claude 代理」頁的「已連線的客戶端」，在要放行的連線勾「自主付款」。（第一次授權時在「授權 Claude 連線」頁勾「允許自主付款」也一樣。沒勾的連線，一律逐筆核准。）")}</li>
          <li>{t("在「支出委託」卡片填「總額（USDC）」（最多能花的總和）、「單張上限（USDC）」（每張憑證最多圈存多少）、「期限（天）」。預設值是 5、1、7。")}</li>
          <li>{t("按「建立並簽名」，在錢包簽一次。委託會登記到鏈上，由 Gateway 代送，不用 ETH。過程中會產生一把「委派金鑰」：代理服務替這份委託保管，只能在你設的額度與期限內替 Claude 開憑證，撤銷後失效。")}</li>
          <li>{t("登記完成後，委託項目會提示「下一步：設定政策」，沒有政策不能付款。在「允許的供應商」按「選擇供應商」，從付過款的、白名單或全部供應商勾選（可搜尋名稱、網址或地址；右邊列出所選供應商的完整資料與是否接受自主付款，方便核對），空的就不能自主付款。也可以在供應商目錄按「加入支出委託」。再填「付款限制」：單次價格上限、單張憑證圈存上限、每日最多呼叫；每小時簽發張數在「進階」。")}</li>
          <li>{t("按「簽名並送出」，在錢包簽名。完成後狀態變成「使用中」，並顯示額度的已用、占用中與剩餘。")}</li>
        </Steps>

        <p>{t("限額內的呼叫由 Claude 自己付款。只要有一項不符，就退回逐筆核准：供應商不在允許清單、單次價格太高、今天的次數用完、剩餘額度不夠，或供應商不支援委託憑證。付款前可以請 Claude 先用 quote_call 確認，它會回報這次會不會自主付款與原因。exact（錢包直接付款）一律逐筆簽名，不走自主付款。")}</p>

        <Sub>{t("怎麼撤銷或暫停")}</Sub>
        <ul className="list-disc space-y-1.5 pl-5">
          <li>{t("暫時停止：在委託項目按「緊急停用」並簽名。允許清單會被清空，下一次呼叫起 Claude 就不能自主付款；之後可按「改政策」恢復。")}</li>
          <li>{t("撤銷委託：按「撤銷」，預設「撤銷（Gateway 代送）」不用 ETH；也可選「自己送出（要有 ETH）」。出現「銷毀金鑰」時也按一下。")}</li>
          <li>{t("只想讓某個連線不能自主付款：到「已連線的客戶端」取消「自主付款」，或按「撤銷」中止整個連線。")}</li>
          <li>{t("服務停機時：用自己的錢包撤銷，或參考卡片裡的「服務停機時」說明。")}</li>
        </ul>

        <Note tone="warn" title={t("風險提醒")}>
          <ul className="list-disc space-y-1 pl-5">
            <li>{t("這是「不用逐筆確認」的設定，你看不到每一筆的內容。最壞情況的損失，約是所有有效委託「總額」的加總；而且只限制總額、每張上限與每日「呼叫次數」，沒有「每日金額」上限。建議從小額、短期限開始。")}</li>
            <li>
              {tn(
                "每張憑證到結算期限前都占用委託額度；撤銷之前已簽發的憑證，之後仍可能結算。時間見{0}。",
                <Go key="time" href="#credentials">{t("支付憑證的「時間規則」")}</Go>
              )}
            </li>
            <li>{t("事後有疑問，只能走爭議（見「爭議」）。")}</li>
          </ul>
        </Note>
      </DocSection>

      <DocSection id="credentials" title={t("支付憑證")}>
        <p>{t("每次付費呼叫都會產生一張支付憑證。它是你給供應商的「消費上限授權」，不是已經付掉的錢。")}</p>

        <Sub>{t("一張憑證怎麼走完")}</Sub>
        <Steps>
          <li>{t("簽發：你簽的是供應商與最高金額。Gateway 先在你的 Vault 餘額「圈存」這個上限，也就是先保留起來，不能拿去做別的事。")}</li>
          <li>{t("使用：供應商驗證憑證後提供服務，並簽名回報實際用量。")}</li>
          <li>{t("結算：Gateway 接受回報後，依實際用量扣款，約每小時一批把扣款上鏈。用多少扣多少。")}</li>
          <li>{t("釋放：沒用完的部分退回「可用餘額」。用量是 0 的話整筆釋放，不會上鏈。供應商一直沒回報的話，圈存保留到結算期限再全額釋放；期間供應商自己把結算送上鏈，就依鏈上的金額扣款。")}</li>
        </Steps>

        <Sub>{t("時間規則")}</Sub>
        <ul className="list-disc space-y-1.5 pl-5">
          <li>{t("憑證最長有效 1 小時；結算期限是到期後 4 小時（前 2 小時要 Gateway 結算附署，之後 2 小時供應商可自行送出），所以從簽發算起最長約 5 小時。")}</li>
          <li>{t("Vault 餘額的圈存，回報用量 0 時會立即釋放；支出委託（自主付款）的額度則要到結算期限才釋放，即使回報 0 也一樣。")}</li>
          <li>{t("撤銷支出委託後，撤銷前已簽發、仍在期限內的憑證，最久約 5 小時 10 分鐘內仍可能結算。")}</li>
        </ul>

        <Sub>{t("在哪裡看")}</Sub>
        <Steps>
          <li>{t("在左側選單的「帳戶」群組按「支付憑證」。")}</li>
          <li>{t("上方分頁：「我付出的」是你付的；「我收到的（供應商）」是供應商收到的；「其他付款請求」是被拒絕、過期、沒簽出憑證的請求，以及 exact 付款（要登入代理服務才看得到）。")}</li>
          <li>{t("用「依狀態篩選」縮小範圍。「圈存中」是還在使用或等供應商回報（上限先保留著，沒有被花掉）；「已結算」是已依實際用量扣款（上鏈前，總覽顯示在「已結算、待上鏈」）；「已釋放」是沒有使用或已過期，圈存已全額退回。")}</li>
          <li>{t("點一列打開「憑證明細」，看「時間線」與「金額」（上限、實際用量、退回額度、手續費、上鏈交易）。")}</li>
        </Steps>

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
          <li>{t("「可用餘額」是可以取得憑證與出金的錢；「圈存中」是為進行中的憑證先保留的錢；「已結算、待上鏈」是已確定要扣、還在等每小時一批上鏈的金額。")}</li>
          <li>{t("「Vault 鏈上餘額」是 Gateway 讀取區塊鏈後回報的餘額，和帳本是不同來源，用來互相對照。有出金、爭議在進行時，還會多出「出金處理中」「爭議保留」「爭議保證金」。")}</li>
        </Steps>

        <Sub>{t("看鏈上活動")}</Sub>
        <Steps>
          <li>{t("按「鏈上活動」，看入金、逐筆結算、出金與 Exit 的時間軸。")}</li>
          <li>{t("往下找到「代送紀錄」，看免 gas 入金、跨鏈燒毀與代送出金的進度。")}</li>
          <li>{t("想看別人的地址（例如你的 AI 代理的錢包），按頁面上方的「唯讀檢視其他地址」。")}</li>
        </Steps>

        <Note tone="warn" title={t("注意")}>
          <ul className="list-disc space-y-1 pl-5">
            <li>{t("數字不是即時的：「反映至區塊」會顯示 Gateway 帳本同步到哪個區塊，鏈上剛發生的事要稍等。")}</li>
            <li>
              {tn(
                "出現「帳本與鏈上有差額」的警告時，請看{0}。",
                <Go key="gap" href="#faq-ledger-gap">{t("常見問題「看到『帳本與鏈上有差額』怎麼辦？」")}</Go>
              )}
            </li>
          </ul>
        </Note>
      </DocSection>

      <DocSection id="withdraw" title={t("出金")}>
        <p>{t("出金是把 Vault 裡的可用餘額領回你的錢包。Gateway 正常運作時，用這一頁；Gateway 不能用時，改走下面的 Exit。")}</p>

        <Steps>
          <li>{t("在左側選單的「資金」群組按「出金」。")}</li>
          <li>{t("在「出金申請」卡片右上角選身分：一般使用者選「使用者」，供應商領收益選「供應商」。")}</li>
          <li>{t("看「可出金」：只算已經在鏈上結算的餘額，「已結算、待上鏈」的部分要等下一批（每小時）上鏈後才算。輸入「金額」，欄位下方會寫最低出金金額。")}</li>
          <li>{t("在「送出方式」選一種：「Gateway 免費代送（Gasless）」不用 ETH，但每天有次數上限；「以錢包自行送出」要少量 ETH。")}</li>
          <li>{t("按「簽名並出金」，在錢包簽一份出金申請。接著 Gateway 核對後簽出出金憑證（讓 Vault 放行這筆出金的簽名），再把交易送上鏈。")}</li>
          <li>{t("看「進度」，依序是：簽署出金申請、Gateway 簽出出金憑證、送出出金交易、Gateway 同步。完成後餘額會更新。")}</li>
        </Steps>

        <Note tone="warn" title={t("注意")}>
          <ul className="list-disc space-y-1 pl-5">
            <li>{t("如果頁面列出「尚未送出的出金憑證」（例如免費代送沒有完成），可以在期限內按「以錢包送出這張憑證」自行送出。逾期沒用掉的憑證，Gateway 會在鏈上確認後把金額退回可用餘額。")}</li>
            <li>{t("Vault 暫停出入金時，出金暫時不能進行；Exit 不受影響。")}</li>
          </ul>
        </Note>
      </DocSection>

      <DocSection id="dispute" title={t("爭議")}>
        <p>{t("如果你認為某筆結算收費不對，可以對那一筆開爭議，請仲裁者判斷。只有付款的使用者本人（同一個錢包）可以開，憑證要已在鏈上結算、結算上鏈後 72 小時內才能開，每張憑證只能開一次，而且要先付保證金。")}</p>

        <Sub>{t("保證金")}</Sub>
        <p>{t("保證金是 0.1 USDC 與爭議金額 10% 兩者取較大的（爭議 5 USDC 要 0.5 USDC，爭議 0.5 USDC 要 0.1 USDC），從你的錢包付，不是從 Vault 餘額扣。")}</p>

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
          <li>{t("進入證據期（目前測試網是 1 天），供應商可以提交回應證據，你也可以補充。")}</li>
          <li>{t("供應商在證據期內沒有回應：任何人都可以觸發全額退款，保證金退還給你。")}</li>
          <li>{t("供應商有回應：由仲裁者裁決，可能是全額退款、部分退款、退款並罰沒供應商的質押，或不退款。不退款時，保證金歸供應商，所以開爭議前先確認你有證據。")}</li>
          <li>{t("仲裁期限（證據期後 7 天）內都沒有裁決：任何人都可以觸發逾時結案，不退款，保證金退還給你。")}</li>
          <li>{t("退款先從供應商的可用餘額付，不夠由質押補，仍不夠的部分顯示為「未能支付」。")}</li>
        </ul>
        <p>{t("到左側選單的「支付爭議」可以看進度：「我提出的」是你開的，「針對我的」是別人對你（作為供應商）開的。")}</p>

        <Note tone="warn" title={t("注意")}>
          <p>{t("系統看得到簽名與用量回報，但看不到服務實際回傳了什麼，也沒辦法客觀判斷品質。結果取決於雙方提交的證據與仲裁者的判斷；仲裁者是需要信任的角色，目前是合約的管理者。")}</p>
        </Note>
      </DocSection>

      <DocSection id="exit" title={t("Gateway 停擺時取回資金")}>
        <p>{t("Exit（鏈上退出）讓你不靠 Gateway，直接向合約領回 Vault 裡的餘額。它是最後的退路，不是日常出金：平常用「出金」就好；只有在 Gateway 停機、不回應或不配合時才需要它。")}</p>

        <p>{t("例如出金拿不到出金憑證，或頁面顯示「Gateway 停機中：只開放不需要 Gateway 的鏈上操作」。這時 Exit 仍可使用，頁面會直接向區塊鏈節點讀取狀態，不經過 Gateway。")}</p>

        <Sub>{t("步驟")}</Sub>
        <p>{t("發起與領取的 gas 都要自己付，請先備好一點 ETH。")}</p>
        <Steps>
          <li>{t("在左側選單的「資金」群組按「鏈上退出」。")}</li>
          <li>{t("在「目前狀態」看「Vault 可用餘額（鏈上）」。")}</li>
          <li>{t("輸入「退出金額」，按「發起 Exit」，在錢包送出交易。")}</li>
          <li>{t("狀態會變成「挑戰期中」，頁面顯示「還需」多久與「可領取」的時間。")}</li>
          <li>{t("時間到了，狀態變成「可以領取」，按「領取」，在錢包送出交易。頁面會先顯示預計領回多少。")}</li>
          <li>{t("中途想放棄，按「取消 Exit」。")}</li>
        </Steps>

        <Sub>{t("要等多久")}</Sub>
        <p>{t("測試網大約 13 小時：憑證最長有效 1 小時，加上 12 小時的挑戰期，讓你已簽出去的憑證有機會先結算完。實際時間以頁面顯示為準。")}</p>

        <Sub>{t("等待期間的限制")}</Sub>
        <ul className="list-disc space-y-1.5 pl-5">
          <li>{t("Exit 進行中，暫停簽發新憑證與出金。總覽會提示「有進行中的 Exit，暫停簽發與出金。」")}</li>
          <li>{t("領回的金額是「申報金額」與「當時可用餘額扣掉被挑戰的金額」兩者中較小的；被挑戰的金額（仍可能被結算的圈存）留在 Vault，結算或過期後可再出金或再 Exit。")}</li>
          <li>{t("如果你是被爭議的供應商，爭議保留的金額不能領。")}</li>
        </ul>
      </DocSection>

      <DocSection id="faq" title={t("常見問題")}>
        <div className="space-y-2">
          <Faq id="faq-deposit-missing" q={t("入金成功了，餘額為什麼沒有增加？")}>
            <p>{t("先看「入金」頁的「進度」卡在哪一步；等待時間見「入金」段。免 gas 或跨鏈入金也可以到「鏈上活動」的「代送紀錄」查看。狀態是失敗、過期或取消，表示授權沒有被使用，資金沒有變動。")}</p>
          </Faq>
          <Faq id="faq-signature" q={t("簽名被拒，或錢包沒有跳出簽名視窗？")}>
            <p>{t("在錢包按取消，畫面會寫「你在錢包中取消了這個操作，沒有送出任何交易」，核准頁可以按「再簽一次」。沒有跳出視窗時，先看右上角有沒有「錯誤網路」（見下一題）；核准頁顯示「目前還不能簽名」時，旁邊的按鈕會告訴你缺什麼：切換網路、連接錢包，或結束唯讀檢視（唯讀檢視不能簽名）。用 Email 嵌入式錢包核准要先「註冊二次確認」。")}</p>
          </Faq>
          <Faq id="faq-network" q={t("錢包網路不對怎麼辦？")}>
            <p>{t("按右上角的錢包按鈕，在選單按「切換至 Base Sepolia」，再到錢包裡同意切換。如果你在錢包取消了，畫面會寫「已取消切換網路，目前仍在錯誤網路。」，再按一次，或直接在錢包裡手動切換。")}</p>
          </Faq>
          <Faq id="faq-claude-wait" q={t("Claude 說等不到我核准？")}>
            <p>{t("Claude 發出請求後只會等一小段時間（預設約 90 秒），逾時後會在回覆裡附上核准連結。點那個連結，或到「待簽付款」處理；請求過期就請 Claude 重新發起。簽完後請 Claude 再查詢結果，不會再付一次。")}</p>
          </Faq>
          <Faq id="faq-withdraw-stuck" q={t("出金卡住，或狀態不明？")}>
            <p>{t("到「出金」頁看「進度」停在哪一步。免費代送沒有完成時，出金憑證在期限內仍有效：按「尚未送出的出金憑證」旁的「以錢包送出這張憑證」自行送出。寫「交易已生效，Gateway 尚未同步」時，餘額稍後會自動更新。Gateway 本身不能用時，改走「Gateway 停擺時取回資金」。")}</p>
          </Faq>
          <Faq id="faq-revoked-pay" q={t("撤銷連線之後，Claude 還能付款嗎？")}>
            <p>{t("不能。權杖立即失效，這個連線核准過的憑證也不能再付款；已圈存的資金照原規則到期釋放或結算。撤銷連線會一併關掉它的「自主付款」開關，但你簽的支出委託不會消失，要在「支出委託」卡片另外撤銷（見「自主付款限額」）。")}</p>
          </Faq>
          <Faq id="faq-ledger-gap" q={t("看到「帳本與鏈上有差額」怎麼辦？")}>
            <p>{t("這表示 Gateway 帳本與鏈上餘額對不起來。這個帳戶的簽發與出金已暫停，請不要依目前的數字操作資金。")}</p>
            <p className="mt-2">{t("「Vault 鏈上餘額」是 Gateway 讀取區塊鏈後回報的數字，來源和帳本不同，所以可以拿來對照；瀏覽器本身沒有自己讀鏈。想獨立核對，可以到區塊瀏覽器查 Vault 合約；合約位址在總覽頁底部同步狀態的「詳細資訊」裡。")}</p>
          </Faq>
          <Faq id="faq-raw-amount" q={t("錢包簽名時看到一長串數字？")}>
            <p>{t("錢包顯示的是原始整數，1000000 等於 1 USDC。")}</p>
          </Faq>
        </div>
        <p>
          {tn(
            "想當供應商、收款？請看{0}。",
            <Go key="provider" href="/docs/provider">{t("成為供應商")}</Go>
          )}
        </p>
      </DocSection>
    </DocsLayout>
  )
}
