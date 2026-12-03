#!/usr/bin/env node
// scripts/provider-verify.js
// 供應商端驗證付款憑證的參考實作（F17）— 不需要任何 Gateway 秘密，也不需要 Gateway 在線
//
// 驗證內容：使用者簽名、Gateway 圈存附署（附署者是否在 Vault 的有效集合，直接讀鏈）、
// 收款對象、鏈、上限、有效期；並查詢該憑證是否已在鏈上結算。
//
// 用法：
//   node scripts/provider-verify.js --rpc <url> --payment <payload.json> --provider <address> [--min-cap <最小單位>] [--allow-delegated]
//
// 委派簽名的憑證（支出委託，AGENT_MANDATE_PLAN_2026-12 §5.4）：LockAuthorization 不是擁有者（auth.user）而是 Vault 上登記的委派金鑰簽的。
// 預設一律拒絕（invalid_user_signature，與沒有委託功能時相同，這是破壞性變更的保守預設）；供應商宣告 delegatedSigners 之後加 --allow-delegated：
// 還原簽名者後讀鏈確認它是已登記的委派金鑰，並依合約相同的規則檢查委託（擁有者、單張上限、期限、撤銷界線、剩餘額度）。
// 這是輔助判斷：額度與撤銷在驗證之後仍可能改變，真正的保證是 Gateway 的附署；結算失敗的損失依 D22 由供應商承擔。
//
// 輸出 JSON：{ ok, reason?, payer, signer, delegated, macaroonId, maxCap, expiresAt, attester, alreadySettled, mandate? }
//   payer 是 auth.user（被扣款的帳戶）；signer 是還原出的簽名者；mandate（只有委派簽名時）= { hash, owner, remaining, revokedAt, notYetValid }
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

async function verify({ rpc, payment, providerAddress, minCap, allowDelegated = false }) {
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
    delegation: allowDelegated ? "allow" : "reject",
  });
  if (!v.ok) return fail(v.reason);
  const oc = await credential.checkOnChain(rpcProvider, vaultAddr, v);
  if (!oc.ok) return fail(oc.reason);

  return {
    ok: true,
    payer: v.payer,
    signer: v.signer,
    delegated: v.delegated,
    macaroonId: v.macaroonId,
    maxCap: v.maxCap.toString(),
    expiresAt: v.expiresAt,
    attester: v.attester,
    alreadySettled: false,
    ...(v.delegated && oc.mandate
      ? { mandate: { hash: oc.mandate.hash, owner: oc.mandate.owner, remaining: oc.mandate.remaining.toString(), revokedAt: oc.mandate.revokedAt.toString(), notYetValid: oc.mandate.notYetValid } }
      : {}),
  };
}

async function main() {
  const rpc = arg("--rpc");
  const file = arg("--payment");
  const providerAddress = arg("--provider");
  if (!rpc || !file || !providerAddress) {
    console.error("usage: provider-verify.js --rpc <url> --payment <payload.json> --provider <address> [--min-cap <n>] [--allow-delegated]");
    process.exit(2);
  }
  const payment = JSON.parse(fs.readFileSync(file, "utf8"));
  const out = await verify({ rpc, payment, providerAddress, minCap: arg("--min-cap"), allowDelegated: process.argv.includes("--allow-delegated") });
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
