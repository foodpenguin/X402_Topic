// test/unit/sdk-adopt.test.js
// 代管模式的 SDK（AGENT_APPROVAL_PLAN §6.4）：代理沒有擁有者的私鑰，只匯入擁有者在主控台簽好的憑證與 SessionKey 授權。
// 單元測試：不需要資料庫、Redis 或鏈。供應商是 sdk/provider 起的真實 HTTP 伺服器（鏈上核對以注入的函式代替），
// Gateway 是只回餘額的假伺服器；init() 讀鏈的部分以預先填好的結果代替（同 agent-quote.test.js）。
//
//   - adoptSession：驗證憑證與 SessionKey 授權；採用後與自己開的會話走同一條 call() 路徑（序號遞增、核對票根）
//   - 沒有 signer：開新會話、exact、補充餘額一律拋 signer_required，且不送出任何付款
//   - 證據不隨會話刪除；進行中紀錄與當機後的恢復；clientId 隔離；同一張憑證不能匯入兩次
//   - buildExact／submitExact：不簽名、由擁有者簽；本機核對不符時不送出
//   - fetch（Gateway）與 providerFetch（供應商）各走各的

"use strict";

const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const t = require("../../sdk/common/types");
const eip3009 = require("../../sdk/common/eip3009");
const session = require("../../sdk/common/session");
const { createProvider } = require("../../sdk/provider");
const { Agent, AgentError, MemorySessionStore } = require("../../sdk/agent");

const CHAIN_ID = 84532;
const VAULT = ethers.getAddress("0x" + "0".repeat(38) + "a1");
const REGISTRY = ethers.getAddress("0x" + "0".repeat(38) + "b2");
const USDC = ethers.getAddress("0x" + "0".repeat(38) + "d4");
const DOMAIN = { name: "USDC", version: "2", chainId: CHAIN_ID, verifyingContract: USDC };
const ctx = { chainId: CHAIN_ID, vault: VAULT };
const PRICE = 50000n;
const CAP = 500000n;
const P = "/v1/work";

const owner = ethers.Wallet.createRandom(); // 擁有者：只有「主控台」（本測試）持有它
const providerWallet = ethers.Wallet.createRandom();
const gatewayWallet = ethers.Wallet.createRandom();
const realFetch = globalThis.fetch;
const now = () => Math.floor(Date.now() / 1000);

let prov; // sdk/provider 實例
let provServer;
let provBase;
let handlerDelayMs = 0;
let providerHits = 0; // 供應商收到的全部請求（含 402 探測）
let gwServer;
let gwBase;
const gwHits = [];

