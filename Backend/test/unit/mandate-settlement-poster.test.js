// test/unit/mandate-settlement-poster.test.js
// settlementPoster 的委託憑證預檢（AGENT_MANDATE_PLAN_2026-12 第 5.6 節；AC-7）：
//   模擬被拒時讀鏈上委託狀態，以共用的 classifyDelegated 歸類成 11～16，記入 lastRejectReason，不再一律記 0；
//   永久原因告警一次、之後排除出批次；13 是暫時原因，info 等級、每輪重試。
// 單元測試：鏈與資料庫以替身代替（真實結算見 test/integration/m01-mandate-indexer.test.js）。

"use strict";

const { test, beforeEach, before } = require("node:test");
const assert = require("node:assert/strict");
const { ethers } = require("ethers");

process.env.DATABASE_URL ||= "postgresql://unused:unused@127.0.0.1:1/unused";
process.env.X402_ENV_FILE = "none";
const { config } = require("../../src/core/config");
const VAULT = ethers.getAddress("0x" + "0".repeat(38) + "a1");
Object.assign(config.chain.contracts, { vault: VAULT, usdc: ethers.getAddress("0x" + "0".repeat(38) + "a5") });

const chain = require("../../src/chain");
const mandate = require("../../sdk/common/mandate");
const poster = require("../../src/workers/settlementPoster");

const OWNER = ethers.getAddress("0x" + "0".repeat(38) + "b1");
const DELEGATE = ethers.getAddress("0x" + "0".repeat(38) + "b2");
const PROVIDER = ethers.getAddress("0x" + "0".repeat(38) + "c1");
const MANDATE_HASH = "0x" + "12".repeat(32);
const NOW = 1_800_000_000;
const EXPIRES = NOW + 600; // 憑證到期時間

const ticket = (extra = {}) => ({
  macaroonId: "uuid-1",
  macaroonIdHash: "0x" + "ab".repeat(32),
  userAddress: OWNER,
  providerAddress: PROVIDER,
  maxCapAmount: 3_000000n,
  chainId: config.chain.chainId,
  expiresAt: new Date(EXPIRES * 1000),
  settleDeadline: new Date((EXPIRES + 4 * 3600) * 1000),
  lockNonce: 1n,
  userLockSignature: "0x" + "11".repeat(64) + "1b",
  gatewayAttestation: "0x" + "22".repeat(64) + "1b",
  reportedAt: BigInt(NOW),
  actualAmount: 2_000000n,
  usageReportSignature: "0x" + "33".repeat(64) + "1b",
  settlementAttestation: "0x" + "44".repeat(64) + "1b",
  mandateHash: MANDATE_HASH,
  signerAddress: DELEGATE,
  lastRejectReason: null,
  ...extra,
});

/** 鏈上委託狀態的替身；overrides 逐項覆寫 */
function fakeVault(state = {}) {
  const s = {
    applied: 0n, // postSettlement 模擬的結果：0 = 被拒
    delegateMandate: MANDATE_HASH,
    mandate: { owner: OWNER, validAfter: BigInt(NOW - 100), expiresAt: BigInt(NOW + 86400), maxPerLock: 5_000000n, totalCap: 50_000000n },
    spent: 0n,
    revokedAt: 0n,
    fail: false,
    ...state,
  };
  const check = () => {
    if (s.fail) throw new Error("rpc down");
  };
  return {
    s,
    postSettlement: { staticCall: async () => [s.applied, 1n - s.applied] },
    getDelegateMandate: async () => (check(), s.delegateMandate),
    getMandate: async () => (check(), s.mandate ?? { owner: ethers.ZeroAddress, validAfter: 0n, expiresAt: 0n, maxPerLock: 0n, totalCap: 0n }),
    getMandateSpent: async () => (check(), s.spent),
    getMandateRevokedAt: async () => (check(), s.revokedAt),
  };
}

let updates;
let logs;
const prisma = {
  macaroonTicket: {
    updateMany: async (args) => {
      updates.push(args);
      return { count: 1 };
    },
  },
};

