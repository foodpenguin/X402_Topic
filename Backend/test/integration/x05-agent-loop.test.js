// X05：無頭代理、Provider middleware、會話協議與 E2EE（規格 v3 §15、§16）
//
// 真實的 anvil ＋ PostgreSQL ＋ Redis ＋ Gateway；供應商是 examples/provider-server.js 的 Express 服務（獨立的 HTTP 伺服器），
// 代理是 sdk/agent。兩者都只使用 sdk/（不引用 Gateway 的程式），彼此直接以 HTTP 通訊。Gateway 的程式沒有 mock。
//
// 驗證的性質：
//   - 閉環：代理在沒有人介入下完成發現、詢價、補充餘額、取得憑證、呼叫、核對票根；供應商回報後結算上鏈，三方對帳一致
//   - 直連：已取得憑證後的呼叫不經 Gateway；供應商離線驗證（附署者是否有效直接讀鏈）
//   - 憑證不再是單純的持有者憑證：沒有會話金鑰的人無法使用截取到的憑證；Voucher 的重放、亂序、竄改都被拒絕且不計費
//   - 失敗的呼叫不計費；同一張憑證只簽一份用量回報
//   - E2EE：中間的轉送者看不到請求與回應的內容；竄改會被發現
//   - Gateway 停機：供應商照常服務，之後以本地保存的證據自行送鏈結算

"use strict";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const { j } = require("./harness");
const { setup, teardown } = require("./crosschain-harness");

const t = require("../../sdk/common/types");
const session = require("../../sdk/common/session");
const e2ee = require("../../sdk/common/e2ee");
const { Agent } = require("../../sdk/agent");
const { FileStore, createProvider } = require("../../sdk/provider");
const { createApp, renderImage } = require("../../examples/provider-server");
const { createProxy } = require("../../examples/logging-proxy");

const USDC = (n) => BigInt(Math.round(n * 1e6));
const PRICE = USDC(0.05);
const CALLS_PER_SESSION = 5;
const CAP = PRICE * BigInt(CALLS_PER_SESSION);
const PATH = "/v1/images/generate";
const H = t.HEADERS;

let env;
let xc;
let ctx;
let keys; // 供應商的 X25519 金鑰
let provider; // sdk/provider 的實例
let server;
let providerUrl;
let proxy;
let storeDir;
let agent; // user 的代理
let p; // 鏈上解析出的供應商
const gateway = { down: false, hits: 0 };

function mkAgent(name, policy = {}, extra = {}) {
  return new Agent({
    wallet: env.wallets[name],
    gatewayUrl: env.baseUrl,
    // 代理信任的部署：由使用者設定，不從 Gateway 取得
    deployment: { vault: env.manifest.contracts.vault, registry: env.manifest.contracts.registry, depositRouter: xc.routers.deposit.depositRouter },
    ...extra,
    policy: { callsPerSession: CALLS_PER_SESSION, pollMs: 20, timeoutMs: 60000, ...policy },
    now: () => env.clock.nowSec(),
    // 計數代理對 Gateway 的請求（用來確認直連的呼叫不經 Gateway）；extra.tamper 可改寫回應（模擬惡意的 Gateway 或轉送者）
    fetch: async (url, init) => {
      if (String(url).startsWith(env.baseUrl)) gateway.hits++;
      const res = await fetch(url, init);
      return extra.tamper ? extra.tamper(String(url), init || {}, res) : res;
    },
    // 等待入帳時推進本機鏈與背景工作（測試網上由真實的出塊與常駐的 worker 取代）
    onWait: async () => {
      await xc.workers.gasless.runOnce();
      await env.sync();
    },
  });
}

before(async () => {
  env = await setup({ routers: true });
  xc = env.xc;
  ctx = { chainId: 31337, vault: env.manifest.contracts.vault };
  keys = e2ee.generateKeyPair();
  storeDir = path.join(__dirname, ".tmp", `provider-store-${crypto.randomBytes(4).toString("hex")}`);

  const made = createApp({
    wallet: new ethers.Wallet(env.keys[env.ROLE.provider]),
    chainId: ctx.chainId,
    vault: ctx.vault,
    usdc: env.manifest.contracts.usdc,
    rpc: env.provider,
    gatewayUrl: env.baseUrl,
    price: PRICE,
    suggestedCalls: CALLS_PER_SESSION,
    store: new FileStore(storeDir),
    e2eePrivateKey: keys.privateKey,
    now: () => env.clock.nowSec(),
    // 模擬 Gateway 無法連線（只影響供應商對 Gateway 的回報）
    fetch: (url, init) => (gateway.down ? Promise.reject(new Error("connect ECONNREFUSED")) : fetch(url, init)),
  });
  provider = made.provider;
  server = await new Promise((resolve) => {
    const s = made.app.listen(0, "127.0.0.1", () => resolve(s));
  });
  providerUrl = `http://127.0.0.1:${server.address().port}`;
  proxy = await createProxy(providerUrl);

  // 供應商在鏈上登記端點與 X25519 公鑰（無須許可：質押後即可被發現）
  const stake = USDC(100);
  const w = env.wallets.provider;
  await env.send(env.contracts(env.wallets.owner).usdc.mint(w.address, stake));
  await env.send(env.contracts(w).usdc.approve(env.manifest.contracts.registry, stake));
  await env.send(env.contracts(w).registry.registerProvider(providerUrl, keys.publicKey, "", stake));
  await env.sync();
});

