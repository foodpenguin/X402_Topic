#!/usr/bin/env node
// test/testnet/t03-timed.js
// Base Sepolia 核心驗收的「需要真實等待」批次。公開測試網不能快轉時間，所以分成兩個指令：
//
//   node test/testnet/t03-timed.js start    建立各情境的起點（送出真實的測試網交易），記下各自的到期時間
//   node test/testnet/t03-timed.js check    對已到期的情境執行後續動作並驗證；未到期的列出還要等多久。可重複執行
//
// start 與 check 之間不需要任何 Gateway 行程在執行 —— 這段期間就是「Gateway 停機」。
//
// 情境（等待時間取決於已部署合約的參數）：
//   S1  出金 proof 逾期未使用 → 回收（E5）。等 proof 效期＋緩衝＋safe 落後，約 10～15 分鐘
//   M1  Gateway 停機期間，供應商在寬限期後憑收到的憑證自行送鏈結算（E11 階段二）。等 2 小時；必須在 4 小時內執行
//   M2  從未回報的圈存在結算期限後釋放（E2）。等 4 小時
//   L1  Exit：requestExit → 挑戰期後 finalizeExit（E10）。等 12 小時
//   L2  爭議：供應商未在證據期內回應 → 任何人觸發自動結案、全額退款（E9）。等 1 天
//
// 狀態存於 test/testnet/.state/t03.json（被 git 忽略；含一張已簽名的測試憑證）。
// 結果寫入 test/testnet/evidence/t03-timed.json（只含公開資料）。

"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const { setup, teardown, log, saveEvidence, sleep, j } = require("./env");
const lib = require("../../scripts/testnet/lib");

const USDC = (n) => BigInt(Math.round(n * 1e6));
const STATE_DIR = path.join(__dirname, ".state");
const STATE_FILE = path.join(STATE_DIR, "t03.json");
const M1_PAYMENT_FILE = path.join(STATE_DIR, "t03-m1-payment.json");
// S1 用的短效期；其餘情境使用合約參數
const ENV = { WITHDRAW_PROOF_TTL: "240", WITHDRAW_RECLAIM_MARGIN: "60" };
const big = (_k, v) => (typeof v === "bigint" ? v.toString() : v);

const loadState = () => (fs.existsSync(STATE_FILE) ? JSON.parse(fs.readFileSync(STATE_FILE, "utf8")) : null);
function saveState(state) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, big, 2));
}
const iso = (sec) => new Date(Number(sec) * 1000).toISOString();

/** 以供應商的立場執行 provider-settle.js：乾淨的環境，只有 RPC 與自己的私鑰（沒有 Gateway 的任何設定） */
function providerSettle(args) {
  const clean = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, PROVIDER_KEY: lib.loadRoleKeys().provider };
  try {
    const out = execFileSync(
      process.execPath,
      [path.join(lib.BACKEND, "scripts", "provider-settle.js"), "--rpc", lib.rpcUrl("baseSepolia"), ...args],
      { env: clean, encoding: "utf8", stdio: "pipe" }
    );
    return JSON.parse(out);
  } catch (e) {
    // 輸出只取腳本自己的 JSON；不轉印 stderr（可能含 RPC 網址）
    if (e.stdout) return JSON.parse(e.stdout);
    throw new Error("provider-settle.js failed");
  }
}

async function eventually(read, ok, what, timeoutMs = 90000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await read();
    if (ok(v)) return v;
    if (Date.now() > end) throw new Error(`timeout waiting for ${what}: last value ${j(v)}`);
    await sleep(3000);
  }
}

