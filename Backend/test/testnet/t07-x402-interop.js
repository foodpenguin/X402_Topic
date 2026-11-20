#!/usr/bin/env node
// test/testnet/t07-x402-interop.js
// 與外部 x402 的互通驗收（TODO §21 X4-08；D23）：Base Sepolia，真實的 Circle USDC（FiatToken v2.2）。
// Backend/interop/run-local.mjs 在本機 anvil＋MockUSDC 驗過的三個情境，這裡在測試網重跑，另加一個指向官方 facilitator 的情境：
//
//   I1  官方 @x402/fetch 客戶端 → 本專案的供應商（examples/provider-server）；exact 的 facilitator 是本專案 Gateway
//   I2  本專案的代理（sdk/agent 的 payExact）→ 官方 @x402/express 服務；facilitator 經 HTTPFacilitatorClient 指向本專案 Gateway
//   I3  官方客戶端 → 只提供 settle402-batch 的供應商：沒有可用的付款方式，必須放棄而不是誤付
//   I4  官方客戶端 → 本專案的供應商，但 exact 的 facilitator 是官方的 https://x402.org/facilitator（不經本專案 Gateway）
//
// 每個付款情境核對：HTTP 200 與內容、PAYMENT-RESPONSE 帶交易雜湊、該交易成功、付款人與收款人的錢包 USDC 各剛好變動一次價格、
// 付款人在 Vault 的餘額不變（exact 不經過 Vault）。I1、I2 另核對 gas 由本專案 Gateway 的代送者支付；I4 核對不是本專案的代送者。
//
// 與本機版的差異：
//   - 用測試網的真實 USDC，不能 mint；付款人用既有的測試帳戶（user2、user），每次 0.05 USDC。
//   - 不設定 spendControls：Base Sepolia 的 USDC 是官方客戶端的預設資產（這正是要驗收的行為之一）。
//   - 測試網的帳戶沒有 provider2，收款人一律是 provider；情境依序執行，各自以前後差額核對。
//
// 會送出測試網的真實交易：I1、I2 各一筆（本專案代送者付 gas）、I4 一筆（官方 facilitator 付 gas）。約需 2～5 分鐘。
// 前提：soak 沒有在跑（共用資料庫與代送者的 nonce），Backend/interop 已 npm ci。
// 結果寫入 test/testnet/evidence/t07-x402-interop.json（只含公開資料：地址、金額、交易雜湊）。
//
//   node test/testnet/t07-x402-interop.js

"use strict";

const fs = require("fs");
const path = require("path");
const { createRequire } = require("module");
const { ethers } = require("ethers");
const { setup, teardown, log, saveEvidence, sleep } = require("./env");
const { shortMessage } = require("../../sdk/common/redact");

// 官方套件只裝在 Backend/interop（Backend/sdk 不依賴它們）；四個套件都有 CommonJS 進入點
const INTEROP = path.join(__dirname, "..", "..", "interop");
const ireq = createRequire(path.join(INTEROP, "package.json"));
const { paymentMiddleware, x402ResourceServer } = ireq("@x402/express");
const { HTTPFacilitatorClient } = ireq("@x402/core/server");
const { ExactEvmScheme: ExactServerScheme } = ireq("@x402/evm/exact/server");
const { ExactEvmScheme: ExactClientScheme } = ireq("@x402/evm/exact/client");
const { wrapFetchWithPayment, x402Client, decodePaymentResponseHeader } = ireq("@x402/fetch");
const { privateKeyToAccount } = ireq("viem/accounts");
const express = ireq("express");

const { createApp } = require("../../examples/provider-server");
const { Agent } = require("../../sdk/agent");

const PRICE = 50000n; // 0.05 USDC
const OFFICIAL_FACILITATOR = "https://x402.org/facilitator";

function check(cond, msg, detail) {
  if (!cond) throw Object.assign(new Error(`check failed: ${msg}`), { detail });
}

const listen = (app) =>
  new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });

