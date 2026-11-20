// Backend/interop/run-local.mjs
// 與官方 x402 SDK 的互通驗證（D23；TODO §21 X4-06）：本機 anvil ＋ PostgreSQL ＋ Redis ＋ 本專案的 Gateway（沒有 mock）。
//
//   I1  官方 @x402/fetch 客戶端 → 本專案的供應商（examples/provider-server，exact 的 facilitator 是本專案 Gateway）
//   I2  本專案的代理（sdk/agent 的 payExact） → 官方 @x402/express 服務（facilitator 是本專案 Gateway 的 /v1/x402）
//   I3  官方客戶端 → 只提供 settle402-batch 的供應商：客戶端沒有可用的付款方式，必須放棄而不是誤付
//
// 每個情境都核對付款人與收款人的 USDC 餘額變化、鏈上只有一筆轉帳、PAYMENT-RESPONSE 的內容。
// 結果寫到 interop/results/local.json。前提：npm run test:env:up（測試用 PostgreSQL／Redis）、anvil 與 forge 在 PATH 上。
// 用法：cd Backend/interop && npm install && npm run local

import { createRequire } from "module";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { paymentMiddleware, x402ResourceServer } from "@x402/express";
import { HTTPFacilitatorClient } from "@x402/core/server";
import { ExactEvmScheme as ExactServerScheme } from "@x402/evm/exact/server";
import { ExactEvmScheme as ExactClientScheme } from "@x402/evm/exact/client";
import { wrapFetchWithPayment, x402Client, decodePaymentResponseHeader } from "@x402/fetch";
import { privateKeyToAccount } from "viem/accounts";

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const { setup, teardown, KEYS, ROLE } = require("../test/integration/harness");
const { ethers } = require("ethers");
const express = require("express");
const { createApp } = require("../examples/provider-server");
const { Agent } = require("../sdk/agent");

const PRICE = 50000n; // 0.05 USDC
const results = { startedAt: new Date().toISOString(), versions: {}, scenarios: {} };
for (const p of ["@x402/core", "@x402/evm", "@x402/express", "@x402/fetch", "viem"]) {
  results.versions[p] = JSON.parse(fs.readFileSync(path.join(here, "node_modules", p, "package.json"), "utf8")).version;
}

function check(cond, msg, detail) {
  if (!cond) throw Object.assign(new Error(`check failed: ${msg}`), { detail });
}

const listen = (app) =>
  new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });

