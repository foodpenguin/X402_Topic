// X06：多條來源鏈的跨鏈入金（規格 v3 §12.10）
//
// 三條真實的 anvil（來源鏈 31338／domain 0、來源鏈 31339／domain 3、目標鏈 31337）＋ PostgreSQL ＋ Redis。
// Gateway 以新格式（CROSSCHAIN_SOURCES）設定兩條來源鏈；Solver 合約以 setSourceDomain 登記第二個 domain。
//
// 驗證的性質：
//   - 設定與 API：兩條來源鏈都列出；多條時需要指定 sourceChainId，未知的來源鏈回明確的錯誤碼
//   - 兩條來源鏈各燒一筆：各自的游標、各只入帳一次（重跑、重新登記都不會重複），intentId 依 domain 不同
//   - 其中一條來源鏈的 RPC 停掉時另一條照常（監看、墊付、轉送）；恢復後補掃，不漏不重
//   - 三方對帳一致

"use strict";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { ethers } = require("ethers");
const { j } = require("./harness");
const { setup, teardown, b32 } = require("./crosschain-harness");

const USDC = (n) => BigInt(Math.round(n * 1e6));
const PLATFORM_BPS = 10n;
const SPREAD_BPS = 20n;
const bps = (amount, rate) => (amount * rate) / 10000n;
const frontedAmount = (a) => a - bps(a, PLATFORM_BPS) - bps(a, SPREAD_BPS);

let env;
let xc;
let s1;
let s2;
before(async () => {
  env = await setup({ secondSource: true });
  xc = env.xc;
  [s1, s2] = xc.sources;
  await xc.fundSolver(USDC(1000));
  await env.sync();
});
after(async () => teardown(env));

async function round() {
  return {
    watcher: await xc.workers.watcher.runOnce(),
    bot: await xc.workers.bot.runOnce(),
    relayer: await xc.workers.relayer.runOnce(),
  };
}
const cursorOf = (chainId) => env.prisma.crossChainCursor.findFirst({ where: { sourceChainId: chainId } });
const depositsOf = (txHash) => env.prisma.crossChainDeposit.findMany({ where: { sourceTxHash: txHash.toLowerCase() } });

test("設定：兩條來源鏈都列出且可用；多條時報價與登記必須指定 sourceChainId", async () => {
  const cfg = await env.api("GET", "/crosschain/config");
  assert.equal(cfg.status, 200, j(cfg.body));
  assert.deepEqual(cfg.body.sources.map((s) => [s.chainId, s.domain, s.status, s.available]), [
    [xc.SOURCE_CHAIN_ID, 0, "ok", true],
    [xc.SOURCE2_CHAIN_ID, 3, "ok", true],
  ]);
  assert.equal(cfg.body.sources[1].usdc, ethers.getAddress(s2.info.usdc));
  assert.equal(cfg.body.sources[1].tokenMessenger, ethers.getAddress(s2.info.tokenMessenger));
  assert.equal(cfg.body.sources[1].confirmations, 3);
  assert.equal(cfg.body.sources[1].cctpFees.source, "circle");
  assert.equal(cfg.body.sources[0].sourceRouter, null);
  // Solver 上兩個 domain 都已登記
  assert.equal((await xc.solver.getRemoteTokenMessenger(3)).toLowerCase(), b32(s2.info.tokenMessenger).toLowerCase());

  const meta = await env.api("GET", "/meta");
  assert.deepEqual(meta.body.crosschain.sources.map((s) => [s.chainId, s.status]), [
    [xc.SOURCE_CHAIN_ID, "ok"],
    [xc.SOURCE2_CHAIN_ID, "ok"],
  ]);
  assert.equal(meta.body.crosschain.source.chainId, xc.SOURCE_CHAIN_ID, "deprecated field = first source");

  let q = await env.api("GET", `/crosschain/quote?amount=${USDC(10)}`);
  assert.deepEqual([q.status, q.body.code], [400, 40056], j(q.body));
  q = await env.api("GET", `/crosschain/quote?amount=${USDC(10)}&sourceChainId=1`);
  assert.deepEqual([q.status, q.body.code], [400, 40055], j(q.body));
  q = await env.api("GET", `/crosschain/quote?amount=${USDC(10)}&sourceChainId=${xc.SOURCE2_CHAIN_ID}`);
  assert.equal(q.status, 200, j(q.body));
  assert.equal(q.body.sourceChainId, xc.SOURCE2_CHAIN_ID);
  assert.equal(q.body.fronted.available, true);

  const txHash = "0x" + "11".repeat(32);
  let r = await env.api("POST", "/crosschain/deposits", { txHash });
  assert.deepEqual([r.status, r.body.code], [400, 40056], j(r.body));
  r = await env.api("POST", "/crosschain/deposits", { sourceChainId: 84532, txHash });
  assert.deepEqual([r.status, r.body.code], [400, 40055], j(r.body));
});

