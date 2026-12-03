// X06：x402 標準 exact scheme 的 facilitator（規格 v3 §18.2）
//
// 真實的 anvil ＋ PostgreSQL ＋ Redis；USDC 是含 EIP-3009 的測試代幣（語意依 Circle FiatToken v2）。Gateway 的程式沒有 mock。
// 交易由 gaslessRelayer 送出（測試以 runOnce 手動推進）。
//
// 驗證的性質：
//   - 付款人只簽名、不送交易：款項由 USDC 依簽名直接從付款人轉給 payTo，Gateway 的代送者付 gas；Vault 與帳本不受影響
//   - 代送者不能更改簽名涵蓋的條件；收款方、金額與資源伺服器的條件不符就拒絕
//   - 同一份授權只生效一次：重送 settle、並行 settle、別人搶先送出、付款人自行取消、重組，都不會重複轉帳
//   - 一份授權只換一次交付：只有建立代送請求的那次 settle 回報結果，其餘（重送、並行）回 duplicate_settlement；
//     已受理的授權 verify 回 authorization_used（資源伺服器不會為它再執行一次服務）
//   - settle 的回應照 x402 v2：已確認 success＋transaction；尚未廣播 settlement_queued
//   - 濫用防護：付款人的排隊上限與每日預算在 verify 就擋下（服務還沒執行）

"use strict";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const { ethers } = require("ethers");
const { setup, teardown, j } = require("./harness");
const eip3009 = require("../../sdk/common/eip3009");

const USDC = (n) => BigInt(Math.round(n * 1e6));
const CANCEL_ABI = ["function cancelAuthorization(address authorizer, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)"];
const TWA_ABI = ["function transferWithAuthorization(address,address,uint256,uint256,uint256,bytes32,uint8,bytes32,bytes32)"];

let env;
let gw;
let domain;
let network;

before(async () => {
  env = await setup({ env: { X402_EXACT_ENABLED: "true", X402_EXACT_SETTLE_WAIT_MS: "0", GASLESS_CANCEL_CONFIRM_MS: "0" } });
  gw = require("../../src/workers/gaslessRelayer");
  domain = { name: "USD Coin", version: "2", chainId: 31337, verifyingContract: ethers.getAddress(env.manifest.contracts.usdc) };
  network = "eip155:31337";
});
after(async () => teardown(env));

const usdc = () => env.read.usdc;
const chainTime = async () => (await env.provider.getBlock("latest")).timestamp;
const mint = (name, amount) => env.send(env.contracts(env.wallets.owner).usdc.mint(env.address(name), amount));
const relayRow = (account, nonce) =>
  env.prisma.relayRequest.findUnique({ where: { chainId_kind_account_authNonce: { chainId: 31337, kind: "EXACT", account, authNonce: nonce.toLowerCase() } } });

const requirements = (o = {}) => ({
  scheme: "exact",
  network,
  asset: ethers.getAddress(env.manifest.contracts.usdc),
  payTo: env.address("provider"),
  amount: String(USDC(0.05)),
  maxTimeoutSeconds: 60,
  extra: { name: domain.name, version: domain.version },
  ...o,
});

/** 用戶端的動作：簽 USDC 的 TransferWithAuthorization，組成 x402 v2 PaymentPayload */
async function pay(name, o = {}) {
  const now = await chainTime();
  const payload = await eip3009.signTransfer(env.rawWallet(name), domain, {
    to: o.to || env.address("provider"),
    value: o.value ?? USDC(0.05),
    validAfter: o.validAfter ?? now - 60,
    validBefore: o.validBefore ?? now + 600,
  });
  return { x402Version: 2, accepted: requirements(o.requirements), payload };
}

const verify = (paymentPayload, paymentRequirements = requirements()) => env.api("POST", "/x402/verify", { x402Version: 2, paymentPayload, paymentRequirements });
const settle = (paymentPayload, paymentRequirements = requirements()) => env.api("POST", "/x402/settle", { x402Version: 2, paymentPayload, paymentRequirements });

test("supported：同時列出 settle402-batch 與 exact；signers 含代送者地址", async () => {
  const r = await env.api("GET", "/x402/supported");
  assert.equal(r.status, 200, j(r.body));
  assert.deepEqual(r.body.kinds.map((k) => k.scheme), ["settle402-batch", "exact"]);
  assert.deepEqual(r.body.kinds[1], { x402Version: 2, scheme: "exact", network });
  assert.ok(r.body.signers[network].includes(env.address("sender")), "the relayer (SETTLEMENT_POSTER_KEY here) is listed");
});

