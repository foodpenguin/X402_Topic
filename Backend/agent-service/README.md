# agent-service：代管的代理服務（身分層與付款層）

規劃見 [AGENT_APPROVAL_PLAN_2026-12.md](../../AGENT_APPROVAL_PLAN_2026-12.md)（第 2、3、5、6、7、9 節）與 [AGENT_MANDATE_PLAN_2026-12.md](../../AGENT_MANDATE_PLAN_2026-12.md)（規劃（二）：支出委託與自主付款；本目錄實作其第 6 節與驗收 AC-2、AC-5、AC-6、AC-10、AC-16 的代理服務端，見「支出委託與自主付款」一節）。
本目錄是營運方代管的 MCP server（Streamable HTTP 加 OAuth 2.1）：Claude（claude.ai、Claude Desktop、Claude Code）連線提出付款請求，擁有者在網頁主控台以 SIWE 登入、同意 OAuth 授權，並**逐張憑證以錢包簽名**核准付款。

已完成：
- 身分層：SIWE 登入、OAuth 授權伺服器（DCR、PKCE、refresh 輪替、撤銷）、`/mcp`（無狀態）。
- 付款層（A1a 的服務端、A1b 的權杖綁定、A1c 的證據部分）：待簽請求的狀態機與主控台 API、十個 MCP 工具、資料庫版的 SDK 會話 store（加密保存）、信封加密、同一張憑證的 PostgreSQL advisory lock、啟動恢復、撤銷時停用會話、證據保存與金鑰銷毀、疲勞轟炸限額。
- 支出委託與自主付款（規劃（二）第 6 節）：主控台的委託 API（產生委派金鑰、列表、丟棄）、每個 OAuth 客戶端的自主旗標、`paid_call` 的自主路徑與沿用檢查、委託的維護（啟用、撤銷、到期、沒登記）、證據包 v2。
- 還沒做：Web Push 本身（`src/push/`，另一位同事；本層只有 `notifier` 介面與 `PushSubscription` 資料表）、主控台前端、部署（Windows 服務、Tunnel、備份）、MCP tasks／SDK v2。見最後一節。

## 邊界

- **不持有擁有者的金鑰**。這個服務沒有任何擁有者的私鑰；它只持有每張憑證的**會話金鑰**（只能簽 Voucher，每租戶以資料金鑰加密保存，期限到就銷毀）。託管的 Agent 沒有 signer：沒有擁有者的簽名，任何路徑都開不出憑證、付不出錢。**唯一的例外是支出委託**（擁有者簽了委託、登記、並在主控台把這個客戶端設為自主）：服務另外持有每份委託的**委派金鑰**（`DelegateKey`，信封加密；只能簽開新會話時的 `LockAuthorization` 與 `SessionKey`，合約強制單張上限、總額、期限與撤銷），而且只有 `agentFactory.forMandate` 一條程式路徑會解密它，見「支出委託與自主付款」。
- **不引用 `Backend/src`**（Gateway 的程式）。引用 `Backend/sdk`（`sdk/agent`、`sdk/common`，付款流程用）。`test/boundary.test.js` 會檢查。
- Gateway 與合約不依賴本服務；本服務不改合約與協議。
- 獨立的 `package.json`、`package-lock.json`、Prisma schema 與資料庫（與 Gateway 的 `x402_*` database 分開，各有自己的帳號）。
- 監聽位址固定是 `127.0.0.1`（不可設定），埠在作業系統臨時埠範圍（49152–65535）之外。對外一律經 Cloudflare Tunnel。
- 主控台 API 只接受 `Authorization: Bearer`，**不使用 cookie**；CORS 只允許 `CONSOLE_ORIGIN`。

## 設定（環境變數）

| 變數 | 必填 | 預設 | 說明 |
|---|---|---|---|
| `PUBLIC_BASE_URL` | 是 | | 對外網址，只能是 origin，例如 `https://agent.example.com`（只有 localhost／127.0.0.1 可以用 http） |
| `MCP_RESOURCE_URL` | | `${PUBLIC_BASE_URL}/mcp` | MCP 資源網址（必須與 `PUBLIC_BASE_URL` 同 origin 且有路徑）。metadata 的 `resource` 原樣等於它；`/mcp` 掛在它的路徑上 |
| `CONSOLE_ORIGIN` | 是 | | 主控台的 origin（SIWE 的 domain 與 uri、CORS 都以它為準） |
| `CONSOLE_AUTHORIZE_URL` | 是 | | 主控台的授權頁，必須與 `CONSOLE_ORIGIN` 同 origin、不含查詢；`/oauth/authorize` 會轉址到 `<此網址>?request=<id>` |
| `DATABASE_URL` | main() 必填 | | 代理服務專用的 PostgreSQL database |
| `CHAIN_ID` | | `84532` | SIWE 訊息的 Chain ID 必須等於它（Base Sepolia） |
| `PORT` | | `4040` | 必須 ≤ 49151。現有服務的埠：Gateway 3001、前端 3000、供應商 4021／4022、Postgres 25432、Redis 26379（測試 15432／16379） |
| `CLIENT_IP_HEADER` | | 空 | 限流用的用戶端 IP 來自哪個標頭（經 Cloudflare 時用 `cf-connecting-ip`）。只有連線來自本機時才採用 |
| `SIWE_NONCE_TTL_SECONDS` | | 600 | |
| `SIWE_MAX_MESSAGE_AGE_SECONDS` | | 600 | 訊息的 Issued At 距今不得超過這個值 |
| `CONSOLE_SESSION_TTL_SECONDS` | | 7200 | 主控台 Bearer 權杖的有效期（2 小時）。**不續期**：使用權杖不會延長期限，過期後主控台要重新 SIWE（見「主控台登入權杖的期限」） |
| `AUTH_REQUEST_TTL_SECONDS` | | 600 | 待同意的授權請求 |
| `AUTH_CODE_TTL_SECONDS` | | 300 | 授權碼 |
| `ACCESS_TOKEN_TTL_SECONDS` | | 3600 | |
| `REFRESH_TOKEN_TTL_SECONDS` | | 2592000（30 天） | |
| `MAX_CLIENTS` | | 10000 | 動態註冊的客戶端總數上限。額滿時先回收「從沒兌換過、註冊超過 1 小時」的客戶端，還是滿才拒絕 |
| `UNUSED_CLIENT_TTL_SECONDS` | | 86400（24 小時） | 註冊後從沒成功兌換過授權碼的客戶端，超過這個秒數由 `cleanup()` 清掉（最小 600） |
| `RATE_LIMIT_REGISTER_MAX`、`_AUTHORIZE_MAX`、`_TOKEN_MAX`、`_REVOKE_MAX`、`_SIWE_MAX` | | 60／120／300／120／60 | 每個視窗（register 與 authorize 10 分鐘，token 與 revoke 1 分鐘，siwe 10 分鐘）每個 IP 的上限；IPv6 以 /64 計（見「限流」） |
| `RATE_LIMIT_APPROVALS_MAX` | | 240 | 主控台待簽請求 API：每個擁有者每分鐘的呼叫數 |

付款層的設定（`main()` 一律要求前五項；單元測試只測身分層時可以不給）：

| 變數 | 必填 | 預設 | 說明 |
|---|---|---|---|
| `MASTER_KEY_FILE` | 是 | | 主金鑰檔（32 位元組，十六進位或 base64）。**沒有或讀不到就拒絕啟動**。產生：`npm run gen:master-key -- <路徑>`（權限 0600、不覆蓋已存在的檔案）。備份要與資料庫備份分開存放 |
| `GATEWAY_URL` | 是 | | Gateway 的 API 位址（含 `/v1`）。只有 loopback 可以用 http |
| `RPC_URL` | 是 | | 唯讀 RPC（讀 Registry 與 Vault）。啟動時核對鏈 ID 等於 `CHAIN_ID` |
| `VAULT_ADDRESS`、`REGISTRY_ADDRESS` | 是 | | 代理信任的部署（SDK 不從 Gateway 取得合約位址） |
| `CONSOLE_APPROVAL_URL` | | `<CONSOLE_ORIGIN>/approvals` | 主控台核准頁；`approval_required` 附的連結是 `<此網址>?id=<請求編號>`。必須與 `CONSOLE_ORIGIN` 同 origin |
| `PENDING_REQUEST_TTL_SECONDS` | | 900 | 待簽請求有效期 |
| `APPROVAL_WAIT_SECONDS` | | 90 | `paid_call` 在同一個 POST 內最多等待簽名的秒數（0–180） |
| `SSE_KEEPALIVE_SECONDS` | | 20 | 回應串流的保活間隔（必須遠低於 Cloudflare 的 125 秒） |
| `DEVICE_LOCK_SECONDS` | | 300 | 裝置鎖定到 prepare 完成的期限 |
| `DELIVER_WINDOW_SECONDS` | | 600 | 憑證簽發後，交付 SessionKey 的期限 |
| `MAX_PENDING_PER_FAMILY`、`MAX_PENDING_PER_OWNER` | | 3／10 | 進行中的待簽請求上限（防疲勞轟炸） |
| `MAX_CREATED_PER_FAMILY_PER_HOUR`、`MAX_CREATED_PER_OWNER_PER_HOUR` | | 20／30 | 每小時建立的請求數上限 |
| `CALL_TIMEOUT_MS` | | 60000 | 對供應商的單次呼叫逾時（也是持鎖的最長時間） |
| `RESULT_RETENTION_SECONDS` | | 7200 | 結果內容保存期限（至少 3600） |
| `REQUEST_RETENTION_SECONDS` | | 604800 | 已結束的請求列（不含內容）保留多久才刪除 |
| `SESSION_KEY_GRACE_SECONDS` | | 900 | 會話金鑰在 `expiresAt` 加上這個寬限後銷毀（與 Gateway 的 `REPORT_GRACE_SECONDS` 預設相同） |
| `MAX_RESULT_CHARS` | | 100000 | 單一工具結果的字元上限（claude.ai 約 150,000） |
| `GATEWAY_BALANCE_TTL_MS`、`GATEWAY_META_TTL_MS` | | 5000／60000 | 對 Gateway 的讀取快取 |
| `LOCK_POOL_MAX` | | 20 | advisory lock 專用連線池：全服務同時在途的「最外層」持鎖呼叫數上限（巢狀的鎖共用外層的連線，不另占；每個在途的付費呼叫占 1 條） |
| `QUOTE_RATE_PER_MINUTE` | | 30 | 每個授權家族每分鐘的探測次數（探測會對供應商端點發請求） |
| `ALLOW_HTTP_PROVIDERS` | | false | 允許連往 http 的供應商端點；正式環境維持 false |
| `MAX_PRICE_PER_CALL`、`MAX_CAP_PER_SESSION`、`CALLS_PER_SESSION`、`MIN_PROVIDER_STAKE`、`MAX_EXACT_AMOUNT` | | 1 USDC／5 USDC／10／0／1 USDC | 預算政策（USDC 最小單位）。由程式強制，Claude 無法調高 |
| `DELEGATED_TTL_SECONDS` | | 600 | 委派簽名的憑證有效期（60–900；Gateway 的 `MACAROON_DELEGATED_MAX_TTL` 預設上限 900）。自主路徑沒有人工簽名的延遲，所以比每張確認的 1200 秒短（規劃（二）§10 第 2 點） |
| `MANDATE_CACHE_TTL_MS` | | 5000 | 對 Gateway 的委託（`GET /mandates`、`/mandates/{hash}`）與政策（`GET /policies/{hash}`）讀取的快取（上限 30000）。只快取 200；錯誤與 404 不快取。**緊急停用傳到沿用中的委託會話的延遲上限就是這個值**（新憑證由 Gateway 立即拒絕） |
| `MANDATE_REGISTER_GRACE_SECONDS` | | 900 | `registerBy` 之後再等多久才把「沒看到登記」的 PREPARED 金鑰退役（`not_registered`）。Indexer 看到鏈上登記要時間（`safe` 區塊），太早退役會讓剛登記的委託永遠失去金鑰 |

