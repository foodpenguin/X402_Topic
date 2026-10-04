// X01：跨鏈入金（Circle CCTP V2 ＋ 白名單 Solver 墊付，規格 v3 §12）
//
// 兩條真實的 anvil（來源鏈 31338、目標鏈 31337）＋ PostgreSQL ＋ Redis。
// Circle 的合約與證明服務以測試用的模擬版本代替（見 crosschain-harness.js）；Gateway 的程式沒有 mock。
//
// 驗證的性質：
//   - 入帳只來自 Vault 的 Deposit 事件：Gateway 帳本在 Indexer 套用後才增加，金額與鏈上一致
//   - Solver 墊付後由 CCTP 的實際款項報銷；沒有墊付時直接入帳
//   - 任何一筆燒毀都只入帳一次（重複 settle、墊付與 settle 競態、交易結果未知、worker 重啟）
//   - 受益人與金額只來自來源鏈的資料；登記端點與 settle 的送出者都不能更改
//   - Vault 的跨鏈角色始終未授予；三方對帳一致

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

let env;
let xc;
before(async () => {
  env = await setup();
  xc = env.xc;
  await xc.fundSolver(USDC(1000));
  await env.sync();
});
after(async () => teardown(env));

/** 來源鏈監看 → Solver 墊付 → 轉送，各跑一輪 */
async function round({ bot = true, relayer = true } = {}) {
  const out = { watcher: await xc.workers.watcher.runOnce() };
  if (bot) out.bot = await xc.workers.bot.runOnce();
  if (relayer) out.relayer = await xc.workers.relayer.runOnce();
  return out;
}
const solverInfo = async () => {
  const r = await xc.solver.getSolverInfo(xc.solverAddress);
  return { liquidity: r.liquidity, pending: r.pending };
};
const view = async (id) => (await env.api("GET", `/crosschain/deposits/${id}`)).body;

test("設定與報價：端點反映鏈上費率與參考 Solver 的流動性；Vault 沒有授予跨鏈角色", async () => {
  const cfg = await env.api("GET", "/crosschain/config");
  assert.equal(cfg.status, 200, j(cfg.body));
  assert.equal(cfg.body.enabled, true);
  assert.equal(cfg.body.destination.solver, ethers.getAddress(xc.manifest.contracts.solver));
  assert.equal(cfg.body.destination.domain, 6);
  assert.equal(cfg.body.sources[0].chainId, xc.SOURCE_CHAIN_ID);
  assert.equal(cfg.body.sources[0].tokenMessenger, ethers.getAddress(xc.src.tokenMessenger));
  assert.deepEqual(
    [cfg.body.fees.platformFeeBps, cfg.body.fees.solverSpreadBps, cfg.body.fees.cctpFeeSource],
    [10, 20, "circle"]
  );
  assert.equal(cfg.body.solver.available, true);
  assert.equal(cfg.body.solver.liquidity, USDC(1000).toString());
  assert.equal(cfg.body.solver.address, xc.solverAddress);

  const q = await env.api("GET", `/crosschain/quote?amount=${USDC(50)}`);
  assert.equal(q.status, 200, j(q.body));
  assert.equal(q.body.minFinalityThreshold, 2000);
  assert.equal(q.body.maxFee, "0");
  assert.equal(q.body.fronted.available, true);
  assert.equal(q.body.fronted.userAmount, (USDC(50) - bps(USDC(50), PLATFORM_BPS) - bps(USDC(50), SPREAD_BPS)).toString());
  assert.equal(q.body.direct.userAmount, (USDC(50) - bps(USDC(50), PLATFORM_BPS)).toString());
  // 與合約的 quote 一致
  const onChain = await xc.solver.quote(USDC(50), 0n);
  assert.equal(q.body.fronted.userAmount, onChain.userAmount.toString());

  const fast = await env.api("GET", `/crosschain/quote?amount=${USDC(50)}&mode=fast`);
  assert.equal(fast.body.minFinalityThreshold, 1000);
  assert.equal(fast.body.maxFee, "5000"); // 1 bps
  assert.equal(fast.body.fronted.available, false);
  assert.equal(fast.body.fronted.reason, "FAST_TRANSFER");

  const tooBig = await env.api("GET", `/crosschain/quote?amount=${USDC(500)}`);
  assert.equal(tooBig.body.fronted.available, false);
  assert.equal(tooBig.body.fronted.reason, "ABOVE_MAX_AMOUNT");
  assert.equal((await env.api("GET", "/crosschain/quote?amount=abc")).status, 400);
  assert.equal((await env.api("GET", `/crosschain/quote?amount=1000&sourceChainId=1`)).status, 400);

  const meta = await env.api("GET", "/meta");
  assert.equal(meta.body.crosschain.enabled, true);
  assert.equal(meta.body.crosschain.referenceSolver, xc.solverAddress);

  // 跨鏈模組不需要任何 Vault 角色
  const role = await env.read.vault.ROLE_CROSS_CHAIN();
  assert.equal(await env.read.vault.getAuthorizedContract(role), ethers.ZeroAddress);
});

