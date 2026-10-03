// E3：重複 UUID、並行請求、多 worker 行程、Outbox 重放、進程中斷
// 不破壞他人的圈存、不重複記帳，且可恢復。

"use strict";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("child_process");
const crypto = require("crypto");
const path = require("path");
const { ethers } = require("ethers");
const { setup, teardown, waitFor, stopProc, j, BACKEND } = require("./harness");

let env;
before(async () => {
  env = await setup();
  await env.registerProvider("provider", 1000_000000n);
  await env.mintAndDeposit("user", 50_000000n);
  await env.mintAndDeposit("user2", 5_000000n);
  await env.sync();
});
after(async () => teardown(env));

async function x402Payload(userName, providerName, maxCap, macaroonId) {
  const auth = {
    user: env.address(userName),
    provider: env.address(providerName),
    macaroonId: macaroonId || ethers.hexlify(crypto.randomBytes(32)),
    maxCap: String(maxCap),
    chainId: String(env.config.chain.chainId),
    expiresAt: String(env.clock.nowSec() + 600),
    nonce: "1",
  };
  const signature = await env.rawWallet(userName).signTypedData(env.eip712.domain(), env.eip712.LOCK_AUTHORIZATION_TYPES, auth);
  return {
    paymentPayload: { x402Version: 2, payload: { authorization: auth, signature } },
    paymentRequirements: {
      scheme: "batch-settlement",
      network: "eip155:" + env.config.chain.chainId,
      payTo: auth.provider,
      asset: env.manifest.contracts.usdc,
      amount: String(maxCap),
    },
  };
}

test("E3 重複憑證 ID：他人無法覆寫既有圈存；本人重送回傳同一結果", async () => {
  const mine = await env.issue("user", "provider", 1_000000n);
  assert.equal(mine.res.status, 200, j(mine.res.body));
  const hash = mine.res.body.macaroonIdHash;

  // 攻擊者以受害者的 macaroonId 簽自己的授權（舊版會覆寫受害者的 Redis 圈存紀錄）
  const evil = { ...mine.auth, user: env.address("user2") };
  const evilSig = await env.rawWallet("user2").signTypedData(env.eip712.domain(), env.eip712.LOCK_AUTHORIZATION_TYPES, evil);
  const r1 = await env.api("POST", "/auth/macaroon", { lockAuthorization: evil, userSignature: evilSig });
  assert.equal(r1.status, 409, j(r1.body));
  assert.equal(r1.body.code, 40906);

  const x = await x402Payload("user2", "provider", 1_000000n, hash);
  const r2 = await env.api("POST", "/x402/settle", x);
  assert.equal(r2.body.success, false);
  assert.equal(r2.body.errorReason, "duplicate_commitment");

  // 受害者的憑證與圈存完全不受影響
  const t = await env.ticket(mine.res.body.macaroonId);
  assert.equal(t.status, "LOCKED");
  assert.equal(t.userAddress, env.address("user"));
  assert.equal(t.maxCapAmount, 1_000000n);
  assert.equal((await env.account("user")).locked, 1_000000n);
  assert.equal((await env.account("user2")).locked, 0n);

  // 本人重送同一請求：同一結果，不重複圈存
  const replay = await env.api("POST", "/auth/macaroon", { lockAuthorization: mine.auth, userSignature: mine.sig });
  assert.equal(replay.status, 200);
  assert.equal(replay.body.replay, true);
  assert.equal(replay.body.gatewayAttestation, mine.res.body.gatewayAttestation);
  assert.equal((await env.account("user")).locked, 1_000000n);

  // 64-byte（EIP-2098）簽名的重送也視為同一請求
  const compact = ethers.Signature.from(mine.sig).compactSerialized;
  const replay2 = await env.api("POST", "/auth/macaroon", { lockAuthorization: mine.auth, userSignature: compact });
  assert.equal(replay2.status, 200);
  assert.equal(replay2.body.replay, true);

  // 參數與 prepare 不符（竄改金額）：拒絕
  const prep = await env.api("POST", "/auth/macaroon/prepare", {
    userAddress: env.address("user"),
    providerAddress: env.address("provider"),
    maxCapAmount: "1000000",
  });
  const tampered = { ...prep.body.lockAuthorization, maxCap: "2000000" };
  const tSig = await env.rawWallet("user").signTypedData(env.eip712.domain(), env.eip712.LOCK_AUTHORIZATION_TYPES, tampered);
  const r3 = await env.api("POST", "/auth/macaroon", { lockAuthorization: tampered, userSignature: tSig });
  assert.equal(r3.status, 400);
  assert.equal(r3.body.code, 40019);
});

