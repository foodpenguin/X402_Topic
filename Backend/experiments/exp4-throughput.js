#!/usr/bin/env node
// experiments/exp4-throughput.js
// EXP-4：吞吐量與水平擴展（本機）。
//
//   verify-cpu      供應商離線驗證一次呼叫的純計算成本（憑證 + Voucher 驗證 + 簽票根；沒有網路與磁碟）
//   provider-direct 直連模式：c 個會話並行對供應商呼叫（含用戶端簽 Voucher、HTTP、驗證、回簽票根）
//   gateway-issue   Gateway 簽發憑證（prepare → 使用者簽名 → 簽發；含 PostgreSQL 交易與 Gateway 附署）
//   gateway-verify  Gateway 線上驗證一次呼叫（中心化模式下每次呼叫都要打一次）
//
// 用途：直連模式下，Gateway 每張憑證只處理一次簽發與一次回報，與呼叫次數無關；
// 中心化模式下 Gateway 每次呼叫都要處理一次驗證。由這幾個速率可以算出兩種模式下 Gateway 能支撐的 API 呼叫量。
//
// 限制：用戶端、供應商與 Gateway 都在同一個 Node 行程（單一執行緒）內，量到的是三者共用一個 CPU 核心時的下限；
// 實際部署時各自獨立，供應商可水平擴展（會話之間沒有共享狀態）。資料庫與 Redis 是本機的 docker 容器。
//
//   node experiments/exp4-throughput.js [--seconds 5] [--concurrency 1,4,16,64]
// 輸出 experiments/data/exp4-throughput.csv。

"use strict";

const { ethers } = require("ethers");
const harness = require("../test/integration/harness");
const { csvWriter, saveRunInfo, arg, now } = require("./lib");
const { Agent } = require("../sdk/agent");
const t = require("../sdk/common/types");
const credential = require("../sdk/common/credential");
const session = require("../sdk/common/session");
const { createApp } = require("../examples/provider-server");

const SECONDS = Number(arg("--seconds", 5));
const CONC = arg("--concurrency", "1,4,16,64").split(",").map(Number);
const PRICE = 1000n;
const PATH = "/v1/images/generate";

const pct = (a, p) => (a.length ? a[Math.min(a.length - 1, Math.floor((p / 100) * a.length))] : NaN);

/** c 個並行的迴圈各自重複執行 fn，持續 SECONDS 秒 */
async function load(c, fn) {
  const lat = [];
  const end = now() + SECONDS * 1000;
  let errors = 0;
  await Promise.all(
    Array.from({ length: c }, async (_, w) => {
      for (let i = 0; now() < end; i++) {
        const t0 = now();
        try {
          await fn(w, i);
          lat.push(now() - t0);
        } catch {
          errors++;
        }
      }
    })
  );
  lat.sort((a, b) => a - b);
  return { count: lat.length, errors, rate: lat.length / SECONDS, p50: pct(lat, 50), p95: pct(lat, 95), p99: pct(lat, 99) };
}

