// E14：交易的重送、加價與放棄——以 anvil 的真實交易池驗證（第三輪審查 T-1～T-6、T-9；第四輪審查 U-2、U-3、U-5；第五輪審查 V-4～V-7；規格 v3 §17）
//
// anvil 關閉自動出塊（evm_setAutomine false），由測試決定何時出塊；交易池的行為（替換、移出、拒絕）都是 anvil 的真實行為：
//   - anvil_setNextBlockBaseFeePerGas：base fee 上漲，maxFee 不足的交易在出塊時被移出交易池，重送得到 "max fee per gas less than block base fee"
//   - anvil_dropTransaction：交易從交易池消失（節點重啟、被擠出）
//   - 同一把金鑰、同一個 nonce 的另一筆交易：取代（上鏈）或佔住交易池（anvil 只接受 maxFee 嚴格較高的替換）
//   - evm_setBlockGasLimit 低於交易的 gasLimit：anvil 以 "intrinsic gas too high -- tx.gas_limit > env.block.gas_limit" 明確拒絕
// anvil 做不出來的回應（reth／geth 的 "transaction underpriced"、"exceeds block gas limit" 等）以 RPC 代理注入 test/fixtures/node-errors.js 中附出處的字串。
//
// 每個情境都分別跑供應商 SDK 的自行結算（sdk/provider/settle.js）與 Gateway 的結算代送（settlementPoster）；
// G 是 Gasless 代送出金在 proof 已回收時的結案分支。每筆項目以鏈上的 SettlementItemApplied 事件核對只入帳一次。
//
// SDK 以注入的時鐘控制時間（limits.waitTimeoutMs = 0：每次呼叫只跑一輪）；Gateway 用真實時間，計時參數調到 1 秒。

"use strict";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { ethers } = require("ethers");
const { j } = require("./harness");
const { setup, teardown } = require("./crosschain-harness");
const { selfSettle } = require("../../sdk/provider/settle");
const { MemoryStore } = require("../../sdk/provider/store");
const nodeErrors = require("../fixtures/node-errors");
const txpool = require("../../sdk/common/txpool");

const USDC = (n) => BigInt(Math.round(n * 1e6));
const AMOUNT = 300000n;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let env;

before(async () => {
  env = await setup({ routers: true });
  await env.registerProvider("provider", 1000_000000n);
  await env.mintAndDeposit("user", USDC(200));
  await env.sync();
});
after(async () => teardown(env));

// ── 鏈與交易池 ──────────────────────────────

const automine = (on) => env.provider.send("evm_setAutomine", [on]);
const mine = () => env.provider.send("evm_mine", []);
const receipt = (hash) => env.provider.getTransactionReceipt(hash);
const tx = (raw) => ethers.Transaction.from(raw);
async function inPool(hash) {
  const t = await env.provider.send("eth_getTransactionByHash", [hash]);
  return !!t && t.blockNumber === null;
}
/** 鏈上 SettlementItemApplied 事件的筆數（整條鏈）：每張憑證必須恰好一筆 */
async function appliedEvents(macaroonIdHash) {
  const v = env.read.vault;
  return (await v.queryFilter(v.filters.SettlementItemApplied(macaroonIdHash), 0, "latest")).length;
}
async function assertCreditedOnce(ts) {
  for (const t of ts) {
    assert.equal(await env.read.vault.isSettled(t.macaroonIdHash), true, `settled ${t.macaroonId}`);
    assert.equal(await appliedEvents(t.macaroonIdHash), 1, `credited exactly once ${t.macaroonId}`);
  }
}

/** 已在 Gateway 鏈下結算的憑證，附回報時取得的證據包（含結算附署，階段一即可自行送鏈） */
async function tickets(n) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const t = await env.issue("user", "provider", AMOUNT);
    assert.equal(t.res.status, 200, j(t.res.body));
    const r = await env.report("provider", t.res.body.macaroonId, t.res.body.macaroonIdHash, AMOUNT);
    assert.equal(r.status, 200, j(r.body));
    out.push({ ...t.res.body, evidence: r.body.evidence });
  }
  return out;
}

/** 每個情境結束時：交易池清空、恢復自動出塊與區塊 gas 上限、移除注入的故障 */
async function cleanup() {
  env.faults.rules.length = 0;
  await env.provider.send("anvil_dropAllTransactions", []);
  await env.provider.send("evm_setBlockGasLimit", [ethers.toQuantity(30_000_000)]);
  await automine(true);
  // 失敗的情境（例如在舊程式上）可能留下 Gateway 的在途交易：標為 DROPPED、項目放回佇列，不影響後面的情境
  const open = await env.prisma.settlementTx.findMany({ where: { status: { in: ["PENDING", "SENDING"] } }, include: { items: true } });
  for (const s of open) {
    await env.prisma.settlementTx.update({ where: { id: s.id }, data: { status: "DROPPED", error: "test cleanup" } });
    await env.prisma.macaroonTicket.updateMany({ where: { macaroonId: { in: s.items.map((i) => i.macaroonId) }, onChainStatus: "SENDING" }, data: { onChainStatus: "QUEUED" } });
  }
  await env.sync();
}

/** 同一把金鑰、同一個 nonce 的另一筆交易（轉給自己 0 元），手續費為 v 的 num/den 倍 */
async function sameNonceTx(wallet, v, num, den) {
  const t = tx(v.raw);
  return wallet.signTransaction({
    to: wallet.address,
    value: 0n,
    nonce: t.nonce,
    gasLimit: 21000n,
    chainId: t.chainId,
    type: 2,
    maxFeePerGas: (t.maxFeePerGas * num) / den,
    maxPriorityFeePerGas: (t.maxPriorityFeePerGas * num) / den,
  });
}

/** 讓下一個區塊的 base fee 變成 baseFee，出一個空塊（池中只有 keep 以外的交易時才安全），把手續費行情推到新的水準 */
async function setBaseFee(baseFee) {
  await env.provider.send("anvil_setNextBlockBaseFeePerGas", [ethers.toQuantity(baseFee)]);
  await mine();
}

// ── 供應商 SDK ──────────────────────────────

const SDK_LIMITS = { waitTimeoutMs: 0, bumpAfterSeconds: 60, rebroadcastMs: 0, replacedGraceMs: 30_000, absentRecheckMs: 10_000, maxRejections: 2 };
const STORE_ID = "0x" + "e1".repeat(32);

/** 與 sdk/provider/index.js 的 pendingTx store 相同的介面：以 _v 比較後寫入；每個「行程」各自一個 */
function casPendingTx(store) {
  let seen = 0;
  return {
    async load() {
      const r = await store.get(STORE_ID);
      seen = r ? r._v || 0 : 0;
      return r && !r.cleared ? r : null;
    },
    async save(rec) {
      const next = { ...rec, _v: seen };
      await store.put(STORE_ID, next);
      seen = next._v;
      rec._v = seen;
    },
    async clear() {
      const next = { cleared: true, _v: seen };
      await store.put(STORE_ID, next);
      seen = next._v;
    },
  };
}

/** 付 gas 的帳戶經 RPC 代理連到 anvil（才能注入節點的回應）；時鐘由測試推進 */
function sdkRunner(name = "other") {
  const provider = new ethers.JsonRpcProvider(env.proxy.url, 31337, { staticNetwork: true, cacheTimeout: -1 });
  const wallet = new ethers.Wallet(env.keys[env.ROLE[name]], provider);
  const store = new MemoryStore();
  const clock = { t: Date.now() };
  const main = casPendingTx(store);
  const run = (evidences, limits = {}, pendingTx = main) =>
    selfSettle({ wallet, evidences, pendingTx, nowMs: () => clock.t, sleep: async () => {}, limits: { ...SDK_LIMITS, ...limits } });
  const record = async () => {
    const r = await store.get(STORE_ID);
    return r && !r.cleared ? r : null;
  };
  return { provider, wallet, store, clock, main, process: () => casPendingTx(store), run, record };
}
const versionsOf = (rec) => rec.versions.map((v) => ({ hash: v.hash, raw: v.raw, broadcasts: v.broadcasts }));

