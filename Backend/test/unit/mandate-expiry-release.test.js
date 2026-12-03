// test/unit/mandate-expiry-release.test.js
// expiryCron 的支出委託轉移（AGENT_MANDATE_PLAN_2026-12 第 5.1、5.6 節；AC-14）：
//   零回報的委託憑證（SETTLED、onChainStatus = NONE）在 settleDeadline 早於 finality 區塊時間、而且鏈上查無紀錄時才釋放額度占用；
//   鏈上有紀錄就留給 Indexer；RPC 讀取失敗的那一輪不釋放。沖銷（D22）的稽核紀錄標明被拒原因。
// 單元測試：資料庫與鏈以替身代替；真實的 PG 與 anvil 見 test/integration/m01-mandate-indexer.test.js。

"use strict";

const { test, beforeEach, before } = require("node:test");
const assert = require("node:assert/strict");

process.env.DATABASE_URL ||= "postgresql://unused:unused@127.0.0.1:1/unused";
process.env.X402_ENV_FILE = "none";
const db = require("../../src/core/db");
const chain = require("../../src/chain");
const clock = require("../../src/core/clock");

let tickets; // 記憶體中的 MacaroonTicket
let audits;
let ledgerOps;

/** 只實作 expiryCron 用到的查詢形狀 */
const matches = (t, where) => {
  if (where.AND) return where.AND.every((w) => matches(t, w)); // 游標的條件：測試的列很少，一頁就掃完
  if (where.OR) return where.OR.some((w) => matches(t, w));
  for (const [k, v] of Object.entries(where)) {
    if (k === "settleDeadline") {
      if (v.lt && !(t.settleDeadline < v.lt)) return false;
      if (v.gt && !(t.settleDeadline > v.gt)) return false;
      continue;
    }
    if (k === "mandateHash" && v && v.not === null) {
      if (t.mandateHash === null) return false;
      continue;
    }
    if (v && typeof v === "object" && Array.isArray(v.in)) {
      if (!v.in.includes(t[k])) return false;
      continue;
    }
    if (v !== undefined && t[k] !== v) return false;
  }
  return true;
};

const fakePrisma = {
  macaroonTicket: {
    updateMany: async () => ({ count: 0 }), // cancelStalePrepared
    findMany: async ({ where }) => tickets.filter((t) => matches(t, where)).map((t) => ({ ...t })),
    findUnique: async ({ where }) => tickets.find((t) => t.macaroonId === where.macaroonId) || null,
    update: async ({ where, data }) => {
      Object.assign(tickets.find((t) => t.macaroonId === where.macaroonId), data);
    },
  },
  auditLog: {
    create: async ({ data }) => {
      audits.push(data);
    },
  },
  $queryRawUnsafe: async () => [],
  $transaction: async (fn) => fn(fakePrisma),
};
db.getPrisma = () => fakePrisma;
const expiry = require("../../src/workers/expiryCron");

const FIN_TS = 1_800_000_000; // finality 區塊時間
const row = (id, extra = {}) => ({
  macaroonId: id,
  macaroonIdHash: "0x" + id.padStart(64, "0"),
  chainId: require("../../src/core/config").config.chain.chainId,
  status: "SETTLED",
  onChainStatus: "NONE",
  mandateHash: "0x" + "12".repeat(32),
  mandateReleasedAt: null,
  settleDeadline: new Date((FIN_TS - 100) * 1000),
  actualAmount: 0n,
  feeAmount: 0n,
  userAddress: "0xU",
  providerAddress: "0xP",
  maxCapAmount: 3_000000n,
  lastRejectReason: null,
  ...extra,
});

before(() => {
  console.log = () => {};
  console.error = () => {};
  // 沖銷與釋放圈存會寫帳本：替身只記錄分錄（帳本本身的行為有自己的測試）
  require("../../src/core/ledger").applyOp = async (_tx, op) => {
    ledgerOps.push(op);
    return true;
  };
});

let settlement;
beforeEach(() => {
  tickets = [];
  audits = [];
  ledgerOps = [];
  settlement = () => ({ settled: false });
  chain.getFinalityHeader = async () => ({ number: 50, timestamp: FIN_TS, hash: "0x1" });
  chain.getSettlement = async (hash, block) => {
    assert.equal(block, 50, "the lookup is pinned to the finality block");
    return settlement(hash);
  };
  clock.setOffsetSeconds?.(0);
});

