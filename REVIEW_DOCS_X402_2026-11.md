# 審查報告：文件與實作一致性、x402 標準相容性（2026-11）

- 基準：`origin/FP` 的 commit `3c34640d4a31d74303cdf95434be5f585620f15d`（`git log -1` 已確認），查閱日 2026-11-04。
- 範圍：(A) 文件與實作是否一致；(B) 與 x402 標準協議是否一致、能否互通。智能合約的安全性不在範圍內；看到的疑點只列在最後一節。
- 界線：沒有修改產品程式與既有文件，沒有修 bug。鏈上只做了兩類操作：對 Base Sepolia 的唯讀 `eth_call`／`eth_getCode`／`eth_getStorageAt`，以及對本機 anvil 的測試交易（anvil 預設測試帳號）；測試網與主網都沒有送交易。沒有讀取 `.env`，也沒有使用任何真實金鑰（repo 內沒有 `Backend/.env`）。驗證用的腳本放在 `review/2026-11-x402/`。
- 方法：拆成四個子審查（EIP-712 與 API、參數與狀態機、資料／對外宣稱／TODO、x402 標準）。主審重新核對了每一項列為高或中的發現，也重跑了關鍵的重現腳本與互通測試。子審查有兩處說「本環境沒有 forge」，這不正確：主審實際執行了 `forge test`，結果見 §4。
- 標示：
  - **確認**：以程式逐行核對，或實際執行重現過。
  - **可能**：推論，沒有重現。
  - 文件寫「已修復」「已驗證」不等於真的修了或驗了；歷史審查的結論都已重新核對。
- 證據格式：
  - 程式：`檔案:行號`，路徑相對 repo 根目錄。
  - 標準：下列縮寫加章節或行號。行號以該 commit 為準，完整網址是 `<縮寫網址>#L<行>`。

| 縮寫 | 網址（x402-foundation/x402 @ `58e667ff091cfb9138c24a06c8f1ddd5546fc438`，2026-11-03） |
|---|---|
| [CORE] | https://github.com/x402-foundation/x402/blob/58e667ff091cfb9138c24a06c8f1ddd5546fc438/specs/x402-specification-v2.md |
| [HTTP] | https://github.com/x402-foundation/x402/blob/58e667ff091cfb9138c24a06c8f1ddd5546fc438/specs/transports-v2/http.md |
| [BS] | https://github.com/x402-foundation/x402/blob/58e667ff091cfb9138c24a06c8f1ddd5546fc438/specs/schemes/batch-settlement/scheme_batch_settlement.md |
| [BS-EVM] | https://github.com/x402-foundation/x402/blob/58e667ff091cfb9138c24a06c8f1ddd5546fc438/specs/schemes/batch-settlement/scheme_batch_settlement_evm.md |
| [UPTO] | https://github.com/x402-foundation/x402/blob/58e667ff091cfb9138c24a06c8f1ddd5546fc438/specs/schemes/upto/scheme_upto.md |
| [BAZAAR] | https://github.com/x402-foundation/x402/blob/58e667ff091cfb9138c24a06c8f1ddd5546fc438/specs/extensions/bazaar.md |
| [CONTRIB] | https://github.com/x402-foundation/x402/blob/58e667ff091cfb9138c24a06c8f1ddd5546fc438/specs/CONTRIBUTING.md |

---

## 1. 摘要

### 1.1 最重要的 10 項發現

| # | 部分 | 嚴重度 | 標示 | 發現 |
|---|---|---|---|---|
| 1 | B | 不相容 | 確認 | 本專案的 `scheme: "batch-settlement"` 與官方在 2026-05-05 合併的 batch-settlement EVM 綁定同名、同 network（`eip155:*`），兩邊的內容完全不同。實測：官方 client 會選中本專案的 402，組付款時拋錯；本專案代理遇到官方 batch 服務時，回的是會誤導的 `VAULT_MISMATCH`。兩邊都沒有誤付，但無法互通。`X402_Interface_Design.md` §10「本專案即為 batch-settlement 的實作、架構已相容」已不成立。 |
| 2 | A | 高 | 確認 | Base Sepolia 上實際部署的 Vault、ExitManager、Dispute 是 FIX_PLAN 修正前的版本：bytecode 裡沒有 `releaseChallenges`、`finalizeExitWithRelease`、`isRelayConsentUsed`、`claimEquivocationCompensation` 等函式。規格 §3（挑戰釋放）、§6.4（雙簽補償）、§13.3（代送同意防重放）在現行測試網都不成立；官網與審查頁的「已在測試網驗證」沒有揭露這個版本落差，只有 TODO 裡有記錄。 |
| 3 | B | 不相容 | 確認 | Gateway 的 `/x402/settle` 回 `success:true`，`amount` 卻是圈存額度（maxCap），不是本次費用。官方 resource server 在三次請求中都收到「已結算 2 USDC」，而實際帳本只有 1 筆圈存、0 筆用量，鏈上也沒有任何交易。另外，原樣重送 settle 會得到 `duplicate_commitment`，與註解和 OpenAPI 宣稱的冪等不符。 |
| 4 | B | 不相容 | 確認 | 402 回應的 `accepts[].amount` 填的是「價格 × 10」的建議圈存額度。標準的 batch-settlement 規定它是「每次請求的最高價格」。後果是價格比較、支出上限與 Bazaar 都會高估 10 倍。 |
| 5 | B | 不相容 | 確認 | Gateway 自己組出的 `PaymentPayload.accepted` 缺少必填的 `maxTimeoutSeconds`，而且和 402 的 accepts 不是同一份。結果過不了官方的 zod schema，官方 server 也比對不上（`No matching payment requirements`）。 |
| 6 | A | 中 | 確認 | 白皮書的角色表寫管理者「不能做：暫停結算或 Exit」。但 owner 可以 UUPS 升級、改派 `ROLE_EXIT`、撤銷附署者，這些都能阻斷兩條路徑；`foundry/src/Vault.sol:29-34` 的註解自己也這樣寫。 |
| 7 | A | 中 | 可能 | `cctpRelayer` 與 `exitChallenger` 跟結算共用同一把送出者金鑰，卻不走 §17 的重送狀態機。其中一筆卡住時，可能拖住結算交易直到期限（依 D22 由供應商承擔損失），或讓挑戰錯過期限。規格 §17 沒有列出這兩個呼叫端。 |
| 8 | A | 中 | 確認 | `npm run openapi:check` 只比對「方法加路徑」，被放在 `npm test` 裡，容易被誤讀成 API 契約已經驗證。實際上 OpenAPI 的 `Amount` 不允許負數，但餘額出現差額時 API 會回傳負值；錯誤碼也沒有完整清單。 |
| 9 | A | 中 | 確認／可能 | EIP-712 的五個上鏈型別在合約、後端、SDK、前端之間全部一致（獨立重算 7 個 digest，確認）。但有兩個缺口：(a) `WithdrawRequest` 由 Vault 在鏈上驗證，卻沒有跨語言的固定向量（確認）；(b) `/auth/macaroon/prepare` 回傳的 `typedData` 缺 `EIP712Domain`，OpenAPI 卻說可以直接交給錢包的 `eth_signTypedData_v4`（可能）。 |
| 10 | A | 中 | 確認 | `Provider_Guide_v3.md:139` 寫爭議證據期「預設 2 天」，Base Sepolia 實際是 1 天（鏈上讀值 86400）。供應商照文件安排回應，可能錯過期限而被判全額退款。 |

### 1.2 整體結論

- **(A) 文件與實作。** 核心協議的實作與權威規格大致一致：
  - EIP-712 型別、domain、typehash 在各層逐字相同；
  - 時間與金額參數在規格、合約、測試網鏈上讀值、後端與前端之間一致，只有一處例外（發現 10）；
  - §17 的規則 1～7 以直接驅動 `txpool.step` 的方式重現，全部符合；
  - 兩條互斥規則（寬限期後可結算、寬限期一到即退款）確認沒有同時存在；
  - 評估報告的數字都能從原始資料重算出來。

  主要的落差在三處：
  - 測試網部署版本與原始碼脫節（發現 2）；
  - 對外文案高估了管理者權限受到的限制，也省略了外部依賴；
  - 輔助文件（OpenAPI 的細節、`API_v3_Frontend_Contract.md`、`X402_Interface_Design.md`、`Redis_key_struct.txt`、`schema.prisma` 的註解）有大量過時內容。
- **(B) x402。** 本專案採用了 x402 v2 的 HTTP 外框：
  - 402 狀態碼、`PAYMENT-REQUIRED`／`PAYMENT-SIGNATURE`／`PAYMENT-RESPONSE` 標頭、`x402Version: 2`、CAIP-2 network 都相容，官方解析器可以讀取；
  - facilitator 的 `/supported`、`/verify`、`/settle` 也能被官方 client 解析。

  但目前**不能與官方實作互通**，原因有三：
  - scheme 撞名；
  - `amount` 與 settle 的語意和標準不同；
  - `accepted` 不是 server 提供的那一份。

  目前**不宜宣稱「x402 相容」**，較準確的說法是「沿用 x402 v2 的傳輸格式、自訂結算綁定」。建議改用專案自己的 scheme 名稱，並依官方範本寫一份綁定規格（見 §3.6）；這個方向的工作量約為 M。

---

## 2. (A) 文件與實作一致性

每一項依序寫明：文件怎麼說、程式怎麼做、影響、建議以哪邊為準、標示。

### 2.1 高

#### A-H1　測試網部署的是 FIX_PLAN 修正前的合約；對外的「已在測試網驗證」沒有揭露版本落差（確認）

- **文件怎麼說**
  - 規格 §3、§6.4、§13.3 描述的是修正後的行為：
    - Exit 時釋放已結算或已過期的挑戰；
    - 雙簽補償；
    - 代送同意只能用一次，且不接受未來的時間戳。
  - 官網 `frontend/lang/home.ts:50-51`，以及審查頁 `frontend/index_html/docs/audit/page.tsx:46-50`，都寫 Exit、爭議等「已在測試網驗證」，並列出 295／119 項測試。