test("A SDK：base fee 上漲、在途的版本被移出交易池 → 加價 → 只有一個版本上鏈；每筆只入帳一次", async () => {
  const s = sdkRunner();
  const ts = await tickets(2);
  const ev = ts.map((t) => t.evidence);
  await automine(false);
  try {
    let out = await s.run(ev);
    assert.ok(out.pending, j(out));
    const [v1] = versionsOf(await s.record());
    assert.ok(await inPool(v1.hash));

    await setBaseFee(tx(v1.raw).maxFeePerGas * 4n);
    assert.equal(await inPool(v1.hash), false, "anvil evicts the version whose maxFee is below the base fee");

    s.clock.t += 61_000;
    out = await s.run(ev);
    const vs = versionsOf(await s.record());
    assert.equal(vs.length, 2, j(vs));
    assert.ok(await inPool(vs[1].hash), "the bumped version is in the pool");

    await mine();
    out = await s.run(ev);
    assert.equal(out.applied, 2, j(out));
    assert.equal(await s.record(), null);
    const mined = (await Promise.all(vs.map((v) => receipt(v.hash)))).filter(Boolean);
    assert.deepEqual(mined.map((r) => r.hash), [vs[1].hash], "exactly one version was mined");
  } finally {
    await cleanup();
  }
  await assertCreditedOnce(ts);
});

test("B SDK（T-1）：替換被 anvil 以 replacement transaction underpriced 拒絕後，下一次加價以簽過的最高版本為基準，新版本進入交易池並上鏈", async () => {
  const s = sdkRunner();
  const ts = await tickets(1);
  const ev = ts.map((t) => t.evidence);
  await automine(false);
  let x;
  try {
    await s.run(ev);
    const [v1] = versionsOf(await s.record());
    // 同一把金鑰、同一個 nonce、手續費 1.3 倍的交易佔住交易池（例如另一個共用金鑰的行程送出的）
    x = await sameNonceTx(s.wallet, v1, 13n, 10n);
    await env.provider.send("eth_sendRawTransaction", [x]);
    const xHash = ethers.keccak256(x);
    assert.equal(await inPool(xHash), true);
    assert.equal(await inPool(v1.hash), false);

    // 加價到 1.2 倍：低於池中的 1.3 倍 → anvil 拒絕
    s.clock.t += 61_000;
    await s.run(ev);
    let vs = versionsOf(await s.record());
    assert.equal(vs.length, 2, j(vs));
    assert.equal(await inPool(vs[1].hash), false, "rejected by the node");
    assert.equal(await inPool(xHash), true);

    // 下一次加價：基準是簽過的最高版本（1.2 倍），不是被拒之前的版本；新版本超過池中的交易
    s.clock.t += 61_000;
    await s.run(ev);
    const rec = await s.record();
    vs = versionsOf(rec);
    assert.equal(vs.length, 3, `a new version above the highest signed one (T-1): ${j(vs.map((v) => v.hash))}`);
    assert.ok(tx(vs[2].raw).maxFeePerGas >= (tx(vs[1].raw).maxFeePerGas * 12n) / 10n);
    assert.ok(await inPool(vs[2].hash), "the new version replaced the other transaction in the pool");
    assert.equal(await inPool(xHash), false);
    // 被拒的那一次以 anvil 的原始訊息記錄，分類為 replacement-underpriced
    const b = (vs[1].broadcasts || []).find((x) => x.result === "replacement-underpriced");
    assert.ok(b && /replacement transaction underpriced/.test(b.error), j(vs[1]));

    await mine();
    const out = await s.run(ev);
    assert.equal(out.applied, 1, j(out));
    assert.equal(await receipt(xHash), null);
  } finally {
    await cleanup();
  }
  await assertCreditedOnce(ts);
});

test("B2 SDK（T-3）：重送得到 reth 的 transaction underpriced（低於節點最低價格，不是替換價格不足）→ 不等計時立即加價", async () => {
  const s = sdkRunner();
  const ts = await tickets(1);
  const ev = ts.map((t) => t.evidence);
  const below = nodeErrors.find("reth", "below-minimum", /^transaction underpriced$/);
  await automine(false);
  try {
    await s.run(ev);
    const [v1] = versionsOf(await s.record());
    env.faults.rules.push({ method: "eth_sendRawTransaction", mode: "error", code: below.code, message: below.message, times: 1 });
    s.clock.t += 1_000; // 加價的計時（60 秒）還沒到
    await s.run(ev);
    const vs = versionsOf(await s.record());
    assert.equal(vs.length, 2, `below-minimum price bumps right away: ${j(vs.map((v) => v.broadcasts))}`);
    assert.ok(await inPool(vs[1].hash));
    assert.ok((vs[0].broadcasts || []).some((x) => x.result === "below-minimum" && x.error.includes(below.message)), j(vs[0]));
    assert.ok(tx(vs[1].raw).maxFeePerGas >= (tx(v1.raw).maxFeePerGas * 12n) / 10n);

    await mine();
    assert.equal((await s.run(ev)).applied, 1);
  } finally {
    await cleanup();
  }
  await assertCreditedOnce(ts);
});

test("C SDK：在途的最高版本從交易池消失 → 重送手續費最高的版本 → 上鏈", async () => {
  const s = sdkRunner();
  const ts = await tickets(1);
  const ev = ts.map((t) => t.evidence);
  await automine(false);
  try {
    await s.run(ev);
    s.clock.t += 61_000;
    await s.run(ev);
    const vs = versionsOf(await s.record());
    assert.equal(vs.length, 2);
    assert.equal(await inPool(vs[1].hash), true);
    await env.provider.send("anvil_dropTransaction", [vs[1].hash]);
    assert.equal(await inPool(vs[0].hash), false);
    assert.equal(await inPool(vs[1].hash), false);

    s.clock.t += 1_000;
    await s.run(ev);
    assert.equal(await inPool(vs[1].hash), true, "the highest version is broadcast again");
    assert.equal(versionsOf(await s.record()).length, 2, "no new version needed");
    await mine();
    assert.equal((await s.run(ev)).applied, 1);
    assert.ok(await receipt(vs[1].hash));
  } finally {
    await cleanup();
  }
  await assertCreditedOnce(ts);
});

test("D SDK：nonce 被同一把金鑰的另一筆交易用掉 → 寬限期後再查一次收據才判定被取代 → 項目重新預檢、以新的交易上鏈，不重複付款", async () => {
  const s = sdkRunner();
  const ts = await tickets(1);
  const ev = ts.map((t) => t.evidence);
  await automine(false);
  try {
    await s.run(ev);
    const [v1] = versionsOf(await s.record());
    const x = await sameNonceTx(s.wallet, v1, 2n, 1n);
    await env.provider.send("eth_sendRawTransaction", [x]);
    await mine();
    assert.equal((await receipt(ethers.keccak256(x))).status, 1);

    // 第一次觀察到 nonce 已用、沒有收據：只記下時間，不判定
    s.clock.t += 1_000;
    let out = await s.run(ev);
    assert.ok(await s.record(), "not judged replaced before the grace period");
    assert.ok(out.pending, j(out));

    // 寬限期後再查一次收據仍沒有：判定被取代，項目下一輪重新預檢
    s.clock.t += 31_000;
    out = await s.run(ev);
    assert.equal(await s.record(), null, j(out));
    assert.ok(out.items.every((i) => /re-check/.test(i.reason || "")), j(out.items));

    s.clock.t += 1_000;
    out = await s.run(ev);
    assert.ok(out.pending, "a new transaction with the next nonce");
    const [n1] = versionsOf(await s.record());
    assert.equal(tx(n1.raw).nonce, tx(v1.raw).nonce + 1);
    await mine();
    assert.equal((await s.run(ev)).applied, 1);
  } finally {
    await cleanup();
  }
  await assertCreditedOnce(ts);
});

