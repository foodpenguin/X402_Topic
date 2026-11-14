// E9：超額／未付款爭議、供應商餘額不足、仲裁逾時、雙簽
// 不超付、不永久卡住；保證金、質押補償與罰沒在鏈上、PG 鏡像與帳本三者一致。

"use strict";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { ethers } = require("ethers");
const { setup, teardown, j } = require("./harness");

let env;
before(async () => {
  env = await setup();
  await env.registerProvider("provider", 1000_000000n);
  await env.registerProvider("provider2", 100_000000n); // 最低質押：曝險上限測試用
  await env.mintAndDeposit("user", 100_000000n);
  await env.mintAndDeposit("user2", 2000_000000n);
  await env.fundWallet("user", 50_000000n); // 爭議保證金由錢包支付
  await env.sync();
});
after(async () => teardown(env));

const DAY = 86400;

async function postedTicket(amount, cap = amount) {
  const t = await env.issue("user", "provider", cap);
  assert.equal(t.res.status, 200, j(t.res.body));
  const r = await env.report("provider", t.res.body.macaroonId, t.res.body.macaroonIdHash, amount);
  assert.equal(r.status, 200, j(r.body));
  await env.workers.settlement.runOnce();
  await env.sync();
  return t.res.body;
}

async function disputeIdOf(hash) {
  const [has, id] = await env.read.dispute.getMacaroonDispute(hash);
  assert.equal(has, true);
  return id;
}

test("E9 開爭議的限制：必須是該筆鏈上結算的使用者；金額不得超過實付額；未結算不可爭議", async () => {
  const t = await postedTicket(1_000000n);
  const asUser = env.contracts(env.wallets.user).dispute;
  const ev = ethers.id("e");

  await assert.rejects(() => env.send(asUser.openDispute(t.macaroonIdHash, 0, 1_000001n, ev)), "claim above the settled amount");
  await assert.rejects(() => env.send(asUser.openDispute(t.macaroonIdHash, 0, 0n, ev)), "zero claim");
  await assert.rejects(() => env.send(env.contracts(env.wallets.user2).dispute.openDispute(t.macaroonIdHash, 0, 1_000000n, ev)), "not the payer");

  // 鏈下已結算但尚未上鏈的憑證不能開爭議（爭議綁定鏈上結算紀錄）
  const u = await env.issue("user", "provider", 1_000000n);
  await env.report("provider", u.res.body.macaroonId, u.res.body.macaroonIdHash, 1_000000n);
  await assert.rejects(() => env.send(asUser.openDispute(u.res.body.macaroonIdHash, 0, 1_000000n, ev)));
  const info = await env.api("GET", "/settlements/" + u.res.body.macaroonId);
  assert.equal(info.body.onChain.settled, false);
  assert.equal(info.body.disputeParams, null);
  await env.workers.settlement.runOnce();
  await env.sync();

  // 讀取端點提供開爭議所需參數
  const p = await env.api("GET", "/settlements/" + t.macaroonId);
  assert.equal(p.body.disputeParams.maxDisputableAmount, "1000000");
  assert.equal(p.body.disputeParams.bondForFullAmount, "100000");
  assert.equal(await env.read.dispute.computeBond(1_000000n), 100000n);
  assert.equal(await env.read.dispute.computeBond(5_000000n), 500000n);
});

