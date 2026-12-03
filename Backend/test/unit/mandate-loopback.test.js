// test/unit/mandate-loopback.test.js
// AGENT_LOOPBACK_IP_FACTOR（AGENT_MANDATE_PLAN 第 10 節第 6 點）：只有「本機直接呼叫」（loopback 且沒有 proxy 標頭）的 IP 桶乘上倍數；
// 其餘來源（含經 Tunnel 轉進來而 req.ip 變成 127.0.0.1 的外部請求）完全不變，所以不給任何外部來源特權。

"use strict";

process.env.X402_ENV_FILE = "none";
process.env.DATABASE_URL = process.env.DATABASE_URL || "postgresql://unused/unit";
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

// Redis 換成記憶體內的固定窗口計數（語意同 src/redis/luaScripts.js 的 RATE_LIMIT）
const store = new Map();
require("../../src/redis/client").getClient = () => ({
  async rateLimit(key, windowSeconds, max) {
    const count = (store.get(key) || 0) + 1;
    store.set(key, count);
    return [count, Number(windowSeconds), count > Number(max) ? 0 : 1];
  },
});

const redis = require("../../src/redis");
const { config } = require("../../src/core/config");
const mw = require("../../src/api/middlewares");

const { LIMITS, IP_FACTOR } = redis.rateLimiter;
const base = LIMITS.auth_macaroon.maxRequests * Math.max(1, config.server.rateLimitMultiplier);
const byIpAuth = { keyExtractor: () => null, ipFactor: IP_FACTOR };

beforeEach(() => store.clear());

const reqOf = (ip, headers = {}) => ({ method: "POST", ip, params: {}, body: {}, get: (n) => headers[n] || headers[n.toLowerCase()] });

function run(req, options = byIpAuth, route = "auth_macaroon") {
  const res = { headers: {}, set(k, v) { this.headers[k] = v; return this; } };
  return new Promise((resolve, reject) => {
    Promise.resolve(mw.rateLimit(route, options)(req, res, (err) => resolve({ err, res }))).catch(reject);
  });
}

test("預設倍數是 1（關閉）：要由營運明確開啟", () => {
  assert.equal(config.agent.loopbackIpFactor, 1);
});

test("isLocalDirect：loopback（127.x、::1、::ffff:127.x）且沒有 proxy 標頭才算", () => {
  for (const ip of ["127.0.0.1", "::1", "::ffff:127.0.0.1", "127.0.1.5"]) assert.equal(mw.isLocalDirect(reqOf(ip)), true, ip);
  for (const ip of ["203.0.113.5", "10.0.0.2", "192.168.1.9", "::ffff:10.0.0.1", "", undefined, "128.0.0.1"]) assert.equal(mw.isLocalDirect(reqOf(ip)), false, String(ip));
  // 經 Tunnel／反向代理轉進來：即使 req.ip 是 127.0.0.1，一定帶 proxy 標頭，不算
  for (const h of ["X-Forwarded-For", "Forwarded", "CF-Connecting-IP"]) assert.equal(mw.isLocalDirect(reqOf("127.0.0.1", { [h]: "198.51.100.7" })), false, h);
  // 沒有 get 的假 req（單元測試的替身）不會拋錯
  assert.equal(mw.isLocalDirect({ ip: "127.0.0.1" }), true);
});

test("loopback：IP 桶上限 = 路由上限 × IP_FACTOR × AGENT_LOOPBACK_IP_FACTOR", async (t) => {
  const saved = config.agent.loopbackIpFactor;
  config.agent.loopbackIpFactor = 20; // 營運開啟時
  t.after(() => { config.agent.loopbackIpFactor = saved; });
  const r = await run(reqOf("127.0.0.1"));
  assert.equal(r.err, undefined);
  assert.equal(r.res.headers["X-RateLimit-Limit"], String(base * IP_FACTOR * 20));
});

test("外部來源（含帶 proxy 標頭的 127.0.0.1）：上限不變 = 路由上限 × IP_FACTOR，沒有任何特權", async () => {
  for (const req of [reqOf("203.0.113.9"), reqOf("127.0.0.1", { "X-Forwarded-For": "198.51.100.7" }), reqOf("127.0.0.1", { "CF-Connecting-IP": "198.51.100.7" })]) {
    store.clear();
    const r = await run(req);
    assert.equal(r.res.headers["X-RateLimit-Limit"], String(base * IP_FACTOR), JSON.stringify(req));
  }
});

test("外部來源打滿自己的桶後被擋；loopback（倍數開啟時）在同樣的流量下仍放行（各自獨立的 IP 桶）", async (t) => {
  const saved = config.agent.loopbackIpFactor;
  config.agent.loopbackIpFactor = 20;
  t.after(() => { config.agent.loopbackIpFactor = saved; });
  const cap = base * IP_FACTOR;
  for (let i = 0; i < cap; i++) assert.equal((await run(reqOf("203.0.113.9"))).err, undefined);
  assert.equal((await run(reqOf("203.0.113.9"))).err?.key, "RATE_LIMITED");
  for (let i = 0; i < cap + 1; i++) assert.equal((await run(reqOf("127.0.0.1"))).err, undefined, `loopback 第 ${i + 1} 次`);
});

test("有帶地址的路由（地址桶 + IP 桶）：loopback 的 IP 桶同樣乘上倍數，地址桶不變", async () => {
  const addr = "0x" + "0".repeat(38) + "a1";
  const r = await run({ ...reqOf("127.0.0.1"), params: { address: addr } }, {}, "user_balance");
  assert.equal(r.err, undefined);
  const keys = [...store.keys()];
  assert.equal(keys.length, 2, "地址桶與 IP 桶");
  // 地址桶的計數也各自加一；沒有因為倍數而改變鍵
  assert.ok(keys.some((k) => k.endsWith(`user_balance:ip:127.0.0.1`)));
  assert.ok(keys.some((k) => k.endsWith(`user_balance:${addr.toLowerCase()}`)));
});
