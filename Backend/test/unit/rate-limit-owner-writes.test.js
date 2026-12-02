// test/unit/rate-limit-owner-writes.test.js
// 出金（POST /user|provider/:address/withdraw）與 Gasless 受理（POST /gasless/deposit、/gasless/burn）的限流：
// 驗簽之前只以來源 IP 為鍵（延續 G1 對 /auth/macaroon 的修法；TODO §23.1）。
//
// 修正前：中介層以路徑上的 :address（出金）或 body.from（Gasless）這個「宣稱」、尚未驗簽的地址為鍵，
// 任何人都能用擁有者的地址把他的桶打滿（出金每分鐘 5 次、Gasless 每分鐘 10 次），讓擁有者本人（不同 IP）被 429。
// 修正後：宣稱的地址不影響任何桶；同一 IP 仍受限；驗簽之後在服務層另以簽名者本人限流（assertVerified），
// 簽名無效的請求只算在 IP 桶。
//
// 做法：載入真正的 router，取出各路由的限流中介層以假的 req／res 呼叫；服務層直接呼叫
// withdrawService.requestWithdraw 與 gasless/service（只替換鏈上讀取）；Redis 換成記憶體內的固定窗口計數
// （語意與 src/redis/luaScripts.js 的 RATE_LIMIT 相同），不需要 PostgreSQL、Redis 或 RPC。

"use strict";

process.env.X402_ENV_FILE = "none";
process.env.DATABASE_URL = process.env.DATABASE_URL || "postgresql://unused/rate-limit-owner-writes";
process.env.REDIS_URL = process.env.REDIS_URL || "redis://unused";
for (const [k, v] of Object.entries({
  VAULT_ADDRESS: "0x0000000000000000000000000000000000000a01",
  REGISTRY_ADDRESS: "0x0000000000000000000000000000000000000a02",
  DISPUTE_ADDRESS: "0x0000000000000000000000000000000000000a03",
  EXIT_MANAGER_ADDRESS: "0x0000000000000000000000000000000000000a04",
  USDC_ADDRESS: "0x0000000000000000000000000000000000000a05",
})) {
  if (!process.env.DEPLOYMENT_MANIFEST && !process.env[k]) process.env[k] = v;
}