test("Solver 墊付：來源鏈達確認數後 Vault 立即入帳；帳本在 Indexer 套用後增加；Circle 證明後報銷 Solver", async () => {
  xc.iris.state.hold = true; // 標準 finality：證明還要等一段時間
  const user = env.address("user");
  const amount = USDC(100);
  const platformFee = bps(amount, PLATFORM_BPS);
  const spread = bps(amount, SPREAD_BPS);
  const userAmount = amount - platformFee - spread;
  const outlay = userAmount + platformFee;
  const before = { chain: await env.chainBalance("user"), solver: await solverInfo(), treasury: await env.read.vault.getTreasuryBalance() };

  const burn = await xc.burn("user", amount);

  // 登記（選用）：內容由 Gateway 向來源鏈取得
  const reg = await env.api("POST", "/crosschain/deposits", { sourceChainId: xc.SOURCE_CHAIN_ID, txHash: burn.txHash });
  assert.equal(reg.status, 200, j(reg.body));
  assert.equal(reg.body.found, true);
  assert.equal(reg.body.data.length, 1);
  const id = reg.body.data[0].id;
  assert.equal(reg.body.data[0].phase, "SOURCE_PENDING");
  assert.equal(reg.body.data[0].beneficiary, user);
  assert.equal(reg.body.data[0].amount, amount.toString());
  assert.equal(reg.body.data[0].fronting.eligible, true);
  // 鏈下算出的 intentId 與合約一致
  const row0 = await xc.depositOf(burn.txHash);
  const onChainId = await xc.solver.computeIntentId({
    sourceDomain: xc.SOURCE_DOMAIN,
    messageSender: b32(user),
    beneficiary: user,
    amount,
    maxFee: 0n,
    salt: burn.salt,
  });
  assert.equal(row0.intentId, onChainId.toLowerCase());

  // 未達確認數：不墊付
  let r = await round();
  assert.equal(r.bot.fronted, 0, j(r));
  assert.equal(await env.chainBalance("user"), before.chain);

  // 達確認數：墊付
  await xc.mineSource(2);
  r = await round();
  assert.equal(r.bot.fronted, 1, j(r));
  assert.equal((await env.chainBalance("user")) - before.chain, userAmount, "Vault credited on-chain by the solver");
  assert.equal((await env.read.vault.getTreasuryBalance()) - before.treasury, platformFee);
  let s = await solverInfo();
  assert.equal(before.solver.liquidity - s.liquidity, outlay);
  assert.equal(s.pending - before.solver.pending, outlay);

  // 鏈上已入帳，但 Gateway 帳本要等 Indexer 套用
  let v = await view(id);
  assert.equal(v.phase, "CREDITED_ON_CHAIN");
  assert.equal(v.path, "SOLVER");
  assert.equal(v.credit.ledgerApplied, false);
  assert.equal(v.credit.userAmount, userAmount.toString());
  const ledgerBefore = (await env.account("user")).available;

  await env.sync();
  v = await view(id);
  assert.equal(v.phase, "CREDITED");
  assert.equal(v.credit.ledgerApplied, true);
  assert.equal(v.attestation.ready, false);
  assert.equal((await env.account("user")).available - ledgerBefore, userAmount, "ledger credited by the Vault Deposit event");

  // 重跑不會再次墊付
  r = await round();
  assert.equal(r.bot.fronted, 0);
  assert.deepEqual(await solverInfo(), s);

  // Circle 證明出來 → 報銷
  xc.iris.state.hold = false;
  r = await round();
  assert.equal(r.relayer.settled, 1, j(r));
  s = await solverInfo();
  assert.equal(s.pending, before.solver.pending);
  assert.equal(s.liquidity, before.solver.liquidity - outlay + amount, "reimbursed with the minted amount");
  assert.equal((await env.chainBalance("user")) - before.chain, userAmount, "beneficiary is not credited twice");

  await env.sync();
  v = await view(id);
  assert.equal(v.phase, "COMPLETED");
  assert.equal(v.settlement.outcome, "REIMBURSED");
  assert.equal(v.credit.solverSpread, spread.toString());
  assert.ok(v.attestation.message && v.attestation.attestation, "proof is exposed for self-relay");

  const list = await env.api("GET", `/user/${user}/crosschain/deposits`);
  assert.equal(list.body.data.length, 1);
  assert.equal(list.body.data[0].id, id);
  assert.equal(list.body.data[0].attestation.message, undefined, "list responses omit the proof");

  // 鏡像與交易歷史
  const events = await env.prisma.solverEvent.findMany({ where: { intentId: row0.intentId }, orderBy: { id: "asc" } });
  assert.deepEqual(events.map((e) => e.kind), ["FULFILLED", "SETTLED"]);
  const txs = await env.api("GET", `/user/${user}/transactions`);
  assert.ok(txs.body.data.some((t) => t.txHash === v.credit.txHash && t.type === "DEPOSIT"));
  await env.assertReconciled(assert);
});

test("標準路徑：超過 Solver 單筆上限的入金不墊付，Circle 證明後直接入帳（不收價差）", async () => {
  const amount = USDC(150); // > SOLVER_MAX_AMOUNT（100）
  const before = { chain: await env.chainBalance("user2"), solver: await solverInfo() };
  const burn = await xc.burn("user2", amount);
  await xc.mineSource(2);

  xc.iris.state.hold = true;
  let r = await round();
  assert.equal(r.bot.skipped, 1, j(r));
  const row = await xc.depositOf(burn.txHash);
  assert.equal(row.frontSkipReason, "ABOVE_MAX_AMOUNT");
  assert.equal(await env.chainBalance("user2"), before.chain);
  assert.equal((await view(row.id)).phase, "SOURCE_CONFIRMED");

  xc.iris.state.hold = false;
  r = await round();
  assert.equal(r.relayer.settled, 1, j(r));
  const expected = amount - bps(amount, PLATFORM_BPS);
  assert.equal((await env.chainBalance("user2")) - before.chain, expected);
  assert.deepEqual(await solverInfo(), before.solver, "solver liquidity untouched");

  await env.sync();
  const v = await view(row.id);
  assert.equal(v.phase, "COMPLETED");
  assert.equal(v.path, "DIRECT");
  assert.equal(v.settlement.outcome, "DIRECT");
  assert.equal(v.credit.userAmount, expected.toString());
  assert.equal(v.credit.solverSpread, "0");
  assert.equal((await env.account("user2")).available, expected);
  await env.assertReconciled(assert);
});

