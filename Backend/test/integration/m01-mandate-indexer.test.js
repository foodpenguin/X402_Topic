// M01：支出委託的鏈上同步與 worker（AGENT_MANDATE_PLAN_2026-12 第 5.1、5.6 節；AC-4、AC-7、AC-13、AC-14）
// 真實的 PostgreSQL 與 anvil（目前的 Vault／ExitManager 合約）：
//   登記（簽名由 calldata 解出）→ 委託結算（DelegatedSettlementApplied 先於 SettlementItemApplied、used 鏡像）→ 重放冪等 →
//   沒有 Gateway 憑證的鏈上結算也計入 used → 預檢歸類 15 並排除 → D22 沖銷 → 零回報釋放 → 撤銷 → 撤銷後的歸類 14 → 對帳與 hold。
//
// 委託憑證的列由本測試直接改資料庫產生：先走一般簽發與回報（帳本與附署都是真的），再把票上的簽名換成委派金鑰對同一份
// LockAuthorization 的簽名並填入 mandateHash／signerAddress（附署與供應商簽名都不含使用者簽名，所以仍然有效）。
// 這樣不依賴簽發端（POST /auth/macaroon 的委託路徑由另一個工作負責），但鏈上的結算、事件與帳本都是真的。

"use strict";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { ethers } = require("ethers");
const { setup, teardown, j } = require("./harness");

let env;
let reconciler;
let abis;
let delegate;
let mandate;
let hash;
let ownerSig;
let delegateSig;
let vaultIface;

const OWNER_DEPOSIT = 200_000000n;

before(async () => {
  env = await setup();
  reconciler = require("../../src/workers/mandateReconciler");
  abis = require("../../src/chain/abis");
  vaultIface = new ethers.Interface(abis.VAULT_ABI);
  await env.registerProvider("provider", 1000_000000n);
  await env.mintAndDeposit("user", OWNER_DEPOSIT);
  await env.sync();
});
after(async () => teardown(env));

const chainNow = async () => (await env.provider.getBlock("latest")).timestamp;
const mirrorRow = () => env.prisma.spendingMandate.findUnique({ where: { mandateHash: hash } });
const chainSpent = () => env.read.vault.getMandateSpent(hash);

/** 一般簽發 → 委派金鑰重簽 → 供應商回報 amount */
async function delegatedTicket(cap, amount, ttl = 600) {
  const t = await env.issue("user", "provider", cap, ttl);
  assert.equal(t.res.status, 200, j(t.res.body));
  const td = t.prep.body.typedData;
  const sig = await delegate.signTypedData(td.domain, td.types, td.message);
  await env.prisma.macaroonTicket.update({
    where: { macaroonId: t.uuid },
    data: { userLockSignature: sig, mandateHash: hash, signerAddress: delegate.address },
  });
  if (amount !== null) {
    const r = await env.report("provider", t.res.body.macaroonId, t.res.body.macaroonIdHash, amount);
    assert.equal(r.status, 200, j(r.body));
  }
  return { uuid: t.uuid, hash: t.res.body.macaroonIdHash, id: t.res.body.macaroonId };
}

test("M01 登記：鏡像寫入全部欄位，兩份簽名由登記交易的 calldata 解出", async () => {
  const now = await chainNow();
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
  ownerSig = await env.rawWallet("user").signTypedData(td.domain, td.types, td.message);
  const dtd = env.eip712.buildDelegateAcceptanceTypedData(hash);
  delegateSig = await delegate.signTypedData(dtd.domain, dtd.types, dtd.message);

  // 任何人都能代送：用沒有特權的 other 錢包
  const rc = await env.send(env.contracts(env.wallets.other).vault.registerMandate(mandate, ownerSig, delegateSig));
  await env.sync();

  const row = await mirrorRow();
  assert.ok(row, "mirror row exists");
  assert.equal(row.registered, true);
  assert.equal(row.ownerAddress, env.address("user"));
  assert.equal(row.delegateAddress, delegate.address);
  assert.equal(BigInt(row.maxPerLock.toFixed(0)), 5_000000n);
  assert.equal(BigInt(row.totalCap.toFixed(0)), 12_000000n);
  assert.equal(row.validAfter, mandate.validAfter);
  assert.equal(row.expiresAt, mandate.expiresAt);
  assert.equal(row.registerBy, mandate.registerBy);
  assert.equal(row.salt, mandate.salt.toLowerCase());
  assert.equal(row.ownerSignature, ownerSig, "owner signature decoded from the registration calldata");
  assert.equal(row.delegateSignature, delegateSig, "delegate signature decoded from the registration calldata");
  assert.equal(row.registerTxHash, rc.hash);
  assert.equal(row.registerBlock, BigInt(rc.blockNumber));
  assert.equal(row.revokedAt, null);
  assert.equal(row.pausedReason, null);
  assert.equal(BigInt(row.used.toFixed(0)), 0n);

  const mirror = await require("../../src/indexer/mandates").getMandateRow(env.prisma, hash);
  assert.equal(mirror.used, 0n);
  assert.equal(mirror.totalCap, 12_000000n);
  assert.equal(mirror.ownerAddress, env.address("user"));
});

