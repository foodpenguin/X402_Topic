#!/usr/bin/env node
// test/testnet/t06-agent.js
// 無頭代理的閉環驗收（規格 v3 §15、§16）：Base Sepolia，真實的合約與 USDC。
// 供應商是 examples/provider-server.js（本機的 HTTP 服務），代理是 sdk/agent；兩者只使用 sdk/，以 HTTP 直接通訊。
// 會送出測試網的真實交易：供應商登記（質押）、代送入金、結算上鏈。約需 25～35 分鐘（多數時間在等 safe 區塊）。
//
// 前提：同 t04。供應商使用 user2 這把測試金鑰（需要 10 USDC 質押與少量 ETH；scripts/testnet/fund.js 已涵蓋）。
// 代理使用本腳本產生的一把新金鑰：這個帳戶**沒有任何 ETH**，只從 user 帳戶收到 1.5 USDC，之後的入金與付款都只靠簽名完成。
//
// 涵蓋：
//   A  供應商在鏈上登記端點與 X25519 公鑰；代理由鏈上的 Registry 發現它
//   B  代理的帳本沒有餘額、錢包沒有 gas：自動以 Gasless 入金補充（只簽名）→ 取得憑證 → 建立會話 → 經轉送代理以 E2EE 呼叫
//   C  之後的呼叫重用會話、不經 Gateway；轉送代理記到的只有密文
//   D  供應商回報用量並保存證據 → Gateway 批次結算上鏈 → 供應商入帳、未用完的圈存釋放 → 三方對帳
// 時間軸、每次呼叫的延遲、交易雜湊寫入 test/testnet/evidence/t06-agent.json。可續跑到供應商登記為止（.state/t06.json）；
// 會話本身只存在記憶體，重跑會開新的會話。
//
//   node test/testnet/t06-agent.js

"use strict";

const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const { setup, teardown, log, saveEvidence, sleep, j } = require("./env");
const { runState, eventually, USDC } = require("./util");

const e2ee = require("../../sdk/common/e2ee");
const t = require("../../sdk/common/types");
const { Agent } = require("../../sdk/agent");
const { FileStore } = require("../../sdk/provider");
const { createApp, renderImage } = require("../../examples/provider-server");
const { createProxy } = require("../../examples/logging-proxy");
const { shortMessage } = require("../../sdk/common/redact");

const PRICE = USDC(0.05);
const CALLS = 3;
const PATH = "/v1/images/generate";
const PORT = 4021;
const SECRET = "confidential prompt: tidal energy pitch deck, draft 7";

