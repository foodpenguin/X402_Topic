// test/unit/mandate-reconciler.test.js
// 支出委託的已用額度對帳（src/workers/mandateReconciler.js；AGENT_MANDATE_PLAN_2026-12 第 5.1 節；AC-13、AC-14）。
// 單元測試：資料庫與鏈以替身代替；真實的 PG 與 anvil 見 test/integration/m01-mandate-indexer.test.js。

"use strict";

const { test, beforeEach, before } = require("node:test");
const assert = require("node:assert/strict");
const { ethers } = require("ethers");

process.env.DATABASE_URL ||= "postgresql://unused:unused@127.0.0.1:1/unused";
process.env.X402_ENV_FILE = "none";
const { config } = require("../../src/core/config");
const VAULT = ethers.getAddress("0x" + "0".repeat(38) + "a1");
Object.assign(config.chain.contracts, { vault: VAULT });
const db = require("../../src/core/db");
const clock = require("../../src/core/clock");

const OWNER = ethers.getAddress("0x" + "0".repeat(38) + "b1");
const OWNER2 = ethers.getAddress("0x" + "0".repeat(38) + "b3");
const NOW = 1_800_000_000;
const H1 = "0x" + "01".repeat(32);
const H2 = "0x" + "02".repeat(32);

class Decimal {
  constructor(v) {
    this.v = String(v);
  }
  toFixed() {
    return this.v;
  }
}

let state; // { scannedBlock, maxApplied, dead }
let mandateRows; // 鏡像
let sqls; // 記錄寫入的 SQL
let holds;
let audits;
let chainSpent; // hash → bigint | null | Error

const fakePrisma = {
  $transaction: async (fn) => fn(fakePrisma),
  indexerState: { findUnique: async () => state && { scannedBlock: BigInt(state.scannedBlock) } },
  processedEvent: {
    aggregate: async () => ({ _max: { blockNumber: !state || state.maxApplied === null ? null : BigInt(state.maxApplied) } }),
    count: async () => (state ? state.dead : 0),
  },
  spendingMandate: { findMany: async () => mandateRows.map((r) => ({ ...r })) },
  $executeRawUnsafe: async (sql, ...params) => {
    sqls.push({ sql, params });
    // 模擬 GREATEST 與條件清除對記憶體列的效果，讓多輪測試成立
    const row = mandateRows.find((r) => r.mandateHash === params[0]);
    if (/GREATEST/.test(sql)) {
      if (BigInt(params[1]) > BigInt(row.used.toFixed())) row.used = new Decimal(params[1]);
      row.pausedReason = params[2];
      return 1;
    }
    if (/SET "pausedReason" = \$2/.test(sql)) {
      row.pausedReason = params[1];
      return 1;
    }
    if (/SET "pausedReason" = NULL/.test(sql)) {
      if (row.pausedReason && row.pausedReason.startsWith("reconciler:")) {
        row.pausedReason = null;
        return 1;
      }
      return 0;
    }
    throw new Error("unexpected sql " + sql);
  },
  reconciliationHold: {
    create: async ({ data }) => {
      if (holds.some((h) => h.clearedAt === null && h.account === data.account && h.kind === data.kind)) throw Object.assign(new Error("unique"), { code: "P2002" });
      holds.push({ id: `h${holds.length + 1}`, detectedAt: new Date(clock.nowSec() * 1000), clearedAt: null, ...data });
    },
    updateMany: async ({ where, data }) => {
      let n = 0;
      for (const h of holds) {
        if (h.clearedAt !== null) continue;
        if (where.id && h.id !== where.id) continue;
        if (where.account && h.account !== where.account) continue;
        if (where.kind && h.kind !== where.kind) continue;
        Object.assign(h, data);
        n++;
      }
      return { count: n };
    },
    findMany: async ({ where }) => holds.filter((h) => h.kind === where.kind && h.clearedAt === null),
  },
  auditLog: {
    create: async ({ data }) => {
      audits.push(data);
    },
  },
};
db.getPrisma = () => fakePrisma;
const reconciler = require("../../src/workers/mandateReconciler");

const mirror = (hash, owner, used, extra = {}) => ({
  mandateHash: hash,
  chainId: config.chain.chainId,
  ownerAddress: owner,
  delegateAddress: ethers.getAddress("0x" + "0".repeat(38) + hash.slice(2, 4)),
  maxPerLock: new Decimal(5_000000),
  totalCap: new Decimal(50_000000),
  used: new Decimal(used),
  validAfter: BigInt(NOW - 1000),
  expiresAt: BigInt(NOW + 86400),
  registerBy: BigInt(NOW),
  registered: true,
  revokedAt: null,
  pausedReason: null,
  ...extra,
});

