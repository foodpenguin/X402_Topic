// test/unit/sdk.test.js
// sdk/common：供應商與代理端共用的參考實作（規格 v3 §4、§15、§16）。單元測試：不需要資料庫、Redis 或鏈。
//
//   - 型別與 Gateway（src/core/eip712.js）完全一致；同一張憑證在兩邊的驗證結果相同
//   - 會話協議：Voucher 的重放、亂序、竄改、超額都被拒絕；票根綁定回應內容
//   - E2EE：內容只有持有私鑰的一方能解開；密文不能被搬到另一張憑證、序號或端點

"use strict";

process.env.X402_ENV_FILE = "none";
process.env.DATABASE_URL = process.env.DATABASE_URL || "postgresql://unused/unit";
process.env.REDIS_URL = process.env.REDIS_URL || "redis://unused";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const eip712 = require("../../src/core/eip712");
const core = require("../../src/core/credential");
const t = require("../../sdk/common/types");
const credential = require("../../sdk/common/credential");
const session = require("../../sdk/common/session");
const e2ee = require("../../sdk/common/e2ee");

const CHAIN_ID = 84532;
const VAULT = ethers.getAddress("0x" + "0".repeat(38) + "a1");
const USDC = ethers.getAddress("0x" + "0".repeat(38) + "d4");
const ctx = { chainId: CHAIN_ID, vault: VAULT };
const user = ethers.Wallet.createRandom();
const provider = ethers.Wallet.createRandom();
const gateway = ethers.Wallet.createRandom();
const NOW = 1_800_000_000;
const MID = ethers.id("ticket-1");

async function makePayload(overrides = {}) {
  const auth = { user: user.address, provider: provider.address, macaroonId: MID, maxCap: "500000", chainId: String(CHAIN_ID), expiresAt: String(NOW + 600), nonce: "1", ...overrides };
  const dom = eip712.domain(CHAIN_ID, VAULT);
  const norm = eip712.normalizeLockAuth(auth);
  return core.buildPaymentPayload({
    authorization: auth,
    userSignature: await user.signTypedData(dom, eip712.LOCK_AUTHORIZATION_TYPES, norm),
    gatewayAttestation: await gateway.signTypedData(dom, eip712.LOCK_AUTHORIZATION_TYPES, norm),
    chainId: CHAIN_ID,
    vault: VAULT,
    usdc: USDC,
  });
}