before(() => {
  const capture = (level) => (...a) => {
    const line = a.join(" ");
    try {
      const j = JSON.parse(line);
      if (j.component === "settlement") logs.push({ ...j, level });
    } catch {
      /* 其他輸出 */
    }
  };
  console.log = capture("info");
  console.error = capture("error");
});

beforeEach(() => {
  updates = [];
  logs = [];
  chain.getSettlement = async () => ({ settled: false });
  chain.getVaultBalance = async () => 100_000000n;
});

const run = async (vault, t = ticket()) => {
  const r = await poster.precheck(prisma, [t], vault, NOW);
  return { r, reason: updates[0]?.data?.lastRejectReason, log: logs.find((l) => l.msg === "item would be rejected; held back") };
};

test("原因碼表：R 常數與 abis 的名稱涵蓋 11～16，永久原因清單與 sdk 一致", () => {
  const abis = require("../../src/chain/abis");
  for (const c of [11, 12, 13, 14, 15, 16]) assert.equal(abis.SETTLEMENT_REJECT_REASON[c], mandate.MANDATE_REASON_NAMES[c]);
  assert.deepEqual(poster.PERMANENT_MANDATE_REASONS, [11, 12, 14, 15, 16]);
  for (const c of poster.PERMANENT_MANDATE_REASONS) assert.equal(mandate.isPermanentMandateReason(c), true);
  assert.equal(mandate.isPermanentMandateReason(13), false);
});

test("模擬被拒的委託憑證：依合約的順序歸類為 11、12、16、14、15、13，記入 lastRejectReason", async () => {
  const cases = [
    [11, { mandate: { owner: DELEGATE, validAfter: BigInt(NOW - 100), expiresAt: BigInt(NOW + 86400), maxPerLock: 5_000000n, totalCap: 50_000000n } }],
    [12, { mandate: { owner: OWNER, validAfter: BigInt(NOW - 100), expiresAt: BigInt(NOW + 86400), maxPerLock: 1_000000n, totalCap: 50_000000n } }],
    [16, { mandate: { owner: OWNER, validAfter: BigInt(NOW - 100), expiresAt: BigInt(NOW - 86400), maxPerLock: 5_000000n, totalCap: 50_000000n } }],
    [14, { revokedAt: BigInt(NOW - 10_000) }], // 撤銷界線 = revokedAt + 3600 + 600，憑證 expiresAt 超出
    [15, { spent: 49_000000n }], // 剩餘 1，金額 2
    [13, { mandate: { owner: OWNER, validAfter: BigInt(NOW + 300), expiresAt: BigInt(NOW + 86400), maxPerLock: 5_000000n, totalCap: 50_000000n } }],
  ];
  for (const [code, state] of cases) {
    updates = [];
    logs = [];
    const { r, reason } = await run(fakeVault(state));
    assert.equal(reason, code, `reason ${code}`);
    assert.equal(r.ok.length, 0);
    assert.equal(r.skipped[0].reason, code);
  }
});

test("永久原因告警（alert）並標明 permanent；13 與餘額不足是 info；其餘未知原因維持 alert", async () => {
  let { log } = await run(fakeVault({ spent: 49_000000n }));
  assert.equal(log.level, "error"); // alert 級輸出到 stderr
  assert.equal(log.reason, "MANDATE_TOTAL_EXCEEDED");
  assert.equal(log.permanent, true);
  assert.equal(log.mandateHash, MANDATE_HASH);

  logs = [];
  updates = [];
  ({ log } = await run(fakeVault({ mandate: { owner: OWNER, validAfter: BigInt(NOW + 300), expiresAt: BigInt(NOW + 86400), maxPerLock: 5_000000n, totalCap: 50_000000n } })));
  assert.equal(log.level, "info");
  assert.equal(log.reason, "MANDATE_NOT_YET_VALID");
  assert.equal(log.permanent, false);
});

test("委託這一層沒有問題時走原本的判斷：餘額不足記 10，其餘記 0（不再把委託被拒一律記 0）", async () => {
  chain.getVaultBalance = async () => 1_000000n; // 低於 actualAmount 2
  let { reason } = await run(fakeVault());
  assert.equal(reason, 10);
  chain.getVaultBalance = async () => 100_000000n;
  updates = [];
  ({ reason } = await run(fakeVault()));
  assert.equal(reason, 0);
});