test("D2 SDK：自己的版本已上鏈，但節點的收據落後（nonce 已用、收據暫時查不到）→ 寬限期內不判定被取代，之後以收據結案", async () => {
  const s = sdkRunner();
  const ts = await tickets(1);
  const ev = ts.map((t) => t.evidence);
  await automine(false);
  let lagging = false;
  try {
    await s.run(ev);
    const [v1] = versionsOf(await s.record());
    await mine();
    assert.equal((await receipt(v1.hash)).status, 1);
    lagging = true;
    env.faults.rules.push({ method: "eth_getTransactionReceipt", match: (p) => lagging && String(p[0]).toLowerCase() === v1.hash.toLowerCase(), mode: "null" });

    s.clock.t += 1_000;
    const out1 = await s.run(ev);
    assert.ok(await s.record(), `not judged replaced while the node lags: ${j(out1.items)}`);
    lagging = false;
    s.clock.t += 31_000;
    const out = await s.run(ev);
    assert.equal(out.applied, 1, j(out));
    assert.deepEqual(out.txs.map((t) => t.hash), [v1.hash]);
  } finally {
    await cleanup();
  }
  await assertCreditedOnce(ts);
});

test("E SDK（U-2）：曾被接受的版本被移出交易池後，節點一直明確拒絕、兩次相隔的檢查都不在交易池 → 期限之前不放棄（可能仍在別的節點的交易池）；原因排除後照常上鏈", async () => {
  const s = sdkRunner();
  const ts = await tickets(1);
  const ev = ts.map((t) => t.evidence);
  await automine(false);
  try {
    await s.run(ev); // v1 被接受（進入交易池）
    const [v1] = versionsOf(await s.record());
    await env.provider.send("anvil_dropTransaction", [v1.hash]);
    // 區塊 gas 上限低於這筆交易的 gasLimit：anvil 每次重送都明確拒絕
    await env.provider.send("evm_setBlockGasLimit", [ethers.toQuantity(tx(v1.raw).gasLimit - 1n)]);

    let out;
    const alerts = [];
    for (const dt of [1_000, 1_000, 1_000, 10_000, 10_000]) {
      s.clock.t += dt; // 總共 23 秒：還不到加價的 60 秒
      out = await s.run(ev);
      alerts.push(...out.alerts);
    }
    const rec = await s.record();
    assert.ok(rec, `not abandoned: ${j(alerts)}`);
    assert.ok(!alerts.some((a) => a.type === "inflight_abandoned"), j(alerts));
    assert.ok(rec.rejections >= 2, `rejected repeatedly (${rec.rejections})`);
    assert.ok(rec.versions[0].broadcasts.some((b) => b.result === "rejected" && /intrinsic gas too high/.test(b.error)), j(rec.versions[0]));
    assert.equal(rec.versions.length, 1, "explicit rejections are not a fee problem: no bump");

    await env.provider.send("evm_setBlockGasLimit", [ethers.toQuantity(30_000_000)]);
    s.clock.t += 1_000;
    await s.run(ev); // 重送同一個版本，重新進入交易池
    await mine();
    assert.equal((await s.run(ev)).applied, 1);
    assert.equal((await receipt(v1.hash)).status, 1, "the same transaction was mined");
  } finally {
    await cleanup();
  }
  await assertCreditedOnce(ts);
});

test("E SDK：節點從一開始就一直明確拒絕（從未被接受）、兩次相隔的檢查都不在交易池 → 才放棄；項目重新預檢，下一批上鏈", async () => {
  const s = sdkRunner();
  const ts = await tickets(1);
  const ev = ts.map((t) => t.evidence);
  const reject = nodeErrors.find("reth", "rejected", /^exceeds block gas limit$/);
  await automine(false);
  env.faults.rules.push({ method: "eth_sendRawTransaction", mode: "error", code: reject.code, message: reject.message });
  try {
    let out = await s.run(ev);
    const [v1] = versionsOf(await s.record());
    for (let i = 0; i < 3; i++) {
      s.clock.t += 1_000;
      out = await s.run(ev);
    }
    const rec = await s.record();
    assert.ok(rec, `not abandoned before the second pool check: ${j(out.alerts)}`);
    assert.ok(rec.versions[0].broadcasts.every((b) => b.result === "rejected"), j(rec.versions[0]));

    s.clock.t += 10_000;
    out = await s.run(ev);
    assert.equal(await s.record(), null, "abandoned");
    assert.ok(out.alerts.some((a) => a.type === "inflight_abandoned"), j(out.alerts));
    assert.ok(out.items.every((i) => /abandoned/.test(i.reason || "")), j(out.items));

    env.faults.rules.length = 0;
    s.clock.t += 1_000;
    out = await s.run(ev);
    const [n1] = versionsOf(await s.record());
    assert.equal(tx(n1.raw).nonce, tx(v1.raw).nonce, "the nonce was never used: the next batch reuses it");
    await mine();
    assert.equal((await s.run(ev)).applied, 1);
    // 重新預檢後組出的交易可能與放棄的那一筆逐位元組相同（同樣的項目、nonce 與行情）：上鏈的就是新的這一批
    assert.equal((await receipt(n1.hash)).status, 1);
  } finally {
    await cleanup();
  }
  await assertCreditedOnce(ts);
});

test("E2 SDK（T-4）：一直被明確拒絕、但版本仍在交易池（例如負載平衡後面的另一個節點拒絕）→ 不放棄、不另送一批；之後照常上鏈", async () => {
  const s = sdkRunner();
  const ts = await tickets(1);
  const ev = ts.map((t) => t.evidence);
  const reject = nodeErrors.find("reth", "rejected", /^exceeds block gas limit$/);
  await automine(false);
  try {
    await s.run(ev);
    const [v1] = versionsOf(await s.record());
    env.faults.rules.push({ method: "eth_sendRawTransaction", mode: "error", code: reject.code, message: reject.message });
    let out;
    for (let i = 0; i < 5; i++) {
      s.clock.t += 11_000; // 總共 55 秒：還不到加價的 60 秒
      out = await s.run(ev);
    }
    assert.ok(await s.record(), `still in flight: ${j(out.alerts)}`);
    assert.ok(out.pending);
    assert.equal(await inPool(v1.hash), true);
    env.faults.rules.length = 0;
    const nonceBefore = await env.provider.getTransactionCount(s.wallet.address, "latest");
    await mine();
    out = await s.run(ev);
    assert.equal(out.applied, 1, j(out));
    assert.equal(await env.provider.getTransactionCount(s.wallet.address, "latest"), nonceBefore + 1, "no second transaction for the same items");
  } finally {
    await cleanup();
  }
  await assertCreditedOnce(ts);
});

