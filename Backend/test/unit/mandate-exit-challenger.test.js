// test/unit/mandate-exit-challenger.test.js
// exitChallenger 的委託憑證支援（AGENT_MANDATE_PLAN_2026-12 第 4.6、5.6 節；審計 20261203 第 2、3 項後的規則；AC-3）：
//   委派挑戰與擁有者簽的挑戰相同，保留全額 maxCap，沒有委託層級的額度上限（不延後、不釋放再重試）；
//   送出前預測合約會不會略過（撤銷超出界線、額度用完），預期被略過的不送；
//   runOnce({ urgentOnly }) 只做已回報債務的立即結算。
// 單元測試：鏈與資料庫以替身代替。

"use strict";

const { test, beforeEach, before } = require("node:test");
const assert = require("node:assert/strict");
const { ethers } = require("ethers");

process.env.DATABASE_URL ||= "postgresql://unused:unused@127.0.0.1:1/unused";
process.env.X402_ENV_FILE = "none";
const { config } = require("../../src/core/config");
const VAULT = ethers.getAddress("0x" + "0".repeat(38) + "a1");
Object.assign(config.chain.contracts, { vault: VAULT, exitManager: ethers.getAddress("0x" + "0".repeat(38) + "a4") });
const db = require("../../src/core/db");
const chain = require("../../src/chain");
const signer = require("../../src/signer");

const OWNER = ethers.getAddress("0x" + "0".repeat(38) + "b1");
const PROVIDER = ethers.getAddress("0x" + "0".repeat(38) + "c1");
const MANDATE = "0x" + "12".repeat(32);
const NOW = 1_800_000_000;
const CLAIMABLE = NOW + 3600 * 5;
const EXIT = { id: "84532:7", exitId: 7n, account: OWNER, claimableAt: new Date(CLAIMABLE * 1000), status: "ACTIVE" };

const ticket = (n, extra = {}) => ({
  macaroonId: `u${n}`,
  macaroonIdHash: "0x" + String(n).padStart(64, "0"),
  userAddress: OWNER,
  providerAddress: PROVIDER,
  maxCapAmount: 3_000000n,
  chainId: config.chain.chainId,
  expiresAt: new Date((CLAIMABLE + 100) * 1000),
  lockNonce: 1n,
  userLockSignature: "0x" + "11".repeat(64) + "1b",
  gatewayAttestation: "0x" + "22".repeat(64) + "1b",
  reportedAt: null,
  actualAmount: null,
  usageReportSignature: null,
  settlementAttestation: null,
  mandateHash: MANDATE,
  status: "LOCKED",
  ...extra,
});

let tickets;
let sent; // challenge 交易（每筆是 macaroonId 的陣列）
let chainState; // 假鏈：{ outstanding, challenged:Set, view }

const fakePrisma = {
  macaroonTicket: {
    // 一頁就掃完（測試的列很少）；已被「鏈上挑戰」的由 isChallenged 排除
    findMany: async () => tickets.map((t) => ({ ...t })),
  },
  exitRequest: { findMany: async () => [EXIT], update: async () => ({}) },
};
db.getPrisma = () => fakePrisma;

const fakeSigner = { address: "0x" + "0".repeat(38) + "dd" };
signer.getSender = () => fakeSigner;
let urgentCalls;
const settlementPoster = require("../../src/workers/settlementPoster");
settlementPoster.runOnce = async (opts) => {
  urgentCalls.push(opts);
  return { sent: 2 };
};
const challenger = require("../../src/workers/exitChallenger");

/** ExitManager 與 Vault 的替身；view 決定每張憑證的 delegatedChallengeView 回傳 */
function installChain() {
  const exitManager = {
    isChallenged: async (_exitId, id) => chainState.challenged.has(id),
    challenge: Object.assign(
      async (_account, auths) => {
        const ids = auths.map((a) => a.macaroonId);
        sent.push(ids);
        for (const a of auths) {
          chainState.challenged.add(a.macaroonId);
          chainState.outstanding += a.maxCap;
        }
        return { hash: "0x1", wait: async () => ({ status: 1 }) };
      },
      { staticCall: async () => [] }
    ),
  };
  const vault = {
    delegatedChallengeView: async (auth) => chainState.view(auth),
  };
  chain.getProvider = () => ({});
  chain.getExitManager = () => exitManager;
  chain.getVault = () => vault;
}