async function main() {
  const env = await setup();
  const R = runState("t06");
  const ev = { chainId: 84532, steps: R.steps };
  let server;
  let proxy;
  try {
    assert.ok(env.config.gasless.deposit, "gasless deposit is not enabled in Backend/.env");
    const providerName = "user2"; // 這把測試金鑰在本腳本扮演供應商
    const providerAddress = env.address(providerName);
    const providerUrl = `http://127.0.0.1:${PORT}`;
    const stateDir = path.join(__dirname, ".state");
    fs.mkdirSync(stateDir, { recursive: true });

    // 供應商的 X25519 金鑰（只存在本機、被 git 忽略的狀態目錄）
    const keyFile = path.join(stateDir, "t06-provider-e2ee.json");
    if (!fs.existsSync(keyFile)) fs.writeFileSync(keyFile, JSON.stringify(e2ee.generateKeyPair()), { mode: 0o600 });
    const keys = JSON.parse(fs.readFileSync(keyFile, "utf8"));

    // 代理的金鑰：新產生的帳戶，沒有 ETH（同樣只存在本機的狀態目錄）
    const agentKeyFile = path.join(stateDir, "t06-agent-key.json");
    if (!fs.existsSync(agentKeyFile)) fs.writeFileSync(agentKeyFile, JSON.stringify({ privateKey: ethers.Wallet.createRandom().privateKey }), { mode: 0o600 });
    const agentWallet = new ethers.Wallet(JSON.parse(fs.readFileSync(agentKeyFile, "utf8")).privateKey, env.provider);
    const user = agentWallet.address; // 以下的「使用者」就是這個代理帳戶
    const accountOf = (address) => env.ledger.getAccount(env.prisma, address);

    // ── 供應商服務（獨立的 HTTP 伺服器；不使用 Gateway 的程式）──
    const made = createApp({
      wallet: new ethers.Wallet(env.keyOf(providerName)),
      chainId: 84532,
      vault: env.manifest.contracts.vault,
      usdc: env.manifest.contracts.usdc,
      rpc: env.provider,
      gatewayUrl: env.baseUrl,
      price: PRICE,
      suggestedCalls: CALLS + 2,
      store: new FileStore(path.join(stateDir, "t06-provider-store")),
      e2eePrivateKey: keys.privateKey,
    });
    server = await new Promise((resolve) => {
      const s = made.app.listen(PORT, "127.0.0.1", () => resolve(s));
    });
    proxy = await createProxy(providerUrl);
    ev.contracts = { vault: env.manifest.contracts.vault, registry: env.manifest.contracts.registry, depositRouter: env.routers.deposit.address };

    // ── A：鏈上登記 ──
    const reg = await R.once("register", async () => {
      const existing = await env.read.registry.getProvider(providerAddress);
      if (existing.isActive) {
        assert.equal(ethers.hexlify(existing.pubKey), keys.publicKey, "the provider is already registered with a different key; delete .state/t06-provider-e2ee.json only on a fresh deployment");
        return { already: true };
      }
      const stake = BigInt(env.manifest.params.minStake);
      const c = env.contracts(env.wallets[providerName]);
      await env.dependent(() => c.usdc.approve(env.manifest.contracts.registry, stake));
      const r = await env.dependent(() => c.registry.registerProvider(providerUrl, keys.publicKey, "", stake));
      return { tx: r.hash, block: r.blockNumber, stake: stake.toString() };
    });
    R.step("A provider registered on-chain with endpoint and X25519 key", { provider: providerAddress, endpoint: providerUrl, pubKey: keys.publicKey, ...reg });
    await env.sync(); // Gateway 要先看到供應商的登記才會簽發憑證

    // 代理帳戶的 USDC 由 user 帳戶轉入（這是 user 的交易，不是代理的）；代理帳戶本身不持有 ETH
    const fund = await R.once("fundAgent", async () => {
      const have = await env.read.usdc.balanceOf(user);
      if (have >= USDC(1.5)) return { already: true };
      const usdc = new ethers.Contract(env.manifest.contracts.usdc, ["function transfer(address,uint256) returns (bool)"], env.wallets.user);
      const r = await env.dependent(() => usdc.transfer(user, USDC(1.5) - have));
      return { tx: r.hash };
    });
    await eventually(() => env.read.usdc.balanceOf(user), (v) => v >= USDC(1.5), "agent wallet funded with USDC");
    assert.equal(await env.provider.getBalance(user), 0n, "the agent account holds no ETH");
    R.step("agent account funded with USDC only (no ETH)", { agent: user, ...fund });

    // ── B、C：代理 ──
    let gatewayHits = 0;
    const agent = new Agent({
      wallet: agentWallet,
      gatewayUrl: env.baseUrl,
      deployment: { vault: env.manifest.contracts.vault, registry: env.manifest.contracts.registry, depositRouter: env.routers.deposit.address },
      policy: { maxPricePerCall: USDC(0.1), callsPerSession: CALLS + 2, ttlSeconds: 1800, topUp: { mode: "gasless-deposit", amount: USDC(1) }, pollMs: 5000, timeoutMs: 30 * 60 * 1000 },
      fetch: (url, init) => {
        if (String(url).startsWith(env.baseUrl)) gatewayHits++;
        return fetch(url, init);
      },
      // 測試網上由這裡代替常駐的 worker 與 Indexer
      onWait: async () => {
        await env.gaslessWorker.runOnce();
        await env.pump();
      },
      onEvent: (e) => log(`agent: ${e.step}`, { ...e, step: undefined }),
    });
    await agent.init();
    const found = await agent.discover();
    const p = found.find((x) => x.address === providerAddress);
    assert.ok(p, `the registry lists the provider: ${j(found.map((x) => x.address))}`);
    assert.deepEqual([p.endpointUrl, p.pubKey], [providerUrl, keys.publicKey]);
    R.step("A agent discovered the provider from the on-chain Registry", { active: found.length, provider: p.address, stake: p.stakeAmount.toString() });

    const before = {
      nonce: await env.provider.getTransactionCount(user),
      ledger: (await accountOf(user)).available,
      wallet: await env.read.usdc.balanceOf(user),
      providerVault: await env.chainBalance(providerName),
    };
    const startedAt = Date.now();
    const calls = [];
    const r1 = await agent.call(p, PATH, { body: { prompt: SECRET }, e2ee: true, via: proxy.url });
    assert.equal(r1.status, 200, j(r1.data));
    assert.equal(r1.data.prompt, SECRET);
    assert.equal(r1.data.image.sha256, renderImage(SECRET).sha256);
    calls.push({ n: 1, elapsedMs: r1.elapsedMs, totalMsIncludingSetup: Date.now() - startedAt, newSession: r1.newSession });
    const toppedUp = agent.events.some((e) => e.step === "topup_confirmed");
    assert.equal(toppedUp, true, "the agent started with no ledger balance and topped up by signature only");
    R.step("B first call: quote → (top-up) → credential → session → encrypted call", {
      toppedUp,
      timeline: agent.events.map((e) => ({ ms: e.ms, step: e.step })),
      macaroonId: r1.session.macaroonId,
      maxCap: r1.session.maxCap.toString(),
    });

    const hits = gatewayHits;
    for (let i = 2; i <= CALLS; i++) {
      const r = await agent.call(p, PATH, { body: { prompt: `${SECRET} #${i}` }, e2ee: true, via: proxy.url });
      assert.deepEqual([r.status, r.newSession, r.session.seq], [200, false, i], j(r.data));
      calls.push({ n: i, elapsedMs: r.elapsedMs, newSession: false });
    }
    assert.equal(gatewayHits, hits, "calls within a session do not touch the gateway");
    assert.equal(await env.provider.getTransactionCount(user), before.nonce, "the agent's wallet sent no transaction");
    assert.equal(await env.provider.getBalance(user), 0n, "and still holds no ETH");
    // 轉送代理記到的只有密文
    assert.equal(proxy.log.filter((e) => e.status === 200).length, CALLS);
    for (const e of proxy.log) {
      assert.ok(!e.requestBody.includes("tidal") && !(e.responseBody || "").includes("tidal"), "plaintext must not appear at the relay");
    }
    assert.ok(String(proxy.log[proxy.log.length - 1].requestHeaders["content-type"]).startsWith(t.E2EE_CONTENT_TYPE));
    R.step("C session reused for encrypted calls through a logging relay", { calls, relaySawPlaintext: false, relayRequests: proxy.log.length });

    // ── D：回報與結算 ──
    const used = PRICE * BigInt(CALLS);
    const closed = await made.provider.close(r1.session.macaroonIdHash);
    assert.equal(closed.status, "REPORTED", closed.lastReportError);
    assert.equal(closed.signedReport.report.actualAmount, used.toString());
    assert.ok(closed.evidence.settlementAttestation, "evidence with the gateway's settlement attestation is stored locally");
    R.step("D provider reported usage and stored the settlement evidence", { actualAmount: used.toString(), onChainStatus: closed.reportResult.onChainStatus });

    let ticket;
    for (let i = 0; i < 60; i++) {
      await env.workers.settlement.runOnce();
      ticket = await env.ticket(r1.session.macaroonId);
      if (ticket.onChainStatus === "POSTED" || (await env.read.vault.isSettled(r1.session.macaroonIdHash))) break;
      await sleep(5000);
    }
    await eventually(() => env.read.vault.isSettled(r1.session.macaroonIdHash), (v) => v === true, "on-chain settlement");
    const settleTx = await env.prisma.settlementTxItem.findFirst({ where: { macaroonId: r1.session.macaroonId }, include: { settlementTx: true } }).catch(() => null);
    R.step("D settled on-chain by the gateway's batch poster", { tx: settleTx && settleTx.settlementTx ? settleTx.settlementTx.txHash : null });
    await eventually(() => env.chainBalance(providerName), (v) => v > before.providerVault, "provider credited in the Vault");

    await env.sync();
    ticket = await env.ticket(r1.session.macaroonId);
    assert.deepEqual([ticket.status, ticket.onChainStatus, ticket.actualAmount], ["SETTLED", "POSTED", used]);
    const acct = await accountOf(user);
    assert.equal(acct.locked, 0n, "the unused part of the cap was released");
    const rec = await env.assertReconciled(assert);
    R.step("reconciled", { chainMismatches: rec.chainMismatches.length, userAvailable: acct.available.toString(), providerEarned: ((await env.chainBalance(providerName)) - before.providerVault).toString() });

    ev.summary = agent.summary().map((s) => ({ ...s, lastReceipt: !!s.lastReceipt }));
    const file = saveEvidence("t06-agent", ev);
    log("PASSED", { evidence: file });
  } finally {
    if (proxy) {
      proxy.server.closeAllConnections?.();
      await new Promise((r) => proxy.server.close(r));
    }
    if (server) {
      server.closeAllConnections?.();
      await new Promise((r) => server.close(r));
    }
    await teardown(env);
  }
}

main().catch((e) => {
  console.error("[t06] FAILED:", shortMessage(e));
  if (process.env.DEBUG) console.error(e);
  process.exit(1);
});
