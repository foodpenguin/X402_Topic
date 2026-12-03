// test/unit/sdk-exact.test.js
// SDK 的 x402 標準 exact scheme（規格 v3 §18.2）：供應商中介層把驗證與結算交給 facilitator，代理以 EIP-3009 付款。
// facilitator 以本檔的假實作代替（驗簽、記錄呼叫、可設定結果）；不需要鏈、Gateway 或網路。
// Gateway 端 facilitator 的實際行為（代送交易、冪等、鏈上狀態）由 test/integration/x06-x402-exact.test.js 驗證。

"use strict";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const { ethers } = require("ethers");
const t = require("../../sdk/common/types");
const eip3009 = require("../../sdk/common/eip3009");
const { createProvider } = require("../../sdk/provider");
const { Agent, AgentError } = require("../../sdk/agent");

const CHAIN_ID = 84532;
const VAULT = ethers.getAddress("0x" + "0".repeat(38) + "a1");
const REGISTRY = ethers.getAddress("0x" + "0".repeat(38) + "b2");
const USDC = ethers.getAddress("0x" + "0".repeat(38) + "d4");
const DOMAIN = { name: "USDC", version: "2", chainId: CHAIN_ID, verifyingContract: USDC };
const PRICE = 25000n;
const providerWallet = ethers.Wallet.createRandom();
const agentWallet = ethers.Wallet.createRandom();

// ── 假 facilitator：照 x402 v2 的 verify／settle 介面，真的驗簽 ──
const fac = { calls: [], settleResult: null, verifyOverride: null };
async function fakeFetch(url, init) {
  const op = url.endsWith("/verify") ? "verify" : url.endsWith("/settle") ? "settle" : null;
  const body = JSON.parse(init.body);
  fac.calls.push({ op, url, body });
  const p = body.paymentPayload;
  const req = body.paymentRequirements;
  const a = p.payload.authorization;
  const signer = ethers.verifyTypedData(DOMAIN, eip3009.TRANSFER_TYPES, a, p.payload.signature);
  const ok = signer === ethers.getAddress(a.from) && ethers.getAddress(a.to) === ethers.getAddress(req.payTo) && BigInt(a.value) >= BigInt(req.amount);
  let out;
  if (op === "verify") out = fac.verifyOverride || (ok ? { isValid: true, payer: signer } : { isValid: false, invalidReason: "invalid_signature" });
  else out = fac.settleResult || { success: true, transaction: "0x" + "ab".repeat(32), network: `eip155:${CHAIN_ID}`, payer: signer, amount: a.value };
  return { ok: true, status: 200, json: async () => out };
}

let server;
let baseUrl;
let handlerStatus = 200;
let handled = 0;

