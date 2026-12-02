// test/unit/rate-limit-auth.test.js
// G1：/auth/macaroon/prepare 與 /auth/macaroon 的限流在驗簽之前只以來源 IP 為鍵。
//
// 修正前：中介層以請求裡「宣稱」、尚未驗簽的 userAddress／lockAuthorization.user 為鍵，
// 任何人都能用擁有者的地址把他的桶打滿，讓擁有者本人（不同 IP）在 prepare／簽發時被 429。
// 修正後：宣稱的地址不影響任何桶；同一 IP 仍受限；簽發在驗簽後另以簽名者本人限流（assertVerified）。
//
// 做法：載入真正的 router，取出這兩個路由的第一個 handler（限流中介層）以假的 req／res 呼叫；
// Redis 換成記憶體內的固定窗口計數（語意與 src/redis/luaScripts.js 的 RATE_LIMIT 相同），
// 不需要 PostgreSQL、Redis 或 RPC。

"use strict";

process.env.X402_ENV_FILE = "none";
process.env.DATABASE_URL = process.env.DATABASE_URL || "postgresql://unused/rate-limit-auth";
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

const redis = require("../../src/redis");
const { LIMITS, IP_FACTOR } = redis.rateLimiter;
const router = require("../../src/api/routes");
const { ApiError } = require("../../src/core/errors");

const OWNER = ethers.getAddress("0x" + "0".repeat(38) + "a1");
const OWNER_IP = "203.0.113.10";
const ATTACKER_IP = "198.51.100.66";

beforeEach(() => store.clear());

function limiterOf(path) {
  const layer = router.stack.find((l) => l.route && l.route.path === path && l.route.methods.post);
  assert.ok(layer, `router 沒有 POST ${path}`);
  return layer.route.stack[0].handle; // rateLimit 中介層是這個路由的第一個 handler
}

/** 以給定的來源 IP 與 body 呼叫限流中介層；回傳放行與否 */
async function hit(limiter, ip, body) {
  const res = { headers: {}, set(k, v) { this.headers[k] = v; return this; } };
  const req = { method: "POST", ip, params: {}, body };
  return new Promise((resolve, reject) => {
    Promise.resolve(limiter(req, res, (err) => resolve({ allowed: !err, err, res }))).catch(reject);
  });
}

const prepareBody = (user) => ({ userAddress: user, providerAddress: ethers.ZeroAddress, maxCapAmount: "1" });
const issueBody = (user) => ({ lockAuthorization: { user }, userSignature: "0x" });

const CASES = [
  { path: "/auth/macaroon/prepare", routeId: "auth_prepare", body: prepareBody },
  { path: "/auth/macaroon", routeId: "auth_macaroon", body: issueBody },
];

