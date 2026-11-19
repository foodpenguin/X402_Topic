#!/usr/bin/env node
// scripts/provider-verify.js
// 供應商端驗證付款憑證的參考實作（F17）— 不需要任何 Gateway 秘密，也不需要 Gateway 在線
//
// 驗證內容：使用者簽名、Gateway 圈存附署（附署者是否在 Vault 的有效集合，直接讀鏈）、
// 收款對象、鏈、上限、有效期；並查詢該憑證是否已在鏈上結算。
//
// 用法：
//   node scripts/provider-verify.js --rpc <url> --payment <payload.json> --provider <address> [--min-cap <最小單位>]
//
// 輸出 JSON：{ ok, reason?, payer, macaroonId, maxCap, expiresAt, attester, alreadySettled }
// 注意：憑證是持有者憑證（bearer）。本驗證證明「Gateway 已為這張憑證在鏈下保留資金」，
// 不證明出示者就是付款人；供應商應以 TLS 傳輸並只接受一次性使用。

"use strict";

const fs = require("fs");
const { ethers } = require("ethers");
// 驗證邏輯在 sdk/common（供應商端的參考實作；不依賴 Gateway 的程式）
const credential = require("../sdk/common/credential");
const types = require("../sdk/common/types");

function arg(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function verify({ rpc, payment, providerAddress, minCap }) {
  const fail = (reason) => ({ ok: false, reason });
  const rpcProvider = new ethers.JsonRpcProvider(rpc);
  const { chainId } = await rpcProvider.getNetwork();

  // 這支 CLI 以 payload 自述的 Vault 驗證（之後讀鏈確認附署者在該 Vault 的有效集合內）。
  // 正式的供應商應以自己設定的 Vault 位址為準（sdk/provider 的 middleware 即如此）。
  const vaultAddr = payment?.accepted?.extra?.vault;
  if (payment?.x402Version === 2 && types.isSettleScheme(payment.accepted?.scheme) && payment.accepted?.network === `eip155:${chainId}`) {
    if (!payment.payload?.authorization || !payment.payload.signature || !payment.payload.gatewayAttestation) return fail("malformed_payload");
    if (!vaultAddr || !ethers.isAddress(vaultAddr)) return fail("missing_vault");
  }
  // 期限以鏈上時間判斷
  const head = await rpcProvider.getBlock("latest");
  const v = credential.verifyPaymentPayload(payment, {
    provider: providerAddress,
    chainId: Number(chainId),
    vault: vaultAddr,
    minCap,
    now: head.timestamp,
  });
  if (!v.ok) return fail(v.reason);
  const oc = await credential.checkOnChain(rpcProvider, vaultAddr, v);
  if (!oc.ok) return fail(oc.reason);

  return {
    ok: true,
    payer: v.payer,
    macaroonId: v.macaroonId,
    maxCap: v.maxCap.toString(),
    expiresAt: v.expiresAt,
    attester: v.attester,
    alreadySettled: false,
  };
}

async function main() {
  const rpc = arg("--rpc");
  const file = arg("--payment");
  const providerAddress = arg("--provider");
  if (!rpc || !file || !providerAddress) {
    console.error("usage: provider-verify.js --rpc <url> --payment <payload.json> --provider <address> [--min-cap <n>]");
    process.exit(2);
  }
  const payment = JSON.parse(fs.readFileSync(file, "utf8"));
  const out = await verify({ rpc, payment, providerAddress, minCap: arg("--min-cap") });
  console.log(JSON.stringify(out, null, 2));
  process.exit(out.ok ? 0 : 1);
}

if (require.main === module) {
  main().catch((e) => {
    console.error(JSON.stringify({ ok: false, reason: `error: ${e.shortMessage || e.message}` }));
    process.exit(1);
  });
}

module.exports = { verify };
