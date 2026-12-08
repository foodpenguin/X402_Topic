#!/usr/bin/env node
// experiments/exp2-crosschain.js
// EXP-2：跨鏈入金的等待時間（Ethereum Sepolia → Base Sepolia；真實的 Circle CCTP V2 與證明服務）。
// **會送出兩條測試網的真實交易**（每筆約 0.2 USDC）。只允許在 scripts/testnet/setup-env.js 產生的測試網設定下執行。
//
// 四種路徑，各 N 筆：
//   solver-2conf   標準 finality 的燒毀，來源鏈 2 個確認後由 Solver 墊付（本專案的預設）
//   solver-1conf   同上，1 個確認即墊付（Solver 承擔較高的重組風險）
//   cctp-fast      Circle 快速轉帳（finality threshold 1000，付 Circle 的快速費用），不經 Solver
//   cctp-standard  標準 finality，不墊付：等 Circle 的證明後直接入帳
//
// 量測（每筆）：
//   vault_credit_s  來源鏈燒毀交易的區塊時間 → 目標鏈 Vault 入帳交易的區塊時間（兩條鏈自己的時間戳）
//   ledger_s        來源鏈燒毀交易的區塊時間 → Gateway 帳本反映這筆入帳（本機觀察到的時間；受 Indexer 等待 safe 區塊影響）
// 墊付由本機行程內的 watcher／bot／relayer 每約 2 秒輪一次；常駐部署的輪詢間隔相近（預設 3～5 秒）。
// 燒毀在納入區塊（1 個確認）後立即以 POST /crosschain/deposits 登記，與前端的做法相同。
//
//   node experiments/exp2-crosschain.js --mode solver-2conf [--n 10] [--amount 200000]
// 每種路徑各執行一次（solver-1conf 需要不同的確認數設定，由本腳本在啟動 Gateway 前覆寫）。
// 結果寫入 experiments/data/exp2-crosschain.csv（同一種路徑重跑會取代舊的列）。
// 以 --source 指定 Ethereum Sepolia 以外的來源鏈時，寫入 exp2-crosschain-<chainId>.csv。

"use strict";

const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const { DATA, arg, sleep, saveRunInfo } = require("./lib");

const MODE = arg("--mode");
const N = Number(arg("--n", 10));
const AMOUNT = BigInt(arg("--amount", "200000"));
const MODES = ["solver-2conf", "solver-1conf", "cctp-fast", "cctp-standard"];
const COLUMNS = ["mode", "i", "amount", "source_tx", "source_block", "source_ts", "path", "credit_tx", "credit_block", "credit_ts", "vault_credit_s", "ledger_s"];

