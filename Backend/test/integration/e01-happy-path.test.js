// E1：註冊 → 入金 → 簽發 → 用量回報 → 上鏈 → 查詢／出金
// 真實 anvil＋PostgreSQL＋Redis；沒有 mock。

"use strict";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { setup, teardown, j } = require("./harness");

let env;
before(async () => {
  env = await setup({ deploy: { feeBps: 100 } }); // 1% 平台費，驗證費用與收付款對象
});
after(async () => teardown(env));

test("E1 完整支付流程：金額、費用與收付款對象在鏈上、PG、Redis 一致", async () => {
  const user = env.address("user");
  const provider = env.address("provider");

  // 1. 供應商無須許可質押註冊；Indexer 鏡像後即可被發現
  await env.registerProvider("provider", 100_000000n);
  await env.mintAndDeposit("user", 10_000000n);
  await env.sync();

  const list = await env.api("GET", "/providers");
  assert.equal(list.status, 200);
  assert.equal(list.body.data.length, 1);
  assert.equal(list.body.data[0].address, provider);
  assert.equal(list.body.data[0].stakeAmount, "100000000");

  let bal = await env.api("GET", `/user/${user}/balance`);
  assert.equal(bal.body.availableBalance, "10000000");
  assert.equal(bal.body.onChainBalance, "10000000");

  // 2. 簽發：圈存 2 USDC
  const issued = await env.issue("user", "provider", 2_000000n);
  assert.equal(issued.res.status, 200, j(issued.res.body));
  const { macaroonId, macaroonIdHash, paymentPayload } = issued.res.body;
  assert.equal(issued.res.body.lockedAmount, "2000000");

  let acct = await env.account("user");
  assert.equal(acct.available, 8_000000n);
  assert.equal(acct.locked, 2_000000n);

  // 3. 供應商不需任何 Gateway 秘密即可本地驗證憑證
  const { verifyPaymentPayload } = require("../../src/core/credential");
  const supported = await env.api("GET", "/x402/supported");
  const signers = supported.body.signers[`eip155:${env.config.chain.chainId}`];
  const verified = verifyPaymentPayload(paymentPayload, {
    provider,
    chainId: env.config.chain.chainId,
    vault: env.manifest.contracts.vault,
    attestationSigners: signers,
    minCap: 1_000000n,
    now: env.clock.nowSec(),
  });
  assert.equal(verified.ok, true, j(verified));
  assert.equal(verified.payer, user);
  // 鏈上也承認這個附署者
  assert.equal(await env.read.vault.isValidAttestationSigner(verified.attester), true);

  // 4. 回報 1.5 USDC：消費 1.5、釋放 0.5；供應商鏈下入帳（扣 1% 費）
  const rep = await env.report("provider", macaroonId, macaroonIdHash, 1_500000n);
  assert.equal(rep.status, 200, j(rep.body));
  assert.equal(rep.body.settledAmount, "1500000");
  assert.equal(rep.body.refundedAmount, "500000");
  assert.equal(rep.body.feeAmount, "15000");
  assert.equal(rep.body.onChainStatus, "QUEUED");
  assert.ok(rep.body.evidence.settlementAttestation, "provider receives a complete evidence bundle");

  acct = await env.account("user");
  assert.equal(acct.available, 8_500000n);
  assert.equal(acct.locked, 0n);
  assert.equal(acct.spentUnposted, 1_500000n);
  let pacct = await env.account("provider");
  assert.equal(pacct.earnedUnposted, 1_485000n);
  assert.equal(pacct.available, 0n);

  // 尚未上鏈：供應商不能提領
  let pbal = await env.api("GET", `/provider/${provider}/balance`);
  assert.equal(pbal.body.withdrawableBalance, "0");
  assert.equal(pbal.body.awaitingSettlement, "1485000");
  const early = await env.requestWithdraw("provider", "provider", 1_000000n);
  assert.equal(early.status, 402);

  // 5. 結算上鏈（送出者金鑰沒有任何鏈上特權）
  const run = await env.workers.settlement.runOnce();
  assert.equal(run.sent, 1);
  assert.equal(run.inFlight, 0);
  await env.sync();

  const rec = await env.read.vault.getSettlement(macaroonIdHash);
  assert.equal(rec.user, user);
  assert.equal(rec.provider, provider);
  assert.equal(rec.amount, 1_500000n);
  assert.equal(await env.chainBalance("user"), 8_500000n);
  assert.equal(await env.chainBalance("provider"), 1_485000n);
  assert.equal(await env.read.vault.getTreasuryBalance(), 15000n);

  const t = await env.ticket(macaroonId);
  assert.equal(t.status, "SETTLED");
  assert.equal(t.onChainStatus, "POSTED");
  assert.equal(t.onChainAmount, 1_500000n);
  assert.equal(t.onChainFee, 15000n);

  acct = await env.account("user");
  assert.equal(acct.spentUnposted, 0n);
  assert.equal(acct.available, 8_500000n);
  pacct = await env.account("provider");
  assert.equal(pacct.earnedUnposted, 0n);
  assert.equal(pacct.available, 1_485000n);
  assert.equal(pacct.totalEarned, 1_485000n);

  await env.assertReconciled(assert);

  // 6. 查詢
  pbal = await env.api("GET", `/provider/${provider}/balance`);
  assert.equal(pbal.body.withdrawableBalance, "1485000");
  assert.equal(pbal.body.onChainBalance, "1485000");
  const macs = await env.api("GET", `/user/${user}/macaroons`);
  assert.equal(macs.body.pagination.totalItems, 1);
  assert.equal(macs.body.data[0].onChainStatus, "POSTED");
  const st = await env.api("GET", `/settlements/${macaroonId}`);
  assert.equal(st.body.onChain.settled, true);
  assert.equal(st.body.onChain.amount, "1500000");
  const meta = await env.api("GET", "/meta");
  assert.equal(meta.body.indexer.status, "synced");
  assert.equal(meta.body.indexer.gaps.count, 0);

  // 7. 出金：供應商與使用者各自以 proof 在鏈上提領
  const pw = await env.requestWithdraw("provider", "provider", 1_000000n);
  assert.equal(pw.status, 200, j(pw.body));
  pacct = await env.account("provider");
  assert.equal(pacct.available, 485000n);
  assert.equal(pacct.withdrawPending, 1_000000n);

  const before = await env.read.usdc.balanceOf(provider);
  await env.executeWithdraw("provider", pw.body);
  assert.equal((await env.read.usdc.balanceOf(provider)) - before, 1_000000n);

  const uw = await env.requestWithdraw("user", "user", 8_000000n);
  assert.equal(uw.status, 200, j(uw.body));
  await env.executeWithdraw("user", uw.body);

  await env.sync();
  pacct = await env.account("provider");
  assert.equal(pacct.withdrawPending, 0n);
  assert.equal(pacct.available, 485000n);
  acct = await env.account("user");
  assert.equal(acct.available, 500000n);
  assert.equal(acct.withdrawPending, 0n);
  assert.equal(await env.chainBalance("user"), 500000n);

  const w = await env.prisma.withdrawal.findMany({ orderBy: { createdAt: "asc" } });
  assert.deepEqual(w.map((x) => x.status), ["USED", "USED"]);

  const txs = await env.api("GET", `/user/${user}/transactions`);
  assert.deepEqual(txs.body.data.map((x) => x.type).sort(), ["DEPOSIT", "SETTLEMENT_ITEM", "USER_WITHDRAW"]);

  await env.assertReconciled(assert);
});

test("E1 超額出金與他人簽名被拒；proof 只能由帳戶本人使用", async () => {
  const user = env.address("user");
  // 可用餘額 0.5 USDC，要求 1 USDC
  const over = await env.requestWithdraw("user", "user", 1_000000n);
  assert.equal(over.status, 402);
  assert.equal(over.body.code, 40012);

  // 他人簽名的 WithdrawRequest
  const ts = env.clock.nowSec();
  const sig = await env.rawWallet("other").signTypedData(env.eip712.domain(), env.eip712.WITHDRAW_REQUEST_TYPES, {
    account: user,
    amount: 1_000000n,
    timestamp: BigInt(ts),
  });
  const forged = await env.api("POST", `/user/${user}/withdraw`, { amount: "1000000", timestamp: ts, signature: sig });
  assert.equal(forged.status, 400);
  assert.equal(forged.body.code, 40013);

  const acct = await env.account("user");
  assert.equal(acct.available, 500000n);
  assert.equal(acct.withdrawPending, 0n);
});