after(async () => {
  if (proxy) {
    proxy.server.closeAllConnections?.();
    await new Promise((r) => proxy.server.close(r));
  }
  if (server) {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
  if (storeDir) fs.rmSync(storeDir, { recursive: true, force: true });
  await teardown(env);
});

const steps = (a) => a.events.map((e) => e.step);
const stored = (id) => provider.store.get(id.toLowerCase());
const userAccount = (name) => env.account(name);

/** 直接對供應商送出自行組裝的請求（測試各種不合法的 Voucher） */
async function raw(s, o = {}) {
  const body = o.body ?? JSON.stringify({ prompt: "attack" });
  const seq = o.seq ?? s.seq + 1n;
  const cumulative = o.cumulative ?? s.cumulative + s.price;
  const headers = { "content-type": o.contentType || "application/json", [H.PAYMENT_SIGNATURE]: t.encodeHeader(o.payment || s.payment) };
  if (o.grant !== null) headers[H.SESSION] = t.encodeHeader(o.grant || s.grant);
  if (o.voucher !== null) {
    const voucher = await session.signVoucher(o.key || s.sessionWallet, ctx, {
      macaroonId: (o.payment || s.payment).payload.authorization.macaroonId,
      seq,
      cumulativeAmount: cumulative,
      requestHash: session.requestHash("POST", PATH, o.signedBody ?? body),
    });
    headers[H.VOUCHER] = t.encodeHeader(voucher);
  }
  const res = await fetch(providerUrl + PATH, { method: "POST", headers, body });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* ignore */
  }
  return { status: res.status, error: json && json.error, json, text, headers: res.headers };
}

test("發現：供應商的端點與加密公鑰取自鏈上的 Registry；未付款的請求得到 402 與付款條件", async () => {
  agent = mkAgent("user", { topUp: { mode: "gasless-deposit", amount: USDC(2) } });
  const found = await agent.discover();
  assert.equal(found.length, 1, j(found));
  p = found[0];
  assert.equal(p.address, env.address("provider"));
  assert.equal(p.endpointUrl, providerUrl);
  assert.equal(p.pubKey, keys.publicKey);
  assert.equal(p.stakeAmount, USDC(100));
  const viaGateway = await agent.discover({ source: "gateway" });
  assert.deepEqual(viaGateway, found, "the gateway index only supplies addresses; details come from the chain");

  const res = await fetch(providerUrl + PATH, { method: "POST" });
  assert.equal(res.status, 402);
  const reqs = t.decodeHeader(res.headers.get(H.PAYMENT_REQUIRED));
  assert.deepEqual(await res.json(), reqs, "header and body carry the same requirements");
  assert.equal(reqs.x402Version, 2);
  const a = reqs.accepts[0];
  assert.deepEqual(
    [a.scheme, a.network, a.payTo, a.asset, a.amount, a.extra.pricePerCall, a.extra.suggestedCommitment, a.extra.vault, a.extra.session.required],
    ["settle402-batch", "eip155:31337", p.address, ethers.getAddress(env.manifest.contracts.usdc), PRICE.toString(), PRICE.toString(), CAP.toString(), ethers.getAddress(ctx.vault), true]
  );
  assert.equal(a.extra.e2ee.publicKey, keys.publicKey);
  assert.equal((await fetch(providerUrl + "/health")).status, 200, "unpaid endpoints are unaffected");
});

