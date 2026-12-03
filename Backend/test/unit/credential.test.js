// test/unit/credential.test.js
// 支付憑證（F17）：供應商端驗證函式是純函式，不需要 Gateway 秘密。單元測試：不需要資料庫、Redis 或鏈。

"use strict";

process.env.X402_ENV_FILE = "none"; // 單元測試不依賴本機 .env
process.env.DATABASE_URL = process.env.DATABASE_URL || "postgresql://unused/unit";
process.env.REDIS_URL = process.env.REDIS_URL || "redis://unused";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { ethers } = require("ethers");
const eip712 = require("../../src/core/eip712");
const { buildPaymentPayload, verifyPaymentPayload, buildEvidence } = require("../../src/core/credential");

const CHAIN_ID = 84532;
const VAULT = ethers.getAddress("0x" + "0".repeat(38) + "a1");
const USDC = ethers.getAddress("0x" + "0".repeat(38) + "d4");
const user = ethers.Wallet.createRandom();
const provider = ethers.Wallet.createRandom();
const gateway = ethers.Wallet.createRandom();
const NOW = 1_800_000_000;

async function makePayload(overrides = {}, attester = gateway) {
  const auth = {
    user: user.address,
    provider: provider.address,
    macaroonId: ethers.id("ticket-1"),
    maxCap: "500000",
    chainId: String(CHAIN_ID),
    expiresAt: String(NOW + 600),
    nonce: "1",
    ...overrides,
  };
  const dom = eip712.domain(CHAIN_ID, VAULT);
  const norm = eip712.normalizeLockAuth(auth);
  const userSignature = await user.signTypedData(dom, eip712.LOCK_AUTHORIZATION_TYPES, norm);
  const gatewayAttestation = await attester.signTypedData(dom, eip712.LOCK_AUTHORIZATION_TYPES, norm);
  return buildPaymentPayload({ authorization: auth, userSignature, gatewayAttestation, chainId: CHAIN_ID, vault: VAULT, usdc: USDC });
}

const expect = () => ({
  provider: provider.address,
  chainId: CHAIN_ID,
  vault: VAULT,
  attestationSigners: [gateway.address],
  asset: USDC,
  now: NOW,
});

test("有效憑證通過，並回傳付款人、上限與到期時間", async () => {
  const r = verifyPaymentPayload(await makePayload(), { ...expect(), minCap: 400000n });
  assert.equal(r.ok, true);
  assert.equal(r.payer, user.address);
  assert.equal(r.maxCap, 500000n);
  assert.equal(r.expiresAt, NOW + 600);
  assert.equal(r.attester, gateway.address);
});

test("附署者不在有效集合：拒絕", async () => {
  const forged = await makePayload({}, ethers.Wallet.createRandom());
  assert.deepEqual(verifyPaymentPayload(forged, expect()), { ok: false, reason: "invalid_attestation" });
});

test("收款對象不是自己、鏈不符、已過期、上限不足：拒絕", async () => {
  const p = await makePayload();
  assert.equal(verifyPaymentPayload(p, { ...expect(), provider: user.address }).reason, "wrong_recipient");
  assert.equal(verifyPaymentPayload(p, { ...expect(), chainId: 1 }).reason, "unsupported_network");
  assert.equal(verifyPaymentPayload(p, { ...expect(), now: NOW + 600 }).reason, "expired");
  assert.equal(verifyPaymentPayload(p, { ...expect(), minCap: 500001n }).reason, "insufficient_cap");
  assert.equal(verifyPaymentPayload(p, { ...expect(), asset: VAULT }).reason, "unsupported_asset");
});

test("竄改已簽名內容或外層 accepted：拒絕", async () => {
  const p = await makePayload();
  const raised = structuredClone(p);
  raised.payload.authorization.maxCap = "900000";
  raised.accepted.amount = "900000";
  assert.equal(verifyPaymentPayload(raised, expect()).reason, "invalid_user_signature");

  const outer = structuredClone(p);
  outer.accepted.amount = "900000"; // 外層宣稱較高金額，但簽名內容未變
  assert.equal(verifyPaymentPayload(outer, expect()).reason, "accepted_mismatch");

  const vault = structuredClone(p);
  vault.accepted.extra.vault = USDC;
  assert.equal(verifyPaymentPayload(vault, expect()).reason, "wrong_vault");
});