before(async () => {
  prov = createProvider({
    wallet: providerWallet,
    chainId: CHAIN_ID,
    vault: VAULT,
    usdc: USDC,
    rpc: null,
    price: PRICE,
    allowMemoryStore: true,
    checkOnChain: async () => ({ ok: true }),
  });
  provServer = http.createServer((req, res) => {
    providerHits++;
    prov.middleware(req, res, async () => {
      if (handlerDelayMs) await new Promise((r) => setTimeout(r, handlerDelayMs));
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise((r) => provServer.listen(0, "127.0.0.1", r));
  provBase = `http://127.0.0.1:${provServer.address().port}`;

  gwServer = http.createServer((req, res) => {
    gwHits.push(`${req.method} ${req.url}`);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ availableBalance: "0" }));
  });
  await new Promise((r) => gwServer.listen(0, "127.0.0.1", r));
  gwBase = `http://127.0.0.1:${gwServer.address().port}/gateway`;
});

after(async () => {
  for (const s of [provServer, gwServer]) {
    s.closeAllConnections?.();
    await new Promise((r) => s.close(r));
  }
});

beforeEach(() => {
  handlerDelayMs = 0;
  providerHits = 0;
  gwHits.length = 0;
});

const providerInfo = () => ({ address: providerWallet.address, endpointUrl: `${provBase}/api`, pubKey: null, stakeAmount: 1n, isActive: true });

/** 代管模式的代理：只有 payer 與（這裡沒有的）RPC，沒有 signer。init() 的結果預先填好 */
function hostedAgent(o = {}) {
  const agent = new Agent({ payer: owner.address, gatewayUrl: gwBase, deployment: { vault: VAULT, registry: REGISTRY }, ...o });
  agent.meta = { chainId: CHAIN_ID };
  agent.ctx = ctx;
  agent.usdc = USDC;
  agent._domain = DOMAIN;
  return agent;
}

let accepted402;
async function acceptedFor() {
  if (!accepted402) accepted402 = (await hostedAgent().quote(providerInfo(), P)).accepted;
  return accepted402;
}

let counter = 0;
/** 模擬主控台：擁有者簽 LockAuthorization（Gateway 附署），再簽 SessionKey 授權。sessionSigner 是代理服務的會話金鑰 */
async function consoleIssues(o = {}) {
  const signer = o.signer || owner;
  const id = o.macaroonId || ethers.id(`adopt-${++counter}`);
  const expiresAt = o.expiresAt ?? now() + 600;
  const auth = { user: signer.address, provider: o.provider || providerWallet.address, macaroonId: id, maxCap: String(o.maxCap ?? CAP), chainId: String(CHAIN_ID), expiresAt: String(expiresAt), nonce: String(counter) };
  const norm = t.normalizeLockAuth(auth);
  const dom = t.domain(CHAIN_ID, VAULT);
  const paymentPayload = {
    x402Version: 2,
    accepted: { ...(await acceptedFor()) },
    payload: {
      authorization: auth,
      signature: t.normalizeSignature(await signer.signTypedData(dom, t.LOCK_AUTHORIZATION_TYPES, norm)),
      gatewayAttestation: t.normalizeSignature(await gatewayWallet.signTypedData(dom, t.LOCK_AUTHORIZATION_TYPES, norm)),
    },
  };
  const sessionSigner = o.sessionSigner || ethers.Wallet.createRandom();
  const grant = await session.signSessionKey(o.grantSigner || signer, ctx, {
    macaroonId: o.grantMacaroonId || id,
    sessionKey: o.grantKey || sessionSigner.address,
    expiresAt: o.grantExpiresAt ?? expiresAt,
  });
  return { paymentPayload, grant, sessionSigner, macaroonId: id, expiresAt };
}

const adoptArgs = (c, extra = {}) => ({ paymentPayload: c.paymentPayload, grant: c.grant, sessionSigner: c.sessionSigner, ...extra });
const code = (c, reason) => (e) => e instanceof AgentError && e.code === c && (reason === undefined || e.detail.reason === reason);

test("adoptSession：採用主控台簽好的憑證後，call() 付費成功、序號與累計金額遞增、票根經核對；代理全程沒有擁有者的私鑰", async () => {
  const agent = hostedAgent();
  assert.equal(agent.signer, null);
  const c = await consoleIssues();
  const s = await agent.adoptSession(providerInfo(), adoptArgs(c, { maxCap: CAP, expiresAt: c.expiresAt }));
  assert.deepEqual([s.macaroonIdHash, s.price, s.maxCap, s.clientId], [c.macaroonId, PRICE, CAP, "default"]);
  assert.equal(agent.sessions.size, 1);

  const r1 = await agent.call(providerInfo(), P, { body: { n: 1 }, allowNewSession: false });
  const r2 = await agent.call(providerInfo(), P, { body: { n: 2 }, allowNewSession: false });
  assert.deepEqual([r1.status, r1.newSession, r1.session.seq, r1.session.cumulativeAmount], [200, false, 1, PRICE]);
  assert.deepEqual([r2.status, r2.session.seq, r2.session.cumulativeAmount], [200, 2, PRICE * 2n]);
  assert.equal(agent.receiptsOf(c.macaroonId).length, 2);
  assert.equal(agent.sessions.get(providerWallet.address).sessionWallet, c.sessionSigner, "vouchers are signed by the adopted session key");
  assert.deepEqual(gwHits, [], "nothing was sent to the gateway");

  // 並行的呼叫在同一張憑證上排隊：序號不會重複
  handlerDelayMs = 30;
  const both = await Promise.all([agent.call(providerInfo(), P, { body: 1, allowNewSession: false }), agent.call(providerInfo(), P, { body: 2, allowNewSession: false })]);
  assert.deepEqual(both.map((r) => r.session.seq).sort(), [3, 4]);
  assert.ok(both.every((r) => r.status === 200));
});

test("沒有 signer：開新會話、exact、補充餘額都拋 signer_required，不送出任何付款；quote() 與 allowNewSession:false 照常", async () => {
  const agent = hostedAgent({ policy: { exact: { enabled: true }, topUp: { mode: "gasless-deposit", amount: 1000000n } } });
  // 沒有可用的會話又允許開新的：在探測之前就停止
  await assert.rejects(agent.call(providerInfo(), P, { body: {} }), code("signer_required"));
  assert.equal(providerHits, 0, "the provider was not even probed");
  assert.deepEqual(gwHits, [], "no prepare, no issuance");
  // exact（代理自己簽）
  await assert.rejects(agent.payExact(`${provBase}/api${P}`), code("signer_required"));
  assert.equal(providerHits, 0);
  // 補充餘額（Gateway 的帳本餘額不足）：停在簽名之前，只讀了餘額
  await assert.rejects(agent.ensureBalance(1000n), code("signer_required"));
  assert.deepEqual(gwHits, [`GET /gateway/user/${owner.address}/balance`]);
  const zap = hostedAgent({ policy: { topUp: { mode: "zap-deposit", ethAmount: 1n, minUsdcOut: 1n } } });
  await assert.rejects(zap.ensureBalance(1000n), code("signer_required"));

  // quote() 在代管模式可以單獨呼叫，不受 allowNewSession 影響
  providerHits = 0;
  const q = await agent.quote(providerInfo(), P);
  assert.equal(q.price, PRICE);
  assert.equal(providerHits, 1);
  // allowNewSession:false 在探測前就拋錯
  providerHits = 0;
  await assert.rejects(agent.call(providerInfo(), P, { allowNewSession: false }), code("NEW_SESSION_NOT_ALLOWED"));
  assert.equal(providerHits, 0);

  // 簽名者必須是付款人
  assert.throws(() => new Agent({ payer: owner.address, signer: ethers.Wallet.createRandom(), gatewayUrl: gwBase, deployment: { vault: VAULT, registry: REGISTRY } }), code("BAD_CONFIG"));
  assert.throws(() => new Agent({ gatewayUrl: gwBase, deployment: { vault: VAULT, registry: REGISTRY } }), code("BAD_CONFIG"));
  // 既有的 wallet 參數等同 signer + payer
  const legacy = new Agent({ wallet: owner, gatewayUrl: gwBase, deployment: { vault: VAULT, registry: REGISTRY } });
  assert.deepEqual([legacy.address, legacy.signer === owner, legacy.wallet === owner], [owner.address, true, true]);
});

test("adoptSession 的驗證：付款人、供應商、期限、SessionKey 的簽名者／macaroonId／期限、會話金鑰、重複匯入都被拒絕", async () => {
  const agent = hostedAgent();
  const stranger = ethers.Wallet.createRandom();
  const cases = [
    ["憑證是別人簽的", await consoleIssues({ signer: stranger }), "CREDENTIAL_INVALID", "wrong_payer"],
    ["憑證的收款人不是這個供應商", await consoleIssues({ provider: stranger.address }), "CREDENTIAL_INVALID", "wrong_recipient"],
    ["憑證已過期", await consoleIssues({ expiresAt: now() - 5, grantExpiresAt: now() + 100 }), "CREDENTIAL_INVALID", "expired"],
    ["憑證快到期（不足以使用）", await consoleIssues({ expiresAt: now() + 60 }), "CREDENTIAL_INVALID", "expires_too_soon"],
    ["SessionKey 不是付款人簽的", await consoleIssues({ grantSigner: stranger }), "SESSION_KEY_INVALID", "session_not_signed_by_payer"],
    ["SessionKey 是另一張憑證的授權", await consoleIssues({ grantMacaroonId: ethers.id("other-credential") }), "SESSION_KEY_INVALID", "session_wrong_credential"],
    ["SessionKey 的期限晚於憑證", await consoleIssues({ grantExpiresAt: now() + 7200 }), "SESSION_KEY_INVALID", "session_outlives_credential"],
    ["授權的會話金鑰不是 sessionSigner", await consoleIssues({ grantKey: stranger.address }), "SESSION_KEY_INVALID", "session_key_mismatch"],
    ["SessionKey 已過期", await consoleIssues({ grantExpiresAt: now() - 1 }), "SESSION_KEY_INVALID", "session_expired"],
  ];
  for (const [name, c, errCode, reason] of cases) {
    await assert.rejects(agent.adoptSession(providerInfo(), adoptArgs(c)), code(errCode, reason), name);
  }
  // 交叉核對的參數
  const ok = await consoleIssues();
  await assert.rejects(agent.adoptSession(providerInfo(), adoptArgs(ok, { maxCap: CAP + 1n })), code("CREDENTIAL_MISMATCH"));
  await assert.rejects(agent.adoptSession(providerInfo(), adoptArgs(ok, { expiresAt: ok.expiresAt + 1 })), code("CREDENTIAL_MISMATCH"));
  await assert.rejects(agent.adoptSession(providerInfo(), adoptArgs(ok, { price: PRICE + 1n })), code("CREDENTIAL_MISMATCH"));
  await assert.rejects(agent.adoptSession(providerInfo(), adoptArgs(ok, { price: CAP + 1n, accepted: { ...(await acceptedFor()), extra: { vault: VAULT } } })), code("CREDENTIAL_INVALID"));
  await assert.rejects(agent.adoptSession(providerInfo(), { ...adoptArgs(ok), sessionSigner: { address: ok.sessionSigner.address } }), code("SESSION_KEY_INVALID"));
  await assert.rejects(agent.adoptSession(providerInfo(), { ...adoptArgs(ok), paymentPayload: null }), code("CREDENTIAL_INVALID"));
  // 竄改憑證內容（提高上限）：簽名對不上
  const forged = structuredClone(ok.paymentPayload);
  forged.payload.authorization.maxCap = "99999999";
  await assert.rejects(agent.adoptSession(providerInfo(), adoptArgs({ ...ok, paymentPayload: forged })), code("CREDENTIAL_INVALID", "invalid_user_signature"));
  assert.equal(agent.sessions.size, 0, "nothing was adopted by any of the rejected attempts");
  assert.deepEqual(await agent.store.listSessions(), []);

  // 正常匯入一次；同一張憑證不能再匯入（序號會從 0 重來）
  await agent.adoptSession(providerInfo(), adoptArgs(ok));
  await assert.rejects(agent.adoptSession(providerInfo(), adoptArgs(ok)), code("SESSION_EXISTS"));
  await assert.rejects(agent.adoptSession(providerInfo(), adoptArgs(ok, { clientId: "other" })), code("SESSION_EXISTS"), "not even for another client");
  assert.equal(providerHits, 0);
});

test("會話被取代或被供應商拒絕後，Voucher、Receipt、SessionKey 授權仍在證據裡；證據不含私鑰", async () => {
  const agent = hostedAgent();
  const a = await consoleIssues();
  await agent.adoptSession(providerInfo(), adoptArgs(a, { uuid: undefined }));
  await agent.call(providerInfo(), P, { body: 1, allowNewSession: false });
  await agent.call(providerInfo(), P, { body: 2, allowNewSession: false });

  // 取代：同一個客戶端對同一個供應商匯入另一張
  const b = await consoleIssues();
  await agent.adoptSession(providerInfo(), adoptArgs(b));
  assert.equal(agent.sessions.size, 1);
  assert.equal(agent.sessions.get(providerWallet.address).macaroonId, b.macaroonId);
  assert.equal(await agent.store.getSession(a.macaroonId), null, "the replaced session (and its key) is gone");
  const evA = await agent.evidenceOf(a.macaroonId);
  assert.equal(evA.receipts.length, 2);
  assert.deepEqual(evA.vouchers.map((v) => v.seq), ["1", "2"]);
  assert.equal(evA.vouchers[1].voucher.voucher.cumulativeAmount, (PRICE * 2n).toString());
  assert.equal(evA.grant.signature, a.grant.signature);
  assert.equal(evA.meta.provider, providerWallet.address);
  assert.ok(evA.events.some((e) => e.event === "retired" && e.reason === "replaced"));
  assert.equal(agent.receiptsOf(a.macaroonId).length, 2, "receiptsOf still finds them");
  assert.equal(agent.receiptsOf(ethers.id("unknown")), null);
  const text = JSON.stringify(evA);
  assert.ok(!text.includes(a.sessionSigner.privateKey.slice(2)), "no private key in the evidence");

  // 被供應商拒絕：供應商關閉了會話（402 session_closed），沒有可用的會話又不許開新的
  await agent.call(providerInfo(), P, { body: 3, allowNewSession: false });
  await prov.close(b.macaroonId);
  await assert.rejects(agent.call(providerInfo(), P, { body: 4, allowNewSession: false }), code("NEW_SESSION_NOT_ALLOWED"));
  assert.equal(agent.sessions.size, 0);
  const evB = await agent.evidenceOf(b.macaroonId);
  assert.equal(evB.receipts.length, 1);
  assert.equal(evB.vouchers.length, 2, "the rejected voucher is kept too");
  assert.ok(evB.events.some((e) => e.event === "retired" && /rejected/.test(e.reason)));
  assert.equal(agent.receiptsOf(b.macaroonId).length, 1);

  // 經由 `agent.sessions` 直接放進來又被刪掉的會話（舊版程式與測試這樣用）：票根與授權也保留下來
  const legacy = { provider: providerInfo(), uuid: "legacy-1", macaroonId: ethers.id("legacy-1"), sessionWallet: ethers.Wallet.createRandom(), grant: a.grant, receipts: [{ receipt: { seq: "1" }, signature: "0x" }], seq: 1n, cumulative: PRICE, maxCap: CAP, price: PRICE, expiresAt: now() + 600, broken: null };
  agent.sessions.set(providerWallet.address, legacy);
  assert.equal(agent.sessions.delete(providerWallet.address), true);
  assert.equal(agent.receiptsOf("legacy-1").length, 1);
});

test("進行中紀錄：送出途中沒有回應就停用會話（不重用序號）；連線根本沒建立則不算用掉；重啟後以 recoverInFlight() 標為 UNKNOWN", async () => {
  const c = await consoleIssues();
  const store = new MemorySessionStore();
  let mode = null;
  const agent = hostedAgent({
    store,
    providerFetch: (u, i) => {
      if (mode === "hang") return Promise.reject(new Error("socket hang up"));
      if (mode === "refused") return Promise.reject(Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }));
      return realFetch(u, i);
    },
  });
  await agent.adoptSession(providerInfo(), adoptArgs(c));
  await agent.call(providerInfo(), P, { body: 1, allowNewSession: false });

  // 連線被拒：請求沒有送出，序號沒用掉
  mode = "refused";
  await assert.rejects(agent.call(providerInfo(), P, { body: 2, allowNewSession: false }), /fetch failed/);
  assert.equal(agent.sessions.get(providerWallet.address).broken, null);
  assert.equal(await store.getInFlight(c.macaroonId), null);
  mode = null;
  const again = await agent.call(providerInfo(), P, { body: 2, allowNewSession: false });
  assert.equal(again.session.seq, 2, "the sequence number was reused after a connection that never opened");

  // 送出後沒有回應：結果不明，停用，不猜序號
  mode = "hang";
  await assert.rejects(agent.call(providerInfo(), P, { body: 3, allowNewSession: false }), /socket hang up/);
  mode = null;
  const s = agent.sessions.get(providerWallet.address);
  assert.equal(s.broken, "unknown_in_flight");
  assert.equal(await store.getInFlight(c.macaroonId), null);
  const ev = await agent.evidenceOf(c.macaroonId);
  assert.ok(ev.events.some((e) => e.event === "unknown_in_flight" && e.seq === "3"));
  assert.equal(ev.vouchers.length, 3, "the voucher that may have been counted is in the evidence");
  providerHits = 0;
  await assert.rejects(agent.call(providerInfo(), P, { allowNewSession: false }), code("NEW_SESSION_NOT_ALLOWED"));
  assert.equal(providerHits, 0, "an unknown session is not used again");

  // 行程當機：Voucher 已存、進行中紀錄還在，新行程接手同一個 store
  const c2 = await consoleIssues();
  await agent.adoptSession(providerInfo(), adoptArgs(c2));
  await store.markInFlight(c2.macaroonId, 1);
  const restarted = hostedAgent({ store });
  const recovered = await restarted.recoverInFlight();
  assert.deepEqual(recovered, [{ macaroonId: c2.macaroonId.toLowerCase(), seq: "1" }]);
  assert.equal((await store.getSession(c2.macaroonId)).broken, "unknown_in_flight");
  assert.deepEqual(await store.listInFlight(), []);
  assert.ok((await restarted.evidenceOf(c2.macaroonId)).events.some((e) => e.event === "unknown_in_flight" && /restart/.test(e.reason)));

  // 沒有先呼叫 recoverInFlight() 也不會沿用：call() 看到進行中紀錄就停用
  const c3 = await consoleIssues();
  await restarted.adoptSession(providerInfo(), adoptArgs(c3));
  await store.markInFlight(c3.macaroonId, 1);
  providerHits = 0;
  await assert.rejects(restarted.call(providerInfo(), P, { allowNewSession: false }), code("NEW_SESSION_NOT_ALLOWED"));
  assert.equal(providerHits, 0);
  assert.equal((await store.getSession(c3.macaroonId)).broken, "unknown_in_flight");
});