test("M01 委託結算：DelegatedSettlementApplied 先於 SettlementItemApplied、used 鏡像鏈上、沒有額度空窗；帳本與鏈對帳一致", async () => {
  const a = await delegatedTicket(3_000000n, 2_000000n);
  const b = await delegatedTicket(3_000000n, 3_000000n);
  const out = await env.workers.settlement.runOnce();
  assert.equal(out.sent, 2, j(out));
  await env.sync();

  assert.equal(await chainSpent(), 5_000000n);
  assert.equal(BigInt((await mirrorRow()).used.toFixed(0)), 5_000000n);
  for (const t of [a, b]) {
    const row = await env.ticket(t.uuid);
    assert.equal(row.onChainStatus, "POSTED", t.uuid);
    assert.equal(row.mandateHash, hash);
  }

  // 同一筆交易內每個項目：Delegated 事件的 logIndex 緊接在 Item 事件之前（Indexer 依 logIndex 套用，額度先上升、憑證之後才轉 POSTED）
  const txHash = (await env.ticket(a.uuid)).onChainTxHash;
  const receipt = await env.provider.getTransactionReceipt(txHash);
  const events = receipt.logs
    .filter((l) => l.address.toLowerCase() === env.manifest.contracts.vault.toLowerCase())
    .map((l) => ({ index: l.index, ev: vaultIface.parseLog({ topics: [...l.topics], data: l.data }) }))
    .filter((x) => x.ev && ["DelegatedSettlementApplied", "SettlementItemApplied"].includes(x.ev.name));
  assert.equal(events.length, 4);
  for (const [i, name] of ["DelegatedSettlementApplied", "SettlementItemApplied", "DelegatedSettlementApplied", "SettlementItemApplied"].entries()) {
    assert.equal(events[i].ev.name, name, `event ${i}`);
  }
  assert.equal(events[0].ev.args.macaroonId, events[1].ev.args.macaroonId);
  assert.equal(events[0].ev.args.spentAfter + events[2].ev.args.amount, events[2].ev.args.spentAfter, "spentAfter is strictly increasing");
  // Indexer 的紀錄順序與鏈上一致
  const pe = await env.prisma.processedEvent.findMany({
    where: { txHash, eventName: { in: ["DelegatedSettlementApplied", "SettlementItemApplied"] } },
    orderBy: { logIndex: "asc" },
  });
  assert.deepEqual(pe.map((x) => x.eventName), events.map((x) => x.ev.name));
  assert.ok(pe.every((x) => x.status === "APPLIED"));

  await env.assertReconciled(assert);
  const rec = await reconciler.runOnce();
  assert.equal(rec.skipped, null, j(rec));
  assert.deepEqual([rec.chainAhead, rec.mirrorAhead, rec.unknown], [[], [], 0], j(rec));
  assert.ok(rec.matched >= 1);
});

