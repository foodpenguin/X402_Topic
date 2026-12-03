// M02：支出委託事件所在的區塊被重組（AGENT_MANDATE_PLAN_2026-12 第 5.1 節；D20）
// 真實的 PostgreSQL 與 anvil：重組時委託鏡像依 undo 紀錄還原（used 回到事件之前的值、登記建立的列被刪除、撤銷欄位清除），
// 新鏈上的事件以新的世代重新套用一次。

"use strict";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { ethers } = require("ethers");
const { setup, teardown, j } = require("./harness");

let env;
let delegate;
let mandate;
let hash;

before(async () => {
  env = await setup({ env: { SETTLEMENT_STUCK_SWEEP_MS: "0" } });
  await env.registerProvider("provider", 1000_000000n);
  await env.mintAndDeposit("user", 100_000000n);
  await env.sync();
});
after(async () => teardown(env));

const mirrorRow = () => env.prisma.spendingMandate.findUnique({ where: { mandateHash: hash } });
const used = async () => BigInt((await mirrorRow()).used.toFixed(0));

async function register() {
  const now = (await env.provider.getBlock("latest")).timestamp;
  delegate = ethers.Wallet.createRandom();
  mandate = {
    owner: env.address("user"),
    delegate: delegate.address,
    maxPerLock: 5_000000n,
    totalCap: 12_000000n,
    validAfter: BigInt(now - 100),
    expiresAt: BigInt(now + 3 * 86400),
    registerBy: BigInt(now + 3600),
    salt: ethers.hexlify(ethers.randomBytes(32)),
  };
  hash = env.eip712.mandateHash(mandate).toLowerCase();
  const td = env.eip712.buildSpendingMandateTypedData(mandate);
  const ownerSig = await env.rawWallet("user").signTypedData(td.domain, td.types, td.message);
  const dtd = env.eip712.buildDelegateAcceptanceTypedData(hash);
  const delegateSig = await delegate.signTypedData(dtd.domain, dtd.types, dtd.message);
  await env.send(env.contracts(env.wallets.other).vault.registerMandate(mandate, ownerSig, delegateSig));
}

async function delegatedTicket(cap, amount) {
  const t = await env.issue("user", "provider", cap, 600);
  assert.equal(t.res.status, 200, j(t.res.body));
  const td = t.prep.body.typedData;
  const sig = await delegate.signTypedData(td.domain, td.types, td.message);
  await env.prisma.macaroonTicket.update({ where: { macaroonId: t.uuid }, data: { userLockSignature: sig, mandateHash: hash, signerAddress: delegate.address } });
  const r = await env.report("provider", t.res.body.macaroonId, t.res.body.macaroonIdHash, amount);
  assert.equal(r.status, 200, j(r.body));
  return t.uuid;
}

test("M02 登記與結算所在的區塊被重組：used 回到事件之前的值；登記本身被重組時列被刪除；新鏈上重放一次", async () => {
  // ── 重組前的共同部分：登記 + 結算 2（used = 2）──
  const snapBeforeRegister = await env.provider.send("evm_snapshot", []);
  const clockBase = env.clock.getOffsetSeconds();
  await register();
  await delegatedTicket(3_000000n, 2_000000n);
  assert.equal((await env.workers.settlement.runOnce()).sent, 1);
  await env.sync();
  assert.equal(await used(), 2_000000n);

  // ── 分叉點：之後再結算 3（used = 5）、再撤銷 ──
  const snap = await env.provider.send("evm_snapshot", []);
  const b = await delegatedTicket(3_000000n, 3_000000n);
  assert.equal((await env.workers.settlement.runOnce()).sent, 1);
  await env.send(env.contracts(env.wallets.user).vault.revokeMandate(mandate));
  await env.sync();
  assert.equal(await used(), 5_000000n);
  assert.ok((await mirrorRow()).revokedAt !== null);
  const appliedBefore = await env.prisma.processedEvent.count({ where: { status: "APPLIED", eventName: { in: ["DelegatedSettlementApplied", "MandateRevoked", "MandateRegistered"] } } });
  assert.equal(appliedBefore, 4);

  // ── 重組到分叉點（登記與第一筆結算仍在，之後的結算與撤銷消失）──
  await env.reorg(snap);
  env.clock.setOffsetSeconds(clockBase);
  await env.mintAndDeposit("user", 1_000000n); // 新分支上的區塊
  await env.sync();
  assert.equal(await env.prisma.indexerState.findFirst().then((s) => s.reorgCount), 1);
  const row = await mirrorRow();
  assert.ok(row, "the registration is before the fork point and stays");
  assert.equal(await used(), 2_000000n, "used is restored to the value before the reverted event, not to 0");
  assert.equal(row.revokedAt, null, "the revocation is reverted");
  assert.equal(row.revokeTxHash, null);
  assert.equal(await env.read.vault.getMandateSpent(hash), 2_000000n);
  assert.equal(await env.prisma.processedEvent.count({ where: { status: "REVERTED", eventName: { in: ["DelegatedSettlementApplied", "MandateRevoked"] } } }), 2);

  // 新鏈上重放：失效的結算重新送出，事件以新的世代套用一次，used 回到 5
  const tb = await env.ticket(b);
  assert.notEqual(tb.onChainStatus, "POSTED", "the reverted settlement is no longer POSTED");
  for (let i = 0; i < 3 && (await used()) !== 5_000000n; i++) {
    await env.workers.settlement.runOnce();
    await env.sync();
  }
  assert.equal(await used(), 5_000000n);
  assert.equal(await env.read.vault.getMandateSpent(hash), 5_000000n);
  assert.equal(await env.prisma.processedEvent.count({ where: { status: "DEAD" } }), 0);

  // ── 登記本身被重組：整列被刪除，鏡像沒有這份委託 ──
  await env.reorg(snapBeforeRegister);
  env.clock.setOffsetSeconds(clockBase);
  await env.mintAndDeposit("user", 1_000000n);
  await env.sync();
  assert.equal(await mirrorRow(), null, "the row created by MandateRegistered is deleted");
  assert.equal(await env.prisma.processedEvent.count({ where: { status: "DEAD" } }), 0);
});