test("E3 並行 x402 settle 同一 ID：只圈存一次", async () => {
  const before = await env.account("user");
  const x = await x402Payload("user", "provider", 2_000000n);
  const results = await Promise.all(Array.from({ length: 6 }, () => env.api("POST", "/x402/settle", x)));
  const ok = results.filter((r) => r.body.success);
  assert.ok(ok.length >= 1, j(results.map((r) => r.body)));
  // 成功者都指向同一個承諾（後到者為冪等重送）
  assert.equal(new Set(ok.map((r) => r.body.extensions.commitmentId)).size, 1);
  const after = await env.account("user");
  assert.equal(after.locked - before.locked, 2_000000n);
  assert.equal(before.available - after.available, 2_000000n);
  const count = await env.prisma.macaroonTicket.count({ where: { macaroonIdHash: x.paymentPayload.payload.authorization.macaroonId } });
  assert.equal(count, 1);
});

test("E3 並行簽發超過餘額：總圈存不超過可用餘額，餘額不為負", async () => {
  // user2 有 5 USDC；同時簽發 12 張 1 USDC
  const results = await Promise.all(Array.from({ length: 12 }, () => env.issue("user2", "provider", 1_000000n)));
  const ok = results.filter((r) => r.res.status === 200);
  const insufficient = results.filter((r) => r.res.status === 402);
  assert.equal(ok.length, 5, j(results.map((r) => r.res.status)));
  assert.equal(insufficient.length, 7);
  const acct = await env.account("user2");
  assert.equal(acct.available, 0n);
  assert.equal(acct.locked, 5_000000n);
});

test("E3 並行回報：相同金額只結算一次；不同金額只接受一個並保存衝突證據", async () => {
  const t = await env.issue("user", "provider", 3_000000n);
  const { macaroonId, macaroonIdHash } = t.res.body;
  const before = await env.account("provider");

  const same = await env.signReport("provider", macaroonIdHash, 1_000000n);
  const body = { macaroonId, actualAmount: "1000000", reportedAt: same.reportedAt, providerSignature: same.sig };
  const rs = await Promise.all(Array.from({ length: 8 }, () => env.api("POST", "/provider/report", body)));
  assert.ok(rs.every((r) => r.status === 200), j(rs.map((r) => r.body)));
  assert.equal(rs.filter((r) => r.body.replay === false).length, 1);

  const after = await env.account("provider");
  assert.equal(after.earnedUnposted - before.earnedUnposted, 1_000000n);
  assert.equal(await env.prisma.ledgerOp.count({ where: { opKey: "settle:" + macaroonId } }), 1);

  // 另一張憑證：同時送出 4 個不同金額
  const u = await env.issue("user", "provider", 3_000000n);
  const amounts = [500000n, 600000n, 700000n, 800000n];
  const signed = await Promise.all(amounts.map((a) => env.signReport("provider", u.res.body.macaroonIdHash, a)));
  const rs2 = await Promise.all(
    signed.map((s, i) =>
      env.api("POST", "/provider/report", {
        macaroonId: u.res.body.macaroonId,
        actualAmount: String(amounts[i]),
        reportedAt: s.reportedAt,
        providerSignature: s.sig,
      })
    )
  );
  assert.equal(rs2.filter((r) => r.status === 200).length, 1, j(rs2.map((r) => r.body)));
  assert.equal(rs2.filter((r) => r.status === 409 && r.body.code === 40907).length, 3);
  const evid = await env.prisma.usageReportEvidence.findMany({ where: { macaroonId: u.res.body.macaroonId } });
  assert.equal(evid.length, 4, "every validly signed report is preserved");
  assert.equal(evid.filter((e) => e.accepted).length, 1);
  const accepted = BigInt(rs2.find((r) => r.status === 200).body.settledAmount);
  assert.equal((await env.ticket(u.res.body.macaroonId)).actualAmount, accepted);
});

test("E3 簽發途中失敗（附署金鑰故障）：整筆回滾，沒有殘留圈存", async () => {
  const signer = require("../../src/signer");
  const before = await env.account("user");
  const orig = signer.signLockAttestation;
  signer.signLockAttestation = async () => {
    throw new Error("injected: attestation signer unavailable");
  };
  let res;
  try {
    res = await env.issue("user", "provider", 1_000000n);
  } finally {
    signer.signLockAttestation = orig;
  }
  assert.equal(res.res.status, 500);
  const after = await env.account("user");
  assert.equal(after.available, before.available);
  assert.equal(after.locked, before.locked);
  const t = await env.ticket(res.uuid);
  assert.equal(t.status, "PREPARED");
  assert.equal(t.gatewayAttestation, null);
  assert.equal(await env.prisma.ledgerOp.count({ where: { opKey: "lock:" + res.uuid } }), 0);

  // 恢復後同一份簽名可成功簽發一次
  const retry = await env.api("POST", "/auth/macaroon", { lockAuthorization: res.auth, userSignature: res.sig });
  assert.equal(retry.status, 200, j(retry.body));
  assert.equal((await env.account("user")).locked - before.locked, 1_000000n);
});

