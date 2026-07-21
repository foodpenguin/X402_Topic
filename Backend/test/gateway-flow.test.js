// test/gateway-flow.test.js
// 端到端流程測試 — 以記憶體替身驅動**真實的服務層程式碼**
//
// 為何不是純 mock: 我要驗證的是 issuanceService / settlementService 的
// 真實邏輯（驗簽、圈存、樂觀鎖、補償），只把 Redis 與 Prisma 換成
// 行為等價的記憶體實作。這樣測到的是實際會上線的程式碼路徑。
//
// 涵蓋:
//   A. 簽發流程 — 驗簽、圈存、附署、證據鏈完整性
//   B. 結算流程 — UsageReport 驗簽、樂觀鎖防雙重結算
//   C. 失敗補償 — PG 失敗時圈存必須被反向釋放（§13.3-A）

"use strict";

process.env.DATABASE_URL = "postgresql://x/y";
process.env.REDIS_URL = "redis://localhost:6379";
process.env.MACAROON_ROOT_KEY = "test-root-key";
process.env.VAULT_ADDRESS = "0x00000000000000000000000000000000000000A1";
process.env.USDC_ADDRESS = "0x00000000000000000000000000000000000000A2";
process.env.CHAIN_ID = "11155111";
process.env.ATTESTATION_SIGNER_KEY =
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
process.env.WITHDRAW_SIGNER_KEY =
  "0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba";

const assert = require("assert");
const { ethers } = require("ethers");
const path = require("path");

// ── 記憶體替身：Redis ────────────────────────
const store = new Map();
const hashes = new Map();

const fakeRedis = {
  balances: new Map(),
  locked: new Map(),
  pending: new Map(),

  async mget(...keys) {
    return keys.map((k) => store.get(k) ?? null);
  },
  async get(k) { return store.get(k) ?? null; },
  async set(k, v) { store.set(k, String(v)); return "OK"; },
  async del(k) { return store.delete(k) ? 1 : 0; },
  async incrby(k, n) {
    const v = BigInt(store.get(k) ?? "0") + BigInt(n);
    store.set(k, v.toString());
    return v.toString();
  },
  async exists(k) { return store.has(k) || hashes.has(k) ? 1 : 0; },
  // 真實 ioredis 每次回傳**新物件**且所有值皆為字串 —— 替身必須等價，
  // 否則測試會與正式環境行為分歧
  async hgetall(k) { return { ...(hashes.get(k) ?? {}) }; },
  async hset(k, fields) { hashes.set(k, { ...(hashes.get(k) ?? {}), ...fields }); return 1; },
  async expire() { return 1; },
  async ttl() { return 600; },
  async ping() { return "PONG"; },
  pipeline() {
    const ops = [];
    const p = {
      hset: (k, f) => { ops.push(["hset", k, f]); return p; },
      expire: (k, t) => { ops.push(["expire", k, t]); return p; },
      set: (k, v) => { ops.push(["set", k, v]); return p; },
      del: (k) => { ops.push(["del", k]); return p; },
      sadd: (k, ...m) => { ops.push(["sadd", k, ...m]); return p; },
      exec: async () => { for (const [op, ...a] of ops) await fakeRedis[op](...a); return []; },
    };
    return p;
  },
  // Lua 指令替身 —— 行為必須與真實 Lua script 等價
  async transferToLocked(availKey, lockedKey, amount) {
    const avail = BigInt(store.get(availKey) ?? "0");
    const amt = BigInt(amount);
    if (avail < amt) return [0, "INSUFFICIENT_BALANCE"];
    store.set(availKey, (avail - amt).toString());
    store.set(lockedKey, (BigInt(store.get(lockedKey) ?? "0") + amt).toString());
    return [1, "OK"];
  },
  async releaseFromLocked(availKey, lockedKey, amount) {
    const amt = BigInt(amount);
    store.set(lockedKey, (BigInt(store.get(lockedKey) ?? "0") - amt).toString());
    store.set(availKey, (BigInt(store.get(availKey) ?? "0") + amt).toString());
    return [1, "OK"];
  },
  async settle(lockKey, idemKey, availKey, lockedKey, pendingKey, maxCap, actual, refund, ttl) {
    if (store.has(idemKey)) return [0, "ALREADY_SETTLED"];
    store.set(idemKey, "1");
    if (!hashes.has(lockKey)) { store.delete(idemKey); return [0, "MACAROON_EXPIRED"]; }
    hashes.delete(lockKey);
    store.set(lockedKey, (BigInt(store.get(lockedKey) ?? "0") - BigInt(maxCap)).toString());
    store.set(availKey, (BigInt(store.get(availKey) ?? "0") + BigInt(refund)).toString());
    store.set(pendingKey, (BigInt(store.get(pendingKey) ?? "0") + BigInt(actual)).toString());
    return [1, "OK"];
  },
  async safeDecrby(k, amount) {
    const cur = BigInt(store.get(k) ?? "0");
    if (cur < BigInt(amount)) return [0, cur.toString()];
    const nv = cur - BigInt(amount);
    store.set(k, nv.toString());
    return [1, nv.toString()];
  },
};

