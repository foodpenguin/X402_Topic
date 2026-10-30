#!/usr/bin/env node
// scripts/provider-settle.js
// 供應商自行送鏈結算（規格 v3 §3 階段二；D14；TASK-BE-18）— **不需要 Gateway 在線**
//
// 只需要：一個 RPC、供應商保存的證據包、以及付 gas 的金鑰。不讀取 Gateway 的資料庫、設定或 API。
// 參考實作：供應商可原樣使用，或依此在自己的系統內實作。
//
// 證據包（version "x402-evidence-v3"）取得方式（都必須在 Gateway 正常時先保存）：
//   - POST /v1/provider/report 的回應 `evidence`（含結算附署，階段一即可自行送鏈）
//   - GET  /v1/provider/{address}/evidence（AuthQuery 簽名；整批匯出）
//   - 未曾向 Gateway 回報的憑證：以收到的 PaymentPayload 自行組出（見 --from-payment）
//
// 用法：
//   node scripts/provider-settle.js --rpc <url> --evidence <file.json> [--dry-run]
//   node scripts/provider-settle.js --rpc <url> --from-payment <payload.json> --amount <最小單位> [--dry-run]
// 環境變數：
//   PROVIDER_KEY   供應商私鑰。用於付 gas；使用 --from-payment 時也用來簽 UsageReport。
//                  （送出者不必是供應商本人，任何有 gas 的帳戶都可代送已簽好的證據。）
//
// <file.json> 可以是單一證據包、證據包陣列、{ data: [{ evidence }] }（Gateway 的整批匯出）、
// { items: [{ evidence }] }（前端的整批匯出檔）或 { ticket, evidence }（單張下載）；格式見 sdk/provider/evidence.js。
//
// 項目多時依交易的 gas 與大小上限分成多筆交易、期限早的先送（Base 的單筆交易約 120 筆就會超過上限）。
// 在途交易的重送、加價、放棄與「被取代」依規格 v3 §17（與 Gateway 共用的規則）。
// 一直重試到每張憑證都有最終結果，最多等 --max-wait-minutes（預設 30）分鐘；每輪之間有間隔（5 秒起、加倍到 60 秒）。
// 最終結果只有三種：已在鏈上結算、沒有可結算的金額、結算期限已過。在途、被放棄、被取代的交易與 RPC 錯誤都不是：下一輪重新預檢（第三輪審查 T-2）。
//
// 結束狀態：
//   0  每張憑證都有最終結果（--dry-run 一律 0）
//   1  證據或設定錯誤（鏈不符、缺 authorization、混了不同 Vault），或其他非 RPC 的錯誤
//   2  用法錯誤
//   3  等待超過 --max-wait-minutes 仍有憑證沒有最終結果（輸出的 items 逐筆列出原因）
//   4  連續 --max-rpc-errors（預設 5）輪都遇到 RPC 錯誤（審查 R-7）
//
// 時間規則（由合約強制，本腳本只是事先檢查並說明）：
//   now ≤ expiresAt + SETTLEMENT_GRACE              需要 Gateway 結算附署
//   之後到 expiresAt + GRACE + SELF_SETTLE_WINDOW    不需要結算附署
//   更晚                                             不能再結算

"use strict";

const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");

// 結算邏輯在 sdk/（供應商端的參考實作；不依賴 Gateway 的程式）
const credential = require("../sdk/common/credential");
const { selfSettle, memoryPendingTx } = require("../sdk/provider/settle");
const txpool = require("../sdk/common/txpool");
const { shortMessage } = require("../sdk/common/redact");
const { loadEvidenceFile } = require("../sdk/provider/evidence");

const VAULT_ABI = require(path.join(__dirname, "..", "src", "chain", "abis.generated.json")).Vault;

