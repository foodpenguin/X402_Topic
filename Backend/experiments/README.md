# 評估實驗

[評估報告](../docs/Evaluation_Report.md)中的每個數字、表與圖都由這裡的腳本與原始資料產生。

| 檔案 | 內容 | 環境 |
|---|---|---|
| `exp1-latency.js` | EXP-1：每次 API 呼叫的端對端延遲（逐筆鏈上支付、每次線上驗證、直連） | 本機 anvil ＋ PostgreSQL ＋ Redis |
| `exp1-testnet.js` | EXP-1：同上，在 Base Sepolia 以真實的 USDC 量逐筆鏈上支付與直連 | 公開測試網 |
| `exp2-crosschain.js` | EXP-2：跨鏈入金的等待時間（Solver 墊付、CCTP 快速、CCTP 標準） | 公開測試網（Ethereum Sepolia → Base Sepolia） |
| `exp3-gas.js` | EXP-3：批次結算的 gas（forge）與測試網實際交易的費用 | forge；公開測試網（唯讀） |
| `exp4-throughput.js` | EXP-4：供應商驗證、Gateway 簽發與線上驗證的吞吐量 | 本機 |
| `exp5-security.js` | EXP-5：威脅與測試的對照表 | 讀取測試檔 |
| `analysis/analyze.py` | 統計（中位數、p95、p99、bootstrap 信賴區間、Mann-Whitney U）與圖表 | Python 3（numpy、scipy、pandas、matplotlib） |
| `data/` | 原始資料（CSV）、每次執行的環境紀錄（`*.run.json`）、`summary.json`、`summary.md` | |
| `figures/` | 圖 | |

## 重現

本機的實驗需要測試用的 PostgreSQL 與 Redis（`npm run test:env:up`）以及 foundry：

```bash
cd Backend
node experiments/exp1-latency.js           # 約 15 分鐘（逐筆鏈上支付要等出塊）
node experiments/exp3-gas.js               # forge 的批次量測
node experiments/exp4-throughput.js
node experiments/exp5-security.js
python experiments/analysis/analyze.py     # 重新產生 summary 與圖
```

測試網的實驗會送出真實的測試網交易，需要 `scripts/testnet/` 的部署與金鑰設定（見 [Runbook](../docs/Runbook_v3_Cutover.md)），一次只能執行一支：

```bash
node experiments/exp2-crosschain.js --mode solver-2conf    # 另有 solver-1conf、cctp-fast、cctp-standard
node experiments/exp1-testnet.js                           # 需先執行過 test/testnet/t06-agent.js
node experiments/exp3-gas.js --receipts experiments/data/exp3-receipts.json
```

## 讀數字時要知道的事

- 本機實驗把用戶端、供應商與 Gateway 放在同一台機器、同一個 Node.js 行程（單一執行緒）。延遲不含真實的網路距離（以注入的延遲模擬），
  吞吐量是三者共用一個 CPU 核心時的下限。
- 測試網的時間受公開 RPC 的行為影響：節點之間有讀取落後，`safe` 區塊落後最新區塊數十秒到數分鐘。
  報告把「鏈上入帳」與「Gateway 帳本可用」分開列出，後者包含等待 `safe` 區塊的時間。
- 測試網的 gas 價格與主網不同。費用的比較以 gas 用量與資料大小為主；以 wei 計的金額只代表量測當時的測試網。
- 測試網上 Uniswap 池子的價格是任意的，與市場無關。
- 樣本數寫在每個表內。跨鏈實驗每種路徑 10 筆，信賴區間很寬，只適合看量級。