test("Gateway 的轉送者停機：使用者以 Circle 的證明自行送出 settle；之後 Gateway 只結案、不重複入帳", async () => {
  const amount = USDC(120); // 超過上限：不會被墊付
  const before = await env.chainBalance("provider");
  const burn = await xc.burn("user", amount, { beneficiary: env.address("provider") });
  await xc.mineSource(2);
  await round({ relayer: false }); // 轉送者沒有執行

  // 使用者直接向證明服務取得訊息與證明，自己送交易（沒有任何特權）
  const proof = await xc.attested(burn.txHash);
  await env.send(xc.solverAs("user").settle(proof.message, proof.attestation));
  const expected = amount - bps(amount, PLATFORM_BPS);
  assert.equal((await env.chainBalance("provider")) - before, expected, "credited to the beneficiary named in the burn");

  // 重複送出同一則訊息：CCTP 以 nonce 拒絕
  await assert.rejects(xc.solverAs("other").settle.staticCall(proof.message, proof.attestation), /Nonce already used/);

  // 轉送者恢復：發現訊息已被接收，不再送交易；鏡像到達後結案
  const sent = await env.provider.getTransactionCount(env.address("sender"));
  let r = await round({ bot: false });
  assert.equal(r.relayer.settled, 0, j(r));
  assert.equal(await env.provider.getTransactionCount(env.address("sender")), sent, "no transaction sent");
  const row = await xc.depositOf(burn.txHash);
  assert.equal((await view(row.id)).settlement.received, true);

  await env.sync();
  r = await round({ bot: false });
  assert.equal(r.relayer.external, 1, j(r));
  const v = await view(row.id);
  assert.equal(v.phase, "COMPLETED");
  assert.equal(v.settlement.outcome, "DIRECT");
  assert.equal((await env.chainBalance("provider")) - before, expected);
  assert.equal((await env.account("provider")).available, expected);
  await env.assertReconciled(assert);
});

test("受益人與金額只來自來源鏈：登記端點不採信請求內容，settle 的送出者不能改向", async () => {
  const attacker = env.address("other");
  const burn = await xc.burn("user", USDC(110), { beneficiary: env.address("user") });

  // 攻擊者搶先登記，並在請求中夾帶自己的地址：被忽略
  const reg = await env.api("POST", "/crosschain/deposits", {
    sourceChainId: xc.SOURCE_CHAIN_ID,
    txHash: burn.txHash,
    beneficiary: attacker,
    amount: USDC(999).toString(),
  });
  assert.equal(reg.body.data[0].beneficiary, env.address("user"));
  assert.equal(reg.body.data[0].amount, USDC(110).toString());
  // 重複登記是冪等的
  const again = await env.api("POST", "/crosschain/deposits", { sourceChainId: xc.SOURCE_CHAIN_ID, txHash: burn.txHash });
  assert.equal(again.body.data[0].id, reg.body.data[0].id);
  assert.equal((await xc.deposits()).filter((d) => d.sourceTxHash === burn.txHash).length, 1);

  // 竄改訊息中的受益人會讓證明失效
  await xc.mineSource(2);
  const proof = await xc.attested(burn.txHash);
  const forgedHook = ethers.AbiCoder.defaultAbiCoder().encode(["address", "bytes32"], [attacker, burn.salt]);
  const tampered = proof.message.slice(0, proof.message.length - 128) + forgedHook.slice(2);
  await assert.rejects(xc.solverAs("other").settle.staticCall(tampered, proof.attestation), /Invalid attestation/);

  // 由攻擊者送出真正的訊息：款項仍歸來源鏈指定的受益人
  const before = { user: await env.chainBalance("user"), attacker: await env.chainBalance("other") };
  await env.send(xc.solverAs("other").settle(proof.message, proof.attestation));
  assert.equal((await env.chainBalance("user")) - before.user, USDC(110) - bps(USDC(110), PLATFORM_BPS));
  assert.equal(await env.chainBalance("other"), before.attacker);

  // 不相關的交易、不存在的交易、錯誤的鏈
  const unrelated = await env.send(
    new ethers.Contract(xc.src.usdc, ["function mint(address,uint256)"], new ethers.Wallet(env.keys[0], xc.source.provider)).mint(attacker, 1n)
  );
  const none = await env.api("POST", "/crosschain/deposits", { sourceChainId: xc.SOURCE_CHAIN_ID, txHash: unrelated.hash });
  assert.deepEqual([none.body.found, none.body.data.length], [true, 0]);
  const missing = await env.api("POST", "/crosschain/deposits", { sourceChainId: xc.SOURCE_CHAIN_ID, txHash: "0x" + "ab".repeat(32) });
  assert.equal(missing.body.found, false);
  assert.equal((await env.api("POST", "/crosschain/deposits", { sourceChainId: 1, txHash: burn.txHash })).status, 400);
  assert.equal((await env.api("POST", "/crosschain/deposits", { sourceChainId: xc.SOURCE_CHAIN_ID, txHash: "0x1234" })).status, 400);

  await env.sync();
  await round({ bot: false });
  await env.assertReconciled(assert);
});