before(async () => {
  const p = createProvider({
    wallet: providerWallet,
    chainId: CHAIN_ID,
    vault: VAULT,
    usdc: USDC,
    rpc: null,
    price: PRICE,
    allowMemoryStore: true,
    fetch: fakeFetch,
    exact: { facilitatorUrl: "http://facilitator.test/v1/x402/", domain: { name: DOMAIN.name, version: DOMAIN.version }, maxTimeoutSeconds: 120 },
  });
  server = http.createServer((req, res) => {
    p.middleware(req, res, () => {
      handled++;
      res.statusCode = handlerStatus;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ secret: "the paid content", payer: req.x402.payer, scheme: req.x402.scheme, echo: req.body }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  server.closeAllConnections?.();
  await new Promise((r) => server.close(r));
});

function reset() {
  fac.calls.length = 0;
  fac.settleResult = null;
  fac.verifyOverride = null;
  handlerStatus = 200;
  handled = 0;
}

/** init() 讀鏈與 Gateway 的部分以預先填好的結果代替；USDC 的 domain 也是（正式環境由代理自己讀鏈重建） */
function mkAgent(policy = {}) {
  const agent = new Agent({ wallet: agentWallet, gatewayUrl: `${baseUrl}/gateway`, deployment: { vault: VAULT, registry: REGISTRY }, policy });
  agent.meta = { chainId: CHAIN_ID };
  agent.ctx = { chainId: CHAIN_ID, vault: VAULT };
  agent.usdc = USDC;
  agent._domain = DOMAIN;
  return agent;
}

test("402 同時提供 settle402-batch 與 exact；settle402-batch 的 amount 是單次價格，建議圈存額在 extra", async () => {
  reset();
  const res = await fetch(`${baseUrl}/api/x`);
  assert.equal(res.status, 402);
  const reqs = t.decodeHeader(res.headers.get(t.HEADERS.PAYMENT_REQUIRED));
  assert.deepEqual(reqs.accepts.map((a) => a.scheme), ["settle402-batch", "exact"]);
  const [batch, exact] = reqs.accepts;
  assert.equal(batch.amount, PRICE.toString());
  assert.equal(batch.extra.suggestedCommitment, (PRICE * 10n).toString());
  assert.deepEqual(exact, {
    scheme: "exact",
    network: `eip155:${CHAIN_ID}`,
    asset: USDC,
    payTo: providerWallet.address,
    amount: PRICE.toString(),
    maxTimeoutSeconds: 120,
    extra: { name: "USDC", version: "2" },
  });
  assert.equal(handled, 0);
});

test("代理以 exact 付款：facilitator 先 verify、服務成功後才 settle；回應帶 PAYMENT-RESPONSE 的交易雜湊", async () => {
  reset();
  const agent = mkAgent({ exact: { enabled: true } });
  const r = await agent.payExact(`${baseUrl}/api/x`, { method: "POST", body: { q: 1 } });
  assert.equal(r.status, 200);
  assert.equal(r.data.secret, "the paid content");
  assert.equal(r.data.payer, agentWallet.address);
  assert.equal(r.data.scheme, "exact");
  assert.deepEqual(r.data.echo, { q: 1 }, "the middleware parsed the JSON body for the handler (it is mounted before body parsers)");
  assert.equal(r.payment.transaction, "0x" + "ab".repeat(32));
  assert.equal(r.payment.amount, PRICE.toString());
  assert.deepEqual(fac.calls.map((c) => c.op), ["verify", "settle"]);
  assert.equal(fac.calls[0].url, "http://facilitator.test/v1/x402/verify", "trailing slash in facilitatorUrl is normalized");
  const sent = fac.calls[1].body;
  assert.equal(sent.x402Version, 2);
  assert.equal(sent.paymentRequirements.scheme, "exact");
  assert.equal(sent.paymentPayload.accepted.scheme, "exact", "PaymentPayload.accepted echoes the chosen requirements");
  const a = sent.paymentPayload.payload.authorization;
  assert.equal(a.from, agentWallet.address);
  assert.equal(a.to, providerWallet.address);
  assert.equal(a.value, PRICE.toString());
  assert.ok(Number(a.validBefore) - Number(a.validAfter) <= 120 + 60, "validity window bounded by maxTimeoutSeconds");
});

test("服務失敗（非 2xx／3xx）時不 settle，原樣回傳錯誤；付款人沒有被扣款", async () => {
  reset();
  handlerStatus = 500;
  const agent = mkAgent({ exact: { enabled: true } });
  const r = await agent.payExact(`${baseUrl}/api/x`);
  assert.equal(r.status, 500);
  assert.deepEqual(fac.calls.map((c) => c.op), ["verify"]);
  assert.equal(r.payment.transaction, null);
});

test("settle 失敗（例如 settlement_pending）時不交付內容：回 402 並附 PAYMENT-RESPONSE 的交易雜湊，代理拋 PAYMENT_REJECTED 並附交易雜湊與原 payment 供查證（不可原樣重送：一份授權只換一次交付）", async () => {
  reset();
  fac.settleResult = { success: false, errorReason: "settlement_pending", transaction: "0x" + "cd".repeat(32), network: `eip155:${CHAIN_ID}` };
  const agent = mkAgent({ exact: { enabled: true } });
  await assert.rejects(agent.payExact(`${baseUrl}/api/x`), (e) => {
    assert.ok(e instanceof AgentError);
    assert.equal(e.code, "PAYMENT_REJECTED");
    assert.equal(e.detail.reason, "settlement_pending");
    assert.equal(e.detail.transaction, "0x" + "cd".repeat(32));
    assert.equal(e.detail.payment.accepted.scheme, "exact");
    return true;
  });
  assert.equal(handled, 1, "the handler ran, but its content was withheld");
});

test("verify 不通過：不執行服務，回 402", async () => {
  reset();
  fac.verifyOverride = { isValid: false, invalidReason: "insufficient_funds" };
  const agent = mkAgent({ exact: { enabled: true } });
  await assert.rejects(agent.payExact(`${baseUrl}/api/x`), (e) => e.code === "PAYMENT_REJECTED" && e.detail.reason === "insufficient_funds");
  assert.equal(handled, 0);
});

test("代理的政策：未開啟 exact、價格超過上限、收款人不符都不簽名", async () => {
  reset();
  await assert.rejects(mkAgent().payExact(`${baseUrl}/api/x`), (e) => e.code === "EXACT_DISABLED");
  await assert.rejects(mkAgent({ exact: { enabled: true, maxAmount: PRICE - 1n } }).payExact(`${baseUrl}/api/x`), (e) => e.code === "PRICE_ABOVE_POLICY");
  await assert.rejects(mkAgent({ exact: { enabled: true } }).payExact(`${baseUrl}/api/x`, { maxPrice: PRICE - 1n }), (e) => e.code === "PRICE_ABOVE_POLICY");
  await assert.rejects(mkAgent({ exact: { enabled: true } }).payExact(`${baseUrl}/api/x`, { payTo: agentWallet.address }), (e) => e.code === "PAYEE_MISMATCH");
  assert.equal(fac.calls.length, 0, "nothing was signed or sent to the facilitator");
});

test("偽造的 exact payload（簽名者不是 from）：facilitator 驗不過，服務不執行", async () => {
  reset();
  const forger = ethers.Wallet.createRandom();
  const signed = await eip3009.signTransfer(forger, DOMAIN, { to: providerWallet.address, value: PRICE, validBefore: Math.floor(Date.now() / 1000) + 60 });
  signed.authorization.from = agentWallet.address; // 宣稱由別人付款
  const payment = { x402Version: 2, accepted: { scheme: "exact", network: `eip155:${CHAIN_ID}` }, payload: signed };
  const res = await fetch(`${baseUrl}/api/x`, { headers: { [t.HEADERS.PAYMENT_SIGNATURE]: t.encodeHeader(payment) } });
  assert.equal(res.status, 402);
  assert.equal((await res.json()).error, "invalid_signature");
  assert.equal(handled, 0);
});

test("沒有設定 exact 的供應商：402 只提供 settle402-batch，收到 exact payload 回 unsupported_scheme", async () => {
  const p = createProvider({ wallet: providerWallet, chainId: CHAIN_ID, vault: VAULT, usdc: USDC, rpc: null, price: PRICE, allowMemoryStore: true });
  const s = http.createServer((req, res) => p.middleware(req, res, () => res.end("x")));
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${s.address().port}/x`;
  try {
    const reqs = t.decodeHeader((await fetch(url)).headers.get(t.HEADERS.PAYMENT_REQUIRED));
    assert.deepEqual(reqs.accepts.map((a) => a.scheme), ["settle402-batch"]);
    const payment = { x402Version: 2, accepted: { scheme: "exact" }, payload: {} };
    const res = await fetch(url, { headers: { [t.HEADERS.PAYMENT_SIGNATURE]: t.encodeHeader(payment) } });
    assert.equal(res.status, 402);
    assert.equal((await res.json()).error, "unsupported_scheme");
  } finally {
    s.closeAllConnections?.();
    await new Promise((r) => s.close(r));
  }
});

test("call() 遇到只接受 exact 的供應商：沿用 maxPricePerCall、只探測一次、不佔開會話的名額", async () => {
  const seen = [];
  const s = http.createServer((req, res) => {
    const paid = !!req.headers[t.HEADERS.PAYMENT_SIGNATURE.toLowerCase()];
    seen.push(paid ? "paid" : "probe");
    if (!paid) {
      const reqs = {
        x402Version: 2,
        accepts: [{ scheme: "exact", network: `eip155:${CHAIN_ID}`, asset: USDC, payTo: providerWallet.address, amount: PRICE.toString(), maxTimeoutSeconds: 60, extra: { name: DOMAIN.name, version: DOMAIN.version } }],
      };
      res.writeHead(402, { "content-type": "application/json", [t.HEADERS.PAYMENT_REQUIRED]: t.encodeHeader(reqs) });
      return res.end(JSON.stringify(reqs));
    }
    res.writeHead(200, { "content-type": "application/json", [t.HEADERS.PAYMENT_RESPONSE]: t.encodeHeader({ success: true, transaction: "0x" + "ef".repeat(32), network: `eip155:${CHAIN_ID}` }) });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const provider = { address: providerWallet.address, endpointUrl: `http://127.0.0.1:${s.address().port}/api`, pubKey: null };
  try {
    // 單次價格超過 maxPricePerCall：即使 exact.maxAmount 允許也不付
    const strict = mkAgent({ maxPricePerCall: PRICE - 1n, exact: { enabled: true, maxAmount: 1_000000n } });
    await assert.rejects(strict.call(provider, "/x", { method: "GET" }), (e) => e.code === "PRICE_ABOVE_POLICY");
    assert.deepEqual(seen, ["probe"], "rejected before signing; nothing paid");
    assert.equal(strict._opens.size, 0, "a failed probe does not use a session slot");

    seen.length = 0;
    const agent = mkAgent({ maxPricePerCall: PRICE, exact: { enabled: true } });
    const r = await agent.call(provider, "/x", { method: "GET" });
    assert.equal(r.status, 200);
    assert.equal(r.payment.scheme, "exact");
    assert.deepEqual(seen, ["probe", "paid"], "one unpaid probe, then the paid request (no second probe)");
    assert.equal(agent._opens.size, 0, "no Vault session was opened");

    // 這一次呼叫的上限更低時取較小者
    seen.length = 0;
    await assert.rejects(agent.call(provider, "/x", { method: "GET", maxPrice: PRICE - 1n }), (e) => e.code === "PRICE_ABOVE_POLICY");
  } finally {
    s.closeAllConnections?.();
    await new Promise((r) => s.close(r));
  }
});
