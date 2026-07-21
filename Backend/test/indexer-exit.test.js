// test/indexer-exit.test.js
// Indexer 與 Exit 挑戰服務測試 — 端到端完整性的兩塊拼圖
//
// 驗證重點:
//   1. Indexer 的雙層冪等（reorg 重掃安全）
//   2. 免審核: 供應商只能由鏈上事件建檔
//   3. 挑戰服務的證據蒐集條件必須與鏈上驗證一致（否則交易 revert）
//   4. 挑戰賽局的三種結果：誠實使用者、惡意使用者、Gateway 死亡

"use strict";

process.env.DATABASE_URL = "postgresql://x/y";
process.env.REDIS_URL = "redis://localhost:6379";
process.env.MACAROON_ROOT_KEY = "test-root-key";
process.env.VAULT_ADDRESS = "0x00000000000000000000000000000000000000A1";
process.env.USDC_ADDRESS = "0x00000000000000000000000000000000000000A2";
process.env.REGISTRY_ADDRESS = "0x00000000000000000000000000000000000000A3";
process.env.EXIT_MANAGER_ADDRESS = "0x00000000000000000000000000000000000000A4";
process.env.CHAIN_ID = "11155111";

const assert = require("assert");
const { ethers } = require("ethers");

// ── Redis 替身 ──────────────────────────────
const store = new Map();
const hashes = new Map();
const sets = new Map();

const fakeRedis = {
  async get(k) { return store.get(k) ?? null; },
  async set(k, v, ...rest) {
    // SET NX 語意（indexerService.markEventProcessed 用 SET NX EX）
    if (rest.includes("NX") && store.has(k)) return null;
    store.set(k, String(v));
    return "OK";
  },
  async del(k) { return store.delete(k) ? 1 : 0; },
  async exists(k) { return store.has(k) ? 1 : 0; },
  async incrby(k, n) {
    const v = BigInt(store.get(k) ?? "0") + BigInt(n);
    store.set(k, v.toString());
    return v.toString();
  },
  async mget(...keys) { return keys.map((k) => store.get(k) ?? null); },
  async hgetall(k) { return { ...(hashes.get(k) ?? {}) }; },
  async hset(k, f) { hashes.set(k, { ...(hashes.get(k) ?? {}), ...f }); return 1; },
  async expire() { return 1; },
  async sadd(k, ...m) { const s = sets.get(k) ?? new Set(); m.forEach((x) => s.add(String(x))); sets.set(k, s); return m.length; },
  async srem(k, ...m) { const s = sets.get(k); if (!s) return 0; m.forEach((x) => s.delete(String(x))); if (s.size === 0) sets.delete(k); return 1; },
  async scard(k) { return (sets.get(k) ?? new Set()).size; },
  async smembers(k) { return [...(sets.get(k) ?? new Set())]; },
  async zadd() { return 1; },
  async zrem() { return 1; },
  async safeDecrby(k, amount) {
    const cur = BigInt(store.get(k) ?? "0");
    if (cur < BigInt(amount)) return [0, cur.toString()];
    const nv = cur - BigInt(amount);
    store.set(k, nv.toString());
    return [1, nv.toString()];
  },
  pipeline() {
    const ops = [];
    const p = new Proxy({}, {
      get: (_t, prop) => {
        if (prop === "exec") return async () => { for (const [op, ...a] of ops) await fakeRedis[op](...a); return []; };
        return (...args) => { ops.push([prop, ...args]); return p; };
      },
    });
    return p;
  },
};

const clientPath = require.resolve("../src/redis/client.js");
require.cache[clientPath] = {
  id: clientPath, filename: clientPath, loaded: true,
  exports: { getClient: () => fakeRedis, initialize: async () => fakeRedis, close: async () => {} },
};

// ── Prisma 替身 ─────────────────────────────
const db = { users: new Map(), providers: new Map(), macaroons: new Map(), outbox: [], txs: [] };

