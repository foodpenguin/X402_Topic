# X402_Topic（Settle402）

給 AI Agent 與 API 服務的 USDC 微支付協議：使用者把 USDC 存進鏈上 Vault，簽圈存授權並由 Gateway 附署成為支付憑證；
供應商離線驗證憑證、提供服務後簽用量回報；Gateway 每小時把結算批次送上鏈（每張憑證以 `macaroonId` 只結算一次）。
Gateway 不配合或停機時，供應商可在寬限期後自行送鏈結算，使用者可走 Exit 取回餘額。

目前部署在 Base Sepolia 測試網（`chainId=84532`）：2026-11-18 重新部署（部署區塊 60264519，位址見 `foundry/deployments/84532.json`），
已包含 2026-10-27 的合約修正（Exit 挑戰釋放、雙簽補償、代送同意防重放）；跨鏈入金的來源鏈 Ethereum Sepolia 與 Arbitrum Sepolia 都已完成測試網驗收（`TODO.md` §18）。
治理為單一 EOA、沒有 timelock，未經第三方審計；可上線程度與限制見下列文件。

AI 代理可以直接用 `Backend/sdk/agent`（無頭代理），或透過 `Backend/examples/agent-mcp`（MCP server，給 Claude、opencode 這類 LLM 代理用，
預算上限由程式強制）；擁有者在主控台的「代理錢包」頁（`/agents`）登記代理、替代理入金、產生預算政策檔。

## 目錄

| 目錄 | 內容 | 測試 |
|---|---|---|
| `foundry/` | Solidity 合約（Vault、Registry、Dispute、ExitManager、Solver、DepositRouter、SourceRouter） | `cd foundry && forge build && forge test`；`node scripts/check-storage-layout.js` |
| `Backend/` | Gateway API、Indexer、背景 workers；`sdk/` 供應商與代理端參考實作；`examples/` 示範與代理錢包的 MCP server（`examples/agent-mcp/`）；`experiments/` 評估實驗 | `cd Backend && npm ci && npm test`；整合測試：`npm run test:env:up && npm run test:int`（需要 Docker 與 foundry）；MCP server：`cd Backend/examples/agent-mcp && npm ci && npm test && npm run test:int` |
| `frontend/` | Next.js 前端（官網與主控台） | `cd frontend && npm ci && npm test && npm run build` |

OpenZeppelin 以 git submodule 收錄，clone 時請加 `--recursive`（或之後執行 `git submodule update --init --recursive`）。

## 文件

- [AGENTS.md](AGENTS.md)：產品方向、已採納的決策 D1～D22 與協作規範
- [協議規格 v3](Backend/docs/Protocol_Spec_v3.md)：時間窗、簽名、帳本、狀態轉移、跨鏈、Gasless、Zap、會話協議、E2EE 與交易重送
- [介面設計總覽](Backend/docs/X402_Interface_Design.md)：§0 是目前的架構與組成；§1 以後是 v2 的設計與歷史審查紀錄
- [代理錢包規劃](AGENT_WALLET_PLAN_2026-11.md)、[MCP server README](Backend/examples/agent-mcp/README.md)：代理錢包的規格、預算規則與威脅模型
- [TODO.md](TODO.md)、[IMPLEMENTATION_PROGRESS.md](IMPLEMENTATION_PROGRESS.md)：任務清單與各階段的驗證證據
- [評估報告](Backend/docs/Evaluation_Report.md)：延遲、跨鏈等待、gas 與吞吐量的實測
- [PROJECT_OVERVIEW.md](PROJECT_OVERVIEW.md)、[CODE_REVIEW_2026-10-27.md](CODE_REVIEW_2026-10-27.md)、[FIX_PLAN_2026-10-27.md](FIX_PLAN_2026-10-27.md)：專案導覽、程式審查與修正規劃
- [前端結構](frontend/docs/STRUCTURE.md)、[供應商指南](Backend/docs/Provider_Guide_v3.md)