for (const c of CASES) {
  const ipMax = LIMITS[c.routeId].maxRequests * IP_FACTOR;

  test(`${c.path}：以擁有者的地址打滿單一地址的上限，擁有者本人（不同 IP）仍放行`, async () => {
    const limiter = limiterOf(c.path);
    const perAddress = LIMITS[c.routeId].maxRequests;
    // 修正前這裡打 perAddress 次就會把「地址桶」打滿；用多個攻擊來源 IP 各打少量，每個 IP 都在自己的上限之內
    for (let i = 0; i < perAddress * 3; i++) {
      const ip = `198.51.100.${1 + (i % 9)}`; // 9 個不同 IP，每個最多 perAddress*3/9 次，遠低於 IP 上限
      const r = await hit(limiter, ip, c.body(OWNER));
      assert.equal(r.allowed, true, `第 ${i + 1} 次不該被擋（各 IP 都在上限內）`);
    }
    const own = await hit(limiter, OWNER_IP, c.body(OWNER));
    assert.equal(own.allowed, true, "擁有者本人不應被別人用他的地址打出來的流量擋住");
    // 修正後沒有任何以宣稱地址為鍵的桶
    for (const key of store.keys()) assert.ok(!key.includes(OWNER.toLowerCase()), `不應有以宣稱地址為鍵的桶：${key}`);
  });

  test(`${c.path}：同一 IP 仍受限（上限 = 單一地址上限 × ${IP_FACTOR}），超過回 429 並帶 Retry-After`, async () => {
    const limiter = limiterOf(c.path);
    for (let i = 0; i < ipMax; i++) {
      assert.equal((await hit(limiter, ATTACKER_IP, c.body(OWNER))).allowed, true, `第 ${i + 1} 次應放行`);
    }
    const blocked = await hit(limiter, ATTACKER_IP, c.body(OWNER));
    assert.equal(blocked.allowed, false);
    assert.ok(blocked.err instanceof ApiError);
    assert.equal(blocked.err.key, "RATE_LIMITED");
    assert.equal(blocked.res.headers["Retry-After"], "60");
    assert.equal(blocked.res.headers["X-RateLimit-Limit"], String(ipMax));
    // 別的 IP 的擁有者不受影響
    assert.equal((await hit(limiter, OWNER_IP, c.body(OWNER))).allowed, true);
  });

  test(`${c.path}：換地址不能繞過同一 IP 的上限`, async () => {
    const limiter = limiterOf(c.path);
    for (let i = 0; i < ipMax; i++) {
      const addr = ethers.getAddress("0x" + (i + 1).toString(16).padStart(40, "0"));
      assert.equal((await hit(limiter, ATTACKER_IP, c.body(addr))).allowed, true);
    }
    const extra = await hit(limiter, ATTACKER_IP, c.body(ethers.Wallet.createRandom().address));
    assert.equal(extra.allowed, false, "每次換一個宣稱的地址，仍然是同一個 IP 桶");
  });

  test(`${c.path}：沒有地址或地址格式不合的請求同樣只算在 IP 桶`, async () => {
    const limiter = limiterOf(c.path);
    await hit(limiter, ATTACKER_IP, {});
    await hit(limiter, ATTACKER_IP, c.body("not-an-address"));
    assert.deepEqual([...store.keys()].map((k) => k.split(":rl:")[1]), [`${c.routeId}:ip:${ATTACKER_IP}`]);
    assert.equal(store.get([...store.keys()][0]), 2);
  });
}

test("驗簽後的簽名者桶（assertVerified）只與簽名者有關：攻擊者打滿 IP 桶不影響擁有者簽發，擁有者自己超過才被擋", async () => {
  const limiter = limiterOf("/auth/macaroon");
  const ipMax = LIMITS.auth_macaroon.maxRequests * IP_FACTOR;
  for (let i = 0; i <= ipMax; i++) await hit(limiter, ATTACKER_IP, issueBody(OWNER)); // 攻擊者的 IP 桶已滿
  assert.equal((await hit(limiter, ATTACKER_IP, issueBody(OWNER))).allowed, false);

  // 擁有者（另一個 IP）：中介層放行，且服務層的簽名者桶是乾淨的
  assert.equal((await hit(limiter, OWNER_IP, issueBody(OWNER))).allowed, true);
  const max = LIMITS.auth_macaroon.maxRequests;
  for (let i = 0; i < max; i++) await redis.rateLimiter.assertVerified("auth_macaroon", OWNER);
  await assert.rejects(
    () => redis.rateLimiter.assertVerified("auth_macaroon", OWNER),
    (e) => e instanceof ApiError && e.key === "RATE_LIMITED" && e.meta && e.meta.retryAfter >= 1
  );
  // 別的簽名者不受影響
  await redis.rateLimiter.assertVerified("auth_macaroon", ethers.Wallet.createRandom().address);
});

test("其他路由不受影響：帶地址的路由仍同時使用地址桶與 IP 桶（例如 GET /user/:address/balance）", async () => {
  const layer = router.stack.find((l) => l.route && l.route.path === "/user/:address/balance" && l.route.methods.get);
  assert.ok(layer);
  const limiter = layer.route.stack[1].handle; // [validateAddressParam, rateLimit, handler]
  const res = { set() { return this; } };
  await new Promise((resolve) => limiter({ method: "GET", ip: OWNER_IP, params: { address: OWNER }, body: {} }, res, resolve));
  const keys = [...store.keys()].map((k) => k.split(":rl:")[1]).sort();
  assert.deepEqual(keys, [`user_balance:${OWNER.toLowerCase()}`, `user_balance:ip:${OWNER_IP}`].sort());
});