function arg(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

/** 由收到的 PaymentPayload 與自簽的用量回報組出證據包（從未向 Gateway 回報的憑證） */
async function fromPayment(file, amount, wallet, chainId) {
  const pp = JSON.parse(fs.readFileSync(file, "utf8"));
  const p = pp.payload;
  const vault = pp.accepted?.extra?.vault;
  if (!vault) throw new Error("PaymentPayload.accepted.extra.vault is required");
  const signed = await credential.signUsageReport(wallet, { chainId, vault }, {
    macaroonId: p.authorization.macaroonId,
    actualAmount: BigInt(amount),
    reportedAt: Math.floor(Date.now() / 1000),
  });
  return credential.buildEvidence(pp, { chainId, vault }, signed, null);
}

/** 結束狀態（見檔案開頭） */
const EXIT = Object.freeze({ OK: 0, ERROR: 1, USAGE: 2, NOT_FINAL: 3, RPC_ERRORS: 4 });

/** 迴圈的結果 → 結束狀態 */
function exitCodeOf(loop, { dryRun = false } = {}) {
  if (!loop.out || loop.reason === "invalid-evidence" || loop.reason === "error") return EXIT.ERROR;
  if (loop.reason === "rpc-errors") return EXIT.RPC_ERRORS;
  if (dryRun) return EXIT.OK;
  return loop.reason === "done" ? EXIT.OK : EXIT.NOT_FINAL;
}

/**
 * 重試迴圈（審查 R-7；第三輪審查 T-2）：呼叫 run() 直到每張憑證都有最終結果（selfSettle 的 items[].final）、逾時，或連續的 RPC 錯誤超過上限。
 * 每輪之間等待 initialDelayMs，之後加倍到 maxDelayMs；有交易上鏈（有進展）時間隔重新開始。
 *   - 一輪是否「遇到 RPC 錯誤」以 selfSettle 回報的 out.rpcErrors 判斷（第二輪審查 S-7），不比對原因字串：
 *     交易在途時查收據、查 nonce、重送的錯誤不會出現在各筆的原因裡。
 *   - run() 拋出的錯誤：只有連線、逾時、限流這類（sdk/common/txpool.js 的 retryable）才當成 RPC 錯誤重試；
 *     證據與設定的錯誤（INVALID_EVIDENCE：鏈不符、缺 authorization、混了不同 Vault）與其他錯誤立即結束（S-6）。
 *   - 被放棄或被取代的在途交易不是最終結果：它的項目在下一輪重新預檢（不因為這一輪沒有待送的批次就結束）。
 * @returns {Promise<{out:object|null, all:{txs:object[], rejected:object[]}, rounds:number, ok:boolean|null, reason:string, error?:string}>}
 *   reason：done（全部都有最終結果）｜timeout（等待超過上限）｜rpc-errors｜invalid-evidence｜error
 */
async function settleUntilDone({ run, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), nowMs = Date.now, maxWaitMs = 30 * 60_000, maxRpcErrors = 5, initialDelayMs = 5_000, maxDelayMs = 60_000, dryRun = false }) {
  const until = nowMs() + maxWaitMs;
  const all = { txs: [], rejected: [] };
  let out = null;
  let rounds = 0;
  let rpcErrors = 0;
  let delay = initialDelayMs;
  let error;
  for (;;) {
    rounds++;
    let rpcFailed = false;
    try {
      out = await run();
      all.txs.push(...out.txs);
      all.rejected.push(...out.rejected);
      const progressed = out.txs.length > 0;
      if (progressed) delay = initialDelayMs;
      rpcFailed = !progressed && (out.rpcErrors || 0) > 0;
    } catch (e) {
      error = shortMessage(e);
      if (e.code === "INVALID_EVIDENCE") return { out, all, rounds, ok: false, reason: "invalid-evidence", error };
      if (txpool.classifyBroadcastError(e) !== txpool.CLASS.RETRYABLE) return { out, all, rounds, ok: false, reason: "error", error };
      rpcFailed = true;
    }
    if (rpcFailed) {
      if (++rpcErrors >= maxRpcErrors) return { out, all, rounds, ok: false, reason: "rpc-errors", error };
    } else rpcErrors = 0;
    if (dryRun && out) return { out, all, rounds, ok: null, reason: "done" };
    const final = !rpcFailed && !!out && !out.pending && out.items.length > 0 && out.items.every((i) => i.final === true);
    if (final) return { out, all, rounds, ok: true, reason: "done" };
    if (nowMs() + delay > until) return { out, all, rounds, ok: false, reason: "timeout", error };
    await sleep(delay);
    delay = Math.min(delay * 2, maxDelayMs);
  }
}

async function main() {
  const rpc = arg("--rpc");
  const evidenceFile = arg("--evidence");
  const paymentFile = arg("--from-payment");
  const dryRun = process.argv.includes("--dry-run");
  if (!rpc || (!evidenceFile && !paymentFile)) {
    console.error("usage: provider-settle.js --rpc <url> (--evidence <file> | --from-payment <file> --amount <n>) [--dry-run]");
    process.exit(EXIT.USAGE);
  }
  if (!process.env.PROVIDER_KEY) throw new Error("PROVIDER_KEY is required");

  const provider = new ethers.JsonRpcProvider(rpc);
  const { chainId } = await provider.getNetwork();
  const wallet = new ethers.Wallet(process.env.PROVIDER_KEY, provider);

  const evidences = evidenceFile ? loadEvidenceFile(evidenceFile) : [await fromPayment(paymentFile, arg("--amount"), wallet, Number(chainId))];
  if (evidences.length === 0) throw new Error("no evidence found");

  // 交易還在途（等待逾時）時繼續等、必要時提高手續費；同一個在途紀錄只存在這個行程裡
  const pendingTx = memoryPendingTx();
  const loop = await settleUntilDone({
    run: () => selfSettle({ wallet, evidences, dryRun, vaultAbi: VAULT_ABI, pendingTx }),
    maxWaitMs: Number(arg("--max-wait-minutes") || 30) * 60_000,
    maxRpcErrors: Number(arg("--max-rpc-errors") || 5),
    dryRun,
  });
  const { out, all } = loop;
  const code = exitCodeOf(loop, { dryRun });
  if (code === EXIT.ERROR) {
    // 證據或設定錯誤、其他非 RPC 的錯誤：顯示原始訊息並以非零結束
    console.error(JSON.stringify({ error: loop.error || "rpc unavailable", rounds: loop.rounds, reason: loop.reason }));
    process.exit(code);
  }
  if (loop.reason === "rpc-errors") out.stopped = { reason: "too many consecutive rpc errors", rounds: loop.rounds, error: loop.error };
  if (loop.reason === "timeout") out.stopped = { reason: "wait limit reached; some items have no final result yet", rounds: loop.rounds };
  // 最後一次呼叫的 items 反映每張憑證的最新狀態（final 標示是否已是最終結果）；txs 與 rejected 累計所有呼叫
  out.txs = all.txs;
  out.rejected = all.rejected;
  out.posted = all.txs.reduce((n, x) => n + x.items.length, 0) || out.posted;
  out.applied = all.txs.reduce((n, x) => n + x.applied, 0);
  out.tx = all.txs.length ? all.txs[all.txs.length - 1].hash : null;
  out.final = { items: out.items.length, final: out.items.filter((i) => i.final).length, exitCode: code };
  console.log(JSON.stringify(out, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2));
  process.exit(code);
}

if (require.main === module) {
  main().catch((e) => {
    console.error(JSON.stringify({ error: e.shortMessage || e.message }));
    process.exit(EXIT.ERROR);
  });
}

module.exports = { settleUntilDone, exitCodeOf, EXIT };