啟動：`PUBLIC_BASE_URL=... CONSOLE_ORIGIN=... CONSOLE_AUTHORIZE_URL=... DATABASE_URL=... node src/server.js`。

資料庫：`npx prisma migrate deploy`（依序套用 `prisma/migrations/0001_init`、`0002_payments`、`0003_revoked_families`、`0004_allowlist` 與 `0005_mandates`；0003 只新增 `OAuthRevokedFamily` 一張表，不動既有資料表，不需要回填。**0005 是純新增**：`AgentSession` 加三個欄位（`delegated` 預設 false、`signerAddress`、`mandateHash` 預設 NULL，既有的憑證原樣保留、仍是擁有者本人簽的）與三張新表 `DelegateKey`、`OwnerClientMode`、`MandateDailyCalls`；不改寫任何既有資料列，不需要回填，回滾就是 DROP 這三張表與三個欄位）。`0001_init` 以 `prisma migrate diff --from-empty --to-schema prisma/schema.prisma --script` 產生；與 Gateway 的 baseline 不同，這份 SQL 刪掉了開頭的 `CREATE SCHEMA IF NOT EXISTS "public"`（服務帳號不需要建立 schema 的權限）。`0002_payments` 以 `prisma migrate diff --from-schema <0001 當時的 schema.prisma> --to-schema prisma/schema.prisma --script` 產生（不需要 shadow database），只新增資料表，不動 0001 的任何東西；套用後以 `prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma` 確認資料庫與 schema 一致（空的 migration）。

每條連線都強制 session 時區為 UTC（`src/db/pool.js` 的 `pgAdapterConfig`，是 `Backend/src/core/db.js` 的獨立實作；原因見該檔註解與 2026-12-01 的時區事故）。

## 端點

### OAuth 2.1 授權伺服器

| 端點 | 說明 |
|---|---|
| `GET /.well-known/oauth-authorization-server` | RFC 8414 metadata |
| `GET /.well-known/oauth-protected-resource`、`/.well-known/oauth-protected-resource/mcp` | RFC 9728；`resource` 完全等於 `MCP_RESOURCE_URL`，`authorization_servers` 只有一個 |
| `POST /oauth/register` | RFC 7591 DCR，只收公開客戶端（`token_endpoint_auth_method: none`） |
| `GET /oauth/authorize` | 驗證參數、存成待同意的請求，302 轉址到 `CONSOLE_AUTHORIZE_URL?request=<id>` |
| `POST /oauth/token` | `authorization_code`（PKCE S256）與 `refresh_token`（輪替） |
| `POST /oauth/revoke` | RFC 7009 |

redirect_uri 白名單（DCR 時檢查，授權時 SDK 再比對）：`https://claude.ai/api/mcp/auth_callback` 完全相符，或 `http://localhost:<任意埠>/...`、`http://127.0.0.1:<任意埠>/...`；其他一律拒絕。

### 主控台 API（Bearer）

| 端點 | 說明 |
|---|---|
| `GET /console/siwe/nonce` | 發單次使用的 nonce，並回傳要簽的 `domain`、`uri`、`chainId`、`version`，以及伺服器時間 `serverTime`（ISO 8601，UTC，毫秒）。使用者電腦的時鐘不準時，主控台以 `serverTime` 組 Issued At，再加上有效期組 Expiration Time（見「主控台登入權杖的期限」） |
| `POST /console/siwe/verify` | 驗證 EIP-4361 訊息與簽名（`{ message, signature }`），成功回傳 Bearer 權杖 |
| `GET /console/me`、`POST /console/logout` | 目前的登入身分、登出 |
| `GET /console/oauth/request/:id` | 讀取待同意的授權請求（客戶端名稱標示不可信） |
| `POST /console/oauth/consent` | `{ request_id, approve, autonomous? }`；回傳 `{ redirect_url }`，主控台讓瀏覽器前往該網址（含 `code` 或 `error`，`state` 原樣帶回）。`autonomous`（boolean，預設 false）：同意時一併決定這個客戶端是否可以在委託額度內自主付款（只有 `approve: true` 時記錄；不是 boolean → 400） |
| `GET /console/clients` | 這個擁有者授權過的客戶端，依 redirect 主機與建立時間辨識；每項另有 `autonomous: boolean` |
| `POST /console/clients/:id/revoke` | 撤銷這個擁有者在該客戶端的全部權杖（自主旗標一併清掉） |
| `POST /console/clients/:id/autonomous` | `{ enabled: boolean }` → 200 `{ ok: true, autonomous }`；非 boolean 400；擁有者沒有授權過這個客戶端（或它已被撤銷而要開啟）404 `not_found`。立即生效（付款流程每次都讀旗標），不需要重新授權；沒有付款層的應用回 501 |
| `POST /console/mandates/prepare` | `{ maxPerLock, totalCap, validAfter, expiresAt, registerBy }`（金額十進位字串、時間 Unix 秒）。擁有者來自工作階段。產生新的委派金鑰（每次新的、永不重用）與隨機 `salt`、以 domain A 算 `mandateHash`、以委派金鑰簽 `DelegateAcceptance`、金鑰以擁有者的資料金鑰信封加密存放。**201** `{ mandate, mandateHash, delegateSignature }`。驗證失敗 400 `invalid_mandate`（`error_description` 以欄位名稱開頭）；同一擁有者已有 3 份 PREPARED（未登記、未過 `registerBy`）409 `too_many_prepared`。前端必須自己重算 `mandateHash`、核對 `mandate.owner` 是已連線的錢包、驗證 `delegateSignature` 還原成 `mandate.delegate`，才請錢包簽名；**絕不簽服務給的 typed data** |
| `GET /console/mandates` | `{ mandates: [{ mandateHash, delegateAddress, mandate, status（PREPARED｜ACTIVE｜RETIRED）, retiredReason, todayCalls, createdAt, activatedAt, retiredAt }] }`，新的在前、最多 50 筆。回傳前先與 Gateway 同步狀態（讀不到不影響列表）。`todayCalls` = 這份委託今天（UTC）的付費呼叫次數 |
| `POST /console/mandates/:hash/retire` | 永久丟棄委派金鑰（密文清成 NULL、RETIRED、`retiredReason: owner_retired`），並停用這份委託綁定的會話。冪等：200 `{ ok: true, status: "RETIRED" }`；別人的或不存在的 404。**不在鏈上撤銷**（前端在成功撤銷之後、或丟棄未登記的草稿時呼叫它） |
| `GET /console/allowlist` | 收款對象白名單（`src/allowlist/`）：`{ entries: [{ id, kind, value, label, createdAt }] }`，依建立時間由舊到新；只存與驗證，付款流程不強制，不需要付款層 |
| `POST /console/allowlist` | `{ kind: "address" | "url", value, label? }`；位址存成 EIP-55 校驗和（混合大小寫須通過校驗），網址只存 `URL.host`（小寫、punycode、非預設埠才帶埠，拒絕帳密與非 http(s)）；`label` 最多 32 字元。新增回 201 `{ entry, created: true }`，已存在則更新暱稱回 200；每人最多 200 筆（409 `allowlist_full`）；輸入不合法 400 `invalid_request`；與 `/approvals` 共用每擁有者限流 |
| `POST /console/allowlist/:id/delete` | 刪除一筆（CORS 只開 GET／POST，所以用 POST）：200 `{ ok: true, removed: true }`；不存在或是別人的 404 `not_found` |

### MCP

`POST /mcp`（Streamable HTTP，無狀態：每個請求建立一個 server 與 transport）。沒有或無效的權杖一律回 401，標頭為 `WWW-Authenticate: Bearer resource_metadata="<PUBLIC_BASE_URL>/.well-known/oauth-protected-resource/mcp"`（沒帶權杖時不含 `error`；其他情況另含 `error="invalid_token"`）。`GET`、`DELETE` 回 405。

身分只來自權杖，工具不接受任何參數指定擁有者或客戶端：請求上下文是 `{ ownerAddress, clientId, tokenId, familyId }`（`src/mcp/tools.js` 的 `contextFromAuthInfo`）。**所有範圍都以 `familyId` 為界**（見「設計重點」）。沒有付款設定（`createApp` 沒有傳 `payments`）時只有佔位工具 `wallet_status`，供只測身分層的單元測試使用。

#### 工具（付款層，`src/mcp/paymentTools.js`）

