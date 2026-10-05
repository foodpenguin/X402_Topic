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
// <file.json> 可以是單一證據包、證據包陣列，或 { data: [{ evidence }] }（整批匯出的格式）。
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
const { selfSettle } = require("../sdk/provider/settle");

const VAULT_ABI = require(path.join(__dirname, "..", "src", "chain", "abis.generated.json")).Vault;

function arg(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function loadEvidence(file) {
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  const list = Array.isArray(raw) ? raw : Array.isArray(raw.data) ? raw.data : [raw];
  return list.map((x) => x.evidence || x);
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

async function main() {
  const rpc = arg("--rpc");
  const evidenceFile = arg("--evidence");
  const paymentFile = arg("--from-payment");
  const dryRun = process.argv.includes("--dry-run");
  if (!rpc || (!evidenceFile && !paymentFile)) {
    console.error("usage: provider-settle.js --rpc <url> (--evidence <file> | --from-payment <file> --amount <n>) [--dry-run]");
    process.exit(2);
  }
  if (!process.env.PROVIDER_KEY) throw new Error("PROVIDER_KEY is required");

  const provider = new ethers.JsonRpcProvider(rpc);
  const { chainId } = await provider.getNetwork();
  const wallet = new ethers.Wallet(process.env.PROVIDER_KEY, provider);

  const evidences = evidenceFile ? loadEvidence(evidenceFile) : [await fromPayment(paymentFile, arg("--amount"), wallet, Number(chainId))];
  if (evidences.length === 0) throw new Error("no evidence found");
  const out = await selfSettle({ wallet, evidences, dryRun, vaultAbi: VAULT_ABI });
  console.log(JSON.stringify(out, null, 2));
  process.exit(dryRun || out.posted === 0 || (out.applied === out.posted && out.rejected.length === 0) ? 0 : 1);
}

main().catch((e) => {
  console.error(JSON.stringify({ error: e.shortMessage || e.message }));
  process.exit(1);
});