- **程式與鏈上的實際狀態**
  - 讀 EIP-1967 的實作槽，得到的就是 `foundry/deployments/84532.json:5-12` 記錄的三個實作位址。
  - 這三個實作的 bytecode 都缺少修正後的 selector：

    | 合約 | 缺少的 selector |
    |---|---|
    | Vault | `RELAY_CONSENT_MAX_SKEW`、`isRelayConsentUsed` |
    | ExitManager | `MAX_RELEASE_ITEMS`、`releaseChallenges`、`finalizeExitWithRelease`、`getOutstandingChallenged`、`getChallengeInfo` |
    | Dispute | `claimEquivocationCompensation`、`getProvenLowerAmount`、`previewResolution`、`getDisputeRefunded`、`owedEquivocationCompensation` |

    `postSettlement`、`userWithdrawFor`、`cancelExit`、`getChallengedTotal` 都存在。
  - 對照原始碼中的修正：
    - `foundry/src/Vault.sol:74,258-272`（C-7）；
    - `foundry/src/ExitManager.sol:59,156-165,248-289`（C-1、C-2）；
    - `foundry/src/Dispute.sol:323-350,432-509`（C-3、C-4、C-6）。
  - Gateway 自己不會發現版本落差：manifest 沒有 `abiVersion`，所以 `Backend/src/config.js:188` 停用了 ABI 核對；`Backend/src/gasless/index.js:334-341` 在函式不存在時直接略過 skew 核對。
  - 只有 `TODO.md:801,805,822` 與 `PROJECT_OVERVIEW.md:54` 記錄了「未部署」。官網的 t01 證據時間（2026-10-05）、部署區塊 47719129，都早於這些修正。本次在 3c34640 實測的測試數是 forge 317 通過（4 略過）、整合 179，也不是 295／119。
- **影響**
  - 在現行測試網上，代送出金的同意可以重複使用，也可以帶未來的時間戳；
  - Exit 用的是舊的挑戰計算；
  - 雙簽補償不存在。
  - 讀者會以為規格 §3、§6.4、§13.3 已在測試網驗證。前端 `frontend/libs/exit-read.ts:83-138` 有舊部署的分支；但其他依賴新函式的畫面對舊部署會失敗（可能，未實測）。
- **建議以哪邊為準**
  - 規格與原始碼是目標。依 TODO §7.6 重新部署。
  - 重新部署之前，在規格 §2、`README.md`、前端 env 範本與官網的測試網說明中，註明目前的測試網是 FIX_PLAN 之前的版本，並更新測試數。
  - 之後的 manifest 必須帶 `abiVersion`，讓 Gateway 能核對 ABI。
- **證據**：`review/2026-11-x402/` 沒有收錄這次的唯讀查詢腳本；查詢方法是對上述 selector 做 `eth_call` 並讀 EIP-1967 槽，任何人都能用公開 RPC 重做。

### 2.2 中

#### A-M1　白皮書說管理者「不能暫停結算或 Exit」（確認）

- **文件怎麼說**：`frontend/index_html/docs/whitepaper/page.tsx:36` 的角色表中，「管理者（治理）」那一列的「不能做」欄寫著「暫停結算或 Exit」。
- **程式怎麼做**：`pause()` 確實不擋結算與 Exit（`foundry/src/Vault.sol:473`、`foundry/src/ExitManager.sol:109`）。但 owner 還有其他手段可以阻斷這兩條路徑，`foundry/src/Vault.sol:29-34` 的註解自己也列出來了：
  - `setAuthorizedContract`（`:493`）可以把 `ROLE_EXIT`／`ROLE_DISPUTE` 改派給任意地址；
  - 可以撤銷附署者（`:506,516`）；
  - 所有合約都是 `_authorizeUpgrade onlyOwner`，可以 UUPS 升級改寫任何規則。

  測試網的 owner 是單一 EOA，沒有 timelock（`foundry/deployments/84532.json`）。
- **影響**：讀者會高估「Gateway 或管理者失效時的退路」有多強。這正是 AGENTS.md 要求對外宣稱必須交代治理權限的情況。
- **建議以哪邊為準**：以合約為準。改寫為「`pause()` 不影響結算與 Exit；但管理者可以透過升級或改派角色阻斷，測試網為單一錢包、沒有 timelock」。

#### A-M2　與結算共用送出者金鑰的兩個 worker 不走 §17（可能）

- **文件怎麼說**：規格 §17 只列出三個呼叫端：settlementPoster、gaslessRelayer、SDK 自行結算。§12.6 沒有提到跨鏈中繼送交易的方式。
- **程式怎麼做**
  - `Backend/src/workers/cctpRelayer.js:237,244-251` 與 `Backend/src/workers/exitChallenger.js:39,83-89` 都用 `signer.getSender`，也就是結算用的送出者金鑰。兩者直接用 ethers 送出交易再 `tx.wait`。
  - 它們不保存原始交易，也不重送、不加價、不放棄。
- **影響（推論）**
  - 如果其中一筆卡在 nonce N，結算交易就會排在 N+1 之後。§17 規定曾被接受的交易在 settleBy 之前不放棄，所以結算可能一路停到期限，依 D22 由供應商承擔損失。
  - 挑戰交易卡住時，則可能錯過 `claimableAt`。
- **建議以哪邊為準**：以規格為準。這兩個 worker 改用 `sdk/common/txrunner.js`，或改用獨立的金鑰；至少要寫進規格 §17 與 §12.6。

#### A-M3　`openapi:check` 只比對路徑；OpenAPI 的 `Amount` 不允許負數，但 API 會回傳負值（確認）

- **只比對路徑**
  - `Backend/scripts/check-openapi.js:16-53` 用 regex 讀 yaml 的 `paths:`（兩格縮排的路徑、四格縮排的方法），再和 `router.stack` 做雙向差集。
  - 它沒有檢查：參數、request body、回應 schema、狀態碼與錯誤碼、`/v1` 前綴、app 層的 404／413、`router.use` 掛載的子路由、中介層。縮排不同的 yaml 會被靜默略過。腳本 `:3-4` 的註解自己也寫了只比端點。
  - 它被放進 `npm test`（`Backend/package.json:26`），通過時印出「路由與文件一致（42 個端點）」，很容易被誤讀成整份 API 契約已經驗證。
- **`Amount` 不允許負數**
  - `Backend/docs/Gateway_interface.yaml:956` 的 `Amount` pattern 是 `^[0-9]+$`，`UserBalance`（`:1061-1068`）和 `ProviderBalance.availableBalance`（`:1079`）都引用它。
  - 但帳本有差額時，`Backend/src/api/routes/index.js:393-404,551-559` 會回傳負值並設定 `deficit`。這是依 D8 刻意不把負值截成 0。前端 `frontend/libs/api/validate.ts:33` 已經允許負數。
  - 影響：依 yaml 驗證回應的用戶端，會在最需要顯示差額的時候把回應判成無效。
- **建議以哪邊為準**
  - 以程式為準，新增 `SignedAmount`。
  - check 腳本至少要比對錯誤碼集合；整合測試裡用 yaml schema（例如 ajv）驗證實際回應；腳本的輸出文字改成「端點清單一致」。

#### A-M4　EIP-712 的兩個缺口

**(a) `WithdrawRequest` 沒有跨語言的固定向量（確認）**
- `WithdrawRequest` 由 Vault 在鏈上驗證（`foundry/src/Vault.sol:258-268`）。
- 但 `foundry/test/X402TypesVector.t.sol` 和 `Backend/test/unit/eip712-vector.test.js` 都沒有這個型別，`WithdrawProof`（domain B）也沒有。
- `Backend/src/core/eip712.js:4-8` 與 `foundry/test/X402TypesVector.t.sol:9-15` 都宣稱「改動會被向量抓到」，但對這兩個型別不成立。
- 目前三方一致：重算的 WithdrawRequest digest 是 `0x3044bd8b…`。
- 建議：兩邊的向量都加入 WithdrawRequest，以及 domain B 的 separator 與 WithdrawProof 的 digest。

**(b) `/auth/macaroon/prepare` 的 `typedData` 缺 `EIP712Domain`（可能）**
- `Backend/src/core/eip712.js:209-224` 回傳的 `types` 只有 `LockAuthorization`（實測 keys 為 `[ 'LockAuthorization' ]`）。
- 但 `Backend/docs/Gateway_interface.yaml:94` 說它「可直接交給錢包 eth_signTypedData_v4」。
- 推論：用 eth-sig-util 計算 domain 的錢包，在 `types` 缺 `EIP712Domain` 時可能把 domain 當成空的，簽出 Gateway 驗不過的簽名（40017）。這點沒有用真實錢包測試。
- repo 內不受影響：SDK 自己重建 typed data（`Backend/sdk/agent/index.js:401-411`），前端也不簽 Lock。
- 建議：在 `types` 補上 `EIP712Domain`，或修改 yaml 的說法。

#### A-M5　證據期「預設 2 天」與測試網的 1 天（確認）

- **文件怎麼說**：`Backend/docs/Provider_Guide_v3.md:139` 寫證據期預設 2 天。
- **實際設定**
  - 合約範圍是 1～7 天（`foundry/src/Dispute.sol:51-52`）。
  - `foundry/script/Deploy.s.sol:93` 的預設是 2 天；但測試網部署腳本 `foundry/scripts/testnet/deploy.js:79` 設的是 1 天，Base Sepolia 鏈上讀值也是 86400 秒。
- **影響**：供應商照文件安排回應時間，可能錯過證據期而被判全額退款。這是供應商的資金損失，所以列為中。
- **建議以哪邊為準**：以鏈上值為準。文件改為「以 `getEvidencePeriod()` 為準，目前 Base Sepolia 為 1 天」。

### 2.3 低