const vault = {
  getMandateSpent: async (hash, { blockTag } = {}) => {
    assert.equal(blockTag, state.scannedBlock, "the on-chain value is read at appliedBlock (= scannedBlock when there is no gap)");
    const v = chainSpent[hash];
    if (v instanceof Error) throw v;
    return v === undefined ? 0n : v;
  },
};

let logs;
before(() => {
  const cap = (...a) => {
    try {
      const j = JSON.parse(a.join(" "));
      if (j.component === "mandate-reconciler") logs.push(j);
    } catch {
      /* 其他輸出 */
    }
  };
  console.log = cap;
  console.error = cap;
});

beforeEach(() => {
  state = { scannedBlock: 500, maxApplied: 500, dead: 0 };
  mandateRows = [];
  sqls = [];
  holds = [];
  audits = [];
  chainSpent = {};
  logs = [];
  clock.setOffsetSeconds(0);
  elapsed = 0;
  clock.nowSec = () => NOW; // 固定時間：hold 的解除時間要能精確推進
});

const run = () => reconciler.runOnce({ vault });
let elapsed = 0;
const advance = (seconds) => {
  elapsed += seconds;
  const t = NOW + elapsed;
  clock.nowSec = () => t;
};

test("相符：不寫入任何東西，也沒有告警", async () => {
  mandateRows = [mirror(H1, OWNER, 3_000000)];
  chainSpent[H1] = 3_000000n;
  const out = await run();
  assert.equal(out.checked, 1);
  assert.equal(out.matched, 1);
  assert.deepEqual(out.chainAhead, []);
  assert.deepEqual(out.mirrorAhead, []);
  assert.equal(sqls.length, 1, "only the conditional clear of reconciler-owned pauses runs");
  assert.ok(/SET "pausedReason" = NULL/.test(sqls[0].sql));
  assert.equal(holds.length, 0);
  assert.equal(logs.filter((l) => l.level === "alert").length, 0);
});

test("鏈上 > 鏡像：used 改為鏈上值、暫停簽發、告警、稽核，並為擁有者開 MANDATE_LEDGER_BEHIND", async () => {
  mandateRows = [mirror(H1, OWNER, 3_000000)];
  chainSpent[H1] = 8_000000n;
  const out = await run();
  assert.equal(out.chainAhead.length, 1);
  assert.deepEqual(out.chainAhead[0], { mandateHash: H1, chain: "8000000", mirror: "3000000" });
  const row = mandateRows[0];
  assert.equal(row.used.toFixed(), "8000000");
  assert.equal(row.pausedReason, reconciler.PAUSE.CHAIN_AHEAD);
  assert.ok(sqls.some((s) => /GREATEST/.test(s.sql)), "raised with GREATEST so a concurrent Indexer update is never overwritten");
  assert.equal(audits[0].action, "MANDATE_MIRROR_BEHIND_CHAIN");
  assert.equal(holds.length, 1);
  assert.equal(holds[0].account, OWNER);
  assert.equal(holds[0].kind, "MANDATE_LEDGER_BEHIND");
  assert.equal(holds[0].detail.mandates[0].mandateHash, H1);
  assert.equal(out.holds.opened, 1);
  assert.equal(logs.filter((l) => l.level === "alert").length, 2); // 鏡像落後 + hold
});

test("鏡像 > 鏈上：暫停並告警，但不調低 used，也不開 hold（多算只會讓簽發更保守）", async () => {
  mandateRows = [mirror(H1, OWNER, 9_000000)];
  chainSpent[H1] = 4_000000n;
  const out = await run();
  assert.equal(out.mirrorAhead.length, 1);
  assert.equal(mandateRows[0].used.toFixed(), "9000000", "never lowered automatically");
  assert.equal(mandateRows[0].pausedReason, reconciler.PAUSE.MIRROR_AHEAD);
  assert.equal(audits[0].action, "MANDATE_MIRROR_AHEAD_OF_CHAIN");
  assert.equal(holds.length, 0);
});

test("同一個不一致第二輪不重複告警或稽核；對帳相符的下一輪清除由本 worker 設的暫停", async () => {
  mandateRows = [mirror(H1, OWNER, 3_000000)];
  chainSpent[H1] = 8_000000n;
  await run();
  logs = [];
  const again = await run(); // 第一輪已把 used 提高到鏈上值：這一輪相符
  assert.equal(again.matched, 1);
  assert.equal(mandateRows[0].pausedReason, null, "cleared once the mirror matches again");
  assert.equal(again.cleared, 1);
  assert.equal(audits.length, 1, "no second audit");
  assert.equal(logs.filter((l) => l.level === "alert").length, 0);
});

test("不清除別人設的暫停原因（簽發端或人工）", async () => {
  mandateRows = [mirror(H1, OWNER, 3_000000, { pausedReason: "operator: investigating" })];
  chainSpent[H1] = 3_000000n;
  await run();
  assert.equal(mandateRows[0].pausedReason, "operator: investigating");
});