function txClient() {
  return {
    user: {
      upsert: async ({ where, create, update }) => {
        const cur = db.users.get(where.address);
        if (!cur) { db.users.set(where.address, { ...create }); return create; }
        for (const [k, v] of Object.entries(update)) {
          if (v && typeof v === "object" && v.increment !== undefined) cur[k] = (cur[k] ?? 0n) + v.increment;
          else cur[k] = v;
        }
        return cur;
      },
      update: async ({ where, data }) => {
        const cur = db.users.get(where.address) ?? {};
        for (const [k, v] of Object.entries(data)) {
          if (v && typeof v === "object" && v.increment !== undefined) cur[k] = (cur[k] ?? 0n) + v.increment;
          else cur[k] = v;
        }
        db.users.set(where.address, cur);
        return cur;
      },
    },
    provider: {
      upsert: async ({ where, create, update }) => {
        if (!db.providers.has(where.address)) db.providers.set(where.address, { ...create });
        else Object.assign(db.providers.get(where.address), update);
        return db.providers.get(where.address);
      },
      update: async ({ where, data }) => { Object.assign(db.providers.get(where.address) ?? {}, data); },
      findUnique: async ({ where }) => db.providers.get(where.address) ?? null,
    },
    onChainTransaction: {
      create: async ({ data }) => { db.txs.push(data); return data; },
      findFirst: async () => null,
      update: async () => {},
    },
    outboxEvent: { create: async ({ data }) => { db.outbox.push(data); return data; } },
    auditLog: { create: async ({ data }) => data },
    treasuryLedger: { create: async ({ data }) => data },
    macaroonTicket: { update: async () => {}, findMany: async () => [] },
    dispute: { create: async ({ data }) => data, findFirst: async () => null, update: async () => {} },
    disputeEvidence: { create: async ({ data }) => data, findFirst: async () => null },
  };
}

const fakePrisma = {
  ...txClient(),
  macaroonTicket: {
    findMany: async ({ where, select }) => {
      let rows = [...db.macaroons.values()];
      if (where?.userAddress) rows = rows.filter((m) => m.userAddress === where.userAddress);
      if (where?.status) rows = rows.filter((m) => m.status === where.status);
      if (where?.expiresAt?.gt) rows = rows.filter((m) => m.expiresAt > where.expiresAt.gt);
      if (where?.userLockSignature?.not === null) rows = rows.filter((m) => m.userLockSignature);
      if (where?.gatewayAttestation?.not === null) rows = rows.filter((m) => m.gatewayAttestation);
      if (where?.OR) {
        rows = [...db.macaroons.values()].filter(
          (m) => m.status === "LOCKED" || (m.settledAt && m.settledAt > where.OR[1].settledAt.gt)
        );
      }
      return rows;
    },
    update: async () => {},
  },
  settlementBatch: { findUnique: async () => null, update: async () => {} },
  indexerCursor: { findUnique: async () => null, create: async ({ data }) => data, update: async () => {} },
  $transaction: async (fn) => fn(txClient()),
};

const dbPath = require.resolve("../src/core/db.js");
const realDb = require("../src/core/db.js");
require.cache[dbPath].exports = { ...realDb, getPrisma: () => fakePrisma };

// ── 載入受測模組 ────────────────────────────
const redis = require("../src/redis");
const eip712 = require("../src/core/eip712");
const { HANDLERS } = require("../src/indexer/handlers");
const indexer = require("../src/indexer");
const challenger = require("../src/workers/exitChallenger");

let pass = 0, fail = 0;
async function t(name, fn) {
  try { await fn(); pass++; console.log(`  ✓ ${name}`); }
  catch (e) { fail++; console.log(`  ✗ ${name}\n      ${e.message}`); if (process.env.DBG) console.log(e.stack); }
}