test("E9 供應商未回應、Vault 餘額不足：退款由餘額加質押補足，不超付，保證金退還", async () => {
  const t = await postedTicket(5_000000n);
  // 供應商先提走大部分收入（此時帳上還有前一個測試的收入）
  const pBal = await env.chainBalance("provider");
  const keep = 500000n;
  const w = await env.requestWithdraw("provider", "provider", pBal - keep);
  assert.equal(w.status, 200, j(w.body));
  await env.executeWithdraw("provider", w.body);
  await env.sync();
  assert.equal(await env.chainBalance("provider"), keep);

  const userChainBefore = await env.chainBalance("user");
  const stakeBefore = (await env.read.registry.getProvider(env.address("provider"))).stakeAmount;

  await env.send(env.contracts(env.wallets.user).dispute.openDispute(t.macaroonIdHash, 1, 5_000000n, ethers.id("not delivered")));
  const id = await disputeIdOf(t.macaroonIdHash);
  await env.sync();

  // 鏡像與帳本：保證金 0.5、供應商保留 5
  let d = await env.prisma.dispute.findUnique({ where: { onChainDisputeId: id.toLowerCase() } });
  assert.equal(d.status, "EVIDENCE_PERIOD");
  assert.equal(d.bondAmount, 500000n);
  assert.equal((await env.account("user")).bondHeld, 500000n);
  const pa = await env.account("provider");
  assert.equal(pa.disputeReserved, 5_000000n);
  // 保留額大於餘額：供應商不可提領（Gateway 與鏈上都拒絕）
  const pb = await env.api("GET", "/provider/" + env.address("provider") + "/balance");
  assert.equal(pb.body.withdrawableBalance, "0");
  assert.equal(pb.body.isFrozen, true);
  const blocked = await env.requestWithdraw("provider", "provider", 1_000000n, env.clock.nowSec() - 3);
  assert.equal(blocked.status, 402);
  // 同一筆結算不能開第二次爭議
  await assert.rejects(() => env.send(env.contracts(env.wallets.user).dispute.openDispute(t.macaroonIdHash, 1, 1_000000n, ethers.id("x"))));
  // 證據期內不能自動結案
  await assert.rejects(() => env.send(env.contracts(env.wallets.other).dispute.autoResolve(id)));

  await env.warp(2 * DAY + 60);
  await env.send(env.contracts(env.wallets.other).dispute.autoResolve(id)); // 任何人可觸發
  await env.sync();

  d = await env.prisma.dispute.findUnique({ where: { onChainDisputeId: id.toLowerCase() } });
  assert.equal(d.status, "AUTO_RESOLVED");
  assert.equal(d.refundAmount, 5_000000n);
  assert.equal(d.paidFromBalance, keep);
  assert.equal(d.paidFromStake, 5_000000n - keep);
  assert.equal(d.unpaid, 0n);

  // 使用者恰好取回 5（不多不少），另加退還的保證金 0.5（開爭議時由錢包繳入，結案退回 Vault 餘額）
  assert.equal((await env.chainBalance("user")) - userChainBefore, 5_000000n + 500000n);
  assert.equal((await env.account("user")).bondHeld, 0n);
  // 質押被扣 4.5；鏡像同步
  const stakeAfter = (await env.read.registry.getProvider(env.address("provider"))).stakeAmount;
  assert.equal(stakeBefore - stakeAfter, 5_000000n - keep);
  assert.equal((await env.prisma.provider.findUnique({ where: { address: env.address("provider") } })).stakeAmount, stakeAfter);
  const pAfter = await env.account("provider");
  assert.equal(pAfter.disputeReserved, 0n);
  assert.equal(pAfter.available, 0n);
  await env.assertReconciled(assert);
});

test("E9 供應商已回應但仲裁者缺席：逾時後任何人可結案，不退款、保證金退還（D1）", async () => {
  const t = await postedTicket(2_000000n);
  const userBefore = await env.chainBalance("user");
  const walletBefore = await env.walletBalance("user");
  await env.send(env.contracts(env.wallets.user).dispute.openDispute(t.macaroonIdHash, 0, 2_000000n, ethers.id("overcharge")));
  const id = await disputeIdOf(t.macaroonIdHash);
  await env.send(env.contracts(env.wallets.provider).dispute.submitEvidence(id, ethers.id("receipt")));
  await env.sync();
  assert.equal(walletBefore - (await env.walletBalance("user")), 200000n, "bond is paid from the wallet");
  assert.equal(await env.chainBalance("user"), userBefore, "Vault balance is not touched by the bond");

  // 證據期滿：供應商已回應，不能自動判使用者勝
  await env.warp(2 * DAY + 60);
  await assert.rejects(() => env.send(env.contracts(env.wallets.other).dispute.autoResolve(id)));
  // 仲裁期未滿：不能逾時結案
  await assert.rejects(() => env.send(env.contracts(env.wallets.other).dispute.resolveByTimeout(id)));

  await env.warp(7 * DAY + 60);
  await env.send(env.contracts(env.wallets.other).dispute.resolveByTimeout(id));
  await env.sync();

  const d = await env.prisma.dispute.findUnique({ where: { onChainDisputeId: id.toLowerCase() }, include: { evidences: true } });
  assert.equal(d.status, "TIMED_OUT");
  assert.equal(d.refundAmount, 0n);
  assert.equal(d.evidences.length, 1);
  assert.equal(d.evidences[0].submitterRole, "provider");
  assert.equal(await env.chainBalance("user"), userBefore + 200000n, "no refund; bond returned to the Vault balance");
  assert.equal((await env.account("user")).bondHeld, 0n);
  assert.equal((await env.account("provider")).disputeReserved, 0n);
  assert.equal(await env.read.dispute.getProviderActiveDisputeCount(env.address("provider")), 0n);
  await env.assertReconciled(assert);
});