test("鏈上委託狀態讀不到（RPC 錯誤）：歸類不出來，才記 0；不當成任何委託原因", async () => {
  const { reason } = await run(fakeVault({ fail: true }));
  assert.equal(reason, 0);
});

test("簽名者沒有登記委託（查不到）：歸類為 5（INVALID_USER_SIG），不是委託原因", async () => {
  const { reason } = await run(fakeVault({ delegateMandate: ethers.ZeroHash }));
  assert.equal(reason, 5);
  assert.equal(mandate.isMandateReason(5), false);
});

test("沒有 mandateHash 的一般憑證：完全不讀委託狀態，行為不變", async () => {
  const vault = fakeVault({ fail: true }); // 若被呼叫就會拋錯而改變結果
  const { reason } = await run(vault, ticket({ mandateHash: null, signerAddress: null }));
  assert.equal(reason, 0);
});

test("模擬通過的委託憑證直接放行，不查委託狀態", async () => {
  const { r } = await run(fakeVault({ applied: 1n, fail: true }));
  assert.equal(r.ok.length, 1);
  assert.equal(updates.length, 0);
});

test("競態：getSettlement 之後、模擬之前被別人代送，模擬被拒其實是已結算：不記 15，也不告警，視為已結算", async () => {
  // 別人代送的結算已拉高 spent：現在歸類會是 15（剩餘 1 < 金額 2）
  const seq = [{ settled: false }, { settled: true, amount: 2_000000n }];
  let reads = 0;
  chain.getSettlement = async () => seq[Math.min(reads++, seq.length - 1)];
  const { r, reason, log } = await run(fakeVault({ spent: 49_000000n }));
  assert.equal(reads, 2, "the settlement record is re-read after the rejected simulation");
  assert.equal(r.ok.length, 0);
  assert.equal(r.skipped[0].reason, 1); // ALREADY_SETTLED
  assert.equal(updates.length, 0, "lastRejectReason is not written");
  assert.equal(reason, undefined);
  assert.equal(log, undefined, "no 'held back' alert");
});

test("競態對照：再讀一次仍未結算時，照原本歸類為永久的 15 並記錄", async () => {
  chain.getSettlement = async () => ({ settled: false });
  const { reason } = await run(fakeVault({ spent: 49_000000n }));
  assert.equal(reason, 15);
});

test("競態：模擬被拒後再讀 getSettlement 失敗（未知）：不記任何原因，這一輪略過、下輪重試", async () => {
  const seq = [{ settled: false }, null];
  let reads = 0;
  chain.getSettlement = async () => seq[Math.min(reads++, seq.length - 1)];
  const { r, reason } = await run(fakeVault({ spent: 49_000000n }));
  assert.equal(r.skipped[0].reason, "CHAIN_UNKNOWN");
  assert.equal(reason, undefined);
  assert.equal(updates.length, 0);
});

test("競態：一般憑證（沒有 mandateHash）也一樣：已被代送就不記餘額不足（10）", async () => {
  const seq = [{ settled: false }, { settled: true }];
  let reads = 0;
  chain.getSettlement = async () => seq[Math.min(reads++, seq.length - 1)];
  chain.getVaultBalance = async () => 1_000000n;
  const { r, reason } = await run(fakeVault(), ticket({ mandateHash: null, signerAddress: null }));
  assert.equal(r.skipped[0].reason, 1);
  assert.equal(reason, undefined);
});

test("選批排除永久委託原因：SQL 條件只對 mandateHash 不為空的憑證生效，參數是 11、12、14、15、16", async () => {
  let captured;
  const fake = {
    $queryRawUnsafe: async (sql, ...params) => {
      captured = { sql, params };
      return [];
    },
  };
  await poster.selectCandidates(fake, { limit: 10, exclude: [], urgentOnly: false });
  assert.match(captured.sql, /"mandateHash" IS NOT NULL AND COALESCE\(t\."lastRejectReason", 0\) = ANY\(\$6::int\[\]\)/);
  assert.deepEqual(captured.params[5], [11, 12, 14, 15, 16]);
});