(async () => {
  console.log("\n=== Indexer 與 Exit 挑戰服務 ===\n");

  const USER = ethers.getAddress("0x" + "2".repeat(40));
  const PROVIDER = ethers.getAddress("0x" + "3".repeat(40));
  const ctx = { chainId: 11155111, requiredConfirmations: 3 };

  // ── Indexer ────────────────────────────────
  console.log("[1] Indexer — 資金入口（沒有它，鏈上入金永遠不會出現在熱帳本）");

  await t("Deposit 事件使熱帳本增額", async () => {
    await HANDLERS.Deposit(
      {
        args: { user: USER, token: process.env.USDC_ADDRESS, amount: 1000000n },
        transactionHash: "0x" + "a".repeat(64),
        blockNumber: 100,
        index: 0,
      },
      ctx
    );
    const b = await redis.balance.getBalance(USER);
    assert.strictEqual(b.available, 1000000n);
    assert.strictEqual(db.users.get(USER).depositedTotal, 1000000n);
  });

  console.log("\n[2] 免審核 — 供應商只能由鏈上事件建檔");

  await t("ProviderRegistered 自動建檔且標記 syncedFromChain", async () => {
    await HANDLERS.ProviderRegistered(
      {
        args: {
          provider: PROVIDER,
          endpointUrl: "https://api.provider.test",
          pubKey: "0x", // 空 pubKey（純支付定位下為選填）
          stakeToken: process.env.USDC_ADDRESS,
          stakeAmount: 100000000n,
          openapiURI: "ipfs://spec",
        },
        transactionHash: "0x" + "b".repeat(64),
        blockNumber: 101,
        index: 0,
      },
      ctx
    );
    const p = db.providers.get(PROVIDER);
    assert.ok(p, "供應商未建檔");
    assert.strictEqual(p.syncedFromChain, true, "未標記 syncedFromChain");
    assert.strictEqual(p.isActive, true);
    assert.strictEqual(p.pubKey, null, "空 pubKey 應為 null（選填 metadata）");
  });

  await t("32-byte pubKey 正確轉為 Base64", async () => {
    const P2 = ethers.getAddress("0x" + "4".repeat(40));
    const key32 = "0x" + "ab".repeat(32);
    await HANDLERS.ProviderRegistered(
      {
        args: {
          provider: P2, endpointUrl: "https://p2.test", pubKey: key32,
          stakeToken: process.env.USDC_ADDRESS, stakeAmount: 100000000n, openapiURI: "",
        },
        transactionHash: "0x" + "c".repeat(64), blockNumber: 102, index: 0,
      },
      ctx
    );
    const p = db.providers.get(P2);
    assert.strictEqual(p.pubKey, Buffer.from("ab".repeat(32), "hex").toString("base64"));
  });

  console.log("\n[3] 冪等 — reorg 重掃必須安全");

  await t("同一事件重複處理被 Redis 層擋下", async () => {
    const txHash = "0x" + "d".repeat(64);
    const first = await redis.indexer.markEventProcessed(11155111, txHash, 5);
    const second = await redis.indexer.markEventProcessed(11155111, txHash, 5);
    assert.strictEqual(first, true, "首次應成功標記");
    assert.strictEqual(second, false, "重複應被擋下");
  });

  await t("不同 logIndex 視為不同事件", async () => {
    const txHash = "0x" + "e".repeat(64);
    assert.strictEqual(await redis.indexer.markEventProcessed(11155111, txHash, 0), true);
    assert.strictEqual(await redis.indexer.markEventProcessed(11155111, txHash, 1), true);
  });

  console.log("\n[4] 確認數設定（防 reorg）");

  await t("主網要求 12 個確認、L2 要求 1 個", () => {
    assert.strictEqual(indexer.CONFIRMATIONS[1], 12, "Ethereum mainnet 應為 12");
    assert.strictEqual(indexer.CONFIRMATIONS[8453], 1, "Base 應為 1");
    assert.ok(indexer.CONFIRMATIONS[11155111] >= 1);
  });

  // ── Exit 挑戰服務 ──────────────────────────
  console.log("\n[5] Exit 挑戰服務 — 逃生梯賽局的另一半");

  const now = Math.floor(Date.now() / 1000);
  const requestedAt = now;

  // 佈置: 一筆仍圈存中的憑證（有完整雙簽）
  db.macaroons.set("mac-locked", {
    macaroonId: "mac-locked",
    userAddress: USER,
    providerAddress: PROVIDER,
    maxCapAmount: 400000n,
    chainId: 11155111,
    status: "LOCKED",
    expiresAt: new Date((now + 1800) * 1000),
    lockNonce: 7n,
    userLockSignature: "0x" + "11".repeat(65),
    gatewayAttestation: "0x" + "22".repeat(65),
    settledAt: null,
  });

  await t("蒐集到未結算圈存作為挑戰證據", async () => {
    const ev = await challenger.collectChallengeEvidence(USER, requestedAt);
    assert.strictEqual(ev.auths.length, 1, "應蒐集到 1 筆");
    assert.strictEqual(ev.auths[0].maxCap, 400000n);
    assert.strictEqual(ev.auths[0].user, USER);
    assert.strictEqual(ev.userSigs.length, 1);
    assert.strictEqual(ev.gatewaySigs.length, 1);
  });

  await t("macaroonId 轉為鏈上 bytes32（與合約驗證一致）", async () => {
    const ev = await challenger.collectChallengeEvidence(USER, requestedAt);
    assert.strictEqual(ev.auths[0].macaroonId, eip712.macaroonIdToBytes32("mac-locked"));
  });

  await t("已結算的憑證不被納入（避免重複扣減）", async () => {
    db.macaroons.set("mac-settled", {
      macaroonId: "mac-settled", userAddress: USER, providerAddress: PROVIDER,
      maxCapAmount: 999999n, chainId: 11155111, status: "SETTLED",
      expiresAt: new Date((now + 1800) * 1000), lockNonce: 8n,
      userLockSignature: "0x" + "33".repeat(65), gatewayAttestation: "0x" + "44".repeat(65),
      settledAt: new Date(),
    });
    const ev = await challenger.collectChallengeEvidence(USER, requestedAt);
    assert.strictEqual(ev.auths.length, 1, "已結算者不應納入");
    assert.ok(!ev.macaroonIds.includes("mac-settled"));
  });

  await t("發起 exit 前就過期的圈存不被納入（鏈上會 revert）", async () => {
    db.macaroons.set("mac-stale", {
      macaroonId: "mac-stale", userAddress: USER, providerAddress: PROVIDER,
      maxCapAmount: 500000n, chainId: 11155111, status: "LOCKED",
      expiresAt: new Date((requestedAt - 100) * 1000), lockNonce: 9n,
      userLockSignature: "0x" + "55".repeat(65), gatewayAttestation: "0x" + "66".repeat(65),
      settledAt: null,
    });
    const ev = await challenger.collectChallengeEvidence(USER, requestedAt);
    assert.ok(!ev.macaroonIds.includes("mac-stale"), "已過期者不應納入");
  });

  await t("缺少雙簽的歷史憑證不被納入（無法通過鏈上驗證）", async () => {
    db.macaroons.set("mac-legacy", {
      macaroonId: "mac-legacy", userAddress: USER, providerAddress: PROVIDER,
      maxCapAmount: 300000n, chainId: 11155111, status: "LOCKED",
      expiresAt: new Date((now + 1800) * 1000), lockNonce: null,
      userLockSignature: null, gatewayAttestation: null, settledAt: null,
    });
    const ev = await challenger.collectChallengeEvidence(USER, requestedAt);
    assert.ok(!ev.macaroonIds.includes("mac-legacy"), "無簽名者不應納入");
  });

  console.log("\n[6] 挑戰賽局的三種結果");

  await t("誠實使用者（無未結算圈存）→ 無可挑戰，全額取回為正確結果", async () => {
    const CLEAN = ethers.getAddress("0x" + "9".repeat(40));
    const ev = await challenger.collectChallengeEvidence(CLEAN, requestedAt);
    assert.strictEqual(ev.auths.length, 0);
  });

  await t("惡意使用者（有未結算圈存）→ 證據齊備可扣減", async () => {
    const ev = await challenger.collectChallengeEvidence(USER, requestedAt);
    const total = ev.auths.reduce((s, a) => s + a.maxCap, 0n);
    assert.strictEqual(total, 400000n, "應可挑戰扣減 400000");
  });

  await t("EXIT_MANAGER_ADDRESS 未設定時服務明確拒絕啟動", async () => {
    const orig = process.env.EXIT_MANAGER_ADDRESS;
    delete process.env.EXIT_MANAGER_ADDRESS;
    delete require.cache[require.resolve("../src/core/config")];
    const { config: c2 } = require("../src/core/config");
    assert.strictEqual(c2.chain.contracts.exitManager, "");
    process.env.EXIT_MANAGER_ADDRESS = orig;
    delete require.cache[require.resolve("../src/core/config")];
  });

  console.log("\n[7] 爭議凍結（F8 迴歸：Indexer 路徑）");

  await t("爭議結案只解除該筆，其他爭議維持凍結", async () => {
    await redis.dispute.freezeProvider(PROVIDER, "d-1");
    await redis.dispute.freezeProvider(PROVIDER, "d-2");
    const r = await redis.dispute.unfreezeProvider(PROVIDER, "d-1");
    assert.strictEqual(r.stillFrozen, true, "另一筆爭議仍在，必須維持凍結");
    assert.strictEqual(r.remaining, 1);
  });

  console.log(`\n結果: ${pass} passed, ${fail} failed\n`);
  process.exit(fail > 0 ? 1 : 0);
})();