test("墊付交易的回應遺失：不改狀態；下一輪由鏈上狀態補記，不會墊付第二次", async () => {
  xc.iris.state.hold = true;
  const amount = USDC(40);
  const before = { chain: await env.chainBalance("user2"), solver: await solverInfo() };
  const burn = await xc.burn("user2", amount);
  await xc.mineSource(2);

  // 節點收下並執行了交易，但回應沒有送回來
  env.faults.rules.push({ method: "eth_sendRawTransaction", mode: "forward-then-drop", times: 1 });
  let r = await round({ relayer: false });
  env.faults.rules.length = 0;
  assert.equal(r.bot.fronted, 0, j(r));
  assert.equal(r.bot.waiting, 1, j(r));
  let row = await xc.depositOf(burn.txHash);
  assert.equal(row.status, "DETECTED", "outcome unknown: state unchanged");

  await env.mine(1);
  const userAmount = amount - bps(amount, PLATFORM_BPS) - bps(amount, SPREAD_BPS);
  assert.equal((await env.chainBalance("user2")) - before.chain, userAmount, "the transaction did execute");

  r = await round({ relayer: false });
  assert.equal(r.bot.recovered, 1, j(r));
  assert.equal(r.bot.fronted, 0);
  row = await xc.depositOf(burn.txHash);
  assert.equal(row.status, "FRONTED");
  assert.equal(row.frontSolver, xc.solverAddress);
  const s = await solverInfo();
  assert.equal(s.pending - before.solver.pending, userAmount + bps(amount, PLATFORM_BPS), "fronted exactly once");

  // 補記時不知道交易雜湊；Indexer 的鏡像補上
  await env.sync();
  const v = await view(row.id);
  assert.equal(v.phase, "CREDITED");
  assert.ok(v.fronting.txHash, "tx hash recovered from the mirrored event");
  assert.equal(v.credit.userAmount, userAmount.toString());

  xc.iris.state.hold = false;
  r = await round();
  assert.equal(r.relayer.settled, 1, j(r));
  assert.equal((await solverInfo()).pending, before.solver.pending);
  await env.assertReconciled(assert);
});

test("墊付與 settle 同時發生：不論先後，受益人只入帳一次，Solver 的帳不失衡", async () => {
  const amount = USDC(30);
  const before = { chain: await env.chainBalance("user"), solver: await solverInfo() };
  const burn = await xc.burn("user", amount);
  await xc.mineSource(2);
  await xc.workers.watcher.runOnce();

  // 證明已經可取得，bot 與轉送者同時動作
  const [bot, relayer] = await Promise.all([xc.workers.bot.runOnce(), xc.workers.relayer.runOnce()]);
  await round();
  await env.sync();
  await round();

  const row = await xc.depositOf(burn.txHash);
  assert.equal(row.status, "COMPLETED", j({ bot, relayer, row: { status: row.status, outcome: row.outcome, lastError: row.lastError } }));
  const credited = (await env.chainBalance("user")) - before.chain;
  const direct = amount - bps(amount, PLATFORM_BPS);
  const fronted = direct - bps(amount, SPREAD_BPS);
  const s = await solverInfo();
  if (row.outcome === "REIMBURSED") {
    assert.equal(credited, fronted);
    assert.equal(s.liquidity - before.solver.liquidity, amount - (fronted + bps(amount, PLATFORM_BPS)));
  } else {
    assert.equal(row.outcome, "DIRECT");
    assert.equal(credited, direct);
    assert.equal(s.liquidity, before.solver.liquidity);
  }
  assert.equal(s.pending, before.solver.pending);
  assert.equal(await env.read.usdc.balanceOf(xc.manifest.contracts.solver), await xc.solver.getTotalLiquidity());
  await env.assertReconciled(assert);
});

test("證明服務不可用：轉送者只重查、不改狀態；恢復後完成", async () => {
  const amount = USDC(130);
  const before = await env.chainBalance("user");
  const burn = await xc.burn("user", amount);
  await xc.mineSource(2);

  xc.iris.state.down = true;
  let r = await round();
  assert.equal(r.relayer.settled, 0, j(r));
  let row = await xc.depositOf(burn.txHash);
  assert.equal(row.status, "DETECTED");
  assert.equal(row.attestation, null);
  assert.match(row.lastError, /attestation service/);
  assert.equal(await env.chainBalance("user"), before);
  // 費率查不到時使用預設值並標示來源
  require("../../src/crosschain/cctp").resetCaches();
  const cfg = await env.api("GET", "/crosschain/config");
  assert.equal(cfg.body.fees.cctpFeeSource, "fallback");

  xc.iris.state.down = false;
  require("../../src/crosschain/cctp").resetCaches();
  r = await round();
  assert.equal(r.relayer.settled, 1, j(r));
  row = await xc.depositOf(burn.txHash);
  assert.equal(row.status, "COMPLETED");
  assert.equal(row.lastError, null);
  assert.equal((await env.chainBalance("user")) - before, amount - bps(amount, PLATFORM_BPS));
  await env.sync();
  await env.assertReconciled(assert);
});