test("safeFetch 的錯誤碼：連線之前就失敗的算沒送出（序號沿用）；可能發生在送出之後的算結果不明（停用會話）", async () => {
  // 與 agent-service/src/net/safeFetch.js 的 SafeFetchError 同形：name、code
  const safeErr = (c) => Object.assign(new Error(`safeFetch ${c}`), { name: "SafeFetchError", code: c });
  let failWith = null;
  const agent = hostedAgent({ providerFetch: (u, i) => (failWith ? Promise.reject(failWith) : realFetch(u, i)) });
  const c = await consoleIssues();
  await agent.adoptSession(providerInfo(), adoptArgs(c));
  assert.equal((await agent.call(providerInfo(), P, { body: 0, allowNewSession: false })).session.seq, 1);

  const notSent = ["ssrf_blocked", "port_not_allowed", "protocol_not_allowed", "credentials_not_allowed", "invalid_url", "dns_failed", "invalid_request", "unsupported_body"];
  let expectSeq = 2;
  for (const code of notSent) {
    failWith = safeErr(code);
    await assert.rejects(agent.call(providerInfo(), P, { body: 1, allowNewSession: false }), (e) => e.code === code);
    assert.equal(agent.sessions.get(providerWallet.address).broken, null, `${code}: the session is still usable`);
    assert.equal(await agent.store.getInFlight(c.macaroonId), null, `${code}: no in-flight record is left`);
    const ev = await agent.evidenceOf(c.macaroonId);
    assert.ok(ev.events.some((e) => e.event === "not_sent" && e.reason === code && e.seq === String(expectSeq)), `${code}: recorded as not sent`);
    failWith = null;
    assert.equal((await agent.call(providerInfo(), P, { body: 1, allowNewSession: false })).session.seq, expectSeq, `${code}: the sequence number was reused`);
    expectSeq++;
  }

  // 可能已經送出的：每一種都要停用會話，不猜序號
  for (const code of ["connection_failed", "timeout", "redirect_blocked", "response_too_large", "unsupported_encoding"]) {
    const a2 = hostedAgent({ providerFetch: () => Promise.reject(safeErr(code)) });
    const c2 = await consoleIssues();
    await a2.adoptSession(providerInfo(), adoptArgs(c2));
    await assert.rejects(a2.call(providerInfo(), P, { body: 1, allowNewSession: false }), (e) => e.code === code);
    assert.equal(a2.sessions.get(providerWallet.address).broken, "unknown_in_flight", `${code}: unknown outcome`);
    assert.ok((await a2.evidenceOf(c2.macaroonId)).events.some((e) => e.event === "unknown_in_flight"), code);
  }
});