test("閉環：代理自行補充餘額（只簽名）、取得憑證、建立會話並完成呼叫；之後的呼叫重用會話且不經 Gateway", async () => {
  const user = env.address("user");
  await env.send(env.contracts(env.wallets.owner).usdc.mint(user, USDC(5)));
  const txCount = await env.provider.getTransactionCount(user);
  assert.equal((await userAccount("user")).available, 0n);

  const r1 = await agent.call(p, PATH, { body: { prompt: "a penguin" } });
  assert.equal(r1.status, 200, j(r1.data));
  assert.equal(r1.newSession, true);
  assert.equal(r1.data.image.sha256, renderImage("a penguin").sha256);
  assert.equal(r1.data.billed.payer, user);
  assert.ok(r1.receipt, "the provider signed a receipt");
  // 時間軸：詢價 → 餘額不足 → 補充（Gasless 入金）→ 帳本可用 → 憑證 → 呼叫
  const order = ["quote", "balance_low", "topup_submitted", "topup_confirmed", "balance_ready", "credential", "call"];
  const seen = steps(agent).filter((s) => order.includes(s));
  assert.deepEqual(seen, order, j(steps(agent)));

  const hits = gateway.hits;
  const r2 = await agent.call(p, PATH, { body: { prompt: "second" } });
  const r3 = await agent.call(p, PATH, { body: { prompt: "third" } });
  assert.deepEqual([r2.newSession, r3.newSession, r3.session.seq, r3.session.cumulativeAmount], [false, false, 3, PRICE * 3n]);
  assert.equal(gateway.hits, hits, "calls within a session never touch the gateway");
  assert.equal(await env.provider.getTransactionCount(user), txCount, "the agent's wallet sent no transaction at all");

  // 供應商端保存的會話與 Gateway 的帳本
  const s = await stored(r3.session.macaroonIdHash);
  assert.deepEqual([s.status, s.seq, s.used, s.calls, s.payer], ["OPEN", "3", (PRICE * 3n).toString(), 3, user]);
  assert.equal(s.sessionKey, agent.sessions.get(p.address).sessionWallet.address);
  assert.ok(fs.existsSync(path.join(storeDir, `${r3.session.macaroonIdHash}.json`)), "usage and receipts are on disk");
  const acct = await userAccount("user");
  assert.equal(acct.locked, CAP);
  assert.equal(acct.available, USDC(2) - USDC(0.01) - CAP, "top-up minus the relay fee, minus the locked cap");
});

test("失敗的呼叫不計費：5xx 與 4xx 都沒有票根，序號不前進", async () => {
  const id = agent.sessions.get(p.address).macaroonId;
  const before = await stored(id);
  const failed = await agent.call(p, "/v1/images/fail", { body: { prompt: "x" } });
  assert.deepEqual([failed.status, failed.ok, failed.receipt], [500, false, null]);
  const bad = await agent.call(p, PATH, { body: {} });
  assert.deepEqual([bad.status, bad.receipt], [400, null]);
  const after1 = await stored(id);
  assert.deepEqual([after1.seq, after1.used, after1.calls], [before.seq, before.used, before.calls]);

  const ok = await agent.call(p, PATH, { body: { prompt: "fourth" } });
  assert.deepEqual([ok.status, ok.session.seq, ok.session.cumulativeAmount], [200, 4, PRICE * 4n]);
});

test("結算：供應商回報一次用量並保存證據；Gateway 批次上鏈後供應商入帳，未用完的圈存釋放", async () => {
  const s0 = agent.sessions.get(p.address);
  const used = PRICE * 4n;
  const providerBefore = await env.chainBalance("provider");
  const userBefore = await userAccount("user");

  const closed = await provider.close(s0.macaroonId);
  assert.equal(closed.status, "REPORTED", j(closed.lastReportError));
  assert.equal(closed.signedReport.report.actualAmount, used.toString());
  assert.ok(closed.evidence.settlementAttestation, "the gateway's evidence includes its settlement attestation");
  assert.equal(closed.evidence.providerSignature, closed.signedReport.providerSignature);
  // 再關一次：不會重簽（同一張憑證簽兩個金額是可被罰沒的雙簽）
  const again = await provider.close(s0.macaroonId);
  assert.equal(again.signedReport.providerSignature, closed.signedReport.providerSignature);
  assert.equal(await env.prisma.usageReportEvidence.count({ where: { macaroonId: s0.uuid } }), 1);

  let ticket = await env.ticket(s0.uuid);
  assert.deepEqual([ticket.status, ticket.actualAmount], ["SETTLED", used]);
  const mid = await userAccount("user");
  assert.equal(mid.available - userBefore.available, CAP - used, "the unused part of the cap is released when the report is accepted");

  await env.workers.settlement.runOnce();
  await env.sync();
  ticket = await env.ticket(s0.uuid);
  assert.equal(ticket.onChainStatus, "POSTED");
  assert.equal(await env.read.vault.isSettled(s0.macaroonId), true);
  const earned = (await env.chainBalance("provider")) - providerBefore;
  assert.ok(earned > 0n && earned <= used, `provider earned ${earned}`);
  assert.equal(earned, used - ticket.feeAmount);

  // 會話已關閉：代理的下一次呼叫被拒，自動換一張憑證
  const next = await agent.call(p, PATH, { body: { prompt: "new session" } });
  assert.deepEqual([next.status, next.newSession, next.session.seq], [200, true, 1]);
  assert.ok(agent.events.some((e) => e.step === "session_rejected" && e.reason === "session_closed"));
  await env.assertReconciled(assert);
});

