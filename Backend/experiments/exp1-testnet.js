#!/usr/bin/env node
// experiments/exp1-testnet.js
// EXP-1（公開測試網）：Base Sepolia 上每次 API 呼叫的端對端延遲。**會送出測試網的真實交易。**
//
//   A  逐筆鏈上支付   每次呼叫付一筆真實 USDC 的 EIP-3009 transferWithAuthorization（供應商送出並付 gas），等 1 個確認後才服務
//   C  直連（本專案） 憑證加會話 Voucher，供應商離線驗證並回簽票根；C-first 為取得憑證的第一次呼叫
//
// 供應商與代理都在本機（彼此之間沒有網路延遲）；A 的時間主要是等交易被納入區塊（經公開 RPC），C 的時間是簽名與驗證。
// 前提：供應商（user2）已在鏈上登記，代理帳戶（.state/t06-agent-key.json）的帳本有餘額（test/testnet/t06-agent.js 會完成這兩項）。
// 代理一律經 via 連到本機的供應商，不論鏈上登記的端點是什麼（登記的可能是常駐的公開端點）。
//
//   node experiments/exp1-testnet.js [--n 30] [--n-first 5] [--port 4031]
// 輸出 experiments/data/exp1-testnet.csv（mode, i, latency_ms, tx）。

"use strict";

const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const express = require("express");
const { ethers } = require("ethers");
const { csvWriter, saveRunInfo, arg, now, sleep } = require("./lib");
const { Agent } = require("../sdk/agent");
const { FileStore } = require("../sdk/provider");
const { createApp, renderImage } = require("../examples/provider-server");

const N = Number(arg("--n", 30));
const N_FIRST = Number(arg("--n-first", 5));
const PRICE = 1000n; // 0.001 USDC
const PATH = "/v1/images/generate";
const PORT = Number(arg("--port", 4031)); // 不用 4021：常駐的示範供應商占用