test("零回報的委託憑證：過了 settleDeadline（finality 區塊時間）而且鏈上查無紀錄，寫入 mandateReleasedAt 並留稽核紀錄", async () => {
  tickets = [row("1")];
  const out = await expiry.runOnce();
  assert.equal(out.mandateReleased, 1);
  assert.ok(tickets[0].mandateReleasedAt instanceof Date);
  assert.equal(tickets[0].status, "SETTLED", "the ticket itself is unchanged; only the quota hold is released");
  assert.equal(tickets[0].onChainStatus, "NONE");
  assert.equal(audits.length, 1);
  assert.equal(audits[0].action, "MANDATE_QUOTA_RELEASED");
  // 再跑一輪：已釋放的不再處理
  const again = await expiry.runOnce();
  assert.equal(again.mandateReleased, 0);
  assert.equal(audits.length, 1);
});

test("settleDeadline 還沒早於 finality 區塊時間（含剛好相等）：不釋放", async () => {
  tickets = [row("1", { settleDeadline: new Date(FIN_TS * 1000) }), row("2", { settleDeadline: new Date((FIN_TS + 5) * 1000) })];
  const out = await expiry.runOnce();
  assert.equal(out.mandateReleased, 0);
  assert.ok(tickets.every((t) => t.mandateReleasedAt === null));
});

test("鏈上有結算紀錄：不釋放，留給 Indexer（供應商另外自行送了鏈）", async () => {
  tickets = [row("1")];
  settlement = () => ({ settled: true, user: "0x", provider: "0x", amount: 1n, postedAt: 1 });
  const out = await expiry.runOnce();
  assert.equal(out.mandateReleased, 0);
  assert.equal(out.pendingOnChain, 1);
  assert.equal(tickets[0].mandateReleasedAt, null);
});

test("RPC 讀取失敗（getSettlement 回 null）：這一輪不釋放，也不再查其餘的列", async () => {
  tickets = [row("1"), row("2")];
  let calls = 0;
  chain.getSettlement = async () => {
    calls++;
    return null;
  };
  const out = await expiry.runOnce();
  assert.equal(out.mandateReleased, 0);
  assert.equal(out.chainUnknown, true);
  assert.equal(calls, 1);
  assert.ok(tickets.every((t) => t.mandateReleasedAt === null));
});

test("finality 區塊讀不到：整輪不做任何釋放", async () => {
  tickets = [row("1")];
  chain.getFinalityHeader = async () => null;
  const out = await expiry.runOnce();
  assert.equal(out.chainUnknown, true);
  assert.equal(out.mandateReleased, 0);
  assert.equal(tickets[0].mandateReleasedAt, null);
});

test("只處理委託憑證：一般憑證（mandateHash 為空）、有 onChainStatus 的、非 SETTLED 的都不碰", async () => {
  tickets = [
    row("1", { mandateHash: null }),
    row("2", { onChainStatus: "QUEUED" }), // 由規則 3（D22 沖銷）處理，不是零回報
    row("3", { status: "LOCKED", onChainStatus: "NONE" }), // 由規則 2 處理
    row("4", { mandateReleasedAt: new Date(1) }),
  ];
  const out = await expiry.runOnce();
  assert.equal(out.mandateReleased, 0);
  assert.equal(audits.filter((a) => a.action === "MANDATE_QUOTA_RELEASED").length, 0);
});

test("釋放時重新檢查條件：鎖列之後狀態已變（例如 Indexer 把它轉成 POSTED）就不寫入", async () => {
  tickets = [row("1", { onChainStatus: "POSTED" })];
  assert.equal(await expiry.releaseMandateZeroReport(fakePrisma, "1"), "skipped");
  assert.equal(tickets[0].mandateReleasedAt, null);
  tickets = [row("1")];
  assert.equal(await expiry.releaseMandateZeroReport(fakePrisma, "1"), "released");
  assert.equal(await expiry.releaseMandateZeroReport(fakePrisma, "1"), "skipped", "idempotent: a second call does nothing");
});

test("D22 沖銷：稽核紀錄標明被拒原因（委託憑證以永久原因被拒、到期未上鏈）", async () => {
  const t = row("9", { onChainStatus: "QUEUED", lastRejectReason: 15, actualAmount: 2_000000n, feeAmount: 20000n });
  tickets = [t];
  assert.equal(await expiry.voidUnposted(fakePrisma, "9"), "voided");
  assert.equal(ledgerOps[0].kind, "void");
  assert.equal(tickets[0].status, "VOID");
  const a = audits.find((x) => x.action === "SETTLEMENT_VOIDED");
  assert.equal(a.details.lastRejectReason, 15);
  assert.equal(a.details.rejectReason, "MANDATE_TOTAL_EXCEEDED");
  assert.equal(a.details.mandateHash, t.mandateHash);
  assert.equal(a.details.rule, "D22");
});