async function main() {
  if (!MODES.includes(MODE)) throw new Error(`--mode must be one of ${MODES.join(", ")}`);
  const { setup, teardown, log, evidenceName, requestedSource } = require("../test/testnet/env");
  // 多來源鏈設定（CROSSCHAIN_SOURCES）下，確認數是各來源鏈自己的變數；未指定 --source 時為 Ethereum Sepolia
  const srcChainId = require("../scripts/testnet/lib").CHAINS[requestedSource() || "ethereumSepolia"].chainId;
  const env = await setup({ env: { [`CROSSCHAIN_SOURCE_${srcChainId}_CONFIRMATIONS`]: MODE === "solver-1conf" ? "1" : "2" } });
  const rows = [];
  let stop = false;
  try {
    const xc = env.xc;
    const cctp = require("../src/crosschain/cctp");
    const x = xc.config;
    // 本次使用的來源鏈是 xc.source（--source 指定；省略時為第一條），不是 x.source（固定為第一條）
    const user = env.address("user");
    const w = xc.srcWallet("user");
    const usdc = new ethers.Contract(xc.source.usdc, ["function allowance(address,address) view returns (uint256)", "function approve(address,uint256) returns (bool)"], w);
    const messenger = new ethers.Contract(xc.source.tokenMessenger, cctp.TOKEN_MESSENGER_ABI, w);
    const solver32 = cctp.toBytes32(x.solver);
    if ((await usdc.allowance(user, xc.source.tokenMessenger)) < AMOUNT * BigInt(N)) await env.dependent(() => usdc.approve(xc.source.tokenMessenger, ethers.MaxUint256));

    const fast = MODE === "cctp-fast";
    const useBot = MODE.startsWith("solver");
    let maxFee = 0n;
    if (fast) {
      const q = await env.api("GET", `/crosschain/quote?amount=${AMOUNT}&mode=fast&sourceChainId=${xc.source.chainId}`);
      if (q.status !== 200) throw new Error("quote failed: " + JSON.stringify(q.body));
      maxFee = BigInt(q.body.maxFee);
    }
    await env.sync();

    // 背景驅動：來源鏈監看 → （墊付）→ 轉送 → Indexer。與送出燒毀並行
    const driver = (async () => {
      while (!stop) {
        try {
          await xc.workers.watcher.runOnce();
          if (useBot) await xc.workers.bot.runOnce();
          await xc.workers.relayer.runOnce();
          await env.pump();
        } catch (e) {
          log("driver error", { error: e.message });
        }
        await sleep(1500);
      }
    })();

    // 依序送出 N 筆燒毀（每筆在納入區塊後立即登記）
    for (let i = 0; i < N; i++) {
      const salt = ethers.hexlify(ethers.randomBytes(32));
      const receipt = await env.dependent(async () =>
        messenger.depositForBurnWithHook(AMOUNT, x.localDomain, solver32, xc.source.usdc, solver32, maxFee, fast ? x.fastFinalityThreshold : x.standardFinalityThreshold, cctp.encodeHook(user, salt))
      );
      const block = await xc.sourceProvider.getBlock(receipt.blockNumber);
      const txHash = receipt.hash.toLowerCase();
      await env.api("POST", "/crosschain/deposits", { sourceChainId: xc.source.chainId, txHash });
      rows.push({ mode: MODE, i, amount: AMOUNT.toString(), source_tx: txHash, source_block: receipt.blockNumber, source_ts: block.timestamp });
      log(`burn ${i + 1}/${N}`, { tx: txHash, block: receipt.blockNumber });
    }

    // 等每一筆在 Vault 入帳、帳本反映
    const end = Date.now() + 60 * 60 * 1000;
    for (;;) {
      let open = 0;
      for (const r of rows) {
        if (r.ledger_s !== undefined) continue;
        const d = await xc.depositOf(r.source_tx);
        if (!d) {
          open++;
          continue;
        }
        if (r.credit_ts === undefined) {
          const creditBlock = d.frontBlockNumber ?? (d.outcome === "DIRECT" ? d.settleBlockNumber : null);
          if (creditBlock !== null && creditBlock !== undefined) {
            const b = await env.provider.getBlock(Number(creditBlock));
            if (b) {
              Object.assign(r, { path: d.frontBlockNumber ? "SOLVER" : "DIRECT", credit_tx: d.frontTxHash ?? d.settleTxHash, credit_block: Number(creditBlock), credit_ts: b.timestamp, vault_credit_s: b.timestamp - r.source_ts });
              log(`credited ${r.i + 1}/${N}`, { seconds: r.vault_credit_s, path: r.path });
            }
          }
        }
        if (r.credit_ts !== undefined) {
          const v = (await env.api("GET", `/crosschain/deposits/${d.id}`)).body;
          if (v.credit && v.credit.ledgerApplied) r.ledger_s = Math.round(Date.now() / 1000) - r.source_ts;
        }
        if (r.ledger_s === undefined) open++;
      }
      if (open === 0) break;
      if (Date.now() > end) {
        log("timeout: recording what completed", { open });
        break;
      }
      await sleep(5000);
    }

    // 墊付的項目等 CCTP 報銷完成再結束（不留未結案的墊付）；最多再等 30 分鐘
    // --no-wait：不等報銷就結束；之後執行的路徑（同一個資料庫）會由轉送者繼續完成
    if (useBot && !process.argv.includes("--no-wait")) {
      const until = Date.now() + 30 * 60 * 1000;
      for (;;) {
        const pending = await env.prisma.crossChainDeposit.count({ where: { sourceTxHash: { in: rows.map((r) => r.source_tx) }, status: { not: "COMPLETED" } } });
        if (pending === 0 || Date.now() > until) break;
        await sleep(15000);
      }
    }
    stop = true;
    await driver;

    // 寫入（取代同一種路徑的舊資料）
    fs.mkdirSync(DATA, { recursive: true });
    // 預設來源鏈（Ethereum Sepolia）寫入 exp2-crosschain.csv；其他來源鏈（--source）的檔名加上 chainId，不取代預設來源鏈的資料
    const base = evidenceName("exp2-crosschain", env);
    const file = path.join(DATA, `${base}.csv`);
    let kept = [];
    if (fs.existsSync(file)) kept = fs.readFileSync(file, "utf8").trim().split("\n").slice(1).filter((l) => l && !l.startsWith(MODE + ","));
    const lines = rows.map((r) => COLUMNS.map((c) => (r[c] === undefined || r[c] === null ? "" : String(r[c]))).join(","));
    fs.writeFileSync(file, [COLUMNS.join(","), ...kept, ...lines].join("\n") + "\n");
    saveRunInfo(`${base}.${MODE}`, {
      mode: MODE,
      n: N,
      amount: AMOUNT.toString(),
      sourceChainId: xc.source.chainId,
      destinationChainId: 84532,
      solver: x.solver,
      confirmations: xc.source.confirmations,
      completed: rows.filter((r) => r.vault_credit_s !== undefined).length,
    });
    const done = rows.filter((r) => r.vault_credit_s !== undefined).map((r) => r.vault_credit_s).sort((a, b) => a - b);
    log("done", { mode: MODE, completed: done.length, medianSeconds: done.length ? done[Math.floor(done.length / 2)] : null, min: done[0], max: done[done.length - 1] });
  } finally {
    stop = true;
    await teardown(env);
  }
}

main().catch((e) => {
  console.error("[exp2] FAILED:", e.shortMessage || e.message);
  process.exit(1);
});