const view = (over = {}) => ({ reason: 0, mandateHash: MANDATE, exhausted: false, revokedBeyondBound: false, ...over });

before(() => {
  console.log = () => {};
  console.error = () => {};
});
beforeEach(() => {
  tickets = [];
  sent = [];
  urgentCalls = [];
  chainState = {
    outstanding: 0n,
    challenged: new Set(),
    view: () => view(),
  };
  installChain();
});

const auth = (t, maxCap = t.maxCapAmount) => ({ macaroonId: t.macaroonIdHash, maxCap });

test("predictDelegated：靜態檢查不過 → invalid；撤銷超出界線 → skip(1)；額度用完 → skip(3)；否則 ok（沒有 defer）", async () => {
  const p = (v, maxCap = 3_000000n) => challenger.predictDelegated({ delegatedChallengeView: async () => v }, { maxCap }, "0x");
  assert.deepEqual(await p(view({ reason: 16 })), { kind: "invalid", reason: "MANDATE_TIME_BOUND" });
  assert.deepEqual(await p(view({ reason: 5 })), { kind: "invalid", reason: "INVALID_USER_SIG" });
  assert.deepEqual(await p(view({ revokedBeyondBound: true })), { kind: "skip", why: 1 });
  assert.deepEqual(await p(view({ exhausted: true })), { kind: "skip", why: 3 });
  assert.deepEqual(await p(view({ revokedBeyondBound: true, exhausted: true })), { kind: "skip", why: 1 }, "same precedence as the contract: revoked first");
  assert.deepEqual(await p(view()), { kind: "ok" });
  assert.deepEqual(await p(view(), 1_000_000_000_000n), { kind: "ok" }, "the size of maxCap does not matter: no per-mandate quota");
});

test("委託憑證：全部一次送出；一般憑證（沒有 mandateHash）不查委託", async () => {
  tickets = [ticket(1), ticket(2), ticket(3, { mandateHash: null })];
  let viewCalls = 0;
  chainState.view = () => {
    viewCalls++;
    return view();
  };
  const r = await challenger.challengeAccount(fakePrisma, EXIT, NOW);
  assert.deepEqual(sent, [[tickets[0].macaroonIdHash, tickets[1].macaroonIdHash, tickets[2].macaroonIdHash]]);
  assert.equal(r.challenged, 3);
  assert.equal(viewCalls, 2, "only the delegated tickets query the mandate");
  assert.equal(r.invalid, 0);
  assert.equal(r.skipped, 0);
  assert.equal("deferred" in r || "released" in r, false, "no deferral or release step any more");
});

test("委派挑戰的保留額加總可以超過委託的 totalCap：全部挑戰、不延後（與擁有者簽的憑證相同）", async () => {
  // 每張 3，委託 totalCap 6（view 已不含 totalCap）：四張共保留 12，全部送出
  tickets = [ticket(1), ticket(2), ticket(3), ticket(4)];
  const r = await challenger.challengeAccount(fakePrisma, EXIT, NOW);
  assert.deepEqual(sent, [tickets.map((t) => t.macaroonIdHash)]);
  assert.equal(r.challenged, 4);
  assert.equal(chainState.outstanding, 12_000000n);
  // 再跑一輪：已挑戰的由 isChallenged 排除，沒有新交易
  sent.length = 0;
  const r2 = await challenger.challengeAccount(fakePrisma, EXIT, NOW + 60);
  assert.deepEqual(sent, []);
  assert.equal(r2.challenged, 0);
});

test("委託已撤銷（超出界線）或額度已用完：不送、算略過（不算無效）", async () => {
  tickets = [ticket(1), ticket(2), ticket(3)];
  chainState.view = (a) => {
    if (a.macaroonId === tickets[0].macaroonIdHash) return view({ revokedBeyondBound: true });
    if (a.macaroonId === tickets[1].macaroonIdHash) return view({ exhausted: true });
    return view();
  };
  const r = await challenger.challengeAccount(fakePrisma, EXIT, NOW);
  assert.deepEqual(sent, [[tickets[2].macaroonIdHash]], "only the credential that the contract would accept is sent");
  assert.equal(r.skipped, 2);
  assert.equal(r.invalid, 0);
  assert.equal(r.challenged, 1);
});