金額一律是 USDC 最小單位的數字字串（6 位小數）。工具錯誤是 `isError: true`，內容 `{ "error": { "code", "message", ...} }`。供應商回傳的內容一律包在 `untrusted_content`（含 `notice`、`truncated`、`total_chars`、`content`），上限 `MAX_RESULT_CHARS`；總長度另有 145,000 字元的硬上限。

| 工具 | 輸入 | 行為與回傳 |
|---|---|---|
| `wallet_status` | 無 | `{ owner_address, active_credentials, committed_lock, balance: { available, locked, withdraw_pending, total, deficit, as_of }, autonomous, mandates? }`；餘額讀 Gateway（快取數秒），讀不到時 `balance: null` 加 `balance_error`。`autonomous` 是擁有者是否為這個連線開啟了自主付款；**只有開啟時**才有 `mandates: [{ mandate（雜湊縮寫）, remaining（總額 − 已用 − 占用，USDC 最小單位）, expires_at, today_calls }]`（Gateway 讀不到時 `mandates: null` 加 `mandates_error`） |
| `list_providers` | `limit?`（1–50） | `[{ address, endpoint_url（不可信文字）, stake, e2ee_key_registered }]`，鏈上 Registry，快取 60 秒 |
| `quote_call` | `provider`、`path`、`method?` | 探測端點取價格：`{ price_per_call, within_policy, has_credential, approval_required, strict_lock_if_approved }`；只收 exact 的供應商回 `exact_only: true` |
| `list_sessions` | 無 | 這個家族的憑證：`[{ macaroon_id, macaroon_id_hash, provider, state（active／expired／deactivated／unknown／key_destroyed…）, reason, strict, price_per_call, max_lock, spent, calls, expires_at }]` |
| `get_receipts` | `macaroon_id`（UUID 或雜湊）、`limit?` | 供應商簽的票根與事件；別的家族的憑證回 `not_found` |
| `spending_history` | `limit?` | `{ scope, totals: { credential_spent, exact_spent, live_credentials_worst_case_loss }, credentials, exact_payments }`，只含這個家族 |
| `paid_call` | `provider`、`path`、`method?`、`body?`（≤64 KiB）、`reason?`（≤400 字，不可信）、`strict?`（預設 true）、`expected_calls?`、`max_price?` | 有可用的非嚴格憑證就直接呼叫；否則建立待簽請求並**在同一個 POST 內最多等待 `APPROVAL_WAIT_SECONDS`**。回傳 `status`：`completed`（`http_status`、`ok`、`receipt`、`untrusted_content`）、`approval_required`（`request_id`、`approval_url`、`expires_at`、價格與圈存上限、`message`）、`failed`／`unknown`／`expired`／`rejected`。**自主付款**（擁有者為這個連線開啟自主、見「支出委託與自主付款」）：付款不經確認直接完成時，結果多 `autonomous: true`、`mandate`（委託雜湊縮寫）、`mandate_remaining`（USDC 最小單位）；任何資格不符就照原本的流程（建立待簽請求），結果多 `autonomous_skipped: "<原因>"`（只有開啟自主的連線才有這個欄位） |
| `pay_x402` | `url`、`method?`（預設 GET）、`body?`、`reason?`、`max_price?` | exact 付款，一律要擁有者簽 EIP-3009；回傳形狀同 `paid_call` |
| `approval_status` | `request_id` | 請求的狀態（`PENDING`…`REJECTED`）、價格、`approval_url`、`failure`；只限提出請求的家族 |
| `resume_payment` | `request_id`、`wait_seconds?`（0–60，預設 20） | **只取回結果，不會再付一次**；結果至少保存 1 小時（超過後 `completed` 但內容清除） |

`paid_call` 的行為細節：
- **嚴格模式（預設）**：圈存上限等於單次價格，而且憑證**只嘗試一次**，不論成敗之後都停用；也不走「已有可用會話就直接呼叫」那條路（AC-3）。反過來，`strict` 是這次**新開憑證**的模式：同一個家族對同一個供應商已有可用的**非嚴格**憑證時，即使這次 `strict` 為 true（預設），`paid_call` 仍直接使用那張非嚴格憑證，不建立新的待簽請求（規劃（一）§3.1；2026-12-03 使用者確認維持此行為）。`strict: false` 要求一張可涵蓋 `expected_calls` 次的憑證（上限 `MAX_CAP_PER_SESSION`），核准後同一個家族對同一個供應商的呼叫直接使用它。
- 擁有者簽名的是**供應商與金額**，不是請求內容（規劃 §2.2 第 2 點）。
- 價格超過政策上限、或超過 `max_price` 時不建立請求（`PRICE_ABOVE_POLICY`／`PRICE_ABOVE_LIMIT`）。
- 相同的呼叫（同家族、同供應商、同方法路徑與內容）在請求進行中重送，回傳同一個 `request_id`，不重複通知。

#### 長等待與保活（研究結論）

- MCP SDK 1.32.2 無狀態模式下，POST 的回應是 SSE 串流，標頭在請求一進來就送出（工具之後才執行）。
- SDK 的 transport **內建保活**：每 `keepAliveMs`（預設 15 秒）寫一行 SSE 註解 `: keepalive`，**不需要客戶端提供 progressToken**，無狀態模式也有。我們以 `SSE_KEEPALIVE_SECONDS`（預設 20）設定（`src/mcp/routes.js`）。Cloudflare 只要持續有輸出就不會因 125 秒 Proxy Read Timeout 回 524（named tunnel 實測：SSE 每 20 秒一筆、140 秒不斷）。
- 客戶端有帶 `_meta.progressToken` 時，工具另外每 10 秒送一次 `notifications/progress`（`progress` 為已等待秒數、`total` 為等待上限），給「以進度重置逾時」的客戶端。沒有 token 就不送，不會違反協定。
- 客戶端中途斷線：等待停止，**請求本身不受影響**（執行由主控台的交付觸發，與 MCP 連線無關），之後用 `approval_status`／`resume_payment` 取回。
- 等待 90 秒加上執行最多 60 秒，總長可超過 125 秒，因為全程都有輸出。`test/pay-keepalive.test.js` 直接讀原始 SSE 位元組驗證以上各點。

其他：`GET /healthz`。

## 主控台 API（付款層，`src/console/approvals.js`）

全部要 `Authorization: Bearer <主控台權杖>`，擁有者必須相符（別人的請求一律 404）。錯誤格式 `{ error: <代碼>, error_description: <說明>, ...額外欄位 }`。`deviceId` 是主控台每個瀏覽器／裝置自己產生的隨機字串（8–64 字元的字母、數字、`_`、`-`），只用來仲裁鎖定。回應中的金額是數字字串（USDC 最小單位）。

| 端點 | 請求 | 回應與規則 |
|---|---|---|
| `GET /console/approvals?scope=open`（或 `all`） | | `{ requests: [view] }`；`open` 是進行中的 |
| `GET /console/approvals/:id?deviceId=` | | `{ request: view }`（唯讀，不鎖定） |
| `POST /console/approvals/:id/lock` | `{ deviceId }` | `{ request: view }`。PENDING → DEVICE_LOCKED，鎖到 `DEVICE_LOCK_SECONDS`；同一台重複呼叫冪等。另一台持有且未逾時 → 409 `locked_by_other_device`。逾時後換手：若前一台已 prepare（有 `macaroonId`），服務先向 Gateway 確認那張是 CANCELLED 才放行（否則 409 `previous_credential_not_cancelled`，或 `previous_credential_issued`；Gateway 不通 → 503），並把舊的記進 `previousMacaroonIds` |
| `POST .../:id/reprobe` | `{ deviceId }` | 只在 DEVICE_LOCKED。重新探測：`{ request, probe: { price, previousPrice, priceChanged, endpointChanged, provider, suggestedCap } }`（exact 是 `payTo`、`payToChanged`）。**價格或收款方改變就更新請求**，主控台要顯示給擁有者，之後 prepare 以新的為準；超過政策上限 → 422 `PRICE_ABOVE_POLICY` |
| `POST .../:id/prepared` | `{ deviceId, macaroonId }` | 主控台呼叫 Gateway `/auth/macaroon/prepare` 後回填配發的憑證 UUID。DEVICE_LOCKED → PREPARED，冪等。同一個 UUID 綁到另一個請求 → 409 `macaroon_in_use` |
| `POST .../:id/session-key` | `{ deviceId, macaroonId }` | 憑證簽發（`/auth/macaroon`）成功後索取這個請求的**新會話金鑰地址**（此時才產生、加密保存）：`{ sessionKeyAddress, macaroonIdHash }`。PREPARED → CREDENTIAL_ISSUED，冪等（同一個地址）。主控台以 `macaroonIdHash` 與這個地址簽 `SessionKey`；交付期限從此刻起算 `DELIVER_WINDOW_SECONDS` |
| `POST .../:id/deliver` | `{ deviceId, macaroonId, paymentPayload, grant: { grant, signature }, expiresAt?, maxCap? }` | **202** `{ request: view, execution: "started" }`。服務驗證憑證（`sdk/common/credential.js`）與 SessionKey、核對價格與端點、檢查圈存上限（嚴格模式必須等於單次價格）、採用會話，**執行前再探測一次價格**（不同 → 409 `price_changed`，請求 FAILED，不送出），然後在背景執行暫存的請求，完成後保存結果並刪除請求原文。主控台以 `GET /:id` 輪詢到 DONE／FAILED／UNKNOWN。憑證本身有問題 → 422（`CREDENTIAL_INVALID`、`SESSION_KEY_INVALID`、`credential_cap_invalid`…），請求 FAILED；RPC 或供應商暫時不通 → 503 `temporarily_unavailable`，請求退回 CREDENTIAL_ISSUED 可重試 |
| `POST .../:id/exact/typed-data` | `{ deviceId }` | exact：重新探測 402，回傳 `{ request, typedData: { domain, types, primaryType, message }, payTo, amount, validBefore }`（DEVICE_LOCKED → PREPARED，`validBefore` 約 5 分鐘）。條件（收款人或金額）與請求不同 → 409 `requirements_changed`（請求已更新成新的，要擁有者確認後再取一次）。冪等：未過期時回同一份（同一個 nonce） |
| `POST .../:id/exact/submit` | `{ deviceId, authorization, signature }` | **202**。`authorization` 必須就是發出去的那一份（nonce 綁定，否則 422 `authorization_mismatch`，仍可重簽）；其餘由 SDK 的 `submitExact` 逐項核對（簽名者、收款人、金額、期限），不符 → 請求 FAILED、不送出。背景送出，結果含交易雜湊 |
| `POST .../:id/reject` | `{}` | 任何時候（EXECUTING 除外）→ REJECTED，原文與暫存金鑰清掉。已簽發的憑證仍鎖定到期限（回應 `warning`） |
| `GET /console/credentials` | | `{ credentials: [...] }` 這個擁有者的全部憑證（會話）摘要；每項另有 `delegated: boolean`、`mandateHash: string｜null`、`signer: string｜null`（委派金鑰地址，EIP-55） |
| `GET /console/credentials/:macaroonId/evidence` | UUID 或雜湊 | 一張憑證的證據包（JSON，`version: settle402-agent-evidence-v1`）：`chainId`、`macaroonId`、`macaroonIdHash`、`owner`、`provider`、`maxCap`、`price`、`expiresAt`、`credential`（paymentPayload）、`sessionKey`（會話金鑰的地址）、`sessionKeyGrant`、`vouchers`、`receipts`、`invalidReceipts`、`events`，另有不屬於證據包的 `generatedAt`、`note`、`requestId`、`strict`、`state`、`calls`、`cumulative`、`keyDestroyedAt`。**不含任何私鑰**。`bundleHash` 是依 [Protocol_Spec_v3 §15.1](../docs/Protocol_Spec_v3.md) 計算的雜湊：`keccak256(UTF-8(JCS(證據包的十六個欄位)))`，JCS 是 RFC 8785，金額一律是字串。實作在 `src/payments/evidenceBundle.js`（自己寫的 JCS，沒有新增依賴），向量是 `Backend/test/fixtures/agent-evidence-vectors.json`（前端 `frontend/libs/agent-evidence-hash.ts` 比對同一份）。相對於先前的回應只新增 `chainId`（取自會話的證據紀錄，沒有時用 `CHAIN_ID`）與 `bundleHash`，沒有改動其他欄位 |