test("verify 只讀：通過時回傳付款人；收款方或金額不符時拒絕；沒有建立任何代送請求", async () => {
  await mint("user", USDC(1));
  const p = await pay("user");
  const ok = await verify(p);
  assert.deepEqual(ok.body, { isValid: true, payer: env.address("user") }, j(ok.body));
  assert.equal((await verify(p, requirements({ payTo: env.address("other") }))).body.invalidReason, "recipient_mismatch");
  assert.equal((await verify(p, requirements({ amount: String(USDC(0.06)) }))).body.invalidReason, "insufficient_amount");
  assert.equal(await relayRow(env.address("user"), p.payload.authorization.nonce), null);
});

test("settle：代送 transferWithAuthorization，款項從付款人直接轉給 payTo；Vault 與帳本不變；等待中的 settle 回傳交易雜湊", async () => {
  const user = env.address("user");
  const payTo = env.address("provider");
  const relayer = env.address("sender");
  await mint("user", USDC(1));
  const before = { user: await usdc().balanceOf(user), payTo: await usdc().balanceOf(payTo), vault: await usdc().balanceOf(env.manifest.contracts.vault), relayerEth: await env.provider.getBalance(relayer) };
  const ledgerBefore = await env.prisma.ledgerOp.count();
  const p = await pay("user");

  // settle 等待結果時，worker 送出交易
  env.config.x402.exact.settleWaitMs = 15000;
  try {
    const pending = settle(p);
    await new Promise((r) => setTimeout(r, 300));
    const round = await gw.runOnce();
    assert.equal(round.confirmed, 1, j(round));
    const r = await pending;
    assert.equal(r.status, 200);
    assert.equal(r.body.success, true, j(r.body));
    assert.match(r.body.transaction, /^0x[0-9a-f]{64}$/);
    assert.deepEqual([r.body.network, r.body.payer, r.body.amount], [network, user, String(USDC(0.05))]);

    const receipt = await env.provider.getTransactionReceipt(r.body.transaction);
    assert.equal(receipt.status, 1);
    assert.equal(receipt.from, relayer, "the gateway's relayer paid the gas");
  } finally {
    env.config.x402.exact.settleWaitMs = 0;
  }
  assert.equal(before.user - (await usdc().balanceOf(user)), USDC(0.05));
  assert.equal((await usdc().balanceOf(payTo)) - before.payTo, USDC(0.05));
  assert.equal(await usdc().balanceOf(env.manifest.contracts.vault), before.vault, "exact never touches the Vault");
  assert.ok((await env.provider.getBalance(relayer)) < before.relayerEth);
  assert.equal(await env.prisma.ledgerOp.count(), ledgerBefore, "no ledger entries: exact is outside the Vault ledger");
});

test("一份授權只換一次交付：並行的 6 個 settle 只有建立代送請求的那一個回報結果，其餘 duplicate_settlement；只轉一次", async () => {
  const user = env.address("user");
  await mint("user", USDC(1));
  const p = await pay("user");
  const balance0 = await usdc().balanceOf(user);

  // 6 個資源請求帶同一份授權：verify 都在受理前通過，settle 只有一個能成立
  const results = await Promise.all(Array.from({ length: 6 }, () => settle(p)));
  for (const r of results) assert.equal(r.status, 200, j(r.body));
  const reasons = results.map((r) => r.body.errorReason).sort();
  assert.deepEqual(reasons, ["duplicate_settlement", "duplicate_settlement", "duplicate_settlement", "duplicate_settlement", "duplicate_settlement", "settlement_queued"], j(reasons));
  assert.ok(results.every((r) => r.body.success === false), "nobody reports success before the transfer is confirmed");
  assert.equal(await env.prisma.relayRequest.count({ where: { kind: "EXACT", account: user, authNonce: p.payload.authorization.nonce.toLowerCase() } }), 1);

  // 已受理（尚未上鏈）的授權：verify 已經不通過，資源伺服器不會再為它執行服務
  assert.equal((await verify(p)).body.invalidReason, "authorization_used");

  assert.equal((await gw.runOnce()).confirmed, 1);
  const row = await relayRow(user, p.payload.authorization.nonce);
  const again = await settle(p);
  assert.deepEqual([again.body.success, again.body.errorReason, again.body.transaction], [false, "duplicate_settlement", row.txHash], "a repeated settle never reports success");
  assert.equal(balance0 - (await usdc().balanceOf(user)), USDC(0.05), "transferred exactly once");
  assert.equal((await verify(p)).body.invalidReason, "authorization_used");
});