test("來源鏈 RPC 中斷：監看停在原地並記錄錯誤；恢復後補掃，不漏不重", async () => {
  const cursorBefore = await env.prisma.crossChainCursor.findFirst();
  xc.sourceFaults.down = true;
  const r1 = await xc.workers.watcher.runOnce();
  assert.ok(r1.error, j(r1));
  const mid = await env.prisma.crossChainCursor.findFirst();
  assert.equal(mid.scannedBlock, cursorBefore.scannedBlock);
  assert.ok(mid.lastError);

  // 中斷期間的燒毀沒有被登記
  xc.sourceFaults.down = false;
  const burn = await xc.burn("user2", USDC(20), { minFinalityThreshold: 1000, maxFee: 2000n });
  await xc.mineSource(2);
  xc.sourceFaults.down = true;
  assert.equal(await xc.depositOf(burn.txHash), null);
  xc.sourceFaults.down = false;

  const r2 = await xc.workers.watcher.runOnce();
  assert.equal(r2.found, 1, j(r2));
  await xc.workers.watcher.runOnce();
  assert.equal((await xc.deposits()).filter((d) => d.sourceTxHash === burn.txHash).length, 1);
  assert.equal((await env.prisma.crossChainCursor.findFirst()).lastError, null);

  // 快速轉帳：參考 Solver 不墊付；Circle 收取的費用由款項扣除
  const before = await env.chainBalance("user2");
  const r = await round();
  const row = await xc.depositOf(burn.txHash);
  assert.equal(row.frontSkipReason, "FAST_TRANSFER", j(r));
  assert.equal(row.status, "COMPLETED");
  assert.equal(row.feeExecuted, 2000n);
  assert.equal((await env.chainBalance("user2")) - before, USDC(20) - 2000n - bps(USDC(20), PLATFORM_BPS));
  await env.sync();
  await env.assertReconciled(assert);
});

test("來源鏈重組掉的燒毀不會被墊付", async () => {
  const before = { chain: await env.chainBalance("user"), solver: await solverInfo() };
  const snapshot = await xc.source.provider.send("evm_snapshot", []);
  const burn = await xc.burn("user", USDC(25));
  const reg = await env.api("POST", "/crosschain/deposits", { sourceChainId: xc.SOURCE_CHAIN_ID, txHash: burn.txHash });
  assert.equal(reg.body.data.length, 1);

  // 重組：該交易所在的區塊被另一條分支取代
  await xc.source.provider.send("evm_revert", [snapshot]);
  await xc.mineSource(6);

  xc.iris.state.hold = true;
  const r = await round();
  xc.iris.state.hold = false;
  assert.equal(r.bot.fronted, 0, j(r));
  const row = await xc.depositOf(burn.txHash);
  assert.equal(row.status, "REORGED");
  assert.equal((await view(row.id)).phase, "REORGED");
  assert.equal(await env.chainBalance("user"), before.chain);
  assert.deepEqual(await solverInfo(), before.solver);
});

test("不能墊付的燒毀：destinationCaller 未指定者只走標準路徑；指向別處或鑄給別人的不屬於本部署", async () => {
  xc.iris.state.hold = true;
  const open = await xc.burn("user", USDC(15), { destinationCaller: ethers.ZeroHash });
  const foreign = await xc.burn("user", USDC(15), { destinationCaller: b32(env.address("other")) });
  const elsewhere = await xc.burn("user", USDC(15), { mintRecipient: b32(env.address("other")) });
  const malformed = await xc.burn("user", USDC(15), { hookData: "0xdeadbeef" });
  await xc.mineSource(2);
  let r = await round();
  assert.equal(r.bot.fronted, 0, j(r));

  const rows = Object.fromEntries(
    await Promise.all(
      [["open", open], ["foreign", foreign], ["elsewhere", elsewhere], ["malformed", malformed]].map(async ([k, b]) => [k, await xc.depositOf(b.txHash)])
    )
  );
  assert.equal(rows.elsewhere, null, "burns minted to someone else are not ours");
  assert.deepEqual([rows.open.eligible, rows.open.ineligibleReason, rows.open.status], [false, "DESTINATION_CALLER_UNSET", "DETECTED"]);
  assert.deepEqual([rows.foreign.eligible, rows.foreign.ineligibleReason, rows.foreign.status], [false, "DESTINATION_CALLER_NOT_SOLVER", "UNSUPPORTED"]);
  assert.deepEqual([rows.malformed.eligible, rows.malformed.ineligibleReason], [false, "HOOK_DATA_MALFORMED"]);
  // hookData 格式不符：受益人是來源鏈的送出者（與合約相同的規則）
  assert.equal(rows.malformed.beneficiary, env.address("user"));

  const before = await env.chainBalance("user");
  xc.iris.state.hold = false;
  r = await round();
  assert.equal(r.relayer.settled, 2, j(r)); // open 與 malformed
  const each = USDC(15) - bps(USDC(15), PLATFORM_BPS);
  assert.equal((await env.chainBalance("user")) - before, each * 2n);
  assert.equal((await xc.depositOf(foreign.txHash)).status, "UNSUPPORTED");
  await env.sync();
  await env.assertReconciled(assert);
});

// ── 獨立審查（2026-10-04）發現的回歸測試 ─────────────────────────────────────