test("accepted.amount 是客戶端選中的條件（單次價格）：不超過圈存上限即可；0 或超過上限拒絕（規格 v3 §18.1）", async () => {
  const p = await makePayload();
  const price = structuredClone(p);
  price.accepted.amount = "1000"; // 供應商 402 的單次價格，代理以它取代 Gateway 填的圈存上限
  assert.equal(verifyPaymentPayload(price, expect()).ok, true);
  const zero = structuredClone(p);
  zero.accepted.amount = "0";
  assert.equal(verifyPaymentPayload(zero, expect()).reason, "accepted_mismatch");
  assert.equal(p.accepted.scheme, "settle402-batch");
  assert.equal(p.accepted.maxTimeoutSeconds, 600);
});

test("為另一個 Vault（另一個部署）簽的憑證：拒絕", async () => {
  const p = await makePayload();
  const other = ethers.getAddress("0x" + "0".repeat(38) + "ee");
  p.accepted.extra.vault = other;
  const r = verifyPaymentPayload(p, { ...expect(), vault: other });
  assert.equal(r.ok, false);
});

test("格式錯誤的輸入不拋例外", () => {
  assert.equal(verifyPaymentPayload(null, expect()).ok, false);
  assert.equal(verifyPaymentPayload({ x402Version: 1 }, expect()).reason, "unsupported_version");
  assert.equal(verifyPaymentPayload({ x402Version: 2, accepted: { scheme: "exact" } }, expect()).reason, "unsupported_scheme");
  assert.equal(verifyPaymentPayload({ x402Version: 2, accepted: { scheme: "upto" } }, expect()).reason, "unsupported_scheme");
  const junk = { x402Version: 2, accepted: { scheme: "settle402-batch", network: "eip155:84532" }, payload: { authorization: {}, signature: "0x", gatewayAttestation: "0x" } };
  assert.match(verifyPaymentPayload(junk, expect()).reason, /malformed_payload/);
  // 過渡期：舊名 batch-settlement 仍被當成同一個 scheme（規格 v3 §18.1）
  const legacy = { ...junk, accepted: { ...junk.accepted, scheme: "batch-settlement" } };
  assert.match(verifyPaymentPayload(legacy, expect()).reason, /malformed_payload/);
});

test("證據包不含任何秘密，且可轉成鏈上結算項目", async () => {
  const p = await makePayload();
  const reportedAt = BigInt(NOW);
  const actualAmount = 300000n;
  const dom = eip712.domain(CHAIN_ID, VAULT);
  const providerSig = await provider.signTypedData(dom, eip712.USAGE_REPORT_TYPES, {
    macaroonId: p.payload.authorization.macaroonId,
    actualAmount,
    reportedAt,
  });
  const ticket = {
    macaroonIdHash: p.payload.authorization.macaroonId,
    userAddress: user.address,
    providerAddress: provider.address,
    maxCapAmount: 500000n,
    chainId: CHAIN_ID,
    expiresAt: new Date((NOW + 600) * 1000),
    lockNonce: 1n,
    userLockSignature: p.payload.signature,
    gatewayAttestation: p.payload.gatewayAttestation,
    reportedAt,
    actualAmount,
    usageReportSignature: providerSig,
    settlementAttestation: null,
  };
  const ev = buildEvidence({ chainId: CHAIN_ID, vault: VAULT, ticket });
  assert.deepEqual(Object.keys(ev).sort(), [
    "authorization", "chainId", "lockAttestation", "macaroonId", "providerSignature", "report", "settlementAttestation", "userSignature", "vault", "version",
  ]);
  const item = eip712.toSettlementItem(ev);
  const opts = { chainId: CHAIN_ID, vault: VAULT };
  assert.equal(eip712.recoverLockAuthSigner(item.auth, item.userSig, opts), user.address);
  assert.equal(eip712.recoverLockAuthSigner(item.auth, item.lockAttestation, opts), gateway.address);
  assert.equal(eip712.recoverUsageReportSigner(item.report, item.providerSig, opts), provider.address);
});