| 編號 | 文件怎麼說 | 程式怎麼做 | 影響 | 建議以哪邊為準 | 標示 |
|---|---|---|---|---|---|
| A-L1 | `TODO.md:199,201`（BE-06）宣稱簽名正規化為 low-s；`Backend/src/core/eip712.js:109,119` 的註解寫「拒絕 high-s」 | `normalizeSignature`（`eip712.js:113-124`）依賴 `ethers.Signature.from`，只擋 s ≥ 2^255；s 在 (n/2, 2^255) 之間的簽名會被接受。`review/2026-11-x402/checks/highs_repro.js` 的結果：`n - s` 被拒，`s = n/2+1` 被接受 | 這種 s 不是有效簽名，實務上不能利用；但與宣稱不符，向量只測了 n−s | 以文件為準，加上 `s ≤ n/2` 檢查與測試 | 確認 |
| A-L2 | `TODO.md:343`（SC-01）寫「不保留可繞過逐筆授權的舊扣款入口」 | `foundry/src/Vault.sol:443-467` 的 `creditUser`、`creditTreasury`、`debitUserToTreasury` 仍在，只靠不授予角色凍結 | 治理面：owner 授予角色後就能使用 | 改文件寫法為「入口仍在，以不授予角色凍結」 | 確認 |
| A-L3 | `TODO.md:316`（BE-10）BP-5：以驗證後的身分限流 | `Backend/src/api/middlewares/rateLimiter.js:62-71` 有程式；沒有任何測試（只有 IP 限流有測試） | 回歸時不會被發現 | 補測試 | 確認 |
| A-L4 | 官網 `frontend/lang/home.ts:34` 與 about 頁說「無須許可」 | 合約層成立（`foundry/src/Registry.sol:94-120`）。但簽發必須有 Gateway 附署，Gateway 會拒簽（`Backend/src/services/issuanceService.js:46`、`Backend/src/core/guards.js:65-85`）；owner 可以即時調高 minStake（`foundry/src/Registry.sol:274`）；跨鏈走白名單 Solver | 讀者不知道 Gateway 是唯一的簽發者 | 文案補上「簽發需 Gateway 附署」 | 確認 |
| A-L5 | `frontend/lang/home.ts:54`、`audit/page.tsx:68-77` 的「已知限制」 | 沒有提到 Email 登入用的是 Privy 嵌入式錢包（`AppProviders.tsx:39-41`），以及依賴公開 RPC（`CrossChainDeposit.tsx:348`） | 外部依賴未揭露 | 補上 | 確認 |
| A-L6 | 規格 `Protocol_Spec_v3.md:731` 與 `Runbook_v3_Cutover.md:162`：上鏈但執行失敗時「這一輪不再送任何批次」 | 本輪自己送出的批次失敗時會停（`Backend/src/workers/settlementPoster.js:534-541`）。但上一輪留下的交易在本輪開頭判定為 reverted 時，只排除那一批的項目（`:280,486-492,517`），其他批次照送；`:516` 的註解說這是刻意的 | 失敗原因若是系統性的，會多付 gas；資金不受影響 | 規格與程式擇一。若刻意保留，就改規格 | 確認 |
| A-L7 | 規格 §13.3：代送同意的期限是 2 小時 | `WITHDRAW_PROOF_TTL`（`Backend/src/services/withdrawService.js:141`）沒有對照 Vault 的同意期限檢查：期限是請求時間戳 + 7200（`foundry/src/Vault.sol:262`），而時間戳最多可以早 300 秒；config 的 validate 沒有檢查 TTL ≤ 6900 | TTL 設太大時，代送會在 proof 到期前被拒，重試 3 次後標為 FAILED；帳戶仍可自行送出 | 在啟動時加檢查，或寫進規格 | 確認 |
| A-L8 | 規格 §6.1：可爭議金額是「金額 − 已補償額」 | `Backend/src/api/routes/index.js:637,653` 的 bond 與 `maxDisputableAmount` 直接用 `rec.amount`；前端 `DisputesView.tsx:103,219` 把它當上限 | 已有補償的憑證照 UI 開全額爭議會 revert，浪費 gas | 以合約為準（`foundry/src/Dispute.sol:131-134`） | 確認 |
| A-L9 | 規格 `:16` 與 `Vault.sol:529` 的註解：pause 會暫停入出金 | `depositFor`（`foundry/src/Vault.sol:176`）不受 pause 影響 | 描述不精確。程式這樣做有理由：爭議補償要能入帳 | 改規格的寫法 | 確認 |
| A-L10 | 白皮書 `whitepaper/page.tsx:85`：管理者「在期限內裁決」 | `resolveDispute` 沒有期限，只要尚未結案都能裁決（`foundry/src/Dispute.sol:190-224`；規格 §6.2 寫「尚未結案」） | 文案錯誤 | 以規格為準 | 確認 |
| A-L11 | `SettlementTimeline.tsx:17` 的「階段一」從 E（到期）才開始畫 | 合約從簽發起就可以做階段一結算（`foundry/src/Vault.sol:323`） | 圖示誤導 | 以合約為準 | 確認 |
| A-L12 | 規格 `:102`、yaml 的 `Signature`（`:957`）：也接受 64-byte（EIP-2098）簽名 | `Backend/src/gasless/service.js:218-220` 只接受 65-byte | 送 compact 簽名會得到 40013；沒有資金風險 | 受理時先正規化，或在文件註明 | 確認 |
| A-L13 | SDK 採用 Gateway 回傳的 `settlementAttestation` | 不驗簽，SDK 也沒有這個型別（`Backend/sdk/provider/index.js:521-533`）。`settle.js:217-219` 的 staticCall 可以緩解；附署錯誤時只會跳過階段一 | 小 | 加入型別與 `isValidAttestationSigner` 檢查 | 可能 |
| A-L14 | 前端 Gasless 入金 | `GaslessDeposit.tsx:83-86` 不核對 USDC domain 的 name／version；後端與 SDK 都會和 `DOMAIN_SEPARATOR` 核對（`Backend/src/gasless/index.js:155-170`、`Backend/sdk/agent/index.js:245-253`） | domain 錯時只會簽出無效簽名，沒有資金風險 | 前端也核對 | 確認 |
| A-L15 | yaml 的 `Meta`（`:1190-1229`）、`Dispute`、`ZapSide.tokens` | 程式會回傳 `gasless`、`zap`（`routes/index.js:212-215`）；Dispute 的 `openedTxHash`／`closedTxHash`／`createdAt`／`evidences[]`（`:161-164,726-733`）；`test` 欄位（`Backend/src/zap/service.js:42`）。這些前端都有使用 | 契約不完整 | 以程式為準補進 yaml | 確認 |
| A-L16 | yaml 的錯誤回應只記載了 40052 的附加欄位 | `Backend/src/api/errors.js:99-104` 會合併附加欄位：40907 `acceptedAmount`、40905 `status/selfSettleAfter/settleDeadline`、40051 `minFee`、40011 `minAmount`、40001 `feeRecipient`、40909 `reason/scope`、42901 `retryAfter`。前端依賴 40909 的 `reason/scope`（`frontend/libs/api/errors.ts:28-37`） | 契約不完整 | 以程式為準 | 確認 |
| A-L17 | yaml 各端點列的錯誤碼 | 40100、40300、50001、40400、41300 在 yaml 裡找不到。`/auth/macaroon` 漏了 40016、40010、40001；`/provider/{address}/withdraw` 只列了 400、402。寫入時 Redis 不可用回 HTTP 500（`middlewares/index.js:97-101`），但同檔 `:79` 的註解寫 503 | 用戶端無法依 yaml 處理錯誤 | 以 `errors.js` 為唯一來源產生清單 | 確認 |
| A-L18 | `/disputes/{id}` | 找不到時回 40401 `MACAROON_NOT_FOUND`（`routes/index.js:724`），格式錯誤也回 404；前端依 40401 顯示「找不到這張憑證」 | 爭議頁顯示錯誤的訊息 | 新增 `DISPUTE_NOT_FOUND` | 確認 |
| A-L19 | 錯誤碼定義 | 40031、40040–43、40045、40046、40403、40901、40903、40904、50002 從未被丟出；signer 未設定時丟一般 Error，結果是 50000 而不是 50002（`Backend/src/signer/index.js:26-29`） | 前端準備的訊息用不到 | 清理 | 確認 |
| A-L20 | 出金請求依 digest 冪等 | `withdrawService.js:101-111` 依 digest 查舊紀錄時不比對角色：user 的簽名送到 provider 端點，會回傳 role=user 的 proof | 沒有資金風險；前端 `WithdrawView.tsx:63` 會停止 | 角色不同時回 40018 | 確認 |
| A-L21 | `Backend/prisma/schema.prisma:194` 說 GIN 索引只能用 raw SQL | 把遷移套到 PostgreSQL 後與 schema 比對，只差 0001 建立的兩個 GIN 索引；Prisma 7 可以宣告 `@@index(type: Gin)` | 跑 `migrate dev` 會產生刪除這兩個索引的遷移 | 在 schema 宣告 | 確認 |
| A-L22 | `cctpRelayer` 的最終性判斷 | `verifyFinality` 用 `scannedBlock`（`Backend/src/workers/cctpRelayer.js:286`），不是 appliedBlock；鏡像缺漏時會退回讀鏈上狀態，所以目前安全 | 與 AGENTS.md「掃描進度與套用進度分開」不一致 | 改用套用進度 | 可能 |
| A-L23 | e13 的回歸測試 | `Backend/test/integration/e13-risk-controls.test.js:179` 的 `assert.ok(skipped >= 0)` 恆為真 | 測試品質問題 | 改成具體斷言 | 確認 |

### 2.4 文件