test("目標鏈重組掉墊付交易：依鏡像核對後退回並重新墊付，受益人只入帳一次", async () => {
  xc.iris.state.hold = true;
  const amount = USDC(35);
  const userAmount = amount - bps(amount, PLATFORM_BPS) - bps(amount, SPREAD_BPS);
  const before = { chain: await env.chainBalance("user"), solver: await solverInfo() };
  const burn = await xc.burn("user", amount);
  await xc.mineSource(2);
  await env.sync();

  const snapshot = await env.provider.send("evm_snapshot", []);
  let r = await round({ relayer: false });
  assert.equal(r.bot.fronted, 1, j(r));
  let row = await xc.depositOf(burn.txHash);
  assert.equal(row.status, "FRONTED");
  assert.equal(row.frontFinal, false, "recorded from the receipt; not yet verified against the mirror");

  // 重組：墊付交易所在的區塊被取代
  await env.provider.send("evm_revert", [snapshot]);
  await env.mine(3);
  assert.equal(await env.chainBalance("user"), before.chain);
  assert.deepEqual(await solverInfo(), before.solver);

  // Indexer 掃過該區塊後沒有鏡像，鏈上也沒有這筆 intent：退回
  await env.sync();
  r = await round({ bot: false });
  assert.equal(r.relayer.reopened, 1, j(r));
  row = await xc.depositOf(burn.txHash);
  assert.deepEqual([row.status, row.frontTxHash, row.frontSolver], ["DETECTED", null, null]);
  assert.equal((await view(row.id)).credit.onChain, false, "no longer reported as credited");

  // 重新墊付；鏡像到達後定案
  r = await round({ relayer: false });
  assert.equal(r.bot.fronted, 1, j(r));
  assert.equal((await env.chainBalance("user")) - before.chain, userAmount, "credited exactly once");
  await env.sync();
  r = await round({ bot: false });
  assert.equal(r.relayer.finalized, 1, j(r));
  assert.equal((await xc.depositOf(burn.txHash)).frontFinal, true);

  xc.iris.state.hold = false;
  await round();
  await env.sync();
  await round();
  row = await xc.depositOf(burn.txHash);
  assert.deepEqual([row.status, row.outcome, row.settleFinal], ["COMPLETED", "REIMBURSED", true]);
  assert.equal((await solverInfo()).pending, before.solver.pending);
  await env.assertReconciled(assert);
});

test("目標鏈重組掉 settle 交易：依鏡像核對後重新 settle，不會停在「已完成」而實際沒入帳", async () => {
  const amount = USDC(140); // 超過 Solver 上限：直接入帳
  const before = await env.chainBalance("user2");
  const burn = await xc.burn("user2", amount);
  await xc.mineSource(2);
  await round({ relayer: false });
  await env.sync();

  const snapshot = await env.provider.send("evm_snapshot", []);
  let r = await round({ bot: false });
  assert.equal(r.relayer.settled, 1, j(r));
  let row = await xc.depositOf(burn.txHash);
  assert.deepEqual([row.status, row.outcome, row.settleFinal], ["COMPLETED", "DIRECT", false]);
  const nonce = row.cctpNonce;

  await env.provider.send("evm_revert", [snapshot]);
  await env.mine(3);
  assert.equal(await env.chainBalance("user2"), before, "the settle transaction is gone");
  assert.equal(await xc.transmitter.usedNonces(nonce), false);

  // 核對後重開，同一輪重新送出 settle
  await env.sync();
  r = await round({ bot: false });
  assert.equal(r.relayer.reopened, 1, j(r));
  assert.equal(r.relayer.settled, 1, j(r));
  const expected = amount - bps(amount, PLATFORM_BPS);
  assert.equal((await env.chainBalance("user2")) - before, expected, "credited exactly once");

  await env.sync();
  r = await round({ bot: false });
  assert.equal(r.relayer.finalized, 1, j(r));
  row = await xc.depositOf(burn.txHash);
  assert.deepEqual([row.status, row.outcome, row.settleFinal], ["COMPLETED", "DIRECT", true]);
  assert.equal((await view(row.id)).phase, "COMPLETED");
  await env.assertReconciled(assert);
});

test("保存的證明已失效（例如快速轉帳的證明過期）：丟棄並請 Circle 重新出具，取得新證明後完成", async () => {
  const amount = USDC(21);
  const before = await env.chainBalance("user2");
  xc.iris.state.stale = true;
  const burn = await xc.burn("user2", amount, { minFinalityThreshold: 1000, maxFee: 2100n });
  await xc.mineSource(2);

  // 三輪都無法送出（估算時即被 Circle 的合約拒絕；沒有交易上鏈）
  const senderNonce = await env.provider.getTransactionCount(env.address("sender"));
  for (let i = 0; i < 2; i++) await round({ bot: false });
  let row = await xc.depositOf(burn.txHash);
  assert.equal(row.attempts, 2);
  assert.ok(row.attestation, "still holding the stale proof");
  assert.match(row.lastError, /settle not accepted/);
  await round({ bot: false });
  row = await xc.depositOf(burn.txHash);
  assert.deepEqual([row.attempts, row.attestation, row.message, row.cctpNonce], [3, null, null, null], "stale proof dropped");
  assert.equal(xc.iris.state.reattestRequests, 1, "asked Circle to re-attest");
  assert.equal(await env.provider.getTransactionCount(env.address("sender")), senderNonce, "no transaction was broadcast");
  assert.equal(await env.chainBalance("user2"), before);
  // 內部錯誤字串不經公開端點外流
  assert.equal((await view(row.id)).lastError, undefined);

  // Circle 出具新的證明
  xc.iris.state.stale = false;
  const r = await round({ bot: false });
  assert.equal(r.relayer.settled, 1, j(r));
  row = await xc.depositOf(burn.txHash);
  assert.deepEqual([row.status, row.attempts, row.lastError], ["COMPLETED", 0, null]);
  assert.equal((await env.chainBalance("user2")) - before, amount - 2100n - bps(amount, PLATFORM_BPS));
  await env.sync();
  await round({ bot: false });
  await env.assertReconciled(assert);
});