test("Indexer 有缺口（死信）：不比對，什麼都不寫", async () => {
  state.dead = 1;
  mandateRows = [mirror(H1, OWNER, 3_000000)];
  chainSpent[H1] = 8_000000n;
  const out = await run();
  assert.match(out.skipped, /unprocessed event/);
  assert.equal(out.checked, 0);
  assert.equal(sqls.length, 0);
  assert.equal(holds.length, 0);
});

test("Indexer 在一輪的中途（已套用的事件高於 scannedBlock）：不比對，不誤報", async () => {
  state.maxApplied = 503;
  mandateRows = [mirror(H1, OWNER, 3_000000)];
  chainSpent[H1] = 8_000000n;
  const out = await run();
  assert.match(out.skipped, /middle of a round/);
  assert.equal(sqls.length, 0);
});

test("沒有進度紀錄、沒有 Vault：略過", async () => {
  state = null;
  assert.match((await run()).skipped, /not reported/);
  state = { scannedBlock: 1, maxApplied: null, dead: 0 };
  assert.match((await reconciler.runOnce({ vault: null })).skipped, /not configured/);
});

test("讀不到鏈上值（RPC 錯誤）：這份委託略過，不算相符、不解除任何暫停", async () => {
  mandateRows = [mirror(H1, OWNER, 3_000000, { pausedReason: reconciler.PAUSE.CHAIN_AHEAD })];
  chainSpent[H1] = new Error("rpc down");
  const out = await run();
  assert.equal(out.unknown, 1);
  assert.equal(out.matched, 0);
  assert.equal(mandateRows[0].pausedReason, reconciler.PAUSE.CHAIN_AHEAD);
  assert.equal(sqls.length, 0);
});

test("只對帳還會有結算進來的委託：已過期且超過結算總期間的、尚未登記的不讀鏈", async () => {
  mandateRows = [
    mirror(H1, OWNER, 1, { expiresAt: BigInt(NOW - 86400) }), // 到期超過一天
    mirror(H2, OWNER, 1, { registered: false }), // 未登記：資料庫 where 已排除，這裡不會出現
    mirror("0x" + "03".repeat(32), OWNER, 1, { revokedAt: BigInt(NOW - 86400) }), // 撤銷界線與結算期間都過了
    mirror("0x" + "04".repeat(32), OWNER, 1, { expiresAt: BigInt(NOW - 3600) }), // 剛到期：仍在 5 小時內，要對帳
  ];
  mandateRows = mandateRows.filter((r) => r.registered);
  const out = await run();
  assert.equal(out.checked, 1);
});

test("ReconciliationHold：對帳相符但距最近一次落後不到 MAX_MACAROON_TTL + 4 小時，不解除；超過後才解除", async () => {
  mandateRows = [mirror(H1, OWNER, 3_000000)];
  chainSpent[H1] = 8_000000n;
  await run(); // 開 hold，used 已提高
  assert.equal(holds[0].clearedAt, null);

  advance(3 * 3600); // 3 小時：已相符但不夠久（需要 5 小時）
  let out = await run();
  assert.equal(out.matched, 1);
  assert.equal(holds[0].clearedAt, null, "5 hours have not passed since the last detection");

  advance(5 * 3600 + 1);
  out = await run();
  assert.notEqual(holds[0].clearedAt, null, "cleared after the quiet period");
  assert.equal(out.holds.cleared, 1);
});

test("ReconciliationHold：期間又偵測到落後，解除時間重新起算；讀不到鏈上值時不解除", async () => {
  mandateRows = [mirror(H1, OWNER, 3_000000)];
  chainSpent[H1] = 8_000000n;
  await run();
  advance(4 * 3600);
  chainSpent[H1] = 9_000000n; // 又有未知的結算
  const out = await run();
  assert.equal(out.holds.refreshed, 1);
  assert.equal(holds.length, 1);
  advance(4 * 3600 + 100); // 距第一次已超過 5 小時，但距最近一次只有 4 小時多
  await run();
  assert.equal(holds[0].clearedAt, null);

  advance(2 * 3600); // 距最近一次偵測超過 5 小時，但這一輪讀不到鏈上值
  chainSpent[H1] = new Error("rpc down");
  await run();
  assert.equal(holds[0].clearedAt, null, "unknown is not a match");
  chainSpent[H1] = 9_000000n;
  await run();
  assert.notEqual(holds[0].clearedAt, null);
});

test("ReconciliationHold：只開在落後的擁有者，其他擁有者不受影響", async () => {
  mandateRows = [mirror(H1, OWNER, 3_000000), mirror(H2, OWNER2, 3_000000)];
  chainSpent[H1] = 8_000000n;
  chainSpent[H2] = 3_000000n;
  await run();
  assert.deepEqual(holds.map((h) => h.account), [OWNER]);
});