test("E9 仲裁者駁回：保證金歸供應商；裁決參數必須自洽", async () => {
  const t = await postedTicket(3_000000n);
  const userBefore = await env.chainBalance("user");
  const provBefore = await env.chainBalance("provider");
  await env.send(env.contracts(env.wallets.user).dispute.openDispute(t.macaroonIdHash, 0, 3_000000n, ethers.id("x")));
  const id = await disputeIdOf(t.macaroonIdHash);
  await env.send(env.contracts(env.wallets.provider).dispute.submitEvidence(id, ethers.id("receipt")));

  const asOwner = env.contracts(env.wallets.owner).dispute;
  // NO_REFUND 卻帶退款金額、FULL_REFUND 金額不等於爭議額：拒絕
  await assert.rejects(() => env.send(asOwner.resolveDispute(id, 2, 1n, 0n)));
  await assert.rejects(() => env.send(asOwner.resolveDispute(id, 0, 1_000000n, 0n)));
  // 非仲裁者不能裁決
  await assert.rejects(() => env.send(env.contracts(env.wallets.other).dispute.resolveDispute(id, 2, 0n, 0n)));

  await env.send(asOwner.resolveDispute(id, 2, 0n, 0n));
  await env.sync();

  const d = await env.prisma.dispute.findUnique({ where: { onChainDisputeId: id.toLowerCase() } });
  assert.equal(d.status, "REJECTED");
  assert.equal(d.resolution, "NO_REFUND");
  assert.equal(await env.chainBalance("user"), userBefore, "Vault balance untouched; the forfeited bond came from the wallet");
  assert.equal((await env.chainBalance("provider")) - provBefore, 300000n, "bond goes to the provider");
  assert.equal((await env.account("user")).bondHeld, 0n);
  // 已結案的爭議不能再結案
  await assert.rejects(() => env.send(asOwner.resolveDispute(id, 2, 0n, 0n)));
  await env.assertReconciled(assert);
});