async function main() {
  const out = csvWriter("exp4-throughput.csv", ["test", "concurrency", "seconds", "count", "errors", "rate_per_s", "p50_ms", "p95_ms", "p99_ms"]);
  const record = (test, c, r) => {
    out.row({ test, concurrency: c, seconds: SECONDS, count: r.count, errors: r.errors, rate_per_s: r.rate.toFixed(1), p50_ms: r.p50.toFixed(3), p95_ms: r.p95.toFixed(3), p99_ms: r.p99.toFixed(3) });
    console.log(`[exp4] ${test} c=${c}: ${r.rate.toFixed(0)}/s p50 ${r.p50.toFixed(2)} ms p95 ${r.p95.toFixed(2)} ms errors ${r.errors}`);
  };
  const env = await harness.setup({ env: { PROVIDER_EXPOSURE_MULTIPLIER: "1000" } });
  let server;
  try {
    const maxC = Math.max(...CONC);
    const providerWallet = new ethers.Wallet(env.keys[env.ROLE.provider]);
    const ctx = { chainId: 31337, vault: env.manifest.contracts.vault };
    const made = createApp({ wallet: providerWallet, allowMemoryStore: true, allowMemoryStore: true, chainId: 31337, vault: ctx.vault, usdc: env.manifest.contracts.usdc, rpc: env.provider, gatewayUrl: env.baseUrl, price: PRICE, now: () => env.clock.nowSec() });
    server = await new Promise((resolve) => {
      const s = made.app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const providerUrl = `http://127.0.0.1:${server.address().port}`;
    await env.registerProvider("provider", 100_000000n, providerUrl);
    await env.mintAndDeposit("user", 100_000_000000n);
    await env.sync();

    // ── verify-cpu：純計算 ──
    {
      const issued = (await env.issue("user", "provider", 1_000000n, 3600)).res.body;
      const key = ethers.Wallet.createRandom();
      const body = JSON.stringify({ prompt: "x" });
      const rh = session.requestHash("POST", PATH, body);
      const vouchers = [];
      for (let i = 1; i <= 200; i++) vouchers.push(await session.signVoucher(key, ctx, { macaroonId: issued.macaroonIdHash, seq: i, cumulativeAmount: PRICE * BigInt(i), requestHash: rh }));
      const expect = { provider: providerWallet.address, chainId: 31337, vault: ctx.vault, now: env.clock.nowSec() };
      const r = await load(1, async (_w, i) => {
        const k = i % 200;
        const v = credential.verifyPaymentPayload(issued.paymentPayload, expect);
        const x = session.verifyVoucher(ctx, vouchers[k], { macaroonId: issued.macaroonIdHash, sessionKey: key.address, lastSeq: BigInt(k), lastCumulative: PRICE * BigInt(k), price: PRICE, maxCap: 1_000000n, requestHash: rh });
        if (!v.ok || !x.ok) throw new Error("verify failed");
        await session.signReceipt(providerWallet, ctx, { macaroonId: issued.macaroonIdHash, seq: k + 1, cumulativeAmount: PRICE * BigInt(k + 1), responseHash: rh });
      });
      record("verify-cpu", 1, r);
    }

    // ── provider-direct：每個並行的迴圈有自己的會話 ──
    const agents = [];
    for (let i = 0; i < maxC; i++) {
      const a = new Agent({ wallet: env.wallets.user, deployment: { vault: env.manifest.contracts.vault, registry: env.manifest.contracts.registry }, gatewayUrl: env.baseUrl, policy: { callsPerSession: 200000, maxCapPerSession: 1_000_000000n, ttlSeconds: 3600 }, now: () => env.clock.nowSec() });
      const p = await a.resolveProvider(providerWallet.address);
      await a.call(p, PATH, { body: { prompt: "warm-up" } });
      agents.push({ a, p });
    }
    for (const c of CONC) {
      record("provider-direct", c, await load(c, async (w, i) => {
        const r = await agents[w].a.call(agents[w].p, PATH, { body: { prompt: `p-${w}-${i}` } });
        if (r.status !== 200) throw new Error("call failed");
      }));
    }

    // ── gateway-verify：中心化模式下每次呼叫的 Gateway 負擔 ──
    const one = (await env.issue("user", "provider", 1_000000n, 3600)).res.body;
    const verifyBody = JSON.stringify({
      paymentPayload: one.paymentPayload,
      paymentRequirements: { scheme: t.SCHEME, network: "eip155:31337", payTo: providerWallet.address, asset: env.manifest.contracts.usdc, amount: PRICE.toString() },
    });
    for (const c of CONC) {
      record("gateway-verify", c, await load(c, async () => {
        const r = await fetch(`${env.baseUrl}/x402/verify`, { method: "POST", headers: { "content-type": "application/json" }, body: verifyBody });
        const v = await r.json();
        if (!v.isValid) throw new Error("invalid");
      }));
    }

    // ── gateway-issue：直連模式下每張憑證的 Gateway 負擔 ──
    for (const c of CONC) {
      record("gateway-issue", c, await load(c, async () => {
        const r = await env.issue("user", "provider", 1000n, 3600);
        if (r.res.status !== 200) throw new Error("issue failed");
      }));
    }

    saveRunInfo("exp4-throughput", { seconds: SECONDS, concurrency: CONC, note: "client, provider and gateway share one Node.js process (single thread)" });
    console.log(`[exp4] wrote ${out.file}`);
  } finally {
    if (server) {
      server.closeAllConnections?.();
      await new Promise((r) => server.close(r));
    }
    await harness.teardown(env);
  }
}

main().catch((e) => {
  console.error("[exp4] FAILED:", e.message);
  process.exit(1);
});