| 編號 | 位置與內容 | 實際 | 建議以哪邊為準 |
|---|---|---|---|
| A-D1 | `Backend/docs/Redis_key_struct.txt` | 程式還用了文件沒寫的 `{prefix}:alert:withdraw-window` ZSET（`Backend/src/redis/keyBuilder.js:32-35`、`luaScripts.js:84-101`）、限流鍵 `verified:{addr}`（`rateLimiter.js:62-71`），以及 byIp 的單一 IP 桶。`:59` 說「HSET 全部欄位」，實際是先 DEL 再 HSET（`luaScripts.js:57-65`）。`:38` 說寫入「只有兩處」，但讀取時也會回填（`routes/index.js:62-75`）。`keys.allPattern`（`keyBuilder.js:37`）沒有任何呼叫者 | 程式 |
| A-D2 | 規格 `Protocol_Spec_v3.md:251` 列的 Redis 分散式鎖、Provider 快取、Exit 停簽標記 | 程式裡都不存在：鎖用 PostgreSQL advisory lock（`Backend/src/core/guards.js:65`），Exit 檢查走 PostgreSQL（`withdrawService.js:125`） | 程式（符合 D8） |
| A-D3 | `Backend/prisma/schema.prisma` 的註解 | 下列內容已過時：<br>・`:143,194` 指向的 `migrations/001_check_constraints.sql` 不存在，實際在 `0001_check_constraints/migration.sql`；<br>・`:374` 指向的 `002_v2_upgrade.sql` 不存在，SettlementBatch 也沒有 CHECK；<br>・`:350` 說 MacaroonTicket 有部分索引，實際沒有；<br>・`:278,293,296-300,327-330` 還在寫 HMAC identifier、v2 Exit、settlementBatchId；<br>・`:146,180` 說與 Redis `nonce:withdraw` 同步，現在改用 `Account.withdrawNonce`；<br>・`:576-580` 的 OutboxEvent 型別與拉取 SQL、`:596` 的 BalanceSnapshot 都與程式不符 | 程式 |
| A-D4 | 評估報告 `Backend/docs/Evaluation_Report.md` | 以 `review/2026-11-x402/checks/recompute_eval.py` 從原始資料重算，所有數字都一致（見 §4），對計畫書預期的描述也如實。只有幾處細節：<br>・MWU 的 U 實際是 1.5 與 72.5，報告寫 2 與 72（p 值一致）；<br>・一處捨入差（1181 對 1,182）；<br>・§9（`:279`）說「前端沒有接 Gasless／Zap」，已過時；<br>・`:15` 的「去中心化（直連）」缺少「Gateway 仍是唯一簽發者」的限定語 | 原始資料 |
| A-D5 | 規格 `:110`：WithdrawRequest 的驗證者只寫後端 | §13.3 與 `Vault.sol:258-268` 由 Vault 驗證 | 程式 |
| A-D6 | 規格 `:474`：300 秒「與 SIGNATURE_WINDOW_SECONDS 一致」 | 代送請求的時間戳實際只容許比伺服器晚 240 秒（`withdrawService.js:76-82`；`Backend/.env.example:117`） | 程式，並在規格說明 60 秒的邊際 |
| A-D7 | 規格 §8：憑證的狀態轉移 | 程式另有幾條規格沒寫的轉移：<br>・EXPIRED／VOID 之後鏈上才出現結算，改成 SETTLED 並標 conflict（`Backend/src/indexer/handlers.js:396-410`），§7 的分錄表也沒有這一列；<br>・回報 0 之後鏈上結算出大於 0 的金額，走雙簽分支；<br>・重組時依 undo 紀錄回復（`:845-860`） | 程式，補進規格 |
| A-D8 | 規格 §5：結算失敗原因 1～10「依序檢查」 | 實際順序是 1、2、3、4、8、5、6、7、9、10；uint96、uint64 超界分別回報 3、8（`foundry/src/Vault.sol:314-345`） | 程式 |
| A-D9 | 規格 §9：SENDING 是「已保存」 | PENDING 才是已保存、尚未廣播；第一次廣播之後才是 SENDING（`settlementPoster.js:7-12`） | 程式 |
| A-D10 | 規格 §13.4：FAILED | 前兩次失敗會回到 QUEUED，達到 3 次才標 FAILED（`Backend/src/workers/gaslessRelayer.js:114-124`）；§17.5 有寫，§13.4 沒寫 | 程式 |
| A-D11 | 規格 §3 | 沒有寫 `cancelExit`（`ExitManager.sol:178`），也沒說結束後可以重新發起 Exit | 程式 |
| A-D12 | `Backend/docs/Provider_Guide_v3.md:176-178` | 重送的基準寫成「最新一個沒有被拒的版本」、加價 +10%。這與 §17 規則 1、2、7 不符，實作是 20%（`Backend/sdk/provider/settle.js:70`）；同一份文件 `:84-87` 已經寫對 | 規格 §17 |
| A-D13 | `Backend/docs/X402_Interface_Design.md` | 多處是 v2 的內容：<br>・`:8-10,13` 寫 Gas 代付與 Solver 凍結，已被 D10、D11 修訂；<br>・`:524,534,1565,1971` 寫 DISPUTE_WINDOW 14 天、自 expiresAt 起算；<br>・`:1759` 寫 EXIT_WINDOW 48h；<br>・`:1179` 寫「逾時圈存自動退款」；<br>・`:256,264-284,343` 的簽名段落只列兩個型別，並提到已不存在的 BatchSettlementProof；<br>・`:639-670` 的錯誤碼表；<br>・`:41,1740` 寫「免信任」，與 `:1340` 的「不可宣稱 trustless」矛盾。<br>文件前言已聲明以規格為準，但前言本身也過時 | 規格。建議把這些段落標成歷史內容 |
| A-D14 | `Backend/docs/API_v3_Frontend_Contract.md` | 缺少前端實際呼叫的 8 個端點：`/user/{address}/exit`、`/disputes`、`/disputes/{id}`、`/settlements/{id}`、`/provider/{address}/evidence`、`/macaroons/{id}/evidence`、`/user/{address}/transactions`、`/provider/{address}/macaroons`（`frontend/libs/api/funds.ts:146,254,268,332,421,435`、`endpoints.ts:100,113`）。`:176` 說 Gasless 沒有前端頁面，實際已有。`:100` 漏了 DISPUTED。meta 範例缺 crosschain／gasless／zap 等欄位。已寫到的端點則與前端一致 | 程式 |
| A-D15 | `Backend/src/api/errors.js:4-6` 要求錯誤碼同步到 yaml 的 `ErrorResponse` | yaml 裡沒有 `ErrorResponse`；另一個同步目標 `X402_Interface_Design.md:639-670` 缺多個碼，還列著已移除的 40030 | `errors.js` |
| A-D16 | 註解 | ・`eip712.js:78` 說 WithdrawRequest「不上鏈」；<br>・`eip712.js:8` 的測試路徑少了 `unit/`；<br>・`X402Types.sol:7-8` 沒有提到 `postSettlement` 與 `*WithdrawFor`；<br>・`DepositRouter.sol:50`、`SourceRouter.sol:95` 的 nonce 說明漏了 `feeRecipient` | 程式 |
| A-D17 | `PROJECT_OVERVIEW.md:75,81`（F1、F7） | 是舊快照：OpenZeppelin 已用 submodule 收錄（`.gitmodules`，v5.6.1） | 現況 |
| A-D18 | `audit/page.tsx:56`：帳戶加國庫「等於」持有的 USDC | 不變式還包含保證金，而且是 `<=`（`foundry/test/invariant/VaultInvariant.t.sol:361-368`、`foundry/src/Vault.sol:20`） | 合約 |
| A-D19 | `audit/page.tsx:60`：Solver／Router 沒有 Vault 權限 | 這點成立；但 Solver 本身可以被 owner 升級，又持有流動性，頁面沒有揭露 | 補上揭露 |
| A-D20 | `TODO.md:150,161,163,170` | SC-10「單鏈」已被 D11 取代；BE-01、BE-03 的 Lua／Redis create-if-absent 已改為 PostgreSQL opKey（目標達成，文字過時） | 現況 |

### 2.5 核對過且一致的面向

**EIP-712（確認）**
- LockAuthorization、UsageReport、SettlementAttestation、WithdrawRequest、WithdrawProof 這五個上鏈型別，以及 domain A（`X402`/`1`/chainId/Vault）與 domain B（`X402Vault`/`1`），在下列各處的欄位名稱、型別、順序、typehash 都相同：
  - `foundry/src/lib/X402Types.sol:32-131`、`foundry/src/Vault.sol:90-91,151`；
  - `Backend/src/core/eip712.js:20-94`；
  - `Backend/sdk/common/types.js:31-55`；
  - `frontend/libs/protocol.ts:13-67`；
  - 規格 `:100-111`；
  - yaml `:974-1005`。
- 檢查方法：`review/2026-11-x402/checks/vector-check.js` 從 Solidity 原始碼擷取 typehash 字串，獨立重算 7 個 digest，全部與後端相同。另外，`forge test --match-contract X402TypesVectorTest` 6/6、`eip712-vector.test.js` 10/10、前端 `protocol.test.mjs` 15/15 都通過。
- AuthQuery、ReceiveWithAuthorization、DepositRouter／SourceRouter 的 nonce 公式、SettlementItem 的 tuple 順序、會話型別也都一致。

**時間與金額參數（確認，例外為 A-M5）**
- 下列參數在規格、合約、Base Sepolia 鏈上讀值（2026-11-04，區塊約 54,348,416）、manifest、後端設定與前端之間一致：
  - D2 保證金：`max(100000, amt/10)`；
  - D3 爭議窗口：259200 秒，自結算上鏈起算；
  - D4 寬限期：7200；
  - 自行結算時段：7200；
  - D5 仲裁期：604800；
  - Exit 窗口：TTL＋challengePeriod（46800）；challengePeriod：43200；
  - 解質押冷卻：604800，且最後一次結算後還要等 72 小時；
  - `MAX_MACAROON_TTL`：3600；
  - `REPORT_GRACE`：900；
  - 結算手續費：上限 1000、預設 0；
  - 雙簽罰沒：1000 bps；
  - MIN_STAKE：部署預設 100 USDC、測試網 10 USDC；
  - `RELAY_CONSENT_WINDOW`：7200；
  - D6 曝險倍數：10；
  - D9：6 位小數；
  - D19：每小時結算；
  - Solver 費率：10／20。
- 後端在啟動時從鏈上讀取時間參數並核對（`Backend/src/chain/index.js:173-183,214-233`）。比較方向（≤ 或 <）在合約、後端、前端三邊一致。

**狀態機（確認，例外見上）**
- 互斥規則：「寬限期一到即無條件退款」確認不存在。`Backend/src/workers/expiryCron.js:138-155` 要等最終性區塊時間超過 settleDeadline，並在同一區塊確認沒有結算，才釋放圈存；RPC 狀態未知時整輪跳過。
- §17 規則 1～7：以 `review/2026-11-x402/checks/txpool_check.js` 直接驅動 `Backend/sdk/common/txpool.js` 的 `step` 重現，全部符合規格。
- §12、§13.4、§14、§15、§16 的狀態轉移與程式相符：`Solver.sol:173-249`、`cctpRelayer.js:188-206,280-371`、`gaslessRelayer.js:295-372,425-525`、`RouterBase.sol:69-126`、`Backend/sdk/common/session.js:43-127`、`e2ee.js`、`Registry.sol:107-130`。
- 兩階段結算、0 元用量、pause 不擋結算，在 `foundry/src/Vault.sol:291-345` 與規格一致。

**資料（確認，例外為 A-L21）**
- 把遷移 0000～0010 套到拋棄式 PostgreSQL 16.6 容器，再執行 `prisma migrate diff`。除了 A-L21 的兩個 GIN 索引外，欄位、預設值、外鍵、唯一鍵、一般索引都一致；44 個 CHECK 與 3 個部分唯一索引也逐項核對過。
- Redis 的前綴、帳戶 Hash、TTL、斷線時的行為與文件一致。

**TODO 抽查（21 項，見 §2.6）**
- 14 項成立、5 項部分成立、2 項文字過時。
- 有 6 個單元測試檔實際執行並全部通過：eip712-vector 10、credential 7、selfsettle 25、settlement-tx 13、revert-tracker 7、indexer-handlers 2。

### 2.6 TODO.md 抽查表