test("E9 雙簽：Gateway 拒絕第二個金額並保存兩份簽名；任何人可憑此罰沒質押", async () => {
  const t = await env.issue("user", "provider", 4_000000n);
  const { macaroonId, macaroonIdHash } = t.res.body;
  const first = await env.report("provider", macaroonId, macaroonIdHash, 1_000000n);
  assert.equal(first.status, 200, j(first.body));
  const second = await env.report("provider", macaroonId, macaroonIdHash, 3_000000n, env.clock.nowSec() + 1);
  assert.equal(second.status, 409);
  assert.equal(second.body.code, 40907);
  assert.equal(second.body.acceptedAmount, "1000000");
  // 帳本只記第一個金額
  assert.equal((await env.ticket(macaroonId)).actualAmount, 1_000000n);

  // 使用者取得兩份簽名（含被拒絕的那份）
  const ev = await env.api("GET", "/macaroons/" + macaroonId + "/evidence", undefined, await env.authHeaders("user", macaroonId));
  assert.equal(ev.status, 200);
  assert.equal(ev.body.reports.length, 2);
  const [ra, rb] = ev.body.reports;
  assert.deepEqual([ra.accepted, rb.accepted], [true, false]);

  // 供應商不經 Gateway，於階段二以較大的金額自行送鏈（Gateway 尚未代送）
  await env.warp(600 + 2 * 3600 + 60);
  const big = await env.signReport("provider", macaroonIdHash, 3_000000n, Number(rb.reportedAt));
  assert.equal(big.sig.toLowerCase(), rb.signature);
  const evidence = { ...first.body.evidence, report: { macaroonId: macaroonIdHash, actualAmount: "3000000", reportedAt: rb.reportedAt }, providerSignature: rb.signature, settlementAttestation: null };
  const userChainBefore = await env.chainBalance("user");
  await env.send(env.contracts(env.wallets.provider).vault.postSettlement([env.eip712.toSettlementItem(evidence)]));
  assert.equal(userChainBefore - (await env.chainBalance("user")), 3_000000n);
  await env.sync();

  // Indexer 以鏈上金額為準沖正，並標記衝突
  let tk = await env.ticket(macaroonId);
  assert.equal(tk.onChainStatus, "POSTED");
  assert.equal(tk.onChainAmount, 3_000000n);
  assert.equal(tk.actualAmount, 1_000000n);
  assert.equal(tk.conflict, true);
  assert.equal((await env.account("user")).spentUnposted, 0n);
  await env.assertReconciled(assert);
  // Gateway 不會再代送這張憑證
  assert.equal((await env.workers.settlement.runOnce()).sent, 0);

  // 任何人憑兩份簽名舉證：罰沒質押 10% 進國庫，並由供應商補償使用者被多收的 2
  const stakeBefore = (await env.read.registry.getProvider(env.address("provider"))).stakeAmount;
  const treasuryBefore = await env.read.vault.getTreasuryBalance();
  const userBefore = await env.chainBalance("user");
  const provBefore = await env.chainBalance("provider");
  const A = { macaroonId: macaroonIdHash, actualAmount: BigInt(ra.actualAmount), reportedAt: BigInt(ra.reportedAt) };
  const Bn = { macaroonId: macaroonIdHash, actualAmount: BigInt(rb.actualAmount), reportedAt: BigInt(rb.reportedAt) };
  const asAnyone = env.contracts(env.wallets.other).dispute;
  // 同金額的兩份回報不是雙簽
  await assert.rejects(() => env.send(asAnyone.slashEquivocation(A, ra.signature, A, ra.signature)));
  await env.send(asAnyone.slashEquivocation(A, ra.signature, Bn, rb.signature));
  await env.sync();
  const stakeMid = (await env.read.registry.getProvider(env.address("provider"))).stakeAmount;
  const userMid = await env.chainBalance("user");
  // 每張憑證只罰一次、只補償一次：重複舉證不再 revert（FIX_PLAN C-3），但不會再罰沒或再付款
  await env.send(asAnyone.slashEquivocation(A, ra.signature, Bn, rb.signature));
  await env.send(asAnyone.claimEquivocationCompensation(macaroonIdHash));
  await env.sync();
  assert.equal((await env.read.registry.getProvider(env.address("provider"))).stakeAmount, stakeMid);
  assert.equal(await env.chainBalance("user"), userMid);
  assert.equal(await env.read.dispute.owedEquivocationCompensation(macaroonIdHash), 0n);
  // 補償後的可爭議額是結算額扣掉已補償的金額（與 Dispute.openDispute 的上限相同）；API 不得建議會被合約拒絕的金額
  assert.equal(await env.read.dispute.getCompensated(macaroonIdHash), 2_000000n);
  const sv = await env.api("GET", "/settlements/" + macaroonId);
  assert.equal(sv.body.onChain.amount, "3000000");
  assert.equal(sv.body.disputeParams.maxDisputableAmount, "1000000");
  assert.equal(sv.body.disputeParams.bondForFullAmount, "100000");

  const stakeAfter = (await env.read.registry.getProvider(env.address("provider"))).stakeAmount;
  const slashed = stakeBefore / 10n;
  assert.equal((await env.read.vault.getTreasuryBalance()) - treasuryBefore, slashed);
  assert.equal((await env.chainBalance("user")) - userBefore, 2_000000n, "user compensated for the overcharge");
  // 補償先由供應商的 Vault 餘額支付（這裡足夠），質押只被扣罰沒額
  assert.equal(provBefore - (await env.chainBalance("provider")), 2_000000n);
  assert.equal(stakeBefore - stakeAfter, slashed);
  assert.equal((await env.prisma.provider.findUnique({ where: { address: env.address("provider") } })).stakeAmount, stakeAfter);
  // 第二次舉證也留下稽核紀錄（罰沒 0、補償 0）；補償只付一次，由 EquivocationCompensated 記錄
  assert.equal(await env.prisma.auditLog.count({ where: { action: "EQUIVOCATION_SLASHED" } }), 2);
  assert.equal(await env.prisma.auditLog.count({ where: { action: "EQUIVOCATION_COMPENSATED" } }), 1);
  assert.equal(await env.prisma.processedEvent.count({ where: { status: "DEAD" } }), 0);
  await env.assertReconciled(assert);
});

