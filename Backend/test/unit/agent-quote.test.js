// test/unit/agent-quote.test.js
// sdk/agent 的三項小改動（quote、ledger、receiptsOf）。單元測試：不需要資料庫、Redis 或鏈。
// 402 的供應商與 Gateway 的餘額端點是真實的 HTTP 伺服器；鏈上的部分（init 讀 Vault）以預先填好的 init 結果代替，
// 真實的鏈與 Gateway 由 test/integration/x05-agent-loop.test.js 驗證。
//
//   - quote：回傳價格與付款條件；價格超過政策時不拋錯（withinPolicy: false）；收款人、Vault 等核對不放寬
//   - call()／_openSession 仍沿用原本會拋 PRICE_ABOVE_POLICY 的路徑，錯誤訊息不變
//   - ledger：回傳 /user/{address}/balance 的完整內容；balance() 不變
//   - receiptsOf：回傳該會話全部票根的複本，不含會話私鑰
//   - 預設政策的數值沒有被改動

"use strict";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const { ethers } = require("ethers");
const t = require("../../sdk/common/types");
const { Agent, AgentError, DEFAULT_POLICY } = require("../../sdk/agent");

const CHAIN_ID = 84532;
const VAULT = ethers.getAddress("0x" + "0".repeat(38) + "a1");
const REGISTRY = ethers.getAddress("0x" + "0".repeat(38) + "b2");
const USDC = ethers.getAddress("0x" + "0".repeat(38) + "d4");
const providerWallet = ethers.Wallet.createRandom();
const agentWallet = ethers.Wallet.createRandom();

let server;
let baseUrl;
let behavior;
const seen = [];

before(async () => {
  server = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    const send = (status, body, headers = {}) => {
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(JSON.stringify(body));
    };
    if (req.url === `/gateway/user/${agentWallet.address}/balance`) return send(200, behavior.ledger);
    const reqs = behavior.requirements();
    if (reqs === null) return send(200, { ok: true });
    send(402, reqs, { [t.HEADERS.PAYMENT_REQUIRED]: t.encodeHeader(reqs) });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  server.closeAllConnections?.();
  await new Promise((r) => server.close(r));
});

function requirements(o = {}) {
  return {
    x402Version: 2,
    accepts: [
      {
        scheme: t.SCHEME,
        network: `eip155:${CHAIN_ID}`,
        asset: USDC,
        payTo: providerWallet.address,
        amount: o.price ?? "50000",
        extra: { vault: o.vault ?? VAULT, pricePerCall: o.price ?? "50000" },
        ...o.accepted,
      },
    ],
  };
}

/** init() 讀鏈與 Gateway 的部分以預先填好的結果代替 */
function mkAgent(policy = {}) {
  const agent = new Agent({ wallet: agentWallet, gatewayUrl: `${baseUrl}/gateway`, deployment: { vault: VAULT, registry: REGISTRY }, policy });
  agent.meta = { chainId: CHAIN_ID };
  agent.ctx = { chainId: CHAIN_ID, vault: VAULT };
  agent.usdc = USDC;
  return agent;
}

const provider = () => ({ address: providerWallet.address, endpointUrl: `${baseUrl}/api`, pubKey: null, stakeAmount: 1n, isActive: true });

test("quote：回傳每次呼叫的價格與付款條件，不開會話、不碰 Gateway", async () => {
  behavior = { requirements: () => requirements() };
  seen.length = 0;
  const agent = mkAgent();
  const q = await agent.quote(provider(), "/v1/images/generate");
  assert.equal(q.price, 50000n);
  assert.equal(q.withinPolicy, true);
  assert.equal(q.accepted.payTo, providerWallet.address);
  assert.equal(q.accepted.scheme, t.SCHEME);
  assert.deepEqual(seen, ["POST /v1/images/generate"], "one unauthenticated probe, nothing else");
  assert.equal(agent.sessions.size, 0);
  assert.deepEqual(agent.events, [], "a quote locks and signs nothing");

  // method 沿用探測用的方法
  seen.length = 0;
  await agent.quote(provider(), "/v1/ping?x=1", { method: "get" });
  assert.deepEqual(seen, ["GET /v1/ping?x=1"]);
});