test("M01 重放：把 Indexer 進度退回再掃一次，事件被略過，used 與帳本不變（冪等）", async () => {
  const before = await mirrorRow();
  const acct = await env.account("user");
  const stateId = env.indexerStatus.stateId();
  const st = await env.prisma.indexerState.findUnique({ where: { id: stateId } });
  await env.prisma.indexerState.update({ where: { id: stateId }, data: { scannedBlock: st.startBlock - 1n } });
  await env.sync();
  const after = await mirrorRow();
  assert.equal(after.used.toFixed(0), before.used.toFixed(0));
  assert.equal(after.registerTxHash, before.registerTxHash);
  assert.deepEqual(await env.account("user"), acct);
  assert.equal(await env.prisma.processedEvent.count({ where: { chainId: env.config.chain.chainId, status: "DEAD" } }), 0);
});

test("M01 沒有 Gateway 憑證的鏈上委託結算也計入 used（只由 DelegatedSettlementApplied.spentAfter 決定）", async () => {
  const user = env.address("user");
  const provider = env.address("provider");
  const macaroonId = ethers.hexlify(ethers.randomBytes(32));
  const expiresAt = BigInt((await chainNow()) + 600);
  const auth = { user, provider, macaroonId, maxCap: 2_000000n, chainId: BigInt(env.config.chain.chainId), expiresAt, nonce: 1n };
  const domain = env.eip712.domain();
  const userSig = await delegate.signTypedData(domain, env.eip712.LOCK_AUTHORIZATION_TYPES, auth);
  const att = new ethers.Wallet(env.keys[env.ROLE.attestationSigner]);
  const lockAttestation = await att.signTypedData(domain, env.eip712.LOCK_AUTHORIZATION_TYPES, auth);
  const rep = await env.signReport("provider", macaroonId, 1_000000n);
  const settlementAttestation = await att.signTypedData(domain, env.eip712.SETTLEMENT_ATTESTATION_TYPES, { macaroonId, actualAmount: 1_000000n });
  const item = env.eip712.toSettlementItem({
    authorization: auth,
    userSignature: userSig,
    lockAttestation,
    report: rep.report,
    providerSignature: rep.sig,
    settlementAttestation,
  });
  const rc = await env.send(env.contracts(env.wallets.sender).vault.postSettlement([item]));
  assert.equal(rc.logs.filter((l) => l.address === env.manifest.contracts.vault).length >= 2, true);
  assert.equal(await chainSpent(), 6_000000n);
  await env.sync();
  assert.equal(await env.prisma.macaroonTicket.count({ where: { macaroonIdHash: macaroonId } }), 0, "Gateway has no ticket for it");
  assert.equal(BigInt((await mirrorRow()).used.toFixed(0)), 6_000000n, "counted through spentAfter although no ticket exists");
  await env.assertReconciled(assert);
});

test("M01 預檢歸類：額度不足的委託憑證記 15（MANDATE_TOTAL_EXCEEDED）、告警、之後不再送；到期以 D22 沖銷並標明原因", async () => {
  // used = 6：C 用 5 → 11；D 要 3 → 14 > 12
  const c = await delegatedTicket(5_000000n, 5_000000n);
  assert.equal((await env.workers.settlement.runOnce()).sent, 1);
  await env.sync();
  assert.equal(await chainSpent(), 11_000000n);

  const d = await delegatedTicket(3_000000n, 3_000000n);
  const txCount = await env.prisma.settlementTx.count();
  const out = await env.workers.settlement.runOnce();
  assert.equal(out.sent, 0, j(out));
  assert.equal(out.heldBack, 1);
  let row = await env.ticket(d.uuid);
  assert.equal(row.lastRejectReason, 15, "classified, not recorded as 0");
  assert.equal(row.onChainStatus, "QUEUED");
  assert.equal(await env.prisma.settlementTx.count(), txCount, "no transaction was built for it");

  // 永久原因：之後的輪次不再選到它（也就不再模擬、不再告警）
  const candidates = await env.workers.settlement.selectCandidates(env.prisma, { limit: 50, exclude: [], urgentOnly: false });
  assert.ok(!candidates.some((r) => r.macaroonId === d.uuid), "excluded from batches");
  assert.equal((await env.workers.settlement.runOnce()).sent, 0);

  // 到期：D22 沖銷，使用者取回，稽核紀錄標明原因
  await env.warp(5 * 3600 + 700);
  await env.sync();
  const exp = await env.workers.expiry.runOnce();
  assert.ok(exp.voided >= 1, j(exp));
  row = await env.ticket(d.uuid);
  assert.equal(row.status, "VOID");
  const audit = await env.prisma.auditLog.findFirst({ where: { action: "SETTLEMENT_VOIDED", targetId: d.uuid } });
  assert.equal(audit.details.rejectReason, "MANDATE_TOTAL_EXCEEDED");
  assert.equal(audit.details.mandateHash, hash);
  assert.equal((await env.ticket(c.uuid)).onChainStatus, "POSTED");
  await env.assertReconciled(assert);
  assert.equal(BigInt((await mirrorRow()).used.toFixed(0)), 11_000000n, "a voided credential never counts toward used");
});

