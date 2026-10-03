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
const path = require("path");
const { ethers } = require("ethers");

const VAULT_ABI = require(path.join(__dirname, "..", "src", "chain", "abis.generated.json")).Vault;

const LOCK_AUTHORIZATION_TYPES = {
  LockAuthorization: [
    { name: "user", type: "address" },
    { name: "provider", type: "address" },
    { name: "macaroonId", type: "bytes32" },
    { name: "maxCap", type: "uint256" },
    { name: "chainId", type: "uint256" },
    { name: "expiresAt", type: "uint256" },
    { name: "nonce", type: "uint256" },
  ],
};

function arg(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function verify({ rpc, payment, providerAddress, minCap }) {
  const fail = (reason) => ({ ok: false, reason });
  const rpcProvider = new ethers.JsonRpcProvider(rpc);
  const { chainId } = await rpcProvider.getNetwork();

  if (!payment || payment.x402Version !== 2) return fail("unsupported_version");
  if (payment.accepted?.scheme !== "batch-settlement") return fail("unsupported_scheme");
  if (payment.accepted?.network !== `eip155:${chainId}`) return fail("unsupported_network");
  const p = payment.payload;
  if (!p?.authorization || !p.signature || !p.gatewayAttestation) return fail("malformed_payload");
  const vaultAddr = payment.accepted?.extra?.vault;
  if (!vaultAddr || !ethers.isAddress(vaultAddr)) return fail("missing_vault");

  const a = p.authorization;
  const auth = {
    user: ethers.getAddress(a.user),
    provider: ethers.getAddress(a.provider),
    macaroonId: a.macaroonId,
    maxCap: BigInt(a.maxCap),
    chainId: BigInt(a.chainId),
    expiresAt: BigInt(a.expiresAt),
    nonce: BigInt(a.nonce),
  };
  if (auth.chainId !== chainId) return fail("wrong_chain");
  if (auth.provider !== ethers.getAddress(providerAddress)) return fail("wrong_recipient");
  if (BigInt(payment.accepted.amount) !== auth.maxCap || ethers.getAddress(payment.accepted.payTo) !== auth.provider) {
    return fail("accepted_mismatch");
  }
  if (minCap !== undefined && auth.maxCap < BigInt(minCap)) return fail("insufficient_cap");

  const head = await rpcProvider.getBlock("latest");
  if (auth.expiresAt <= BigInt(head.timestamp)) return fail("expired");

  const domain = { name: "X402", version: "1", chainId, verifyingContract: vaultAddr };
  const digest = ethers.TypedDataEncoder.hash(domain, LOCK_AUTHORIZATION_TYPES, auth);
  const payer = ethers.recoverAddress(digest, ethers.Signature.from(p.signature));
  if (payer !== auth.user) return fail("invalid_user_signature");
  const attester = ethers.recoverAddress(digest, ethers.Signature.from(p.gatewayAttestation));

  const vault = new ethers.Contract(vaultAddr, VAULT_ABI, rpcProvider);
  if (!(await vault.isValidAttestationSigner(attester))) return fail("invalid_attestation");
  const alreadySettled = await vault.isSettled(auth.macaroonId);
  if (alreadySettled) return fail("already_settled");

  return {
    ok: true,
    payer,
    macaroonId: auth.macaroonId,
    maxCap: auth.maxCap.toString(),
    expiresAt: Number(auth.expiresAt),
    attester,
    alreadySettled,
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