test("無須許可：別人以同一份簽名搶先送出時，Gateway 不重送並記為外部完成；款項只轉一次", async () => {
  const user = env.address("user");
  await mint("user", USDC(1));
  const p = await pay("user");
  assert.equal((await settle(p)).body.errorReason, "settlement_queued");
  const balance0 = await usdc().balanceOf(user);

  const a = p.payload.authorization;
  const sig = ethers.Signature.from(p.payload.signature);
  const tx = await env.send(
    new ethers.Contract(env.manifest.contracts.usdc, TWA_ABI, env.wallets.other).transferWithAuthorization(a.from, a.to, a.value, a.validAfter, a.validBefore, a.nonce, sig.v, sig.r, sig.s)
  );
  const round = await gw.runOnce();
  assert.equal(round.external, 1, j(round));
  const row = await relayRow(user, a.nonce);
  assert.deepEqual([row.status, row.external, row.txHash], ["CONFIRMED", true, tx.hash.toLowerCase()]);
  const r = await settle(p);
  assert.deepEqual([r.body.success, r.body.errorReason, r.body.transaction], [false, "duplicate_settlement", tx.hash.toLowerCase()]);
  assert.equal(balance0 - (await usdc().balanceOf(user)), USDC(0.05));
});

test("付款人自行取消授權：請求標為 CANCELLED，資金沒有變動；名額退回", async () => {
  const user = env.address("user");
  await mint("user", USDC(1));
  const p = await pay("user");
  assert.equal((await settle(p)).body.errorReason, "settlement_queued");
  const balance0 = await usdc().balanceOf(user);
  const nonce = p.payload.authorization.nonce;
  const cancelSig = ethers.Signature.from(
    await env.rawWallet("user").signTypedData(domain, { CancelAuthorization: [{ name: "authorizer", type: "address" }, { name: "nonce", type: "bytes32" }] }, { authorizer: user, nonce })
  );
  await env.send(new ethers.Contract(env.manifest.contracts.usdc, CANCEL_ABI, env.wallets.other).cancelAuthorization(user, nonce, cancelSig.v, cancelSig.r, cancelSig.s));

  // 第一輪只記下「授權已被使用但沒有 AuthorizationUsed 事件」，下一輪確認後才結案
  assert.equal((await gw.runOnce()).pending, 1);
  assert.equal((await gw.runOnce()).cancelled, 1);
  assert.equal((await relayRow(user, nonce)).status, "CANCELLED");
  assert.equal((await settle(p)).body.errorReason, "duplicate_settlement");
  assert.equal(await usdc().balanceOf(user), balance0);
});

test("重組：已確認的交易被重組掉時，以同一份授權重送；款項只轉一次", async () => {
  const user = env.address("user");
  await mint("user", USDC(1));
  const p = await pay("user");
  const balance0 = await usdc().balanceOf(user);
  assert.equal((await settle(p)).body.errorReason, "settlement_queued");

  const snapshot = await env.provider.send("evm_snapshot", []);
  assert.equal((await gw.runOnce()).confirmed, 1);
  let row = await relayRow(user, p.payload.authorization.nonce);
  const firstTx = row.txHash;
  assert.equal(balance0 - (await usdc().balanceOf(user)), USDC(0.05));

  await env.provider.send("evm_revert", [snapshot]);
  assert.equal(await usdc().balanceOf(user), balance0, "the transfer was reorged out");
  await env.mine(Number(row.blockNumber) - (await env.provider.getBlockNumber()) + 3);

  const round = await gw.runOnce();
  assert.equal(round.reopened, 1, j(round));
  assert.equal(round.confirmed, 1, "relayed again in the same round");
  row = await relayRow(user, p.payload.authorization.nonce);
  assert.equal(row.status, "CONFIRMED");
  assert.notEqual(row.txHash, firstTx);
  assert.equal(balance0 - (await usdc().balanceOf(user)), USDC(0.05), "transferred exactly once");
  const r = await settle(p);
  assert.deepEqual([r.body.errorReason, r.body.transaction], ["duplicate_settlement", row.txHash], "the repeated settle points at the transaction that finally stuck");
});