| 位置 | 宣稱 | 程式證據 | 測試證據（是否驗證修復後行為） | 結論 |
|---|---|---|---|---|
| `TODO.md:179` BE-04 | 0 元回報；隔離會 revert 的項目 | `settlementService.js:139-177`、`settlementPoster.js:343-380` | e02:19-55；revert-tracker 單元測試（修復後行為） | 成立 |
| `:180-181` | 先保存交易再廣播；結果未知時保留在途 | `settlementPoster.js:419-457` | e04:28-192、settlement-tx、selfsettle | 成立 |
| `:189` BE-05 | 在 PostgreSQL 交易內分配 nonce | `withdrawService.js:121-180` | e05:156 | 成立 |
| `:190` | RPC 結果未知時不回收 | `reclaimCron.js:74-75` | e05:86（回歸測試） | 成立 |
| `:199,201` BE-06 | low-s | `eip712.js:113-124` | 向量只測 n−s | 部分成立（A-L1） |
| `:216` BE-18 | 衝突證據不會隨交易回滾消失 | `settlementService.js:133-137,217-219` | e03:125、e09:190 | 成立 |
| `:276` BE-12 | 對帳只修 Redis | `reconciliation.js:105-174` | e07:72、e13:101,134 | 成立；e13:179 斷言恆真（A-L23） |
| `:286` IX-03 | Indexer 只用 safe 區塊 | `indexer/index.js:220-230`、`config.js:472-476` | e08:143,218 | 成立 |
| `:314` BE-10 | 以 canonical digest 防重放 | `withdrawService.js:84-111`、schema:743 | e05:22 | 成立 |
| `:316` BE-10 | 以驗證後的身分限流 | `rateLimiter.js:62-71` | 沒有測試 | 部分成立（A-L3） |
| `:330` BE-11 | 600 筆 Exit 挑戰 | `exitChallenger.js` | e10:142、`ExitManager.t.sol:470-560` | 本機成立；合約未部署到測試網（A-H1） |
| `:343` SC-01 | 不受 pause 影響；沒有舊扣款入口 | `Vault.sol:443-467` 的入口仍在 | `Settlement.t.sol:343` | 部分成立（A-L2） |
| `:370` SC-03 | 保證金與 7 天期限 | `Dispute.sol:59,452` | `Dispute.t.sol:120,412`、e09:128 | 成立 |
| `:372` SC-03 | 雙簽罰沒 | `Dispute.sol:62` | `Dispute.t.sol:483-773`、e09:190,426 | 成立 |
| `:381` SC-04 | pause 期間 Exit 與結算仍可用 | `Vault.sol:473` | `ExitManager.t.sol:383`、e10:97 | 成立（治理面見 A-M1） |
| `:388` SC-07 | 只收 USDC | `Vault.sol:99-193` | `Vault.t.sol:49` | 成立 |
| `:397` BE-15 | D22 只沖銷永久無法上鏈的項目 | `expiryCron.js:1-14,130-172` | e02:133-199 | 成立 |
| `:399` BE-15 | 證據可離線提交 | `Backend/scripts/provider-settle.js` | e11:84（Gateway 真的停機）、e12:98 | 成立 |
| `:161,163,170` BE-01／03 | Lua create-if-absent | 已改為 PostgreSQL opKey | e03 | 目標達成，文字過時（A-D20） |
| `:150` SC-10 | 單鏈 | 已被 D11（`:632`）取代 | — | 文字過時 |
| `:563` DOC-01 | 治理限制已揭露 | — | — | 部分成立（A-M1、A-L5） |

---

## 3. (B) 與 x402 標準的一致性與相容性

### 3.1 參考來源（查閱日 2026-11-04）

- **正式來源**：github.com/x402-foundation/x402，commit `58e667ff091cfb9138c24a06c8f1ddd5546fc438`（2026-11-03）。
  - coinbase/x402 的 README（commit `0e6e8c55`，2026-10-15）寫明 repo 已移到 x402 Foundation，舊位置只是開發用的 fork。
  - 本專案的文件與 `Backend/sdk/common/types.js:18` 仍引用 coinbase/x402。
- **規格檔**
  - 核心：[CORE]（最近修改 2026-10-26）。
  - 傳輸：[HTTP]，以及 `specs/transports-v2/mcp.md`、`a2a.md`。
  - scheme：`exact`、`upto`、`batch-settlement`（母規格 2026-04-15；EVM 綁定 2026-05-05 合併，v1.1 為 2026-10-06）、`auth-capture`。
  - 發現層：[BAZAAR]。
- **官方套件**（`npm view`）
  - v2：`@x402/core`、`@x402/evm`、`@x402/fetch`、`@x402/express`、`@x402/extensions`、`@x402/mcp`、`@x402/axios`，都是 2.29.0（2026-10-28）。
  - v1 舊套件：`x402`、`x402-fetch`、`x402-express` 是 1.2.0，`x402-axios` 是 1.2.1。
- **延遲／批次結算的提案**
  - PR #426 `deferred`：2025-09-29 開啟，2026-05-15 關閉、未合併，頁面寫「Closed by #2051」。
  - PR #1145：原名「Add deferred payment scheme」，後改名為 batch-settlement 母規格，說明寫明要整合多個 deferred-settlement 提案。
  - PR #2051：batch-settlement EVM 綁定。
  - PR #2080：EVM session scheme，已關閉。

### 3.2 相容性矩陣

**欄位說明**
- **要求**：MUST／SHOULD／MAY 或 Required／Optional 照原文；原文沒有關鍵字時寫「表格」或「定義」。
- **證據**：「T*」是 §3.3 的互通測試編號；其餘是讀程式核對。
- **工作量**：S 為數小時到 1 天，M 為數天，L 為一週以上或涉及架構。