test("quote：價格超過政策時不拋錯，以 withinPolicy: false 表示；價格為 0 同樣不在政策內", async () => {
  const agent = mkAgent({ maxPricePerCall: 50000n });
  behavior = { requirements: () => requirements({ price: "50000" }) };
  assert.equal((await agent.quote(provider(), "/x")).withinPolicy, true, "equal to the limit is allowed");
  behavior = { requirements: () => requirements({ price: "50001" }) };
  const q = await agent.quote(provider(), "/x");
  assert.deepEqual([q.price, q.withinPolicy], [50001n, false]);
  behavior = { requirements: () => requirements({ price: "0" }) };
  assert.equal((await agent.quote(provider(), "/x")).withinPolicy, false);
});

test("quote：收款人、Vault、付款方式、非 402 的核對不放寬，照樣拋錯", async () => {
  const agent = mkAgent();
  const code = (c) => (e) => e instanceof AgentError && e.code === c;
  behavior = { requirements: () => requirements({ accepted: { payTo: agentWallet.address } }) };
  await assert.rejects(agent.quote(provider(), "/x"), code("PAYEE_MISMATCH"));
  behavior = { requirements: () => requirements({ vault: USDC }) };
  await assert.rejects(agent.quote(provider(), "/x"), code("VAULT_MISMATCH"));
  // 只接受 x402 標準 exact 的供應商：quote 不改用 exact（那是 call()／payExact 依政策決定的事），以 EXACT_ONLY 告知
  behavior = { requirements: () => requirements({ accepted: { scheme: "exact" } }) };
  await assert.rejects(agent.quote(provider(), "/x"), code("EXACT_ONLY"));
  behavior = { requirements: () => requirements({ accepted: { scheme: "upto" } }) };
  await assert.rejects(agent.quote(provider(), "/x"), code("NO_ACCEPTABLE_PAYMENT"));
  behavior = { requirements: () => requirements({ accepted: { network: "eip155:1" } }) };
  await assert.rejects(agent.quote(provider(), "/x"), code("NO_ACCEPTABLE_PAYMENT"));
  behavior = { requirements: () => requirements({ accepted: { asset: VAULT } }) };
  await assert.rejects(agent.quote(provider(), "/x"), code("NO_ACCEPTABLE_PAYMENT"));
  behavior = { requirements: () => null };
  await assert.rejects(agent.quote(provider(), "/x"), code("UNEXPECTED_RESPONSE"));
});

test("call() 的價格檢查沿用原本的路徑：超過政策拋 PRICE_ABOVE_POLICY（訊息不變），價格為 0 也一樣；不會用到 Gateway", async () => {
  for (const [price, maxPricePerCall] of [["50001", 50000n], ["0", 50000n]]) {
    behavior = { requirements: () => requirements({ price }) };
    seen.length = 0;
    const agent = mkAgent({ maxPricePerCall });
    await assert.rejects(
      agent.call(provider(), "/x", { body: { a: 1 } }),
      (e) => e.code === "PRICE_ABOVE_POLICY" && e.message === `price ${price} exceeds the policy limit ${maxPricePerCall}`
    );
    assert.deepEqual(seen, ["POST /x"], "only the probe was sent");
    assert.equal(agent.sessions.size, 0);
  }
});

test("ledger：回傳 /user/{address}/balance 的完整內容；balance() 仍回傳可用餘額", async () => {
  const full = {
    address: agentWallet.address,
    availableBalance: "1234567",
    lockedBalance: "250000",
    spentUnposted: "0",
    withdrawPending: "42",
    bondHeld: "0",
    disputeReserved: "0",
    totalBalance: "1484609",
    onChainBalance: "1484609",
    activeMacaroons: 2,
    deficit: false,
    asOf: { appliedBlock: 12, updatedAt: "2026-11-08T00:00:00.000Z" },
  };
  behavior = { ledger: full, requirements: () => null };
  const agent = mkAgent();
  assert.deepEqual(await agent.ledger(), full);
  assert.equal(await agent.balance(), 1234567n);
});