test("會話協議：重放、亂序、內容不符、金額不符、他人簽名、沒有 Voucher 都被拒絕且不計費", async () => {
  const s = agent.sessions.get(p.address);
  const before = await stored(s.macaroonId);
  assert.equal(before.seq, "1");
  const other = ethers.Wallet.createRandom();
  const body = JSON.stringify({ prompt: "attack" });

  const cases = [
    ["voucher_replayed", { seq: 1n, cumulative: PRICE }],
    ["voucher_out_of_order", { seq: 3n }],
    ["voucher_request_mismatch", { signedBody: JSON.stringify({ prompt: "something else" }) }],
    ["voucher_amount_mismatch", { cumulative: s.cumulative }],
    ["voucher_amount_mismatch", { cumulative: s.cumulative + s.price - 1n }],
    ["voucher_amount_mismatch", { cumulative: s.cumulative + s.price + 1n }], // 多簽也不收
    ["voucher_amount_mismatch", { cumulative: CAP + 1n }],
    ["voucher_not_signed_by_session_key", { key: other }],
    ["voucher_required", { voucher: null }],
  ];
  for (const [reason, o] of cases) {
    const r = await raw(s, { body, ...o });
    assert.deepEqual([r.status, r.error], [402, reason], `${reason}: ${r.text}`);
    assert.ok(r.headers.get(H.PAYMENT_REQUIRED), "a 402 always carries the payment requirements");
    assert.equal(r.headers.get(H.RECEIPT), null);
  }
  // 偽造的憑證內容
  const forged = { ...s.payment, payload: { ...s.payment.payload, signature: s.payment.payload.gatewayAttestation } };
  assert.equal((await raw(s, { payment: forged })).error, "payment_mismatch");

  const after1 = await stored(s.macaroonId);
  assert.deepEqual([after1.seq, after1.used, after1.calls], [before.seq, before.used, before.calls], "nothing was charged");
  // 合法的呼叫不受影響
  const ok = await agent.call(p, PATH, { body: { prompt: "still fine" } });
  assert.deepEqual([ok.status, ok.session.seq], [200, 2]);
});

test("截取到的憑證不足以使用：會話金鑰必須由付款人授權；改過內容的憑證驗證失敗", async () => {
  // 一張從未出示過的憑證落入他人手中（例如在傳輸途中被截取）
  const issued = await env.issue("user", "provider", CAP);
  assert.equal(issued.res.status, 200, j(issued.res.body));
  const payment = issued.res.body.paymentPayload;
  const id = issued.res.body.macaroonIdHash;
  const thief = ethers.Wallet.createRandom();
  const fake = { payment, macaroonId: id, sessionWallet: thief, seq: 0n, cumulative: 0n, price: PRICE };

  // 沒有會話授權
  let r = await raw(fake, { grant: null });
  assert.deepEqual([r.status, r.error], [402, "session_required"]);
  // 竊取者自己簽的授權
  const selfGrant = await session.signSessionKey(thief, ctx, { macaroonId: id, sessionKey: thief.address, expiresAt: issued.res.body.expiresAt });
  r = await raw(fake, { grant: selfGrant });
  assert.deepEqual([r.status, r.error], [402, "session_not_signed_by_payer"]);
  // 拿別張憑證的合法授權來用
  const real = agent.sessions.get(p.address);
  r = await raw(fake, { grant: real.grant });
  assert.deepEqual([r.status, r.error], [402, "session_wrong_credential"]);
  assert.equal((await stored(id)).seq, "0", "the stolen credential was never charged");

  // 改過內容的憑證（提高上限、換收款人）
  const tampered = (patch) => ({ ...payment, accepted: { ...payment.accepted, ...patch.accepted }, payload: { ...payment.payload, authorization: { ...payment.payload.authorization, ...patch.auth } } });
  const raised = tampered({ auth: { macaroonId: ethers.id("x1"), maxCap: "999000000" }, accepted: { amount: "999000000" } });
  r = await raw({ ...fake, payment: raised }, { grant: null });
  assert.deepEqual([r.status, r.error], [402, "invalid_user_signature"]);
  const redirected = tampered({ auth: { macaroonId: ethers.id("x2"), provider: env.address("provider2") }, accepted: { payTo: env.address("provider2") } });
  r = await raw({ ...fake, payment: redirected }, { grant: null });
  assert.deepEqual([r.status, r.error], [402, "wrong_recipient"]);
  // 不是 Vault 認可的附署者簽的
  const selfAttested = {
    ...payment,
    payload: {
      ...payment.payload,
      authorization: { ...payment.payload.authorization, macaroonId: ethers.id("x3") },
    },
  };
  const auth = t.normalizeLockAuth(selfAttested.payload.authorization);
  selfAttested.payload.signature = await env.rawWallet("user").signTypedData(t.domain(ctx.chainId, ctx.vault), t.LOCK_AUTHORIZATION_TYPES, auth);
  selfAttested.payload.gatewayAttestation = await thief.signTypedData(t.domain(ctx.chainId, ctx.vault), t.LOCK_AUTHORIZATION_TYPES, auth);
  r = await raw({ ...fake, payment: selfAttested }, { grant: null });
  assert.deepEqual([r.status, r.error], [402, "invalid_attestation"], "attestation validity is read from the Vault on-chain");
});