test("clientId 隔離：A 客戶端的會話 B 用不到；B 查不到 A 的票根；同一張憑證不能給兩個客戶端", async () => {
  const agent = hostedAgent();
  const c = await consoleIssues();
  await agent.adoptSession(providerInfo(), adoptArgs(c, { clientId: "A" }));
  assert.equal(agent.sessions.size, 0, "the default client has none");
  const ra = await agent.call(providerInfo(), P, { body: 1, clientId: "A", allowNewSession: false });
  assert.equal(ra.status, 200);

  providerHits = 0;
  await assert.rejects(agent.call(providerInfo(), P, { body: 1, clientId: "B", allowNewSession: false }), code("NEW_SESSION_NOT_ALLOWED"));
  await assert.rejects(agent.call(providerInfo(), P, { body: 1, clientId: "B" }), code("signer_required"));
  await assert.rejects(agent.call(providerInfo(), P, { body: 1 }), code("signer_required"), "the default client cannot use it either");
  assert.equal(providerHits, 0, "B never reached the provider with A's credential");

  assert.equal(agent.receiptsOf(c.macaroonId, { clientId: "B" }), null);
  assert.equal(agent.receiptsOf(c.macaroonId, { clientId: "A" }).length, 1);
  assert.equal(await agent.evidenceOf(c.macaroonId, { clientId: "B" }), null);
  assert.equal((await agent.evidenceOf(c.macaroonId, { clientId: "A" })).meta.clientId, "A");
  assert.deepEqual(await agent.listSessions({ clientId: "B" }), []);
  assert.equal((await agent.listSessions({ clientId: "A" })).length, 1);
  assert.equal(agent.summary({ clientId: "A" })[0].calls, 1);

  // 兩個客戶端各自有一張，互不取代
  const c2 = await consoleIssues();
  await agent.adoptSession(providerInfo(), adoptArgs(c2, { clientId: "B" }));
  assert.equal((await agent.call(providerInfo(), P, { clientId: "B", allowNewSession: false })).session.macaroonIdHash, c2.macaroonId);
  assert.equal((await agent.call(providerInfo(), P, { clientId: "A", allowNewSession: false })).session.macaroonIdHash, c.macaroonId);
});