test("E3 SDK：付 gas 的帳戶沒有 ETH（anvil：Insufficient funds）→ 告警並寫明原因、繼續重試、不計入放棄、不加價（U-5）；補足後以第一版的手續費上鏈", async () => {
  const s = sdkRunner("provider2");
  const ts = await tickets(1);
  const ev = ts.map((t) => t.evidence);
  const balance = await env.provider.getBalance(s.wallet.address);
  await automine(false);
  try {
    await env.provider.send("anvil_setBalance", [s.wallet.address, "0x0"]);
    let out = await s.run(ev);
    const alerts = [...out.alerts];
    for (let i = 0; i < 6; i++) {
      s.clock.t += 61_000; // 每次都超過加價的 60 秒：餘額不足不是手續費的問題，不加價
      out = await s.run(ev);
      alerts.push(...out.alerts);
    }
    const rec = await s.record();
    assert.ok(rec, `not abandoned: ${j(alerts)}`);
    assert.equal(rec.versions.length, 1, `no bumped versions while the gas account could not pay (${rec.versions.length})`);
    assert.ok(alerts.some((a) => a.type === "insufficient_funds" && a.reason.includes(s.wallet.address)), j(alerts));
    assert.ok(!alerts.some((a) => a.type === "inflight_abandoned"));
    assert.ok(rec.versions[0].broadcasts.some((b) => b.result === "insufficient-funds" && /Insufficient funds for gas \* price \+ value/.test(b.error)), j(rec.versions[0]));

    await env.provider.send("anvil_setBalance", [s.wallet.address, ethers.toQuantity(balance)]);
    s.clock.t += 1_000;
    await s.run(ev);
    await mine();
    assert.equal((await s.run(ev)).applied, 1);
    assert.equal((await receipt(rec.versions[0].hash)).status, 1, "the first version (its fee, not the cap) was mined");
  } finally {
    await env.provider.send("anvil_setBalance", [s.wallet.address, ethers.toQuantity(balance)]);
    await cleanup();
  }
  await assertCreditedOnce(ts);
});

test("F SDK（T-9）：兩個行程共用同一個 store、同時判定要加價 → 只有一方建立新版本（比較後寫入），另一方重新讀取後不再建立；只有一筆上鏈", async () => {
  const s = sdkRunner();
  const ts = await tickets(1);
  const ev = ts.map((t) => t.evidence);
  await automine(false);
  try {
    await s.run(ev);
    const a = s.process();
    const b = s.process();
    s.clock.t += 61_000;
    const outs = await Promise.all([s.run(ev, {}, a), s.run(ev, {}, b)]);
    const vs = versionsOf(await s.record());
    assert.equal(vs.length, 2, `one new version in total: ${j(vs.map((v) => v.hash))} ${j(outs.map((o) => o.alerts))}`);
    assert.ok(await inPool(vs[1].hash));
    await mine();
    const block = await env.provider.getBlock("latest");
    assert.deepEqual(block.transactions, [vs[1].hash], "only the saved version was ever broadcast and mined");
    // 兩個行程都看到同一張收據（各自回報同一個事實）；紀錄只清除一次，鏈上只入帳一次（見下方的事件核對）
    const done = await Promise.all([s.run(ev, {}, a), s.run(ev, {}, b)]);
    for (const o of done) assert.ok(o.items.every((i) => i.final && (i.applied === true || /already settled/.test(i.reason))), j(o.items));
    assert.equal(await s.record(), null);
  } finally {
    await cleanup();
  }
  await assertCreditedOnce(ts);
});

test("T-6 SDK：替換交易被拒之後，下一個版本要等滿加價間隔（從最後一個版本的建立時間起算），即使行情又變了", async () => {
  const s = sdkRunner();
  const ts = await tickets(1);
  const ev = ts.map((t) => t.evidence);
  await automine(false);
  try {
    await s.run(ev);
    const [v1] = versionsOf(await s.record());
    const x = await sameNonceTx(s.wallet, v1, 13n, 10n);
    await env.provider.send("eth_sendRawTransaction", [x]);
    s.clock.t += 61_000;
    await s.run(ev); // v2（1.2 倍）被拒
    assert.equal(versionsOf(await s.record()).length, 2);

    // 行情上漲到超過 v1 的 1.2 倍（出一個 base fee 較高的空塊；暫時移出佔位的交易，之後放回，它的手續費仍高於新的 base fee）
    const xHash = ethers.keccak256(x);
    await env.provider.send("anvil_dropTransaction", [xHash]);
    const head = await env.provider.getBlock("latest");
    await setBaseFee((head.baseFeePerGas * 6n) / 5n + tx(v1.raw).maxPriorityFeePerGas);
    await env.provider.send("eth_sendRawTransaction", [x]);
    assert.equal(await inPool(xHash), true);

    s.clock.t += 1_000; // 距離 v1 已超過 60 秒，但距離被拒的 v2 只有 1 秒
    await s.run(ev);
    assert.equal(versionsOf(await s.record()).length, 2, "no new version right after a rejected bump");

    s.clock.t += 60_000;
    await s.run(ev);
    const vs = versionsOf(await s.record());
    assert.equal(vs.length, 3);
    assert.ok(await inPool(vs[2].hash));
    await mine();
    assert.equal((await s.run(ev)).applied, 1);
  } finally {
    await cleanup();
  }
  await assertCreditedOnce(ts);
});

// ── Gateway 的結算代送 ───────────────────────

const GW_KEYS = ["feeBumpAfterMs", "txTimeoutMs", "rebroadcastMs", "replacedGraceMs", "absentRecheckMs", "maxRejections", "batchSize", "maxBatchesPerRun", "revertHoldMs"];
/** Gateway 的計時調到 1 秒（真實時間）；每次 runOnce 只跑一輪（waitMs = 0） */
async function withGateway(overrides, fn) {
  const s = env.config.settlement;
  const saved = Object.fromEntries(GW_KEYS.map((k) => [k, s[k]]));
  Object.assign(s, { feeBumpAfterMs: 3_600_000, txTimeoutMs: 0, rebroadcastMs: 0, replacedGraceMs: 1_000, absentRecheckMs: 1_000, maxRejections: 2 }, overrides);
  try {
    await fn();
  } finally {
    Object.assign(s, saved);
  }
}
const gw = () => env.workers.settlement.runOnce({ waitMs: 0 });
const latestStx = () => env.prisma.settlementTx.findFirst({ orderBy: { createdAt: "desc" } });
const stxOf = (id) => env.prisma.settlementTx.findUnique({ where: { id } });
/** 一筆 SettlementTx 的所有已簽版本（新的 txState 或舊的 txHash＋replacements） */
async function gwVersions(id) {
  const s = await stxOf(id);
  if (s.txState && Array.isArray(s.txState.versions) && s.txState.versions.length) return s.txState.versions.map((v) => ({ hash: v.hash, raw: v.raw, broadcasts: v.broadcasts }));
  return [{ hash: s.txHash, raw: s.rawTx }, ...(Array.isArray(s.replacements) ? s.replacements : []).map((r) => ({ hash: r.txHash, raw: r.rawTx }))];
}
const sender = () => new ethers.Wallet(env.keys[env.ROLE.sender], env.provider);
async function assertPosted(ts) {
  await env.sync();
  for (const t of ts) {
    assert.equal((await env.ticket(t.macaroonId)).onChainStatus, "POSTED", t.macaroonId);
    assert.equal(await env.prisma.ledgerOp.count({ where: { kind: "posted", refId: t.macaroonId } }), 1);
  }
  await assertCreditedOnce(ts);
}