**`view`（請求檢視）**：`{ id, kind（settle402｜exact）, status, clientId, provider, payTo, endpointUrl, endpointHost, method, path, pricePerCall, suggestedCap, strict, reason, reasonTrusted: false, createdAt, expiresAt, secondsLeft, lock: { deviceId, expiresAt, expired, heldByThisDevice }, macaroonId, macaroonIdHash, previousMacaroonIds, sessionKeyAddress, exact, failure: { code, reason }, result（結果摘要：http_status、ok、transaction…，不含內容）, resultAvailable, completedAt }`。`reason`、`endpointUrl` 是不可信的外部文字，只能當資料顯示。

**狀態機**（規劃 §3.1）：`PENDING → DEVICE_LOCKED → PREPARED → CREDENTIAL_ISSUED → EXECUTING → DONE | FAILED | UNKNOWN`，另有 `EXPIRED`、`REJECTED`。每次轉移都是 compare-and-set（`version` 樂觀鎖）：並行的兩個操作只有一個成功。逾期是延遲式的（讀取時判斷）加上每分鐘的維護工作。**UNKNOWN**：送出後沒有回應、或服務在執行途中重啟；不自動重送，會話停用，證據保留。

**主控台串起來的順序**（settle402）：`lock` → `reprobe`（顯示價格變化）→ 主控台呼叫 Gateway `/auth/macaroon/prepare` → `prepared` → 擁有者簽 `LockAuthorization`、呼叫 `/auth/macaroon` → `session-key` → 擁有者簽 `SessionKey` → `deliver` → 輪詢 `GET /:id`。exact：`lock` → `exact/typed-data` → 擁有者簽 EIP-3009 → `exact/submit` → 輪詢。

## 資料表（`prisma/schema.prisma`）

付款層（`0002_payments`，位址一律小寫，金額是 BigInt，沒有指向 `Owner` 的外鍵，讓付款層的 repository 可以獨立測試）：
- `OwnerDataKey`：每個擁有者一把資料金鑰（以主金鑰包裝）。
- `PendingRequest`：待簽請求（狀態機、擁有者、`familyId`、供應商與端點、方法與路徑、單次價格、建議圈存上限、`strict`、不可信的 `reason`、`requestHash`（去重）、建立與到期時間、`lockedBy`／`lockExpiresAt`、`macaroonId`（unique）／`macaroonIdHash`／`previousMacaroonIds`、`sessionKeyAddress`、**`sessionKeyCipher`（加密）**、`exactJson`、**`requestCipher`（加密的請求原文，執行完成就清掉）**、**`resultCipher`（加密的結果，保存到 `resultExpiresAt`）**、`resultMeta`、失敗原因、`version`）。
- `AgentSession`：一張憑證的會話（以小寫 `macaroonId` 雜湊為鍵；`uuid`、`ownerAddress`、`familyId`、`providerAddress`、`requestId`、`strict`、`maxCap`、`price`、`expiresAt`、`calls`、`cumulative`、**`blobCipher`（含會話金鑰私鑰，加密；銷毀金鑰＝設成 null）**、`deactivatedAt`／`deactivatedReason`／`keyDestroyedAt`）。
- `AgentSessionCurrent`：(`familyId`, `providerAddress`) → 目前使用的憑證。`AgentSessionInFlight`：進行中紀錄。`AgentEvidence`：**只增**的證據（程式從不更新或刪除）。
- `AgentSession` 另有委託欄位（`0005_mandates`）：`delegated`（預設 false）、`signerAddress`（委派金鑰地址，小寫）、`mandateHash`；只在建立時寫入。
- `PushSubscription`：Web Push 訂閱（`id`、`ownerAddress`、`endpoint` unique、`p256dh`、`auth`、`createdAt`、`lastSuccessAt`、`failureCount`）。**只建表**，推播邏輯由另一位同事實作。

支出委託（`0005_mandates`，純新增）：
- `DelegateKey`：每份委託一把委派金鑰（`mandateHash` 為鍵，小寫；`ownerAddress`、`delegateAddress` unique、`mandate`（Json，SpendingMandate 的欄位）、`delegateSignature`、`registerBy`、`expiresAt`、**`keyCipher`（私鑰，信封加密，purpose `delegatekey`，AAD 綁定 mandateHash；退役時與狀態在同一個 UPDATE 設成 NULL）**、`status`（PREPARED／ACTIVE／RETIRED）、`retiredReason`（`owner_retired`｜`revoked`｜`expired`｜`not_registered`）、`createdAt`、`activatedAt`、`retiredAt`）。
- `OwnerClientMode`：(`ownerAddress`, `clientId`) → `autonomous`。`MandateDailyCalls`：(`mandateHash`, UTC `day`) → `calls`（持久化，重啟不歸零）。

身分層（0001）：
`Owner`（擁有者地址）、`OAuthClient`（DCR 的客戶端：redirect_uris、redirectHost、不可信的 clientName、createdAt、lastUsedAt）、`OAuthAuthRequest`（待同意的授權請求）、`OAuthAuthCode`（授權碼，只存雜湊）、`OAuthAccessToken`、`OAuthRefreshToken`（只存 sha256 雜湊、familyId、到期與撤銷時間）、`SiweNonce`、`ConsoleSession`（主控台 Bearer，只存雜湊）；`OAuthRevokedFamily`（0003：已撤銷的授權家族，見下方「撤銷」）。

## 設計重點與決定

