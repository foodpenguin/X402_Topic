# 合約審計報告判定（2026-12-03）

> 對象：`foundry/.solidity-auditor/runs/20261203-110609/full-report.md`（AI 審計，22 項發現、18 條線索，信心門檻 75）。
> 方法：逐項對照 `foundry/src` 目前的工作區版本（含尚未提交的支出委託），能重現者寫成 Foundry PoC。PoC 通過代表「行為確實存在」，是否構成漏洞另依前提與設計判定。
> PoC：`foundry/test/audit/AuditMandate.t.sol`（3）、`AuditDispute.t.sol`（16）、`AuditVaultSolver.t.sol`（20），全部通過。只是單元測試，不是真實鏈上整合。
> 判定之後依使用者決定修改了合約，結果見第 4 節。第 1～3 節保留判定當時的內容（PoC 已改成修正後行為的回歸測試）。

## 1. 總表

判定：成立／部分成立（成立但前提嚴格或影響小）／設計如此／不成立。

| # | 位置 | 判定 | 嚴重度 | 一句話 |
|---|---|---|---|---|
| 2 | ExitManager（委託） | 成立 | 中 | 擁有者用自己的陷阱委託搶先挑戰供應商手上「本人簽」的憑證，用完額度後提早釋放，供應商的挑戰失效 |
| 3 | ExitManager（委託） | 部分成立 | 中 | 報告「領走全部」不成立；被略過的憑證上限大於已保留額時才保留不足 |
| 1 | Dispute | 成立 | 中 | 供應商與自己的分身做假結算後自報雙簽，把質押與保留餘額轉給分身，罰沒為 0 |
| 6 | Dispute | 成立 | 中 | 與第 1 項同類：供應商對分身的爭議不回應，`autoResolve` 先抽乾質押 |
| 5 | Dispute | 成立 | 低～中 | 爭議逾時結案與解除質押在同一筆交易，雙簽受害者的延後補償落空 |
| 4 | Vault 爭議退款 | 部分成立 | 低 | 單純爭議退款不會越過自己的保留額；只有雙簽補償會吃到別筆爭議的保留 |
| 10 | Dispute `_owed` | 部分成立 | 資訊～低 | 極大金額可讓計算溢位，但任何真實的較低證明就會覆蓋 |
| 13 | Dispute | 部分成立 | 資訊 | 罰沒為 0 仍標記已處罰；舊質押當時已被補償用完 |
| 18 | Vault 每日出金上限 | 部分成立 | 低 | 固定時間窗，跨重設點可提約 2 倍；註解寫「滑動」與程式不符 |
| 21、22 | Vault 出金 | 部分成立 | 低 | 需要出金簽名金鑰＋使用者先前的請求簽名；錢只回到使用者自己 |
| 17 | Solver | 部分成立（已揭露） | 低 | 價差已揭露；未用完的 `maxFee` 也歸 Solver，規格沒寫 |
| 14、15、19 | ExitManager／Vault（委託） | 設計如此（已揭露） | 資訊 | 委託額度部分用掉時保留過多（規劃 R3 合約 M-4，決定 6）；不造成損失 |
| 7 | Vault 結算 | 設計如此 | 資訊 | 結算刻意可動用爭議保留額（規格 §6.3）；報告修法會讓無辜供應商的結算失敗 |
| 8 | ExitManager | 設計如此 | 資訊 | 需要 Gateway 在 Exit 進行中附署；誠實 Gateway 拒絕簽發 |
| 9、16、20 | 入金不受 pause 影響 | 設計如此 | 資訊 | 規格 §3、§13.6 明訂；報告修法會讓 Vault 暫停時爭議無法結案 |
| 11 | Dispute 退款含手續費 | 設計如此 | 資訊 | 退款等於使用者付的毛額，手續費由供應商承擔；預設費率 0 |
| 12 | Dispute 爭議中罰沒 | 設計如此 | 低 | 既有測試 C4 明訂；報告修法反而讓罰沒可被逃避 |

線索：

| 線索 | 判定 | 說明 |
|---|---|---|
| 使用者等於供應商的自我結算 | 與第 6 項同類 | 可繞過 7 天解除質押冷卻；用分身也能做到，單擋 `user == provider` 只是表面 |
| 質押被扣後不能補足 | 功能缺口（低） | 只能解除質押（7 天）再重新註冊；可加 `topUpStake` |
| 分頁 `offset + limit` 溢位 | 成立（資訊） | 只是 view 函式 panic，repo 內沒有呼叫者 |
| 部分 Exit 顯示可領 0 | 設計如此 | `claimable` 只供顯示，挑戰程式不讀它 |
| 附署者被撤銷後挑戰卡到期限 | 部分成立（資訊） | 最多卡到結算期限，資金不會遺失 |
| 本人簽挑戰缺 uint96 與 provider 檢查 | 不成立 | 需要使用者簽名＋Gateway 附署；溢位整批 revert |
| 提高 `_minStake` 不停用既有供應商 | 設計如此 | 既有供應商沿用舊門檻 |
| Solver 費用捨入、`destinationCaller`、出金事件互換 | 設計如此／資訊 | 規格 §12.4、§12.8、CP-7 已記載；事件互換不影響帳本 |
| 小額結算手續費捨入為 0 | 不成立 | 預設費率 0；金額低於 gas 成本 |