let env;
let stopLoop = false;
const servers = [];
try {
  env = await setup({ env: { X402_EXACT_ENABLED: "true", X402_EXACT_SETTLE_WAIT_MS: "20000", GASLESS_POLL_MS: "500" } });
  const gw = require("../src/workers/gaslessRelayer");
  // 背景：代送 worker（正式環境由 workers 行程執行）
  const loop = (async () => {
    while (!stopLoop) {
      await gw.runOnce().catch((e) => console.error("relayer:", e.message));
      await new Promise((r) => setTimeout(r, 300));
    }
  })();

  const usdcAddr = ethers.getAddress(env.manifest.contracts.usdc);
  const vault = ethers.getAddress(env.manifest.contracts.vault);
  const network = "eip155:31337";
  const facilitatorUrl = `${env.baseUrl}/x402`;
  const usdc = env.read.usdc;
  const bal = (a) => usdc.balanceOf(a);
  const mint = (name, amount) => env.send(env.contracts(env.wallets.owner).usdc.mint(env.address(name), amount));
  const relayer = env.address("sender");
  // 官方客戶端預設只付「已知的預設資產」（各鏈的官方 USDC）；本機的 MockUSDC 不在其中，以 spendControls 明確允許並設上限
  const officialClient = (key) =>
    x402Client.fromConfig({
      schemes: [{ network: "eip155:*", client: new ExactClientScheme(privateKeyToAccount(key)) }],
      spendControls: { allowedAssets: [{ network, asset: usdcAddr, maxAmountPerPayment: "1000000" }] },
    });
  const receiptOf = async (hash) => {
    const r = await env.provider.getTransactionReceipt(hash);
    check(r && r.status === 1, "settlement transaction succeeded", { hash });
    return r;
  };

  // ── I1：官方客戶端 → 本專案的供應商 ──
  {
    const payer = env.address("user2");
    const payTo = env.address("provider");
    await mint("user2", 1_000000n);
    const { app } = createApp({
      wallet: new ethers.Wallet(KEYS[ROLE.provider]),
      chainId: 31337,
      vault,
      usdc: usdcAddr,
      rpc: env.provider,
      price: PRICE,
      allowMemoryStore: true,
      exact: { facilitatorUrl },
    });
    const s = await listen(app);
    servers.push(s);
    const url = `http://127.0.0.1:${s.address().port}/v1/images/generate`;
    const before = { payer: await bal(payer), payTo: await bal(payTo) };

    const pay = wrapFetchWithPayment(fetch, officialClient(KEYS[ROLE.user2]));
    const res = await pay(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ prompt: "interop" }) });
    const body = await res.json();
    check(res.status === 200, "I1 status 200", { status: res.status, body });
    const pr = decodePaymentResponseHeader(res.headers.get("PAYMENT-RESPONSE"));
    check(pr.success === true && /^0x[0-9a-f]{64}$/.test(pr.transaction), "I1 PAYMENT-RESPONSE carries the transaction", pr);
    const rc = await receiptOf(pr.transaction);
    check(ethers.getAddress(rc.from) === relayer, "I1 the gateway relayer paid the gas");
    const after = { payer: await bal(payer), payTo: await bal(payTo) };
    check(before.payer - after.payer === PRICE && after.payTo - before.payTo === PRICE, "I1 exactly one transfer of the price", { before, after });
    check(body.billed && body.billed.scheme === "exact", "I1 the handler saw an exact payment", body.billed);
    results.scenarios.I1 = {
      ok: true,
      description: "official @x402/fetch client pays this project's provider (exact; facilitator = this gateway)",
      transaction: pr.transaction,
      payer,
      payTo,
      amount: PRICE.toString(),
      paymentResponse: pr,
    };
    console.log("I1 ok", pr.transaction);
  }

  // ── I2：本專案的代理 → 官方 @x402/express 服務 ──
  {
    const payTo = env.address("provider2");
    const payer = env.address("user");
    await mint("user", 1_000000n);
    const resourceServer = new x402ResourceServer(new HTTPFacilitatorClient({ url: facilitatorUrl })).register(network, new ExactServerScheme());
    const app = express();
    app.use(
      paymentMiddleware(
        {
          "GET /weather": {
            accepts: [{ scheme: "exact", price: { amount: PRICE.toString(), asset: usdcAddr, extra: { name: "USD Coin", version: "2" } }, network, payTo }],
            description: "official express server (interop)",
          },
        },
        resourceServer
      )
    );
    app.get("/weather", (req, res) => res.json({ report: "sunny" }));
    const s = await listen(app);
    servers.push(s);
    const url = `http://127.0.0.1:${s.address().port}/weather`;
    const before = { payer: await bal(payer), payTo: await bal(payTo) };

    const agent = new Agent({
      wallet: new ethers.Wallet(KEYS[ROLE.user], env.provider),
      gatewayUrl: env.baseUrl,
      deployment: { vault, registry: env.manifest.contracts.registry },
      policy: { exact: { enabled: true, maxAmount: 1_000000n } },
    });
    const r = await agent.payExact(url);
    check(r.status === 200 && r.data.report === "sunny", "I2 status 200 and content", r);
    check(/^0x[0-9a-f]{64}$/.test(r.payment.transaction || ""), "I2 PAYMENT-RESPONSE carries the transaction", r.payment);
    const rc = await receiptOf(r.payment.transaction);
    check(ethers.getAddress(rc.from) === relayer, "I2 the gateway relayer paid the gas");
    const after = { payer: await bal(payer), payTo: await bal(payTo) };
    check(before.payer - after.payer === PRICE && after.payTo - before.payTo === PRICE, "I2 exactly one transfer of the price", { before, after });
    results.scenarios.I2 = {
      ok: true,
      description: "this project's agent (payExact) pays an official @x402/express server (facilitator = this gateway via HTTPFacilitatorClient)",
      transaction: r.payment.transaction,
      payer,
      payTo,
      amount: PRICE.toString(),
    };
    console.log("I2 ok", r.payment.transaction);
  }

  // ── I3：官方客戶端 → 只提供 settle402-batch 的供應商 ──
  {
    const payer = env.address("user2");
    const { app } = createApp({
      wallet: new ethers.Wallet(KEYS[ROLE.provider]),
      chainId: 31337,
      vault,
      usdc: usdcAddr,
      rpc: env.provider,
      price: PRICE,
      allowMemoryStore: true,
    });
    const s = await listen(app);
    servers.push(s);
    const url = `http://127.0.0.1:${s.address().port}/v1/images/generate`;
    const before = await bal(payer);
    const pay = wrapFetchWithPayment(fetch, officialClient(KEYS[ROLE.user2]));
    let outcome;
    try {
      const res = await pay(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ prompt: "x" }) });
      outcome = { status: res.status };
    } catch (e) {
      outcome = { error: e.message };
    }
    check(outcome.error || outcome.status === 402, "I3 the official client does not pay a settle402-batch-only provider", outcome);
    check((await bal(payer)) === before, "I3 no funds moved");
    results.scenarios.I3 = { ok: true, description: "official client facing a settle402-batch-only provider gives up without paying", outcome };
    console.log("I3 ok", JSON.stringify(outcome));
  }

  const rows = await env.prisma.relayRequest.findMany({ where: { kind: "EXACT" } });
  check(rows.length === 2 && rows.every((r) => r.status === "CONFIRMED"), "exactly two exact relay requests, both confirmed", rows.map((r) => r.status));
  results.relayRequests = rows.map((r) => ({ status: r.status, txHash: r.txHash, payer: r.account, payTo: r.beneficiary, amount: r.amount.toString(), external: r.external }));
  results.ok = true;
  stopLoop = true;
  await loop;
} catch (e) {
  results.ok = false;
  results.error = { message: e.message, detail: e.detail === undefined ? null : JSON.parse(JSON.stringify(e.detail, (k, v) => (typeof v === "bigint" ? v.toString() : v))) };
  console.error(e);
  process.exitCode = 1;
} finally {
  stopLoop = true;
  for (const s of servers) {
    s.closeAllConnections?.();
    await new Promise((r) => s.close(r));
  }
  if (env) await teardown(env);
  results.finishedAt = new Date().toISOString();
  fs.mkdirSync(path.join(here, "results"), { recursive: true });
  fs.writeFileSync(path.join(here, "results", "local.json"), JSON.stringify(results, null, 2) + "\n");
  console.log(JSON.stringify({ ok: results.ok, scenarios: Object.keys(results.scenarios) }));
}