test("來源鏈重組後交易重新被納入（log 序號改變）：沿用原本的列並照常墊付，不產生重複的入金", async () => {
  xc.iris.state.hold = true;
  const amount = USDC(22);
  const user = env.address("user");
  // 先備好餘額與授權，快照之後只有燒毀這一筆交易
  await env.send(xc.srcUsdcAs("owner").mint(user, amount));
  await env.send(xc.srcUsdcAs("user").approve(xc.src.tokenMessenger, amount));
  const snapshot = await xc.source.provider.send("evm_snapshot", []);
  const salt = ethers.hexlify(ethers.randomBytes(32));
  const receipt = await env.send(
    xc.srcMessengerAs("user").depositForBurnWithHook(
      amount, xc.LOCAL_DOMAIN, b32(xc.manifest.contracts.solver), xc.src.usdc, b32(xc.manifest.contracts.solver), 0n, 2000,
      ethers.AbiCoder.defaultAbiCoder().encode(["address", "bytes32"], [user, salt])
    )
  );
  const txHash = receipt.hash.toLowerCase();
  const raw = ethers.Transaction.from(await xc.source.provider.getTransaction(txHash)).serialized;
  const reg = await env.api("POST", "/crosschain/deposits", { sourceChainId: xc.SOURCE_CHAIN_ID, txHash });
  const id = reg.body.data[0].id;
  const firstLogIndex = (await xc.depositOf(txHash)).sourceLogIndex;

  // 重組：交易暫時不在主鏈上
  await xc.source.provider.send("evm_revert", [snapshot]);
  await xc.mineSource(6);
  await round();
  assert.equal((await xc.depositOf(txHash)).status, "REORGED");

  // 同一筆交易重新被納入另一個區塊，且前面多了一筆別的交易，log 序號因此不同
  await xc.source.provider.send("evm_setAutomine", [false]);
  try {
    // 較高的 gas 價格：排在同一個區塊內燒毀交易的前面
    const other = await xc.srcUsdcAs("owner").mint(env.address("other"), 1n, { gasPrice: ethers.parseUnits("500", "gwei") });
    await xc.source.provider.send("eth_sendRawTransaction", [raw]);
    await xc.mineSource(1);
    await other.wait();
  } finally {
    await xc.source.provider.send("evm_setAutomine", [true]);
  }
  const again = await xc.source.provider.getTransactionReceipt(txHash);
  assert.ok(again && again.status === 1, "the same transaction is back on the canonical chain");
  await xc.mineSource(2);

  const before = await env.chainBalance("user");
  const r = await round({ relayer: false });
  const rows = (await xc.deposits()).filter((d) => d.sourceTxHash === txHash);
  assert.equal(rows.length, 1, "no duplicate row for the re-included burn");
  assert.equal(rows[0].id, id, "the original row is reused, so the client keeps tracking it");
  assert.notEqual(rows[0].sourceLogIndex, firstLogIndex);
  assert.equal(r.bot.fronted, 1, j(r));
  assert.equal(rows[0].frontSkipReason, null);
  assert.equal((await env.chainBalance("user")) - before, amount - bps(amount, PLATFORM_BPS) - bps(amount, SPREAD_BPS));

  xc.iris.state.hold = false;
  await round();
  await env.sync();
  await round();
  assert.equal((await xc.depositOf(txHash)).status, "COMPLETED");
  await env.assertReconciled(assert);
});

test("Solver 事件的鏡像出問題不會阻擋任何帳戶的資金操作；超出範圍的金額不會變成死信", async () => {
  await env.registerProvider("provider2", 100_000000n);
  xc.iris.state.hold = true;
  const burn = await xc.burn("user", USDC(12));
  await xc.mineSource(2);
  const r = await round({ relayer: false });
  assert.equal(r.bot.fronted, 1, j(r));
  const row = await xc.depositOf(burn.txHash);

  // 讓 IntentFulfilled 的鏡像無法寫入（與既有列衝突），直到成為死信
  const receipt = await env.provider.getTransactionReceipt(row.frontTxHash);
  const log = receipt.logs.find((l) => l.address.toLowerCase() === xc.manifest.contracts.solver.toLowerCase());
  const poison = await env.prisma.solverEvent.create({
    data: { chainId: env.config.chain.chainId, kind: "POISON", txHash: row.frontTxHash, logIndex: log.index, blockNumber: 0n, blockTimestamp: new Date() },
  });
  await env.mine(2);
  for (let i = 0; i < 8; i++) await env.indexer.tick();
  const dead = await env.prisma.processedEvent.findMany({ where: { status: "DEAD" } });
  assert.equal(dead.length, 1);
  assert.equal(dead[0].eventName, "IntentFulfilled");
  assert.deepEqual(dead[0].accounts, [], "a Solver mirror gap does not name any account");
  assert.equal((await env.api("GET", "/meta")).body.indexer.status, "degraded");

  // 受益人與 Solver 的帳戶照常運作：入帳來自 Vault 的 Deposit 事件，已經套用
  await env.workers.outbox.drain();
  const issued = await env.issue("user", "provider2", USDC(1));
  assert.equal(issued.res.status, 200, j(issued.res.body));

  await env.prisma.solverEvent.delete({ where: { id: poison.id } });
  const retry = await env.api("POST", "/admin/dead-letters/" + dead[0].id + "/retry", {}, { "X-Admin-Api-Key": "test-admin-key" });
  assert.equal(retry.body.ok, true, j(retry.body));
  assert.equal((await env.prisma.solverEvent.findMany({ where: { intentId: row.intentId, kind: "FULFILLED" } })).length, 1);

  // 費率為 0 時，白名單 Solver 可以用極小的成本送出天文數字的 amount：鏡像把超出範圍的欄位留空，不成為死信
  await env.send(xc.solverAs("owner").setFees(0, 0));
  const huge = 2n ** 80n;
  const victim = env.address("provider");
  const victimBefore = await env.chainBalance("provider");
  await env.send(
    xc.solverAs("other").fulfillIntent({
      sourceDomain: xc.SOURCE_DOMAIN,
      messageSender: b32(victim),
      beneficiary: victim,
      amount: huge,
      maxFee: huge - 1n,
      salt: ethers.ZeroHash,
    })
  );
  await env.send(xc.solverAs("owner").setFees(10, 20));
  await env.sync();
  assert.equal((await env.chainBalance("provider")) - victimBefore, 1n);
  assert.equal((await env.prisma.processedEvent.count({ where: { status: "DEAD" } })), 0);
  const mirrored = await env.prisma.solverEvent.findFirst({ where: { beneficiary: victim, kind: "FULFILLED" }, orderBy: { id: "desc" } });
  assert.deepEqual([mirrored.amount, mirrored.userAmount], [null, 1n], "out-of-range amount is left empty, not truncated");
  assert.equal((await env.api("GET", "/meta")).body.indexer.gaps.count, 0);

  xc.iris.state.hold = false;
  await round();
  await env.sync();
  await round();
  await env.assertReconciled(assert);
});