## 2. 需要決定的修法

### 2.1 委託的 Exit 挑戰（第 2、3 項）

兩項的共同前提：被挑戰的憑證必須在 Exit 發起後才簽發（結算期限不早於 `claimableAt`），誠實的 Gateway 不會簽發，所以只在 Gateway 落後或被入侵時出現。但挑戰機制本來就是為這種情況設計，所以應該修。

根因：
- Gateway 的附署只涵蓋授權內容，不涵蓋簽名者，同一份授權可以同時有擁有者本人與委派金鑰兩種簽名；挑戰卻依「先到的簽名」決定歸屬（第 2 項）。
- 額度上限以「略過」處理，先到的挑戰佔住額度（第 3 項）。

選項：

| | A. 簡化（建議） | B. 保留額度上限並修正 |
|---|---|---|
| 做法 | 委派挑戰比照本人簽的挑戰保留全額；拿掉額度上限與「額度用完」的略過與提早釋放；保留「撤銷後超出界線」的略過與提早釋放 | 委託的保留額改為 `min(未釋放上限加總, totalCap)`（不再略過）；擁有者簽名可把已綁進委託的挑戰移出；拿掉「額度用完」的提早釋放 |
| 第 2 項 | 消除：綁進陷阱委託的挑戰只能在結算、到期或撤銷超出界線時釋放；誠實憑證的 `expiresAt` 不會超出撤銷界線 | 消除（需供應商在 `claimableAt` 前用本人簽名移出） |
| 第 3 項 | 消除 | 消除 |
| 代價 | Gateway 與委派金鑰同時被入侵時，灌入的挑戰可凍結整個 Exit 金額，直到擁有者撤銷委託（超出界線者立即可釋放，界線內者最多約 5 小時） | 程式較複雜（釋放時重算上限、移出的計帳）；Gateway 的挑戰程式要跟著改 |
| 合約大小 | 減少 | 增加（Vault 只剩約 1.8 KB） |

報告的修法 B（把憑證上限截到剩餘額度）不建議：釋放其他挑戰後會再出現保留不足。

另外建議（不改合約）：供應商 SDK 驗證憑證時拒絕 `expiresAt > 現在 + MAX_MACAROON_TTL` 的憑證（目前只檢查已過期），並在使用者有進行中的 Exit 時拒收新憑證。

### 2.2 爭議與雙簽補償（第 1、4、5、6 項，既有合約）

根因：供應商的 Registry 質押與 Vault 餘額是同一個賠付池，誰先觸發補償路徑誰先拿；鏈上分不出真正的受害者與供應商自己的分身。目前靠 Gateway 的曝險上限（D6，鏈下）限制損失。規格 §6.3 只揭露了「保留額可能被結算移走、以質押兜底」，沒有揭露質押本身可以被抽乾。

建議修法（由小到大）：
1. 第 5 項：`_close` 結案時立即支付已證明的雙簽補償（報告修法正確）。
2. 第 4 項：`executeDisputeRefund` 改用可用餘額（`_availableOf`），`previewResolution` 同步修正。
3. 第 1 項：從質押支付的雙簽補償，比照 `completeUnstake` 的條件（沒有進行中爭議、最後一筆結算後已過爭議窗口）延後到可領取；報告修法（只看進行中爭議數）不夠。代價：真正的受害者最多要等 72 小時才拿到質押支付的部分。
4. 第 6 項：較難，選項有「`autoResolve` 從質押支付也套用第 3 點的條件」或「接受並寫進規格 §6.3 與 D6 的揭露」。報告修法（有其他爭議就拒絕）會讓兩筆爭議互相卡死，不可採用。

### 2.3 低風險項目

| 項目 | 建議 |
|---|---|
| 第 18 項 | 至少修正註解為「固定時間窗」；要嚴格就改兩段式或線性回補 |
| 第 21、22 項 | 不建議報告的修法（改函式參數）；較好的做法是把出金請求的 digest 放進 `WithdrawProof`（型別變更，配合測試網重新部署）；或不改合約，寫進規格 §13.6 的殘餘風險 |
| 第 17 項 | 規格 §12.8 補一句「未用完的 `maxFee` 也歸墊付的 Solver」，或改成退給使用者 |
| 第 10 項 | 報告修法正確且安全，可順手做 |
| 分頁溢位 | 順手修：`end = limit > total - offset ? total : offset + limit` |
| 質押補足 | 功能需求，另議 |

## 3. 已知限制

