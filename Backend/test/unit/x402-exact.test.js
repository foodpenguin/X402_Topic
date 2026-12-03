// test/unit/x402-exact.test.js
// Gateway 的 x402 exact facilitator（規格 v3 §18.2）：verify 的規則。鏈上讀取以替身代替（不需要鏈、資料庫或 Redis）；
// 代送交易、冪等與鏈上狀態由 test/integration/x06-x402-exact.test.js 以 anvil 驗證。

"use strict";

process.env.X402_ENV_FILE = "none";
process.env.DATABASE_URL = process.env.DATABASE_URL || "postgresql://unused/unit";
process.env.REDIS_URL = process.env.REDIS_URL || "redis://unused";
process.env.CHAIN_ID = "84532";

const { test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { ethers } = require("ethers");
const { config } = require("../../src/core/config");
const gasless = require("../../src/gasless");
const exact = require("../../src/x402/exact");
const eip3009 = require("../../sdk/common/eip3009");

const USDC = ethers.getAddress("0x" + "0".repeat(38) + "d4");
const PAY_TO = ethers.getAddress("0x" + "0".repeat(38) + "e5");
const RELAYER = ethers.getAddress("0x" + "0".repeat(38) + "f6");
const DOMAIN = { name: "USD Coin", version: "2", chainId: 84532, verifyingContract: USDC };
const NOW = 1_800_000_000;
const payer = ethers.Wallet.createRandom();

config.chain.contracts = { ...(config.chain.contracts || {}), usdc: USDC };
config.x402.exact.enabled = true;

// 鏈上讀取的替身：與 src/gasless 相同的回傳慣例（未知為 null）
const chainState = {};
beforeEach(() => {
  Object.assign(chainState, { head: { number: 100, timestamp: NOW }, used: false, balance: 10_000000n, simulate: "ok", domain: DOMAIN });
});
gasless.getUsdcDomain = async () => chainState.domain;
gasless.recoverTransferAuthorizer = async (a, sig) => (chainState.domain ? ethers.verifyTypedData(chainState.domain, eip3009.TRANSFER_TYPES, a, sig) : null);
gasless.latestBlock = async () => chainState.head;
gasless.authorizationState = async () => chainState.used;
gasless.walletBalance = async () => chainState.balance;
gasless.relayerAddress = () => RELAYER;
gasless.getUsdc = () => ({
  transferWithAuthorization: {
    staticCall: async (...args) => {
      const opts = args[args.length - 1];
      assert.equal(opts.from, RELAYER, "simulated as the relayer");
      if (chainState.simulate === "revert") throw Object.assign(new Error("execution reverted"), { code: "CALL_EXCEPTION" });
      if (chainState.simulate === "rpc") throw Object.assign(new Error("timeout"), { code: "TIMEOUT" });
    },
  },
});

const requirements = (o = {}) => ({
  scheme: "exact",
  network: "eip155:84532",
  asset: USDC,
  payTo: PAY_TO,
  amount: "50000",
  maxTimeoutSeconds: 60,
  extra: { name: "USD Coin", version: "2" },
  ...o,
});

async function payload(o = {}, signer = payer) {
  const signed = await eip3009.signTransfer(signer, DOMAIN, { to: o.to ?? PAY_TO, value: o.value ?? 50000n, validAfter: o.validAfter ?? NOW - 60, validBefore: o.validBefore ?? NOW + 60 });
  return { x402Version: 2, accepted: { scheme: "exact", network: "eip155:84532" }, payload: signed };
}

test("通過：還原出付款人；只讀，不改任何狀態", async () => {
  const v = await exact.verify(await payload(), requirements());
  assert.equal(v.isValid, true, v.invalidReason);
  assert.equal(v.payer, payer.address);
  assert.equal(v._auth.to, PAY_TO);
  assert.equal(v._auth.value, 50000n);
});

test("條件不符：scheme、網路、資產、收款人、金額、轉帳方法", async () => {
  const p = await payload();
  const reason = async (req, pl = p) => (await exact.verify(pl, req)).invalidReason;
  assert.equal(await reason(requirements({ scheme: "upto" })), "unsupported_scheme");
  assert.equal(await reason(requirements({ network: "eip155:1" })), "unsupported_network");
  assert.equal(await reason(requirements({ asset: PAY_TO })), "unsupported_asset");
  assert.equal(await reason(requirements({ payTo: RELAYER })), "recipient_mismatch", "the signed recipient must be the server's payTo");
  assert.equal(await reason(requirements({ amount: "50001" })), "insufficient_amount");
  assert.equal(await reason(requirements({ amount: "0" })), "invalid_payment_requirements");
  assert.equal(await reason(requirements({ extra: { assetTransferMethod: "permit2" } })), "unsupported_asset_transfer_method");
  assert.equal(await reason(requirements({ extra: { name: "Fake", version: "2" } })), "asset_domain_mismatch");
  const otherAccepted = { ...p, accepted: { scheme: "settle402-batch", network: "eip155:84532" } };
  assert.equal(await reason(requirements(), otherAccepted), "accepted_mismatch");
});

test("簽名：偽造（簽名者不是 from）、竄改金額或收款人、格式錯誤", async () => {
  const forged = await payload({}, ethers.Wallet.createRandom());
  forged.payload.authorization.from = payer.address;
  assert.equal((await exact.verify(forged, requirements())).invalidReason, "invalid_signature");
  const raised = await payload();
  raised.payload.authorization.value = "60000";
  assert.equal((await exact.verify(raised, requirements())).invalidReason, "invalid_signature");
  const redirected = await payload();
  redirected.payload.authorization.to = RELAYER;
  assert.equal((await exact.verify(redirected, requirements({ payTo: RELAYER }))).invalidReason, "invalid_signature");
  const junk = await payload();
  junk.payload.signature = "0x1234";
  assert.equal((await exact.verify(junk, requirements())).invalidReason, "invalid_signature");
  assert.equal((await exact.verify({ x402Version: 2, payload: {} }, requirements())).invalidReason, "malformed_payload");
  assert.equal((await exact.verify({ x402Version: 1 }, requirements())).invalidReason, "unsupported_version");
});

test("時間窗以鏈上時間判斷：尚未生效、已過期或剩餘時間不足以送出", async () => {
  assert.equal((await exact.verify(await payload({ validAfter: NOW + 10 }), requirements())).invalidReason, "authorization_not_yet_valid");
  assert.equal((await exact.verify(await payload({ validBefore: NOW }), requirements())).invalidReason, "authorization_expired");
  const min = config.x402.exact.minValiditySeconds;
  assert.equal((await exact.verify(await payload({ validBefore: NOW + min }), requirements())).invalidReason, "authorization_expired");
  assert.equal((await exact.verify(await payload({ validBefore: NOW + min + 1 }), requirements())).isValid, true);
});

test("鏈上狀態：已使用、餘額不足、模擬 revert；金額上下限", async () => {
  chainState.used = true;
  assert.equal((await exact.verify(await payload(), requirements())).invalidReason, "authorization_used");
  chainState.used = false;
  chainState.balance = 49999n;
  assert.equal((await exact.verify(await payload(), requirements())).invalidReason, "insufficient_funds");
  chainState.balance = 10_000000n;
  chainState.simulate = "revert";
  assert.equal((await exact.verify(await payload(), requirements())).invalidReason, "simulation_failed");
  chainState.simulate = "ok";
  const big = config.x402.exact.maxAmount + 1n;
  chainState.balance = big;
  assert.equal((await exact.verify(await payload({ value: big }), requirements())).invalidReason, "amount_out_of_range");
});

test("鏈上讀取失敗一律回 chain_unavailable（fail-closed），不當成通過", async () => {
  for (const k of ["head", "used", "balance"]) {
    chainState.head = { number: 100, timestamp: NOW };
    chainState.used = false;
    chainState.balance = 10_000000n;
    chainState[k] = null;
    assert.equal((await exact.verify(await payload(), requirements())).invalidReason, "chain_unavailable", k);
  }
  chainState.head = { number: 100, timestamp: NOW };
  chainState.used = false;
  chainState.balance = 10_000000n;
  chainState.simulate = "rpc";
  assert.equal((await exact.verify(await payload(), requirements())).invalidReason, "chain_unavailable");
  chainState.simulate = "ok";
  const p = await payload();
  chainState.domain = null;
  assert.equal((await exact.verify(p, requirements())).invalidReason, "chain_unavailable");
});

test("功能關閉時一律不接受", async () => {
  config.x402.exact.enabled = false;
  try {
    assert.equal((await exact.verify(await payload(), requirements())).invalidReason, "unsupported_scheme");
  } finally {
    config.x402.exact.enabled = true;
  }
});

test("settle 的回應格式（x402 v2 SettleResponse）：確認、已廣播未確認、尚未廣播、失敗", () => {
  const row = (status, txHash = null) => ({ status, txHash, account: payer.address, amount: 50000n });
  const v = exact._test.settleView;
  assert.deepEqual(v(row("CONFIRMED", "0xaa")), { success: true, transaction: "0xaa", amount: "50000", network: "eip155:84532", payer: payer.address });
  assert.deepEqual(v(row("SENT", "0xbb")), { success: false, errorReason: "settlement_pending", transaction: "0xbb", network: "eip155:84532", payer: payer.address });
  assert.equal(v(row("QUEUED")).errorReason, "settlement_queued");
  assert.equal(v(row("QUEUED")).transaction, "");
  assert.equal(v(row("FAILED")).errorReason, "settlement_failed");
  assert.equal(v(row("EXPIRED")).errorReason, "authorization_expired");
  assert.equal(v(row("CANCELLED")).errorReason, "authorization_cancelled");
});