test("E9 供應商曝險上限（D6）：未上鏈應收不得超過質押的倍數", async () => {
  // provider2 質押 100 USDC × 10 = 上限 1000 USDC
  const a = await env.issue("user2", "provider2", 600_000000n);
  assert.equal(a.res.status, 200, j(a.res.body));
  const b = await env.issue("user2", "provider2", 600_000000n);
  assert.equal(b.res.status, 403);
  assert.equal(b.res.body.code, 40050);
  assert.equal(b.res.body.limit, "1000000000");
  const c = await env.issue("user2", "provider2", 400_000000n);
  assert.equal(c.res.status, 200, j(c.res.body));

  // 回報並上鏈後，曝險下降，可再簽發
  await env.report("provider2", a.res.body.macaroonId, a.res.body.macaroonIdHash, 600_000000n);
  const stillFull = await env.issue("user2", "provider2", 100_000000n);
  assert.equal(stillFull.res.status, 403, "reported-but-unposted amounts still count");
  await env.workers.settlement.runOnce();
  await env.sync();
  const d = await env.issue("user2", "provider2", 100_000000n);
  assert.equal(d.res.status, 200, j(d.res.body));
  const meta = await env.api("GET", "/meta");
  assert.equal(meta.body.params.providerExposureMultiplier, 10);
});

test("E9 回歸：開爭議不能抽走已圈存資金的擔保（保證金由錢包支付）", async () => {
  // other：Vault 內剛好 3 USDC。先有一筆已上鏈的 1 USDC 結算（之後用來開爭議）
  await env.mintAndDeposit("other", 3_000000n);
  await env.fundWallet("other", 5_000000n);
  await env.sync();
  const t0 = await env.issue("other", "provider", 1_000000n);
  await env.report("provider", t0.res.body.macaroonId, t0.res.body.macaroonIdHash, 1_000000n);
  await env.workers.settlement.runOnce();
  await env.sync();

  // 把剩下的 2 USDC 全部圈存並消費（Gateway 已向供應商附署，尚未上鏈）
  const t1 = await env.issue("other", "provider", 2_000000n);
  assert.equal(t1.res.status, 200, j(t1.res.body));
  const rep = await env.report("provider", t1.res.body.macaroonId, t1.res.body.macaroonIdHash, 2_000000n);
  assert.equal(rep.status, 200, j(rep.body));
  assert.equal(await env.chainBalance("other"), 2_000000n);

  // 使用者開爭議：修正前保證金 0.1 從 Vault 餘額扣走，使下面的結算因餘額不足被拒、逾期後由供應商承擔
  await env.send(env.contracts(env.wallets.other).dispute.openDispute(t0.res.body.macaroonIdHash, 0, 1_000000n, ethers.id("x")));
  assert.equal(await env.chainBalance("other"), 2_000000n, "bond did not come out of the locked Vault balance");

  const provBefore = await env.chainBalance("provider");
  const run = await env.workers.settlement.runOnce();
  assert.equal(run.sent, 1, j(run));
  assert.equal(run.heldBack, 0);
  assert.equal(await env.read.vault.isSettled(t1.res.body.macaroonIdHash), true);
  assert.equal((await env.chainBalance("provider")) - provBefore, 2_000000n);
  await env.assertReconciled(assert);
});