async function main() {
  const versions = {};
  for (const p of ["@x402/core", "@x402/evm", "@x402/express", "@x402/fetch", "viem"]) {
    versions[p] = JSON.parse(fs.readFileSync(path.join(INTEROP, "node_modules", p, "package.json"), "utf8")).version;
  }
  const ev = { versions, network: "eip155:84532", price: PRICE.toString(), scenarios: {} };
  const servers = [];
  let stopLoop = false;
  let loop = null;

  const env = await setup({ env: { X402_EXACT_ENABLED: "true", X402_EXACT_SETTLE_WAIT_MS: "30000", GASLESS_POLL_MS: "500" } });
  try {
    const gasless = require("../../src/gasless");
    const gw = require("../../src/workers/gaslessRelayer");
    // 代送 worker：正式環境由 workers 行程執行；soak 停著，這裡自己跑
    loop = (async () => {
      while (!stopLoop) {
        await gw.runOnce().catch((e) => log("relayer round failed", { error: shortMessage(e) }));
        await sleep(500);
      }
    })();

    const network = env.config.chain.caip2;
    check(network === "eip155:84532", "running on Base Sepolia", { network });
    const usdcAddr = ethers.getAddress(env.manifest.contracts.usdc);
    const vault = ethers.getAddress(env.manifest.contracts.vault);
    const facilitatorUrl = `${env.baseUrl}/x402`;
    const relayer = ethers.getAddress(gasless.relayerAddress(gasless.KIND.EXACT));
    const payTo = env.address("provider");
    ev.addresses = { usdc: usdcAddr, vault, relayer, payTo };
    log("environment", ev.addresses);

    const usdcBal = (a) => env.read.usdc.balanceOf(a);
    const vaultBal = (a) => env.read.vault.getUserBalance(a);
    const snapshot = async (payer) => ({ payer: await usdcBal(payer), payTo: await usdcBal(payTo), payerVault: await vaultBal(payer) });
    const receiptOf = async (hash) => {
      // 交易由別人（Gateway 或官方 facilitator）送出：等它出現在鏈上
      let r = null;
      for (let i = 0; i < 60 && !r; i++) {
        r = await env.provider.getTransactionReceipt(hash);
        if (!r) await sleep(2000);
      }
      check(r && r.status === 1, "settlement transaction succeeded", { hash, status: r && r.status });
      return r;
    };
    // 收款與付款的錢包餘額：RPC 讀到的可能還是舊區塊，等到變動出現（最多約 60 秒）
    const settled = async (payer, before) => {
      for (let i = 0; i < 30; i++) {
        const after = await snapshot(payer);
        if (after.payer !== before.payer || after.payTo !== before.payTo) return after;
        await sleep(2000);
      }
      return snapshot(payer);
    };
    const assertOneTransfer = (name, before, after) => {
      check(before.payer - after.payer === PRICE, `${name}: the payer's wallet paid exactly the price once`, { before, after });
      check(after.payTo - before.payTo === PRICE, `${name}: the payee's wallet received exactly the price once`, { before, after });
      check(after.payerVault === before.payerVault, `${name}: the payer's Vault balance is unchanged (exact does not go through the Vault)`, { before, after });
    };
    // 不設定 spendControls：Base Sepolia 的 USDC 是官方客戶端的預設資產
    const officialClient = (name) =>
      x402Client.fromConfig({ schemes: [{ network: "eip155:*", client: new ExactClientScheme(privateKeyToAccount(env.keyOf(name))) }] });
    const providerApp = (exact) =>
      createApp({
        wallet: new ethers.Wallet(env.keyOf("provider")),
        chainId: 84532,
        vault,
        usdc: usdcAddr,
        rpc: env.provider,
        price: PRICE,
        allowMemoryStore: true,
        ...(exact ? { exact } : {}),
      }).app;

    // ── I1：官方客戶端 → 本專案的供應商（facilitator = 本專案 Gateway）──
    {
      const payer = env.address("user2");
      const s = await listen(providerApp({ facilitatorUrl, timeoutMs: 60000 }));
      servers.push(s);
      const url = `http://127.0.0.1:${s.address().port}/v1/images/generate`;
      const before = await snapshot(payer);
      const t0 = Date.now();
      const res = await wrapFetchWithPayment(fetch, officialClient("user2"))(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prompt: "interop testnet" }),
      });
      const body = await res.json().catch(() => null);
      check(res.status === 200, "I1 status 200", { status: res.status, body });
      const pr = decodePaymentResponseHeader(res.headers.get("PAYMENT-RESPONSE"));
      check(pr.success === true && /^0x[0-9a-f]{64}$/.test(pr.transaction), "I1 PAYMENT-RESPONSE carries the transaction", pr);
      const rc = await receiptOf(pr.transaction);
      check(ethers.getAddress(rc.from) === relayer, "I1 this gateway's relayer paid the gas", { from: rc.from, relayer });
      check(body && body.billed && body.billed.scheme === "exact", "I1 the handler saw an exact payment", body && body.billed);
      assertOneTransfer("I1", before, await settled(payer, before));
      ev.scenarios.I1 = {
        ok: true,
        description: "official @x402/fetch client pays this project's provider (exact; facilitator = this gateway)",
        transaction: pr.transaction,
        blockNumber: rc.blockNumber,
        gasPaidBy: rc.from,
        payer,
        payTo,
        amount: PRICE.toString(),
        ms: Date.now() - t0,
      };
      log("I1 ok", { transaction: pr.transaction, ms: ev.scenarios.I1.ms });
    }

    // ── I2：本專案的代理 → 官方 @x402/express 服務（facilitator = 本專案 Gateway）──
    {
      const payer = env.address("user");
      const resourceServer = new x402ResourceServer(new HTTPFacilitatorClient({ url: facilitatorUrl })).register(network, new ExactServerScheme());
      const app = express();
      app.use(
        paymentMiddleware(
          {
            "GET /weather": {
              accepts: [{ scheme: "exact", price: { amount: PRICE.toString(), asset: usdcAddr, extra: { name: "USDC", version: "2" } }, network, payTo }],
              description: "official express server (testnet interop)",
            },
          },
          resourceServer
        )
      );
      app.get("/weather", (req, res) => res.json({ report: "sunny" }));
      const s = await listen(app);
      servers.push(s);
      const url = `http://127.0.0.1:${s.address().port}/weather`;
      const before = await snapshot(payer);
      const t0 = Date.now();
      const agent = new Agent({
        wallet: new ethers.Wallet(env.keyOf("user"), env.provider),
        gatewayUrl: env.baseUrl,
        deployment: { vault, registry: env.manifest.contracts.registry },
        policy: { exact: { enabled: true, maxAmount: 1_000000n } },
      });
      const r = await agent.payExact(url);
      check(r.status === 200 && r.data && r.data.report === "sunny", "I2 status 200 and content", { status: r.status, data: r.data });
      check(/^0x[0-9a-f]{64}$/.test((r.payment && r.payment.transaction) || ""), "I2 PAYMENT-RESPONSE carries the transaction", r.payment);
      const rc = await receiptOf(r.payment.transaction);
      check(ethers.getAddress(rc.from) === relayer, "I2 this gateway's relayer paid the gas", { from: rc.from, relayer });
      assertOneTransfer("I2", before, await settled(payer, before));
      ev.scenarios.I2 = {
        ok: true,
        description: "this project's agent (payExact) pays an official @x402/express server (facilitator = this gateway via HTTPFacilitatorClient)",
        transaction: r.payment.transaction,
        blockNumber: rc.blockNumber,
        gasPaidBy: rc.from,
        payer,
        payTo,
        amount: PRICE.toString(),
        ms: Date.now() - t0,
      };
      log("I2 ok", { transaction: r.payment.transaction, ms: ev.scenarios.I2.ms });
    }

    // ── I3：官方客戶端 → 只提供 settle402-batch 的供應商 ──
    {
      const payer = env.address("user2");
      const s = await listen(providerApp(null));
      servers.push(s);
      const url = `http://127.0.0.1:${s.address().port}/v1/images/generate`;
      const before = await snapshot(payer);
      let outcome;
      try {
        const res = await wrapFetchWithPayment(fetch, officialClient("user2"))(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ prompt: "x" }),
        });
        outcome = { status: res.status };
      } catch (e) {
        outcome = { error: shortMessage(e).slice(0, 200) };
      }
      check(outcome.error || outcome.status === 402, "I3 the official client does not pay a settle402-batch-only provider", outcome);
      await sleep(4000); // 若真的誤付，給交易幾個區塊出現
      const after = await snapshot(payer);
      check(after.payer === before.payer && after.payTo === before.payTo, "I3 no funds moved", { before, after });
      ev.scenarios.I3 = { ok: true, description: "official client facing a settle402-batch-only provider gives up without paying", outcome };
      log("I3 ok", outcome);
    }

    // ── I4：官方客戶端 → 本專案的供應商，facilitator = 官方 x402.org ──
    {
      const payer = env.address("user2");
      const s = await listen(providerApp({ facilitatorUrl: OFFICIAL_FACILITATOR, timeoutMs: 60000 }));
      servers.push(s);
      const url = `http://127.0.0.1:${s.address().port}/v1/images/generate`;
      const before = await snapshot(payer);
      const t0 = Date.now();
      const res = await wrapFetchWithPayment(fetch, officialClient("user2"))(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prompt: "interop via x402.org" }),
      });
      const body = await res.json().catch(() => null);
      check(res.status === 200, "I4 status 200", { status: res.status, body });
      const pr = decodePaymentResponseHeader(res.headers.get("PAYMENT-RESPONSE"));
      check(pr.success === true && /^0x[0-9a-f]{64}$/.test(pr.transaction), "I4 PAYMENT-RESPONSE carries the transaction", pr);
      const rc = await receiptOf(pr.transaction);
      check(ethers.getAddress(rc.from) !== relayer, "I4 the official facilitator (not this gateway) paid the gas", { from: rc.from, relayer });
      check(body && body.billed && body.billed.scheme === "exact", "I4 the handler saw an exact payment", body && body.billed);
      assertOneTransfer("I4", before, await settled(payer, before));
      ev.scenarios.I4 = {
        ok: true,
        description: "official @x402/fetch client pays this project's provider; exact facilitator = https://x402.org/facilitator (not this gateway)",
        transaction: pr.transaction,
        blockNumber: rc.blockNumber,
        gasPaidBy: rc.from,
        payer,
        payTo,
        amount: PRICE.toString(),
        ms: Date.now() - t0,
      };
      log("I4 ok", { transaction: pr.transaction, gasPaidBy: rc.from, ms: ev.scenarios.I4.ms });
    }

    // 本專案 Gateway 只代送了 I1、I2 兩筆，而且都已確認；I4 不經過它
    const exactTxs = new Set([ev.scenarios.I1.transaction, ev.scenarios.I2.transaction].map((h) => h.toLowerCase()));
    const rows = await env.prisma.relayRequest.findMany({ where: { kind: "EXACT", txHash: { in: [...exactTxs] } } });
    check(rows.length === 2 && rows.every((r) => r.status === "CONFIRMED"), "exactly two exact relay requests for I1 and I2, both confirmed", rows.map((r) => r.status));
    const viaUs = await env.prisma.relayRequest.count({ where: { kind: "EXACT", txHash: ev.scenarios.I4.transaction.toLowerCase() } });
    check(viaUs === 0, "I4 did not go through this gateway", { viaUs });
    ev.relayRequests = rows.map((r) => ({ status: r.status, txHash: r.txHash, payer: r.account, payTo: r.beneficiary, amount: r.amount.toString(), external: r.external }));
    ev.ok = true;
  } catch (e) {
    ev.ok = false;
    ev.error = { message: shortMessage(e), detail: e.detail === undefined ? null : JSON.parse(JSON.stringify(e.detail, (k, v) => (typeof v === "bigint" ? v.toString() : v))) };
    throw e;
  } finally {
    stopLoop = true;
    if (loop) await loop;
    for (const s of servers) {
      s.closeAllConnections?.();
      await new Promise((r) => s.close(r));
    }
    const file = saveEvidence("t07-x402-interop", ev);
    log(ev.ok ? "PASSED" : "FAILED", { evidence: file });
    await teardown(env);
  }
}

main().then(
  () => process.exit(0),
  (e) => {
    console.error("[t07] FAILED:", shortMessage(e));
    if (e.detail !== undefined) console.error(JSON.stringify(e.detail, (k, v) => (typeof v === "bigint" ? v.toString() : v)).slice(0, 2000));
    process.exit(1);
  }
);