test("被取代時舊會話上還有呼叫在等回應：等它結束才下線；舊會話與金鑰不會被寫回，也不會誤記結果不明", async () => {
  const agent = hostedAgent();
  const a = await consoleIssues();
  await agent.adoptSession(providerInfo(), adoptArgs(a));
  handlerDelayMs = 150;
  const inflight = agent.call(providerInfo(), P, { body: 1, allowNewSession: false });
  await new Promise((r) => setTimeout(r, 50)); // Voucher 已送出，正在等回應
  const b = await consoleIssues();
  await agent.adoptSession(providerInfo(), adoptArgs(b));
  const r = await inflight;
  assert.equal(r.status, 200);
  assert.equal(await agent.store.getSession(a.macaroonId), null, "the replaced session was not written back");
  assert.equal(agent.sessions.size, 1);
  assert.equal(agent.sessions.get(providerWallet.address).macaroonId, b.macaroonId);
  const ev = await agent.evidenceOf(a.macaroonId);
  assert.equal(ev.receipts.length, 1, "the in-flight call's receipt is kept");
  assert.ok(!ev.events.some((e) => e.event === "unknown_in_flight"), "a call that completed is not recorded as unknown");
  assert.ok(ev.events.some((e) => e.event === "retired" && e.reason === "replaced"));
});

test("同一張憑證同時給兩個 clientId 匯入：只有一個成功", async () => {
  const agent = hostedAgent();
  const c = await consoleIssues();
  const rs = await Promise.allSettled([agent.adoptSession(providerInfo(), adoptArgs(c, { clientId: "A" })), agent.adoptSession(providerInfo(), adoptArgs(c, { clientId: "B" }))]);
  assert.equal(rs.filter((x) => x.status === "fulfilled").length, 1);
  const rej = rs.find((x) => x.status === "rejected");
  assert.ok(code("SESSION_EXISTS")(rej.reason));
  const owners = (await Promise.all(["A", "B"].map((id) => agent.listSessions({ clientId: id })))).map((l) => l.length);
  assert.deepEqual(owners.sort(), [0, 1]);
});

test("MemorySessionStore：已刪除會話的證據只保留最近 retainDeletedEvidence 個；使用中的會話不受影響", async () => {
  const store = new MemorySessionStore({ retainDeletedEvidence: 2 });
  const ids = [0, 1, 2, 3, 4].map((i) => ethers.id(`retain-${i}`));
  const live = ethers.id("retain-live");
  await store.putSession({ macaroonId: live, uuid: "u-live" });
  await store.appendEvidence(live, { kind: "event", event: "x" });
  for (const [i, id] of ids.entries()) {
    await store.putSession({ macaroonId: id, uuid: `u${i}` });
    await store.appendEvidence(id, { kind: "event", event: "x" });
    await store.deleteSession(id);
  }
  assert.deepEqual(await Promise.all(ids.map(async (id) => (await store.getEvidence(id)).length)), [0, 0, 0, 1, 1]);
  assert.deepEqual(await store.getEvidence("u0"), [], "the alias of an evicted session is gone");
  assert.equal((await store.getEvidence("u4")).length, 1);
  assert.equal((await store.getEvidence(live)).length, 1);
  assert.throws(() => new MemorySessionStore({ retainDeletedEvidence: -1 }));
});

// ── exact：擁有者簽 EIP-3009，代理只組要簽的內容與送出 ──

let exactServer;
let exactBase;
const exactSeen = [];
function startExact() {
  exactServer = http.createServer((req, res) => {
    const h = req.headers[t.HEADERS.PAYMENT_SIGNATURE.toLowerCase()];
    if (!h) {
      exactSeen.push("probe");
      const reqs = { x402Version: 2, accepts: [{ scheme: "exact", network: `eip155:${CHAIN_ID}`, asset: USDC, payTo: providerWallet.address, amount: PRICE.toString(), maxTimeoutSeconds: 120, extra: { name: DOMAIN.name, version: DOMAIN.version } }] };
      res.writeHead(402, { "content-type": "application/json", [t.HEADERS.PAYMENT_REQUIRED]: t.encodeHeader(reqs) });
      return res.end(JSON.stringify(reqs));
    }
    const p = t.decodeHeader(h);
    const a = p.payload.authorization;
    const signer = ethers.verifyTypedData(DOMAIN, eip3009.TRANSFER_TYPES, a, p.payload.signature);
    exactSeen.push(`paid:${signer}`);
    res.writeHead(200, { "content-type": "application/json", [t.HEADERS.PAYMENT_RESPONSE]: t.encodeHeader({ success: true, transaction: "0x" + "ab".repeat(32), payer: signer }) });
    res.end(JSON.stringify({ ok: true }));
  });
  return new Promise((r) => exactServer.listen(0, "127.0.0.1", () => ((exactBase = `http://127.0.0.1:${exactServer.address().port}`), r())));
}

