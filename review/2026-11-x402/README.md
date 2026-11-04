# 審查用腳本（2026-11，REVIEW_DOCS_X402_2026-11.md）

不屬於產品程式；不修改 `Backend/`、`foundry/`、`frontend/`，不送公開鏈交易，不讀 `.env`。報告在 repo 根目錄的
`REVIEW_DOCS_X402_2026-11.md`。

| 路徑 | 用途 | 執行方式（repo 根目錄，需先在 Backend 執行 npm ci） |
|---|---|---|
| `interop/` | 官方 x402 SDK（@x402/* 2.29.0）與本專案的互通測試 T1～T3 | 見 `interop/README.md` |
| `checks/vector-check.js` | 從 Solidity 原始碼擷取 typehash，獨立重算 EIP-712 digest 並與後端比對；列出 prepare 回傳的 typedData.types | `cd Backend && node ../review/2026-11-x402/checks/vector-check.js` |
| `checks/highs_repro.js` | 確認 `normalizeSignature` 對 high-s 的處理（A-L1） | `cd Backend && DATABASE_URL=postgresql://u:u@127.0.0.1:1/u node ../review/2026-11-x402/checks/highs_repro.js` |
| `checks/txpool_check.js` | 直接驅動 `sdk/common/txpool.js` 的 step，核對規格 §17 規則 1～7 | `node review/2026-11-x402/checks/txpool_check.js` |
| `checks/recompute_eval.py` | 只用標準函式庫，從 `Backend/experiments` 的原始資料重算評估報告的數字 | `python3 -I review/2026-11-x402/checks/recompute_eval.py Backend` |