- **權杖是不透明隨機字串**（`x402a_`、`x402r_` 加 43 字元 base64url），每個 `/mcp` 請求都查資料庫，所以撤銷立即生效。
- **familyId 是一次授權的穩定身分**：授權碼發出時決定 familyId，之後 refresh 輪替出的權杖都沿用。access token 每小時換新、id 會變，所以之後「已核准的憑證只限提出請求的客戶端／權杖」（規劃決定 5、AC-2）要以 familyId（加 clientId）為鍵，不是 access token 的 id。撤銷 access 或 refresh 都是撤銷整個家族。
- **撤銷是持久記錄，不是一次性的 UPDATE**：撤銷（`revokeFamily`、`revokeClientOwnerTokens`，含 RFC 7009 與授權碼／refresh 的重用偵測）一律「先寫入 `OAuthRevokedFamily`、再標記既有權杖列」。`issueTokens` 在簽發前查一次、插入之後再查一次，查到已撤銷就把剛插入的列也撤銷並回 `invalid_grant`；`verifyAccessToken` 與 `familyStatus` 也以這張表為準。所以撤銷落在換發權杖的任何縫隙（markRefreshUsed 與簽發之間、插入之後複查之前、授權碼兌換進行中）都不會留下有效權杖，家族也不會讓付款層以為復活。主控台撤銷（客戶端、擁有者）涵蓋授權碼的家族，所以兌換還在進行（尚無權杖）的授權也能被撤銷。記錄在 refresh TTL 加 1 天之後由 `cleanup()` 清除（那時所有受影響的權杖都已過期）。
- **授權碼**：單次使用，在換權杖的第一步就被原子地消耗（PKCE 或 redirect 不符也會燒掉它）；被重用時撤銷它換出的整個家族。PKCE 由本服務驗證（`skipLocalPkceValidation`），不使用 SDK 的先驗證再消耗流程。
- **refresh 輪替**：每次使用都換新；舊的被重用（含並行重送）就撤銷整個家族。
- **resource**（RFC 8707）：有帶就必須等於 `MCP_RESOURCE_URL`，否則 `invalid_target`；簽出的權杖固定只對這個資源有效。
- **SIWE**：自己實作嚴格的 EIP-4361 解析（位址須為 EIP-55、換行只能是 LF、欄位順序固定）；驗證 domain（等於主控台的 host）、uri 的 origin、chainId、version 1、nonce（單次、未過期）、Issued At（比伺服器時間晚不得超過 60 秒、比伺服器時間早不得超過 `SIWE_MAX_MESSAGE_AGE_SECONDS`，邊界值含）、Expiration Time（必填、距 Issued At 不超過 1 小時、必須晚於伺服器現在時間，沒有寬限）、Not Before（最多容許 60 秒的誤差）；以 `ethers.verifyMessage` 回復地址並比對（只支援 EOA，D12）。nonce 在簽名驗證通過之後才消耗：亂送的簽名燒不掉別人的 nonce，同一份簽名並行送出只有一次會成功。
- **Host 標頭檢查**（防 DNS rebinding）：只放行 `PUBLIC_BASE_URL` 的主機與 loopback，其他回 421。
- **錯誤轉址一律帶回 `state`**（RFC 6749 §4.1.2.1）：SDK 的 authorize handler 在 PKCE 參數錯誤時不帶，`src/oauth/routes.js` 的 `echoStateOnError` 補上。
- **客戶端的辨識**：DCR 每次重新連線都註冊新的客戶端，`client_name` 是客戶端自報的不可信字串（去除控制字元、截到 100 字，API 一律標 `nameTrusted: false`）。可信的辨識資料是 `redirectHost` 與 `createdAt`。`cleanup()`（每 10 分鐘）清掉：（1）用過、但閒置超過 7 天且沒有未到期 refresh token 的客戶端；（2）註冊後超過 `UNUSED_CLIENT_TTL_SECONDS` 仍從沒成功兌換過授權碼的客戶端（與 `lastUsedAt` 無關）。`lastUsedAt` 只在成功兌換授權碼或 refresh 時更新：`/oauth/authorize`（不需登入）與主控台同意都不更新，所以未登入的請求無法讓自己註冊的客戶端「看起來有在用」。總數上限 `MAX_CLIENTS`，額滿時先回收從沒兌換過且註冊超過 1 小時的客戶端。**殘餘風險**：DCR 不需登入，多個來源 IP 同時灌註冊仍可在清理週期內暫時占滿額度（單一 /64 或單一 IPv4 在預設限流下的穩態約 8,640 個／天，低於上限）；有授權在身的客戶端不會被回收，所以不影響已授權的使用者，影響是新的註冊暫時被拒。`OAuthAuthRequest` 與 `SiweNonce` 本來就在到期後由 `cleanup()` 刪除（每個來源受 authorize／siwe 限流與短 TTL 限制），沒有全域筆數上限。
- **主控台登入權杖的期限**：`/console/siwe/verify` 發出的 Bearer 權杖有效 `CONSOLE_SESSION_TTL_SECONDS`（預設 7200 秒，2 小時）。**沒有續期機制**：使用權杖不會延長期限（`/console/me` 回的 `expiresAt` 不變），也沒有 refresh 端點；到期的那一刻起權杖就無效。過期、被登出、被撤銷或亂寫的權杖，所有主控台端點（含推播）都回 **HTTP 401、`{ "error": "unauthorized", "error_description": "..." }`**，並帶 `WWW-Authenticate: Bearer realm="console"`；回應完全相同，前端不需區分原因，一律以 `error === "unauthorized"` 判斷後重新 SIWE。登入需要的時間資訊：`GET /console/siwe/nonce` 的 `serverTime` 是伺服器時間，主控台用它而不是瀏覽器的 `new Date()` 組 Issued At（容許範圍見上一條）與 Expiration Time（建議 Issued At 加 10 分鐘，最長 1 小時）；nonce 本身 `SIWE_NONCE_TTL_SECONDS`（預設 10 分鐘）內有效、只能用一次。主控台應在權杖到期前（`expiresAt`）提示使用者，或在收到 401 時回到登入流程；到期不影響背景中已在執行的呼叫與已簽發的憑證，但之後的主控台操作（核准、交付、讀證據）都需要重新登入。
- **限流**：註冊、授權、token、撤銷、SIWE 端點以 IP 限流（`src/http/rateLimit.js`，固定視窗、記憶體；`check(key)` 介面可換成資料庫或 Redis 實作）。IPv6 位址以 /64 分桶、IPv4-mapped IPv6 還原成 IPv4（一個 IPv6 使用者通常有整個 /64，以完整位址分桶等於沒有限流）；`CLIENT_IP_HEADER` 的值必須是合法的 IP，否則退回對端位址。追蹤的 key 數有上限（預設 100,000）：額滿時從最舊的淘汰（O(1)，不掃整張表），新的來源照常計數——限流在被大量不同來源灌爆時會變弱，但不會把所有新來源（例如 Anthropic 出口 IP 的 token refresh）一律擋掉。claude.ai 的請求全部來自 Anthropic 的出口 IP，所以 token 端點的預設上限較寬。

### 付款層的設計重點

- **綁定鍵是 `familyId`，不是 access token 的 id**：access token 每小時輪替，所以「已核准的憑證只限提出請求的客戶端」（決定 5、AC-2）以 `familyId` 為鍵。託管的 Agent 以 `clientId: familyId` 建立，會話 store 綁定到 (擁有者, 家族)：別的家族讀不到、找不到、寫不進（`src/payments/sessionStore.js`）；`approval_status`、`resume_payment`、`get_receipts` 也以 `familyId` 過濾，找不到與無權限一律回 `not_found`。
- **撤銷家族 → 會話停用**：`createApp` 以 `hookRepo` 包住身分層的 repository，`revokeFamily`／`revokeClientOwnerTokens` 之後立刻（1）停用它綁定的會話並銷毀金鑰、（2）取消它尚未處理的待簽請求。掛鉤失敗不影響撤銷本身；每分鐘的 `reconcileFamilies()` 是後盾（沒有「未撤銷且未到期的 refresh token」的家族視為已死）。「停用」的權威是 `AgentSession.deactivatedAt`，不在密文裡：仍在執行的呼叫之後的 `putSession` 洗不掉它，也寫不回已銷毀的金鑰（repo 層的條件式更新）。
- **沒有 signer**：託管的 Agent 只有 `payer` 與唯讀 RPC；每次 `call()` 都傳 `allowNewSession: false`；`policy: { exact: { enabled: false }, topUp: { mode: "none" } }`。付款只發生在主控台交付擁有者簽好的憑證與 SessionKey（`deliver`）、或 EIP-3009（`exact/submit`）之後。測試證明：沒簽名、別人簽的憑證、別人簽的 SessionKey、竄改的 nonce／收款人／金額，都付不出一毛，而且服務對 Gateway 從沒有寫入請求。
- **信封加密**（`src/crypto/envelope.js`，只用 `node:crypto`）：主金鑰（`MASTER_KEY_FILE`，32 位元組，只在記憶體）包裝每個擁有者的資料金鑰（AES-256-GCM，存在 `OwnerDataKey`）；資料金鑰加密該擁有者的會話（含會話私鑰）、請求原文、結果內容、暫存的會話金鑰。每筆密文的 AAD 是 `x402-agent/<用途>/v1|<擁有者>|<記錄 id>`：密文搬到別的記錄、別的用途、別的擁有者都解不開；包裝後的資料金鑰帶主金鑰指紋，用錯主金鑰時有明確的錯誤。啟動時沒有主金鑰就拒絕啟動。**尚未實作主金鑰輪替**（用新主金鑰重新包裝全部資料金鑰）。
- **同一張憑證的互斥：專用連線上的 session 級 advisory lock**（`src/payments/locks.js`）。持鎖要涵蓋整個對供應商的請求（最長 `CALL_TIMEOUT_MS`，預設 60 秒）。不用 Prisma 的互動式交易加 `pg_advisory_xact_lock` 的理由：（1）Prisma 的互動式交易有逾時，逾時會 ROLLBACK 並釋放鎖，供應商的請求還在進行時鎖就沒了，下一個呼叫會用同一個序號簽出第二張 Voucher；（2）交易會整段占住 Prisma 的連線池，幾個並行呼叫就把整個服務的資料庫存取卡死；（3）在 Prisma 的連線池上用 session 級的鎖，加鎖與解鎖可能落在不同連線，鎖永遠解不掉。所以另開一個 `pg.Pool`，每把鎖固定使用一條連線，從 `pg_try_advisory_lock` 到 `pg_advisory_unlock` 都在同一條連線上。行程當機或連線中斷時，PostgreSQL 在伺服器端自動釋放（測試以 `pg_terminate_backend` 驗證）。等鎖的人不占連線：先在行程內排隊，輪到才取連線；取不到資料庫鎖時輪詢 `try-lock`，每次失敗就還連線。**巢狀的鎖共用外層的連線**：SDK 的 `adoptSession` 在 `open:` 之內再拿 `adopt:`、`session:`，`promoteSession` 在 `open:` 之內再拿 `session:`；以 `AsyncLocalStorage` 帶著外層持有的連線，內層就在同一條連線上做 `pg_try_advisory_lock`、結束時在同一條連線上解鎖（行程內互斥仍由記憶體佇列提供；別的行程仍拿不到內層的 key）。否則連線池被在途呼叫占滿時，持有 `open:` 的人會一直等內層的連線，直到 120 秒逾時。外層結束時若還有逃出它 fn 的內層 promise，會等它們結束才歸還連線。因此連線池上限 `LOCK_POOL_MAX` 只約束「最外層」的同時持鎖數（約等於同時在途的付費呼叫數，再加上 `open:` 等短鎖的餘裕），與巢狀深度無關；超過時新的最外層鎖排隊等連線（最長等鎖逾時）。啟動時另外以 singleton advisory lock 強制「同一個資料庫只有一個服務行程」。**殘餘風險**：持鎖期間連線被中斷時，鎖在伺服器端消失而 fn 還在跑；偵測到會記錄，但無法中止（資料庫在同一台主機的 loopback 上，機率低）。
- **當機恢復**：`Agent` 送出 Voucher 前先把進行中紀錄寫進資料庫；`recoverOnStartup()` 在接受請求之前呼叫：有進行中紀錄的會話一律停用為 UNKNOWN（SDK 的 `recoverInFlight`，證據保留、不猜序號、不重送）；還是 `EXECUTING` 的請求依**這張憑證的 Voucher 證據**結案（`settleByEvidence`／`assessSent`）：送出過 Voucher、已累計呼叫數、已收到票根或有進行中紀錄 → `UNKNOWN`；確定沒送出（沒有採用憑證、或沒有任何送出的 Voucher）→ `FAILED`。不能只看進行中紀錄：SDK 在呼叫返回前就清掉它，在那之後、結局寫回之前當機的請求供應商已經計入。結局寫回失敗（資料庫暫時不可用）時，行程內記著已算出的結局，維護工作每分鐘重試，不會讓請求永遠卡在 `EXECUTING`。結果不確定一律是 `UNKNOWN`（含 exact 的 `settlement_pending`／`settlement_queued`／帶交易雜湊的 402、背景的 `INVALID_RECEIPT`），不是 `FAILED`。
- **價格改變（AC-5）**：建立時探測；`reprobe` 更新並提示（只在 prepare 之前）；`deliver` 在執行前再探測一次，與擁有者核准的價格不同就 `FAILED`、不送出，不會讓憑證因 Voucher 金額不符而作廢。供應商在鏈上改了端點也不送。
- **每個核准請求的獨立槽位**（`src/payments/sessionStore.js` 的 `slotClientId`；`src/payments/service.js` 的 `deliver` 建立 store 時，ctx 帶 `requestId` 與 `strict`）。**不論嚴格與否，每個核准的請求都把憑證採用到自己的槽位、在它上面執行**（同一家族、同一供應商的兩個並行核准不會互相取代，請求也不會跑在別人簽的憑證上）；非嚴格憑證執行完、仍有額度，才由 SDK 的 `promoteSession` 升為家族的目前憑證（取代原本那張），槽位索引一律清掉。以下說明以嚴格憑證為例：SDK 以 `clientId` 為鍵維護「(clientId, 供應商) → 目前使用的憑證」索引，而且 `_register` 登記新會話時會把同一個 clientId 槽位上的前一張退役。採用時的 clientId 是 `${familyId}#req:${requestId}`，也就是每個待簽請求一個專屬槽位；家族的目前憑證（直接路徑的 `paid_call` 使用）clientId 是 `familyId`。這樣設計的理由：
  1. **嚴格憑證不進家族的 current 索引**：它只給核准它的那一次 `deliver` 執行用。如果進了家族的 current，同一家族並行的 `paid_call` 在直接呼叫路徑就找得到它，可能趁隙再用一次（違反 AC-3 的「只嘗試一次」）。它在獨立槽位，並行的 `paid_call` 看不到、用不到。
  2. **它不會取代既有的非嚴格會話**：若嚴格憑證與非嚴格憑證共用 `familyId` 槽位，`_register` 會把這個家族對同一供應商仍有額度的非嚴格會話退役，造成使用者已核准、尚未用完的額度被一次性的嚴格憑證擠掉（還需要再簽一次）。獨立槽位互不影響。
  3. **建立時就標記**：`requestId` 與 `strict` 在 store 建立會話那一刻就寫進 `AgentSession`（`putSession` 的 upsert 帶 `requestId`、`strict`），不是「先建立、之後補標記」，中間沒有「已是 current、還沒被標成嚴格」的空窗；`deliver` 之後再寫一次 `updateSessionMeta` 只是保險。
  4. **證據的 `meta.clientId` 是槽位字串**：SDK 在 `_register` 寫入證據的 `kind: "session"` 紀錄，其 `meta.clientId` 就是上述的 clientId，所以嚴格憑證的證據裡是 `<familyId>#req:<requestId>`，非嚴格憑證是 `<familyId>`。這個欄位只存在於儲存的證據紀錄（`AgentEvidence`），不在證據包的十六個欄位內，也不參與 `bundleHash`；證據包用 `requestId` 與 `strict`（不參與雜湊的欄位）說明這個關係。
  `AgentSession.familyId` 永遠是真正的家族（撤銷、對帳、列表、證據歸屬都以它為準）；綁定的 store 對槽位字串以外的 clientId 一律拒絕或回空（`test/session-store.test.js` 與 `test/evidence-bundle.test.js` 驗證）。
