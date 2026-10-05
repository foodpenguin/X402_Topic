### EXP-1 每次呼叫的端對端延遲（毫秒）

| 模式 | 網路延遲（單向） | 出塊時間 | n | 中位數 | 95% CI | p95 | p99 |
|---|---|---|---|---|---|---|---|
| A | 0 ms | 2 s | 40 | 1,105.2 | 675.8–1,371.9 | 1,972.2 | 1,986.0 |
| A | 0 ms | 12 s | 20 | 6,039.2 | 3,978.0–11,196.4 | 11,931.5 | 11,939.9 |
| A | 20 ms | 2 s | 40 | 1,421.0 | 1,108.9–1,557.0 | 2,164.9 | 2,176.5 |
| A | 80 ms | 2 s | 40 | 1,181.5 | 918.3–1,610.4 | 2,289.6 | 2,370.0 |
| B | 0 ms | — | 200 | 21.7 | 20.6–22.4 | 27.1 | 29.0 |
| B | 20 ms | — | 200 | 138.8 | 138.5–139.0 | 141.0 | 142.0 |
| B | 80 ms | — | 200 | 387.5 | 386.9–387.9 | 391.5 | 392.8 |
| C | 0 ms | — | 200 | 14.9 | 14.5–15.2 | 19.3 | 20.9 |
| C | 20 ms | — | 200 | 61.9 | 61.5–62.3 | 74.9 | 76.8 |
| C | 80 ms | — | 200 | 185.7 | 185.3–186.0 | 189.0 | 198.5 |
| C-first | 0 ms | — | 40 | 152.1 | 144.4–154.8 | 173.9 | 183.0 |
| C-first | 20 ms | — | 40 | 418.8 | 415.9–429.2 | 448.9 | 449.9 |
| C-first | 80 ms | — | 40 | 1,029.3 | 1,025.6–1,039.6 | 1,072.5 | 1,079.6 |

Mann-Whitney U（雙尾）：

| 比較 | 網路延遲 | U | p |
|---|---|---|---|
| C 與 B | 0 ms | 1,954 | 6.39e-55 |
| C 與 C-first | 0 ms | 0 | 1.90e-23 |
| C 與 A | 0 ms | 0 | 1.90e-23 |
| C 與 B | 20 ms | 0 | 4.83e-67 |
| C 與 C-first | 20 ms | 0 | 1.90e-23 |
| C 與 A | 20 ms | 0 | 1.90e-23 |
| C 與 B | 80 ms | 0 | 4.83e-67 |
| C 與 C-first | 80 ms | 0 | 1.90e-23 |
| C 與 A | 80 ms | 0 | 1.90e-23 |

### EXP-1（Base Sepolia）每次呼叫的端對端延遲（毫秒）

| 模式 | n | 中位數 | 95% CI | p95 | 最大 |
|---|---|---|---|---|---|
| A | 30 | 1,240.1 | 1,233.4–1,255.3 | 1,690.0 | 4,404.0 |
| C | 30 | 15.2 | 14.5–16.3 | 21.0 | 23.6 |
| C-first | 5 | 569.7 | 554.8–624.7 | 615.3 | 624.7 |

A 與 C 的 Mann-Whitney U：U = 900，p = 3.02e-11

### EXP-2 跨鏈入金：來源鏈燒毀上鏈到可用的時間（秒）

| 路徑 | n | 到 Vault 入帳：中位數 | 95% CI | 最小 | 最大 | 到帳本可用：中位數 |
|---|---|---|---|---|---|---|
| solver-1conf | 10 | 22.0 | 20.0–24.0 | 20.0 | 30.0 | 171.0 |
| solver-2conf | 10 | 33.0 | 30.0–42.0 | 30.0 | 48.0 | 188.5 |
| cctp-fast | 10 | 24.0 | 22.0–37.0 | 22.0 | 62.0 | 210.0 |
| cctp-standard | 10 | 989.0 | 920.0–1,058.0 | 868.0 | 1,122.0 | 1,115.0 |

| 比較 | U | p |
|---|---|---|
| solver-2conf vs cctp-standard | 0 | 1.77e-04 |
| solver-2conf vs cctp-fast | 72 | 9.37e-02 |
| solver-1conf vs solver-2conf | 2 | 2.47e-04 |

### EXP-3 批次結算的 gas（每張憑證）

| 批次大小 | 同一對帳戶：每筆 gas | 各不相同的帳戶：每筆 gas | 每筆 calldata（位元組） |
|---|---|---|---|
| 1 | 172,636 | 167,712 | 1,060 |
| 2 | 127,760 | 149,597 | 1,026 |
| 5 | 100,900 | 138,819 | 1,006 |
| 10 | 92,068 | 135,360 | 999 |
| 20 | 87,909 | 133,928 | 995 |
| 50 | 86,212 | 133,937 | 993 |
| 100 | 86,984 | 135,430 | 993 |

基準（測試網實際交易的收據）：