test("M01 零回報釋放：回報 0 的委託憑證在 settleDeadline 前不釋放；過了 finality 區塊時間而且鏈上查無紀錄才寫入 mandateReleasedAt", async () => {
  const z = await delegatedTicket(3_000000n, 0n);
  let row = await env.ticket(z.uuid);
  assert.equal(row.status, "SETTLED");
  assert.equal(row.onChainStatus, "NONE");
  assert.equal(row.mandateReleasedAt, null);

  let exp = await env.workers.expiry.runOnce();
  assert.equal(exp.mandateReleased, 0, "before settleDeadline the quota stays held");
  assert.equal((await env.ticket(z.uuid)).mandateReleasedAt, null);

  await env.warp(5 * 3600 + 700);
  await env.sync();
  exp = await env.workers.expiry.runOnce();
  assert.equal(exp.mandateReleased, 1, j(exp));
  row = await env.ticket(z.uuid);
  assert.ok(row.mandateReleasedAt instanceof Date);
  assert.equal(row.status, "SETTLED", "the ticket is untouched; only the quota hold is released");
  exp = await env.workers.expiry.runOnce();
  assert.equal(exp.mandateReleased, 0, "released once");
  assert.equal(await env.prisma.auditLog.count({ where: { action: "MANDATE_QUOTA_RELEASED", targetId: z.uuid } }), 1);
});

test("M01 撤銷：鏡像寫入第一次撤銷時間；尚未登記就撤銷的雜湊建立「未登記」列", async () => {
  const w = env.contracts(env.wallets.user).vault;
  const rc = await env.send(w.revokeMandate(mandate));
  await env.sync();
  const onChain = await env.read.vault.getMandateRevokedAt(hash);
  assert.ok(onChain > 0n);
  const row = await mirrorRow();
  assert.equal(row.revokedAt, onChain);
  assert.equal(row.revokeTxHash, rc.hash);
  assert.equal(row.revokeBlock, BigInt(rc.blockNumber));
  assert.equal(row.registered, true, "a registered mandate stays registered after revocation");

  // 重複撤銷：合約不再發事件，鏡像維持第一次
  await env.send(w.revokeMandate(mandate));
  await env.sync();
  assert.equal((await mirrorRow()).revokedAt, onChain);

  // 尚未登記就撤銷：只有雜湊、擁有者與撤銷時間
  const m2 = { ...mandate, delegate: ethers.Wallet.createRandom().address, salt: ethers.hexlify(ethers.randomBytes(32)) };
  const h2 = env.eip712.mandateHash(m2).toLowerCase();
  await env.send(w.revokeMandate(m2));
  await env.sync();
  const u = await env.prisma.spendingMandate.findUnique({ where: { mandateHash: h2 } });
  assert.ok(u);
  assert.equal(u.registered, false);
  assert.equal(u.ownerAddress, env.address("user"));
  assert.equal(u.revokedAt, await env.read.vault.getMandateRevokedAt(h2));
  assert.equal(u.delegateAddress, null);
  assert.equal(u.maxPerLock, null);
  // 已撤銷的委託不能再登記（合約規則）；鏡像不受影響
  const td = env.eip712.buildSpendingMandateTypedData(m2);
  const s1 = await env.rawWallet("user").signTypedData(td.domain, td.types, td.message);
  await assert.rejects(() => env.send(env.contracts(env.wallets.other).vault.registerMandate(m2, s1, s1)));
});