test("buildExact／submitExact：不簽名，由擁有者簽；簽名者、金額、收款人、期限不符都在本機被擋下，不送出", async () => {
  await startExact();
  try {
    exactSeen.length = 0;
    const agent = hostedAgent(); // 沒有 signer；policy.exact.enabled 維持預設的 false
    const url = `${exactBase}/x`;
    const built = await agent.buildExact(url, { method: "GET", validitySeconds: 300 });
    assert.deepEqual(exactSeen, ["probe"]);
    assert.equal(built.typedData.primaryType, "TransferWithAuthorization");
    assert.deepEqual(built.typedData.domain, DOMAIN);
    assert.deepEqual(built.typedData.types, eip3009.TRANSFER_TYPES);
    const m = built.typedData.message;
    assert.deepEqual([m.from, m.to, m.value], [owner.address, providerWallet.address, PRICE.toString()]);
    assert.ok(Number(m.validBefore) - now() <= 300 + 1 && Number(m.validBefore) > now());
    assert.equal(built.requirements.accepted.scheme, "exact");
    JSON.stringify(built); // 可以交給主控台

    const ownerSig = await owner.signTypedData(built.typedData.domain, built.typedData.types, m);
    const pay = (patch = {}, sig = ownerSig, o = {}) => agent.submitExact(url, { requirements: built.requirements, authorization: { ...m, ...patch }, signature: sig }, { method: "GET", ...o });

    exactSeen.length = 0;
    const stranger = ethers.Wallet.createRandom();
    await assert.rejects(pay({}, await stranger.signTypedData(built.typedData.domain, built.typedData.types, m)), code("EXACT_AUTHORIZATION_INVALID", "the signature is not the payer's"));
    const sign = (msg, w = owner) => w.signTypedData(built.typedData.domain, built.typedData.types, msg);
    await assert.rejects(pay({ value: "50001" }, await sign({ ...m, value: "50001" })), code("EXACT_AUTHORIZATION_INVALID", "value is not the price in the requirements"));
    await assert.rejects(pay({ to: stranger.address }, await sign({ ...m, to: stranger.address })), code("EXACT_AUTHORIZATION_INVALID", "to is not the payee in the requirements"));
    await assert.rejects(pay({ from: stranger.address }, await sign({ ...m, from: stranger.address }, stranger)), code("EXACT_AUTHORIZATION_INVALID", "from is not the payer"));
    const past = { ...m, validBefore: String(now() - 1) };
    await assert.rejects(pay(past, await sign(past)), code("EXACT_AUTHORIZATION_INVALID", "the authorization has expired"));
    const far = { ...m, validBefore: String(now() + 86400) };
    await assert.rejects(pay(far, await sign(far)), code("EXACT_AUTHORIZATION_INVALID"));
    await assert.rejects(pay({}, ownerSig, { maxPrice: PRICE - 1n }), code("PRICE_ABOVE_POLICY"));
    await assert.rejects(pay({}, "0x1234"), code("EXACT_AUTHORIZATION_INVALID"));
    assert.deepEqual(exactSeen, [], "none of the rejected authorizations was sent");

    const r = await pay();
    assert.equal(r.status, 200);
    assert.deepEqual(exactSeen, [`paid:${owner.address}`]);
    assert.equal(r.payment.transaction, "0x" + "ab".repeat(32));

    // 金額超過政策的上限：連要簽的內容都不給
    await assert.rejects(hostedAgent({ policy: { exact: { maxAmount: PRICE - 1n } } }).buildExact(url), code("PRICE_ABOVE_POLICY"));
    // payExact（代理自己簽）沒有 signer 就停止；有 wallet 時組合 buildExact＋簽名＋submitExact，結果與以前相同
    exactSeen.length = 0;
    await assert.rejects(hostedAgent({ policy: { exact: { enabled: true } } }).payExact(url), code("signer_required"));
    assert.deepEqual(exactSeen, []);
    const selfHosted = new Agent({ wallet: owner, gatewayUrl: gwBase, deployment: { vault: VAULT, registry: REGISTRY }, policy: { exact: { enabled: true } } });
    Object.assign(selfHosted, { meta: { chainId: CHAIN_ID }, ctx, usdc: USDC, _domain: DOMAIN });
    const r2 = await selfHosted.payExact(url);
    assert.equal(r2.status, 200);
    assert.deepEqual(exactSeen, ["probe", `paid:${owner.address}`]);
  } finally {
    exactServer.closeAllConnections?.();
    await new Promise((r) => exactServer.close(r));
  }
});

test("fetch 只用於 Gateway，providerFetch 用於所有連往供應商的請求（探測、付費呼叫、exact 的探測與送出）", async () => {
  await startExact();
  try {
    const gw = [];
    const pv = [];
    const agent = hostedAgent({
      fetch: (u, i) => (gw.push(String(u)), realFetch(u, i)),
      providerFetch: (u, i) => (pv.push(String(u)), realFetch(u, i)),
    });
    // Gateway：_api（balance／ledger）
    await agent.balance();
    await agent.ledger();
    assert.equal(gw.length, 2);
    assert.ok(gw.every((u) => u.startsWith(gwBase)), gw.join());
    assert.deepEqual(pv, []);

    // 供應商：quote 的探測、adoptSession 後的付費呼叫
    gw.length = 0;
    await agent.quote(providerInfo(), P);
    const c = await consoleIssues();
    await agent.adoptSession(providerInfo(), adoptArgs(c));
    await agent.call(providerInfo(), P, { body: 1, allowNewSession: false });
    assert.equal(pv.length, 2);
    assert.ok(pv.every((u) => u.startsWith(provBase)));
    // exact：探測與送出
    pv.length = 0;
    const built = await agent.buildExact(`${exactBase}/x`);
    await agent.submitExact(`${exactBase}/x`, { requirements: built.requirements, authorization: built.typedData.message, signature: await owner.signTypedData(built.typedData.domain, built.typedData.types, built.typedData.message) });
    assert.deepEqual(pv, [`${exactBase}/x`, `${exactBase}/x`]);
    assert.deepEqual(gw, [], "no provider request went through the gateway fetch");

    // 沒給 providerFetch 時，供應商請求沿用 fetch
    const seen = [];
    const plain = hostedAgent({ fetch: (u, i) => (seen.push(String(u)), realFetch(u, i)) });
    await plain.quote(providerInfo(), P);
    await plain.balance();
    assert.equal(seen.length, 2);
  } finally {
    exactServer.closeAllConnections?.();
    await new Promise((r) => exactServer.close(r));
  }
});