test("A Gateway：base fee 上漲、在途的版本被移出交易池 → 加價 → 只有一個版本上鏈；每筆只入帳一次", async () => {
  const ts = await tickets(2);
  await withGateway({ feeBumpAfterMs: 1_000 }, async () => {
    await automine(false);
    try {
      await gw();
      const stx = await latestStx();
      const [v1] = await gwVersions(stx.id);
      assert.ok(await inPool(v1.hash));
      await setBaseFee(tx(v1.raw).maxFeePerGas * 4n);
      assert.equal(await inPool(v1.hash), false);

      await sleep(1_100);
      await gw();
      const vs = await gwVersions(stx.id);
      assert.equal(vs.length, 2, j(vs.map((v) => v.hash)));
      assert.ok(await inPool(vs[1].hash));

      await mine();
      await gw();
      const done = await stxOf(stx.id);
      assert.equal(done.status, "MINED", j(done));
      assert.equal(done.txHash, vs[1].hash);
      const mined = (await Promise.all(vs.map((v) => receipt(v.hash)))).filter(Boolean);
      assert.equal(mined.length, 1);
    } finally {
      await cleanup();
    }
  });
  await assertPosted(ts);
});

test("B Gateway（T-1）：替換被 anvil 以 replacement transaction underpriced 拒絕後，下一次加價以簽過的最高版本為基準，新版本進入交易池並上鏈", async () => {
  const ts = await tickets(1);
  await withGateway({ feeBumpAfterMs: 1_000 }, async () => {
    await automine(false);
    try {
      await gw();
      const stx = await latestStx();
      const [v1] = await gwVersions(stx.id);
      const x = await sameNonceTx(sender(), v1, 13n, 10n);
      await env.provider.send("eth_sendRawTransaction", [x]);
      const xHash = ethers.keccak256(x);
      assert.equal(await inPool(v1.hash), false);

      await sleep(1_100);
      await gw();
      let vs = await gwVersions(stx.id);
      assert.equal(vs.length, 2);
      assert.equal(await inPool(vs[1].hash), false, "rejected by the node");

      await sleep(1_100);
      await gw();
      vs = await gwVersions(stx.id);
      assert.equal(vs.length, 3, `a new version above the highest signed one (T-1): ${j(vs.map((v) => v.hash))}`);
      assert.ok(tx(vs[2].raw).maxFeePerGas >= (tx(vs[1].raw).maxFeePerGas * 12n) / 10n);
      assert.ok(await inPool(vs[2].hash));
      assert.equal(await inPool(xHash), false);
      const b = (vs[1].broadcasts || []).find((x) => x.result === "replacement-underpriced");
      assert.ok(b && /replacement transaction underpriced/.test(b.error), j(vs[1]));

      await mine();
      await gw();
      const done = await stxOf(stx.id);
      assert.equal(done.status, "MINED");
      assert.equal(done.txHash, vs[2].hash);
      assert.equal(await receipt(xHash), null);
    } finally {
      await cleanup();
    }
  });
  await assertPosted(ts);
});

test("B2 Gateway（T-3）：重送得到 reth 的 transaction underpriced（低於節點最低價格）→ 不等計時立即加價", async () => {
  const ts = await tickets(1);
  const below = nodeErrors.find("reth", "below-minimum", /^transaction underpriced$/);
  await withGateway({}, async () => {
    await automine(false);
    try {
      await gw();
      const stx = await latestStx();
      env.faults.rules.push({ method: "eth_sendRawTransaction", mode: "error", code: below.code, message: below.message, times: 1 });
      await gw();
      const vs = await gwVersions(stx.id);
      assert.equal(vs.length, 2, "below-minimum price bumps right away (the bump interval is one hour here)");
      assert.ok(await inPool(vs[1].hash));
      assert.ok((vs[0].broadcasts || []).some((x) => x.result === "below-minimum" && x.error.includes(below.message)), j(vs[0]));
      await mine();
      await gw();
      assert.equal((await stxOf(stx.id)).status, "MINED");
    } finally {
      await cleanup();
    }
  });
  await assertPosted(ts);
});

test("C Gateway：在途的最高版本從交易池消失 → 重送手續費最高的版本 → 上鏈", async () => {
  const ts = await tickets(1);
  await withGateway({ feeBumpAfterMs: 1_000 }, async () => {
    await automine(false);
    try {
      await gw();
      const stx = await latestStx();
      await sleep(1_100);
      await gw();
      const vs = await gwVersions(stx.id);
      assert.equal(vs.length, 2);
      await env.provider.send("anvil_dropTransaction", [vs[1].hash]);
      env.config.settlement.feeBumpAfterMs = 3_600_000;
      await gw();
      assert.equal(await inPool(vs[1].hash), true, "the highest version is broadcast again");
      assert.equal((await gwVersions(stx.id)).length, 2);
      await mine();
      await gw();
      const done = await stxOf(stx.id);
      assert.equal(done.status, "MINED");
      assert.equal(done.txHash, vs[1].hash);
    } finally {
      await cleanup();
    }
  });
  await assertPosted(ts);
});

test("D Gateway：nonce 被同一把金鑰的另一筆交易用掉 → 寬限期後再查一次收據才判定 DROPPED → 項目重新排入、以新的交易上鏈，不重複扣款", async () => {
  const ts = await tickets(1);
  await withGateway({}, async () => {
    await automine(false);
    try {
      await gw();
      const stx = await latestStx();
      const [v1] = await gwVersions(stx.id);
      const x = await sameNonceTx(sender(), v1, 2n, 1n);
      await env.provider.send("eth_sendRawTransaction", [x]);
      await mine();

      await gw();
      assert.equal((await stxOf(stx.id)).status, "SENDING", "not judged dropped before the grace period");
      assert.equal(await env.prisma.settlementTx.count({ where: { createdAt: { gt: stx.createdAt } } }), 0, "no new batch while the outcome is undecided");

      await sleep(1_100);
      await gw();
      const dropped = await stxOf(stx.id);
      assert.equal(dropped.status, "DROPPED", j(dropped));
      assert.equal((await latestStx()).id, stx.id, "V-6: no new batch in the run that judged the transaction replaced");
      await gw();
      const next = await latestStx();
      assert.notEqual(next.id, stx.id, "the requeued item goes out in a new transaction in the next run");
      assert.equal(next.txNonce, stx.txNonce + 1);
      await mine();
      await gw();
      assert.equal((await stxOf(next.id)).status, "MINED");
    } finally {
      await cleanup();
    }
  });
  await assertPosted(ts);
});

test("D2 Gateway：自己的版本已上鏈，但節點的收據落後 → 寬限期內不判為 DROPPED，之後以收據結案（MINED），項目不重新排入", async () => {
  const ts = await tickets(1);
  let lagging = false;
  await withGateway({}, async () => {
    await automine(false);
    try {
      await gw();
      const stx = await latestStx();
      await mine();
      assert.equal((await receipt(stx.txHash)).status, 1);
      lagging = true;
      const h = stx.txHash.toLowerCase();
      env.faults.rules.push({ method: "eth_getTransactionReceipt", match: (p) => lagging && String(p[0]).toLowerCase() === h, mode: "null" });
      await gw();
      assert.equal((await stxOf(stx.id)).status, "SENDING", "not judged dropped while the node lags");
      lagging = false;
      await sleep(1_100);
      await gw();
      const done = await stxOf(stx.id);
      assert.equal(done.status, "MINED", j(done));
      assert.equal(await env.prisma.settlementTx.count({ where: { status: "DROPPED", createdAt: { gte: stx.createdAt } } }), 0);
    } finally {
      await cleanup();
    }
  });
  await assertPosted(ts);
});