// 注入 fake redis client
const clientPath = require.resolve("../src/redis/client.js");
require.cache[clientPath] = {
  id: clientPath, filename: clientPath, loaded: true,
  exports: { getClient: () => fakeRedis, initialize: async () => fakeRedis, close: async () => {} },
};

// ── 記憶體替身：Prisma ───────────────────────
const db = { users: new Map(), providers: new Map(), macaroons: new Map(), outbox: [], audits: [] };
let failNextTransaction = false;

function makeTx() {
  return {
    user: {
      upsert: async ({ where, create }) => {
        if (!db.users.has(where.address)) db.users.set(where.address, { ...create });
        return db.users.get(where.address);
      },
      update: async ({ where, data }) => db.users.get(where.address),
    },
    provider: {
      update: async ({ where, data }) => {
        const p = db.providers.get(where.address);
        if (data.pendingBalance?.increment) p.pendingBalance += data.pendingBalance.increment;
        if (data.totalEarned?.increment) p.totalEarned += data.totalEarned.increment;
        return p;
      },
    },
    macaroonTicket: {
      create: async ({ data }) => { db.macaroons.set(data.macaroonId, { ...data }); return data; },
      updateMany: async ({ where, data }) => {
        const m = db.macaroons.get(where.macaroonId);
        if (!m || (where.status && m.status !== where.status)) return { count: 0 };
        Object.assign(m, data);
        return { count: 1 };
      },
      update: async ({ where, data }) => { Object.assign(db.macaroons.get(where.macaroonId), data); },
    },
    outboxEvent: { create: async ({ data }) => { db.outbox.push(data); return data; } },
    auditLog: { create: async ({ data }) => { db.audits.push(data); return data; } },
  };
}

const fakePrisma = {
  ...makeTx(),
  macaroonTicket: {
    ...makeTx().macaroonTicket,
    findUnique: async ({ where }) => db.macaroons.get(where.macaroonId) ?? null,
  },
  provider: {
    ...makeTx().provider,
    findUnique: async ({ where }) => db.providers.get(where.address) ?? null,
  },
  $transaction: async (fn) => {
    if (failNextTransaction) { failNextTransaction = false; throw new Error("simulated PG failure"); }
    return fn(makeTx());
  },
};

const dbPath = require.resolve("../src/core/db.js");
const realDb = require("../src/core/db.js");
require.cache[dbPath].exports = { ...realDb, getPrisma: () => fakePrisma };

// ── 載入受測服務（在替身注入之後）──────────
const eip712 = require("../src/core/eip712");
const redis = require("../src/redis");
const signerSvc = require("../src/signer");
const issuance = require("../src/api/services/issuanceService");
const settlement = require("../src/api/services/settlementService");

let pass = 0, fail = 0;
async function t(name, fn) {
  try { await fn(); pass++; console.log(`  ✓ ${name}`); }
  catch (e) {
    fail++;
    console.log(`  ✗ ${name}\n      ${e.message}`);
    if (process.env.DBG) console.log(e.stack);
  }
}