| 操作 | 鏈 | gas | L2 執行費（wei） | L1 資料費（wei） | 合計（wei） |
|---|---|---|---|---|---|
| t01-core: registerProvider | baseSepolia | 334,991 | 2,009,946,000,000 | 7,167,008,411 | 2,017,113,008,411 |
| t01-core: deposit user 20 USDC | baseSepolia | 121,847 | 731,082,000,000 | 6,004,805,940 | 737,086,805,940 |
| t01-core: deposit user2 2 USDC (poisoned for E6) | baseSepolia | 84,847 | 526,337,249,543 | 5,996,503,749 | 532,333,753,292 |
| t01-core: E4 broadcast response lost -> kept in flight -> resolved by receipt; charged once | baseSepolia | 332,628 | 2,323,915,500,840 | 68,793,944,453 | 2,392,709,445,293 |
| t01-core: withdrawals executed on-chain [provider withdraw] | baseSepolia | 108,510 | 698,136,195,420 | 9,332,781,111 | 707,468,976,531 |
| t01-core: withdrawals executed on-chain [user withdraw] | baseSepolia | 108,512 | 681,676,181,920 | 9,489,995,036 | 691,166,176,956 |
| t04-gasless: A gasless deposit confirmed on Base Sepolia | baseSepolia | 163,452 | 980,712,000,000 | 12,330,910,377 | 993,042,910,377 |
| t04-gasless: B gasless burn confirmed on Ethereum Sepolia | ethereumSepolia | 209,110 | 215,795,973,775,470 | 0 | 215,795,973,775,470 |
| t04-gasless: B credited in the Vault [credit] | baseSepolia | 234,236 | 1,405,416,000,000 | 8,257,217,804 | 1,413,673,217,804 |
| t04-gasless: C relayed withdrawal confirmed | baseSepolia | 115,898 | 695,388,000,000 | 15,028,129,457 | 710,416,129,457 |
| t04-gasless: B settled by CCTP [settle] | baseSepolia | 227,081 | 1,362,486,000,000 | 22,257,642,800 | 1,384,743,642,800 |
| t05-zap: A zapAndBurn on Ethereum Sepolia (ETH → USDC → CCTP burn; one transaction) | ethereumSepolia | 245,397 | 256,634,458,931,472 | 0 | 256,634,458,931,472 |
| t05-zap: A credited in the Vault [credit] | baseSepolia | 200,036 | 1,200,216,000,000 | 8,200,104,077 | 1,208,416,104,077 |
| t05-zap: B zapAndDeposit on Base Sepolia (ETH → USDC → Vault; one transaction) | baseSepolia | 212,536 | 1,275,216,000,000 | 9,315,495,725 | 1,284,531,495,725 |
| t05-zap: A settled by CCTP [settle] | baseSepolia | 209,947 | 1,259,682,000,000 | 22,320,919,483 | 1,282,002,919,483 |
| t06-agent: A provider registered on-chain with endpoint and X25519 key | baseSepolia | 278,852 | 1,673,112,000,000 | 8,430,030,579 | 1,681,542,030,579 |
| ERC-20 transfer (USDC) | baseSepolia | 62,159 | 372,954,000,000 | 6,063,103,316 | 379,017,103,316 |
| t06-agent: D settled on-chain by the gateway's batch poster | baseSepolia | 148,100 | 888,600,000,000 | 25,384,624,186 | 913,984,624,186 |
| EIP-3009 transferWithAuthorization (USDC) #1 | baseSepolia | 85,720 | 514,320,000,000 | 12,401,486,016 | 526,721,486,016 |
| EIP-3009 transferWithAuthorization (USDC) #2 | baseSepolia | 85,740 | 514,440,000,000 | 12,418,658,447 | 526,858,658,447 |
| EIP-3009 transferWithAuthorization (USDC) #3 | baseSepolia | 85,740 | 514,440,000,000 | 12,418,658,447 | 526,858,658,447 |

以每次呼叫付一筆 USDC 轉帳（實測 62,159 gas）為基準，節省率 = 1 − (每張憑證的結算 gas ÷ k) ÷ 基準：

| 情境 | 批次大小 | 每張憑證的 gas | 損益平衡的 k | 節省 90% 所需的 k |
|---|---|---|---|---|
| same | 1 | 172,636 | 2.78 | 27.8 |
| same | 10 | 92,068 | 1.48 | 14.8 |
| same | 100 | 86,984 | 1.40 | 14.0 |
| distinct | 1 | 167,712 | 2.70 | 27.0 |
| distinct | 10 | 135,360 | 2.18 | 21.8 |
| distinct | 100 | 135,430 | 2.18 | 21.8 |

### EXP-4 吞吐量（每秒完成的次數；單一 Node.js 行程）

| 項目 | 並行數 | 每秒 | p50（ms） | p95（ms） | 錯誤 |
|---|---|---|---|---|---|
| verify-cpu | 1 | 60.0 | 16.61 | 18.60 | 0 |
| provider-direct | 1 | 62.2 | 15.95 | 18.27 | 0 |
| provider-direct | 4 | 62.2 | 64.19 | 69.93 | 0 |
| provider-direct | 16 | 66.2 | 245.86 | 282.52 | 0 |
| provider-direct | 64 | 70.4 | 996.15 | 1,349.84 | 0 |
| gateway-verify | 1 | 54.0 | 18.31 | 20.89 | 0 |
| gateway-verify | 4 | 73.2 | 54.18 | 60.10 | 0 |
| gateway-verify | 16 | 79.0 | 204.95 | 222.92 | 0 |
| gateway-verify | 64 | 83.2 | 816.09 | 948.18 | 0 |
| gateway-issue | 1 | 16.2 | 61.10 | 72.12 | 0 |
| gateway-issue | 4 | 27.0 | 149.64 | 164.20 | 0 |
| gateway-issue | 16 | 30.4 | 579.09 | 725.75 | 0 |
| gateway-issue | 64 | 35.4 | 2,250.04 | 2,881.49 | 0 |

Gateway 能支撐的 API 呼叫量（依上表的最高速率推算）：

| 每張憑證涵蓋的呼叫數 k | 直連：Gateway 每秒可支撐的呼叫數 | 每次線上驗證：Gateway 每秒可支撐的呼叫數 | 倍數 |
|---|---|---|---|
| 1 | 35 | 83 | 0.4 |
| 10 | 354 | 83 | 4.3 |
| 100 | 3,540 | 83 | 42.5 |
| 1000 | 35,400 | 83 | 425.5 |