test("E Gateway（U-2）：曾被接受的版本被移出交易池後一直被明確拒絕、兩次相隔的檢查都不在交易池 → 期限之前不放棄（SENDING）、不另送一批；原因排除後照常上鏈", async () => {
  const ts = await tickets(1);
  await withGateway({}, async () => {
    await automine(false);
    try {
      await gw();
      const stx = await latestStx();
      const [v1] = await gwVersions(stx.id);
      await env.provider.send("anvil_dropTransaction", [v1.hash]);
      await env.provider.send("evm_setBlockGasLimit", [ethers.toQuantity(tx(v1.raw).gasLimit - 1n)]);
      for (let i = 0; i < 3; i++) await gw();
      await sleep(1_100);
      await gw();
      await gw();
      const kept = await stxOf(stx.id);
      assert.equal(kept.status, "SENDING", `not abandoned: ${j({ status: kept.status, error: kept.error })}`);
      assert.ok(kept.txState.rejections >= 2, `rejected repeatedly (${kept.txState.rejections})`);
      assert.ok(kept.txState.versions[0].broadcasts.some((b) => b.result === "rejected" && /intrinsic gas too high/.test(b.error)), j(kept.txState.versions[0]));
      assert.equal((await latestStx()).id, stx.id, "no second batch for the same items");

      await env.provider.send("evm_setBlockGasLimit", [ethers.toQuantity(30_000_000)]);
      await gw(); // 重送同一個版本，重新進入交易池
      await mine();
      await gw();
      const mined = await stxOf(stx.id);
      assert.equal(mined.status, "MINED");
      assert.equal(mined.txHash, v1.hash);
    } finally {
      await cleanup();
    }
  });
  await assertPosted(ts);
});

test("E Gateway（V-6）：節點從一開始就一直明確拒絕（從未被接受）、兩次相隔的檢查都不在交易池 → 放棄（DROPPED，註明原因）；放棄的那一輪不送新批次，下一輪以同一個 nonce 上鏈", async () => {
  const ts = await tickets(1);
  const reject = nodeErrors.find("reth", "rejected", /^exceeds block gas limit$/);
  await withGateway({}, async () => {
    await automine(false);
    env.faults.rules.push({ method: "eth_sendRawTransaction", mode: "error", code: reject.code, message: reject.message });
    try {
      await gw();
      const stx = await latestStx();
      for (let i = 0; i < 3; i++) await gw();
      assert.equal((await stxOf(stx.id)).status, "SENDING", "not abandoned before the second pool check");

      env.faults.rules.length = 0;
      await sleep(1_100);
      await gw();
      const abandoned = await stxOf(stx.id);
      assert.equal(abandoned.status, "DROPPED", `abandoned: ${j({ status: abandoned.status, error: abandoned.error })}`);
      assert.match(abandoned.error, /abandon/);
      // 每一次被拒都以節點的原始訊息記錄在版本上（紀錄保留在結案的資料列）
      const vs = await gwVersions(stx.id);
      assert.ok((vs[0].broadcasts || []).some((b) => b.result === "rejected" && /exceeds block gas limit/.test(b.error)), j(vs[0]));
      assert.equal((await latestStx()).id, stx.id, "V-6: the run that abandoned the in-flight transaction sends no new batch");
      await gw();
      const next = await latestStx();
      assert.notEqual(next.id, stx.id);
      assert.equal(next.txNonce, stx.txNonce, "the nonce was never used: the next batch reuses it");
      await mine();
      await gw();
      assert.equal((await stxOf(next.id)).status, "MINED", "the rebuilt batch (possibly byte-identical to the abandoned one) is mined");
    } finally {
      await cleanup();
    }
  });
  await assertPosted(ts);
});

test("U-3 Gateway：批次在送出後的等待中被放棄（一直被明確拒絕）→ 這次執行不再以同樣的項目建立新的交易；下一次執行重新預檢後上鏈", async () => {
  const ts = await tickets(1);
  const reject = nodeErrors.find("reth", "rejected", /^exceeds block gas limit$/);
  const s = env.config.settlement;
  const savedMax = s.maxBatchesPerRun;
  await withGateway({ maxRejections: 1, absentRecheckMs: 0 }, async () => {
    s.maxBatchesPerRun = 4;
    env.faults.rules.push({ method: "eth_sendRawTransaction", mode: "error", code: reject.code, message: reject.message });
    try {
      const before = await env.prisma.settlementTx.count();
      await env.workers.settlement.runOnce({ waitMs: 8_000 }); // 送出後等待收據：一輪一輪重送、被拒，最後放棄
      const created = await env.prisma.settlementTx.findMany({ orderBy: { createdAt: "asc" }, skip: before });
      assert.equal(created.length, 1, `one in-flight record per run: ${j(created.map((c) => ({ status: c.status, error: c.error })))}`);
      assert.equal(created[0].status, "DROPPED");
      assert.match(created[0].error, /abandon/);

      env.faults.rules.length = 0;
      await gw();
      await gw();
      assert.equal((await latestStx()).status, "MINED");
    } finally {
      s.maxBatchesPerRun = savedMax;
      await cleanup();
    }
  });
  await assertPosted(ts);
});

test("E2 Gateway（T-4）：一直被明確拒絕、但版本仍在交易池 → 不放棄；之後照常上鏈", async () => {
  const ts = await tickets(1);
  const reject = nodeErrors.find("reth", "rejected", /exceeds the configured cap/);
  await withGateway({}, async () => {
    await automine(false);
    try {
      await gw();
      const stx = await latestStx();
      const [v1] = await gwVersions(stx.id);
      env.faults.rules.push({ method: "eth_sendRawTransaction", mode: "error", code: reject.code, message: reject.message });
      for (let i = 0; i < 3; i++) await gw();
      await sleep(1_100);
      await gw();
      await gw();
      assert.equal((await stxOf(stx.id)).status, "SENDING");
      assert.equal(await inPool(v1.hash), true);
      env.faults.rules.length = 0;
      await mine();
      await gw();
      assert.equal((await stxOf(stx.id)).status, "MINED");
    } finally {
      await cleanup();
    }
  });
  await assertPosted(ts);
});

test("F Gateway（T-9）：兩個 worker 拿著同一份舊的資料列同時判定要加價 → 只有一方建立新版本；只有一筆上鏈", async () => {
  const ts = await tickets(1);
  await withGateway({ feeBumpAfterMs: 1_000 }, async () => {
    await automine(false);
    try {
      await gw();
      const stx = await latestStx();
      await sleep(1_100);
      const stale = await stxOf(stx.id);
      await Promise.all([env.workers.settlement.reconcileTx(env.prisma, stale), env.workers.settlement.reconcileTx(env.prisma, stale)]);
      const vs = await gwVersions(stx.id);
      assert.equal(vs.length, 2, j(vs.map((v) => v.hash)));
      assert.ok(await inPool(vs[1].hash));
      await mine();
      const block = await env.provider.getBlock("latest");
      assert.deepEqual(block.transactions, [vs[1].hash]);
      env.config.settlement.feeBumpAfterMs = 3_600_000;
      await gw();
      assert.equal((await stxOf(stx.id)).status, "MINED");
    } finally {
      await cleanup();
    }
  });
  await assertPosted(ts);
});

/** EIP-7623 的 calldata 下限（Prague）：低於它的 gasLimit 會被節點直接拒絕，不會上鏈 */
function calldataFloorGas(dataHex) {
  const bytes = ethers.getBytes(dataHex || "0x");
  let zero = 0;
  for (const b of bytes) if (b === 0) zero++;
  return 21000 + 10 * zero + 40 * (bytes.length - zero);
}