(async () => {
  console.log("\n=== Gateway 端到端流程測試 ===\n");
  signerSvc.init();

  const userWallet = new ethers.Wallet(
    "0x4bbbf85ce3377467afe5d46f804f221813b2bb87f24d81f60f1fcdbf7cbf4356"
  );
  const providerWallet = new ethers.Wallet(
    "0xdbda1821b80551c9d65939329250298aa3472ba22feea921c0cf5d620ea67b97"
  );
  const USER = userWallet.address;
  const PROVIDER = providerWallet.address;

  db.providers.set(PROVIDER, {
    address: PROVIDER, endpointUrl: "https://api.test", pubKey: null,
    stakeAmount: 1000000000n, isActive: true, tags: [], supportedChains: [11155111],
    pendingBalance: 0n, totalEarned: 0n,
  });
  store.set(require("../src/redis/keyBuilder").keys.userAvailableBalance(USER), "1000000");

  // ── A. 簽發 ────────────────────────────────
  console.log("[A] 憑證簽發（§13.2-A）");
  let prepared, issuedResult;

  await t("prepare 產生可簽的 LockAuthorization", async () => {
    prepared = await issuance.prepare({
      userAddress: USER, providerAddress: PROVIDER,
      maxCapAmount: "500000", chainId: 11155111, ttlSeconds: 600,
    });
    assert.ok(prepared.lockAuthorization.macaroonId.startsWith("0x"));
    assert.strictEqual(prepared.typedData.primaryType, "LockAuthorization");
  });

  await t("正確簽名可完成簽發，並回傳完整證據鏈", async () => {
    const auth = prepared.lockAuthorization;
    const sig = await userWallet.signTypedData(
      eip712.domain(), eip712.LOCK_AUTHORIZATION_TYPES, eip712.normalizeLockAuth(auth)
    );
    issuedResult = await issuance.issue({
      lockAuthorization: auth, userSignature: sig,
      macaroonUuid: prepared.macaroonUuid, requestId: "req-A",
    });
    assert.ok(issuedResult.macaroon);
    // 免信任證據鏈三件套缺一不可
    assert.ok(issuedResult.lockAuthorization, "缺 lockAuthorization");
    assert.ok(issuedResult.userSignature, "缺 userSignature");
    assert.ok(issuedResult.gatewayAttestation, "缺 gatewayAttestation");
  });

  await t("圈存後可用餘額正確減少", async () => {
    const b = await redis.balance.getBalance(USER);
    assert.strictEqual(b.available, 500000n);
    assert.strictEqual(b.locked, 500000n);
  });

  await t("證據鏈已持久化（事後不可補）", async () => {
    const m = db.macaroons.get(prepared.macaroonUuid);
    assert.ok(m.userLockSignature, "userLockSignature 未存");
    assert.ok(m.gatewayAttestation, "gatewayAttestation 未存");
    assert.ok(m.lockNonce !== undefined, "lockNonce 未存");
  });

  await t("Gateway 附署可被獨立驗證（爭議/Exit 前提）", async () => {
    const recovered = eip712.recoverLockAuthSigner(
      issuedResult.lockAuthorization, issuedResult.gatewayAttestation
    );
    assert.strictEqual(recovered, signerSvc.getAddresses().attestationSigner);
  });

  await t("他人簽名無法簽發（防冒用）", async () => {
    const p2 = await issuance.prepare({
      userAddress: USER, providerAddress: PROVIDER,
      maxCapAmount: "100000", chainId: 11155111,
    });
    const badSig = await providerWallet.signTypedData(
      eip712.domain(), eip712.LOCK_AUTHORIZATION_TYPES, eip712.normalizeLockAuth(p2.lockAuthorization)
    );
    await assert.rejects(
      () => issuance.issue({
        lockAuthorization: p2.lockAuthorization, userSignature: badSig,
        macaroonUuid: p2.macaroonUuid, requestId: "req-bad",
      }),
      (e) => e.code === 40017
    );
  });

  await t("TTL 超過 MAX_MACAROON_TTL 被拒（安全參數）", async () => {
    const p3 = await issuance.prepare({
      userAddress: USER, providerAddress: PROVIDER, maxCapAmount: "1000", chainId: 11155111,
    });
    const bad = { ...p3.lockAuthorization, expiresAt: Math.floor(Date.now() / 1000) + 7200 };
    const sig = await userWallet.signTypedData(
      eip712.domain(), eip712.LOCK_AUTHORIZATION_TYPES, eip712.normalizeLockAuth(bad)
    );
    await assert.rejects(
      () => issuance.issue({ lockAuthorization: bad, userSignature: sig, macaroonUuid: p3.macaroonUuid }),
      /MAX_MACAROON_TTL/
    );
  });

  // ── C. 失敗補償 ────────────────────────────
  console.log("\n[C] 簽發失敗的反向補償（§13.3-A）");
  await t("PG 失敗時圈存被反向釋放，餘額不流失", async () => {
    const before = await redis.balance.getBalance(USER);
    const p4 = await issuance.prepare({
      userAddress: USER, providerAddress: PROVIDER, maxCapAmount: "200000", chainId: 11155111,
    });
    const sig = await userWallet.signTypedData(
      eip712.domain(), eip712.LOCK_AUTHORIZATION_TYPES, eip712.normalizeLockAuth(p4.lockAuthorization)
    );
    failNextTransaction = true;
    await assert.rejects(() =>
      issuance.issue({
        lockAuthorization: p4.lockAuthorization, userSignature: sig,
        macaroonUuid: p4.macaroonUuid, requestId: "req-fail",
      })
    );
    const after = await redis.balance.getBalance(USER);
    assert.strictEqual(after.available, before.available, "可用餘額未被還原");
    assert.strictEqual(after.locked, before.locked, "圈存未被釋放");
  });

  // ── B. 結算 ────────────────────────────────
  console.log("\n[B] 結算回報（§13.2-B）");
  const macId = prepared.macaroonUuid;

  await t("供應商簽名正確可完成結算，多退少補", async () => {
    const report = {
      macaroonId: eip712.macaroonIdToBytes32(macId),
      actualAmount: 300000n,
      reportedAt: Math.floor(Date.now() / 1000),
    };
    const sig = await providerWallet.signTypedData(
      eip712.domain(), eip712.USAGE_REPORT_TYPES, eip712.normalizeUsageReport(report)
    );
    const out = await settlement.reportUsage({
      macaroonId: macId, actualAmount: "300000",
      reportedAt: Number(report.reportedAt), providerSignature: sig, requestId: "req-B",
    });
    assert.strictEqual(out.settledAmount, "300000");
    assert.strictEqual(out.refundedAmount, "200000"); // 500000 - 300000
    assert.ok(out.usageReportDigest.startsWith("0x"));
  });

  await t("結算後使用者取回未用額度", async () => {
    const b = await redis.balance.getBalance(USER);
    assert.strictEqual(b.available, 700000n); // 500000 + 200000 退款
    assert.strictEqual(b.locked, 0n);
  });

  await t("重複結算被樂觀鎖擋下（防雙重結算）", async () => {
    const report = {
      macaroonId: eip712.macaroonIdToBytes32(macId),
      actualAmount: 300000n,
      reportedAt: Math.floor(Date.now() / 1000),
    };
    const sig = await providerWallet.signTypedData(
      eip712.domain(), eip712.USAGE_REPORT_TYPES, eip712.normalizeUsageReport(report)
    );
    await assert.rejects(
      () => settlement.reportUsage({
        macaroonId: macId, actualAmount: "300000",
        reportedAt: Number(report.reportedAt), providerSignature: sig,
      }),
      (e) => e.code === 40901
    );
  });

  await t("非該憑證的供應商簽名被拒", async () => {
    const p5 = await issuance.prepare({
      userAddress: USER, providerAddress: PROVIDER, maxCapAmount: "100000", chainId: 11155111,
    });
    const authSig = await userWallet.signTypedData(
      eip712.domain(), eip712.LOCK_AUTHORIZATION_TYPES, eip712.normalizeLockAuth(p5.lockAuthorization)
    );
    await issuance.issue({
      lockAuthorization: p5.lockAuthorization, userSignature: authSig, macaroonUuid: p5.macaroonUuid,
    });

    const report = {
      macaroonId: eip712.macaroonIdToBytes32(p5.macaroonUuid),
      actualAmount: 50000n, reportedAt: Math.floor(Date.now() / 1000),
    };
    // 用**使用者的**私鑰簽 UsageReport
    const wrongSig = await userWallet.signTypedData(
      eip712.domain(), eip712.USAGE_REPORT_TYPES, eip712.normalizeUsageReport(report)
    );
    await assert.rejects(
      () => settlement.reportUsage({
        macaroonId: p5.macaroonUuid, actualAmount: "50000",
        reportedAt: Number(report.reportedAt), providerSignature: wrongSig,
      }),
      (e) => e.code === 40014
    );
  });

  await t("actualAmount 超過 maxCap 被拒", async () => {
    const p6 = await issuance.prepare({
      userAddress: USER, providerAddress: PROVIDER, maxCapAmount: "10000", chainId: 11155111,
    });
    const authSig = await userWallet.signTypedData(
      eip712.domain(), eip712.LOCK_AUTHORIZATION_TYPES, eip712.normalizeLockAuth(p6.lockAuthorization)
    );
    await issuance.issue({
      lockAuthorization: p6.lockAuthorization, userSignature: authSig, macaroonUuid: p6.macaroonUuid,
    });
    const report = {
      macaroonId: eip712.macaroonIdToBytes32(p6.macaroonUuid),
      actualAmount: 99999n, reportedAt: Math.floor(Date.now() / 1000),
    };
    const sig = await providerWallet.signTypedData(
      eip712.domain(), eip712.USAGE_REPORT_TYPES, eip712.normalizeUsageReport(report)
    );
    await assert.rejects(
      () => settlement.reportUsage({
        macaroonId: p6.macaroonUuid, actualAmount: "99999",
        reportedAt: Number(report.reportedAt), providerSignature: sig,
      }),
      (e) => e.code === 40015
    );
  });

  // ── Outbox ────────────────────────────────
  console.log("\n[D] Outbox 事件");
  await t("簽發與結算都產生 Outbox 事件（同交易內）", async () => {
    const types = db.outbox.map((e) => e.eventType);
    assert.ok(types.includes("MACAROON_ISSUED"), "缺 MACAROON_ISSUED");
    assert.ok(types.includes("MACAROON_SETTLED"), "缺 MACAROON_SETTLED");
  });

  await t("簽發寫入 LOCK_AUTH_ISSUED 稽核記錄", async () => {
    assert.ok(db.audits.some((a) => a.action === "LOCK_AUTH_ISSUED"));
  });

  console.log(`\n結果: ${pass} passed, ${fail} failed\n`);
  process.exit(fail > 0 ? 1 : 0);
})();