- AI 審計不保證完整；本次判定也只涵蓋報告列出的項目。
- PoC 只在 Foundry 單元測試環境執行；第 2、3 項的前提（Exit 後仍被附署的憑證）沒有在 Gateway 實際重現。
- `forge` 每次執行都印出「Missing dependencies」並嘗試 clone `openzeppelin-contracts-upgradeable` 失敗；`lib/` 已存在，編譯與測試正常，沒有產生 git 變更。

## 4. 修法結果（2026-12-03）

使用者決定：委託挑戰採選項 A；爭議修第 1、4、5 項，第 6 項寫進規格揭露。實作時另外做了第 10、13 項（原因見下）。只經 Foundry 單元測試與本機整合測試驗證，測試網尚未重新部署。

| # | 修法 | 位置 |
|---|---|---|
| 2、3 | 委派挑戰保留全額 `maxCap`，拿掉委託層級的額度上限（`_outstandingByMandate`、`getOutstandingByMandate`、略過原因 2）；只略過「已撤銷且超出撤銷界線」與「額度已用完」；提早釋放只剩「已撤銷且超出界線」；`delegatedChallengeView` 不再回傳 `totalCap` | `ExitManager._challengeOne`、`_release`；`Vault.delegatedChallengeView`、`mandateReleasable` |
| 4 | 爭議退款與雙簽補償只動用可用餘額（扣除其他爭議的保留額）；`previewResolution` 同步 | `Vault.executeDisputeRefund`、`Dispute.previewResolution` |
| 5 | 爭議結案時一併支付已證明的雙簽補償 | `Dispute._close` |
| 1 | 質押支付的雙簽補償要等到沒有進行中的爭議、且最後一筆結算後已過 72 小時（與 `completeUnstake` 相同）；餘額部分立即支付。罰沒以「質押 − 尚未付清的應補」計算，受害者優先於國庫 | `Dispute._compensate`、`_stakeCompensationOpen`、`_slashForEquivocation` |
| 10 | `_owed` 先比較再相加。第 5 項讓結案也會計算應補，不修的話天文數字的自簽回報會讓爭議無法結案 | `Dispute._owed` |
| 13 | 實際罰沒額為 0 時不標記為已罰沒。第 1 項讓「應補 ≥ 質押」時罰沒為 0 變得常見，不修會永久免除罰沒 | `Dispute.slashEquivocation` |
| 6 | 不改合約，寫進規格 §6.3 的殘餘風險：質押是所有使用者共用的賠付池，分身爭議的 `autoResolve` 仍可動用質押；上限是 Gateway 的曝險上限（D6，鏈下） | `Protocol_Spec_v3.md` |

第二輪（使用者同意依建議處理待決事項）：

| 項目 | 處理 | 位置 |
|---|---|---|
| 質押補償與解除質押的競態 | Dispute 記錄延後中的質押補償筆數（事件 `StakeCompensationDeferred`），`Registry.completeUnstake` 要求為 0（`Registry__PendingCompensation`）；任何人呼叫 `claimEquivocationCompensation` 即可清除 | `Dispute._setStakeCompDeferred`、`Registry.completeUnstake` |
| 分頁溢位 | `end` 以 `limit > total − offset` 判斷 | `Registry.getActiveProviders`、`Solver.getAuthorizedSolvers` |
| 第 18 項 | 只改註解為固定時間窗，規格 §13.5 揭露 | `Vault._checkDailyLimit` |
| 第 21、22 項 | 不改合約（型別變更配上低嚴重度不划算），規格 §13.5 揭露 | `Protocol_Spec_v3.md` |
| 第 17 項 | 規格 §12.8 補上「未用完的 `maxFee` 歸墊付的 Solver」 | `Protocol_Spec_v3.md` |
| 供應商 SDK | 拒收 `expiresAt` 超過「現在 + `MAX_MACAROON_TTL`」的憑證；選用的鏈上檢查拒收付款人有進行中 Exit 的憑證 | `Backend/sdk` |
| 質押補足 | 功能需求，未做 | |

已知的殘餘：
- 延後中的質押補償只在有人觸發補償（舉證、領取或爭議結案）時記錄；憑證在舉證之後才上鏈時，要有人在上鏈後 72 小時內呼叫一次 `claimEquivocationCompensation`，否則解除質押不會被擋（只剩 7 天冷卻的時間差，前提是 Gateway 誠實）。
- 委派挑戰保留全額後，Gateway 與委派金鑰同時被入侵時，灌入的挑戰可保留整筆 Exit 金額到結算期限或擁有者撤銷委託為止（不造成損失）。
- （已修）`previewResolution` 也模擬結案時附帶的雙簽補償（測試 `test_previewResolution_includesCloseCompensation`）。

連帶修改：Gateway `exitChallenger` 拿掉額度預測、延後與釋放流程；Indexer 註解；規格 §3、§5.1、§6.2～§6.4、§11，`AGENT_MANDATE_PLAN` §4.6 與 AC-3，`X402_Interface_Design.md`，`Provider_Guide_v3.md`；storage layout 快照與 ABI 重新產生。