test("V-4 Gateway：第三輪之前的 SENDING 列（沒有 txState、沒有 settleBy）、節點一直拒絕重送 → 由項目的結算期限算出期限，期限過後放棄；下一輪送出新的批次", async () => {
  const [a] = await tickets(1);
  const reject = nodeErrors.find("reth", "rejected", /^exceeds block gas limit$/);
  let b;
  await withGateway({}, async () => {
    await automine(false);
    try {
      await gw();
      const stx = await latestStx();
      const [v1] = await gwVersions(stx.id);
      await env.provider.send("anvil_dropTransaction", [v1.hash]);
      // 轉成第三輪之前的列（0010 為既有的列填入 txState = {}）：只有 txHash／rawTx，沒有 versions 與 settleBy
      await env.prisma.$executeRawUnsafe(`UPDATE "SettlementTx" SET "txState" = '{}'::jsonb, "txRev" = 0, "replacements" = '[]'::jsonb WHERE "id" = $1`, stx.id);
      env.faults.rules.push({ method: "eth_sendRawTransaction", mode: "error", code: reject.code, message: reject.message });

      // 期限過後（a 的 settleDeadline 之後），另一張新的憑證 b 在佇列中
      const deadline = Math.floor((await env.ticket(a.macaroonId)).settleDeadline.getTime() / 1000);
      const chainNow = (await env.provider.getBlock("latest")).timestamp;
      await env.warp(deadline - chainNow + 60);
      await env.sync();
      [b] = await tickets(1);

      await gw(); // 第一次檢查：不在交易池
      await sleep(1_100);
      await gw(); // 第二次檢查：放棄
      const dropped = await stxOf(stx.id);
      assert.equal(dropped.status, "DROPPED", `abandoned: ${j({ status: dropped.status, error: dropped.error })}`);
      assert.match(dropped.error, /deadline has passed/);
      assert.equal(dropped.txState.settleBy, deadline, "the deadline computed from the items");

      env.faults.rules.length = 0;
      await gw(); // 下一輪：a 已過期限（預檢擋下），b 以新的批次送出
      const next = await latestStx();
      assert.notEqual(next.id, stx.id);
      const items = await env.prisma.settlementTxItem.findMany({ where: { settlementTxId: next.id } });
      assert.deepEqual(items.map((i) => i.macaroonId), [b.macaroonId]);
      await mine();
      await gw();
      assert.equal((await stxOf(next.id)).status, "MINED");
    } finally {
      await cleanup();
    }
  });
  await assertPosted([b]);
  assert.equal(await env.read.vault.isSettled(a.macaroonIdHash), false, "the abandoned legacy transaction was never mined");
});

test("V-5 Gateway：同一把金鑰、同一個 nonce 的交易佔住交易池（節點回了落後的 pending nonce）→ 每一版都得到替換交易出價過低 → 仍依計時加價，取代它並上鏈；每筆只入帳一次", async () => {
  const ts = await tickets(1);
  await withGateway({ feeBumpAfterMs: 1_000 }, async () => {
    await automine(false);
    try {
      const w = sender();
      const n = await env.provider.getTransactionCount(w.address, "latest");
      const fee = await env.provider.getFeeData();
      // 手續費高於結算批次的第一版（1.5 倍），低於加價幾次之後的版本
      const occupy = await w.signTransaction({ to: w.address, value: 0n, nonce: n, gasLimit: 21000n, chainId: 31337, type: 2, maxFeePerGas: (fee.maxFeePerGas * 3n) / 2n, maxPriorityFeePerGas: (fee.maxPriorityFeePerGas * 3n) / 2n });
      const occupyHash = ethers.keccak256(occupy);
      await env.provider.send("eth_sendRawTransaction", [occupy]);
      // 節點回了落後的 pending nonce（不含池中這筆）：Gateway 以同一個 nonce 簽結算批次
      env.faults.rules.push({ method: "eth_getTransactionCount", match: (p) => p[1] === "pending", mode: "result", result: ethers.toQuantity(n), times: 1 });
      await gw();
      const stx = await latestStx();
      assert.equal(stx.txNonce, n);
      const [v1] = await gwVersions(stx.id);
      assert.ok((v1.broadcasts || []).some((x) => x.result === "replacement-underpriced"), j(v1));

      let rec = await stxOf(stx.id);
      for (let i = 0; i < 10 && !(await inPool(txpool.highestVersion(rec.txState.versions).hash)); i++) {
        await sleep(1_100);
        await gw();
        rec = await stxOf(stx.id);
      }
      const top = txpool.highestVersion(rec.txState.versions);
      assert.ok(rec.txState.versions.length > 1, "bumped although the node never accepted a version");
      assert.equal(await inPool(top.hash), true, `a bumped version replaced the occupying transaction: ${j(rec.txState.versions.map((v) => ({ fee: v.maxFeePerGas, b: v.broadcasts })))}`);
      assert.equal(await inPool(occupyHash), false);
      await mine();
      await gw();
      const mined = await stxOf(stx.id);
      assert.equal(mined.status, "MINED");
      assert.equal(mined.txHash, top.hash);
      assert.equal(await receipt(occupyHash), null, "the occupying transaction was never mined");
    } finally {
      await cleanup();
    }
  });
  await assertPosted(ts);
});

test("V-7 Gateway：預檢通過、上鏈後執行失敗的批次 → 這一輪只送一次（其餘迭代排除）；連續兩輪都失敗時下一輪對半切分", async () => {
  const ts = await tickets(2);
  const s = env.config.settlement;
  const savedMax = s.maxBatchesPerRun;
  // 單獨送出仍失敗時預設暫停 2 小時（後續第 4 項）；這個情境要在同一個測試內看到恢復，暫停設為 0
  await withGateway({ revertHoldMs: 0 }, async () => {
    s.maxBatchesPerRun = 4;
    // gas 估計不足：gasLimit 只比 calldata 下限多一點，足以進入區塊，但執行時 out of gas（status 0）
    env.faults.rules.push({ method: "eth_estimateGas", mode: "result", result: (p) => ethers.toQuantity(Math.ceil((calldataFloorGas(p[0] && (p[0].data || p[0].input)) + 5000) / 1.3)) });
    const run = async () => {
      const before = await env.prisma.settlementTx.count();
      await env.workers.settlement.runOnce({ waitMs: 5_000 });
      return env.prisma.settlementTx.findMany({ orderBy: { createdAt: "asc" }, skip: before });
    };
    try {
      const r1 = await run();
      assert.equal(r1.length, 1, `sent once in the run: ${j(r1.map((x) => ({ status: x.status, error: x.error, items: x.itemCount })))}`);
      assert.deepEqual([r1[0].status, r1[0].error, r1[0].itemCount], ["MINED", "transaction reverted", 2]);
      const r2 = await run();
      assert.deepEqual(r2.map((x) => [x.error, x.itemCount]), [["transaction reverted", 2]], "the second run sends the same batch once");
      const r3 = await run();
      assert.ok(r3.length >= 1 && r3.every((x) => x.itemCount === 1 && x.error === "transaction reverted"), `halved after two consecutive runs: ${j(r3.map((x) => x.itemCount))}`);

      env.faults.rules.length = 0;
      const r4 = await run();
      assert.ok(r4.length >= 1 && r4.every((x) => x.status === "MINED" && x.error === null), j(r4.map((x) => ({ status: x.status, error: x.error }))));
    } finally {
      s.maxBatchesPerRun = savedMax;
      await cleanup();
    }
  });
  await assertPosted(ts);
});