test("啟動核對：來源鏈回報的 CCTP domain 與 manifest 不符時拒絕啟動", async () => {
  const crosschain = require("../../src/crosschain");
  const saved = env.config.crosschain.source.domain;
  assert.ok(await crosschain.verifyDeployment());
  // 位址相同但實際上是另一條鏈（Circle 的合約在各 EVM 鏈位址相同）：只比對位址檢查不出來
  await env.send(xc.solverAs("owner").setSourceDomain(3, b32(xc.src.tokenMessenger)));
  env.config.crosschain.source.domain = 3;
  try {
    await assert.rejects(crosschain.verifyDeployment(), /來源鏈 RPC 回報的 CCTP domain 是 0/);
  } finally {
    env.config.crosschain.source.domain = saved;
    await env.send(xc.solverAs("owner").setSourceDomain(3, ethers.ZeroHash));
  }
});

test("Solver 被移出白名單：已墊付的仍會報銷並可提走流動性；之後的入金改走標準路徑", async () => {
  xc.iris.state.hold = true;
  const amount = USDC(50);
  // 先前的測試留下一筆永遠不會報銷的墊付（沒有對應燒毀的 intent）：以這裡的 pending 為基準
  const pendingBefore = (await solverInfo()).pending;
  const pending = await xc.burn("user", amount);
  await xc.mineSource(2);
  let r = await round();
  assert.equal(r.bot.fronted, 1, j(r));
  const fronted = await solverInfo();

  await env.send(xc.solverAs("owner").removeSolver(xc.solverAddress));

  // 之後的入金：bot 不再墊付
  const later = await xc.burn("user2", amount);
  await xc.mineSource(2);
  r = await round();
  assert.equal(r.bot.fronted, 0, j(r));
  assert.equal((await xc.depositOf(later.txHash)).frontSkipReason, "SOLVER_NOT_AUTHORIZED");

  // 報銷不受影響
  xc.iris.state.hold = false;
  r = await round();
  assert.equal(r.relayer.settled, 2, j(r));
  const s = await solverInfo();
  assert.equal(s.pending, pendingBefore, "the fronted intent is reimbursed");
  assert.equal(s.liquidity, fronted.liquidity + amount);
  assert.equal((await xc.depositOf(pending.txHash)).outcome, "REIMBURSED");
  assert.equal((await xc.depositOf(later.txHash)).outcome, "DIRECT");

  // 被移除的 Solver 提走全部流動性
  const walletBefore = await env.read.usdc.balanceOf(xc.solverAddress);
  await env.send(xc.solverAs("other").withdrawLiquidity(s.liquidity));
  assert.equal((await env.read.usdc.balanceOf(xc.solverAddress)) - walletBefore, s.liquidity);
  assert.equal(await env.read.usdc.balanceOf(xc.manifest.contracts.solver), 0n);

  const cfg = await env.api("GET", "/crosschain/config");
  assert.equal(cfg.body.solver.available, false);
  assert.equal(cfg.body.solver.reason, "SOLVER_NOT_AUTHORIZED");

  // 治理事件（白名單變更）可見
  await env.sync();
  const gov = await env.prisma.governanceEvent.findMany({ where: { eventName: "SolverRemoved" } });
  assert.equal(gov.length, 1);
  await env.assertReconciled(assert);
});

test("全部入金結束後：每筆只入帳一次，Solver 合約沒有帳外餘額，Indexer 沒有缺口", async () => {
  const rows = await xc.deposits();
  const open = rows.filter((d) => !["COMPLETED", "REORGED", "UNSUPPORTED"].includes(d.status));
  assert.deepEqual(open.map((d) => d.status), []);
  assert.equal(await xc.solver.getUnaccounted(), 0n);
  const completed = rows.filter((d) => d.status === "COMPLETED");
  const nonces = completed.map((d) => d.cctpNonce);
  assert.equal(new Set(nonces).size, nonces.length, "each CCTP message settled once");
  for (const d of completed) assert.equal(await xc.transmitter.usedNonces(d.cctpNonce), true);
  const meta = await env.api("GET", "/meta");
  assert.equal(meta.body.indexer.gaps.count, 0);
  assert.equal(meta.body.indexer.status, "synced");
  await env.assertReconciled(assert);
});