test("E3 Outbox 重放與並行 worker：Redis 投影不倒退、不重複", async () => {
  await env.workers.outbox.drain();
  const user = env.address("user");
  const pg = await env.account("user");
  const snap1 = await env.redis.projection.readSnapshot(user);
  assert.equal(snap1.available, pg.available);
  assert.equal(snap1.version, pg.version);

  // 把全部事件標回未處理後，由兩個 worker 同時消費
  const total = await env.prisma.outboxEvent.count();
  await env.prisma.outboxEvent.updateMany({ data: { processed: false, processedAt: null, lockedBy: null, lockedUntil: null } });
  const [a, b] = await Promise.all([
    env.workers.outbox.runOnce({ workerId: "w-a", limit: 1000 }),
    env.workers.outbox.runOnce({ workerId: "w-b", limit: 1000 }),
  ]);
  assert.equal(a.claimed + b.claimed, total, "each event is claimed by exactly one worker");
  assert.equal(await env.prisma.outboxEvent.count({ where: { processed: false } }), 0);
  const snap2 = await env.redis.projection.readSnapshot(user);
  assert.deepEqual(snap2, snap1);

  // 舊版本的快照不會覆寫新資料
  const stale = { ...pg, available: 999n, version: pg.version - 1n };
  assert.equal(await env.redis.projection.writeSnapshot(stale), false);
  assert.equal((await env.redis.projection.readSnapshot(user)).available, pg.available);

  // 行程當掉後留下的租約到期即可被接手
  await env.prisma.outboxEvent.updateMany({
    data: { processed: false, lockedBy: "dead-worker", lockedUntil: new Date(Date.now() - 1000) },
  });
  const c = await env.workers.outbox.runOnce({ workerId: "w-c", limit: 1000 });
  assert.equal(c.claimed, total);
  // 未到期的租約不會被搶走
  await env.prisma.outboxEvent.updateMany({
    data: { processed: false, lockedBy: "live-worker", lockedUntil: new Date(Date.now() + 60000) },
  });
  const d = await env.workers.outbox.runOnce({ workerId: "w-d", limit: 1000 });
  assert.equal(d.claimed, 0);
  await env.prisma.outboxEvent.updateMany({ data: { processed: true, lockedBy: null, lockedUntil: null } });
});

test("E3 兩個獨立的 worker 行程同時執行到期與投影：每張憑證只釋放一次", async () => {
  const N = 20;
  const before = await env.account("user");
  const ids = [];
  for (let i = 0; i < N; i++) {
    const t = await env.issue("user", "provider", 100000n, 60);
    assert.equal(t.res.status, 200, j(t.res.body));
    ids.push(t.res.body.macaroonId);
  }
  assert.equal((await env.account("user")).locked - before.locked, BigInt(N) * 100000n);

  await env.warp(60 + 4 * 3600 + 60);
  await env.mine(2);

  const childEnv = { ...process.env, WORKERS: "outbox,expiry", OUTBOX_POLL_MS: "50", EXPIRY_CRON_MS: "150" };
  const procs = [0, 1].map(() =>
    spawn(process.execPath, [path.join(BACKEND, "src", "workers", "index.js")], { env: childEnv, stdio: ["ignore", "pipe", "pipe"] })
  );
  const errs = [];
  for (const p of procs) p.stderr.on("data", (d) => errs.push(String(d)));
  try {
    await waitFor(
      async () => (await env.prisma.macaroonTicket.count({ where: { macaroonId: { in: ids }, status: "EXPIRED" } })) === N,
      { timeoutMs: 60000, what: "tickets to expire: " + errs.join("").slice(0, 500) }
    );
    await waitFor(async () => (await env.prisma.outboxEvent.count({ where: { processed: false } })) === 0, {
      timeoutMs: 30000,
      what: "outbox to drain",
    });
  } finally {
    await Promise.all(procs.map(stopProc));
  }

  assert.equal(await env.prisma.ledgerOp.count({ where: { kind: "expire", refId: { in: ids } } }), N);
  const after = await env.account("user");
  assert.equal(after.locked, before.locked);
  assert.equal(after.available, before.available);
  const snap = await env.redis.projection.readSnapshot(env.address("user"));
  assert.equal(snap.available, after.available);
  assert.equal(snap.version, after.version);
  await env.assertReconciled(assert);
});