test("E2EE：經過轉送代理時，代理記到的只有密文；回應解開後與明文呼叫相同", async () => {
  const SECRET = "confidential prompt: project aurora launch plan";
  // 對照組：未加密時，中間的轉送者看得到全部內容
  proxy.log.length = 0;
  const plain = await agent.call(p, PATH, { body: { prompt: SECRET }, via: proxy.url });
  assert.equal(plain.status, 200);
  assert.ok(proxy.log[0].requestBody.includes(SECRET));
  assert.ok(proxy.log[0].responseBody.includes(plain.data.image.data));

  proxy.log.length = 0;
  const enc = await agent.call(p, PATH, { body: { prompt: SECRET }, via: proxy.url, e2ee: true });
  assert.equal(enc.status, 200, j(enc.data));
  assert.equal(enc.data.prompt, SECRET, "the agent decrypts the response");
  assert.equal(enc.data.image.sha256, renderImage(SECRET).sha256);
  assert.ok(enc.receipt);
  assert.equal(proxy.log.length, 1);
  const seen = proxy.log[0];
  assert.ok(String(seen.requestHeaders["content-type"]).startsWith(t.E2EE_CONTENT_TYPE));
  for (const needle of [SECRET, "aurora", enc.data.image.data, enc.data.image.sha256]) {
    assert.ok(!seen.requestBody.includes(needle) && !seen.responseBody.includes(needle), "plaintext must not appear on the wire");
  }
  assert.deepEqual(Object.keys(JSON.parse(seen.requestBody)).sort(), ["ct", "epk", "iv", "tag", "v"]);
  // 限制：後設資料仍然可見（端點、付款人、收款人、大小）
  assert.equal(seen.path, PATH);
  assert.equal(t.decodeHeader(seen.requestHeaders[H.PAYMENT_SIGNATURE.toLowerCase()]).payload.authorization.user, env.address("user"));
});

test("E2EE：密文被改動、或被搬到另一個序號時，供應商拒絕且不計費；回應被改動時代理發現票根不符", async () => {
  const s = agent.sessions.get(p.address);
  const before = await stored(s.macaroonId);
  const seq = s.seq + 1n;
  const context = { macaroonId: s.macaroonId, seq: seq.toString(), method: "POST", path: PATH };
  const plaintext = JSON.stringify({ prompt: "sealed" });

  // 密文被改動（Voucher 本身合法，簽的就是改動後的內容）：GCM 驗證失敗
  const sealed = e2ee.sealRequest(p.pubKey, plaintext, context).envelope;
  const ct = Buffer.from(sealed.ct, "base64");
  ct[0] ^= 1;
  let r = await raw(s, { body: JSON.stringify({ ...sealed, ct: ct.toString("base64") }), contentType: t.E2EE_CONTENT_TYPE });
  assert.deepEqual([r.status, r.error], [400, "e2ee_decrypt_failed"]);
  // 為另一個序號加密的內容被拿來重放
  const elsewhere = e2ee.sealRequest(p.pubKey, plaintext, { ...context, seq: (seq + 7n).toString() }).envelope;
  r = await raw(s, { body: JSON.stringify(elsewhere), contentType: t.E2EE_CONTENT_TYPE });
  assert.deepEqual([r.status, r.error], [400, "e2ee_decrypt_failed"]);
  // 以別的公鑰加密（例如中間人把公鑰換成自己的）
  const wrongKey = e2ee.sealRequest(e2ee.generateKeyPair().publicKey, plaintext, context).envelope;
  r = await raw(s, { body: JSON.stringify(wrongKey), contentType: t.E2EE_CONTENT_TYPE });
  assert.deepEqual([r.status, r.error], [400, "e2ee_decrypt_failed"]);
  const mid = await stored(s.macaroonId);
  assert.deepEqual([mid.seq, mid.used], [before.seq, before.used], "nothing was charged");

  // 轉送者改動請求：Voucher 綁定線上傳送的內容，供應商拒絕
  proxy.state.tamperRequest = true;
  try {
    r = await fetch(proxy.url + PATH, {
      method: "POST",
      headers: {
        "content-type": t.E2EE_CONTENT_TYPE,
        [H.PAYMENT_SIGNATURE]: t.encodeHeader(s.payment),
        [H.SESSION]: t.encodeHeader(s.grant),
        [H.VOUCHER]: t.encodeHeader(
          await session.signVoucher(s.sessionWallet, ctx, {
            macaroonId: s.macaroonId,
            seq,
            cumulativeAmount: s.cumulative + s.price,
            requestHash: session.requestHash("POST", PATH, JSON.stringify(sealed)),
          })
        ),
      },
      body: JSON.stringify(sealed),
    });
    assert.equal(r.status, 402);
    assert.equal((await r.json()).error, "voucher_request_mismatch");
  } finally {
    proxy.state.tamperRequest = false;
  }

  // 轉送者改動回應：代理核對票根時發現，停用這個會話
  proxy.state.tamperResponse = true;
  try {
    await assert.rejects(agent.call(p, PATH, { body: { prompt: "tamper my answer" }, via: proxy.url, e2ee: true }), (e) => e.code === "INVALID_RECEIPT" && e.detail.reason === "receipt_response_mismatch");
  } finally {
    proxy.state.tamperResponse = false;
  }
  assert.equal(agent.sessions.get(p.address).broken, "receipt_response_mismatch");
  const next = await agent.call(p, PATH, { body: { prompt: "fresh start" }, e2ee: true });
  assert.deepEqual([next.status, next.newSession], [200, true], "a broken session is not reused");

  // 沒有在鏈上登記公鑰的供應商：代理拒絕加密呼叫，不會退回明文
  await assert.rejects(agent.call({ ...p, pubKey: null }, PATH, { body: { prompt: "x" }, e2ee: true }), (e) => e.code === "NO_ENCRYPTION_KEY");
});