test("額度用完的委託：已挑戰的不會被本服務釋放（沒有任何 releaseChallenges 呼叫），之後新的委派憑證才被略過", async () => {
  tickets = [ticket(1), ticket(2)];
  await challenger.challengeAccount(fakePrisma, EXIT, NOW);
  assert.equal(chainState.outstanding, 6_000000n);
  // 擁有者自己把額度用完：之後的 view 回報 exhausted
  chainState.view = () => view({ exhausted: true });
  tickets.push(ticket(3));
  sent.length = 0;
  const r = await challenger.challengeAccount(fakePrisma, EXIT, NOW + 60);
  assert.deepEqual(sent, [], "the new credential is skipped, the earlier challenges are untouched");
  assert.equal(r.skipped, 1);
  assert.equal(chainState.outstanding, 6_000000n, "nothing was released early");
});

test("已被永久原因拒絕的委託憑證（lastRejectReason 11、12、14、15、16）不挑戰；13、餘額不足（10）、NULL、一般憑證仍挑戰", async () => {
  const mk = (n, extra) => ticket(n, { status: "SETTLED", onChainStatus: "QUEUED", actualAmount: 2_000000n, ...extra });
  tickets = [
    mk(11, { lastRejectReason: 11 }),
    mk(12, { lastRejectReason: 12 }),
    mk(14, { lastRejectReason: 14 }),
    mk(15, { lastRejectReason: 15 }),
    mk(16, { lastRejectReason: 16 }),
    mk(13, { lastRejectReason: 13 }), // 暫時：區塊時間追上 validAfter 就會成立
    mk(10, { lastRejectReason: 10 }), // 餘額不足：暫時
    mk(20, { lastRejectReason: null }),
    mk(21, { lastRejectReason: 0 }), // 原因未能判定
    mk(22, { mandateHash: null, lastRejectReason: 15 }), // 一般憑證沒有委託：不適用委託原因
    ticket(23), // LOCKED、還沒回報
  ];
  const viewed = [];
  chainState.view = (a) => {
    viewed.push(a.macaroonId);
    return view();
  };
  const r = await challenger.challengeAccount(fakePrisma, EXIT, NOW);
  const byNum = (n) => tickets.find((t) => t.macaroonId === `u${n}`).macaroonIdHash;
  assert.deepEqual(sent, [[13, 10, 20, 21, 22, 23].map(byNum)], "only credentials that could still settle are challenged");
  assert.equal(r.skipped, 5);
  assert.equal(r.challenged, 6);
  assert.equal(chainState.outstanding, 18_000000n, "no maxCap is reserved for the permanently unsettleable ones");
  for (const n of [11, 12, 14, 15, 16]) assert.equal(viewed.includes(byNum(n)), false, `u${n} does not even query the contract`);
});

test("挑戰期已過：不動作", async () => {
  tickets = [ticket(1)];
  const r = await challenger.challengeAccount(fakePrisma, EXIT, CLAIMABLE + 1);
  assert.deepEqual(sent, []);
  assert.equal(r.challenged, 0);
});

test("runOnce({ urgentOnly })：只做已回報債務的立即結算，不送挑戰；不帶參數做全部", async () => {
  tickets = [ticket(1)];
  chain.getProvider = () => ({ getBlock: async () => ({ timestamp: NOW }) });
  const r = await challenger.runOnce({ urgentOnly: true });
  assert.equal(r.urgentSettled, 2);
  assert.deepEqual(urgentCalls, [{ urgentOnly: true }]);
  assert.deepEqual(sent, [], "no challenge is sent in urgent-only mode");
  assert.equal(r.challenged, 0);

  const full = await challenger.runOnce();
  assert.equal(full.urgentSettled, 2);
  assert.equal(full.challenged, 1);
  assert.deepEqual(sent, [[tickets[0].macaroonIdHash]]);
});