| # | 項目 | 標準的要求 | 本專案現況 | 結論 | 證據 | 對互通的影響 | 建議（工作量） |
|---|---|---|---|---|---|---|---|
| H1 | 402 加 `PAYMENT-REQUIRED`（base64 JSON） | [HTTP] Payment Required Signaling（L7-15）：以 402 表示需要付款，標頭為 base64 的 PaymentRequired | `Backend/sdk/provider/index.js:196-205`；body 另放同一份 JSON | 相容 | 確認：T1-1a/b/c，官方解析器與 zod schema 都通過 | 無 | — |
| H2 | `PAYMENT-SIGNATURE` | [HTTP] L55-60 | `Backend/sdk/common/types.js:19-27`、`Backend/sdk/provider/index.js:211-215`、`Backend/sdk/agent/index.js:330-336` | 相容 | 確認 | 無 | — |
| H3 | `PAYMENT-RESPONSE` | [HTTP] L111-162：成功時回 SettlementResponse；失敗範例是 402 加 `success:false` | 只在 2xx／3xx 時送出（`sdk/provider/index.js:432-441`）；失敗時只有 `PAYMENT-REQUIRED.error` | 部分相容 | 確認：T1-5、T1-6 | 小 | 失敗時也送出 `success:false`（S） |
| H4 | v1 的 `X-PAYMENT`、`x402Version: 1` | [HTTP] L195-201：v2 server 可以同時服務 v1，不是必要 | 只支援 v2（`types.js:15`；`sdk/common/credential.js:40`） | 刻意不支援 | 確認：grep 找不到 | v1 client 無法付款 | 在文件中註明（S） |
| H5 | 狀態碼 | [HTTP] L239-247 的表格：Invalid Payment 回 400、Payment Failed 回 402（表格，不是 MUST） | 格式錯誤、會話錯誤、過期都回 402（`sdk/provider/index.js:215,231,239,268,284`） | 部分相容 | 確認：T1-6，`malformed_payment` 回 402 | client 會把格式錯誤當成「需要付款」而重新付款 | 格式錯誤改回 400（S） |
| H6 | 瀏覽器 CORS | [HTTP] L179：要讓瀏覽器呼叫的 server SHOULD 設定 Expose-Headers 與 Allow-Headers | provider SDK 與 `Backend/examples/provider-server.js` 都沒有處理 | 部分相容 | 確認：讀碼 | 從瀏覽器直接呼叫供應商時讀不到價格 | 範例補上（S） |
| H7 | 自訂標頭 `X402-SESSION`、`X402-VOUCHER`、`X402-RECEIPT` | [CORE] §5.1.2：擴充放在 `PaymentRequired.extensions{info,schema}`，client 原樣帶回 | 只在 `accepts[].extra.session.required` 宣告（`sdk/provider/index.js:186`），且 `requireSession` 預設為 true（`:102`） | 部分相容（非標準擴充） | 確認 | 標準 client 就算組得出 payload，預設也會被 `session_required` 擋下 | 改以 `extensions["x402-session"]` 宣告（S～M） |
| R1 | `x402Version` | [CORE] §5.1.2：Required，number，必須為 2 | `sdk/provider/index.js:170` | 相容 | 確認 | — | — |
| R2 | `resource.url` | [CORE] §5.1.2：Required，受保護資源的 URL | 填相對路徑 `req.originalUrl`（`sdk/provider/index.js:172`）；官方 server 填絕對 URL | 部分相容 | 確認：T1-1d、T2-1 | Bazaar 與以 URL 去重的工具會出錯 | 改為絕對 URL（S） |
| R3 | `scheme` | [CORE] §6：scheme 可以擴充；[CONTRIB] L43-56：綁定依 network 定義，每個 scheme 在一個 network 上只有一份綁定 | `"batch-settlement"`（`types.js:14`；`Backend/src/core/credential.js:19`） | **不相容（撞名）** | 確認：T1-3、T2-3、T2-4 | 雙方都會選中對方再失敗，見 §3.4 | 改用專案自己的名稱（M，見 §3.6） |
| R4 | `network` | [CORE] §5.1.2：Required，CAIP-2 | `eip155:${chainId}`（`sdk/provider/index.js:93`） | 相容 | 確認 | — | — |
| R5 | `amount` | [CORE] §5.1.2：Required，atomic units 字串；[BS] L11：client 承諾的上限是**每次請求的最高價格**（`PaymentRequirements.amount`） | 填 `price × suggestedCalls`，預設 10 倍（`sdk/provider/index.js:180`）；每次的價格放在 `extra.pricePerCall`（`:185`） | **不相容（語意）** | 確認：T1-1d（amount=500000，價格=50000）；T1-3b（官方 client 以它作為 voucher 上限） | 價格比較、支出上限、Bazaar 都會高估 10 倍 | `amount` 改填每次的價格，建議額度改放 `extra`；代理改讀 `amount`（S） |
| R6 | `asset` | [CORE] §5.1.2：Required | USDC 位址（`sdk/provider/index.js:177`） | 相容 | 確認 | — | — |
| R7 | `payTo` | [CORE] §5.1.2：Required | 供應商地址（`:178`） | 相容 | 確認 | — | — |
| R8 | `maxTimeoutSeconds` | [CORE] §5.1.2：Required，number | 402 有（`sdk/provider/index.js:181`）；Gateway 組的 `PaymentPayload.accepted` 沒有（`Backend/src/core/credential.js:35-42`） | 部分相容 | 確認：T1-4、T3-2d，過不了官方 `PaymentPayloadSchema` | 官方 server 拒收 | 見 P2（S） |
| R9 | `extra` | [CORE] §6.1：`assetTransferMethod`、`paymentFlow` 是保留鍵；流程不是 `authorization` 時，`accepts[].extra.paymentFlow` MUST 存在 | 自訂鍵 `vault`、`commitmentModel`、`pricePerCall`、`session`、`e2ee`、`gateway`（`sdk/provider/index.js:182-190`）；沒有 `paymentFlow`，所以會被當成 `authorization` | 部分相容 | 欄位內容：確認。實際流程比較接近 `escrow`（先向 Gateway 圈存，資源執行後再記錄費用）：可能 | 標準 server 會依錯的流程排序 verify 與 settle | 在專案自己的綁定裡定義並宣告 `paymentFlow`（S） |
| R10 | `extensions` | [CORE] §5.1.2：Optional | 沒有使用 | 相容（未使用） | 確認 | 見 H7 | — |
| R11 | `error` | [CORE] §5.1.2：Optional，可讀的錯誤訊息 | 用內部 reason 代碼 | 相容 | 確認 | — | — |
| P1 | PaymentPayload 頂層 | [CORE] §5.2.2：`x402Version`、`accepted`、`payload` 必填；`resource`、`extensions` 選填 | `credential.js:31-57` 有三個必填欄位，沒有 `resource`、`extensions` | 部分相容 | 確認：T1-4 | 小 | 帶上 `resource`（S） |
| P2 | `accepted` 必須是 server 提供的 accepts 之一 | [CORE] §5.2.2：所選的付款方式；官方 server 逐欄比對（`typescript/packages/core/src/server/x402ResourceServer.ts:1591-1615`） | Gateway 自己組 `accepted`：`amount` 是 maxCap、`extra` 只有 `{vault, commitmentModel}`、沒有 `maxTimeoutSeconds`；代理原樣轉送（`sdk/agent/index.js:333`）；本專案供應商只比對 payTo 與 amount（`sdk/common/credential.js:52-55`） | **不相容（對官方 server）** | 確認：T3-6b，官方 server 回 `No matching payment requirements` | 標準 server 一律拒收 | 代理把 402 的 accepts 原樣放進 `accepted`，Gateway 只附署 `payload`（S～M） |
| P3 | `payload` 的形狀 | 由 scheme 綁定定義；[BS-EVM] L152-263 是 `{type, channelConfig, voucher, deposit?}` | `{authorization{user,provider,macaroonId,maxCap,chainId,expiresAt,nonce}, signature, gatewayAttestation}` | 不相容（隨 R3） | 確認 | `authorization` 與 exact 同名但形狀不同，泛用工具讀 `authorization.from` 會失敗 | 與 R3 一起處理（含在 M） |
| P4 | 供應商的 `PAYMENT-RESPONSE` | [CORE] §5.3.2 SettlementResponse；[BS] L19-21：成功時 MUST 帶非空的 commitment identifier；[BS-EVM] L305-313：只有 voucher 時填 `transaction:""`、`amount:""`、`extra.chargedAmount` | `{success:true, network, payer, transaction:"", extra:{macaroonId, seq, cumulativeAmount, settlement:"deferred"}}`（`sdk/provider/index.js:432-441`） | 部分相容 | 確認：T1-5 | 懂 batch 語意的 client 不會誤判；只看 `success` 的泛用工具會以為已付款（這時鏈上沒有轉帳、也還沒回報用量），風險在賣方 | 加上 `extra.chargedAmount`，並在綁定中明訂 commitment id 的欄位（S） |
| P5 | Gateway `/x402/settle` 的回應 | [CORE] §5.3.2：`amount` 是實際結算的金額 | `amount` 填 `lockedAmount`（圈存額度）；`commitmentId` 等放在 `extensions`（`Backend/src/api/routes/index.js:870-881`） | **不相容（語意）** | 確認：讀碼 `:870-874`。子審查的 T3-3：locked 由 0 變成 2,000,000、沒有新區塊、`isSettled=false`；T3-6c：三次請求各回 `amount:"2000000"`，單價 100000，憑證仍是 LOCKED、`actualAmount=null` | 標準 server 會記成「已結算 maxCap」 | `amount` 省略或填空字串；其他資料移到 `extra`（S） |
| F1 | Facilitator 路徑 | [CORE] §7：`POST /verify`、`POST /settle`、`GET /supported` | `/v1/x402/{supported,verify,settle}`（`routes/index.js:743,835,848`；`Backend/src/api/server.js:35`） | 相容 | 確認：T3-1、T3-2（base URL 設為 `…/v1/x402`） | — | — |
| F2 | `/supported` | [CORE] §7.3：`kinds`、`extensions`（string 陣列）、`signers`（facilitator 送交易的地址） | `routes/index.js:743-766`；`signers` 放的是 Gateway 附署者；OpenAPI 把 `extensions` 寫成 `items: object`（`Gateway_interface.yaml:586`） | 部分相容 | 確認：T3-1，官方 client 解析成功 | 小 | 附署者改放 `kinds[].extra`，`signers` 填結算送出者；修正 OpenAPI（S） |
| F3 | `/verify` | [CORE] §7.1：唯讀，MUST NOT 提交支付狀態或寫入鏈上；回應欄位見 §5.4 | 只讀資料庫與鏈，符合唯讀（`routes/index.js:771-833`）；成功時多一個頂層 `commitmentId`（`:825`） | 部分相容 | 確認：T3-2c，官方 client 解析後 `commitmentId` 被丟掉 | 小 | 移到 `extra`（S） |
| F4 | `/settle` 的語意 | [CORE] §7.2：持久提交支付狀態；[BS] L17：settle 是保存承諾；[BS-EVM] L436-440：voucher 的 settle 會累計本次費用，重複 settle MUST NOT 重複計費 | settle 等於簽發憑證並圈存 maxCap（`routes/index.js:848-882`），不記錄這次請求的費用；費用要等供應商另外送 UsageReport | 不相容（語意） | 確認：T3-6c | 標準 server 每個請求呼叫一次 settle，費用永遠不會入帳，除非它另外實作 UsageReport | 在綁定中擇一定義（M）：settle 只開立承諾（宣告 `paymentFlow: escrow`，費用以專案擴充回報）；或 settle 接受 `paymentRequirements.amount` 作為本次費用並累計 |
| F5 | settle 重送 | [BS-EVM] L436-440：重複 settle MUST NOT 重複計費；本專案註解與 OpenAPI 宣稱冪等（`routes/index.js:845`；`Gateway_interface.yaml:614`） | 原樣重送未附署的 payload，會被 `_x402Verify` 以 `duplicate_commitment` 拒絕（`routes/index.js:829`） | 部分相容，且與自身文件不一致 | 確認：讀碼；T3-4 | 回應遺失後重試的 server 會以為失敗，但圈存已生效，使用者額度在到期前被佔住 | 同一使用者、同一簽名、憑證已存在時視為重送，回傳同一結果（S） |
| F6 | 錯誤原因代碼 | [CORE] §9：標準代碼列表；scheme 自訂代碼用 `invalid_<scheme>_<network>_…` 前綴；client 依代碼判斷 | `unsupported_version`、`malformed_payload`、`recipient_mismatch`、`expired`、`duplicate_commitment` 等；settle 另用 `e.key.toLowerCase()`（`routes/index.js:866`）；yaml `:600-628` 只寫 string | 部分相容 | 確認：T3-5，只有 `insufficient_funds`、`unsupported_scheme`、`invalid_payment_requirements` 是標準值，簽名錯誤回的是 `malformed_payload` | 標準 server 依代碼採取的動作會失準 | 對映到標準代碼，自訂代碼加前綴，並補 `invalidMessage`／`errorMessage`（S） |
| F7 | verify 不比對 `accepted` | [CORE] §7.1：verify 需驗證 payload 與 requirements | 刻意不採信 payload 自述的 `accepted`（`routes/index.js:767-770`） | 部分相容（安全上沒有問題） | 確認 | client 送錯時不會被告知 | 選擇性加上一致性檢查（S） |
| D1 | Bazaar 發現層 | [CORE] §8：`GET /discovery/resources`、`/discovery/search`；[BAZAAR] L9-20,422-471：資源以 402 的 `extensions.bazaar` 宣告，由 facilitator 編目 | `GET /v1/providers` 回 `{data:[{address,endpointUrl,…}], pagination}`（`routes/index.js:115-127,507-519`）；沒有 accepts、沒有 `extensions.bazaar`；§10.3 建議的 `?format=x402-bazaar` 沒有實作 | 不相容（刻意不同） | 確認：grep 找不到 | 標準代理找不到本專案的供應商 | 提供 `/v1/discovery/resources` 轉接，供應商的 402 加上 `extensions.bazaar`（M） |
| D2 | MCP 傳輸 | `specs/transports-v2/mcp.md` | 沒有實作 | 不支援 | 確認：grep | MCP 代理無法付款 | 有需求時再做（M） |
| D3 | A2A 傳輸 | `specs/transports-v2/a2a.md` | 沒有實作 | 不支援 | 確認：grep | 同上 | 有需求時再做（M） |
| S1 | `exact` 付款方 | [CORE] §6；exact 綁定 | `/x402/external-pay` 固定回 FEATURE_DISABLED（`routes/index.js:884-891`） | 刻意不支援（D10、方案 C） | 確認：T2-2，代理遇到只收 exact 的服務時清楚拒絕，不簽名、不向 Gateway 申請 | 本專案代理不能付給一般 x402 服務 | 維持現狀並在文件中說明，或另做與 Vault 無關的模組（M） |
| S2 | `exact` facilitator | 同上 | 沒有實作 | 不支援 | 確認 | 一般 x402 服務不能用本專案的 Gateway 結算 | 可作為獨立模組（M） |
| S3 | `upto`、`auth-capture` | [UPTO] 等 | 沒有實作 | 不支援 | 確認 | — | 視需求（M） |

### 3.3 互通測試結果

腳本在 `review/2026-11-x402/interop/`，執行方法見同目錄的 `README.md`。測試對象是官方套件 `@x402/*` 2.29.0。

**T1：官方 client 對本專案供應商**（`t1-official-client-vs-project-provider.js`）
- 子審查與主審各跑一次，結果都是 11 項、不符預期 0 項（確認）。
- 1-1a/b/c：官方的 `x402HTTPClient` 與 zod schema 都能解析 402。
- 1-1d：`amount=500000`，`pricePerCall=50000`，相差 10 倍；`resource.url` 是相對路徑；沒有 `paymentFlow`。
- 1-2：只註冊 exact 的官方 client 拋出 `No network/scheme registered for x402 version: 2 which comply with the payment requirements`。只送了 1 次請求，沒有帶付款標頭。
- 1-3：註冊官方 batch-settlement 的 client 選中了同名的 scheme，拋出 `Payment requirements must include a non-zero extra.receiverAuthorizer`；`signTypedData` 被呼叫 0 次。
- 1-3b（推論驗證）：如果 402 補上官方 batch 的欄位，官方 client 會在本機簽出官方 channel 的 deposit（2,500,000）與 voucher（500,000）。簽名只在本機產生，沒有送出。簽名的行為是確認；實際的誤付風險是可能。
- 1-4：Gateway 組出的 PaymentPayload 過不了官方 `PaymentPayloadSchema`，原因是缺 `accepted.maxTimeoutSeconds`。
- 1-5：供應商的 PAYMENT-RESPONSE 經官方解碼為 `success:true, transaction:""`，沒有 `amount`。
- 1-6：格式錯誤的 PAYMENT-SIGNATURE 回 402 `malformed_payment`；標準表格建議 400。