test("另一個代理以 ETH 自動補充餘額（Zap：一筆交易換幣並入金）", async () => {
  const user2 = env.address("user2");
  // 0.001 ETH = 2 USDC；政策要求至少換到 1.9 USDC（報價不能把這個下限壓低）
  const zapAgent = mkAgent("user2", { topUp: { mode: "zap-deposit", ethAmount: ethers.parseEther("0.001"), minUsdcOut: USDC(1.9) } });
  const txCount = await env.provider.getTransactionCount(user2);
  assert.equal((await userAccount("user2")).available, 0n);
  const r = await zapAgent.call(p, PATH, { body: { prompt: "paid with ETH" } });
  assert.equal(r.status, 200, j(r.data));
  assert.ok(zapAgent.events.some((e) => e.step === "topup_confirmed" && e.kind === "zap-deposit"));
  assert.equal(await env.provider.getTransactionCount(user2), txCount + 1, "exactly one transaction: the zap");
  const acct = await userAccount("user2");
  assert.deepEqual([acct.locked, acct.available], [CAP, USDC(2) - CAP]);

  // 預算政策：價格高於上限時代理拒絕付款，不會取得憑證
  const frugal = mkAgent("user2", { maxPricePerCall: PRICE - 1n });
  await assert.rejects(frugal.call(p, PATH, { body: { prompt: "too expensive" } }), (e) => e.code === "PRICE_ABOVE_POLICY");
  assert.equal((await userAccount("user2")).locked, CAP);
});