test("promoteSession：各自槽位的兩張憑證各自執行，執行完才升為目前憑證（取代前一張）；額度用完、不存在的不升", async () => {
  const agent = hostedAgent();
  const a = await consoleIssues();
  const b = await consoleIssues();
  // 兩張同一個供應商的憑證採用到各自的槽位（不同的 clientId）：互不取代
  await agent.adoptSession(providerInfo(), adoptArgs(a, { clientId: "fam#req:1" }));
  await agent.adoptSession(providerInfo(), adoptArgs(b, { clientId: "fam#req:2" }));
  assert.ok(await agent.store.getSession(a.macaroonId), "a 沒有被 b 取代");
  assert.ok(await agent.store.getSession(b.macaroonId));
  const ra = await agent.call(providerInfo(), P, { body: 1, allowNewSession: false, clientId: "fam#req:1" });
  const rb = await agent.call(providerInfo(), P, { body: 2, allowNewSession: false, clientId: "fam#req:2" });
  assert.equal(ra.session.macaroonIdHash, a.macaroonId, "槽位 1 的呼叫在 a 上");
  assert.equal(rb.session.macaroonIdHash, b.macaroonId, "槽位 2 的呼叫在 b 上");
  assert.equal(await agent.store.getCurrent("fam", providerWallet.address), null, "還沒有升");

  assert.deepEqual(await agent.promoteSession(a.macaroonId, { clientId: "fam" }), { promoted: true });
  assert.equal((await agent.store.getCurrent("fam", providerWallet.address)).macaroonId, a.macaroonId);
  // 再升 b：取代 a（a 下線，證據保留）
  assert.deepEqual(await agent.promoteSession(b.macaroonId, { clientId: "fam" }), { promoted: true });
  assert.equal((await agent.store.getCurrent("fam", providerWallet.address)).macaroonId, b.macaroonId);
  assert.equal(await agent.store.getSession(a.macaroonId), null);
  assert.ok((await agent.evidenceOf(a.macaroonId)).events.some((e) => e.event === "retired" && e.reason === "replaced"));

  // 用完額度的不升（cap 只夠一次）
  const one = await consoleIssues({ maxCap: PRICE });
  await agent.adoptSession(providerInfo(), adoptArgs(one, { clientId: "fam#req:3" }));
  await agent.call(providerInfo(), P, { body: 3, allowNewSession: false, clientId: "fam#req:3" });
  assert.deepEqual(await agent.promoteSession(one.macaroonId, { clientId: "fam" }), { promoted: false, reason: "exhausted_or_expiring" });
  assert.equal((await agent.store.getCurrent("fam", providerWallet.address)).macaroonId, b.macaroonId, "目前憑證沒被動到");
  // 不存在的
  assert.deepEqual(await agent.promoteSession(ethers.id("nope"), { clientId: "fam" }), { promoted: false, reason: "gone" });
});

/** 讓 store 的某種寫入失敗一次（模擬暫時性的儲存錯誤）。回傳 { store, trips } */
function flakyStore(which) {
  const store = new MemorySessionStore();
  const trips = { n: 0 };
  let armed = true;
  const hook = (name, pred) => {
    const orig = store[name].bind(store);
    store[name] = async (...args) => {
      if (armed && pred(...args)) {
        armed = false;
        trips.n++;
        throw new Error("db hiccup (simulated)");
      }
      return orig(...args);
    };
  };
  if (which === "evidence") hook("appendEvidence", (_id, e) => e.kind === "session");
  else hook("setCurrent", () => true);
  return { store, trips };
}

for (const which of ["evidence", "setCurrent"]) {
  test(`adoptSession 做到一半失敗（${which} 寫入暫時失敗）：以同一張憑證、同一把金鑰重試會補完註冊，不是 SESSION_EXISTS；之後 call() 正常、證據只有一筆 session 紀錄`, async () => {
    // 修正前：第二次匯入遇到已存在的會話列 → SESSION_EXISTS，會話金鑰留在 store 裡卻不在任何索引
    const { store, trips } = flakyStore(which);
    const agent = hostedAgent({ store });
    const c = await consoleIssues();
    await assert.rejects(agent.adoptSession(providerInfo(), adoptArgs(c)), /db hiccup/);
    assert.equal(trips.n, 1);
    assert.ok(await store.getSession(c.macaroonId), "半截註冊：會話列已存在");
    assert.equal(agent.sessions.size, 0, "但還沒有索引");

    const s = await agent.adoptSession(providerInfo(), adoptArgs(c));
    assert.equal(s.macaroonIdHash, c.macaroonId);
    assert.equal(s.sessionKey, ethers.getAddress(c.sessionSigner.address));
    assert.equal(agent.sessions.size, 1);
    assert.equal((await agent.call(providerInfo(), P, { body: 1, allowNewSession: false })).session.seq, 1);
    const sessions = (await store.getEvidence(c.macaroonId)).filter((e) => e.kind === "session");
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].meta.clientId, "default");
    // 完整註冊之後再匯入同一張：仍然是重複匯入
    await assert.rejects(agent.adoptSession(providerInfo(), adoptArgs(c)), code("SESSION_EXISTS"));
  });
}

test("adoptSession 補完註冊只限同一張憑證、同一把金鑰與授權、同一個 clientId、從沒用過；其餘仍是 SESSION_EXISTS", async () => {
  // 製造半截註冊：setCurrent 失敗（會話與證據已寫入，clientId 是 A）
  const mk = async () => {
    const { store } = flakyStore("setCurrent");
    const agent = hostedAgent({ store });
    const c = await consoleIssues();
    await assert.rejects(agent.adoptSession(providerInfo(), adoptArgs(c, { clientId: "A" })), /db hiccup/);
    return { agent, store, c };
  };

  // 另一個 clientId
  let x = await mk();
  await assert.rejects(x.agent.adoptSession(providerInfo(), adoptArgs(x.c, { clientId: "B" })), code("SESSION_EXISTS"));
  // 另一把會話金鑰（同一張憑證，授權對應新的金鑰）
  x = await mk();
  const other = await consoleIssues({ macaroonId: x.c.macaroonId, expiresAt: x.c.expiresAt });
  await assert.rejects(x.agent.adoptSession(providerInfo(), adoptArgs(other, { clientId: "A" })), code("SESSION_EXISTS"));
  // 同一把金鑰、授權簽名不同（重新簽的授權）：不補完
  x = await mk();
  const regrant = await session.signSessionKey(owner, ctx, { macaroonId: x.c.macaroonId, sessionKey: x.c.sessionSigner.address, expiresAt: x.c.expiresAt - 1 });
  await assert.rejects(x.agent.adoptSession(providerInfo(), adoptArgs({ ...x.c, grant: regrant }, { clientId: "A" })), code("SESSION_EXISTS"));
  // 已經送出過 Voucher
  x = await mk();
  await x.store.appendEvidence(x.c.macaroonId, { kind: "voucher", seq: "1", voucher: {}, method: "POST", path: P });
  await assert.rejects(x.agent.adoptSession(providerInfo(), adoptArgs(x.c, { clientId: "A" })), code("SESSION_EXISTS"));
  // 序號已前進（用過）
  x = await mk();
  const live = await x.store.getSession(x.c.macaroonId);
  live.seq = 1n;
  live.cumulative = PRICE;
  await assert.rejects(x.agent.adoptSession(providerInfo(), adoptArgs(x.c, { clientId: "A" })), code("SESSION_EXISTS"));
  // 已停用或有進行中紀錄
  x = await mk();
  (await x.store.getSession(x.c.macaroonId)).broken = "unknown_in_flight";
  await assert.rejects(x.agent.adoptSession(providerInfo(), adoptArgs(x.c, { clientId: "A" })), code("SESSION_EXISTS"));
  x = await mk();
  await x.store.markInFlight(x.c.macaroonId, 1);
  await assert.rejects(x.agent.adoptSession(providerInfo(), adoptArgs(x.c, { clientId: "A" })), code("SESSION_EXISTS"));
  // 退役（有事件）之後
  x = await mk();
  await x.agent._retire(x.c.macaroonId, "replaced");
  await assert.rejects(x.agent.adoptSession(providerInfo(), adoptArgs(x.c, { clientId: "A" })), code("SESSION_EXISTS"));
  // 對照：同一個 clientId 補完成功，供應商全程沒收到請求
  x = await mk();
  providerHits = 0;
  assert.equal((await x.agent.adoptSession(providerInfo(), adoptArgs(x.c, { clientId: "A" }))).macaroonIdHash, x.c.macaroonId);
  assert.equal(providerHits, 0);
});