- **嚴格模式（AC-3）**：圈存上限必須等於單次價格；`runSettle402` 只呼叫一次，不論成敗都在公布結果之前停用會話並銷毀金鑰；直接呼叫路徑跳過嚴格會話（避免並行的第二個呼叫趁隙使用）。
- **疲勞轟炸限額（規劃 §6.2）**：每個家族與每個擁有者的進行中請求數、每小時建立數（`insertPendingRequest` 在同一個交易內以擁有者為鍵的 advisory xact lock 序列化，並行下不會超賣）；相同呼叫去重；探測（`quote_call`、`paid_call`、`pay_x402`）每個家族每分鐘有上限；主控台 API 每個擁有者每分鐘有上限。
- **對 Gateway 的讀取**（`src/payments/gateway.js`）：代理服務以 loopback 呼叫 Gateway，所有租戶共用 `ip:127.0.0.1` 這個限流桶，所以讀取一律快取（網址含擁有者位址；餘額 5 秒、`/meta` 60 秒）、single-flight、只快取 200、在途請求上限 8、逾時 10 秒。`Agent.init()` 的 RPC 與 `/meta` 結果在行程內共用 10 分鐘。這條 fetch 只給 Gateway（Agent 的 `fetch`）；供應商請求走 safeFetch（`providerFetch`）。何時要另案做代理服務的讀取配額（Gateway 變更）見規劃 §5。
- **不可信的內容**：Claude 寫的 `reason` 去控制字元並截成 200 字，主控台標 `reasonTrusted: false`；供應商登記的端點文字、回應內容都是不可信資料，回應一律包在 `untrusted_content`。
- **證據**：Voucher、Receipt、SessionKey 授權、憑證本身（paymentPayload）、狀態事件都寫進只增的 `AgentEvidence`，不隨會話或請求刪除，不含任何私鑰。會話金鑰在 `expiresAt` + `SESSION_KEY_GRACE_SECONDS` 後由維護工作銷毀（已停用、結果不明的立即銷毀）。保存期限「以鏈上事件為準」（規劃 §6.5）、保存到爭議結案才可清理，**目前不做任何證據刪除**，由後續工作依鏈上事件決定。
- **維護工作**（`main()` 每分鐘；`service.runMaintenance()`）：逾期請求 → EXPIRED（原文與暫存金鑰清掉）；結果內容過期清掉；會話金鑰銷毀；撤銷對帳；已結束的請求列超過 `REQUEST_RETENTION_SECONDS` 整列刪除（憑證與證據不受影響）。

## 支出委託與自主付款

規劃（二）[AGENT_MANDATE_PLAN_2026-12.md](../../AGENT_MANDATE_PLAN_2026-12.md) 第 6 節的代理服務端。合約（Vault 登記、撤銷、額度）與 Gateway（Indexer 鏡像、簽發時的政策與額度檢查）已完成，本服務只負責：產生與保管委派金鑰、判斷能不能自主付款、沿用時重新檢查、維護狀態、輸出證據包 v2。

**擁有者側的流程**（前端見共用契約）：`prepare`（服務產生委派金鑰並簽 `DelegateAcceptance`）→ 擁有者以**外部錢包**簽 `SpendingMandate`（Email 錢包不行，由前端把關）→ Gateway 代送登記（或擁有者自己送）→ 擁有者簽 `AgentPolicy` 直接上傳到 Gateway（`POST /policies`，不經本服務）→ 在授權頁或客戶端清單把某個 Claude 連線設為自主。服務看到 Gateway 上已登記（`GET /mandates/{hash}` → `registered: true`）才把金鑰標為 ACTIVE。

**只有一條路徑拿得到簽名者**（AC-16）：
- `agentFactory.forContext` 完全不變：建出的 Agent 沒有 `signer`、沒有 `delegate`（plan（一）AC-1 的前提）。
- `agentFactory.forMandate(ctx, keyRow, token)` 是**全服務唯一解密委派金鑰**的地方，建出帶 `delegate: { signer, mandateHash }`、沒有付款人 `signer` 的 Agent。它要求呼叫端出示 `mandates.evaluate` 在全部檢查通過之後發出的**資格憑據**（`src/payments/eligibility.js`：凍結物件、登記在模組私有的 WeakSet、綁定 `mandateHash`；自己湊的物件、別份委託的憑據都被拒絕），並重新讀取金鑰列確認仍是 ACTIVE 且密文還在。這不是密碼學保護（同一行程內的程式碼可以直接呼叫 `evaluate`），而是把「先過資格檢查才碰金鑰」變成程式結構、讓測試能斷言。
- 委託模式的 Agent 上，`payExact` 與補充餘額（Gasless、Zap）仍走付款人的 `_requireSigner`，所以仍拋 `signer_required`；委派簽名者包了一層，只簽 `LockAuthorization`（`user` 必須是付款人）與 `SessionKey`，其他 typed data 一律拋 `DELEGATE_SCOPE`。`test/mandate-autonomous.test.js` 另有原始碼層級的斷言：只有 `agentFactory.js` 含 `"delegatekey"` 加 `.open(`、只有它組出 `delegate: {`。
- `pay_x402`（exact）**永遠**需要擁有者逐張簽名：委派金鑰簽不出擁有者的 EIP-3009（plan §2 第 9 點、§6.4）。政策的 `agent.exactHosts` 因此**不用於自主付款**；本服務不讀它。

**`paid_call` 的自主路徑**（`src/payments/service.js` 的 `paidCall`，位於探測價格之後、建立待簽請求之前）。**全部**成立才自主付款，否則退回每張確認並在結果標出 `autonomous_skipped`：
1. 呼叫的 OAuth 客戶端對這個擁有者是 `autonomous`（否則完全不進入自主路徑，**也不顯示** `autonomous_skipped`）；
2. 供應商的 402 宣告 `extra.delegatedSigners: true`（`provider_no_delegation`）、這個供應商近一小時沒有以簽名不符拒絕過委派簽名（`provider_refused_delegation`；行程內記憶，因為 SDK 的 `_delegationRefused` 只活在單一 Agent 實例）；
3. 擁有者有 ACTIVE 的委託（`no_active_mandate`），Gateway 檢視為已登記、未撤銷、`pausedReason` 為 null、現在在 `[validAfter, expiresAt)`（`mandate_not_registered`｜`mandate_revoked`｜`mandate_paused`｜`mandate_not_yet_valid`｜`mandate_expired`）；有多份時挑剩餘額度最多、而且全部資格都通過的那份；
4. Gateway 上有政策（`policy_missing`），**服務自己驗證**：擁有者對 `AgentPolicy` typed data 的簽名（`agentPolicy.verifyPolicySignature`，domain "Settle402 Agent"）、重算的 `policyHash`（`agentPolicy.policyHash`）等於 Gateway 回報的（`policy_signature_invalid`｜`policy_hash_mismatch`），政策綁定的是這個擁有者與這份委託；供應商在 `allowedProviders`（`provider_not_allowed`）；
5. 單價 ≤ 政策的 `agent.maxPricePerCall`（`price_above_policy_limit`）；圈存上限 ≤ 政策的 `agent.threshold.maxCapPerCredential` 且 ≤ 委託的 `maxPerLock` 且 ≤ 服務的 `MAX_CAP_PER_SESSION`：實作上把 SDK 的 `maxCapPerSession` 設成這三者的最小值，所以開出的圈存上限（單價 × 預期次數，不超過它）一定不超過；連單價都超過時才退回（`cap_above_threshold`｜`cap_above_max_per_lock`｜`cap_above_service_limit`）；
6. Gateway 的剩餘額度（`totalCap − used − open`）≥ 圈存上限（`insufficient_quota`）；今日呼叫次數 < `agent.maxCallsPerDay`（`daily_calls_exhausted`；每次付費呼叫送出前以單一陳述式「小於上限才加一」保留名額，並行不會一起越過上限；沒有把 Voucher 送給供應商的路徑（跳過、Gateway 簽發被拒、供應商 402 拒絕、送出前的例外）一律退還名額，可能已送出而結果不明的不退，所以計數 = 真的送出的付費呼叫數；`MandateDailyCalls` 持久化）。