**T2：本專案代理對官方 server**（`t2-project-agent-vs-official-server.js`；anvil 以 chain-id 84532 啟動）
- 子審查與主審各跑一次，結果都是 7 項、不符預期 0 項（確認）。
- 2-0／2-1：本機官方 facilitator 的 `/supported` 列出 exact 與 batch-settlement（帶 `receiverAuthorizer`）。
- 2-2：對只收 exact 的服務，代理回 `NO_ACCEPTABLE_PAYMENT`：簽名 0 次、Gateway 請求 0 次、沒有付款標頭。
- 2-3、2-4：對官方 batch（或 exact 加 batch）的服務，代理回 `VAULT_MISMATCH: the provider expects a different Vault`。沒有誤付，但這個訊息會誤導，真正的原因是 scheme 撞名。

**T3：官方 facilitator client 與 resource server 對 Gateway**（`t3-official-facilitator-client-vs-gateway.js`，使用整合測試 harness）
- 子審查跑了兩次，結果都是 11 項、不符預期 0 項。主審沒有重跑 T3，但以讀碼確認了 P5、F5、P2 依據的程式行為（`routes/index.js:829,870-874`、`credential.js:35-42`）。
- 3-1：官方 `HTTPFacilitatorClient.getSupported()` 解析成功。
- 3-2：verify 與 settle 都能解析。settle 回 `success:true, transaction:"", amount:"2000000"`；verify 回應中的 `commitmentId` 在官方 client 解析後被丟掉。
- 3-3：settle 的實際效果：帳本 locked 由 0 變成 2,000,000；Vault 的 USDC 不變；沒有新區塊；`isSettled=false`。
- 3-4：原樣重送得到 `success:false, duplicate_commitment`；改送已附署的版本則成功，commitmentId 相同，只圈存一次。
- 3-5：錯誤原因代碼的對照見 F6。
- 3-6b：把 Gateway 簽發的 payload 原樣送給官方 server，回 402 `No matching payment requirements`。
- 3-6c：改用 402 的 accepted 之後，三次請求都回 200、`success`、`amount:"2000000"`；帳本仍是同一筆 LOCKED、`actualAmount=null`。

**沒有實測的部分**
- 官方 facilitator 對真實 exact 付款的 verify／settle（需要鏈上的 USDC）。
- 官方 `x402BatchSettlement` 合約（沒有部署到 anvil）。
- MCP、A2A。
- 瀏覽器 CORS。
- T3-6c 之後憑證到期的釋放行為。

**替身**
- T1 以 `checkOnChain` 替身略過附署者的鏈上檢查，只影響 1-5。
- T2 以直接設定欄位略過代理的 `init()`。

### 3.4 自訂 `batch-settlement`：命名、extra 與結算語意

- **規格是否允許自訂 scheme**：允許。[CORE] §6 寫明 scheme 可以擴充，規格沒有登記中心。
- **但一個 scheme 在一個 network 上只有一份綁定**（[CONTRIB] L43-56）。EVM（`eip155:*`）的 batch-settlement 綁定就是 [BS-EVM]，它規定了：
  - 標準合約 `x402BatchSettlement`（L848-858）；
  - 必填的 `extra.receiverAuthorizer` 與 `withdrawDelay`（L116-127）；
  - payload 的型別。
- **本專案用了同一組 `(scheme, network)`**，靠綁定之外的 `extra.vault` 來區分，標準實作分辨不出來（確認）：
  - 官方 client 註冊 batch-settlement 後會選中本專案的 402，在組 channel config 時拋錯（T1-3）；
  - 本專案代理遇到官方 batch 的 402，回 `VAULT_MISMATCH`（T2-3）；
  - 官方 facilitator 與 Gateway 的 `/supported` 都宣告同一個 kind（T2-0、T3-1），一個 resource server 不能同時接兩者。

**信任與結算時點的差異**

| 面向 | exact | 官方 batch-settlement EVM | 本專案 |
|---|---|---|---|
| 價值移動 | 每次請求，settle 時鏈上轉帳 | 先存入鏈上通道；每次呼叫是累計的 voucher；之後批次 claim 再 settle 轉帳 | 先入金到 Vault；Gateway 在鏈下（PostgreSQL 帳本）圈存並附署；每次呼叫在本地累計，可選用會話 Voucher；憑證到期後供應商簽 UsageReport，由 Gateway 每小時送出，或由供應商在寬限期後自行送 `Vault.postSettlement` |
| 賣方的保證 | 已上鏈 | 通道內的鏈上資金，由合約強制 | 資金在 Vault，但「已圈存」只記在 Gateway 的鏈下帳本。結算時使用者 Vault 餘額不足，該筆以 `R_INSUFFICIENT_BALANCE` 被拒（`foundry/src/Vault.sol:345`），依 D22 由供應商承擔。保證取決於 Gateway 的出金簽名政策與 Exit 挑戰（可能，需合約審查確認） |
| 付款方退出 | — | 不需許可的 `initiateWithdraw`／`finalizeWithdraw` | ExitManager（有挑戰期） |
| 有效期 | `validBefore` | voucher 不到期 | 憑證最長 3600 秒，加上寬限期與自行結算時段 |
| 爭議與質押 | 無 | 無 | 有：Dispute、Registry 質押 |
| 需要的簽名 | 付款方 | 付款方 | 付款方加 Gateway 的圈存附署；階段一還要 Gateway 的結算附署 |

**標準工具會不會誤判「已付款」**
- 供應商的 PAYMENT-RESPONSE：在 batch 語意下合法，懂 batch 的 client 不會誤判；只看 `success` 的泛用工具會以為已付款（確認 T1-5）。
- Gateway 的 `/x402/settle`：會誤判（確認 P5、T3-6c）。

### 3.5 `X402_Interface_Design.md` §10 逐條確認

**§10 開頭**
- 「依 coinbase/x402 v2 規格（2026-07 查證）」：部分成立。正式來源已移到 x402-foundation/x402；2026-07 之後，核心規格（paymentFlow、錯誤訊息欄位）與 batch-settlement EVM 綁定（v1.1）都有變動。
- 「舊的 `x402-v1`、自創的 macaroon／l402 scheme 已作廢」：成立，grep 找不到殘留。

**§10.1**
- 「x402 v2 定義三種 scheme」：不成立。目前有四種：exact、upto、batch-settlement、auth-capture。
- 對 batch-settlement 的引文：成立（[BS] L37）。
- 「exact＝每請求即時轉帳（EIP-3009）」：部分成立。exact 另有 Permit2 與 `upfront` 流程。
- **「本專案即為 batch-settlement 的 capital-backed 實作」：不成立。** 官方的 EVM 綁定（2026-05-05）早於該節的查證日期，兩者撞名（確認 T1-3、T2-3）。
- 生命週期對照：
  - Commit 寫「簽發 Macaroon」：部分成立。現在是 LockAuthorization 加 Gateway 的 ECDSA 附署（`Backend/src/core/credential.js:1-11`）。
  - Accumulate 寫「Redis `pending_balance`」：部分成立。現在以 PostgreSQL 為權威（D8），另有會話 Voucher。
  - Redeem 寫「每小時 `postSettlementBatch()`」：部分成立。現在是 `Vault.postSettlement(items)`，逐筆以 macaroonId 記錄（D13），另有供應商自行結算（D14）。
- 綁定必須定義的 7 項：
  - #1 Commitment format「LockAuthorization＋Macaroon」：部分成立，現在是 LockAuthorization 加附署。
  - #2 Verification「Macaroon HMAC＋Caveats」：不成立。現在是 ECDSA 還原加上鏈上 `isValidAttestationSigner`（`Backend/sdk/common/credential.js:61-85`）。
  - #3 Storage「Redis 熱帳本＋PG 權威」：部分成立。PostgreSQL 是權威，Redis 是可重建的投影。
  - #4 Double-spend「`idempotent:settle`＋樂觀鎖＋鏈上 `batchRoot`」：不成立。沒有 batchRoot；鏈上以 `_settlements[macaroonId]` 防重（`foundry/src/Vault.sol:315`）；`src/` 裡找不到 `idempotent:settle`。
  - #5 Expiry：TTL 3600 成立。「逾時自動退款」部分成立：實際是到期、加寬限期、加自行結算時段之後才釋放。
  - #6 Redemption「每小時」：成立。
  - #7 Trust「capital-backed」：部分成立。資金在鏈上，但圈存在鏈下。
- 「7 項全數已具備」：部分成立。內容散見於規格，但沒有寫成 x402 的綁定規格，而且名稱衝突。
- 「架構已合規，只需改 wire format 與 facilitator 端點」：不成立。這兩項都已經改完了，但撞名與語意落差（R5、P2、P5、F4）仍然阻擋互通。
- 「額外提供供應商質押與鏈上爭議仲裁」：成立。

**§10.2**
- wire format 表的「現況（不相容）」一欄已不是現況。`x402Version: 2`、三個 v2 標頭、PaymentRequired 結構、三個 facilitator 端點都已實作。現存的差異是新的：R2、R5、R8、P2、P5、F2、F3、F6。
- 「憑證欄位改為 payload.signature＋payload.authorization」：成立，另多一個 `gatewayAttestation`；`authorization` 的形狀與 exact 不同（P3）。
- 「/verify 回 `{isValid, payer}`」：成立，另多一個頂層 `commitmentId`（F3）。
- 「/settle 回 `{success, transaction:"", network, extensions:{commitmentId}}`」：成立，但另有 `amount` 等於圈存額度，語意錯誤（P5）。
- 「規格明訂 batch-settlement 的 settle 回傳 commitment identifier」：成立（[BS] L17-21）。
- `/supported` 範例的 network `eip155:11155111`：已過時。現在以設定為準，測試網目標是 Base Sepolia（D7）。

**§10.3**
- 「Bazaar 經 CDP facilitator 結算即自動編目（`GET /list`）」：不成立。現在是 `/discovery/resources` 與 `/discovery/search`，由 402 的 `extensions.bazaar` 宣告、facilitator 編目，不限於 CDP。
- 建議的 `/providers?format=x402-bazaar`：沒有實作（確認）。
- Registry 與 Bazaar 的比較表：成立（定性描述）。