test("M01 撤銷後的預檢歸類：憑證到期超出撤銷界線的記 14（MANDATE_REVOKED_BOUND），永久、排除出批次", async () => {
  await env.warp(2 * 3600); // 撤銷界線 = revokedAt + 3600 + 600；新憑證的 expiresAt 約為現在 + 600
  const g = await delegatedTicket(1_000000n, 1_000000n);
  const out = await env.workers.settlement.runOnce();
  assert.equal(out.sent, 0, j(out));
  const row = await env.ticket(g.uuid);
  assert.equal(row.lastRejectReason, 14);
  assert.equal(row.onChainStatus, "QUEUED");
  const candidates = await env.workers.settlement.selectCandidates(env.prisma, { limit: 50, exclude: [], urgentOnly: false });
  assert.ok(!candidates.some((r) => r.macaroonId === g.uuid));
});

test("M01 對帳：鏡像落後鏈時以鏈上值為準、暫停簽發、為擁有者開 MANDATE_LEDGER_BEHIND；相符後清除暫停，hold 等未知憑證的期限過去才解除", async () => {
  await env.sync();
  const actual = await chainSpent();
  // 模擬鏡像漏掉事件（例如還原了舊備份）：直接把 used 改小
  await env.prisma.$executeRawUnsafe(`UPDATE "SpendingMandate" SET "used" = 1000000 WHERE "mandateHash" = $1`, hash);
  let r = await reconciler.runOnce();
  assert.equal(r.skipped, null, j(r));
  assert.equal(r.chainAhead.length, 1, j(r));
  let row = await mirrorRow();
  assert.equal(BigInt(row.used.toFixed(0)), actual, "raised to the chain value");
  assert.equal(row.pausedReason, reconciler.PAUSE.CHAIN_AHEAD);
  let hold = await env.prisma.reconciliationHold.findFirst({ where: { account: env.address("user"), kind: "MANDATE_LEDGER_BEHIND", clearedAt: null } });
  assert.ok(hold, "hold opened for the owner");

  // 下一輪相符：只清除本 worker 設的暫停；hold 還在（未知憑證的結算期限未過）
  r = await reconciler.runOnce();
  assert.equal(r.matched, 1, j(r));
  row = await mirrorRow();
  assert.equal(row.pausedReason, null);
  hold = await env.prisma.reconciliationHold.findUnique({ where: { id: hold.id } });
  assert.equal(hold.clearedAt, null);

  // 鏡像大於鏈上：暫停並告警，不調低（還在結算期間內的委託才會對帳）
  await env.prisma.$executeRawUnsafe(`UPDATE "SpendingMandate" SET "used" = $2::numeric WHERE "mandateHash" = $1`, hash, (actual + 1_000000n).toString());
  r = await reconciler.runOnce();
  assert.equal(r.mirrorAhead.length, 1, j(r));
  row = await mirrorRow();
  assert.equal(BigInt(row.used.toFixed(0)), actual + 1_000000n, "never lowered automatically");
  assert.equal(row.pausedReason, reconciler.PAUSE.MIRROR_AHEAD);
  assert.equal(await env.prisma.reconciliationHold.count({ where: { kind: "MANDATE_LEDGER_BEHIND", clearedAt: null } }), 1, "mirror ahead does not open a hold (only the chain-ahead one is still open)");
  // 人工查明後把鏡像改回：下一輪相符，清除本 worker 設的暫停
  await env.prisma.$executeRawUnsafe(`UPDATE "SpendingMandate" SET "used" = $2::numeric WHERE "mandateHash" = $1`, hash, actual.toString());
  r = await reconciler.runOnce();
  assert.equal(r.matched, 1, j(r));
  assert.equal((await mirrorRow()).pausedReason, null);

  // MAX_MACAROON_TTL + 4 小時之後才解除
  await env.warp(5 * 3600 + 10);
  await env.sync();
  r = await reconciler.runOnce();
  assert.equal(r.holds.cleared, 1, j(r));
  hold = await env.prisma.reconciliationHold.findUnique({ where: { id: hold.id } });
  assert.ok(hold.clearedAt instanceof Date);

});