test("safeFetch 的 connection_failed：原因（detail.cause）是連線建立之前才會有的 ECONNREFUSED 等就算沒送出（序號沿用）；其他原因仍是結果不明", async () => {
  // 修正前：只看 e.code（connection_failed）與 e.cause.code，safeFetch 放在 detail.cause 的原因沒被讀，一律當結果不明
  const connErr = (cause) => Object.assign(new Error("connection failed"), { name: "SafeFetchError", code: "connection_failed", detail: cause === undefined ? undefined : { cause } });
  let failWith = null;
  const agent = hostedAgent({ providerFetch: (u, i) => (failWith ? Promise.reject(failWith) : realFetch(u, i)) });
  const c = await consoleIssues();
  await agent.adoptSession(providerInfo(), adoptArgs(c));
  let expectSeq = 1;
  for (const cause of ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"]) {
    failWith = connErr(cause);
    await assert.rejects(agent.call(providerInfo(), P, { body: 1, allowNewSession: false }), (e) => e.code === "connection_failed");
    assert.equal(agent.sessions.get(providerWallet.address).broken, null, `${cause}: the session is still usable`);
    assert.ok((await agent.evidenceOf(c.macaroonId)).events.some((e) => e.event === "not_sent" && e.reason === cause));
    failWith = null;
    assert.equal((await agent.call(providerInfo(), P, { body: 1, allowNewSession: false })).session.seq, expectSeq++);
  }
  for (const cause of ["ECONNRESET", "EPIPE", "ETIMEDOUT", undefined]) {
    const a2 = hostedAgent({ providerFetch: () => Promise.reject(connErr(cause)) });
    const c2 = await consoleIssues();
    await a2.adoptSession(providerInfo(), adoptArgs(c2));
    await assert.rejects(a2.call(providerInfo(), P, { body: 1, allowNewSession: false }), (e) => e.code === "connection_failed");
    assert.equal(a2.sessions.get(providerWallet.address).broken, "unknown_in_flight", `${cause}: unknown outcome`);
  }
});

test("submitExact：失敗時在錯誤上標記 sendStarted（送出之前 false、送出之後 true），呼叫端據此區分沒付款與結果不明", async () => {
  const exactUrl = `${provBase}/api/x`;
  const requirements = { x402Version: 2, accepted: { scheme: "exact", network: `eip155:${CHAIN_ID}`, asset: USDC, payTo: providerWallet.address, amount: PRICE.toString(), maxTimeoutSeconds: 120, extra: { name: DOMAIN.name, version: DOMAIN.version } } };
  const message = { from: owner.address, to: providerWallet.address, value: PRICE.toString(), validAfter: "0", validBefore: String(now() + 100), nonce: ethers.hexlify(ethers.randomBytes(32)) };
  const signature = await owner.signTypedData(DOMAIN, eip3009.TRANSFER_TYPES, message);
  // 送出之前：本機核對失敗（簽名不是付款人的）
  const agent = hostedAgent();
  const stranger = ethers.Wallet.createRandom();
  const badSig = await stranger.signTypedData(DOMAIN, eip3009.TRANSFER_TYPES, message);
  await assert.rejects(agent.submitExact(exactUrl, { requirements, authorization: message, signature: badSig }, { method: "GET" }), (e) => e.code === "EXACT_AUTHORIZATION_INVALID" && e.sendStarted === false);
  // 送出之前：讀鏈取 USDC domain 失敗
  const noDomain = hostedAgent();
  noDomain._usdcDomain = async () => {
    throw new Error("rpc down (simulated)");
  };
  await assert.rejects(noDomain.submitExact(exactUrl, { requirements, authorization: message, signature }, { method: "GET" }), (e) => /rpc down/.test(e.message) && e.sendStarted === false);
  // 送出之後：連線失敗
  const sent = hostedAgent({ providerFetch: () => Promise.reject(Object.assign(new Error("reset"), { code: "ECONNRESET" })) });
  await assert.rejects(sent.submitExact(exactUrl, { requirements, authorization: message, signature }, { method: "GET" }), (e) => e.code === "ECONNRESET" && e.sendStarted === true);
});

test("sdk/agent 只依賴 ethers 與 Node 內建模組，沒有 require Backend/src", () => {
  const dir = path.resolve(__dirname, "..", "..", "sdk", "agent");
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith(".js"))) {
    const src = fs.readFileSync(path.join(dir, f), "utf8");
    for (const m of src.matchAll(/require\(\s*["']([^"']+)["']\s*\)/g)) {
      assert.ok(m[1] === "ethers" || m[1].startsWith("./") || m[1].startsWith("../common/") || !m[1].startsWith("."), `${f} requires ${m[1]}`);
      assert.ok(!/\/src\//.test(m[1]), `${f} must not depend on src/`);
    }
  }
});