test("後續第 5 項 Gateway：一輪中有一批上鏈後執行失敗，這一輪不再送其他批次（原本每一批都送、都失敗、都付 gas）", async () => {
  const ts = await tickets(3);
  await withGateway({ batchSize: 1, maxBatchesPerRun: 4 }, async () => {
    // gas 估計不足：每一批都會在執行時 out of gas（status 0）
    env.faults.rules.push({ method: "eth_estimateGas", mode: "result", result: (p) => ethers.toQuantity(Math.ceil((calldataFloorGas(p[0] && (p[0].data || p[0].input)) + 5000) / 1.3)) });
    try {
      const before = await env.prisma.settlementTx.count();
      await env.workers.settlement.runOnce({ waitMs: 5_000 });
      const sent = await env.prisma.settlementTx.findMany({ orderBy: { createdAt: "asc" }, skip: before });
      assert.deepEqual(sent.map((x) => [x.status, x.error, x.itemCount]), [["MINED", "transaction reverted", 1]], "one reverted batch, then the run stops");

      env.faults.rules.length = 0;
      for (let i = 0; i < 3; i++) await env.workers.settlement.runOnce({ waitMs: 5_000 });
    } finally {
      await cleanup();
    }
  });
  await assertPosted(ts);
});

test("後續第 7 項 Gateway：一輪開始時判定上一輪的交易被取代，只有那一批的項目這一輪不送；其他項目照常送出（原本整輪都不送）", async () => {
  const [a] = await tickets(1);
  await withGateway({}, async () => {
    await automine(false);
    try {
      await gw();
      const stxA = await latestStx();
      const [b] = await tickets(1); // 之後才進入佇列的另一張
      const [v1] = await gwVersions(stxA.id);
      await env.provider.send("eth_sendRawTransaction", [await sameNonceTx(sender(), v1, 2n, 1n)]);
      await mine();
      await gw(); // 第一次看到 nonce 已用、沒有收據：只記下時間
      assert.equal((await stxOf(stxA.id)).status, "SENDING");
      await sleep(1_100);
      await gw(); // 寬限期後判定被取代
      assert.equal((await stxOf(stxA.id)).status, "DROPPED");
      const next = await latestStx();
      assert.notEqual(next.id, stxA.id, "the other item went out in this run");
      const items = await env.prisma.settlementTxItem.findMany({ where: { settlementTxId: next.id } });
      assert.deepEqual(items.map((i) => i.macaroonId), [b.macaroonId], "only the other item; the dropped batch waits for the next run");
      assert.equal((await env.ticket(a.macaroonId)).onChainStatus, "QUEUED");
      await mine();
      await gw();
      assert.equal((await stxOf(next.id)).status, "MINED");
      await gw(); // 下一輪：被取代那一批的項目重新預檢後送出
      await mine();
      await gw();
    } finally {
      await cleanup();
    }
  });
  await assertPosted([a]);
});

test("T-6 Gateway：替換交易被拒之後，下一個版本要等滿 feeBumpAfterMs（從最後一個版本的建立時間起算），即使行情又變了", async () => {
  const ts = await tickets(1);
  await withGateway({ feeBumpAfterMs: 2_000 }, async () => {
    await automine(false);
    try {
      await gw();
      const stx = await latestStx();
      const [v1] = await gwVersions(stx.id);
      const x = await sameNonceTx(sender(), v1, 13n, 10n);
      await env.provider.send("eth_sendRawTransaction", [x]);
      const xHash = ethers.keccak256(x);
      await sleep(2_100);
      await gw(); // v2（1.2 倍）被拒
      assert.equal((await gwVersions(stx.id)).length, 2);

      // 行情上漲到超過 v1 的 1.2 倍（暫時移出佔位的交易、出一個 base fee 較高的空塊，再放回）
      await env.provider.send("anvil_dropTransaction", [xHash]);
      const head = await env.provider.getBlock("latest");
      await setBaseFee((head.baseFeePerGas * 6n) / 5n + tx(v1.raw).maxPriorityFeePerGas);
      await env.provider.send("eth_sendRawTransaction", [x]);

      await gw(); // 距離 v1 已超過 2 秒，但距離被拒的 v2 不到 2 秒
      assert.equal((await gwVersions(stx.id)).length, 2, "no new version right after a rejected bump");
      await sleep(2_100);
      await gw();
      const vs = await gwVersions(stx.id);
      assert.equal(vs.length, 3);
      assert.ok(await inPool(vs[2].hash));
      await mine();
      await gw();
      assert.equal((await stxOf(stx.id)).status, "MINED");
    } finally {
      await cleanup();
    }
  });
  await assertPosted(ts);
});

// ── G：Gasless 代送出金，proof 已回收時的結案分支（T-5）──────────

const withdraw = (name, role, amount, extra = {}) => env.requestWithdraw(name, role, amount, undefined, extra);
const todayBudget = () => env.xc.relayWithdrawBudgetUsed();

test("G 代送出金的交易上鏈但執行失敗；proof 到期回收時節點的收據落後 → 寬限期內不判定被取代，之後查到收據：EXPIRED、記為已付 gas、不退免費名額（T-5）", async () => {
  const relay = env.xc.workers.gasless;
  const savedGrace = env.config.gasless.replacedGraceMs;
  env.config.gasless.replacedGraceMs = 1_000;
  await env.mintAndDeposit("user2", USDC(3));
  await env.sync();
  const res = await withdraw("user2", "user", USDC(1), { relay: true });
  assert.equal(res.status, 200, j(res.body));
  const id = res.body.relay.requestId;
  const used = await todayBudget();
  assert.ok(used >= 1);

  // 代送的交易上鏈並 revert（Vault 暫停；gas 估算照常回傳，見 x03 R-4），廣播的回應遺失：請求停在 SENT
  const vaultAddr = env.manifest.contracts.vault.toLowerCase();
  const estimate = { method: "eth_estimateGas", match: (p) => String(p[0]?.to || "").toLowerCase() === vaultAddr, mode: "result", result: "0x7a120" };
  const lost = { method: "eth_sendRawTransaction", mode: "forward-then-drop", times: 1 };
  env.faults.rules.push(estimate, lost);
  const owner = env.contracts(env.wallets.owner).vault;
  await env.send(owner.pause());
  try {
    await relay.runOnce();
  } finally {
    await env.send(owner.unpause());
    env.faults.rules.length = 0;
  }
  const sent = await env.prisma.relayRequest.findUnique({ where: { id } });
  assert.equal(sent.status, "SENT", j(sent));
  assert.equal((await receipt(sent.txHash)).status, 0, "mined and reverted: the relayer paid gas");

  // proof 到期，回收流程在 finality 區塊確認出金 nonce 未使用後回收
  await env.warp(env.config.withdraw.proofTtlSeconds + 200);
  await env.sync();
  await env.workers.reclaim.runOnce();
  assert.equal((await env.prisma.withdrawal.findUnique({ where: { id: sent.withdrawalId } })).status, "RECLAIMED");

  // 代送者的下一輪：節點的收據落後（nonce 已用、收據查不到）
  let lagging = true;
  const h = sent.txHash.toLowerCase();
  env.faults.rules.push({ method: "eth_getTransactionReceipt", match: (p) => lagging && String(p[0]).toLowerCase() === h, mode: "null" });
  try {
    await relay.runOnce();
    const r1 = await env.prisma.relayRequest.findUnique({ where: { id } });
    assert.equal(r1.budgetRefunded, false, `not refunded while the outcome is unknown: ${j({ status: r1.status, txHash: r1.txHash })}`);
    assert.equal(r1.status, "SENT", "not judged replaced before the grace period");
    lagging = false;
    await sleep(1_100);
    await relay.runOnce();
  } finally {
    env.faults.rules.length = 0;
    env.config.gasless.replacedGraceMs = savedGrace;
  }
  const r = await env.prisma.relayRequest.findUnique({ where: { id } });
  assert.equal(r.status, "EXPIRED", j(r));
  assert.equal(r.gasSpent, true, "the relay transaction was mined (and reverted)");
  assert.equal(r.budgetRefunded, false, "gas was paid: the free relay is not handed back");
  assert.equal(await todayBudget(), used);
});