const { test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { ethers } = require("ethers");

// 在 rateLimiter 載入之前換掉 Redis client（它在載入時解構 getClient）
const store = new Map();
const redisClient = require("../../src/redis/client");
redisClient.getClient = () => ({
  async rateLimit(key, windowSeconds, max) {
    const count = (store.get(key) || 0) + 1;
    store.set(key, count);
    return [count, Number(windowSeconds), count > Number(max) ? 0 : 1];
  },
});

// 驗簽與限流都在碰資料庫之前：資料庫換成一碰就丟出固定錯誤的替身，「通過限流」即停在這個錯誤
// （同樣要在服務載入之前換掉，它們在載入時解構 getPrisma）
const DB_STUB = "db_stub_reached";
const db = require("../../src/core/db");
const stubTable = { findUnique: async () => { throw new Error(DB_STUB); } };
db.getPrisma = () => ({ withdrawal: stubTable, relayRequest: stubTable });

const redis = require("../../src/redis");
const { LIMITS, IP_FACTOR } = redis.rateLimiter;
const router = require("../../src/api/routes");
const { ApiError } = require("../../src/core/errors");
const { config } = require("../../src/core/config");
const clock = require("../../src/core/clock");
const eip712 = require("../../src/core/eip712");
const withdraw = require("../../src/api/services/withdrawService");
const gasless = require("../../src/gasless");
const gaslessService = require("../../src/gasless/service");

const OWNER = ethers.getAddress("0x" + "0".repeat(38) + "a1");
const OWNER_IP = "203.0.113.10";
const ATTACKER_IP = "198.51.100.66";

beforeEach(() => store.clear());

function layerOf(path) {
  const layer = router.stack.find((l) => l.route && l.route.path === path && l.route.methods.post);
  assert.ok(layer, `router 沒有 POST ${path}`);
  return layer.route.stack;
}

/** 以給定的來源 IP、路徑參數與 body 呼叫限流中介層；回傳放行與否 */
async function hit(limiter, ip, { params = {}, body = {} } = {}) {
  const res = { headers: {}, set(k, v) { this.headers[k] = v; return this; } };
  const req = { method: "POST", ip, params, body };
  return new Promise((resolve, reject) => {
    Promise.resolve(limiter(req, res, (err) => resolve({ allowed: !err, err, res }))).catch(reject);
  });
}

// 路由的 handler 鏈：withdraw 為 [validateAddressParam, rateLimit, handler]，gasless 為 [rateLimit, handler]
const CASES = [
  { path: "/user/:address/withdraw", routeId: "user_withdraw", idx: 1, req: (a) => ({ params: { address: a }, body: {} }) },
  { path: "/provider/:address/withdraw", routeId: "provider_withdraw", idx: 1, req: (a) => ({ params: { address: a }, body: {} }) },
  { path: "/gasless/deposit", routeId: "gasless_submit", idx: 0, req: (a) => ({ params: {}, body: { from: a } }) },
  { path: "/gasless/burn", routeId: "gasless_submit", idx: 0, req: (a) => ({ params: {}, body: { from: a } }) },
];

for (const c of CASES) {
  const perAddress = LIMITS[c.routeId].maxRequests;
  const ipMax = perAddress * IP_FACTOR;
  const limiter = () => layerOf(c.path)[c.idx].handle;

  test(`${c.path}：別人用擁有者的地址打出來的流量，不會讓擁有者本人（不同 IP）被限流`, async () => {
    // 修正前：宣稱的地址是一個桶，打 perAddress 次就滿；這裡用 9 個攻擊來源 IP，每個都遠低於 IP 上限
    for (let i = 0; i < perAddress * 3; i++) {
      const ip = `198.51.100.${1 + (i % 9)}`;
      const r = await hit(limiter(), ip, c.req(OWNER));
      assert.equal(r.allowed, true, `第 ${i + 1} 次不該被擋（各 IP 都在上限內）`);
    }
    const own = await hit(limiter(), OWNER_IP, c.req(OWNER));
    assert.equal(own.allowed, true, "擁有者本人不應被別人用他的地址打出來的流量擋住");
    for (const key of store.keys()) assert.ok(!key.includes(OWNER.toLowerCase()), `不應有以宣稱地址為鍵的桶：${key}`);
  });

  test(`${c.path}：同一 IP 仍受限（上限 = 單一地址上限 × ${IP_FACTOR}），超過回 429、Retry-After 與限流標頭不變`, async () => {
    for (let i = 0; i < ipMax; i++) {
      assert.equal((await hit(limiter(), ATTACKER_IP, c.req(OWNER))).allowed, true, `第 ${i + 1} 次應放行`);
    }
    const blocked = await hit(limiter(), ATTACKER_IP, c.req(OWNER));
    assert.equal(blocked.allowed, false);
    assert.ok(blocked.err instanceof ApiError);
    assert.equal(blocked.err.key, "RATE_LIMITED");
    assert.equal(blocked.err.status, 429);
    assert.equal(blocked.res.headers["Retry-After"], "60");
    assert.equal(blocked.res.headers["X-RateLimit-Limit"], String(ipMax));
    assert.equal(blocked.res.headers["X-RateLimit-Remaining"], "0");
    // 別的 IP 的擁有者不受影響
    assert.equal((await hit(limiter(), OWNER_IP, c.req(OWNER))).allowed, true);
  });

  test(`${c.path}：換地址不能繞過同一 IP 的上限`, async () => {
    for (let i = 0; i < ipMax; i++) {
      const addr = ethers.getAddress("0x" + (i + 1).toString(16).padStart(40, "0"));
      assert.equal((await hit(limiter(), ATTACKER_IP, c.req(addr))).allowed, true);
    }
    const extra = await hit(limiter(), ATTACKER_IP, c.req(ethers.Wallet.createRandom().address));
    assert.equal(extra.allowed, false, "每次換一個宣稱的地址，仍然是同一個 IP 桶");
  });

  test(`${c.path}：驗簽前只有一個以來源 IP 為鍵的桶`, async () => {
    await hit(limiter(), ATTACKER_IP, c.req(OWNER));
    await hit(limiter(), ATTACKER_IP, c.req("not-an-address"));
    assert.deepEqual([...store.keys()].map((k) => k.split(":rl:")[1]), [`${c.routeId}:ip:${ATTACKER_IP}`]);
    assert.equal(store.get([...store.keys()][0]), 2);
  });
}

// ── 驗簽之後：簽名者桶只與簽名者有關；簽名無效的請求只算在 IP 桶 ──

const signerKeys = () => [...store.keys()].map((k) => k.split(":rl:")[1]).filter((k) => k.includes(":verified:"));

async function signWithdraw(wallet, amount = 1_000_000n) {
  const req = { account: wallet.address, amount, timestamp: BigInt(clock.nowSec()) };
  const signature = await wallet.signTypedData(
    eip712.domain(),
    eip712.WITHDRAW_REQUEST_TYPES,
    req
  );
  return { amount: String(amount), timestamp: Number(req.timestamp), signature };
}

/** 呼叫出金服務；通過簽名驗證與限流後會停在資料庫替身的錯誤（DB_STUB） */
async function callWithdraw(role, account, fields) {
  try {
    await withdraw.requestWithdraw({ role, account, ...fields, requestId: "t" });
  } catch (e) {
    return e;
  }
  return null;
}

for (const role of ["user", "provider"]) {
  const routeId = `${role}_withdraw`;

  test(`${role} 出金：驗簽後以簽名者本人限流（每分鐘 ${LIMITS[routeId].maxRequests} 次），超過回 429 並帶 retryAfter；別的簽名者不受影響`, async () => {
    const owner = ethers.Wallet.createRandom();
    const other = ethers.Wallet.createRandom();
    const max = LIMITS[routeId].maxRequests;
    // 每次簽新的時間戳；digest 相同時（同一秒）重送也一樣先過簽名者桶
    for (let i = 0; i < max; i++) {
      const e = await callWithdraw(role, owner.address, await signWithdraw(owner, 1_000_000n + BigInt(i)));
      assert.equal(e && e.message, DB_STUB, `第 ${i + 1} 次應通過簽名驗證與限流：${e && e.message}`);
    }
    const blocked = await callWithdraw(role, owner.address, await signWithdraw(owner, 2_000_000n));
    assert.ok(blocked instanceof ApiError && blocked.key === "RATE_LIMITED", "擁有者自己超過本人上限才被擋");
    assert.ok(blocked.meta && blocked.meta.retryAfter >= 1);
    assert.deepEqual(signerKeys(), [`${routeId}:verified:${owner.address.toLowerCase()}`]);
    // 另一個簽名者不受影響
    const e2 = await callWithdraw(role, other.address, await signWithdraw(other));
    assert.equal(e2 && e2.message, DB_STUB, "別的簽名者不受影響");
  });

  test(`${role} 出金：簽名無效的請求不消耗被宣稱者的簽名者桶（只會算在 IP 桶）`, async () => {
    const owner = ethers.Wallet.createRandom();
    const attacker = ethers.Wallet.createRandom();
    const max = LIMITS[routeId].maxRequests;
    for (let i = 0; i < max * 3; i++) {
      // 攻擊者簽名，卻宣稱擁有者的地址
      const forged = await signWithdraw(attacker, 1_000_000n + BigInt(i));
      const e = await callWithdraw(role, owner.address, forged);
      assert.ok(e instanceof ApiError && e.key === "INVALID_SIGNATURE");
    }
    assert.deepEqual(signerKeys(), [], "簽名無效不應建立任何簽名者桶");
    // 擁有者的合法請求仍可通過限流
    const e = await callWithdraw(role, owner.address, await signWithdraw(owner));
    assert.equal(e && e.message, DB_STUB, "擁有者的合法請求仍可通過限流");
  });
}

// ── Gasless：EIP-3009 授權簽名驗證之後才有簽名者桶 ──

async function withGaslessStubs(fn) {
  const saved = {
    enabled: gasless.enabled,
    target: gasless.target,
    relayerAddress: gasless.relayerAddress,
    recoverAuthorizer: gasless.recoverAuthorizer,
    depositNonce: gasless.depositNonce,
  };
  const relayer = ethers.getAddress("0x" + "0".repeat(38) + "b2");
  gasless.enabled = () => true;
  gasless.target = () => ({ chainId: 84532, router: "0x0000000000000000000000000000000000000c01" });
  gasless.relayerAddress = () => relayer;
  gasless.depositNonce = () => ethers.id("nonce");
  // 簽名者由簽名的第一個位元組決定：測試用 "0x01…" 代表本人簽名、其他代表別人
  gasless.recoverAuthorizer = async (_ref, { from }, sig) => (sig.r === "0x" + "11".repeat(32) ? from : ethers.Wallet.createRandom().address);
  try {
    return await fn(relayer);
  } finally {
    Object.assign(gasless, saved);
  }
}

function depositBody(from, relayer, { good }) {
  return {
    from,
    amount: "1000000",
    fee: String(config.gasless.depositMinFee),
    validBefore: String(Math.floor(Date.now() / 1000) + 3600),
    salt: ethers.id("salt"),
    feeRecipient: relayer,
    // r = 0x11…（本人簽名）或 0x22…（別人簽名）；s 取低 s 值
    signature: ethers.Signature.from({ r: "0x" + (good ? "11" : "22").repeat(32), s: "0x" + "01".repeat(32), v: 27 }).serialized,
  };
}

async function callDeposit(body) {
  try {
    await gaslessService.submitDeposit(body, "t");
  } catch (e) {
    return e;
  }
  return null;
}

test("Gasless 入金：驗簽後以簽名者本人限流（每分鐘 10 次），超過回 429 並帶 retryAfter；別的簽名者不受影響", async () => {
  await withGaslessStubs(async (relayer) => {
    const max = LIMITS.gasless_submit.maxRequests;
    for (let i = 0; i < max; i++) {
      const e = await callDeposit(depositBody(OWNER, relayer, { good: true }));
      assert.equal(e && e.message, DB_STUB, `第 ${i + 1} 次應通過簽名驗證與限流：${e && e.message}`);
    }
    const blocked = await callDeposit(depositBody(OWNER, relayer, { good: true }));
    assert.ok(blocked instanceof ApiError && blocked.key === "RATE_LIMITED");
    assert.ok(blocked.meta && blocked.meta.retryAfter >= 1);
    assert.deepEqual(signerKeys(), [`gasless_submit:verified:${OWNER.toLowerCase()}`]);
    const other = ethers.Wallet.createRandom().address;
    const e2 = await callDeposit(depositBody(other, relayer, { good: true }));
    assert.equal(e2 && e2.message, DB_STUB, "別的簽名者不受影響");
  });
});

test("Gasless 入金：簽名無效的請求不消耗被宣稱者（from）的簽名者桶", async () => {
  await withGaslessStubs(async (relayer) => {
    const max = LIMITS.gasless_submit.maxRequests;
    for (let i = 0; i < max * 3; i++) {
      const e = await callDeposit(depositBody(OWNER, relayer, { good: false }));
      assert.ok(e instanceof ApiError && e.key === "INVALID_SIGNATURE");
    }
    assert.deepEqual(signerKeys(), [], "簽名無效不應建立任何簽名者桶");
    const own = await callDeposit(depositBody(OWNER, relayer, { good: true }));
    assert.equal(own && own.message, DB_STUB, "擁有者的合法請求仍可通過限流");
  });
});

test("其他路由不受影響：帶地址的讀取路由仍同時使用地址桶與 IP 桶（GET /user/:address/balance）", async () => {
  const layer = router.stack.find((l) => l.route && l.route.path === "/user/:address/balance" && l.route.methods.get);
  assert.ok(layer);
  const limiter = layer.route.stack[1].handle;
  const res = { set() { return this; } };
  await new Promise((resolve) => limiter({ method: "GET", ip: OWNER_IP, params: { address: OWNER }, body: {} }, res, resolve));
  const keys = [...store.keys()].map((k) => k.split(":rl:")[1]).sort();
  assert.deepEqual(keys, [`user_balance:${OWNER.toLowerCase()}`, `user_balance:ip:${OWNER_IP}`].sort());
});
