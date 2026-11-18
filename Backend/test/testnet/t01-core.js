#!/usr/bin/env node
// test/testnet/t01-core.js
// Base Sepolia 核心驗收（當下可驗的批次）。會送出真實的測試網交易；約需 30～40 分鐘
// （每次等帳本反映鏈上事件，約等 safe 區塊落後 head 的 8 分鐘）。
//
// 涵蓋：
//   E1  註冊 → 入金 → 簽發 → 供應商離線驗證憑證 → 回報 → 上鏈 → 查詢 → 出金
//   E2  0 元回報不上鏈
//   E3  重複簽發為冪等、並行簽發不超過餘額
//   E4  結算交易已被節點接受但回應遺失：保持在途，之後以收據結案，只扣款一次
//   E6  毒化事件成為死信、缺口可見、修復後重放只入帳一次
//   E7  Redis 清空後由 PostgreSQL 重建
//   E8  safe 區塊不可用時 Indexer 停在原地並回報 degraded
// 每一步的交易雜湊、區塊與 gas 寫入 test/testnet/evidence/t01-core.json。
//
//   node test/testnet/t01-core.js [--reset-db]
//
// 可重跑：供應商已註冊、使用者 Vault 餘額已足夠時不再重複註冊與入金。
// 上一輪中途失敗（留下 E6 的毒化紀錄）時加 --reset-db：重建測試網專用資料庫，帳本由鏈上事件重新掃出。

"use strict";

const assert = require("node:assert/strict");
const { setup, teardown, log, saveEvidence, j } = require("./env");
const { shortMessage, redactUrls } = require("../../sdk/common/redact");

const USDC = (n) => BigInt(Math.round(n * 1e6));