**§10.4**
- 「合約無法產生 ECDSA 簽名」：成立。
- 「USDC 的 `transferWithAuthorization` 不支援 ERC-1271」：可能已過時。Circle FiatToken v2.2 為 EIP-3009 加上了合約簽名驗證；這次沒有查證 Base 上 USDC 的版本。結論宜改為「需要重大的合約變更」，而不是「架構上不可能」。
- `executeExternalPayment` 扣款卻沒有付款：已處理。介面已移除（`foundry/src/interface/IPaymentGateway.sol:10`）；PaymentGateway 停用（D10）；`/x402/external-pay` 固定回 FEATURE_DISABLED（方案 C）。

**§10.5**
- batch-settlement 綁定「架構已相容」：不成立（同 §10.1）。
- 服務發現需要橋接：仍成立，沒有做。
- exact facilitator「可加做」：仍成立，沒有做。
- exact 付款方「架構不相容，採方案 C」：成立（T2-2）。
- upto「可加做」：仍成立，沒有做。

**其他文件**：`CODE_REVIEW_2026-10-27.md:103`、`TODO.md:301-308`（TASK-BE-08 兩項未勾選）都寫「自訂綁定、不能宣稱標準相容」，與本報告一致。但官網 about 頁與 `zh-TW.ts:13` 的「沿用 x402」沒有說明 scheme 是自訂的。

### 3.6 與延遲／批次結算提案的比較，以及建議

| 提案 | 模型 | 與本專案的比較 |
|---|---|---|
| PR #426 `deferred`（已關閉，被 #2051 取代） | 付款方在 escrow 裡替特定賣方存款；每次付款是同一個 voucher ID 上累加的離線 voucher；賣方在划算時上鏈兌現 | 最接近本專案。差別在本專案以 Gateway 的鏈下圈存加附署取代逐賣方的 escrow，並多了 Exit、爭議與質押 |
| PR #1145 batch-settlement 母規格（[BS]） | 抽象的 Commit → Accumulate → Redeem；capital-backed 或 credit-backed；每個綁定必須定義 7 項 | §10.1 對照的就是這份。本專案大致具備這 7 項，但必須寫成一份獨立名稱的綁定 |
| #2051 batch-settlement EVM（[BS-EVM] v1.1） | 單向支付通道；累計的 `maxClaimableAmount`；跨通道批次 claim 後 settle；不需許可的提領（15 分鐘至 30 天）；有 TS、Go、Python SDK | 資金按通道隔離，本專案是 Vault 單一帳戶加鏈下圈存；賣方的保證由鏈上強制，本專案依賴 Gateway 帳本與 Exit 挑戰；官方沒有爭議仲裁與質押 |
| upto（[UPTO]） | 單次授權上限、依用量結算、只結算一次 | 本專案的 maxCap → actualAmount 與它相似，但本專案是多次呼叫後一次結算；upto 明文排除多次結算（[UPTO] L66-72） |
| auth-capture | authorize 保留資金，之後 capture／void／refund；過了 capture 期限，付款方可以 reclaim | 概念上最接近「圈存 → 回報 → 釋放」，reclaim 約等於 Exit；差別在本專案的保留在鏈下 |

**建議（整體約 M）**
1. 改用專案自己的 scheme 名稱，例如 `settle402-batch`，與官方 batch-settlement 並列，不要共用名稱。
2. 依官方的 scheme 範本，寫一份本專案的綁定規格，內容取自規格 §3、§4、§15。這份綁定要定義：
   - 7 項綁定定義；
   - `paymentFlow`（建議 `escrow`）；
   - `amount` 的語意（每次請求的最高價格）；
   - settle 的語意與冪等；
   - 加上前綴的錯誤代碼。
3. 修正 R5、P2、P5、F5、F6，各為 S。
4. 移轉期間，供應商與代理同時接受新舊名稱。要一起改的地方：
   - `Backend/sdk/common/credential.js:42`
   - `Backend/src/core/credential.js:79`
   - `Backend/src/api/routes/index.js:775`
   - `Backend/docs/Gateway_interface.yaml:1185`

   歷史證據包（`x402-evidence-v3`）沒有 scheme 欄位，不受影響。
5. 改採官方 batch-settlement EVM 綁定，等於重做架構（L），會失去 Vault、爭議與 Exit 的設計，不建議。
6. 在完成上述修改前，對外說法改為「沿用 x402 v2 的傳輸格式與 facilitator 端點；結算採自訂綁定，與官方 batch-settlement 不相容」。

---

## 4. 執行過的命令與結果

| 命令（工作目錄） | 結果 |
|---|---|
| `git fetch origin && git merge --ff-only origin/FP`；`git log -1`（repo 根目錄） | `3c34640d4a31d74303cdf95434be5f585620f15d`。工作分支以 fast-forward 對齊，沒有 force push |
| `DATABASE_URL=postgresql://ci:ci@127.0.0.1:5432/ci npm ci`（Backend） | exit 0 |
| `npm test`（Backend，內含 `abis:check`、`openapi:check`、單元測試） | 188／188 通過；`openapi:check` 印出「路由與文件一致（42 個端點）」，它實際檢查的範圍見 A-M3 |
| `forge test`（foundry，forge 1.7.1） | 317 通過、0 失敗、4 略過（共 321 項） |
| `npm ci && npm test`（frontend） | 182／182 通過 |
| `NEXT_PUBLIC_API_BASE_URL=https://gateway.invalid/v1 NEXT_PUBLIC_CHAIN_ID=84532 npm run build`（frontend） | Compiled successfully |
| `npm run test:env:up && npm run test:int`（Backend） | 見下方「整合測試」 |
| `forge test --match-contract X402TypesVectorTest`（子審查，輸出不寫入 repo） | 6／6 |
| 單元測試檔：`eip712-vector` 10、`sdk` 35、`credential` 7、`selfsettle` 25、`settlement-tx` 13、`revert-tracker` 7、`indexer-handlers` 2；前端 `protocol.test.mjs` 15（子審查） | 全部通過 |
| `node review/2026-11-x402/checks/vector-check.js`（在 Backend 執行） | 7 個 digest 與後端相同；`prepare typedData.types keys: [ 'LockAuthorization' ]` |
| `DATABASE_URL=postgresql://u:u@127.0.0.1:1/u node ../review/2026-11-x402/checks/highs_repro.js`（在 Backend 執行） | `n - s` 被拒絕；`s = n/2 + 1` 被接受 |
| `node review/2026-11-x402/checks/txpool_check.js` | §17 規則 1～7 符合 |
| `python3 -I review/2026-11-x402/checks/recompute_eval.py Backend` | 評估報告的數字全部重現（差異見 A-D4） |
| 把 prisma 遷移 0000～0010 套到拋棄式 `postgres:16.6-alpine`，再執行 `prisma migrate diff --to-schema Backend/prisma/schema.prisma`（子審查） | 只差兩個 GIN 索引（A-L21） |
| 對 `https://sepolia.base.org` 做唯讀的 `eth_call`／`eth_getCode`／`eth_getStorageAt`（子審查；主審核對了輸出） | A-H1、§2.5 的參數讀值 |
| `git clone` x402-foundation/x402 與 coinbase/x402（scratchpad）；`npm view @x402/core` 等 | §3.1 |
| `cd review/2026-11-x402/interop && npm install`（@x402/* 2.29.0） | 106 個套件 |
| `node run-all.js`（T1＋T2，主審重跑） | T1 11 項、T2 7 項，不符預期 0 項，exit 0，沒有留下 anvil |
| `node t3-official-facilitator-client-vs-gateway.js`（子審查，需要 `test:env:up`） | 11 項，不符預期 0 項 |

**整合測試**：`npm run test:env:up && npm run test:int`（Backend；Docker 的 PostgreSQL 與 Redis 容器，anvil 1.7.1）完整跑了一次，179／179 通過、略過 0 項，結束後沒有留下 anvil 行程。

## 5. 沒能驗證的項目與原因

- **真實錢包**：A-M4(b) 的 `EIP712Domain` 缺漏會不會讓 MetaMask 等錢包簽出錯的簽名，沒有真實錢包可以測試。
- **官方 exact 付款的鏈上 verify／settle**：需要鏈上的 USDC 與送交易，不在授權範圍內。官方 `x402BatchSettlement` 合約也沒有部署到 anvil。
- **測試網上舊合約的實際行為**（A-H1）：只確認了 bytecode 與常數，沒有在鏈上重現舊公式的效果（需要送交易）。
- **A-M2 的 nonce 阻塞**：屬於推論，沒有在真實節點上重現。
- **MCP、A2A、瀏覽器 CORS、主控台各頁的實際畫面**：沒有執行。
- **T3**：主審沒有重跑，以讀碼確認了關鍵行為。
- **Base 上 USDC 的版本**：§3.5 的 §10.4 部分沒有查證是否為 v2.2。

## 6. 移交合約安全審查

以下只列位置與一句話描述，沒有深入分析，也沒有放進 A／B 的結論。

1. `foundry/deployments/84532.json:5-12`：Base Sepolia 上的實作是 FIX_PLAN 修正前的版本，C-1、C-2（Exit 挑戰計算）、C-3、C-4、C-6（爭議與雙簽補償）、C-7（代送同意防重放）都沒有部署。
2. `foundry/src/Vault.sol:443-467`：凍結角色的 `creditUser`、`creditTreasury`、`debitUserToTreasury` 仍然存在。
3. `foundry/src/Vault.sol:493`：`setAuthorizedContract` 可以即時把 `ROLE_EXIT`／`ROLE_DISPUTE` 指派給任意地址。
4. `foundry/src/Dispute.sol:202`：仲裁者就是 owner，manifest 裡沒有獨立的仲裁者欄位。
5. `foundry/src/Registry.sol:274`：`setMinStake` 可以即時調高。
6. `foundry/src/Solver.sol:137`：`sweepUnaccounted` 的範圍需要確認。
7. `foundry/src/Solver.sol:221-228,262-268`：內容相同、狀態已是 SETTLED 或 DIRECT 的入金走直接入帳，平台費會被截斷。
8. `foundry/src/Vault.sol:176`：`depositFor` 不受 pause 影響，緊急時無法完全停止入金。
9. `foundry/src/Vault.sol:320-323`：`MAX_MACAROON_TTL` 沒有在鏈上強制，「Exit 不需挑戰長效憑證」的前提只靠 Gateway 附署金鑰的紀律。
10. `foundry/src/Vault.sol:342-345`：爭議保留額不阻擋結算（規格 §6.3 已列為殘餘風險），建議重新評估上界。
11. `foundry/src/Vault.sol:345`：圈存只存在於鏈下，結算時餘額不足會被拒絕，請確認沒有路徑能讓已附署的圈存在結算前被提領（對照 `ExitManager.sol:18` 的挑戰期條件）。
12. `foundry/src/Vault.sol:317`：鏈上只檢查 `amount ≤ maxCap`，不驗證會話 Voucher（規格 §15 已揭露），請確認爭議流程對「回報金額超過最後一張 Voucher」的處理與文件一致。
