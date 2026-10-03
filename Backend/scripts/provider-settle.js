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

const VAULT_ABI = require(path.join(__dirname, "..", "src", "chain", "abis.generated.json")).Vault;

const REASONS = {
  1: "ALREADY_SETTLED",
  2: "MACAROON_MISMATCH",
  3: "INVALID_AMOUNT",
  4: "WRONG_CHAIN",
  5: "INVALID_USER_SIG",
  6: "INVALID_LOCK_ATTESTATION",
  7: "INVALID_PROVIDER_SIG",
  8: "DEADLINE_PASSED",
  9: "INVALID_SETTLEMENT_ATTESTATION",
  10: "INSUFFICIENT_BALANCE",
};

const USAGE_REPORT_TYPES = {
  UsageReport: [
    { name: "macaroonId", type: "bytes32" },
    { name: "actualAmount", type: "uint256" },
    { name: "reportedAt", type: "uint256" },
  ],
};

function arg(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function sig65(s) {
  return ethers.Signature.from(s).serialized;
}

function toItem(e) {
  if (!e.report || !e.providerSignature) throw new Error(`evidence for ${e.macaroonId} has no signed usage report`);
  const a = e.authorization;
  return {
    auth: {
      user: a.user,
      provider: a.provider,
      macaroonId: a.macaroonId,
      maxCap: BigInt(a.maxCap),
      chainId: BigInt(a.chainId),
      expiresAt: BigInt(a.expiresAt),
      nonce: BigInt(a.nonce),
    },
    userSig: sig65(e.userSignature),
    lockAttestation: sig65(e.lockAttestation),
    report: { macaroonId: e.report.macaroonId, actualAmount: BigInt(e.report.actualAmount), reportedAt: BigInt(e.report.reportedAt) },
    providerSig: sig65(e.providerSignature),
    settlementAttestation: e.settlementAttestation ? sig65(e.settlementAttestation) : "0x",
  };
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
  const report = { macaroonId: p.authorization.macaroonId, actualAmount: BigInt(amount), reportedAt: BigInt(Math.floor(Date.now() / 1000)) };
  const domain = { name: "X402", version: "1", chainId, verifyingContract: vault };
  const providerSignature = await wallet.signTypedData(domain, USAGE_REPORT_TYPES, report);
  return {
    version: "x402-evidence-v3",
    chainId,
    vault,
    macaroonId: p.authorization.macaroonId,
    authorization: p.authorization,
    userSignature: p.signature,
    lockAttestation: p.gatewayAttestation,
    report: { macaroonId: report.macaroonId, actualAmount: report.actualAmount.toString(), reportedAt: report.reportedAt.toString() },
    providerSignature,
    settlementAttestation: null,
  };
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
  const vaultAddr = evidences[0].vault;
  for (const e of evidences) {
    if (Number(e.chainId) !== Number(chainId)) throw new Error(`evidence is for chain ${e.chainId}, RPC is chain ${chainId}`);
    if (ethers.getAddress(e.vault) !== ethers.getAddress(vaultAddr)) throw new Error("evidence bundles refer to different vaults");
  }

  const vault = new ethers.Contract(vaultAddr, VAULT_ABI, wallet);
  const [grace, selfWindow, head] = await Promise.all([vault.SETTLEMENT_GRACE(), vault.SELF_SETTLE_WINDOW(), provider.getBlock("latest")]);
  const now = BigInt(head.timestamp);

  const items = [];
  const report = [];
  for (const e of evidences) {
    const id = e.macaroonId;
    const expiresAt = BigInt(e.authorization.expiresAt);
    let skip = null;
    if (!e.report || BigInt(e.report.actualAmount) === 0n) skip = "zero or missing report (nothing to settle)";
    else if (await vault.isSettled(id)) skip = "already settled on-chain";
    else if (now > expiresAt + grace + selfWindow) skip = "settlement deadline has passed";
    else if (now <= expiresAt + grace && !e.settlementAttestation) {
      skip = `needs Gateway settlement attestation until ${expiresAt + grace} (now ${now}); retry after that`;
    } else {
      const item = toItem(e);
      const [applied] = await vault.postSettlement.staticCall([item]);
      if (applied !== 1n) skip = "simulation: item would be rejected (check signatures and the user's on-chain balance)";
      else items.push(item);
    }
    report.push({ macaroonId: id, action: skip ? "skip" : "post", reason: skip });
  }

  let tx = null;
  let applied = 0;
  let rejected = [];
  if (items.length > 0 && !dryRun) {
    const sent = await vault.postSettlement(items);
    const receipt = await sent.wait();
    tx = receipt.hash;
    for (const l of receipt.logs) {
      let p;
      try {
        p = vault.interface.parseLog(l);
      } catch {
        continue;
      }
      if (p?.name === "SettlementItemApplied") applied++;
      if (p?.name === "SettlementItemRejected") rejected.push({ macaroonId: p.args.macaroonId, reason: REASONS[Number(p.args.reason)] || String(p.args.reason) });
    }
  }

  console.log(JSON.stringify({ vault: vaultAddr, chainId: Number(chainId), dryRun, items: report, posted: items.length, tx, applied, rejected }, null, 2));
  process.exit(dryRun || items.length === 0 || (applied === items.length && rejected.length === 0) ? 0 : 1);
}

main().catch((e) => {
  console.error(JSON.stringify({ error: e.shortMessage || e.message }));
  process.exit(1);
});