async function start(env) {
  if (loadState()) throw new Error(`${STATE_FILE} 已存在：這一輪已經開始，請執行 check；要重新開始請先刪除該檔`);
  const params = env.chain.getParams();
  const state = { startedAt: new Date().toISOString(), params, cases: {} };
  await env.pump(); // 簽發與出金要求 Indexer 是活的

  // ── S1：出金 proof 不使用 ──
  const before = await env.account("user");
  const w = await env.requestWithdraw("user", "user", USDC(1));
  assert.equal(w.status, 200, j(w.body));
  const mid = await env.account("user");
  assert.equal(before.available - mid.available, USDC(1), "amount moved out of available while the proof is outstanding");
  state.cases.S1 = {
    what: "withdraw proof left unused, reclaimed after expiry",
    amount: w.body.amount,
    nonce: w.body.nonce,
    deadline: w.body.deadline,
    method: w.body.method,
    availableBefore: before.available,
    withdrawPendingBefore: before.withdrawPending,
    dueAt: w.body.deadline + Number(ENV.WITHDRAW_RECLAIM_MARGIN),
  };
  log("S1 withdraw proof issued (will not be used)", { nonce: w.body.nonce, deadline: iso(w.body.deadline) });

  // ── M1：供應商收到憑證，但從未向 Gateway 回報 ──
  const m1 = await env.issue("user", "provider", USDC(1), 60);
  assert.equal(m1.res.status, 200, j(m1.res.body));
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(M1_PAYMENT_FILE, JSON.stringify(m1.res.body.paymentPayload, big));
  const dry = providerSettle(["--from-payment", M1_PAYMENT_FILE, "--amount", "400000", "--dry-run"]);
  assert.equal(dry.posted, 0, "phase one without the Gateway settlement attestation is not postable");
  state.cases.M1 = {
    what: "provider self-settles after the grace period without any Gateway process running",
    macaroonId: m1.res.body.macaroonId,
    macaroonIdHash: m1.res.body.macaroonIdHash,
    expiresAt: m1.res.body.expiresAt,
    amount: "400000",
    phaseOneDryRun: dry.items[0].reason,
    dueAt: m1.res.body.expiresAt + params.settlementGrace + 30,
    mustRunBefore: m1.res.body.expiresAt + params.settleSpan,
  };
  log("M1 credential issued; provider keeps it without reporting", { macaroonId: m1.res.body.macaroonId, phaseTwoFrom: iso(state.cases.M1.dueAt), until: iso(state.cases.M1.mustRunBefore) });

  // ── M2：從未回報的圈存 ──
  const m2 = await env.issue("user", "provider", USDC(1), 60);
  assert.equal(m2.res.status, 200, j(m2.res.body));
  state.cases.M2 = {
    what: "unreported lock released after the settlement deadline",
    macaroonId: m2.res.body.macaroonId,
    macaroonIdHash: m2.res.body.macaroonIdHash,
    expiresAt: m2.res.body.expiresAt,
    dueAt: m2.res.body.expiresAt + params.settleSpan + 30,
  };
  log("M2 credential issued; never reported", { macaroonId: m2.res.body.macaroonId, releasedAfter: iso(state.cases.M2.dueAt) });
  saveState(state);

  // ── L1：Exit（user2 的全部可用餘額）──
  const exitAmount = await env.read.vault.getAvailableBalance(env.address("user2"));
  assert.ok(exitAmount > 0n, "user2 has a Vault balance to exit with");
  const er = await env.dependent(() => env.contracts(env.wallets.user2).exitManager.requestExit(exitAmount));
  const ex = await eventually(() => env.read.exitManager.getExit(env.address("user2")), (e) => Number(e.status) === 1, "exit request visible on-chain");
  state.cases.L1 = {
    what: "exit finalized after the challenge period",
    account: env.address("user2"),
    amount: exitAmount,
    exitId: ex.exitId,
    requestTx: er.hash,
    claimableAt: Number(ex.claimableAt),
    dueAt: Number(ex.claimableAt) + 30,
  };
  log("L1 exit requested", { tx: er.hash, amount: exitAmount.toString(), claimableAt: iso(ex.claimableAt) });
  saveState(state);

  // ── L2：爭議（對一筆已上鏈的結算主張超收）──
  const settled = await env.prisma.macaroonTicket.findFirst({
    where: { userAddress: env.address("user"), onChainStatus: "POSTED", onChainAmount: { gte: 1_000000n } },
    orderBy: { settledAt: "desc" },
  });
  assert.ok(settled, "a posted settlement of at least 1 USDC exists for the user (run t01-core.js first)");
  await env.approveVault("user");
  const claim = USDC(0.5);
  const dr = await env.dependent(() =>
    env.contracts(env.wallets.user).dispute.openDispute(settled.macaroonIdHash, 0, claim, ethers.id("x402 testnet acceptance: overcharge claim"))
  );
  const disputeIface = env.read.dispute.interface;
  let opened = null;
  for (const l of dr.logs) {
    try {
      const p = disputeIface.parseLog({ topics: [...l.topics], data: l.data });
      if (p && p.name === "DisputeOpened") opened = p.args;
    } catch {
      /* 其他合約的事件 */
    }
  }
  assert.ok(opened, "DisputeOpened emitted");
  state.cases.L2 = {
    what: "dispute auto-resolved after the provider did not respond within the evidence period",
    macaroonId: settled.macaroonId,
    macaroonIdHash: settled.macaroonIdHash,
    disputeId: opened.disputeId,
    openTx: dr.hash,
    claim,
    bond: opened.bond,
    evidenceDeadline: Number(opened.evidenceDeadline),
    dueAt: Number(opened.evidenceDeadline) + 30,
  };
  log("L2 dispute opened", { tx: dr.hash, disputeId: opened.disputeId, bond: opened.bond.toString(), evidenceDeadline: iso(opened.evidenceDeadline) });
  saveState(state);
  return state;
}