test("receiptsOf：以憑證 UUID 或雜湊（不分大小寫）取得全部票根的複本；找不到時回傳 null；不含會話私鑰", () => {
  const agent = mkAgent();
  const sessionWallet = ethers.Wallet.createRandom();
  const uuid = "3f2504e0-4f89-41d3-9a0c-0305e82c3301";
  const hash = t.macaroonIdToBytes32(uuid);
  const receipts = [1, 2, 3].map((seq) => ({ receipt: { macaroonId: hash, seq: String(seq), cumulativeAmount: String(seq * 50000), responseHash: ethers.id(String(seq)) }, signature: "0x" + "ab".repeat(65) }));
  agent.sessions.set(providerWallet.address, { provider: provider(), uuid, macaroonId: hash, sessionWallet, receipts, seq: 3n, cumulative: 150000n, maxCap: 500000n, expiresAt: 1, broken: null });

  const byUuid = agent.receiptsOf(uuid);
  assert.deepEqual(byUuid, receipts);
  assert.deepEqual(agent.receiptsOf(uuid.toUpperCase()), receipts);
  assert.deepEqual(agent.receiptsOf(hash), receipts);
  assert.deepEqual(agent.receiptsOf(hash.toUpperCase().replace("0X", "0x")), receipts);
  assert.equal(agent.receiptsOf(ethers.id("other")), null);
  assert.equal(agent.receiptsOf("not-an-id"), null);

  // 複本：改動回傳值不影響 Agent 保存的票根
  byUuid[0].receipt.seq = "99";
  byUuid.pop();
  assert.equal(agent.sessions.get(providerWallet.address).receipts.length, 3);
  assert.equal(agent.sessions.get(providerWallet.address).receipts[0].receipt.seq, "1");

  const text = JSON.stringify(agent.receiptsOf(uuid));
  assert.ok(!text.includes(sessionWallet.privateKey.slice(2)) && !text.includes(sessionWallet.address.slice(2)), "no session key material");
  // summary() 沒有被改動：仍只帶最後一張票根
  assert.deepEqual(agent.summary()[0].lastReceipt, receipts[2]);
});

test("預設政策的數值沒有被改動", () => {
  assert.deepEqual(DEFAULT_POLICY, {
    maxPricePerCall: 1_000000n,
    callsPerSession: 10,
    maxCapPerSession: 5_000000n,
    ttlSeconds: 600,
    minProviderStake: 0n,
    topUp: { mode: "none", amount: 0n, maxAmount: 10_000000n, maxFee: 100000n, ethAmount: 0n, minUsdcOut: 0n, slippageBps: 100 },
    maxSessionsPerMinute: 4,
    exact: { enabled: false, maxAmount: 1_000000n, maxValiditySeconds: 600 },
    pollMs: 1000,
    timeoutMs: 180000,
  });
});

test("call({ maxPrice })：開新會話時，探測到的價格超過這一次的上限就拋 PRICE_ABOVE_POLICY，之後不會用到 Gateway；沒給或不超過時照舊往下走", async () => {
  behavior = { ledger: { availableBalance: "100000000" }, requirements: () => requirements({ price: "50000" }) };
  // 價格 50000：maxPrice 低於它被拒絕（只探測一次，沒有查餘額、沒有 prepare）
  for (const maxPrice of [49999n, "49999", 49999, 0n]) {
    seen.length = 0;
    const agent = mkAgent();
    await assert.rejects(
      agent.call(provider(), "/x", { body: { a: 1 }, maxPrice }),
      (e) => e.code === "PRICE_ABOVE_POLICY" && e.message === "price 50000 exceeds the limit for this call " + maxPrice,
      String(maxPrice)
    );
    assert.deepEqual(seen, ["POST /x"], "only the probe was sent: no balance read, no authorization prepared");
    assert.equal(agent.sessions.size, 0);
  }
  // 等於價格、高於價格、沒給：通過價格檢查，往下走到 Gateway（這個測試的 Gateway 對 prepare 回 402，所以是 GATEWAY_ERROR）
  for (const maxPrice of [50000n, "50000", 1_000000n, undefined, null]) {
    seen.length = 0;
    const agent = mkAgent();
    await assert.rejects(agent.call(provider(), "/x", { body: { a: 1 }, maxPrice }), (e) => e.code === "GATEWAY_ERROR" && /auth\/macaroon\/prepare/.test(e.message), String(maxPrice));
    assert.ok(seen.some((s) => s.includes("/balance")) && seen.some((s) => s.includes("/auth/macaroon/prepare")), "went past the price check: " + String(maxPrice));
  }
  // 政策的上限照舊先檢查（兩者取嚴的那個）
  const strict = mkAgent({ maxPricePerCall: 40000n });
  await assert.rejects(strict.call(provider(), "/x", { maxPrice: 1_000000n }), (e) => e.code === "PRICE_ABOVE_POLICY" && /policy limit 40000/.test(e.message));
});

