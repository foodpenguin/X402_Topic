#!/usr/bin/env node
// experiments/exp1-latency.js
// EXP-1：每次 API 呼叫的端對端延遲（本機）。比較三種付款方式：
//
//   A  逐筆鏈上支付      每次呼叫付一筆鏈上交易（EIP-3009 transferWithAuthorization），供應商等 1 個確認後才服務
//   B  每次線上驗證      每次呼叫由供應商向 Gateway 查詢憑證是否有效（付款服務位於請求路徑上的中心化模式）
//   C  直連（本專案）    憑證加會話 Voucher，供應商離線驗證並回簽票根；Gateway 不在請求路徑上
//                        C-first 為取得憑證的第一次呼叫（含詢價、圈存、簽發），C 為之後的呼叫
//
// 量的是用戶端看到的完整時間（含簽名、HTTP 往返、驗證）。服務本身的處理時間三者相同（產生一張固定的 SVG）。
// 網路延遲以轉送代理注入：每個方向各 d 毫秒，套用在「用戶端↔供應商」「用戶端↔Gateway」「供應商↔Gateway」三段。
// A 的鏈以 anvil --block-time 模擬出塊時間；每次呼叫前隨機等待 0～一個出塊時間，避免與出塊同步。
//
//   node experiments/exp1-latency.js [--n 200] [--delays 0,20,80] [--block-times 2,12] [--n-chain 40]
// 輸出 experiments/data/exp1-latency.csv（mode, delay_ms, block_time_s, i, latency_ms）。

"use strict";

const express = require("express");
const { ethers } = require("ethers");
const harness = require("../test/integration/harness");
const { delayProxy, csvWriter, saveRunInfo, arg, now, sleep } = require("./lib");
const { Agent } = require("../sdk/agent");
const t = require("../sdk/common/types");
const { createApp, renderImage } = require("../examples/provider-server");

const N = Number(arg("--n", 200));
const N_FIRST = Number(arg("--n-first", 40));
const N_CHAIN = Number(arg("--n-chain", 40));
const DELAYS = arg("--delays", "0,20,80").split(",").map(Number);
const BLOCK_TIMES = arg("--block-times", "2,12").split(",").map(Number);
const PRICE = 1000n; // 0.001 USDC
const PATH = "/v1/images/generate";

const listen = (app) => new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
const close = (s) => new Promise((r) => { s.closeAllConnections?.(); s.close(r); });