test("惡意的 Gateway 或轉送者：代理不簽、不送由對方決定內容的授權與交易，也不會被多收費", async () => {
  // 一個帳本沒有餘額、錢包有 USDC 的帳戶：第一次呼叫會走到補充餘額
  const victim = env.address("provider2");
  await env.send(env.contracts(env.wallets.owner).usdc.mint(victim, USDC(50)));
  const attacker = ethers.Wallet.createRandom().address;
  const posts = [];
  const rewrite = (match, mutate) => async (url, init, res) => {
    if ((init.method || "GET") === "POST" && url.includes("/gasless/")) posts.push(url);
    if (!match(url) || res.status >= 400) return res;
    const body = await res.json();
    mutate(body);
    return new Response(JSON.stringify(body), { status: res.status, headers: { "content-type": "application/json" } });
  };
  const gasless = { topUp: { mode: "gasless-deposit", amount: USDC(2) } };
  const attempt = (tamper, policy = gasless) => mkAgent("provider2", policy, { tamper }).call(p, PATH, { body: { prompt: "x" } });
  const code = (c) => (e) => e.code === c;

  // Gateway 把收款的 Router 換成自己的位址：授權的收款人由代理依設定決定，不一致就停止
  await assert.rejects(attempt(rewrite((u) => u.endsWith("/gasless/config"), (b) => (b.deposit.router = attacker))), code("GATEWAY_DEPLOYMENT_MISMATCH"));
  // 換掉簽名用的 domain、型別、nonce 標籤：代理根本不使用這些欄位，照常完成且簽的是正確的內容（稍後驗證入帳）
  // 把最低金額或手續費抬高，誘使代理簽出大額授權：超過政策上限即拒絕
  await assert.rejects(attempt(rewrite((u) => u.endsWith("/gasless/config"), (b) => (b.deposit.minAmount = USDC(40).toString()))), code("TOPUP_ABOVE_POLICY"));
  await assert.rejects(attempt(rewrite((u) => u.endsWith("/gasless/config"), (b) => (b.deposit.minFee = USDC(5).toString()))), code("TOPUP_ABOVE_POLICY"));
  // 自稱是另一個部署
  await assert.rejects(attempt(rewrite((u) => u.endsWith("/meta"), (b) => (b.deployment.contracts.vault = attacker))), code("GATEWAY_DEPLOYMENT_MISMATCH"));
  assert.deepEqual(posts, [], "no authorization was ever submitted");
  assert.equal(await env.read.usdc.balanceOf(victim), USDC(50), "the wallet is untouched");
  assert.throws(() => new Agent({ wallet: env.wallets.provider2, gatewayUrl: env.baseUrl }), code("BAD_CONFIG"), "contract addresses must come from the agent's own configuration");

  // Zap：報價把最低產出壓到 1（好讓交易被壓到極差的價格成交）、或給一條不到 USDC 的路徑
  const zap = { topUp: { mode: "zap-deposit", ethAmount: ethers.parseEther("0.001"), minUsdcOut: USDC(1.9) } };
  const ethBefore = await env.provider.getBalance(victim);
  await assert.rejects(attempt(rewrite((u) => u.includes("/zap/quote"), (b) => (b.minUsdcOut = "1")), zap), code("TOPUP_ABOVE_POLICY"));
  await assert.rejects(
    attempt(rewrite((u) => u.includes("/zap/quote"), (b) => (b.route.path = ethers.solidityPacked(["address", "uint24", "address"], [xc.routers.deposit.weth, 500, xc.routers.deposit.testToken]))), zap),
    code("BAD_QUOTE")
  );
  assert.equal(await env.provider.getBalance(victim), ethBefore, "no transaction was sent");
  // 報價中的 router 與 value 被換掉：代理不使用它們，交易仍送往設定的 Router、金額是政策指定的 ETH
  const ok = await attempt(rewrite((u) => u.includes("/zap/quote"), (b) => Object.assign(b, { router: attacker, value: ethers.parseEther("5").toString() })), zap);
  assert.equal(ok.status, 200);
  assert.equal(await env.provider.getBalance(attacker), 0n);
  assert.ok(ethBefore - (await env.provider.getBalance(victim)) < ethers.parseEther("0.003"), "only the policy amount (0.001 ETH, plus gas) left the wallet, not the 5 ETH in the tampered quote");
  assert.equal((await userAccount("provider2")).locked, CAP);

  // 轉送者把 402 的價格改高（仍在政策上限內）：代理依改過的價格簽了 Voucher，誠實的供應商拒絕，不會多收
  const inflate = async (url, _init, res) => {
    if (res.status !== 402) return res;
    const body = await res.json();
    body.accepts[0].extra.pricePerCall = (PRICE * 2n).toString();
    return new Response(JSON.stringify(body), { status: 402, headers: { "content-type": "application/json", [H.PAYMENT_REQUIRED]: t.encodeHeader(body) } });
  };
  const fooled = mkAgent("provider2", { ...zap, maxPricePerCall: PRICE * 4n }, { tamper: inflate });
  await assert.rejects(fooled.call(p, PATH, { body: { prompt: "overpriced" } }), (e) => e.code === "PAYMENT_REJECTED" && e.detail.reason === "voucher_amount_mismatch");
  const opened = fooled.events.find((e) => e.step === "credential");
  assert.equal((await stored(t.macaroonIdToBytes32(opened.macaroonId))).used, "0", "nothing was charged at the inflated price");
  // 反覆回 402 也不會一直開新會話
  const churn = mkAgent("provider2", { ...zap, maxPricePerCall: PRICE * 4n, maxSessionsPerMinute: 2 }, { tamper: inflate });
  await assert.rejects(churn.call(p, PATH, { body: { prompt: "1" } }), code("PAYMENT_REJECTED"));
  await assert.rejects(churn.call(p, PATH, { body: { prompt: "2" } }), code("PAYMENT_REJECTED"));
  await assert.rejects(churn.call(p, PATH, { body: { prompt: "3" } }), code("SESSION_RATE_LIMIT"));
});

test("Gateway 停機：供應商照常服務並把證據留在本地，寬限期後自行送鏈結算；Gateway 恢復後帳本對齊", async () => {
  // 先把其他開著的會話回報掉（Gateway 還在的時候），並讓 Gateway 把它們送上鏈
  const s = agent.sessions.get(p.address);
  for (const rec of await provider.store.list()) {
    if (rec.status === "OPEN" && rec.macaroonId !== s.macaroonId) await provider.close(rec.macaroonId);
  }
  await env.workers.settlement.runOnce();
  await env.sync();

  gateway.down = true;
  const hits = gateway.hits;
  const r = await agent.call(p, PATH, { body: { prompt: "gateway is down" } });
  assert.deepEqual([r.status, r.newSession], [200, false]);
  assert.equal(gateway.hits, hits, "the call did not involve the gateway");
  const used = r.session.cumulativeAmount;

  const closed = await provider.close(s.macaroonId);
  assert.equal(closed.status, "SELF_SETTLE");
  assert.match(closed.lastReportError, /unreachable/);
  assert.equal(closed.evidence.settlementAttestation, null);
  assert.equal(closed.evidence.report.actualAmount, used.toString());
  const tick = await provider.reporter.tick();
  assert.equal(tick.reported, 0, "still unreachable");
  const sig = (await stored(s.macaroonId)).signedReport.providerSignature;
  assert.equal(sig, closed.signedReport.providerSignature, "retries resend the same signed report");

  // 寬限期內沒有 Gateway 的結算附署，不能自行送鏈
  const gas = new ethers.Wallet(env.keys[env.ROLE.provider], env.provider);
  const early = await provider.settleOnChain(gas, { dryRun: true });
  assert.equal(early.posted, 0);
  assert.match(early.items.find((i) => i.macaroonId.toLowerCase() === s.macaroonId).reason, /needs Gateway settlement attestation/);

  const providerBefore = await env.chainBalance("provider");
  await env.warp(s.expiresAt - env.clock.nowSec() + env.chain.getParams().settlementGrace + 60);
  const settled = await provider.settleOnChain(gas);
  assert.deepEqual([settled.posted, settled.applied, settled.rejected.length], [1, 1, 0], j(settled));
  assert.equal(await env.read.vault.isSettled(s.macaroonId), true);
  assert.ok((await env.chainBalance("provider")) > providerBefore);
  assert.equal((await stored(s.macaroonId)).status, "SETTLED_ONCHAIN");
  assert.deepEqual(await provider.pendingEvidence(), []);

  // Gateway 恢復：Indexer 依鏈上事件對齊帳本；其餘過期未用的憑證由到期流程釋放
  gateway.down = false;
  await env.sync();
  const ticket = await env.ticket(s.uuid);
  assert.deepEqual([ticket.onChainStatus, ticket.actualAmount], ["POSTED", used], j({ status: ticket.status, settleSource: ticket.settleSource }));
  await env.workers.expiry.runOnce();
  await env.workers.settlement.runOnce();
  await env.sync();
  for (const name of ["user", "user2", "provider2"]) assert.equal((await userAccount(name)).locked, 0n, `${name} has nothing left locked`);
  await env.assertReconciled(assert);
});