async function main() {
  const env = await setup({ resetDatabase: process.argv.includes("--reset-db") });
  const ev = { chainId: 84532, contracts: env.manifest.contracts, steps: [] };
  const step = (name, data = {}) => {
    ev.steps.push({ name, at: new Date().toISOString(), ...data });
    log(name, data);
  };
  const rc = (r) => ({ tx: r.hash, block: r.blockNumber, gasUsed: r.gasUsed.toString() });

  try {
    const user = env.address("user");
    const user2 = env.address("user2");
    const provider = env.address("provider");
    const admin = { "X-Admin-Api-Key": env.adminKey };

    // 先把 Indexer 追到目前的 safe（自部署區塊起）
    await env.pump();
    const meta0 = await env.api("GET", "/meta");
    assert.equal(meta0.status, 200);
    assert.equal(meta0.body.chainId, 84532);
    assert.equal(meta0.body.deployment.contracts.usdc, env.manifest.contracts.usdc);
    step("meta", { indexer: meta0.body.indexer.status, safeBlock: meta0.body.indexer.safeBlock, headBlock: meta0.body.indexer.headBlock });

    // ── 1. 註冊與入金（已做過則略過，腳本可重跑）──
    const reg = await env.read.registry.isRegistered(provider);
    if (!reg) step("registerProvider", rc(await env.registerProvider("provider", USDC(10), "https://api.testnet-provider.example/v1")));
    const before = { user: await env.chainBalance("user"), user2: await env.chainBalance("user2") };
    const topUp = before.user < USDC(20) ? USDC(20) - before.user : 0n;
    if (topUp > 0n) step("deposit user " + Number(topUp) / 1e6 + " USDC", rc(await env.deposit("user", topUp)));
    // user2 的入金會被故意弄成死信（E6）：先放入與它衝突的交易紀錄
    const d2 = await env.deposit("user2", USDC(2));
    const vaultAddr = env.manifest.contracts.vault.toLowerCase();
    const d2log = d2.logs.find((l) => l.address.toLowerCase() === vaultAddr);
    const poison = await env.prisma.onChainTransaction.create({
      data: { txHash: d2.hash, chainId: 84532, type: "DEPOSIT", status: "SUCCESS", logIndex: d2log.index },
    });
    step("deposit user2 2 USDC (poisoned for E6)", rc(d2));

    log("waiting for deposits to reach a safe block (about 8 minutes)");
    await env.sync(d2.blockNumber);

    // ── E8：safe 不可用時不前進、不降級（供應商與餘額都已入帳，被擋下的原因只會是 Indexer）──
    const stateBefore = await env.prisma.indexerState.findFirst();
    env.faults.rules.push({ method: "eth_getBlockByNumber", match: (p) => p[0] === "safe", mode: "null" });
    try {
      const r = await env.indexer.tick();
      assert.ok(r.error && /safe/.test(r.error), "tick reports the finality error");
      const st = await env.prisma.indexerState.findFirst();
      assert.equal(st.scannedBlock, stateBefore.scannedBlock);
      const m = await env.api("GET", "/meta");
      assert.equal(m.body.indexer.status, "degraded");
      const blocked = await env.issue("user", "provider", USDC(1));
      assert.equal(blocked.prep.status === 200 ? blocked.res.status : blocked.prep.status, 503, "issuance stops while the indexer is failing");
      step("E8 safe unavailable -> degraded, no fallback to latest", { reason: m.body.indexer.reason });
    } finally {
      env.faults.rules.length = 0;
    }
    await env.pump(); // 清除上一輪的錯誤狀態

    // ── E1 入金已入帳；E6 毒化事件成為死信 ──
    const a1 = await env.account("user");
    assert.equal(a1.available + a1.locked + a1.spentUnposted + a1.withdrawPending, await env.chainBalance("user"));
    assert.equal(await env.chainBalance("user"), before.user + topUp);
    const list = await env.api("GET", "/providers");
    assert.ok(list.body.data.some((p) => p.address === provider));

    const dead = await env.prisma.processedEvent.findMany({ where: { status: "DEAD" } });
    assert.equal(dead.length, 1, "the poisoned deposit is dead-lettered");
    const m6 = await env.api("GET", "/meta");
    assert.equal(m6.body.indexer.status, "degraded");
    assert.equal(m6.body.indexer.gaps.count, 1);
    assert.ok(m6.body.indexer.scannedBlock > m6.body.indexer.appliedBlock);
    const u2Before = await env.account("user2");
    const blocked2 = await env.issue("user2", "provider", USDC(1));
    assert.equal(blocked2.res.status, 503, "the affected account is blocked");
    const unaffected = await env.api("GET", "/user/" + user + "/balance");
    assert.equal(unaffected.status, 200);
    await env.prisma.onChainTransaction.delete({ where: { id: poison.id } });
    const retry = await env.api("POST", "/admin/dead-letters/" + dead[0].id + "/retry", {}, admin);
    assert.equal(retry.body.ok, true, j(retry.body));
    const again = await env.api("POST", "/admin/dead-letters/" + dead[0].id + "/retry", {}, admin);
    assert.equal(again.body.ok, false);
    const u2After = await env.account("user2");
    assert.equal(u2After.available - u2Before.available, USDC(2), "credited exactly once after replay");
    await env.pump();
    step("E6 dead letter visible, replayed once", { deadLetterId: String(dead[0].id), gapBlock: m6.body.indexer.gaps.lowestBlock });

    // ── E7：Redis 清空後重建 ──
    await env.workers.outbox.drain();
    const pgUser = await env.account("user");
    const { rebuild, verify } = require("../../scripts/rebuild-redis");
    await env.redis.projection.clearAll();
    assert.equal(await env.redis.projection.readSnapshot(user), null);
    const balNoCache = await env.api("GET", "/user/" + user + "/balance");
    assert.equal(balNoCache.body.availableBalance, pgUser.available.toString());
    const rb = await rebuild();
    const vr = await verify();
    assert.deepEqual(vr.mismatches, []);
    step("E7 redis cleared and rebuilt from PostgreSQL", rb);

    // ── E1／E3：簽發、離線驗證、冪等與並行 ──
    await env.pump(); // 簽發前 Indexer 必須是活的（INDEXER_STALE_MS）
    const t1 = await env.issue("user", "provider", USDC(2));
    assert.equal(t1.res.status, 200, j(t1.res.body));
    const replay = await env.api("POST", "/auth/macaroon", { lockAuthorization: t1.auth, userSignature: t1.sig });
    assert.equal(replay.body.replay, true);
    const { verifyPaymentPayload } = require("../../src/core/credential");
    const supported = await env.api("GET", "/x402/supported");
    const verified = verifyPaymentPayload(t1.res.body.paymentPayload, {
      provider,
      chainId: 84532,
      vault: env.manifest.contracts.vault,
      attestationSigners: supported.body.signers["eip155:84532"],
      minCap: USDC(1),
    });
    assert.equal(verified.ok, true, j(verified));
    assert.equal(await env.read.vault.isValidAttestationSigner(verified.attester), true);

    // user2：同時簽發比餘額多 3 張的 1 USDC 憑證，成功數恰為餘額可支應的張數
    const affordable = Number((await env.account("user2")).available / USDC(1));
    const many = await Promise.all(Array.from({ length: affordable + 3 }, () => env.issue("user2", "provider", USDC(1))));
    assert.equal(many.filter((r) => r.res.status === 200).length, affordable, j(many.map((r) => r.res.status)));
    assert.ok((await env.account("user2")).available < USDC(1));
    step("E1/E3 issue, replay idempotent, offline credential verification, concurrent issuance bounded", { macaroonId: t1.res.body.macaroonId });

    // ── E1／E2：回報 ──
    const rep = await env.report("provider", t1.res.body.macaroonId, t1.res.body.macaroonIdHash, USDC(1.5));
    assert.equal(rep.status, 200, j(rep.body));
    assert.ok(rep.body.evidence.settlementAttestation);
    const t0 = await env.issue("user", "provider", USDC(1));
    const zero = await env.report("provider", t0.res.body.macaroonId, t0.res.body.macaroonIdHash, 0n);
    assert.equal(zero.body.onChainStatus, "NONE");
    // user2 的每張各回報 0.4
    const u2Tickets = many.filter((r) => r.res.status === 200);
    for (const t of u2Tickets) {
      const r = await env.report("provider", t.res.body.macaroonId, t.res.body.macaroonIdHash, USDC(0.4));
      assert.equal(r.status, 200, j(r.body));
    }
    const early = await env.requestWithdraw("provider", "provider", USDC(1));
    assert.equal(early.status, 402, "unposted earnings are not withdrawable");
    step("E1/E2 usage reported (1.5 + " + u2Tickets.length + " x 0.4), zero-amount report released without posting");

    // ── E4：廣播回應遺失 → 保持在途 → 以收據結案 ──
    const provChainBefore = await env.chainBalance("provider");
    const stxCountBefore = await env.prisma.settlementTx.count();
    const items = 1 + u2Tickets.length;
    const total = USDC(1.5) + USDC(0.4) * BigInt(u2Tickets.length);
    env.faults.rules.push({ method: "eth_sendRawTransaction", mode: "forward-then-drop", times: 1 });
    const run1 = await env.workers.settlement.runOnce({ waitMs: 0 });
    env.faults.rules.length = 0;
    assert.equal(run1.inFlight, 1, j(run1));
    const stx = await env.prisma.settlementTx.findFirst({ orderBy: { createdAt: "desc" } });
    assert.equal(stx.status, "SENDING");
    const mid = await env.account("user");
    assert.ok(mid.spentUnposted >= USDC(1.5), "ledger untouched while the outcome is unknown");
    const receipt = await env.provider.waitForTransaction(stx.txHash, 1, 120000);
    assert.ok(receipt && receipt.status === 1, "the node did accept and mine the tx");
    const run2 = await env.workers.settlement.runOnce();
    const stx2 = await env.prisma.settlementTx.findUnique({ where: { id: stx.id } });
    assert.equal(stx2.status, "MINED");
    assert.equal(stx2.appliedCount, items);
    assert.equal(run2.sent, 0, "nothing is re-sent");
    assert.equal(await env.prisma.settlementTx.count(), stxCountBefore + 1);
    assert.equal((await env.chainBalance("provider")) - provChainBefore, total);
    step("E4 broadcast response lost -> kept in flight -> resolved by receipt, charged once", {
      tx: stx.txHash,
      block: receipt.blockNumber,
      items,
      gasUsed: receipt.gasUsed.toString(),
      gasPerItem: (receipt.gasUsed / BigInt(items)).toString(),
    });

    log("waiting for the settlement to reach a safe block (about 8 minutes)");
    await env.sync(receipt.blockNumber);

    const tk = await env.ticket(t1.res.body.macaroonId);
    assert.equal(tk.onChainStatus, "POSTED");
    assert.equal(tk.onChainAmount, USDC(1.5));
    assert.equal((await env.ticket(t0.res.body.macaroonId)).onChainStatus, "NONE");
    const pa = await env.account("provider");
    assert.equal(pa.earnedUnposted, 0n);
    assert.ok(pa.available >= total);
    const ua = await env.account("user");
    assert.equal(ua.spentUnposted, 0n);
    const recon1 = await env.assertReconciled(assert);
    step("E1 settlement indexed; ledger equals chain", { reconciledAtBlock: recon1.block, accounts: recon1.accounts });

    // ── E1：出金 ──
    await env.pump();
    const pw = await env.requestWithdraw("provider", "provider", USDC(2));
    assert.equal(pw.status, 200, j(pw.body));
    const usdcBefore = await env.walletBalance("provider");
    const w1 = await env.executeWithdraw("provider", pw.body);
    assert.equal((await env.walletBalance("provider")) - usdcBefore, USDC(2));
    const uw = await env.requestWithdraw("user", "user", USDC(3));
    assert.equal(uw.status, 200, j(uw.body));
    const w2 = await env.executeWithdraw("user", uw.body);
    step("withdrawals executed on-chain", { provider: rc(w1), user: rc(w2) });

    log("waiting for the withdrawals to reach a safe block (about 8 minutes)");
    await env.sync(w2.blockNumber);
    const ws = await env.prisma.withdrawal.findMany({ orderBy: { createdAt: "asc" } });
    assert.deepEqual(ws.slice(-2).map((w) => w.status), ["USED", "USED"]);
    assert.equal((await env.account("provider")).withdrawPending, 0n);
    const recon2 = await env.assertReconciled(assert);
    const metaEnd = await env.api("GET", "/meta");
    assert.equal(metaEnd.body.indexer.gaps.count, 0);
    step("E1 withdrawals indexed; final reconciliation clean", {
      reconciledAtBlock: recon2.block,
      indexer: metaEnd.body.indexer.status,
      safeLagBlocks: metaEnd.body.indexer.headBlock - metaEnd.body.indexer.safeBlock,
    });

    ev.result = "passed";
  } catch (e) {
    ev.result = "failed";
    ev.error = shortMessage(e);
    throw e;
  } finally {
    const file = saveEvidence("t01-core", ev);
    log("evidence written", { file });
    await teardown(env);
  }
}

main().then(
  () => {
    console.log("T01 PASSED");
    process.exit(0);
  },
  (e) => {
    console.error("T01 FAILED:", redactUrls(e.stack || e.message));
    process.exit(1);
  }
);