async function main() {
  const out = csvWriter("exp1-latency.csv", ["mode", "delay_ms", "block_time_s", "i", "latency_ms"]);
  const env = await harness.setup();
  const servers = [];
  try {
    // ── 共用：供應商（sdk/provider）與已入金的使用者 ──
    const providerWallet = new ethers.Wallet(env.keys[env.ROLE.provider]);
    const made = createApp({
      wallet: providerWallet, allowMemoryStore: true,
      chainId: 31337,
      vault: env.manifest.contracts.vault,
      usdc: env.manifest.contracts.usdc,
      rpc: env.provider,
      gatewayUrl: env.baseUrl,
      price: PRICE,
      now: () => env.clock.nowSec(),
    });
    const providerServer = await listen(made.app);
    servers.push(providerServer);
    const providerUrl = `http://127.0.0.1:${providerServer.address().port}`;
    await env.registerProvider("provider", 100_000000n, providerUrl);
    await env.mintAndDeposit("user", 1000_000000n);
    await env.sync();
    const gatewayOrigin = new URL(env.baseUrl).origin;

    // ── B 的供應商：每次呼叫向 Gateway 線上驗證 ──
    let verifyUrl = null; // 每個延遲設定換一次（經過注入延遲的代理）
    const appB = express();
    appB.post("/b/generate", express.json(), async (req, res) => {
      const payment = t.decodeHeader(req.headers[t.HEADERS.PAYMENT_SIGNATURE.toLowerCase()]);
      const r = await fetch(`${verifyUrl}/v1/x402/verify`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          paymentPayload: payment,
          paymentRequirements: { scheme: t.SCHEME, network: "eip155:31337", payTo: providerWallet.address, asset: env.manifest.contracts.usdc, amount: PRICE.toString() },
        }),
      });
      const v = await r.json();
      if (!v.isValid) return res.status(402).json({ error: v.invalidReason });
      res.json({ image: renderImage(req.body.prompt) });
    });
    const serverB = await listen(appB);
    servers.push(serverB);

    for (const d of DELAYS) {
      const toProvider = await delayProxy(providerUrl, d);
      const toProviderB = await delayProxy(`http://127.0.0.1:${serverB.address().port}`, d);
      const toGateway = await delayProxy(gatewayOrigin, d); // 用戶端↔Gateway 與 供應商↔Gateway
      verifyUrl = toGateway.url;
      const mkAgent = (calls) =>
        new Agent({
          wallet: env.wallets.user, deployment: { vault: env.manifest.contracts.vault, registry: env.manifest.contracts.registry },
          gatewayUrl: `${toGateway.url}/v1`,
          policy: { callsPerSession: calls, maxCapPerSession: 10_000000n, ttlSeconds: 3600, maxSessionsPerMinute: 1e9 }, // 量測用：關閉開新會話的頻率上限
          now: () => env.clock.nowSec(),
        });

      // C：同一個會話內的呼叫
      const agent = mkAgent(N + 20);
      const p = { ...(await agent.resolveProvider(providerWallet.address)) };
      await agent.call(p, PATH, { body: { prompt: "warm-up" }, via: toProvider.url });
      for (let i = 0; i < N; i++) {
        const t0 = now();
        const r = await agent.call(p, PATH, { body: { prompt: `c-${d}-${i}` }, via: toProvider.url });
        const ms = now() - t0;
        if (r.status !== 200 || r.newSession) throw new Error(`C call failed: ${r.status}`);
        out.row({ mode: "C", delay_ms: d, block_time_s: "", i, latency_ms: ms.toFixed(3) });
      }

      // C-first：每次都從沒有憑證開始（詢價 → 查餘額 → prepare → 簽名 → 簽發 → 呼叫）
      const fresh = mkAgent(2);
      await fresh.init();
      for (let i = 0; i < N_FIRST; i++) {
        fresh.sessions.clear();
        const t0 = now();
        const r = await fresh.call(p, PATH, { body: { prompt: `cf-${d}-${i}` }, via: toProvider.url });
        const ms = now() - t0;
        if (r.status !== 200 || !r.newSession) throw new Error(`C-first call failed: ${r.status}`);
        out.row({ mode: "C-first", delay_ms: d, block_time_s: "", i, latency_ms: ms.toFixed(3) });
      }

      // B：一張憑證，每次呼叫由供應商向 Gateway 驗證
      const issued = await env.issue("user", "provider", 1_000000n, 3600);
      if (issued.res.status !== 200) throw new Error("issue failed: " + JSON.stringify(issued.res.body));
      const header = t.encodeHeader(issued.res.body.paymentPayload);
      for (let i = -1; i < N; i++) {
        const t0 = now();
        const r = await fetch(`${toProviderB.url}/b/generate`, {
          method: "POST",
          headers: { "content-type": "application/json", [t.HEADERS.PAYMENT_SIGNATURE]: header },
          body: JSON.stringify({ prompt: `b-${d}-${i}` }),
        });
        await r.arrayBuffer();
        const ms = now() - t0;
        if (r.status !== 200) throw new Error(`B call failed: ${r.status}`);
        if (i >= 0) out.row({ mode: "B", delay_ms: d, block_time_s: "", i, latency_ms: ms.toFixed(3) });
      }
      console.log(`[exp1] delay ${d} ms: C, C-first, B done`);
      for (const x of [toProvider, toProviderB, toGateway]) await x.close();
    }

    // ── A：逐筆鏈上支付（另一條有出塊時間的鏈）──
    const artifact = require("../../foundry/out/MockUSDC.sol/MockUSDC.json");
    for (const blockTime of BLOCK_TIMES) {
      const chain = await harness.startAnvil(31339, ["--block-time", String(blockTime)]);
      try {
        chain.provider.pollingInterval = 100;
        const deployer = new ethers.Wallet(env.keys[env.ROLE.owner], chain.provider);
        const payee = new ethers.Wallet(env.keys[env.ROLE.provider], chain.provider);
        const payer = new ethers.Wallet(env.keys[env.ROLE.user]);
        const usdc = await new ethers.ContractFactory(artifact.abi, artifact.bytecode.object, deployer).deploy();
        await usdc.waitForDeployment();
        await (await usdc.mint(payer.address, 1000_000000n)).wait();
        const usdcAddress = await usdc.getAddress();
        const domain = { name: "USD Coin", version: "2", chainId: 31339, verifyingContract: usdcAddress };
        const types = {
          TransferWithAuthorization: [
            { name: "from", type: "address" },
            { name: "to", type: "address" },
            { name: "value", type: "uint256" },
            { name: "validAfter", type: "uint256" },
            { name: "validBefore", type: "uint256" },
            { name: "nonce", type: "bytes32" },
          ],
        };
        const asPayee = usdc.connect(payee);
        const appA = express();
        appA.post("/a/generate", express.json(), async (req, res) => {
          const a = req.body.authorization;
          const tx = await asPayee.transferWithAuthorization(a.from, a.to, a.value, a.validAfter, a.validBefore, a.nonce, a.v, a.r, a.s);
          await tx.wait(1); // 等 1 個確認後才服務
          res.json({ image: renderImage(req.body.prompt), tx: tx.hash });
        });
        const serverA = await listen(appA);
        const delays = blockTime === BLOCK_TIMES[0] ? DELAYS : [0];
        const n = blockTime === BLOCK_TIMES[0] ? N_CHAIN : Math.max(10, Math.floor(N_CHAIN / 2));
        for (const d of delays) {
          const toA = await delayProxy(`http://127.0.0.1:${serverA.address().port}`, d);
          for (let i = 0; i < n; i++) {
            await sleep(Math.random() * blockTime * 1000);
            const t0 = now();
            const msg = { from: payer.address, to: payee.address, value: PRICE, validAfter: 0, validBefore: Math.floor(Date.now() / 1000) + 3600, nonce: ethers.hexlify(ethers.randomBytes(32)) };
            const sig = ethers.Signature.from(await payer.signTypedData(domain, types, msg));
            const r = await fetch(`${toA.url}/a/generate`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ prompt: `a-${i}`, authorization: { ...msg, value: msg.value.toString(), v: sig.v, r: sig.r, s: sig.s } }),
            });
            await r.arrayBuffer();
            const ms = now() - t0;
            if (r.status !== 200) throw new Error(`A call failed: ${r.status}`);
            out.row({ mode: "A", delay_ms: d, block_time_s: blockTime, i, latency_ms: ms.toFixed(3) });
          }
          await toA.close();
          console.log(`[exp1] A: block time ${blockTime} s, delay ${d} ms done (${n} calls)`);
        }
        await close(serverA);
      } finally {
        chain.provider.destroy();
        await harness.stopProc(chain.proc);
      }
    }

    saveRunInfo("exp1-latency", { n: N, nFirst: N_FIRST, nChain: N_CHAIN, delaysMs: DELAYS, blockTimesS: BLOCK_TIMES, priceMicroUsdc: PRICE.toString(), environment: "local anvil + PostgreSQL + Redis (docker), single machine" });
    console.log(`[exp1] wrote ${out.file}`);
  } finally {
    for (const s of servers) await close(s);
    await harness.teardown(env);
  }
}

main().catch((e) => {
  console.error("[exp1] FAILED:", e.message);
  process.exit(1);
});