通過後以 `forMandate` 的 Agent 開新會話並呼叫（`allowNewSession: true`；`ttlSeconds` = `DELEGATED_TTL_SECONDS` 600 秒）。**自主憑證一律可重複使用**（`strict` 是每張確認的概念；圈存上限 = 單價 × `expected_calls`〔預設 `CALLS_PER_SESSION`〕再夾住上限），會話標記 `delegated`、`signerAddress`、`mandateHash`，憑證本身（paymentPayload）寫進證據。結果帶 `autonomous: true` 與 `mandate_remaining`（開新憑證時為簽發前的剩餘額度減圈存上限；沿用時為快取的 Gateway 檢視）。

**失敗處理（不重試、不迴圈）**：
- Gateway 的簽發拒絕（`mandate_*`、`policy_*`、`provider_not_allowed`、503 `mandate_status_unavailable`…，原因取自回應的 `error`）、`insufficient_balance`、供應商以 402 拒絕委派憑證（`provider_rejected_delegation`，並記下拒絕、一小時內不再對這個供應商自主付款）→ 退回每張確認，**只嘗試一次**；下一次呼叫會重新評估。
- **已經送出 Voucher** 之後才失敗（供應商計了費卻沒有有效票根、逾時、結果不明）→ **絕不退回每張確認**（那會再付一次）：照直接呼叫的做法丟出錯誤，證據保留。判斷以證據為準（`assessSent`，不看會話目前的狀態）；讀不到證據時保守地當成已送出。

**沿用委託會話**（`paidCall` 步驟 1）：每次呼叫前都重新確認（Gateway 的委託與政策讀取快取最多 `MANDATE_CACHE_TTL_MS`）：客戶端仍是自主的、金鑰仍是 ACTIVE、委託沒被撤銷／暫停／到期、政策仍有效且供應商仍在允許清單、單價沒超過政策上限，然後計入今日次數。**緊急停用**（Gateway 上下一版政策把允許清單清空）因此在下一次呼叫就生效，延遲上限是快取 TTL（預設 5 秒；新憑證由 Gateway 立即拒絕）。確定不能再用的，會話停用（原因記在會話與證據）並銷毀金鑰，改走每張確認；**只是現在無法確認**（Gateway 讀不到）的，這次不付款但不銷毀會話（fail closed）。每個沿用的付費呼叫都計入 `todayCalls`；沒有送出（例如送出前被擋下）的也會多計一次，方向保守。

**維護**（`runMaintenance` 每分鐘）：PREPARED 在 Gateway 登記後 → ACTIVE；撤銷 → 退役 `revoked`；`expiresAt` 已過 → `expired`；沒登記、過了 `registerBy` 加 `MANDATE_REGISTER_GRACE_SECONDS` → `not_registered`。退役**先停用這份委託的全部會話**（銷毀會話金鑰、證據保留，AC-2），再把金鑰密文清成 NULL；兩步都冪等，前一步失敗時金鑰保留、下一輪重試。Gateway 讀不到的那一輪不退役也不啟用。`GET /console/mandates` 也會先同步一次（讓前端登記後馬上看到 ACTIVE）。

**證據包 v2**（`src/payments/evidenceBundle.js`，規格 §15.2）：只有委派簽名的憑證輸出 `settle402-agent-evidence-v2`：v1 的十六個欄位（`version` 改為 v2）加 `mandate`（`{ owner, delegate, maxPerLock, totalCap, validAfter, expiresAt, registerBy, salt, ownerSignature, delegateSignature, registerTxHash, registerBlock }`，取自 Gateway 的 `GET /mandates/{hash}`；位址 EIP-55、金額十進位字串、時間與區塊是 JSON 數字）與 `signer`（委派金鑰地址，**小寫**）。JCS 與 keccak256 同 v1。服務會用欄位重算 `mandateHash`，與憑證綁定的不同回 502 `mandate_evidence_mismatch`；Gateway 讀不到、或還沒有登記與兩份簽名時回 503 `mandate_evidence_unavailable`（不輸出殘缺的 v2）。擁有者本人簽的憑證與舊憑證維持 v1。向量：`test/fixtures/agent-evidence-v2-vectors.json`（產生器 `test/fixtures/gen-agent-evidence-v2-vectors.js`，含期望的 canonical 與 `bundleHash`；簽名者可由內容獨立還原）；前端 `frontend/libs/agent-evidence-hash.ts` 比對同一份。

**揭露（誠實的限制）**：
- 委派金鑰的私鑰以擁有者的資料金鑰加密存在資料庫，主金鑰是本機檔案，**可以被行程讀出、也可以被主機上的入侵者取走**（plan §2 第 7 點、§6 第 1 點；沒有 KMS）。洩漏後的最壞損失是合約強制的 `totalCap`；Gateway 的政策只擋得住「只有本服務被入侵」的情況。
- 委派金鑰不分 OAuth 授權家族（R4-H-2，決定 8 不處理）：該擁有者任何 `autonomous` 的連線都能用同一份委託的額度；沒有每個家族的預算。擁有者以關閉旗標、撤銷客戶端或撤銷委託來停止。
- 撤銷委託後，撤銷前已簽發、仍在期限內的憑證仍會結算（plan §2 第 4 點）。

## 部署注意（尚未實際部署）

- Cloudflare Tunnel 的 ingress 必須保留原本的 `Host`（不要改寫 `httpHostHeader`），否則 Host 檢查會回 421。
- 經 Tunnel 時所有請求的對端位址都是 127.0.0.1，要設 `CLIENT_IP_HEADER=cf-connecting-ip`，限流才會依真實 IP 分桶。
- Cloudflare 的 WAF 與 Bot Fight Mode 不得擋下 Anthropic 的出口 IP（`160.79.104.0/21`）。
- 端點應在 10 秒內回應（Claude 的要求）；本服務的端點只做資料庫的少數查詢。

## 測試

```
cd Backend/agent-service
npm install
npm test        # node --test "test/*.test.js"（不連任何資料庫；Postgres 版的測試跳過）
```

單元與端對端測試預設使用記憶體 repository 與記憶體鎖，不連任何資料庫：

- 身分層：SIWE 正反例、DCR redirect 白名單、授權碼流程、refresh 輪替、撤銷（含撤銷與換發權杖交錯的回歸測試 `test/oauth-revocation.test.js`，用包裝的 repository 在各個縫隙插入撤銷）、`WWW-Authenticate`、metadata、時區、限流、Host 檢查，以及 MCP SDK client 的端對端。
- 證據包（`test/evidence-bundle.test.js`）：JCS 與共用向量逐案比對、JCS 邊界、證據端點的 `bundleHash` 可由回應內容獨立重算、嚴格與非嚴格的 `meta.clientId`。
- 付款層（`test/pay-*.test.js`、`crypto-envelope`、`locks`、`session-store`、`gateway-cache`）：以 `Backend/sdk/provider` 起的本機假供應商、假 Gateway 與假 exact 服務，從 MCP client 呼叫 `paid_call` → 建立待簽請求 → 以測試錢包模擬主控台簽 `LockAuthorization` 與 `SessionKey`（見 `test/pay-helpers.js` 的 `consoleApprove`，它的每一步都可以單獨呼叫或竄改）→ 交付 → 執行 → `resume_payment`。涵蓋 AC-1（沒有簽名就付不出錢）、AC-2（家族隔離與撤銷）、AC-3（嚴格模式一次）、AC-4（兩個裝置鎖定、逾時換手前先確認 CANCELLED）、AC-5（價格與端點改變）、AC-6（並行排隊、送出後當機的恢復），以及疲勞轟炸限額、去重、通知、SSRF（safeFetch 擋 loopback）、exact 的攻擊（換 nonce、改收款人／金額、別人簽名、條件改變）、保活（直接讀 SSE 位元組）、證據與金鑰銷毀、信封加密。safeFetch 的測試允許清單只用在測試（`test/pay-helpers.js`），`NODE_ENV=production` 時 safeFetch 會拒絕它。

- 支出委託（`test/mandate-*.test.js`；假 Gateway 在 `test/mandate-helpers.js`，會簽發委派憑證並模擬撤銷、暫停、政策、額度、供應商允許清單）：`mandate-console`（prepare 的驗證與輸出、前端可獨立驗證的簽名、3 份 PREPARED 上限、列表、丟棄、客戶端旗標）、`mandate-autonomous`（自主付款的每個資格分支與退回原因、Gateway／供應商拒絕、沿用時的緊急停用與撤銷、維護與退役、AC-16 的 `forMandate` 憑據與原始碼層級斷言、非自主客戶端與 `pay_x402` 不付款）、`mandate-evidence`（v2 向量與證據端點）；repository 契約新增委派金鑰、旗標、每日計數、委託會話。

資料庫版本：設定 `AGENT_TEST_DATABASE_URL`（需先對該資料庫 `npx prisma migrate deploy`，請用專用的測試資料庫，測試會寫入隨機 id 的資料）：