test("兩條來源鏈各燒一筆：各自的游標，各只入帳一次（重跑與重新登記都不重複）", async () => {
  const before = { user: await env.chainBalance("user"), user2: await env.chainBalance("user2"), ledger: (await env.account("user")).available };
  const a1 = USDC(20);
  const a2 = USDC(30);
  xc.iris.state.hold = true; // 先走墊付
  const b1 = await s1.burn("user", a1);
  const b2 = await s2.burn("user2", a2);
  await s1.mine(2);
  await s2.mine(3);

  let r = await round();
  assert.equal(r.watcher.found, 2, j(r.watcher));
  assert.equal(r.watcher.bySource[xc.SOURCE_CHAIN_ID].found, 1);
  assert.equal(r.watcher.bySource[xc.SOURCE2_CHAIN_ID].found, 1);
  assert.equal(r.bot.fronted, 2, j(r.bot));

  const [d1] = await depositsOf(b1.txHash);
  const [d2] = await depositsOf(b2.txHash);
  assert.deepEqual([d1.sourceChainId, d1.sourceDomain], [xc.SOURCE_CHAIN_ID, 0]);
  assert.deepEqual([d2.sourceChainId, d2.sourceDomain], [xc.SOURCE2_CHAIN_ID, 3]);
  assert.notEqual(d1.intentId, d2.intentId);
  // 鏈下算出的 intentId 與合約一致（含 domain 3）
  const onChain = await xc.solver.computeIntentId({ sourceDomain: 3, messageSender: b32(env.address("user2")), beneficiary: env.address("user2"), amount: a2, maxFee: 0n, salt: b2.salt });
  assert.equal(d2.intentId, onChain.toLowerCase());

  // 游標分開
  const c1 = await cursorOf(xc.SOURCE_CHAIN_ID);
  const c2 = await cursorOf(xc.SOURCE2_CHAIN_ID);
  assert.ok(c1 && c2 && c1.id !== c2.id, "one cursor per source chain");
  assert.equal(Number(c1.scannedBlock), (await s1.chain.provider.getBlockNumber()) - 2);
  assert.equal(Number(c2.scannedBlock), (await s2.chain.provider.getBlockNumber()) - 3);

  // 重跑、以交易雜湊重新登記：不會多出列、不會再墊付
  r = await round();
  assert.equal(r.bot.fronted, 0);
  for (const [b, chainId] of [[b1, xc.SOURCE_CHAIN_ID], [b2, xc.SOURCE2_CHAIN_ID]]) {
    const reg = await env.api("POST", "/crosschain/deposits", { sourceChainId: chainId, txHash: b.txHash });
    assert.equal(reg.status, 200, j(reg.body));
    assert.equal(reg.body.data.length, 1);
    assert.equal(reg.body.data[0].source.chainId, chainId);
    assert.equal((await depositsOf(b.txHash)).length, 1);
  }
  // 用錯的來源鏈登記：那條鏈上沒有這筆交易，不會建立任何列
  const wrong = await env.api("POST", "/crosschain/deposits", { sourceChainId: xc.SOURCE_CHAIN_ID, txHash: b2.txHash });
  assert.equal(wrong.status, 200, j(wrong.body));
  assert.equal(wrong.body.found, false);
  assert.equal((await depositsOf(b2.txHash)).length, 1);

  // Circle 證明出來：兩筆都報銷；受益人不會再入帳
  xc.iris.state.hold = false;
  r = await round();
  assert.equal(r.relayer.settled, 2, j(r.relayer));
  await round();
  assert.equal((await env.chainBalance("user")) - before.user, frontedAmount(a1));
  assert.equal((await env.chainBalance("user2")) - before.user2, frontedAmount(a2));

  await env.sync();
  for (const d of [d1, d2]) {
    const v = (await env.api("GET", `/crosschain/deposits/${d.id}`)).body;
    assert.equal(v.phase, "COMPLETED", j(v));
    assert.equal(v.settlement.outcome, "REIMBURSED");
    assert.equal(v.source.requiredConfirmations, d.sourceChainId === xc.SOURCE2_CHAIN_ID ? 3 : 2);
  }
  assert.equal((await env.account("user")).available - before.ledger, frontedAmount(a1), "ledger credited once");
  const events = await env.prisma.solverEvent.findMany({ where: { intentId: { in: [d1.intentId, d2.intentId] } } });
  assert.equal(events.filter((e) => e.kind === "FULFILLED").length, 2);
  assert.equal(events.filter((e) => e.kind === "SETTLED").length, 2);
  await env.assertReconciled(assert);
});