test("sdk 不引用 Gateway 的程式：sdk/ 與 examples/ 內沒有對 src/ 的 require", () => {
  const root = path.resolve(__dirname, "..", "..");
  const files = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) walk(path.join(dir, e.name));
      else if (e.name.endsWith(".js")) files.push(path.join(dir, e.name));
    }
  };
  walk(path.join(root, "sdk"));
  walk(path.join(root, "examples"));
  assert.ok(files.length >= 8);
  for (const f of files) {
    const src = fs.readFileSync(f, "utf8");
    assert.ok(!/require\(\s*["'][^"']*\/src\//.test(src), `${path.relative(root, f)} must not depend on src/`);
    assert.ok(!/require\(\s*["']dotenv["']\)/.test(src), `${path.relative(root, f)} must not load .env`);
  }
});

test("型別、domain 與 macaroonId 的映射和 Gateway 完全一致", () => {
  assert.deepEqual(t.LOCK_AUTHORIZATION_TYPES, eip712.LOCK_AUTHORIZATION_TYPES);
  assert.deepEqual(t.USAGE_REPORT_TYPES, eip712.USAGE_REPORT_TYPES);
  assert.deepEqual(t.domain(CHAIN_ID, VAULT), eip712.domain(CHAIN_ID, VAULT));
  const uuid = "3F2504E0-4F89-41D3-9A0C-0305E82C3301";
  assert.equal(t.macaroonIdToBytes32(uuid), eip712.macaroonIdToBytes32(uuid));
  assert.equal(t.SCHEME, core.SCHEME);
  // 會話協議的型別與鏈上會驗證的型別不重名（簽名不能互相冒用）
  const onChain = ["LockAuthorization", "UsageReport", "SettlementAttestation", "WithdrawProof", "WithdrawRequest", "AuthQuery"];
  for (const name of [...Object.keys(t.SESSION_KEY_TYPES), ...Object.keys(t.VOUCHER_TYPES), ...Object.keys(t.RECEIPT_TYPES)]) {
    assert.ok(!onChain.includes(name));
  }
});

test("憑證驗證：與 Gateway 的實作對同一張憑證給出相同的結果", async () => {
  const payment = await makePayload();
  const expect = { provider: provider.address, chainId: CHAIN_ID, vault: VAULT, asset: USDC, attestationSigners: [gateway.address], now: NOW, minCap: 100000n };
  const a = credential.verifyPaymentPayload(payment, expect);
  const b = core.verifyPaymentPayload(payment, expect);
  assert.equal(a.ok, true, a.reason);
  assert.deepEqual([a.payer, a.macaroonId, a.maxCap, a.expiresAt, a.attester], [b.payer, b.macaroonId, b.maxCap, b.expiresAt, b.attester]);

  const cases = [
    [{ ...expect, provider: user.address }, payment],
    [{ ...expect, now: NOW + 600 }, payment],
    [{ ...expect, minCap: 500001n }, payment],
    [{ ...expect, attestationSigners: [user.address] }, payment],
    [{ ...expect, chainId: 1 }, payment],
    // accepted.amount 超過圈存上限（D23：accepted.amount 是選中的條件，例如單次價格，必須 ≤ maxCap）
    [expect, { ...payment, accepted: { ...payment.accepted, amount: "999999999" } }],
    [expect, { ...payment, accepted: { ...payment.accepted, scheme: "exact" } }],
    [expect, { ...payment, payload: { ...payment.payload, authorization: { ...payment.payload.authorization, maxCap: "999999" } } }],
    [expect, { ...payment, accepted: { ...payment.accepted, extra: { vault: USDC } } }],
  ];
  for (const [e, p] of cases) {
    const x = credential.verifyPaymentPayload(p, e);
    const y = core.verifyPaymentPayload(p, e);
    assert.equal(x.ok, false);
    assert.equal(x.reason, y.reason);
  }
  // 沒有提供附署者清單時不在這裡判斷（由 checkOnChain 讀鏈確認），但仍回報還原出的附署者
  const noList = credential.verifyPaymentPayload(payment, { ...expect, attestationSigners: undefined });
  assert.deepEqual([noList.ok, noList.attester], [true, gateway.address]);
});

test("用量回報與證據包：格式與 Gateway 的證據包相同，可轉成鏈上的結算項目", async () => {
  const payment = await makePayload();
  const signed = await credential.signUsageReport(provider, ctx, { macaroonId: MID, actualAmount: 120000n, reportedAt: NOW });
  assert.equal(eip712.recoverUsageReportSigner(signed.report, signed.providerSignature, { chainId: CHAIN_ID, vault: VAULT }), provider.address);
  const ev = credential.buildEvidence(payment, ctx, signed);
  assert.equal(ev.version, "x402-evidence-v3");
  assert.equal(ev.settlementAttestation, null);
  const item = credential.toSettlementItem(ev);
  const ref = eip712.toSettlementItem(ev);
  assert.deepEqual(
    [item.auth.user, item.auth.maxCap, item.report.actualAmount, item.userSig.toLowerCase(), item.providerSig.toLowerCase(), item.settlementAttestation],
    [ref.auth.user, ref.auth.maxCap, ref.report.actualAmount, ref.userSig, ref.providerSig, ref.settlementAttestation]
  );
});

test("標頭編碼：base64 JSON 往返；格式錯誤時回傳 null", () => {
  const obj = { a: 1, big: 10n ** 20n, nested: { s: "中文" } };
  assert.deepEqual(t.decodeHeader(t.encodeHeader(obj)), { a: 1, big: "100000000000000000000", nested: { s: "中文" } });
  for (const bad of [undefined, "", "%%%", Buffer.from("42").toString("base64"), "x".repeat(20000)]) assert.equal(t.decodeHeader(bad), null);
});

test("會話協議：授權、Voucher 與票根的正常流程", async () => {
  const key = ethers.Wallet.createRandom();
  const grant = await session.signSessionKey(user, ctx, { macaroonId: MID, sessionKey: key.address, expiresAt: NOW + 600 });
  const g = session.verifySessionKey(ctx, grant, { payer: user.address, macaroonId: MID, now: NOW });
  assert.deepEqual(g, { ok: true, sessionKey: key.address, expiresAt: NOW + 600, signer: user.address }); // signer：授權的簽名者（支出委託後與 payer 分開）
  // expect.signer 優先於 expect.payer；兩者都沒有時拒絕，不放行
  assert.equal(session.verifySessionKey(ctx, grant, { signer: user.address, macaroonId: MID, now: NOW }).ok, true);
  assert.equal(session.verifySessionKey(ctx, grant, { signer: key.address, payer: user.address, macaroonId: MID, now: NOW }).reason, "session_not_signed_by_payer");
  assert.equal(session.verifySessionKey(ctx, grant, { macaroonId: MID, now: NOW }).reason, "signer_required");

  const body = Buffer.from(JSON.stringify({ prompt: "a" }));
  const rh = session.requestHash("post", "/v1/images/generate?x=1", body);
  assert.equal(rh, session.requestHash("POST", "/v1/images/generate?x=1", body.toString("utf8")));
  const v1 = await session.signVoucher(key, ctx, { macaroonId: MID, seq: 1, cumulativeAmount: 50000n, requestHash: rh });
  const base = { macaroonId: MID, sessionKey: key.address, lastSeq: 0n, lastCumulative: 0n, price: 50000n, maxCap: 500000n, requestHash: rh };
  assert.deepEqual(session.verifyVoucher(ctx, v1, base), { ok: true, seq: 1n, cumulativeAmount: 50000n });

  const out = Buffer.from("response");
  const receipt = await session.signReceipt(provider, ctx, { macaroonId: MID, seq: 1, cumulativeAmount: 50000n, responseHash: session.responseHash(200, out) });
  const expect = { provider: provider.address, macaroonId: MID, seq: 1n, cumulativeAmount: 50000n, responseHash: session.responseHash(200, out) };
  assert.deepEqual(session.verifyReceipt(ctx, receipt, expect), { ok: true });
});

test("會話協議：不是付款人簽的授權、過期、指向別張憑證都被拒絕", async () => {
  const key = ethers.Wallet.createRandom();
  const reason = (env, expect) => session.verifySessionKey(ctx, env, { payer: user.address, macaroonId: MID, now: NOW, ...expect }).reason;
  const byThief = await session.signSessionKey(key, ctx, { macaroonId: MID, sessionKey: key.address, expiresAt: NOW + 600 });
  assert.equal(reason(byThief), "session_not_signed_by_payer");
  const good = await session.signSessionKey(user, ctx, { macaroonId: MID, sessionKey: key.address, expiresAt: NOW + 600 });
  assert.equal(reason(good, { now: NOW + 600 }), "session_expired");
  assert.equal(reason(good, { macaroonId: ethers.id("other") }), "session_wrong_credential");
  // 改掉授權的金鑰：簽名還原出的就不是付款人
  assert.equal(reason({ ...good, grant: { ...good.grant, sessionKey: user.address } }), "session_not_signed_by_payer");
  // 另一個部署（不同 Vault）的授權不能拿來用
  assert.equal(session.verifySessionKey({ chainId: CHAIN_ID, vault: USDC }, good, { payer: user.address, macaroonId: MID, now: NOW }).reason, "session_not_signed_by_payer");
  assert.match(reason(null), /malformed_session/);
});

test("會話協議：Voucher 的重放、亂序、內容不符、金額不符、超過上限、他人簽名都被拒絕", async () => {
  const key = ethers.Wallet.createRandom();
  const other = ethers.Wallet.createRandom();
  const rh = session.requestHash("POST", "/x", "body");
  const state = { macaroonId: MID, sessionKey: key.address, lastSeq: 3n, lastCumulative: 150000n, price: 50000n, maxCap: 500000n, requestHash: rh };
  const sign = (o, w = key) => session.signVoucher(w, ctx, { macaroonId: MID, seq: 4, cumulativeAmount: 200000n, requestHash: rh, ...o });
  const reason = async (o, w, st = state) => session.verifyVoucher(ctx, await sign(o, w), st).reason;

  assert.equal((await session.verifyVoucher(ctx, await sign({}), state)).ok, true);
  assert.equal(await reason({ seq: 3 }), "voucher_replayed");
  assert.equal(await reason({ seq: 1 }), "voucher_replayed");
  assert.equal(await reason({ seq: 5 }), "voucher_out_of_order");
  assert.equal(await reason({ requestHash: session.requestHash("POST", "/x", "other body") }), "voucher_request_mismatch");
  assert.equal(await reason({ requestHash: session.requestHash("POST", "/y", "body") }), "voucher_request_mismatch");
  assert.equal(await reason({ cumulativeAmount: 199999n }), "voucher_amount_mismatch");
  assert.equal(await reason({ cumulativeAmount: 150000n }), "voucher_amount_mismatch");
  // 多簽也不接受：402 的價格沒有簽名，被轉送者改高時使用者會簽出較高的金額，供應商不照收
  assert.equal(await reason({ cumulativeAmount: 200001n }), "voucher_amount_mismatch");
  assert.equal(await reason({ cumulativeAmount: 260000n }), "voucher_amount_mismatch");
  // 剩餘額度不足以再付一次
  const nearCap = { ...state, lastSeq: 3n, lastCumulative: 480000n };
  assert.equal(session.verifyVoucher(ctx, await sign({ cumulativeAmount: 530000n }), nearCap).reason, "voucher_exceeds_cap");
  assert.equal(await reason({}, other), "voucher_not_signed_by_session_key");
  assert.equal(await reason({ macaroonId: ethers.id("other") }), "voucher_wrong_credential");
  // 簽名後改動金額：簽名還原出的不再是會話金鑰
  const signed = await sign({});
  const lowered = { ...signed, voucher: { ...signed.voucher, cumulativeAmount: "200001" } };
  assert.equal(session.verifyVoucher(ctx, lowered, state).reason, "voucher_not_signed_by_session_key");
});

test("會話協議：票根綁定回應內容、序號與累計金額", async () => {
  const out = Buffer.from("response body");
  const sign = (o, w = provider) => session.signReceipt(w, ctx, { macaroonId: MID, seq: 2, cumulativeAmount: 100000n, responseHash: session.responseHash(200, out), ...o });
  const expect = { provider: provider.address, macaroonId: MID, seq: 2n, cumulativeAmount: 100000n, responseHash: session.responseHash(200, out) };
  assert.equal(session.verifyReceipt(ctx, await sign({}), expect).ok, true);
  assert.equal(session.verifyReceipt(ctx, await sign({}), { ...expect, responseHash: session.responseHash(200, Buffer.from("tampered")) }).reason, "receipt_response_mismatch");
  assert.equal(session.verifyReceipt(ctx, await sign({}), { ...expect, responseHash: session.responseHash(201, out) }).reason, "receipt_response_mismatch");
  assert.equal(session.verifyReceipt(ctx, await sign({ cumulativeAmount: 150000n }), expect).reason, "receipt_mismatch");
  assert.equal(session.verifyReceipt(ctx, await sign({ seq: 3 }), expect).reason, "receipt_mismatch");
  assert.equal(session.verifyReceipt(ctx, await sign({}, user), expect).reason, "receipt_not_signed_by_provider");
  assert.match(session.verifyReceipt(ctx, null, expect).reason, /malformed_receipt/);
});

test("E2EE：只有持有私鑰的一方能解開；回應以同一次請求衍生的金鑰加密", () => {
  const keys = e2ee.generateKeyPair();
  assert.match(keys.publicKey, /^0x[0-9a-f]{64}$/);
  assert.equal(e2ee.publicKeyOf(keys.privateKey), keys.publicKey);
  const context = { macaroonId: MID, seq: "1", method: "POST", path: "/v1/images/generate" };
  const secret = JSON.stringify({ prompt: "機密的提示詞 top secret" });

  const sealed = e2ee.sealRequest(keys.publicKey, secret, context);
  const wire = JSON.stringify(sealed.envelope);
  assert.ok(!wire.includes("top secret") && !Buffer.from(sealed.envelope.ct, "base64").toString("utf8").includes("top secret"));
  const opened = e2ee.openRequest(keys.privateKey, JSON.parse(wire), context);
  assert.equal(opened.plaintext.toString("utf8"), secret);
  assert.deepEqual(opened.responseKey, sealed.responseKey);

  const reply = e2ee.sealResponse(opened.responseKey, "generated image", context, 200);
  assert.equal(e2ee.openResponse(sealed.responseKey, JSON.parse(JSON.stringify(reply)), context, 200).toString("utf8"), "generated image");
  // 每次加密使用新的臨時金鑰與 IV：同樣的內容得到不同的密文
  assert.notEqual(e2ee.sealRequest(keys.publicKey, secret, context).envelope.ct, sealed.envelope.ct);
});

test("E2EE：竄改、換脈絡（憑證、序號、路徑、方法）、錯誤的金鑰都無法解開", () => {
  const keys = e2ee.generateKeyPair();
  const other = e2ee.generateKeyPair();
  const context = { macaroonId: MID, seq: "1", method: "POST", path: "/v1/images/generate" };
  const sealed = e2ee.sealRequest(keys.publicKey, "payload", context);
  const env = sealed.envelope;
  const flip = (b64) => {
    const b = Buffer.from(b64, "base64");
    b[0] ^= 1;
    return b.toString("base64");
  };
  assert.throws(() => e2ee.openRequest(keys.privateKey, { ...env, ct: flip(env.ct) }, context));
  assert.throws(() => e2ee.openRequest(keys.privateKey, { ...env, tag: flip(env.tag) }, context));
  assert.throws(() => e2ee.openRequest(keys.privateKey, { ...env, iv: flip(env.iv) }, context));
  assert.throws(() => e2ee.openRequest(keys.privateKey, { ...env, epk: flip(env.epk) }, context));
  assert.throws(() => e2ee.openRequest(other.privateKey, env, context), "a different provider cannot read it");
  // 密文不能被搬到別處重放
  assert.throws(() => e2ee.openRequest(keys.privateKey, env, { ...context, seq: "2" }));
  assert.throws(() => e2ee.openRequest(keys.privateKey, env, { ...context, macaroonId: ethers.id("other") }));
  assert.throws(() => e2ee.openRequest(keys.privateKey, env, { ...context, path: "/v1/other" }));
  assert.throws(() => e2ee.openRequest(keys.privateKey, env, { ...context, method: "PUT" }));
  assert.throws(() => e2ee.openRequest(keys.privateKey, { ...env, v: 2 }, context));

  const reply = e2ee.sealResponse(sealed.responseKey, "ok", context, 200);
  assert.throws(() => e2ee.openResponse(sealed.responseKey, { ...reply, ct: flip(reply.ct) }, context, 200));
  assert.throws(() => e2ee.openResponse(sealed.responseKey, reply, context, 500), "the status code is authenticated too");
  assert.throws(() => e2ee.openResponse(Buffer.alloc(32, 1), reply, context, 200));
  assert.throws(() => e2ee.sealRequest("0x1234", "x", context), /32 bytes/);
});

// ── 供應商 middleware（sdk/provider）：真實的 HTTP 伺服器；鏈上讀取以注入的函式代替 ──

const http = require("http");
const os = require("os");
const { createProvider, FileStore, MemoryStore, StoreConflict } = require("../../sdk/provider");

const PRICE = 50000n;
const P = "/v1/work";

/** 啟動一個供應商行程的替身：自己的 createProvider 實例與 HTTP 伺服器；store 可與別的實例共用 */
async function startProvider(store, opts = {}, handler) {
  const prov = createProvider({
    wallet: provider,
    chainId: CHAIN_ID,
    vault: VAULT,
    usdc: USDC,
    rpc: null,
    price: PRICE,
    store,
    now: () => NOW,
    checkOnChain: async () => ({ ok: true }),
    ...opts,
  });
  const server = http.createServer((req, res) => {
    prov.middleware(req, res, () => (handler || ((_q, r) => r.end(JSON.stringify({ ok: true }))))(req, res));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { prov, url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) };
}

/** 用戶端：一張憑證、一把會話金鑰，依序送出帶 Voucher 的請求 */
async function client(macaroonSeed, authOverrides = {}) {
  const id = ethers.id(macaroonSeed);
  const payment = await makePayload({ macaroonId: id, ...authOverrides });
  const key = ethers.Wallet.createRandom();
  const grant = await session.signSessionKey(user, ctx, { macaroonId: id, sessionKey: key.address, expiresAt: NOW + 600 });
  let seq = 0n;
  let cum = 0n;
  return {
    id,
    async call(url, { voucher = true, advance = true } = {}) {
      const body = JSON.stringify({ n: Number(seq) });
      const headers = { "content-type": "application/json", [t.HEADERS.PAYMENT_SIGNATURE]: t.encodeHeader(payment), [t.HEADERS.SESSION]: t.encodeHeader(grant) };
      if (voucher) {
        headers[t.HEADERS.VOUCHER] = t.encodeHeader(
          await session.signVoucher(key, ctx, { macaroonId: id, seq: seq + 1n, cumulativeAmount: cum + PRICE, requestHash: session.requestHash("POST", P, body) })
        );
      }
      const res = await fetch(url + P, { method: "POST", headers, body });
      const text = await res.text();
      if (res.status === 200 && advance) {
        seq += 1n;
        cum += PRICE;
      }
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        /* ignore */
      }
      return { status: res.status, error: json && json.error, receipt: res.headers.get(t.HEADERS.RECEIPT), text };
    },
  };
}

const tmpStore = () => fs.mkdtempSync(path.join(os.tmpdir(), "x402-store-"));

test("供應商：沒有持久的 store 就不啟動（記憶體 store 必須明確指定）", () => {
  const base = { wallet: provider, chainId: CHAIN_ID, vault: VAULT, usdc: USDC, rpc: null, price: PRICE };
  assert.throws(() => createProvider(base), /durable session store is required/);
  assert.ok(createProvider({ ...base, allowMemoryStore: true }));
  assert.ok(createProvider({ ...base, store: new MemoryStore() }));
});

test("憑證驗證：maxTtlSeconds 離線拒絕期限過長的憑證（ttl_too_long），含時鐘誤差；省略時不檢查", async () => {
  const base = { provider: provider.address, chainId: CHAIN_ID, vault: VAULT, asset: USDC, now: NOW };
  const at = async (ttl) => makePayload({ expiresAt: String(NOW + ttl) });
  const lim = { ...base, maxTtlSeconds: credential.MAX_MACAROON_TTL };
  assert.equal(credential.MAX_MACAROON_TTL, 3600);
  assert.equal(credential.verifyPaymentPayload(await at(3600), lim).ok, true, "exactly MAX_MACAROON_TTL");
  // 容許 300 秒的時鐘誤差（供應商的時鐘比 Gateway 慢時，剛簽發的憑證仍通過）
  assert.equal(credential.verifyPaymentPayload(await at(3600 + 300), lim).ok, true, "within the clock skew");
  const over = credential.verifyPaymentPayload(await at(3600 + 301), lim);
  assert.deepEqual([over.ok, over.reason], [false, "ttl_too_long"]);
  assert.equal(credential.verifyPaymentPayload(await at(3600 + 301), { ...lim, clockSkewSeconds: 400 }).ok, true, "skew is configurable");
  assert.equal(credential.verifyPaymentPayload(await at(3600 + 100), { ...lim, clockSkewSeconds: 0 }).reason, "ttl_too_long");
  const days = credential.verifyPaymentPayload(await at(30 * 86400), lim);
  assert.equal(days.reason, "ttl_too_long");
  // 已過期仍先回報 expired；沒有設定 maxTtlSeconds（或為 null）時不檢查期限上限
  assert.equal(credential.verifyPaymentPayload(await at(-1), lim).reason, "expired");
  assert.equal(credential.verifyPaymentPayload(await at(30 * 86400), base).ok, true);
  assert.equal(credential.verifyPaymentPayload(await at(30 * 86400), { ...base, maxTtlSeconds: null }).ok, true);
});

test("供應商：預設拒絕期限超過 MAX_MACAROON_TTL 的憑證（ttl_too_long）；maxCredentialTtlSeconds: null 可關閉", async () => {
  const strict = await startProvider(new MemoryStore());
  const off = await startProvider(new MemoryStore(), { maxCredentialTtlSeconds: null });
  try {
    const long = await client("ttl-long", { expiresAt: String(NOW + 3600 + 301) });
    const r = await long.call(strict.url);
    assert.deepEqual([r.status, r.error], [402, "ttl_too_long"]);
    const ok = await client("ttl-ok", { expiresAt: String(NOW + 3600) });
    assert.equal((await ok.call(strict.url)).status, 200);
    const longOff = await client("ttl-long-off", { expiresAt: String(NOW + 3600 + 301) });
    assert.equal((await longOff.call(off.url)).status, 200);
  } finally {
    await strict.close();
    await off.close();
  }
});

test("credential.checkExit：只有 ExitManager.getExit 的狀態為 ACTIVE 才拒絕（其他狀態與讀鏈失敗的處理）", async () => {
  const EM = ethers.getAddress("0x" + "0".repeat(38) + "e5");
  const iface = new ethers.Interface(credential.EXIT_MANAGER_ABI);
  const seen = [];
  const rpcFor = (status) => ({
    // ethers.Contract 透過 provider.call 讀鏈：回傳 ABI 編碼的 ExitRequest
    call: async (tx) => {
      seen.push([tx.to, tx.data]);
      return iface.encodeFunctionResult("getExit", [[7n, 1000000n, 1000000n, 1n, 2n, status]]);
    },
    resolveName: async (n) => n,
    getNetwork: async () => ({ chainId: BigInt(CHAIN_ID), name: "test" }),
  });
  // 這裡不透過 ethers.Provider 的完整行為；用 Contract 的 runner 介面（call）即可
  const check = (status) => credential.checkExit(rpcFor(status), EM, user.address);
  for (const [status, name] of [[0, "NONE"], [2, "FINALIZED"], [3, "CANCELLED"]]) {
    assert.deepEqual(await check(status), { ok: true }, name);
  }
  assert.deepEqual(await check(1), { ok: false, reason: "payer_exit_active" });
  assert.equal(seen[0][0], EM);
  assert.equal(seen[0][1], iface.encodeFunctionData("getExit", [user.address]), "reads getExit(payer)");
  await assert.rejects(credential.checkExit({ call: async () => { throw new Error("rpc down"); }, resolveName: async (n) => n }, EM, user.address), /rpc down/);
});

test("供應商：設定 exitManager 時，付款帳戶有進行中的 Exit 就拒絕（payer_exit_active）；沒設定就不讀鏈；讀不到鏈回 503", async () => {
  const EM = ethers.getAddress("0x" + "0".repeat(38) + "e5");
  const calls = [];
  let mode = "none"; // none | active | down
  const checkExit = async (rpc, em, account) => {
    calls.push([em, account]);
    if (mode === "down") throw new Error("rpc down");
    return mode === "active" ? { ok: false, reason: "payer_exit_active" } : { ok: true };
  };
  const withEm = await startProvider(new MemoryStore(), { exitManager: EM, checkExit });
  const without = await startProvider(new MemoryStore(), { checkExit });
  try {
    // 沒有 exitManager：不讀鏈（opt-in），即使替身會回 active
    mode = "active";
    assert.equal((await (await client("exit-optout")).call(without.url)).status, 200);
    assert.equal(calls.length, 0);

    // 有 Exit 進行中：拒絕，且檢查的是 auth.user（payer）
    const a = await client("exit-active");
    const ra = await a.call(withEm.url);
    assert.deepEqual([ra.status, ra.error], [402, "payer_exit_active"]);
    assert.deepEqual(calls, [[EM, user.address]]);

    // 沒有 Exit：通過；已有的會話之後不再重讀（只在憑證首次出現時檢查）
    mode = "none";
    const b = await client("exit-none");
    assert.equal((await b.call(withEm.url)).status, 200);
    mode = "active";
    assert.equal((await b.call(withEm.url)).status, 200, "an existing session is not re-checked");
    assert.equal(calls.length, 2);

    // 讀鏈失敗：不接單
    mode = "down";
    const c = await client("exit-down");
    const rc = await c.call(withEm.url);
    assert.deepEqual([rc.status, rc.error], [503, "chain_unavailable"]);
  } finally {
    await withEm.close();
    await without.close();
  }
});

test("供應商：兩個行程共用同一個 store 時，同一張憑證只會有一份已簽的用量回報", async () => {
  const dir = tmpStore();
  let gate = null;
  const slow = async (_req, res) => {
    if (gate) await gate.promise;
    res.end(JSON.stringify({ ok: true }));
  };
  const a = await startProvider(new FileStore(dir), {}, slow);
  const b = await startProvider(new FileStore(dir));
  try {
    const c = await client("two-writers");
    assert.equal((await c.call(a.url)).status, 200);

    // 行程 A 有一個請求正在處理（持有舊的會話紀錄）；行程 B 在這時關閉會話並簽出回報
    gate = {};
    gate.promise = new Promise((r) => (gate.release = r));
    const inflight = c.call(a.url, { advance: false });
    await new Promise((r) => setTimeout(r, 100));
    const closedByB = await b.prov.close(c.id);
    assert.equal(closedByB.signedReport.report.actualAmount, PRICE.toString());
    gate.release();
    const late = await inflight;
    // A 的請求寫不進去：不計費、沒有票根，也不會把會話改回開啟
    assert.deepEqual([late.status, late.error, late.receipt], [409, "session_conflict", null], late.text);

    const stored = await new FileStore(dir).get(c.id);
    assert.deepEqual([stored.used, stored.seq], [PRICE.toString(), "1"]);
    assert.notEqual(stored.status, "OPEN");
    // A 之後再關閉：拿到的是同一份回報，不會簽出第二個金額
    const closedByA = await a.prov.close(c.id);
    assert.equal(closedByA.signedReport.providerSignature, closedByB.signedReport.providerSignature);
    assert.equal(closedByA.signedReport.report.actualAmount, PRICE.toString());
    assert.equal((await c.call(b.url, { advance: false })).error, "session_closed");
  } finally {
    await a.close();
    await b.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("供應商：兩個行程同時關閉同一個會話，簽出的回報是同一份；重啟後也不會重簽", async () => {
  const dir = tmpStore();
  const a = await startProvider(new FileStore(dir));
  const b = await startProvider(new FileStore(dir));
  try {
    const c = await client("concurrent-close");
    await c.call(a.url);
    await c.call(b.url); // 另一個行程接著服務同一個會話：序號與用量來自共用的 store
    const [ra, rb] = await Promise.all([a.prov.close(c.id), b.prov.close(c.id)]);
    assert.equal(ra.signedReport.providerSignature, rb.signedReport.providerSignature);
    assert.equal(ra.signedReport.report.actualAmount, (PRICE * 2n).toString());
    assert.equal(fs.readdirSync(dir).filter((f) => f.endsWith(".report.json")).length, 1);

    // 行程重啟（新的實例、同一個 store 目錄）
    const restarted = await startProvider(new FileStore(dir));
    try {
      const again = await restarted.prov.close(c.id);
      assert.equal(again.signedReport.providerSignature, ra.signedReport.providerSignature);
      assert.equal((await c.call(restarted.url, { advance: false })).error, "session_closed", "a closed credential is not reopened after a restart");
    } finally {
      await restarted.close();
    }
  } finally {
    await a.close();
    await b.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("供應商：會話金鑰綁定後，即使設定為也接受持有者憑證，沒有 Voucher 的請求仍被拒絕", async () => {
  const p1 = await startProvider(new MemoryStore(), { requireSession: false });
  try {
    const c = await client("bound-session");
    assert.equal((await c.call(p1.url)).status, 200);
    const bearer = await c.call(p1.url, { voucher: false, advance: false });
    assert.deepEqual([bearer.status, bearer.error], [402, "voucher_required"]);
    assert.equal((await p1.prov.store.get(c.id)).used, PRICE.toString());
  } finally {
    await p1.close();
  }
});

test("供應商：處理函式直接呼叫 writeHead 也能正確回簽票根，用量只記一次", async () => {
  const raw = (_req, res) => {
    res.writeHead(200, { "content-type": "text/plain", "x-custom": "1" });
    res.write("hello ");
    res.end("world");
  };
  const p1 = await startProvider(new MemoryStore(), {}, raw);
  try {
    const c = await client("write-head");
    const r = await c.call(p1.url);
    assert.deepEqual([r.status, r.text], [200, "hello world"]);
    const receipt = t.decodeHeader(r.receipt);
    assert.equal(receipt.receipt.responseHash, session.responseHash(200, "hello world"));
    assert.deepEqual([(await p1.prov.store.get(c.id)).used, (await p1.prov.store.get(c.id)).calls], [PRICE.toString(), 1]);
  } finally {
    await p1.close();
  }
});

test("供應商：處理函式逾時後才寫入不會讓行程出錯；逾時的呼叫不計費", async () => {
  let lateError = null;
  const slow = (_req, res) => {
    setTimeout(() => {
      try {
        res.setHeader("content-type", "application/json");
        res.writeHead(200);
        res.end(JSON.stringify({ late: true }));
      } catch (e) {
        lateError = e;
      }
    }, 250);
  };
  const p1 = await startProvider(new MemoryStore(), { handlerTimeoutMs: 80 }, slow);
  try {
    const c = await client("handler-timeout");
    const r = await c.call(p1.url, { advance: false });
    assert.deepEqual([r.status, r.error, r.receipt], [504, "handler_timeout", null]);
    await new Promise((res) => setTimeout(res, 350));
    assert.equal(lateError, null, "the late write must not throw");
    assert.deepEqual([(await p1.prov.store.get(c.id)).used, (await p1.prov.store.get(c.id)).calls], ["0", 0]);
  } finally {
    await p1.close();
  }
});

test("供應商：Gateway 回傳的證據只採用結算附署；內容與本地不符時不採用", async () => {
  const mk = (evidencePatch) =>
    startProvider(new MemoryStore(), {
      gatewayUrl: "http://gateway.invalid/v1",
      fetch: async (_url, init) => {
        const sent = JSON.parse(init.body);
        return new Response(
          JSON.stringify({
            success: true,
            settledAmount: sent.actualAmount,
            onChainStatus: "QUEUED",
            evidence: { macaroonId: sent.macaroonId, providerSignature: sent.providerSignature, report: { actualAmount: sent.actualAmount }, settlementAttestation: "0xa77e57", authorization: { user: gateway.address, maxCap: "1" }, ...evidencePatch },
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      },
    });
  const good = await mk({});
  const bad = await mk({ report: { actualAmount: "1" } });
  try {
    for (const [p1, expected] of [[good, "0xa77e57"], [bad, null]]) {
      const c = await client("evidence-" + (expected ? "good" : "bad"));
      await c.call(p1.url);
      const closed = await p1.prov.close(c.id);
      assert.equal(closed.status, "REPORTED");
      assert.equal(closed.evidence.settlementAttestation, expected);
      // 其餘欄位一律是本地依收到的憑證與自己簽的回報組出的
      assert.equal(closed.evidence.authorization.user, user.address);
      assert.equal(closed.evidence.report.actualAmount, PRICE.toString());
      // 已回報但尚未確認上鏈的也算待結算：Gateway 一直不送時供應商要能自己送
      assert.equal((await p1.prov.pendingEvidence()).length, 1);
    }
  } finally {
    await good.close();
    await bad.close();
  }
});

// ── 期限前自動自行結算（autoSettle）：送鏈以注入的函式代替；時段與佔用的邏輯是這裡要驗證的 ──

const { SKIP } = require("../../sdk/provider/settle");
const WINDOWS = { grace: 7200, selfSettleWindow: 7200 };
const EXPIRES = NOW + 600; // makePayload 的憑證到期時間

/** 送鏈的替身：記錄每次被要求送出的憑證，回傳由 outcome 決定的結果 */
function fakeChain(outcome = () => "applied") {
  const calls = [];
  const selfSettle = async ({ evidences, dryRun }) => {
    assert.equal(dryRun, false);
    calls.push(evidences.map((e) => e.macaroonId));
    const kind = outcome(calls.length);
    if (kind instanceof Error) throw kind;
    const post = kind === "applied";
    return {
      items: evidences.map((e) => ({ macaroonId: e.macaroonId, action: post ? "post" : "skip", reason: post ? null : kind })),
      posted: post ? evidences.length : 0,
      applied: post ? evidences.length : 0,
      rejected: [],
      tx: post ? "0xabc" : null,
    };
  };
  return { calls, selfSettle };
}

test("供應商：寬限期內不自行送鏈；自行結算時段開始後巡檢自動送出一次，之後不再送", async () => {
  const store = new FileStore(tmpStore());
  const clock = { t: NOW };
  const chain = fakeChain();
  const p1 = await startProvider(store, { now: () => clock.t, selfSettle: chain.selfSettle, autoSettle: { wallet: { provider: {} }, windows: WINDOWS } });
  try {
    const c = await client("auto-settle-1");
    assert.equal((await c.call(p1.url)).status, 200);
    // 沒有設定 Gateway：回報送不出去，證據留在本地
    assert.equal((await p1.prov.close(c.id)).status, "SELF_SETTLE");

    // 寬限期內（含寬限期剛結束、還沒過延遲時間）：不送
    for (const t of [NOW, EXPIRES + WINDOWS.grace - 1, EXPIRES + WINDOWS.grace + 59]) {
      clock.t = t;
      assert.deepEqual((await p1.prov.reporter.tick()).autoSettle, { posted: 0, applied: 0, alreadySettled: 0, lapsed: 0, tx: null });
    }
    assert.equal(chain.calls.length, 0);

    clock.t = EXPIRES + WINDOWS.grace + 60;
    const r = (await p1.prov.reporter.tick()).autoSettle;
    assert.deepEqual([r.posted, r.applied, r.tx], [1, 1, "0xabc"]);
    assert.deepEqual(chain.calls, [[c.id]]);
    const s = await store.get(c.id);
    assert.deepEqual([s.status, s.settleTx], ["SETTLED_ONCHAIN", "0xabc"]);
    assert.deepEqual(await p1.prov.pendingEvidence(), []);

    clock.t += 3600;
    await p1.prov.reporter.tick();
    assert.equal(chain.calls.length, 1, "a settled credential is never sent again");
  } finally {
    await p1.close();
  }
});

test("供應商：兩個行程共用 store 時同一張憑證只有一個行程送鏈；失敗後過了重試間隔才再試，日誌不含 RPC 網址", async () => {
  const store = new FileStore(tmpStore());
  const clock = { t: NOW };
  // 第一次送出失敗（錯誤訊息帶有 RPC 網址），第二次成功
  const chain = fakeChain((n) => (n === 1 ? new Error("insufficient funds (requestUrl=https://rpc.example/v3/secret-key)") : "applied"));
  const logs = [];
  const opts = { now: () => clock.t, selfSettle: chain.selfSettle, logger: (level, msg, extra) => logs.push({ level, msg, ...extra }), autoSettle: { wallet: { provider: {} }, windows: WINDOWS, retrySeconds: 300 } };
  const p1 = await startProvider(store, opts);
  const p2 = await startProvider(store, opts);
  try {
    const c = await client("auto-settle-2");
    assert.equal((await c.call(p1.url)).status, 200);
    await p1.prov.close(c.id);

    clock.t = EXPIRES + WINDOWS.grace + 120;
    const both = await Promise.all([p1.prov.reporter.tick(), p2.prov.reporter.tick()]);
    assert.equal(chain.calls.length, 1, "only one process sends");
    const failed = both.map((b) => b.autoSettle).filter((a) => a.error);
    assert.equal(failed.length, 1);
    assert.ok(!/secret-key|https?:/.test(JSON.stringify([failed, logs])), "the RPC URL is not written to logs or results");
    assert.equal((await store.get(c.id)).status, "SELF_SETTLE", "a failed attempt leaves the evidence pending");

    // 重試間隔內：兩個行程都不再送
    clock.t += 299;
    await Promise.all([p1.prov.reporter.tick(), p2.prov.reporter.tick()]);
    assert.equal(chain.calls.length, 1);

    clock.t += 1;
    await Promise.all([p1.prov.reporter.tick(), p2.prov.reporter.tick()]);
    assert.equal(chain.calls.length, 2, "retried once after the retry interval");
    assert.equal((await store.get(c.id)).status, "SETTLED_ONCHAIN");
  } finally {
    await p1.close();
    await p2.close();
  }
});

test("供應商：鏈上已由別人結算的標為已結算；期限過後仍未結算的標為 LAPSED，不再重試也不再列為待結算", async () => {
  const store = new FileStore(tmpStore());
  const clock = { t: NOW };
  const chain = fakeChain((n) => (n === 1 ? SKIP.ALREADY_SETTLED : SKIP.DEADLINE_PASSED));
  const logs = [];
  const p1 = await startProvider(store, { now: () => clock.t, selfSettle: chain.selfSettle, logger: (level, msg, extra) => logs.push({ level, msg, ...extra }), autoSettle: { wallet: { provider: {} }, windows: WINDOWS } });
  try {
    const a = await client("auto-settle-3a");
    assert.equal((await a.call(p1.url)).status, 200);
    await p1.prov.close(a.id);
    clock.t = EXPIRES + WINDOWS.grace + 60;
    const r1 = (await p1.prov.reporter.tick()).autoSettle;
    assert.deepEqual([r1.posted, r1.alreadySettled, r1.lapsed], [0, 1, 0]);
    assert.equal((await store.get(a.id)).status, "SETTLED_ONCHAIN");

    // 第二張：供應商的行程在整個自行結算時段都沒有執行
    clock.t = NOW;
    const b = await client("auto-settle-3b");
    assert.equal((await b.call(p1.url)).status, 200);
    await p1.prov.close(b.id);
    clock.t = EXPIRES + WINDOWS.grace + WINDOWS.selfSettleWindow + 1;
    const r2 = (await p1.prov.reporter.tick()).autoSettle;
    assert.deepEqual([r2.posted, r2.alreadySettled, r2.lapsed], [0, 0, 1]);
    assert.equal((await store.get(b.id)).status, "LAPSED");
    assert.deepEqual(await p1.prov.pendingEvidence(), []);
    assert.ok(logs.some((l) => l.level === "error" && /deadline passed/.test(l.msg) && l.macaroonId === b.id), "the loss is reported");

    clock.t += 3600;
    await p1.prov.reporter.tick();
    assert.equal(chain.calls.length, 2, "nothing is retried after the final state");
  } finally {
    await p1.close();
  }
});

test("V-9 供應商：自行結算的簽名或 store 寫入失敗（ioErrors）時告警並附原因；同一個行程 5 分鐘內最多告警一次", async () => {
  const store = new FileStore(tmpStore());
  const clock = { t: NOW };
  let calls = 0;
  const selfSettle = async ({ evidences }) => {
    calls++;
    const ids = evidences.map((e) => e.macaroonId);
    return {
      items: ids.map((macaroonId) => ({ macaroonId, action: "pending", reason: "transaction in flight" })),
      posted: 0,
      applied: 0,
      rejected: [],
      tx: null,
      alerts: [],
      pending: { hash: "0x" + "ab".repeat(32), nonce: 3, items: ids, waiting: "save-failed" },
      ioErrors: 1,
      ioError: "EIO: i/o error, write",
    };
  };
  const logs = [];
  const p1 = await startProvider(store, { now: () => clock.t, selfSettle, logger: (level, msg, extra) => logs.push({ level, msg, ...extra }), autoSettle: { wallet: { provider: {} }, windows: WINDOWS, retrySeconds: 120 } });
  try {
    const c = await client("auto-settle-io");
    assert.equal((await c.call(p1.url)).status, 200);
    await p1.prov.close(c.id);
    const t1 = EXPIRES + WINDOWS.grace + 60;
    const ioLogs = () => logs.filter((l) => l.msg === "self-settle: io_errors");
    const results = [];
    for (const dt of [0, 130, 260, 390]) {
      clock.t = t1 + dt;
      results.push((await p1.prov.reporter.tick()).autoSettle);
    }
    assert.equal(calls, 4);
    assert.ok(results.every((r) => r.ioErrors === 1), JSON.stringify(results));
    assert.equal(ioLogs().length, 2, "alerted at the first round and again after 5 minutes");
    assert.deepEqual([ioLogs()[0].level, ioLogs()[0].error, ioLogs()[0].reason], ["error", "EIO: i/o error, write", "save-failed"]);
    assert.ok(results[0].alerts.some((a) => a.type === "io_errors"));
    assert.equal(results[1].alerts, undefined, "throttled");
  } finally {
    await p1.close();
  }
});

test("供應商：autoSettle 需要連上 RPC 的付款帳戶；沒有設定 autoSettle 時巡檢不送鏈", async () => {
  const base = { wallet: provider, chainId: CHAIN_ID, vault: VAULT, usdc: USDC, rpc: null, price: PRICE, allowMemoryStore: true };
  assert.throws(() => createProvider({ ...base, autoSettle: {} }), /autoSettle\.wallet is required/);
  assert.throws(() => createProvider({ ...base, autoSettle: { wallet: ethers.Wallet.createRandom() } }), /autoSettle\.wallet is required/);

  const chain = fakeChain();
  const clock = { t: NOW };
  const p1 = await startProvider(new FileStore(tmpStore()), { now: () => clock.t, selfSettle: chain.selfSettle });
  try {
    const c = await client("auto-settle-4");
    assert.equal((await c.call(p1.url)).status, 200);
    await p1.prov.close(c.id);
    clock.t = EXPIRES + WINDOWS.grace + 600;
    const tick = await p1.prov.reporter.tick();
    assert.equal(tick.autoSettle, undefined);
    assert.equal(chain.calls.length, 0);
    assert.equal((await p1.prov.pendingEvidence()).length, 1, "still pending: the operator must call settleOnChain");
  } finally {
    await p1.close();
  }
});

test("FileStore：多個行程搶同一把鎖時不會出錯，也不會同時進入（Windows 上刪除中的鎖檔會讓建立得到 EPERM）", async () => {
  const dir = tmpStore();
  const stores = [new FileStore(dir), new FileStore(dir), new FileStore(dir), new FileStore(dir)];
  const id = ethers.id("lock-contention");
  let inside = 0;
  let maxInside = 0;
  let done = 0;
  await Promise.all(
    stores.flatMap((s) =>
      Array.from({ length: 60 }, () =>
        s._withLock(id, async () => {
          inside++;
          maxInside = Math.max(maxInside, inside);
          await new Promise((r) => setImmediate(r));
          inside--;
          done++;
        })
      )
    )
  );
  assert.deepEqual([done, maxInside], [240, 1]);
});

// ── FIX_PLAN B-4、B-7、B-6／N-5 的回歸 ─────────────────────────────

test("供應商：巡檢不重入——上一輪還在等收據時，新的一輪略過，同一批憑證只送一次", async () => {
  const store = new FileStore(tmpStore());
  const clock = { t: NOW };
  let release;
  const gate = new Promise((r) => (release = r));
  const calls = [];
  // 送鏈的替身：第一次呼叫一直等到測試放行（模擬交易卡在交易池）
  const selfSettle = async ({ evidences }) => {
    calls.push(evidences.map((e) => e.macaroonId));
    await gate;
    return { items: evidences.map((e) => ({ macaroonId: e.macaroonId, action: "post", reason: null, applied: true, tx: "0xabc" })), posted: evidences.length, applied: evidences.length, rejected: [], tx: "0xabc", txs: [], pending: null };
  };
  const p1 = await startProvider(store, { now: () => clock.t, selfSettle, autoSettle: { wallet: { provider: {} }, windows: WINDOWS, retrySeconds: 300 } });
  try {
    const c = await client("auto-settle-reentry");
    assert.equal((await c.call(p1.url)).status, 200);
    await p1.prov.close(c.id);
    clock.t = EXPIRES + WINDOWS.grace + 60;
    const first = p1.prov.reporter.tick();
    await new Promise((r) => setTimeout(r, 50));
    // 認領過期之後的輪次也一樣：上一輪沒結束就不進入
    for (const dt of [10, 400, 1000]) {
      clock.t += dt;
      assert.deepEqual(await p1.prov.reporter.tick(), { skipped: true });
    }
    release();
    await first;
    assert.equal(calls.length, 1, "sent once");
    assert.equal((await store.get(c.id)).status, "SETTLED_ONCHAIN");
  } finally {
    await p1.close();
  }
});

test("供應商：close() 不會把另一個行程寫入的終態（SETTLED_ONCHAIN、LAPSED）改回待結算", async () => {
  for (const final of ["SETTLED_ONCHAIN", "LAPSED"]) {
    const store = new FileStore(tmpStore());
    let id;
    // 回報 Gateway 的這段時間裡，共用 store 的另一個行程把這張憑證結案；之後 Gateway 回應失敗
    const fetchFake = async () => {
      const rec = await store.get(id);
      rec.status = final;
      await store.put(id, rec);
      throw new Error("gateway unreachable");
    };
    const p1 = await startProvider(store, { gatewayUrl: "http://gateway.invalid/v1", fetch: fetchFake });
    try {
      const c = await client("terminal-" + final);
      id = c.id;
      assert.equal((await c.call(p1.url)).status, 200);
      const out = await p1.prov.close(c.id);
      assert.equal(out.status, final);
      assert.equal((await store.get(c.id)).status, final, "the retry of the report does not revert the final state");
    } finally {
      await p1.close();
    }
  }
});

test("供應商：autoSettle 的認領期限必須長於等待收據的逾時", () => {
  const base = { wallet: provider, chainId: CHAIN_ID, vault: VAULT, usdc: USDC, rpc: null, price: PRICE, allowMemoryStore: true };
  assert.throws(() => createProvider({ ...base, autoSettle: { wallet: { provider: {} }, retrySeconds: 60, limits: { waitTimeoutMs: 60_000 } } }), /retrySeconds must be longer/);
  assert.ok(createProvider({ ...base, autoSettle: { wallet: { provider: {} }, retrySeconds: 300 } }));
});

test("FileStore：持有者崩潰留下的過期鎖，多個等待者同時清除時仍只有一個進入臨界區（300 次）", async () => {
  const dir = tmpStore();
  const STALE = 40;
  const stores = Array.from({ length: 8 }, () => new FileStore(dir, { staleLockMs: STALE, lockTimeoutMs: 5000, logger: () => {} }));
  let violations = 0;
  for (let trial = 0; trial < 300; trial++) {
    const id = ethers.id("stale-" + trial);
    const lock = path.join(dir, `${id}.lock`);
    // 崩潰的持有者：鎖檔還在，mtime 已超過過期時間
    fs.writeFileSync(lock, "dead-holder");
    const old = new Date(Date.now() - 10 * STALE);
    fs.utimesSync(lock, old, old);
    let inside = 0;
    let maxInside = 0;
    await Promise.all(
      stores.map((s) =>
        s._withLock(id, async () => {
          inside++;
          maxInside = Math.max(maxInside, inside);
          await new Promise((r) => setTimeout(r, 2));
          inside--;
        })
      )
    );
    if (maxInside !== 1) violations++;
    assert.equal(fs.existsSync(lock), false, "the lock is released");
  }
  assert.equal(violations, 0, `${violations} of 300 trials had two holders inside at once`);
});

test("FileStore（後續第 8 項）：清除者也崩潰、留下過期的破鎖鎖時，多個等待者同時處理仍只有一個進入臨界區，不留下任何鎖檔（300 次）", async () => {
  const dir = tmpStore();
  const STALE = 40;
  const stores = Array.from({ length: 8 }, () => new FileStore(dir, { staleLockMs: STALE, lockTimeoutMs: 5000, logger: () => {} }));
  let violations = 0;
  for (let trial = 0; trial < 300; trial++) {
    const id = ethers.id("stale-breaker-" + trial);
    const lock = path.join(dir, `${id}.lock`);
    const old = new Date(Date.now() - 10 * STALE);
    // 崩潰的持有者留下過期的鎖，崩潰的清除者留下過期的破鎖鎖
    fs.writeFileSync(lock, "dead-holder");
    fs.utimesSync(lock, old, old);
    fs.writeFileSync(`${lock}.break`, "dead-breaker");
    fs.utimesSync(`${lock}.break`, old, old);
    let inside = 0;
    let maxInside = 0;
    await Promise.all(
      stores.map((s) =>
        s._withLock(id, async () => {
          inside++;
          maxInside = Math.max(maxInside, inside);
          await new Promise((r) => setTimeout(r, 2));
          inside--;
        })
      )
    );
    if (maxInside !== 1) violations++;
  }
  const left = fs.readdirSync(dir).filter((n) => /\.(lock|break)$|\.stale-/.test(n));
  assert.equal(violations, 0, `${violations} of 300 trials had two holders inside at once`);
  assert.deepEqual(left, [], "no lock, breaker or moved file is left behind");
});

test("FileStore（後續第 8 項）：判定破鎖鎖過期之後、移除之前，另一個等待者剛好清除並重新建立了它：不會刪掉別人新的破鎖鎖", async () => {
  const store = new FileStore(tmpStore(), { staleLockMs: 40, lockTimeoutMs: 5000, logger: () => {} });
  const id = ethers.id("breaker-swap");
  const lock = store._file(id, ".lock");
  const breaker = `${lock}.break`;
  const old = new Date(Date.now() - 1000);
  fs.writeFileSync(lock, "dead-holder");
  fs.utimesSync(lock, old, old);
  fs.writeFileSync(breaker, "dead-breaker");
  fs.utimesSync(breaker, old, old);
  // 這個等待者看到過期的破鎖鎖之後，另一個等待者先把它清除並重新建立（新的、活著的清除者）
  const origStat = fs.promises.stat;
  let swapped = false;
  fs.promises.stat = async (p, ...rest) => {
    const st = await origStat.call(fs.promises, p, ...rest);
    if (!swapped && String(p) === breaker) {
      swapped = true;
      fs.unlinkSync(breaker);
      fs.writeFileSync(breaker, "live-breaker");
    }
    return st;
  };
  try {
    assert.equal(await store._breakStale(lock, "dead-holder"), false);
  } finally {
    fs.promises.stat = origStat;
  }
  assert.ok(swapped);
  assert.equal(fs.readFileSync(breaker, "utf8"), "live-breaker", "the other waiter's breaker is still there");
  assert.equal(fs.readFileSync(lock, "utf8"), "dead-holder", "only the live breaker may clear the stale lock");
});

// 「清除者也崩潰」的 300 次壓力測試在 Windows 上偶發留下破鎖鎖：等待者以過期的觀察（舊的破鎖鎖）改名時，搬走的是另一個等待者剛建立、
// 活著的破鎖鎖；核對內容不符而放回時，那個等待者已經釋放（在原處看不到自己的而直接返回），放回的破鎖鎖沒有人刪除。
// 以下固定三種時序（持有者都在搬走之後、放回之前開始釋放）：
//   moved：持有者釋放時，原處沒有檔案、搬走的那一份還在
//   restored-before-scan：持有者讀原處時還被搬走，等它去找搬走的檔案時已經放回
//   other-in-place：原處已是第三個等待者新建立的破鎖鎖；第三個等待者在放回之前釋放，放回因而成功
test("FileStore（後續第 8 項壓力測試）：破鎖鎖被以過期的觀察搬走、放回之前持有者已釋放：不留下破鎖鎖或搬走的檔案", async () => {
  const leftovers = [];
  for (const timing of ["moved", "restored-before-scan", "other-in-place"]) {
    const store = new FileStore(tmpStore(), { staleLockMs: 40, lockTimeoutMs: 5000, logger: () => {} });
    const lock = store._file(ethers.id("breaker-restore-" + timing), ".lock");
    const breaker = `${lock}.break`;
    const live = "live-breaker-token";
    fs.writeFileSync(breaker, live); // 另一個等待者剛清除舊的破鎖鎖並建立了自己的
    const origLink = fs.promises.link;
    const origReaddir = fs.promises.readdir;
    let release = null;
    let lookedForMoved;
    const looking = new Promise((r) => (lookedForMoved = r));
    let openGate;
    const gate = new Promise((r) => (openGate = r));
    fs.promises.readdir = async (...args) => {
      lookedForMoved();
      if (timing === "restored-before-scan") await gate; // 放回完成之後才讓它找
      return origReaddir.apply(fs.promises, args);
    };
    fs.promises.link = async (src, dst, ...rest) => {
      if (!release && String(dst) === breaker) {
        // 持有者在這個時間點釋放自己的破鎖鎖（此時它不在原處）
        if (timing === "moved") {
          release = store._unlinkIfMine(breaker, live);
          await release;
        } else if (timing === "restored-before-scan") {
          release = store._unlinkIfMine(breaker, live);
          await Promise.race([looking, release]); // 舊程式在原處讀不到就直接返回，不會去找
        } else {
          fs.writeFileSync(breaker, "third-breaker-token");
          release = store._unlinkIfMine(breaker, live);
          await release;
          fs.unlinkSync(breaker); // 第三個等待者釋放自己的
        }
      }
      return origLink.call(fs.promises, src, dst, ...rest);
    };
    try {
      // 這個等待者先前讀到的是已被清除的舊破鎖鎖（內容 dead-breaker），判定過期後才改名
      assert.equal(await store._removeIfUnchanged(breaker, "dead-breaker"), false, timing);
      openGate();
      await release;
    } finally {
      fs.promises.link = origLink;
      fs.promises.readdir = origReaddir;
      openGate();
    }
    assert.ok(release, timing);
    const left = fs.readdirSync(store.dir).filter((n) => /\.(lock|break)$|\.stale-/.test(n));
    if (left.length) leftovers.push(`${timing}: ${left.map((n) => n.replace(/^0x[0-9a-f]{64}/, "")).join(", ")}`);
  }
  assert.deepEqual(leftovers, [], "no breaker or moved file is left behind");
});

// 同一個壓力測試中，修正上一項之後（以放大檔案操作延遲的重現程式）仍偶發的另一個時序：持有者釋放時讀到自己的破鎖鎖、刪除之前，它被以過期的觀察搬走，
// 原處換成第三個等待者新建立的；舊程式直接刪除原處，刪掉的是第三個等待者活著的破鎖鎖（之後搬走的那一份又被放回）。
test("FileStore（後續第 8 項壓力測試）：釋放時讀到自己的鎖、刪除之前被搬走並換成別人的：不刪除別人的鎖，自己被搬走的那一份不會被放回", async () => {
  const store = new FileStore(tmpStore(), { staleLockMs: 40, lockTimeoutMs: 5000, logger: () => {} });
  const breaker = `${store._file(ethers.id("release-toctou"), ".lock")}.break`;
  const movedByWaiter = `${breaker}.stale-0123456789ab`; // 以過期的觀察搬走它的等待者，核對內容後會放回
  fs.writeFileSync(breaker, "my-token");
  const origReadFile = fs.promises.readFile;
  let swapped = false;
  fs.promises.readFile = async (p, ...rest) => {
    const out = await origReadFile.call(fs.promises, p, ...rest);
    if (!swapped && String(p) === breaker) {
      swapped = true;
      fs.renameSync(breaker, movedByWaiter);
      fs.writeFileSync(breaker, "third-breaker-token");
    }
    return out;
  };
  try {
    await store._unlinkIfMine(breaker, "my-token");
  } finally {
    fs.promises.readFile = origReadFile;
  }
  assert.ok(swapped);
  assert.equal(fs.existsSync(breaker) && fs.readFileSync(breaker, "utf8"), "third-breaker-token", "the third waiter's breaker is not deleted");
  assert.equal(fs.existsSync(movedByWaiter), false, "the moved copy is removed, so the waiter cannot put it back");
  assert.deepEqual(fs.readdirSync(store.dir).filter((n) => /\.stale-/.test(n)), []);
});

test("FileStore（後續第 8 項）：讀鎖檔時暫時遇到 EPERM（Windows 上檔案正被刪除）會重試，不當成「不是自己的鎖」", async () => {
  const store = new FileStore(tmpStore(), { logger: () => {} });
  const file = path.join(store.dir, "probe.lock");
  fs.writeFileSync(file, "token-1");
  const orig = fs.promises.readFile;
  let calls = 0;
  fs.promises.readFile = async (...args) => {
    if (String(args[0]) === file && calls++ < 2) throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
    return orig.apply(fs.promises, args);
  };
  try {
    assert.equal(await store._readText(file), "token-1");
    assert.equal(calls, 3);
  } finally {
    fs.promises.readFile = orig;
  }
});

test("FileStore：同一個基準版本的 put 只有一個成功（比較後寫入在搶鎖時仍成立）", async () => {
  const dir = tmpStore();
  const stores = Array.from({ length: 8 }, () => new FileStore(dir, { staleLockMs: 40, lockTimeoutMs: 5000, logger: () => {} }));
  const id = ethers.id("cas");
  await stores[0].put(id, { n: 0 });
  const base = await stores[0].get(id);
  for (let trial = 0; trial < 50; trial++) {
    const cur = await stores[0].get(id);
    // 每輪從崩潰者留下的過期鎖開始
    const lock = path.join(dir, `${id}.lock`);
    fs.writeFileSync(lock, "dead-holder");
    const old = new Date(Date.now() - 1000);
    fs.utimesSync(lock, old, old);
    const results = await Promise.allSettled(stores.map((s, i) => s.put(id, { ...cur, n: trial * 10 + i })));
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1, `trial ${trial}`);
    assert.ok(results.filter((r) => r.status === "rejected").every((r) => r.reason instanceof StoreConflict));
  }
  assert.equal((await stores[0].get(id))._v, base._v + 50);
});

// 第五輪 V-0：上一個測試在 CI 偶發「兩個 put 都成功」。原因是心跳間隔至少 1 秒（max(1000, staleLockMs/3)），
// staleLockMs 小於 3 秒時，活著的持有者在臨界區內停留超過 staleLockMs（例如 CI 的 fsync 較慢）就被當成崩潰而被清除；
// 被清除的持有者之後仍照常寫入。以下兩個測試分別固定重現這兩點。
test("FileStore：活著的持有者在臨界區內停留超過 staleLockMs 時，鎖不會被判定過期；同一個基準版本只有一個 put 成功", async () => {
  const dir = tmpStore();
  const warnings = [];
  const opts = { staleLockMs: 300, lockTimeoutMs: 5000, logger: (level, msg) => warnings.push(msg) };
  const a = new FileStore(dir, opts);
  const b = new FileStore(dir, opts);
  const id = ethers.id("slow-holder");
  await a.put(id, { n: 0 });
  const base = await a.get(id);
  const write = a._writeAtomic.bind(a);
  a._writeAtomic = async (...args) => {
    await new Promise((r) => setTimeout(r, 1000)); // 持有鎖期間的慢寫入（行程仍在執行，心跳照常）
    return write(...args);
  };
  const pa = a.put(id, { ...base, n: 1 });
  await new Promise((r) => setTimeout(r, 50));
  const pb = b.put(id, { ...base, n: 2 });
  const [ra, rb] = await Promise.allSettled([pa, pb]);
  assert.equal(ra.status, "fulfilled", "the slow holder keeps its lock");
  assert.ok(rb.status === "rejected" && rb.reason instanceof StoreConflict, "the second writer sees the new version");
  assert.equal((await a.get(id)).n, 1);
  assert.equal((await a.get(id))._v, base._v + 1);
  assert.deepEqual(warnings, [], "a live holder's lock is not removed as stale");
});

test("FileStore：持有者停住、鎖被別人清除並取得後，它的 put 不寫入（以 StoreConflict 失敗），也不刪除別人的鎖", async () => {
  const dir = tmpStore();
  const s = new FileStore(dir, { staleLockMs: 300, lockTimeoutMs: 5000, logger: () => {} });
  const id = ethers.id("lost-lock");
  await s.put(id, { n: 0 });
  const base = await s.get(id);
  const lock = path.join(dir, `${id}.lock`);
  const write = s._writeAtomic.bind(s);
  s._writeAtomic = async (...args) => {
    // 持有者停住的期間（例如行程被暫停超過 staleLockMs，心跳也停了），另一個行程判定它的鎖過期、清除並取得鎖，寫入了新版本
    fs.writeFileSync(lock, "other-holder");
    fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ ...base, n: 2, _v: base._v + 1 }));
    return write(...args);
  };
  const mine = { ...base, n: 1 };
  await assert.rejects(s.put(id, mine), StoreConflict);
  const now = await s.get(id);
  assert.equal(now.n, 2, "the other holder's write is not overwritten");
  assert.equal(now._v, base._v + 1);
  assert.equal(mine._v, base._v, "a failed put does not advance the caller's version");
  assert.equal(fs.readFileSync(lock, "utf8"), "other-holder", "the other holder's lock is not removed");
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith(".tmp")), [], "no temporary file is left");
});

test("FileStore：等待上限必須大於過期時間；只刪除自己的鎖；持有期間更新 mtime", async () => {
  assert.throws(() => new FileStore(tmpStore(), { lockTimeoutMs: 1000, staleLockMs: 30000 }), /lockTimeoutMs must be longer/);
  const dir = tmpStore();
  const s = new FileStore(dir, { staleLockMs: 3000, lockTimeoutMs: 6000, logger: () => {} });
  const id = ethers.id("heartbeat");
  const lock = path.join(dir, `${id}.lock`);
  let firstMtime;
  await s._withLock(id, async () => {
    firstMtime = fs.statSync(lock).mtimeMs;
    await new Promise((r) => setTimeout(r, 1300)); // 心跳間隔 = staleLockMs / 3 = 1 秒
    assert.ok(fs.statSync(lock).mtimeMs > firstMtime, "the holder refreshes its lock while inside");
    // 別人的鎖（例如被判定過期後由別人取得）：釋放時不刪
    fs.writeFileSync(lock, "someone-else");
  });
  assert.equal(fs.readFileSync(lock, "utf8"), "someone-else");
});