test("verify 的鏈上檢查：餘額不足、時間窗不足", async () => {
  const poor = await pay("user2", { value: USDC(5), requirements: {} });
  assert.equal((await verify(poor)).body.invalidReason, "insufficient_funds");
  await mint("user2", USDC(1));
  const now = await chainTime();
  const late = await pay("user2", { validBefore: now + 5 });
  assert.equal((await verify(late)).body.invalidReason, "authorization_expired");
  const early = await pay("user2", { validAfter: now + 600 });
  assert.equal((await verify(early)).body.invalidReason, "authorization_not_yet_valid");
});

test("濫用防護：付款人排隊中的 exact 請求達上限時，verify 就不通過（服務不會先執行）", async () => {
  const user2 = env.address("user2");
  await mint("user2", USDC(1));
  const max = env.config.gasless.maxPendingPerAccount;
  for (let i = 0; i < max; i++) assert.equal((await settle(await pay("user2"))).body.errorReason, "settlement_queued");
  const over = await pay("user2");
  assert.deepEqual((await verify(over)).body, { isValid: false, invalidReason: "payer_pending_limit", payer: user2 });
  assert.equal((await settle(over)).body.errorReason, "payer_pending_limit");
  assert.equal(await relayRow(user2, over.payload.authorization.nonce), null);
  // 送出後不再排隊：上限解除
  assert.equal((await gw.runOnce()).confirmed, max);
  assert.equal((await verify(over)).body.isValid, true);
});

test("濫用防護：每日預算用完時，verify 與 settle 都不通過（不建立代送請求）", async () => {
  // 今天已用的名額（沒有上鏈的請求，例如被取消的那一筆，已退回名額）
  const budget = await env.prisma.relayBudget.findFirst({ where: { kind: "EXACT" }, orderBy: { day: "desc" } });
  const used = budget.used;
  assert.equal(used, (await env.prisma.relayRequest.count({ where: { kind: "EXACT", status: { not: "CANCELLED" } } })), "cancelled requests gave their slot back");
  const saved = env.config.x402.exact.dailyTxBudget;
  env.config.x402.exact.dailyTxBudget = used;
  try {
    await mint("user2", USDC(1));
    const p = await pay("user2");
    assert.equal((await verify(p)).body.invalidReason, "facilitator_budget_exhausted");
    const r = await settle(p);
    assert.deepEqual([r.status, r.body.success, r.body.errorReason], [200, false, "facilitator_budget_exhausted"], j(r.body));
    assert.equal(await relayRow(env.address("user2"), p.payload.authorization.nonce), null);
  } finally {
    env.config.x402.exact.dailyTxBudget = saved;
  }
});

test("settle402-batch 仍可用，且回應照 v2 調整：不回頂層 amount，圈存額在 extensions.lockedAmount", async () => {
  await env.registerProvider("provider");
  await env.mintAndDeposit("user", USDC(5));
  await env.sync();
  const issued = await env.issue("user", "provider", USDC(1));
  assert.equal(issued.res.status, 200, j(issued.res.body));
  const p = issued.res.body.paymentPayload;
  assert.equal(p.accepted.scheme, "settle402-batch");
  const reqs = { scheme: "settle402-batch", network, payTo: env.address("provider"), asset: ethers.getAddress(env.manifest.contracts.usdc), amount: String(USDC(0.05)) };
  const v = await verify(p, reqs);
  assert.equal(v.body.isValid, true, j(v.body));
  assert.ok(v.body.extra && v.body.extra.commitmentId, "commitmentId moved under extra");
  assert.equal(v.body.commitmentId, undefined);
  // 舊名在過渡期仍接受
  assert.equal((await verify(p, { ...reqs, scheme: "batch-settlement" })).body.isValid, true);
  assert.equal((await verify(p, { ...reqs, scheme: "upto" })).body.invalidReason, "unsupported_scheme");
});

test("三方對帳一致（exact 不影響 Vault 帳本）", async () => {
  await env.assertReconciled(assert);
});