```
AGENT_TEST_DATABASE_URL=postgresql://user:pw@127.0.0.1:15432/x402_agent_xxx node --test --test-concurrency=1 "test/*.test.js"
```

要序列執行（`--test-concurrency=1`）：`test/main-startup.test.js` 以正式的做法啟動（含不帶範圍的 `recoverOnStartup()`，會掃整個資料庫的進行中紀錄），不能與別的測試檔同時使用同一個資料庫。

會多跑：兩個 repository（身分層與付款層）與記憶體實作共用的契約測試、會話 store、PostgreSQL advisory lock（互斥、兩個行程之間互斥、連線被中斷時自動釋放、連線池不被等待者耗盡、singleton）、`main()` 的啟動接線（真的 Prisma 與 advisory lock、假 JSON-RPC；沒有主金鑰或鏈 ID 不符時拒絕啟動且釋放資源、同一個資料庫只允許一個服務行程）。要把**整組付款層的端對端測試**改用 Prisma repository 與 advisory lock 執行（它們共用同一個資料庫，要序列執行）：

```
PAY_BACKEND=prisma AGENT_TEST_DATABASE_URL=... node --test --test-concurrency=1 test/pay-*.test.js test/crypto-envelope.test.js
```

另外要在真的 Postgres 驗證：每條連線 session 時區為 UTC（Prisma 寫入與讀出的時刻、與資料庫端 `now()` 一致）、`prisma migrate deploy` 成功。

## 本機端對端（手動執行）

`test/e2e/local-e2e.mjs` 把真實元件串在一起跑一遍代管代理付款（不會被 `npm test`、`npm run test:int` 或前端的測試 glob 撿到）：anvil（鏈 31337）、已部署的合約、Gateway（API、Indexer、workers，來自 `Backend/test/integration/harness.js`）、本服務（真實模組、真實 Prisma／PostgreSQL、advisory lock）、MCP client（SDK 的 OAuth：探索、DCR、PKCE，扮演 Claude）、供應商（`examples/provider-server`，在鏈上質押註冊，端點是本機網址）、前端的真實核准邏輯（`libs/agent-approval-flow.ts` 的 `ApprovalFlow`、`libs/agent-approvals.ts`、`libs/agent-service.ts`、`libs/api/credential-issue.ts`、`hooks/useAgentApprovals.ts` 的讀鏈函式、`guardTypedData`）。只有 React 畫面與 Privy 被換掉：擁有者的錢包是 anvil 公開的測試金鑰。

情境：Claude 連線（DCR、授權、SIWE、同意、token、`tools/list`）；settle402 非嚴格（`approval_required` → 核准 → `resume_payment`，第二次沿用憑證，Gateway／Vault 狀態與結算）；settle402 嚴格（一次、不沿用）；exact（EIP-3009、款項只轉一次）；證據包（前後端各自重算 `bundleHash`）；拒絕；撤銷 OAuth 客戶端（401、會話停用）。

```
cd Backend && npm run test:env:up          # 測試用 PostgreSQL／Redis（x402-mvp-test）
# 從 repo 根目錄：
node --experimental-strip-types --import ./frontend/libs/__tests__/register.mjs Backend/agent-service/test/e2e/local-e2e.mjs
```

前提：`anvil`、`forge` 在 PATH 上；`Backend`、`Backend/agent-service`、`frontend` 都已 `npm install`。約 70 秒，結束碼 0 代表全部情境通過；結束時一律停止 anvil、關閉伺服器、刪除自己建立的資料庫（`x402_it_*` 與 `x402_agent_e2e_*`）。只連本機（鏈 31337、loopback 埠），不碰測試網。

和 `src/server.js` 的 `main()` 不同之處（其餘都是同樣的真實模組）：

- **`providerFetch`**：供應商在 127.0.0.1，正式的 SSRF 防護會擋下它。這支腳本仍用同一個 `createSafeFetch`，只傳入它既有的 `testOnlyAllow`（loopback 位址）與 `allowedPorts`（供應商的埠），與 `test/pay-helpers.js` 相同（`NODE_ENV=production` 時 `createSafeFetch` 會拒絕這個選項）。沒有為此改動產品程式或新增設定。
- 沒有 `process.env`／signal handler／定期維護工作（`oauth.cleanup`、`runMaintenance`）／`process.exit` 的接線；設定直接傳給 `loadConfig`，主金鑰檔是這次執行產生的暫存檔。
- 前端：`useApprovalController` 這個 React hook 沒有執行（那裡只是把同樣的 deps 接到 React）；前端讀鏈用的 viem 內建 anvil 鏈設定指向 `127.0.0.1:8545`，腳本把這條鏈的 RPC 網址換成這次的 anvil（讀鏈函式本身不變）；`getSigner` 以 anvil 測試金鑰簽名，一樣先過 `guardTypedData`。
- 這支腳本屬於測試工具，依賴 `Backend/test/integration/harness.js` 與 Gateway 的 worker（`Backend/src`）；`src/` 與 `test/*.test.js` 的邊界（`test/boundary.test.js`）不變。

## 與規劃不同之處（與理由）

- **憑證簽發成功的訊號**：規劃的 CREDENTIAL_ISSUED 是「簽發成功」。服務沒有向 Gateway 查驗簽發結果，而是在主控台索取會話金鑰地址（`session-key`）時進入該狀態；憑證的真偽由 `deliver` 的 `adoptSession`（簽名、附署者、鏈上未結算）驗證。理由：Gateway 只有「列出某擁有者某狀態的憑證」的端點，逐張查驗要翻頁，而 `adoptSession` 的離線加鏈上驗證已是權威檢查。
- **`deliver` 立即回 202，執行在背景進行**（規劃 §3.2 第 6 步寫「立即執行」）：執行最長 60 秒，主控台的 HTTP 請求經 Cloudflare 可能先逾時或斷線；背景執行不受主控台連線影響。主控台輪詢 `GET /approvals/:id`，Claude 用 `resume_payment`。
- **新增 `reprobe` 與 `exact/typed-data` 的「更新並回 409」行為**：價格或收款方改變時先更新請求再讓擁有者重新確認（規劃 §3.2 第 2 步、§3.3 只說要顯示／重新簽）。
- **探測不送請求內容**：`quote()` 與 exact 的探測都不帶 body（規劃沒有明說）。這減少了在擁有者核准之前洩漏給供應商的內容；代價是少數會在解析 body 後才回 402 的服務可能探測失敗。
- **預設嚴格模式**：規劃把嚴格模式列為一種選項；預設選最保守的（一次、上限等於單次價格），Claude 要多次使用需明確 `strict: false`，而且是擁有者在核准時看到的金額。
- **憑證簽發後的交付期限**：進入 CREDENTIAL_ISSUED 時，請求的到期時間改為「現在 + `DELIVER_WINDOW_SECONDS`」（不再受原本 15 分鐘限制，也不能無限期）。
- **自主路徑**（規劃（二））：(1) 圈存上限以「夾住」處理，不是「超過就退回」：把 SDK 的 `maxCapPerSession` 設成政策門檻、委託單張上限與服務上限的最小值，連單價都超過時才退回每張確認；(2) 自主憑證一律非嚴格（可重複使用），`strict` 預設 true 對自主路徑無意義（否則每次呼叫都新開一張，輕易超過每小時簽發上限）；(3) 政策讀取的快取預設 5 秒（上限 30 秒），緊急停用對沿用中的會話的延遲上限就是它；(4) 沒登記的金鑰在 `registerBy` 之後再等 `MANDATE_REGISTER_GRACE_SECONDS`（預設 900 秒）才退役，因為 Indexer 看到鏈上登記要時間；(5) 非自主的連線不顯示 `autonomous_skipped`（避免每個一般的 `paid_call` 都多一個欄位）。
- **`recoverOnStartup` 的 `scope` 參數**只供維運與測試（共用資料庫時只恢復某個家族）。
- **沒有改 `safeFetch.js`**（只讀）：`Backend/sdk/agent/index.js` 的 `_sendOn` 加入了「確定在送出任何位元組之前就失敗」的 safeFetch 錯誤碼（`ssrf_blocked`、`port_not_allowed`、`protocol_not_allowed`、`credentials_not_allowed`、`invalid_url`、`dns_failed`、`invalid_request`、`unsupported_body`）。`connection_failed`、`timeout` 可能發生在送出之後，不加入。`ssrf_blocked` 有一處發生在 socket 連上之後的複查（縱深防禦）：此時目的地不是供應商登記的位址，供應商不可能計入，所以同樣視為沒送出。

## 尚未完成

- **Web Push**：本層只有 `notifier.notifyPending(owner, summary)` 介面（`src/payments/notifier.js`，預設什麼都不做）與 `PushSubscription` 資料表。同事實作 `src/push/` 後，在 `main()` 把 notifier 傳進 `createPayments`。
- 主控台前端（登入頁、授權同意頁、待簽付款頁、本機常用清單、證據同步、passkey）。
- 部署：Windows 服務 `X402-Agent`、Cloudflare Tunnel 的子網域 ingress、備份（資料庫與主金鑰分開）、監控與告警。
- 主金鑰輪替；證據的保存期限與清理（以鏈上事件為準，規劃 §6.5）；會話金鑰在 Exit 訊號（`ExitRequested`）與餘額 `deficit` 時停用（規劃 §6.4「停用會話的訊號」，目前只有撤銷、嚴格用完、過期、結果不明）。
- Prisma 版的整組付款層端對端測試只在本機的測試 Postgres 跑過；CI 還沒有接上。
- A0 原型驗證中尚未做的項目（手機簽名、Privy passkey 的使用者端實測、MCP tasks／SDK v2）。claude.ai、Claude Desktop 的 Chat 分頁與獨立的 Claude Code CLI 已實際連線，見規劃文件第 10 節。
- refresh token 家族沒有絕對的存活期上限（每次輪替都延長到 `REFRESH_TOKEN_TTL_SECONDS`）。
- 授權碼換權杖的 redirect_uri 若請求沒帶，視為相符（RFC 6749 §4.1.3 的「授權請求沒帶才可省略」在 SDK 預設填入單一 redirect 的行為下無法分辨）。
- 沒有 MCP session：不支援伺服器主動推送與可續傳的串流（長等待靠單一 POST 的串流保活）。