async function main() {
  const { setup, teardown, log } = require("../test/testnet/env");
  const env = await setup();
  const out = csvWriter("exp1-testnet.csv", ["mode", "i", "latency_ms", "tx"]);
  const servers = [];
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), "x402-exp1-"));
  try {
    const stateDir = path.join(__dirname, "..", "test", "testnet", ".state");
    const agentKey = JSON.parse(fs.readFileSync(path.join(stateDir, "t06-agent-key.json"), "utf8")).privateKey;
    const agentWallet = new ethers.Wallet(agentKey, env.provider);
    const providerName = "user2";
    const providerAddress = env.address(providerName);
    const registered = await env.read.registry.getProvider(providerAddress);
    assert.ok(registered.isActive, "the provider (user2) must be registered and active; run test/testnet/t06-agent.js first");
    const localProvider = `http://127.0.0.1:${PORT}`;

    // ── C：直連 ──
    const made = createApp({
      wallet: new ethers.Wallet(env.keyOf(providerName)),
      chainId: 84532,
      vault: env.manifest.contracts.vault,
      usdc: env.manifest.contracts.usdc,
      rpc: env.provider,
      gatewayUrl: env.baseUrl,
      price: PRICE,
      store: new FileStore(storeDir),
    });
    const server = await new Promise((resolve) => {
      const s = made.app.listen(PORT, "127.0.0.1", () => resolve(s));
    });
    servers.push(server);
    await env.sync();
    const mkAgent = (calls) =>
      new Agent({
        wallet: agentWallet,
        gatewayUrl: env.baseUrl,
        deployment: { vault: env.manifest.contracts.vault, registry: env.manifest.contracts.registry },
        policy: { callsPerSession: calls, ttlSeconds: 1800, maxSessionsPerMinute: 1e9 },
      });
    const agent = mkAgent(N + 5);
    const p = await agent.resolveProvider(providerAddress);
    const first = await agent.call(p, PATH, { body: { prompt: "warm-up" }, via: localProvider });
    assert.equal(first.status, 200);
    for (let i = 0; i < N; i++) {
      const t0 = now();
      const r = await agent.call(p, PATH, { body: { prompt: `c-${i}` }, via: localProvider });
      const ms = now() - t0;
      assert.deepEqual([r.status, r.newSession], [200, false]);
      out.row({ mode: "C", i, latency_ms: ms.toFixed(3), tx: "" });
    }
    const fresh = mkAgent(2);
    await fresh.init();
    for (let i = 0; i < N_FIRST; i++) {
      fresh.sessions.clear();
      const t0 = now();
      const r = await fresh.call(p, PATH, { body: { prompt: `cf-${i}` }, via: localProvider });
      const ms = now() - t0;
      assert.deepEqual([r.status, r.newSession], [200, true]);
      out.row({ mode: "C-first", i, latency_ms: ms.toFixed(3), tx: "" });
    }
    log("C done", { calls: N, first: N_FIRST });

    // ── A：逐筆鏈上支付（真實的 USDC）──
    const usdcAddress = env.manifest.contracts.usdc;
    const meta = new ethers.Contract(usdcAddress, ["function name() view returns (string)", "function version() view returns (string)"], env.provider);
    const domain = { name: await meta.name(), version: await meta.version(), chainId: 84532, verifyingContract: usdcAddress };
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
    const payee = env.wallets[providerName];
    const payer = env.wallets.user;
    const usdc = new ethers.Contract(
      usdcAddress,
      ["function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)"],
      payee
    );
    env.provider.pollingInterval = 250;
    const appA = express();
    appA.post("/a/generate", express.json(), async (req, res) => {
      try {
        const a = req.body.authorization;
        const tx = await usdc.transferWithAuthorization(a.from, a.to, a.value, a.validAfter, a.validBefore, a.nonce, a.v, a.r, a.s);
        await tx.wait(1);
        res.json({ image: renderImage(req.body.prompt), tx: tx.hash });
      } catch (e) {
        res.status(500).json({ error: e.shortMessage || e.message });
      }
    });
    const serverA = await new Promise((resolve) => {
      const s = appA.listen(0, "127.0.0.1", () => resolve(s));
    });
    servers.push(serverA);
    const urlA = `http://127.0.0.1:${serverA.address().port}/a/generate`;
    for (let i = 0; i < N; i++) {
      await sleep(Math.random() * 2000); // 不與出塊同步
      const t0 = now();
      const msg = { from: payer.address, to: payee.address, value: PRICE, validAfter: 0, validBefore: Math.floor(Date.now() / 1000) + 3600, nonce: ethers.hexlify(ethers.randomBytes(32)) };
      const sig = ethers.Signature.from(await payer.signTypedData(domain, types, msg));
      const r = await fetch(urlA, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prompt: `a-${i}`, authorization: { ...msg, value: msg.value.toString(), v: sig.v, r: sig.r, s: sig.s } }),
      });
      const body = await r.json();
      const ms = now() - t0;
      if (r.status !== 200) {
        log("A call failed; retrying after a pause", { error: body.error });
        await sleep(4000);
        i--;
        continue;
      }
      out.row({ mode: "A", i, latency_ms: ms.toFixed(3), tx: body.tx });
    }
    log("A done", { calls: N });

    // 把直連的用量回報掉，讓 Gateway 照常結算
    for (const rec of await made.provider.store.list()) if (rec.status === "OPEN") await made.provider.close(rec.macaroonId);
    for (let i = 0; i < 40; i++) {
      await env.workers.settlement.runOnce();
      const open = await env.prisma.macaroonTicket.count({ where: { providerAddress, status: "SETTLED", onChainStatus: { in: ["QUEUED", "SENDING"] } } });
      if (open === 0) break;
      await sleep(5000);
    }
    await env.sync();
    await env.assertReconciled(assert);
    saveRunInfo("exp1-testnet", { n: N, nFirst: N_FIRST, chainId: 84532, priceMicroUsdc: PRICE.toString(), note: "provider and agent on the same machine; RPC via a public endpoint" });
    log("done", { file: out.file });
  } finally {
    for (const s of servers) {
      s.closeAllConnections?.();
      await new Promise((r) => s.close(r));
    }
    fs.rmSync(storeDir, { recursive: true, force: true });
    await teardown(env);
  }
}

main().catch((e) => {
  console.error("[exp1-testnet] FAILED:", e.shortMessage || e.message);
  process.exit(1);
});