test("Gateway 接受回報後停機、沒有把結算送上鏈：供應商的巡檢在自行結算時段開始後自動送鏈；Gateway 恢復後帳本對齊且不重送", async () => {
  await env.sync();
  const r = await agent.call(p, PATH, { body: { prompt: "reported, then the gateway goes away" } });
  assert.equal(r.status, 200);
  const s = agent.sessions.get(p.address);
  const used = r.session.cumulativeAmount;

  // Gateway 還在：回報被接受、排入下一輪批次結算，供應商拿到含結算附署的證據
  const closed = await provider.close(s.macaroonId);
  assert.equal(closed.status, "REPORTED");
  assert.ok(closed.evidence.settlementAttestation);
  assert.equal((await env.ticket(s.uuid)).onChainStatus, "QUEUED");

  // 供應商的另一個行程（共用同一個 store）開啟自動自行結算
  const gas = new ethers.Wallet(env.keys[env.ROLE.provider], env.provider);
  const auto = createProvider({
    wallet: new ethers.Wallet(env.keys[env.ROLE.provider]),
    chainId: ctx.chainId,
    vault: ctx.vault,
    usdc: env.manifest.contracts.usdc,
    rpc: env.provider,
    gatewayUrl: env.baseUrl,
    price: PRICE,
    store: new FileStore(storeDir),
    now: () => env.clock.nowSec(),
    fetch: (url, init) => (gateway.down ? Promise.reject(new Error("connect ECONNREFUSED")) : fetch(url, init)),
    autoSettle: { wallet: gas },
  });

  // 寬限期內：留給 Gateway 的批次結算，供應商不送（先前已上鏈的憑證此時只會被標為已結算）
  const first = await auto.reporter.tick();
  assert.equal(first.autoSettle.posted, 0, j(first));
  assert.equal(await env.read.vault.isSettled(s.macaroonId), false);

  // Gateway 停機，批次結算一直沒有執行；時間過了結算寬限期
  gateway.down = true;
  const { settlementGrace } = env.chain.getParams();
  await env.warp(s.expiresAt - env.clock.nowSec() + settlementGrace + 30);
  const early = await auto.reporter.tick();
  assert.equal(early.autoSettle.posted, 0, "waits delaySeconds after the grace period");

  const providerBefore = await env.chainBalance("provider");
  await env.warp(60);
  const done = await auto.reporter.tick();
  assert.deepEqual([done.autoSettle.posted, done.autoSettle.applied, done.autoSettle.lapsed], [1, 1, 0], j(done));
  assert.equal(await env.read.vault.isSettled(s.macaroonId), true);
  assert.ok((await env.chainBalance("provider")) > providerBefore);
  const rec = await stored(s.macaroonId);
  assert.deepEqual([rec.status, rec.settleTx], ["SETTLED_ONCHAIN", done.autoSettle.tx]);

  // 再巡一輪不會重送
  const again = await auto.reporter.tick();
  assert.deepEqual([again.autoSettle.posted, again.autoSettle.alreadySettled], [0, 0]);

  // Gateway 恢復：Indexer 依鏈上事件把憑證標為已上鏈；批次結算沒有東西可送
  gateway.down = false;
  await env.sync();
  const ticket = await env.ticket(s.uuid);
  assert.deepEqual([ticket.onChainStatus, ticket.actualAmount], ["POSTED", used]);
  const run = await env.workers.settlement.runOnce();
  assert.equal(run.sent, 0);
  await env.sync();
  await env.assertReconciled(assert);
});