test("call({ maxPrice })：沿用既有會話時不檢查（價格是開會話時定的，由呼叫端自己核對 session 的價格）", async () => {
  behavior = { requirements: () => requirements({ price: "50000" }) };
  const agent = mkAgent();
  agent.sessions.set(providerWallet.address, { provider: provider(), uuid: "u", macaroonId: ethers.id("m"), sessionWallet: ethers.Wallet.createRandom(), receipts: [], seq: 0n, cumulative: 0n, maxCap: 500000n, price: 50000n, expiresAt: Math.floor(Date.now() / 1000) + 3600, broken: null, payment: {}, grant: {} });
  seen.length = 0;
  // 會走到實際送出請求：供應商（這個測試的 402 伺服器）回 402 → 換新會話 → 新會話的探測價格 50000 > maxPrice 1，被拒絕
  await assert.rejects(agent.call(provider(), "/x", { body: { a: 1 }, maxPrice: 1n }), (e) => e.code === "PRICE_ABOVE_POLICY");
  assert.ok(seen.length >= 2, "the existing session was tried first, then the new session's probe was refused");
});

test("call({ allowNewSession: false })：沒有可用的會話時不開新的，改拋 NEW_SESSION_NOT_ALLOWED，完全不連線", async () => {
  behavior = { ledger: { availableBalance: "100000000" }, requirements: () => requirements({ price: "50000" }) };
  seen.length = 0;
  const agent = mkAgent();
  await assert.rejects(agent.call(provider(), "/x", { body: { a: 1 }, allowNewSession: false }), (e) => e instanceof AgentError && e.code === "NEW_SESSION_NOT_ALLOWED");
  assert.deepEqual(seen, [], "no probe, no balance read, no prepare");
  assert.equal(agent.sessions.size, 0);
  assert.deepEqual(agent.events, []);
  // 預設（沒給或 true）照舊：往下開新會話（這個測試的 Gateway 對 prepare 回 402，所以是 GATEWAY_ERROR）
  for (const allowNewSession of [undefined, true]) {
    const other = mkAgent();
    await assert.rejects(other.call(provider(), "/x", { body: { a: 1 }, allowNewSession }), (e) => e.code === "GATEWAY_ERROR", String(allowNewSession));
  }
});

test("call({ allowNewSession: false })：沿用的會話被供應商拒絕時，會話照舊刪除並發出 session_rejected，但不換新的（不探測、不查餘額、不 prepare）", async () => {
  behavior = { ledger: { availableBalance: "100000000" }, requirements: () => requirements({ price: "50000" }) };
  const agent = mkAgent();
  agent.sessions.set(providerWallet.address, { provider: provider(), uuid: "u", macaroonId: ethers.id("m"), sessionWallet: ethers.Wallet.createRandom(), receipts: [], seq: 0n, cumulative: 0n, maxCap: 500000n, price: 50000n, expiresAt: Math.floor(Date.now() / 1000) + 3600, broken: null, payment: {}, grant: {} });
  seen.length = 0;
  await assert.rejects(agent.call(provider(), "/x", { body: { a: 1 }, allowNewSession: false }), (e) => e.code === "NEW_SESSION_NOT_ALLOWED");
  assert.deepEqual(seen, ["POST /x"], "only the request on the existing session was sent (the provider answered 402)");
  assert.equal(agent.sessions.size, 0, "the rejected session was deleted");
  assert.ok(agent.events.some((e) => e.step === "session_rejected" && e.provider === providerWallet.address));
  assert.ok(!agent.events.some((e) => e.step === "quote" || e.step === "credential"), "no new credential");
});