const CHECKS = {
  async S1(env, c, fin) {
    const r = await env.workers.reclaim.runOnce();
    const row = await env.prisma.withdrawal.findFirst({ where: { account: env.address("user"), nonce: Number(c.nonce) } });
    assert.equal(row.status, "RECLAIMED", j({ reclaim: r, status: row.status }));
    const acct = await env.account("user");
    assert.equal(acct.withdrawPending, BigInt(c.withdrawPendingBefore), "nothing left pending for this proof");
    assert.equal(await env.read.vault.isNonceUsed(env.address("user"), c.nonce), false, "the proof was never used on-chain");
    // 逾期的 proof 在鏈上也已無效
    await assert.rejects(
      env.contracts(env.wallets.user).vault[c.method].staticCall(c.amount, c.deadline, c.nonce, "0x" + "00".repeat(65)),
      "an expired proof cannot be executed"
    );
    return { reclaimedAtFinalityBlock: fin.number, withdrawalStatus: row.status };
  },

  async M1(env, c, fin) {
    if (fin.timestamp > c.mustRunBefore) return { missed: true, note: "checked after the settlement deadline; the lock is released by expiry instead (see M2)" };
    const providerBefore = await env.chainBalance("provider");
    const out = providerSettle(["--from-payment", M1_PAYMENT_FILE, "--amount", c.amount]);
    assert.equal(out.applied, 1, j(out));
    await eventually(() => env.read.vault.isSettled(c.macaroonIdHash), (v) => v === true, "self-settled item visible on-chain");
    const providerAfter = await eventually(() => env.chainBalance("provider"), (v) => v - providerBefore === BigInt(c.amount), "provider credited on-chain");
    // Gateway 回來後：Indexer 依鏈上事實入帳
    await env.sync();
    const t = await env.ticket(c.macaroonId);
    assert.equal(t.onChainStatus, "POSTED");
    assert.equal(t.onChainAmount, BigInt(c.amount));
    return { tx: out.tx, providerCredited: (providerAfter - providerBefore).toString(), ticketOnChainStatus: t.onChainStatus };
  },

  async M2(env, c) {
    const before = await env.account("user");
    const r = await env.workers.expiry.runOnce();
    const t = await env.ticket(c.macaroonId);
    assert.equal(t.status, "EXPIRED", j({ expiry: r, status: t.status }));
    const after = await env.account("user");
    assert.equal(before.locked - after.locked, t.maxCapAmount, "the full lock is released");
    assert.equal(after.available - before.available, t.maxCapAmount);
    assert.equal(await env.read.vault.isSettled(c.macaroonIdHash), false);
    return { ticketStatus: t.status, released: t.maxCapAmount.toString() };
  },

  async L1(env, c) {
    const walletBefore = await env.walletBalance("user2");
    const ex = await env.read.exitManager.getExit(c.account);
    const r = await env.dependent(() => env.contracts(env.wallets.user2).exitManager.finalizeExit());
    const walletAfter = await eventually(() => env.walletBalance("user2"), (v) => v > walletBefore, "exit payout visible");
    assert.equal(walletAfter - walletBefore, ex.claimable, "payout equals the claimable amount");
    await env.sync(r.blockNumber);
    const mirror = await env.prisma.exitRequest.findFirst({ where: { account: c.account, exitId: BigInt(c.exitId) } });
    assert.equal(mirror.status, "FINALIZED");
    return { tx: r.hash, payout: (walletAfter - walletBefore).toString(), challenged: (BigInt(c.amount) - ex.claimable).toString() };
  },

  async L2(env, c) {
    const userBefore = await env.chainBalance("user");
    // 任何人都可以觸發；這裡用沒有任何特權的結算送出者
    const r = await env.dependent(() => env.contracts(env.wallets.sender).dispute.autoResolve(c.disputeId));
    const userAfter = await eventually(() => env.chainBalance("user"), (v) => v > userBefore, "refund visible");
    // 全額退款，加上退還的保證金（保證金退回 Vault 餘額）
    assert.equal(userAfter - userBefore, BigInt(c.claim) + BigInt(c.bond));
    await env.sync(r.blockNumber);
    const d = await env.prisma.dispute.findUnique({ where: { onChainDisputeId: String(c.disputeId).toLowerCase() } });
    assert.equal(d.status, "AUTO_RESOLVED");
    return { tx: r.hash, refunded: c.claim.toString(), bondReturned: c.bond.toString(), status: d.status };
  },
};