test("一條來源鏈的 RPC 停掉：另一條照常監看、墊付與入帳；恢復後補掃，不漏不重", async () => {
  const before = { user: await env.chainBalance("user"), user2: await env.chainBalance("user2") };
  const c2Before = await cursorOf(xc.SOURCE2_CHAIN_ID);
  s2.faults.down = true;
  xc.iris.state.hold = true;

  // 停機期間兩條鏈各有一筆燒毀（使用者直接連自己的節點送出）
  const b1 = await s1.burn("user", USDC(11));
  const b2 = await s2.burn("user2", USDC(12));
  await s1.mine(2);
  await s2.mine(3);

  let r = await round();
  assert.equal(r.watcher.bySource[xc.SOURCE_CHAIN_ID].found, 1, j(r.watcher));
  assert.ok(r.watcher.bySource[xc.SOURCE2_CHAIN_ID].error, j(r.watcher));
  assert.equal(r.bot.fronted, 1, j(r.bot));
  const c2Mid = await cursorOf(xc.SOURCE2_CHAIN_ID);
  assert.equal(c2Mid.scannedBlock, c2Before.scannedBlock, "the broken source stays where it was");
  assert.ok(c2Mid.lastError);
  assert.equal((await cursorOf(xc.SOURCE_CHAIN_ID)).lastError, null);
  assert.equal((await env.chainBalance("user")) - before.user, frontedAmount(USDC(11)), "the healthy source is credited");
  assert.equal(await env.chainBalance("user2"), before.user2);
  assert.equal((await depositsOf(b2.txHash)).length, 0);

  // 以交易雜湊登記停機中的來源鏈：結果未知，回 503，不建立任何列
  const reg = await env.api("POST", "/crosschain/deposits", { sourceChainId: xc.SOURCE2_CHAIN_ID, txHash: b2.txHash });
  assert.equal(reg.status, 503, j(reg.body));
  // 健康的來源鏈照常可以登記與報價
  const ok = await env.api("POST", "/crosschain/deposits", { sourceChainId: xc.SOURCE_CHAIN_ID, txHash: b1.txHash });
  assert.equal(ok.status, 200, j(ok.body));
  assert.equal(ok.body.data.length, 1);

  // 恢復：補掃第二條來源鏈
  s2.faults.down = false;
  r = await round();
  assert.equal(r.watcher.bySource[xc.SOURCE2_CHAIN_ID].found, 1, j(r.watcher));
  assert.equal(r.bot.fronted, 1, j(r.bot));
  assert.equal((await cursorOf(xc.SOURCE2_CHAIN_ID)).lastError, null);
  assert.equal((await depositsOf(b2.txHash)).length, 1);
  assert.equal((await env.chainBalance("user2")) - before.user2, frontedAmount(USDC(12)));

  xc.iris.state.hold = false;
  r = await round();
  assert.equal(r.relayer.settled, 2, j(r.relayer));
  await round();
  assert.equal((await env.chainBalance("user")) - before.user, frontedAmount(USDC(11)), "not credited twice");
  assert.equal((await env.chainBalance("user2")) - before.user2, frontedAmount(USDC(12)), "not credited twice");
  await env.sync();
  await env.assertReconciled(assert);
});

test("啟動核對：來源鏈的 RPC 讀不到時不擋啟動（unverified，稍後重試）；Solver 沒有登記該 domain 時拒絕啟動", async () => {
  const crosschain = require("../../src/crosschain");
  // 第二條來源鏈的 RPC 在啟動時讀不到：核對照常完成，只有那一條標為 unverified
  s2.faults.down = true;
  try {
    const v = await crosschain.verifyDeployment();
    assert.deepEqual(v.sources.map((s) => [s.chainId, s.status]), [
      [xc.SOURCE_CHAIN_ID, "ok"],
      [xc.SOURCE2_CHAIN_ID, "unverified"],
    ]);
    const cfg = (await env.api("GET", "/crosschain/config")).body;
    assert.deepEqual([cfg.sources[1].status, cfg.sources[1].available], ["unverified", false]);
    assert.ok(cfg.sources[1].reason);
    // 不可用的來源鏈：不掃描、不受理登記（503 / 50303）；另一條照常
    const w = await xc.workers.watcher.runOnce();
    assert.equal(w.bySource[xc.SOURCE2_CHAIN_ID].skipped, true, j(w));
    assert.equal(w.bySource[xc.SOURCE_CHAIN_ID].error, undefined, j(w));
    const reg = await env.api("POST", "/crosschain/deposits", { sourceChainId: xc.SOURCE2_CHAIN_ID, txHash: "0x" + "22".repeat(32) });
    assert.deepEqual([reg.status, reg.body.code], [503, 50303], j(reg.body));
  } finally {
    s2.faults.down = false;
  }
  // RPC 恢復：下一次使用時重新核對（CROSSCHAIN_SOURCE_VERIFY_RETRY_MS=0）並恢復
  const w = await xc.workers.watcher.runOnce();
  assert.equal(w.bySource[xc.SOURCE2_CHAIN_ID].skipped, undefined, j(w));
  assert.equal((await env.api("GET", "/crosschain/config")).body.sources[1].status, "ok");

  // Solver 上取消登記第二個 domain：拒絕啟動（不是靜默停用）
  await env.send(xc.solverAs("owner").setSourceDomain(xc.SOURCE2_DOMAIN, ethers.ZeroHash));
  try {
    await assert.rejects(crosschain.verifyDeployment(), /來源鏈 31339 的 domain 3 沒有在 Solver 合約上登記/);
  } finally {
    await env.send(xc.solverAs("owner").setSourceDomain(xc.SOURCE2_DOMAIN, b32(s2.info.tokenMessenger)));
  }
  assert.ok(await crosschain.verifyDeployment());
});