test("E9 回歸：身兼付款人的供應商被爭議保留後，先前已附署的圈存仍可結算；保留額內不能再簽發", async () => {
  // provider 以使用者身分入金 2，對 provider2 圈存並消費 2（未上鏈）
  await env.mintAndDeposit("provider", 2_000000n);
  await env.sync();
  const base = await env.account("provider");
  // 先有一筆 user → provider 的已上鏈結算（之後用來開爭議）
  const big = await postedTicket(BigInt(base.available) + 5_000000n);

  const t = await env.issue("provider", "provider2", 2_000000n);
  assert.equal(t.res.status, 200, j(t.res.body));
  await env.report("provider2", t.res.body.macaroonId, t.res.body.macaroonIdHash, 2_000000n);
  assert.equal(await env.read.vault.isSettled(t.res.body.macaroonIdHash), false);

  // user 對 provider 的那筆結算開爭議：provider 被保留的金額超過其可動用餘額
  await env.send(env.contracts(env.wallets.user).dispute.openDispute(big.macaroonIdHash, 0, BigInt(base.available) + 5_000000n, ethers.id("y")));
  await env.sync();
  const reserved = (await env.account("provider")).disputeReserved;
  assert.ok(reserved > 0n);

  // 修正前：鏈上以「餘額 − 保留額」判斷，這筆結算會被拒（INSUFFICIENT_BALANCE），provider2 逾期後損失
  const p2Before = await env.chainBalance("provider2");
  const run = await env.workers.settlement.runOnce();
  assert.equal(run.heldBack, 0, j(run));
  assert.equal(await env.read.vault.isSettled(t.res.body.macaroonIdHash), true);
  assert.equal((await env.chainBalance("provider2")) - p2Before, 2_000000n);
  await env.sync();

  // 保留額仍然有效：Gateway 不會讓 provider 以被保留的資金簽發新憑證，也不能提領
  const a = await env.account("provider");
  const free = a.available - a.disputeReserved; // 保留額以外仍可動用的部分
  assert.ok(free >= 0n && a.disputeReserved === reserved);
  const pb = await env.api("GET", "/provider/" + env.address("provider") + "/balance");
  assert.equal(pb.body.withdrawableBalance, free.toString());
  const denied = await env.issue("provider", "provider2", free + 1_000000n);
  assert.equal(denied.res.status, 402, j(denied.res.body));
  const wd = await env.requestWithdraw("provider", "provider", free + 1_000000n, env.clock.nowSec() - 77);
  assert.equal(wd.status, 402);
  await env.assertReconciled(assert);
});

test("E9 曝險上限的並行簽發（FIX_PLAN B-2；放在最後：會用完 provider2 的額度）：上限只剩一筆的額度時，10 個不同使用者同時簽發，恰好 1 筆成功", async () => {
  const provider2 = env.address("provider2");
  const limit = 100_000000n * 10n; // provider2 質押 100 USDC × 10
  const row = await env.prisma.$queryRawUnsafe(
    `SELECT COALESCE(SUM(CASE WHEN "status" = 'LOCKED' THEN "maxCapAmount" ELSE 0 END), 0)::text AS locked,
            COALESCE(SUM(CASE WHEN "status" = 'SETTLED' AND "onChainStatus" IN ('QUEUED','SENDING') THEN COALESCE("actualAmount", 0) ELSE 0 END), 0)::text AS unposted
       FROM "MacaroonTicket" WHERE "providerAddress" = $1 AND "status" IN ('LOCKED','SETTLED') AND "settleDeadline" IS NOT NULL`,
    provider2
  );
  const remaining = limit - BigInt(row[0].locked) - BigInt(row[0].unposted);
  assert.ok(remaining > 0n);

  // 10 個新的使用者，各自入金足夠的額度
  const owner = env.contracts(env.wallets.owner);
  const users = Array.from({ length: 10 }, () => ethers.Wallet.createRandom().connect(env.provider));
  for (const w of users) {
    await env.provider.send("anvil_setBalance", [w.address, ethers.toQuantity(ethers.parseEther("1"))]);
    await env.send(owner.usdc.mint(w.address, remaining));
    const c = env.contracts(w);
    await env.send(c.usdc.approve(env.manifest.contracts.vault, remaining));
    await env.send(c.vault.deposit(remaining));
  }
  await env.sync();

  const prepared = [];
  for (const w of users) {
    const prep = await env.api("POST", "/auth/macaroon/prepare", { userAddress: w.address, providerAddress: provider2, maxCapAmount: String(remaining), ttlSeconds: 600 });
    assert.equal(prep.status, 200, j(prep.body));
    const td = prep.body.typedData;
    prepared.push({ lockAuthorization: prep.body.lockAuthorization, userSignature: await w.signTypedData(td.domain, td.types, td.message) });
  }
  const results = await Promise.all(prepared.map((b) => env.api("POST", "/auth/macaroon", b)));
  const ok = results.filter((r) => r.status === 200);
  assert.equal(ok.length, 1, j(results.map((r) => [r.status, r.body.code])));
  assert.ok(results.filter((r) => r.status !== 200).every((r) => r.body.code === 40050), "the others hit the exposure limit");
});