async function check(env) {
  const state = loadState();
  if (!state) throw new Error("尚未開始：先執行 node test/testnet/t03-timed.js start");
  // 追到目前的 head（等 safe 區塊），讓鏡像與帳本反映 start 之後的鏈上事件
  await env.sync();
  const fin = await env.chain.getFinalityHeader();
  assert.ok(fin, "finality block is readable");
  const summary = {};
  for (const [name, c] of Object.entries(state.cases)) {
    if (c.result) {
      summary[name] = { done: true, ...c.result };
      continue;
    }
    // 「已到期」以 finality 區塊的時間判定（與 Gateway 的 worker 相同），不用本機時鐘
    if (fin.timestamp <= c.dueAt) {
      summary[name] = { done: false, dueAt: iso(c.dueAt), waitMinutes: Math.ceil((c.dueAt - fin.timestamp) / 60) };
      continue;
    }
    log(`${name} is due: ${c.what}`);
    c.result = JSON.parse(JSON.stringify({ checkedAt: new Date().toISOString(), ...(await CHECKS[name](env, c, fin)) }, big));
    saveState(state);
    summary[name] = { done: true, ...c.result };
    log(`${name} verified`, c.result);
  }
  if (Object.values(state.cases).every((c) => c.result)) {
    const recon = await env.assertReconciled(assert);
    state.finalReconciliation = { block: recon.block, accounts: recon.accounts, at: new Date().toISOString() };
    saveState(state);
  }
  return { state, summary };
}

/** 證據檔只放公開資料：不含已簽名的憑證內容 */
function publicView(state) {
  return {
    startedAt: state.startedAt,
    params: state.params,
    finalReconciliation: state.finalReconciliation || null,
    cases: Object.fromEntries(Object.entries(state.cases).map(([k, c]) => [k, { ...c, dueAt: iso(c.dueAt) }])),
  };
}

async function main() {
  const cmd = process.argv[2];
  if (!["start", "check"].includes(cmd)) {
    console.error("usage: t03-timed.js start | check");
    process.exit(2);
  }
  const env = await setup({ env: ENV });
  try {
    if (cmd === "start") {
      const state = await start(env);
      saveEvidence("t03-timed", publicView(state));
      console.log(JSON.stringify({ started: true, due: Object.fromEntries(Object.entries(state.cases).map(([k, c]) => [k, iso(c.dueAt)])) }, null, 2));
    } else {
      const { state, summary } = await check(env);
      saveEvidence("t03-timed", publicView(state));
      console.log(JSON.stringify(summary, big, 2));
    }
  } finally {
    await teardown(env);
  }
}

main().then(
  () => process.exit(0),
  (e) => {
    console.error("T03 FAILED:", e.stack || e.message);
    process.exit(1);
  }
);