test("E9 罰沒到低於 MIN_STAKE（FIX_PLAN N-12；放在 B-2 之後：會停用 provider2）：供應商被下架，Gateway 不再對它簽發", async () => {
  const provider2 = env.address("provider2");
  const minStake = await env.read.registry.getMinStake();
  assert.equal((await env.read.registry.getProvider(provider2)).stakeAmount, minStake, "provider2 staked exactly the minimum");

  // provider2 對同一張憑證簽了兩個金額：任何人可舉證，罰沒質押的 10%
  const macaroonIdHash = ethers.hexlify(ethers.randomBytes(32));
  const now = env.clock.nowSec();
  const a = await env.signReport("provider2", macaroonIdHash, 1_000000n, now);
  const b = await env.signReport("provider2", macaroonIdHash, 2_000000n, now);
  const A = { macaroonId: macaroonIdHash, actualAmount: 1_000000n, reportedAt: BigInt(now) };
  const B = { macaroonId: macaroonIdHash, actualAmount: 2_000000n, reportedAt: BigInt(now) };
  await env.send(env.contracts(env.wallets.other).dispute.slashEquivocation(A, a.sig, B, b.sig));
  await env.sync();

  const info = await env.read.registry.getProvider(provider2);
  assert.equal(info.stakeAmount, minStake - minStake / 10n);
  assert.equal(info.isActive, false, "deactivated below MIN_STAKE");
  const row = await env.prisma.provider.findUnique({ where: { address: provider2 } });
  assert.equal(row.isActive, false);
  assert.equal(row.stakeAmount, info.stakeAmount);

  // Gateway 不再對下架的供應商簽發（issuanceService 檢查 isActive）
  const t = await env.issue("user2", "provider2", 1_000000n);
  assert.equal(t.res.status, 403, j(t.res.body));
  assert.equal(t.res.body.code, 40020);
  await env.assertReconciled(assert);
});

test("R-2 任何人以自己的金鑰對別人的憑證簽兩份回報並舉證：鏈上照收（未註冊者不罰沒），但這張憑證不被標成雙簽", async () => {
  await env.mintAndDeposit("user", 1_000000n);
  await env.sync();
  const t = await env.issue("user", "provider", 500000n);
  assert.equal(t.res.status, 200, j(t.res.body));
  const macaroonIdHash = t.res.body.macaroonIdHash;

  // 隨機的金鑰（不是這張憑證的供應商，也沒有註冊）
  const stranger = ethers.Wallet.createRandom();
  const now = env.clock.nowSec();
  const A = { macaroonId: macaroonIdHash, actualAmount: 1n, reportedAt: BigInt(now) };
  const B = { macaroonId: macaroonIdHash, actualAmount: 2n, reportedAt: BigInt(now) };
  const sigA = await stranger.signTypedData(env.eip712.domain(), env.eip712.USAGE_REPORT_TYPES, A);
  const sigB = await stranger.signTypedData(env.eip712.domain(), env.eip712.USAGE_REPORT_TYPES, B);
  const auditsBefore = await env.prisma.auditLog.count({ where: { action: "EQUIVOCATION_SLASHED" } });
  await env.send(env.contracts(env.wallets.other).dispute.slashEquivocation(A, sigA, B, sigB));
  await env.sync();

  const tk = await env.ticket(t.res.body.macaroonId);
  assert.equal(tk.conflict, false, "an unrelated signer cannot mark an honest provider's credential as equivocated");
  // 仍留下稽核紀錄，並註明簽名者不是這張憑證的供應商
  const audits = await env.prisma.auditLog.findMany({ where: { action: "EQUIVOCATION_SLASHED" } });
  assert.equal(audits.length, auditsBefore + 1);
  const mine = audits.filter((x) => String(x.details.provider).toLowerCase() === stranger.address.toLowerCase());
  assert.equal(mine.length, 1);
  assert.equal(mine[0].details.signerIsTicketProvider, false);
  assert.equal(await env.prisma.processedEvent.count({ where: { status: "DEAD" } }), 0);
});
