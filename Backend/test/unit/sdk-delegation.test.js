// test/unit/sdk-delegation.test.js
// 支出委託（AGENT_MANDATE_PLAN_2026-12 §5.4、§5.6；AC-6、AC-7、AC-16）的 SDK 端：委派金鑰簽的憑證（LockAuthorization 的簽名者不是 auth.user）。
// 單元測試：不需要資料庫、Redis 或鏈。供應商是 sdk/provider 起的真實 HTTP 伺服器（鏈上核對以注入的函式代替），
// Gateway 是會簽發憑證的假伺服器；鏈上的部分（Vault 的委託、撤銷、額度）由 test/integration/e15-mandate-sdk-script.test.js 以真實的 Vault 驗證。
//
//   - credential：verifyPaymentPayload 預設拒絕委派簽名；expect.delegation = "allow" 時回傳 { payer: auth.user, signer, delegated }
//   - session（AC-6）：SessionKey 的簽名者必須等於憑證的簽名者；委派金鑰不能替擁有者本人簽的憑證綁定會話
//   - 原因碼（AC-7）：REJECT_REASONS 含 11～16；FINAL_REASONS 含永久的、不含 13
//   - provider：delegatedSigners 宣告與接受；沒宣告的供應商拒絕委派簽名；以委託原因拒絕時回傳該原因
//   - agent（AC-16）：delegate 選項；委派簽名者只簽 LockAuthorization（user = payer）與 SessionKey；payExact、補充餘額仍 signer_required；
//     沒宣告 delegatedSigners 的供應商不開委託憑證；簽名不符的拒絕不自動重開
//   - adoptSession：只在設定 delegate 時接受委派簽名，簽名者與會話授權的簽名者都要核對

"use strict";

const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const crypto = require("crypto");
const { ethers } = require("ethers");
const t = require("../../sdk/common/types");
const credential = require("../../sdk/common/credential");
const session = require("../../sdk/common/session");
const mandate = require("../../sdk/common/mandate");
const { createProvider } = require("../../sdk/provider");
const settle = require("../../sdk/provider/settle");
const { Agent, AgentError } = require("../../sdk/agent");

const CHAIN_ID = 84532;
const VAULT = ethers.getAddress("0x" + "0".repeat(38) + "a1");
const REGISTRY = ethers.getAddress("0x" + "0".repeat(38) + "b2");
const USDC = ethers.getAddress("0x" + "0".repeat(38) + "d4");
const DOMAIN = { name: "USDC", version: "2", chainId: CHAIN_ID, verifyingContract: USDC };
const ctx = { chainId: CHAIN_ID, vault: VAULT };
const PRICE = 50000n;
const CAP = 500000n;
const P = "/v1/work"; // 手動請求用（絕對路徑）
const PA = "v1/work"; // 代理的 call()：相對於供應商端點，才會保留端點的路徑前綴
const MANDATE_HASH = ethers.id("test-mandate");

const owner = ethers.Wallet.createRandom();
const delegate = ethers.Wallet.createRandom();
const stranger = ethers.Wallet.createRandom();
const providerWallet = ethers.Wallet.createRandom();
const gatewayWallet = ethers.Wallet.createRandom();
const now = () => Math.floor(Date.now() / 1000);
const code = (c, reason) => (e) => e instanceof AgentError && e.code === c && (reason === undefined || e.detail?.reason === reason);

// ── 共用：造憑證 ──────────────────────────────

const acceptedFor = (o = {}) => ({
  scheme: t.SCHEME,
  network: `eip155:${CHAIN_ID}`,
  asset: USDC,
  payTo: providerWallet.address,
  amount: PRICE.toString(),
  extra: { vault: VAULT, pricePerCall: PRICE.toString(), ...(o.declared ? { delegatedSigners: true } : {}) },
});

let counter = 0;
/** 一張憑證：signer 簽 LockAuthorization（user 預設是 owner），Gateway 附署 */
async function makePayment({ signer = delegate, user = owner, id, maxCap = CAP, expiresAt = now() + 600, declared = true } = {}) {
  const macaroonId = id || ethers.id(`deleg-${++counter}`);
  const auth = { user: user.address, provider: providerWallet.address, macaroonId, maxCap: String(maxCap), chainId: String(CHAIN_ID), expiresAt: String(expiresAt), nonce: String(counter) };
  const norm = t.normalizeLockAuth(auth);
  const dom = t.domain(CHAIN_ID, VAULT);
  return {
    payment: {
      x402Version: 2,
      accepted: acceptedFor({ declared }),
      payload: {
        authorization: auth,
        signature: t.normalizeSignature(await signer.signTypedData(dom, t.LOCK_AUTHORIZATION_TYPES, norm)),
        gatewayAttestation: t.normalizeSignature(await gatewayWallet.signTypedData(dom, t.LOCK_AUTHORIZATION_TYPES, norm)),
      },
    },
    macaroonId,
    expiresAt,
  };
}
const expectFor = (o = {}) => ({ provider: providerWallet.address, chainId: CHAIN_ID, vault: VAULT, asset: USDC, now: now(), ...o });

// ── credential ──────────────────────────────

test("credential：預設拒絕委派簽名（invalid_user_signature）；delegation:\"allow\" 回傳 payer = auth.user、signer、delegated", async () => {
  const { payment } = await makePayment();
  // 預設（reject）與沒有委託功能時相同；"reject" 明寫也一樣
  assert.deepEqual(credential.verifyPaymentPayload(payment, expectFor()), { ok: false, reason: "invalid_user_signature" });
  assert.deepEqual(credential.verifyPaymentPayload(payment, expectFor({ delegation: "reject" })), { ok: false, reason: "invalid_user_signature" });
  // 不認得的值不當成 allow
  assert.equal(credential.verifyPaymentPayload(payment, expectFor({ delegation: true })).reason, "invalid_user_signature");

  const v = credential.verifyPaymentPayload(payment, expectFor({ delegation: "allow" }));
  assert.equal(v.ok, true);
  assert.deepEqual([v.payer, v.signer, v.delegated], [owner.address, delegate.address, true]);
  assert.equal(v.authorization.user, owner.address);

  // 擁有者本人簽的憑證：行為不變，signer 與 payer 相同
  const { payment: own } = await makePayment({ signer: owner });
  for (const delegation of [undefined, "reject", "allow"]) {
    const o = credential.verifyPaymentPayload(own, expectFor({ delegation }));
    assert.equal(o.ok, true);
    assert.deepEqual([o.payer, o.signer, o.delegated], [owner.address, owner.address, false]);
  }
});

test("credential：allow 只還原簽名者，不證明它是已登記的委派金鑰（任何人簽的憑證都會還原出某個地址），所以必須再讀鏈", async () => {
  const { payment } = await makePayment({ signer: stranger });
  const v = credential.verifyPaymentPayload(payment, expectFor({ delegation: "allow" }));
  assert.equal(v.ok, true);
  assert.deepEqual([v.delegated, v.signer], [true, stranger.address]);
  // 竄改授權內容後簽名者還原成別人：同樣是 delegated，不是 invalid（交給鏈上核對擋下）
  const tampered = JSON.parse(JSON.stringify(payment));
  tampered.payload.authorization.maxCap = String(CAP - 1n);
  const w = credential.verifyPaymentPayload(tampered, expectFor({ delegation: "allow" }));
  assert.equal(w.ok, true);
  assert.notEqual(w.signer, delegate.address);
  // delegated 的憑證交給 checkOnChain 卻沒給 signer／authorization：拋錯，不當成通過
  await assert.rejects(credential.checkOnChain({}, VAULT, { attester: gatewayWallet.address, macaroonId: ethers.id("x"), delegated: true }), /needs signer and authorization/);
});

// ── session（AC-6）──────────────────────────

test("AC-6 會話：SessionKey 的簽名者必須等於憑證的簽名者；委派金鑰不能替擁有者本人簽的憑證綁定會話", async () => {
  const key = ethers.Wallet.createRandom();
  const MID = ethers.id("session-rule");
  const n = now();
  const grantBy = (w) => session.signSessionKey(w, ctx, { macaroonId: MID, sessionKey: key.address, expiresAt: n + 600 });
  const base = { macaroonId: MID, now: n };

  // 委派簽的憑證（簽名者 = 委派金鑰）：會話授權由同一把委派金鑰簽
  const byDelegate = await grantBy(delegate);
  const ok = session.verifySessionKey(ctx, byDelegate, { ...base, signer: delegate.address });
  assert.deepEqual([ok.ok, ok.signer, ok.sessionKey], [true, delegate.address, key.address]);
  // 擁有者簽的會話授權不能綁定委派簽的憑證（簽名者不同）
  assert.equal(session.verifySessionKey(ctx, await grantBy(owner), { ...base, signer: delegate.address }).reason, "session_not_signed_by_payer");
  // 擁有者本人簽的憑證（簽名者 = 擁有者）：委派金鑰簽的會話授權被拒
  assert.equal(session.verifySessionKey(ctx, byDelegate, { ...base, signer: owner.address }).reason, "session_not_signed_by_payer");
  assert.equal(session.verifySessionKey(ctx, await grantBy(owner), { ...base, signer: owner.address }).ok, true);
  // 任何第三人簽的都不行
  assert.equal(session.verifySessionKey(ctx, await grantBy(stranger), { ...base, signer: delegate.address }).reason, "session_not_signed_by_payer");
  // 舊的 expect.payer 仍可用（擁有者本人簽的憑證）；沒給 signer 與 payer 時拒絕
  assert.equal(session.verifySessionKey(ctx, await grantBy(owner), { ...base, payer: owner.address }).ok, true);
  assert.equal(session.verifySessionKey(ctx, byDelegate, base).reason, "signer_required");
});

// ── 原因碼（AC-7）──────────────────────────

test("AC-7 原因碼：REJECT_REASONS 含 11～16 且名稱與 mandate.js 相同；FINAL_REASONS 含永久的（11、12、14、15、16），不含 13", () => {
  const names = { 11: "MANDATE_OWNER_MISMATCH", 12: "MANDATE_CAP_PER_LOCK", 13: "MANDATE_NOT_YET_VALID", 14: "MANDATE_REVOKED_BOUND", 15: "MANDATE_TOTAL_EXCEEDED", 16: "MANDATE_TIME_BOUND" };
  for (const [c, name] of Object.entries(names)) {
    assert.equal(settle.REJECT_REASONS[c], name, `code ${c}`);
    assert.equal(mandate.MANDATE_REASON_NAMES[c], name);
  }
  // 既有的 1～10 沒有被動到
  assert.deepEqual(Object.keys(settle.REJECT_REASONS).map(Number), [...Array(16).keys()].map((i) => i + 1));
  assert.equal(settle.REJECT_REASONS[5], "INVALID_USER_SIG");
  assert.equal(settle.REJECT_REASONS[10], "INSUFFICIENT_BALANCE");
  for (const c of [11, 12, 14, 15, 16]) {
    assert.ok(settle.FINAL_REASONS.has(names[c]), `permanent ${names[c]}`);
    assert.ok(settle.PERMANENT_MANDATE_REASONS.has(names[c]));
    assert.equal(mandate.isPermanentMandateReason(c), true);
  }
  assert.equal(settle.FINAL_REASONS.has(names[13]), false, "13 can be resent before the settle deadline");
  assert.equal(settle.PERMANENT_MANDATE_REASONS.has(names[13]), false);
  // 既有的最終狀態不變；暫時性的 INSUFFICIENT_BALANCE 不是最終狀態
  for (const v of Object.values(settle.SKIP)) assert.ok(settle.FINAL_REASONS.has(v));
  assert.equal(settle.FINAL_REASONS.has("INSUFFICIENT_BALANCE"), false);
});

test("classifyMandateRejection：由簽名還原出委派金鑰，以替身 Vault 的狀態歸類；擁有者本人簽、沒有登記、讀鏈失敗都回傳 null", async () => {
  const mk = async ({ signer, maxCap = 300000n }) => {
    const { payment } = await makePayment({ signer, maxCap, expiresAt: now() + 600 });
    const ev = { authorization: payment.payload.authorization, userSignature: payment.payload.signature, lockAttestation: payment.payload.gatewayAttestation, report: { macaroonId: payment.payload.authorization.macaroonId, actualAmount: "100000", reportedAt: String(now()) }, providerSignature: payment.payload.signature };
    return credential.toSettlementItem(ev);
  };
  const m0 = { owner: owner.address, validAfter: now() - 100, expiresAt: now() + 86400, maxPerLock: 500000n, totalCap: 1000000n };
  const stub = (o = {}) => ({
    getDelegateMandate: async (a) => (a === delegate.address ? MANDATE_HASH : ethers.ZeroHash),
    getMandate: async () => ({ ...m0, ...(o.mandate || {}) }),
    getMandateSpent: async () => o.spent ?? 0n,
    getMandateRevokedAt: async () => o.revokedAt ?? 0n,
    MAX_MACAROON_TTL: async () => 3600n,
    REVOKE_GRACE: async () => 600n,
  });
  const c = { chainId: CHAIN_ID, vault: VAULT };
  const at = BigInt(now());
  const item = await mk({ signer: delegate });
  assert.equal(await settle.classifyMandateRejection(stub({ spent: 950000n }), item, at, c), "MANDATE_TOTAL_EXCEEDED");
  assert.equal(await settle.classifyMandateRejection(stub({ mandate: { owner: stranger.address } }), item, at, c), "MANDATE_OWNER_MISMATCH");
  assert.equal(await settle.classifyMandateRejection(stub({ mandate: { maxPerLock: 100000n } }), item, at, c), "MANDATE_CAP_PER_LOCK");
  assert.equal(await settle.classifyMandateRejection(stub({ mandate: { validAfter: at + 10_000n } }), item, at, c), "MANDATE_TIME_BOUND", "credential ends before validAfter: permanent");
  assert.equal(await settle.classifyMandateRejection(stub({ revokedAt: at - 10_000n }), item, at, c), "MANDATE_REVOKED_BOUND");
  assert.equal(await settle.classifyMandateRejection(stub({ mandate: { validAfter: at + 100n } }), item, at, c), "MANDATE_NOT_YET_VALID", "transient");
  assert.equal(await settle.classifyMandateRejection(stub(), item, at, c), null, "nothing wrong at the mandate layer");
  // 不是委派簽名的：不是委託的問題
  assert.equal(await settle.classifyMandateRejection(stub({ spent: 950000n }), await mk({ signer: owner }), at, c), null);
  // 簽名者沒有登記：null（呼叫端用泛用訊息）
  assert.equal(await settle.classifyMandateRejection(stub(), await mk({ signer: stranger }), at, c), null);
  // 讀鏈失敗：null，不拋出
  assert.equal(await settle.classifyMandateRejection({ ...stub(), getMandate: async () => { throw new Error("rpc down"); } }, item, at, c), null);
  assert.equal(await settle.classifyMandateRejection({}, item, at, c), null, "a vault without the mandate views");
});

/**
 * selfSettle 預檢用的替身錢包：只回應 Vault 的唯讀呼叫。isSettled 依序回傳 settledSeq（用完後維持最後一個值）；
 * postSettlement 的模擬一律回報被拒（applied = 0）。calls 記錄呼叫順序。
 */
function raceWallet({ now: chainNow, mandateState, settledSeq, failIsSettledOn = 0 }) {
  const iface = new ethers.Interface([
    "function SETTLEMENT_GRACE() view returns (uint256)",
    "function SELF_SETTLE_WINDOW() view returns (uint256)",
    "function isSettled(bytes32) view returns (bool)",
    "function MAX_MACAROON_TTL() view returns (uint256)",
    "function REVOKE_GRACE() view returns (uint256)",
    "function getDelegateMandate(address) view returns (bytes32)",
    "function getMandate(bytes32) view returns (tuple(address owner, uint64 validAfter, uint64 expiresAt, uint96 maxPerLock, uint96 totalCap))",
    "function getMandateSpent(bytes32) view returns (uint256)",
    "function getMandateRevokedAt(bytes32) view returns (uint64)",
    "function postSettlement(tuple(tuple(address user, address provider, bytes32 macaroonId, uint256 maxCap, uint256 chainId, uint256 expiresAt, uint256 nonce) auth, bytes userSig, bytes lockAttestation, tuple(bytes32 macaroonId, uint256 actualAmount, uint256 reportedAt) report, bytes providerSig, bytes settlementAttestation)[] items) returns (uint256 applied, uint256 rejected)",
  ]);
  const calls = [];
  let settledCalls = 0;
  const wallet = {
    calls,
    provider: { getNetwork: async () => ({ chainId: BigInt(CHAIN_ID) }), getBlock: async () => ({ timestamp: Number(chainNow) }) },
    getAddress: async () => stranger.address,
    async call(tx) {
      const p = iface.parseTransaction({ data: tx.data });
      calls.push(p.name);
      const enc = (v) => iface.encodeFunctionResult(p.name, [v]);
      switch (p.name) {
        case "SETTLEMENT_GRACE":
        case "SELF_SETTLE_WINDOW":
          return enc(7200n);
        case "MAX_MACAROON_TTL":
          return enc(3600n);
        case "REVOKE_GRACE":
          return enc(600n);
        case "isSettled":
          if (calls.filter((c) => c === "isSettled").length === failIsSettledOn) throw new Error("connection reset");
          return enc(settledSeq[Math.min(settledCalls++, settledSeq.length - 1)]);
        case "getDelegateMandate":
          return enc(p.args[0] === delegate.address ? MANDATE_HASH : ethers.ZeroHash);
        case "getMandate":
          return enc(mandateState.mandate);
        case "getMandateSpent":
          return enc(mandateState.spent);
        case "getMandateRevokedAt":
          return enc(0n);
        case "postSettlement":
          return iface.encodeFunctionResult("postSettlement", [0n, 1n]);
        default:
          throw new Error("unexpected call " + p.name);
      }
    },
  };
  return wallet;
}

async function delegatedEvidence(chainNow, { actualAmount = "100000" } = {}) {
  const expiresAt = Number(chainNow) - 7200 - 60; // 階段二：expiresAt + GRACE < now <= expiresAt + GRACE + WINDOW（不需要結算附署）
  const { payment, macaroonId } = await makePayment({ signer: delegate, expiresAt });
  return {
    version: t.EVIDENCE_VERSION,
    chainId: CHAIN_ID,
    vault: VAULT,
    macaroonId,
    authorization: payment.payload.authorization,
    userSignature: payment.payload.signature,
    lockAttestation: payment.payload.gatewayAttestation,
    report: { macaroonId, actualAmount, reportedAt: String(expiresAt - 10) },
    providerSignature: payment.payload.signature,
    settlementAttestation: null,
  };
}

test("自行結算（競態）：isSettled 之後、模擬之前被別人代送，模擬被拒其實是已結算，不能被歸類成永久的 MANDATE_TOTAL_EXCEEDED", async () => {
  const chainNow = 1_800_000_000n;
  const ev = await delegatedEvidence(chainNow);
  // 別人代送的這張憑證已把 spent 拉高到 950000：現在重新評估，剩餘 50000 < 金額 100000，歸類器會誤報 15
  const mandateState = {
    mandate: { owner: owner.address, validAfter: 1_000n, expiresAt: chainNow + 86400n, maxPerLock: 500000n, totalCap: 1_000_000n },
    spent: 950000n,
  };
  // 第一次 isSettled（預檢開頭）= false；模擬與歸類之後再查一次 = true
  const wallet = raceWallet({ now: chainNow, mandateState, settledSeq: [false, true] });
  const out = await settle.selfSettle({ wallet, evidences: [ev], dryRun: true });
  const row = out.items[0];
  assert.equal(row.action, "skip");
  assert.equal(row.reason, settle.SKIP.ALREADY_SETTLED, "reported as already settled, not as a mandate rejection");
  assert.equal(row.final, true);
  assert.equal(settle.PERMANENT_MANDATE_REASONS.has(row.reason), false, "the provider middleware must not mark the session as lost");
  assert.equal(out.rpcErrors, 0);
});

test("自行結算（對照）：憑證確實沒有被結算時，模擬被拒仍歸類為永久的委託原因（歸類本身不受影響）", async () => {
  const chainNow = 1_800_000_000n;
  const ev = await delegatedEvidence(chainNow);
  const exceeded = { mandate: { owner: owner.address, validAfter: 1_000n, expiresAt: chainNow + 86400n, maxPerLock: 500000n, totalCap: 1_000_000n }, spent: 950000n };
  const wallet = raceWallet({ now: chainNow, mandateState: exceeded, settledSeq: [false] });
  const out = await settle.selfSettle({ wallet, evidences: [ev], dryRun: true });
  assert.equal(out.items[0].reason, "MANDATE_TOTAL_EXCEEDED");
  assert.equal(out.items[0].final, true);
  assert.ok(wallet.calls.filter((c) => c === "isSettled").length === 2, "isSettled is re-read after the rejected simulation");
});

test("自行結算（競態後的讀鏈失敗）：重新查 isSettled 失敗時不下結論（RPC 錯誤、下輪重試），不標成永久失敗", async () => {
  const chainNow = 1_800_000_000n;
  const ev = await delegatedEvidence(chainNow);
  const exceeded = { mandate: { owner: owner.address, validAfter: 1_000n, expiresAt: chainNow + 86400n, maxPerLock: 500000n, totalCap: 1_000_000n }, spent: 950000n };
  const wallet = raceWallet({ now: chainNow, mandateState: exceeded, settledSeq: [false], failIsSettledOn: 2 }); // 第二次 isSettled 失敗
  const out = await settle.selfSettle({ wallet, evidences: [ev], dryRun: true });
  assert.match(out.items[0].reason, /retry later/);
  assert.equal(out.items[0].final, false);
  assert.equal(out.rpcErrors, 1);
});

// ── provider 與 agent ───────────────────────

let seenOnChain; // 供應商的 checkOnChain 替身收到的參數
let onChain; // (v) => 結果
const providers = {}; // decl／plain：兩個供應商（同一把金鑰），一個宣告 delegatedSigners、一個沒有
const hits = { decl: 0, plain: 0 };
let forceReject = null; // 有付款標頭的請求直接回 402（只對 decl）
let forceOnce = false; // true：只擋下一個請求
let servedAs = []; // 通過供應商驗證、進到處理函式的 req.x402
let server;
let base;
let gwServer;
let gwBase;
const gw = { hits: [], signers: [] };

function mkProvider(o = {}) {
  return createProvider({
    wallet: providerWallet,
    chainId: CHAIN_ID,
    vault: VAULT,
    usdc: USDC,
    rpc: null,
    price: PRICE,
    allowMemoryStore: true,
    checkOnChain: async (rpc, vault, v) => {
      seenOnChain.push(v);
      return onChain(v);
    },
    ...o,
  });
}

before(async () => {
  providers.decl = mkProvider({ delegatedSigners: true });
  providers.plain = mkProvider();
  server = http.createServer((req, res) => {
    const which = req.url.startsWith("/decl/") ? "decl" : "plain";
    hits[which]++;
    if (forceReject && which === "decl" && req.headers["payment-signature"]) {
      const error = forceReject;
      if (forceOnce) forceReject = null;
      res.writeHead(402, { "content-type": "application/json" });
      return res.end(JSON.stringify({ error }));
    }
    providers[which].middleware(req, res, () => {
      servedAs.push(req.x402);
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;

  // 假 Gateway：只做簽發。prepare 回 LockAuthorization，issue 附署並回 paymentPayload；記下收到的簽名是誰簽的
  gwServer = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", async () => {
      gw.hits.push(`${req.method} ${req.url}`);
      const send = (status, body) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      const body = raw ? JSON.parse(raw) : {};
      if (req.url.endsWith("/balance")) return send(200, { availableBalance: "100000000" });
      if (req.url.endsWith("/auth/macaroon/prepare")) {
        const uuid = crypto.randomUUID();
        return send(200, {
          lockAuthorization: {
            user: body.userAddress,
            provider: body.providerAddress,
            macaroonId: t.macaroonIdToBytes32(uuid),
            maxCap: String(body.maxCapAmount),
            chainId: String(CHAIN_ID),
            expiresAt: String(now() + Number(body.ttlSeconds)),
            nonce: "1",
          },
          uuid,
        });
      }
      if (req.url.endsWith("/auth/macaroon")) {
        const a = body.lockAuthorization;
        const norm = t.normalizeLockAuth(a);
        const dom = t.domain(CHAIN_ID, VAULT);
        const digest = ethers.TypedDataEncoder.hash(dom, t.LOCK_AUTHORIZATION_TYPES, norm);
        gw.signers.push(ethers.recoverAddress(digest, t.normalizeSignature(body.userSignature)));
        const uuid = crypto.randomUUID();
        // 簽發時把 macaroonId 換成 uuid 的雜湊（與真實 Gateway 一致：prepare 與 issue 之間 id 不變，這裡直接沿用 prepare 給的）
        return send(200, {
          macaroonId: uuid,
          macaroonIdHash: a.macaroonId,
          expiresAt: Number(a.expiresAt),
          paymentPayload: {
            x402Version: 2,
            accepted: acceptedFor({ declared: false }),
            payload: {
              authorization: a,
              signature: t.normalizeSignature(body.userSignature),
              gatewayAttestation: t.normalizeSignature(await gatewayWallet.signTypedData(dom, t.LOCK_AUTHORIZATION_TYPES, norm)),
            },
          },
        });
      }
      send(404, { error: "not found" });
    });
  });
  await new Promise((r) => gwServer.listen(0, "127.0.0.1", r));
  gwBase = `http://127.0.0.1:${gwServer.address().port}/gateway`;
});

after(async () => {
  for (const s of [server, gwServer]) {
    s.closeAllConnections?.();
    await new Promise((r) => s.close(r));
  }
});

beforeEach(() => {
  seenOnChain = [];
  onChain = async () => ({ ok: true });
  hits.decl = hits.plain = 0;
  forceReject = null;
  forceOnce = false;
  servedAs = [];
  gw.hits.length = 0;
  gw.signers.length = 0;
});

const provInfo = (which) => ({ address: providerWallet.address, endpointUrl: `${base}/${which}/api`, pubKey: null, stakeAmount: 1n, isActive: true });

/** 委託模式的代理：沒有擁有者的 signer，只有 payer 與一把委派金鑰 */
function mandateAgent(o = {}) {
  const agent = new Agent({ payer: owner.address, delegate: { signer: delegate, mandateHash: MANDATE_HASH }, gatewayUrl: gwBase, deployment: { vault: VAULT, registry: REGISTRY }, ...o });
  agent.meta = { chainId: CHAIN_ID };
  agent.ctx = ctx;
  agent.usdc = USDC;
  agent._domain = DOMAIN;
  return agent;
}

/** 手動對供應商送一次請求（不經代理）：憑證、會話授權與 Voucher 都由呼叫端決定 */
async function rawCall(which, { payment, grantBy, sessionWallet, macaroonId, path = P, body = "{}" }) {
  const key = sessionWallet || ethers.Wallet.createRandom();
  const grant = await session.signSessionKey(grantBy, ctx, { macaroonId, sessionKey: key.address, expiresAt: now() + 600 });
  // Voucher 的 requestHash 綁定供應商看到的請求路徑（含 /decl 或 /plain 前綴）
  const voucher = await session.signVoucher(key, ctx, { macaroonId, seq: 1, cumulativeAmount: PRICE, requestHash: session.requestHash("POST", `/${which}/api${path}`, body) });
  const res = await fetch(`${base}/${which}/api${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", [t.HEADERS.PAYMENT_SIGNATURE]: t.encodeHeader(payment), [t.HEADERS.SESSION]: t.encodeHeader(grant), [t.HEADERS.VOUCHER]: t.encodeHeader(voucher) },
    body,
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

test("provider：delegatedSigners 才在 402 的 extra 宣告；預設不宣告，行為與沒有委託功能時相同", () => {
  const req = { originalUrl: P, headers: {} };
  assert.equal(providers.decl.requirements(req, PRICE, null).accepts[0].extra.delegatedSigners, true);
  assert.equal("delegatedSigners" in providers.plain.requirements(req, PRICE, null).accepts[0].extra, false);
});

test("provider：宣告的供應商接受委派簽名的憑證（payer = auth.user，signer 另列），並把委派資訊交給鏈上核對；會話授權必須由同一把委派金鑰簽", async () => {
  const c = await makePayment({});
  const sk = ethers.Wallet.createRandom();
  // 會話授權由擁有者簽（簽名者不同於憑證的委派金鑰）：拒絕，且沒有進到處理函式
  let r = await rawCall("decl", { payment: c.payment, macaroonId: c.macaroonId, grantBy: owner, sessionWallet: sk });
  assert.deepEqual([r.status, r.body.error], [402, "session_not_signed_by_payer"]);
  assert.equal(servedAs.length, 0);
  // 委派金鑰簽：通過
  r = await rawCall("decl", { payment: c.payment, macaroonId: c.macaroonId, grantBy: delegate, sessionWallet: sk });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(servedAs.length, 1);
  assert.deepEqual([servedAs[0].payer, servedAs[0].signer, servedAs[0].delegated], [owner.address, delegate.address, true]);
  // 鏈上核對收到足夠的資訊判斷委託
  assert.equal(seenOnChain.length, 1, "the credential is checked once when the session is created");
  const v = seenOnChain[0];
  assert.deepEqual([v.delegated, v.signer, v.payer, v.authorization.user], [true, delegate.address, owner.address, owner.address]);
  const stored = await providers.decl.store.get(c.macaroonId);
  assert.deepEqual([stored.payer, stored.signer, stored.delegated], [owner.address, delegate.address, true]);
});

test("provider：沒有宣告的供應商拒絕委派簽名的憑證（invalid_user_signature），不讀鏈、不進處理函式", async () => {
  const c = await makePayment({});
  const r = await rawCall("plain", { payment: c.payment, macaroonId: c.macaroonId, grantBy: delegate });
  assert.deepEqual([r.status, r.body.error], [402, "invalid_user_signature"]);
  assert.equal(seenOnChain.length, 0);
  assert.equal(servedAs.length, 0);
  // 擁有者本人簽的憑證在兩種供應商都照常（會話授權由擁有者簽）
  for (const which of ["plain", "decl"]) {
    const own = await makePayment({ signer: owner });
    const ok = await rawCall(which, { payment: own.payment, macaroonId: own.macaroonId, grantBy: owner });
    assert.equal(ok.status, 200, `${which}: ${JSON.stringify(ok.body)}`);
    assert.deepEqual([servedAs.at(-1).signer, servedAs.at(-1).delegated], [owner.address, false]);
  }
});

test("provider：擁有者本人簽的憑證，委派金鑰簽的會話授權被拒（AC-6）；鏈上核對以委託的原因拒絕時，供應商回傳該原因", async () => {
  const own = await makePayment({ signer: owner });
  const r = await rawCall("decl", { payment: own.payment, macaroonId: own.macaroonId, grantBy: delegate });
  assert.deepEqual([r.status, r.body.error], [402, "session_not_signed_by_payer"]);

  onChain = async (v) => (v.delegated ? { ok: false, reason: "mandate_revoked_bound" } : { ok: true });
  const c = await makePayment({});
  const bad = await rawCall("decl", { payment: c.payment, macaroonId: c.macaroonId, grantBy: delegate });
  assert.deepEqual([bad.status, bad.body.error], [402, "mandate_revoked_bound"]);
  assert.equal(servedAs.length, 0);
  assert.equal(await providers.decl.store.get(c.macaroonId), null, "a rejected credential does not create a session");
});

test("provider：永久的委託拒絕把會話標為 LAPSED 並不再重試；13（尚未生效）與一般的模擬失敗不標記", async () => {
  const mkSession = (id) => ({ macaroonId: id, status: "SELF_SETTLE", expiresAt: now() - 7500, evidence: { macaroonId: id, report: { actualAmount: "100000" } }, attempts: 0 });
  const run = async (reasons) => {
    const prov = mkProvider({
      selfSettle: async ({ evidences }) => ({
        items: evidences.map((e) => ({ macaroonId: e.macaroonId, action: "skip", reason: reasons[e.macaroonId], final: settle.FINAL_REASONS.has(reasons[e.macaroonId]) })),
        applied: 0,
        rejected: [],
        txs: [],
        posted: 0,
        tx: null,
        pending: null,
        alerts: [],
        ioErrors: 0,
      }),
    });
    const ids = Object.keys(reasons);
    for (const id of ids) await prov.store.put(id, mkSession(id));
    const gas = { getAddress: async () => ethers.ZeroAddress, provider: {} };
    await prov.settleOnChain(gas);
    return Object.fromEntries(await Promise.all(ids.map(async (id) => [id, await prov.store.get(id)])));
  };
  const out = await run({ [ethers.id("a")]: "MANDATE_TOTAL_EXCEEDED", [ethers.id("b")]: "MANDATE_NOT_YET_VALID", [ethers.id("c")]: "simulation: item would be rejected (check signatures and the user's on-chain balance)" });
  const [a, b, c] = [out[ethers.id("a")], out[ethers.id("b")], out[ethers.id("c")]];
  assert.deepEqual([a.status, a.lapsedReason], ["LAPSED", "MANDATE_TOTAL_EXCEEDED"]);
  assert.equal(b.status, "SELF_SETTLE", "13 can be resent before the deadline");
  assert.equal(c.status, "SELF_SETTLE");
});

// ── agent ───────────────────────────────────

test("agent：delegate 的設定檢查（地址不能是 payer、mandateHash 必須是 bytes32、signer 必須能簽 typed data）", () => {
  const cfg = { payer: owner.address, gatewayUrl: gwBase, deployment: { vault: VAULT, registry: REGISTRY } };
  assert.throws(() => new Agent({ ...cfg, delegate: { signer: owner, mandateHash: MANDATE_HASH } }), code("BAD_CONFIG"));
  assert.throws(() => new Agent({ ...cfg, delegate: { signer: delegate, mandateHash: "0x1234" } }), code("BAD_CONFIG"));
  assert.throws(() => new Agent({ ...cfg, delegate: { signer: { address: delegate.address }, mandateHash: MANDATE_HASH } }), code("BAD_CONFIG"));
  const a = new Agent({ ...cfg, delegate: { signer: delegate, mandateHash: MANDATE_HASH.toUpperCase().replace("0X", "0x") } });
  assert.equal(a.signer, null, "the delegate is not the payer's signer");
  assert.equal(a.delegate.mandateHash, MANDATE_HASH.toLowerCase());
  assert.equal(new Agent(cfg).delegate, null);
});

test("AC-16 agent：委派簽名者只簽 LockAuthorization（user = payer）與 SessionKey，其他 typed data 與別的 domain 一律拒絕", async () => {
  const agent = mandateAgent();
  const { signer, delegated } = await agent._requireSessionSigner("opening a new session");
  assert.equal(delegated, true);
  assert.equal(signer.address, delegate.address);
  const dom = t.domain(CHAIN_ID, VAULT);
  const bad = (p) => assert.rejects(p, code("DELEGATE_SCOPE"));

  // 允許的兩種
  const auth = t.normalizeLockAuth({ user: owner.address, provider: providerWallet.address, macaroonId: ethers.id("m"), maxCap: "1", chainId: String(CHAIN_ID), expiresAt: String(now() + 600), nonce: "1" });
  const sig = await signer.signTypedData(dom, t.LOCK_AUTHORIZATION_TYPES, auth);
  assert.equal(ethers.verifyTypedData(dom, t.LOCK_AUTHORIZATION_TYPES, auth, sig), delegate.address);
  const grant = await session.signSessionKey(signer, ctx, { macaroonId: ethers.id("m"), sessionKey: stranger.address, expiresAt: now() + 600 });
  assert.equal(session.verifySessionKey(ctx, grant, { signer: delegate.address, macaroonId: ethers.id("m"), now: now() }).ok, true);

  // LockAuthorization 的 user 不是 payer：拒絕（不能替別人的帳戶簽圈存授權）
  await bad(signer.signTypedData(dom, t.LOCK_AUTHORIZATION_TYPES, { ...auth, user: stranger.address }));
  // 別的 typed data：EIP-3009（擁有者錢包的 USDC）、出金請求、一般的 Voucher、巢狀的委託型別
  await bad(signer.signTypedData({ ...DOMAIN }, eip3009Types(), { from: owner.address, to: stranger.address, value: 1, validAfter: 0, validBefore: now() + 60, nonce: ethers.id("n") }));
  await bad(signer.signTypedData(dom, { WithdrawRequest: [{ name: "account", type: "address" }, { name: "amount", type: "uint256" }, { name: "timestamp", type: "uint256" }] }, { account: owner.address, amount: 1, timestamp: now() }));
  await bad(signer.signTypedData(dom, t.VOUCHER_TYPES, { macaroonId: ethers.id("m"), seq: 1, cumulativeAmount: 1, requestHash: ethers.id("r") }));
  await bad(signer.signTypedData(dom, t.REVOKE_MANDATE_TYPES, { mandate: { owner: owner.address, delegate: delegate.address, maxPerLock: 1, totalCap: 1, validAfter: 0, expiresAt: 1, registerBy: 1, salt: ethers.id("s") } }));
  // 同一份 types 夾帶第二個型別、型別名稱相同但欄位被換掉：拒絕
  await bad(signer.signTypedData(dom, { ...t.LOCK_AUTHORIZATION_TYPES, Extra: [{ name: "x", type: "uint256" }] }, auth));
  await bad(signer.signTypedData(dom, { LockAuthorization: [{ name: "user", type: "address" }] }, { user: owner.address }));
  // 別條鏈、別的 Vault 的 domain
  await bad(signer.signTypedData({ ...dom, chainId: 1 }, t.LOCK_AUTHORIZATION_TYPES, auth));
  await bad(signer.signTypedData({ ...dom, verifyingContract: USDC }, t.LOCK_AUTHORIZATION_TYPES, auth));
  await bad(signer.signTypedData({ ...dom, name: "X402Vault" }, t.LOCK_AUTHORIZATION_TYPES, auth));
  // 包裝過的物件是凍結的：拿不到底下的金鑰
  assert.throws(() => {
    signer.signTypedData = () => "0x";
  }, TypeError);
  assert.equal(signer.privateKey, undefined);
});

function eip3009Types() {
  return { TransferWithAuthorization: [{ name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" }] };
}

test("AC-16 agent：委託模式下 payExact、補充餘額（Gasless、Zap）仍拋 signer_required，委派簽名者不會被這些路徑取用；有擁有者的 signer 時開會話用擁有者的", async () => {
  const agent = mandateAgent({ policy: { exact: { enabled: true }, topUp: { mode: "gasless-deposit", amount: 1_000000n } } });
  await assert.rejects(agent._requireSigner("an exact payment"), code("signer_required"));
  await assert.rejects(agent.payExact(`${base}/plain/api${P}`), code("signer_required"));
  assert.equal(hits.plain, 0, "exact never reached the provider");
  // 補充餘額：Gateway 帳本餘額不足時才會走到簽名，這裡把餘額壓低
  const lowGw = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ availableBalance: "0" }));
  });
  await new Promise((r) => lowGw.listen(0, "127.0.0.1", r));
  try {
    const url = `http://127.0.0.1:${lowGw.address().port}/gateway`;
    for (const topUp of [{ mode: "gasless-deposit", amount: 1_000000n }, { mode: "gasless-burn", amount: 1_000000n }, { mode: "zap-deposit", ethAmount: 1n, minUsdcOut: 1n }]) {
      const a = mandateAgent({ gatewayUrl: url, policy: { topUp } });
      await assert.rejects(a.ensureBalance(1000n), code("signer_required"), topUp.mode);
    }
  } finally {
    lowGw.closeAllConnections?.();
    await new Promise((r) => lowGw.close(r));
  }
  // 兩者都有：開會話用擁有者的 signer（delegated: false）
  const both = new Agent({ wallet: owner.connect(null), delegate: { signer: delegate, mandateHash: MANDATE_HASH }, provider: {}, gatewayUrl: gwBase, deployment: { vault: VAULT, registry: REGISTRY } });
  both.meta = { chainId: CHAIN_ID };
  both.ctx = ctx;
  const r = await both._requireSessionSigner("opening a new session");
  assert.deepEqual([r.delegated, r.address], [false, owner.address]);
  // 沒有任何簽名者：signer_required，與原本相同
  const none = new Agent({ payer: owner.address, gatewayUrl: gwBase, deployment: { vault: VAULT, registry: REGISTRY } });
  await assert.rejects(none._requireSessionSigner("opening a new session"), code("signer_required"));
});

test("agent：委託模式開新會話——憑證與 SessionKey 都由委派金鑰簽，供應商接受；證據記下委派資訊", async () => {
  const agent = mandateAgent();
  const r = await agent.call(provInfo("decl"), PA, { body: { n: 1 } });
  assert.deepEqual([r.status, r.newSession, r.session.seq, r.session.cumulativeAmount], [200, true, 1, PRICE]);
  assert.deepEqual(gw.signers, [delegate.address], "the gateway received a LockAuthorization signed by the delegate for the owner's account");
  assert.deepEqual([servedAs[0].payer, servedAs[0].signer, servedAs[0].delegated], [owner.address, delegate.address, true]);
  // 第二次呼叫沿用同一個會話，不再簽發
  const r2 = await agent.call(provInfo("decl"), PA, { body: { n: 2 } });
  assert.deepEqual([r2.newSession, r2.session.seq], [false, 2]);
  assert.equal(gw.signers.length, 1);
  // 證據：session 紀錄帶 delegated、signer、mandateHash（證據包 v2 用）；SessionKey 授權是委派金鑰簽的
  const ev = await agent.evidenceOf(r.session.macaroonIdHash);
  assert.deepEqual([ev.meta.delegated, ev.meta.signer, ev.meta.mandateHash, ev.meta.payer], [true, delegate.address, MANDATE_HASH, owner.address]);
  assert.equal(session.verifySessionKey(ctx, ev.grant, { signer: delegate.address, macaroonId: r.session.macaroonIdHash, now: now() }).ok, true);
});

test("agent：供應商沒有宣告 delegatedSigners 就不開委託憑證——停在簽發之前，Gateway 沒有收到任何簽發請求", async () => {
  const agent = mandateAgent();
  await assert.rejects(agent.call(provInfo("plain"), PA, { body: {} }), code("DELEGATION_NOT_SUPPORTED"));
  assert.deepEqual(gw.hits.filter((h) => h.includes("/auth/") || h.includes("/balance")), [], "no balance read, no prepare, no issuance");
  assert.equal(hits.plain, 1, "only the unauthenticated probe");
  assert.equal(agent.sessions.size, 0);
  // 擁有者的 signer 簽的憑證不受宣告限制（原本的行為）
  const own = new Agent({ wallet: owner, provider: undefined, gatewayUrl: gwBase, deployment: { vault: VAULT, registry: REGISTRY } });
  own.meta = { chainId: CHAIN_ID };
  own.ctx = ctx;
  own.usdc = USDC;
  const r = await own.call(provInfo("plain"), PA, { body: {} });
  assert.equal(r.status, 200);
  assert.deepEqual(gw.signers, [owner.address]);
});

test("agent：沿用的委託會話被以簽名不符拒絕時不自動重開，回報 PAYMENT_REJECTED，之後也不再對該供應商開委託憑證；其他原因照常重開", async () => {
  // 1. 先有一個可用的委託會話
  const agent = mandateAgent();
  await agent.call(provInfo("decl"), PA, { body: { n: 1 } });
  assert.equal(gw.signers.length, 1);
  // 2. 供應商改以 session_not_signed_by_payer 拒絕：不重開（Gateway 沒有收到第二次簽發），錯誤帶原因
  forceReject = "session_not_signed_by_payer";
  await assert.rejects(agent.call(provInfo("decl"), PA, { body: { n: 2 } }), code("PAYMENT_REJECTED", "session_not_signed_by_payer"));
  assert.equal(gw.signers.length, 1, "no new delegated credential was issued");
  assert.equal(agent.sessions.size, 0, "the rejected session is retired");
  // 3. 之後的呼叫：停在簽發之前（DELEGATION_REFUSED），一樣沒有新的簽發
  forceReject = null;
  await assert.rejects(agent.call(provInfo("decl"), PA, { body: { n: 3 } }), code("DELEGATION_REFUSED"));
  assert.equal(gw.signers.length, 1);
  // 4. 對照：其他原因（會話已關閉）照常換一張憑證重試
  const agent2 = mandateAgent();
  await agent2.call(provInfo("decl"), PA, { body: { n: 1 } });
  forceReject = "session_closed";
  forceOnce = true; // 沿用的會話被拒一次；重開的那張不再被擋
  const r = await agent2.call(provInfo("decl"), PA, { body: { n: 2 } });
  assert.equal(r.status, 200);
  assert.equal(r.newSession, true);
  assert.equal(gw.signers.length, 3, "agent2 issued a second credential after a non-signature rejection");
});

test("agent：invalid_user_signature 同樣不自動重開（新開的委託憑證被拒時也記下，不再重試）", async () => {
  onChain = async (v) => (v.delegated ? { ok: false, reason: "invalid_user_signature" } : { ok: true });
  const agent = mandateAgent();
  await assert.rejects(agent.call(provInfo("decl"), PA, { body: {} }), code("PAYMENT_REJECTED", "invalid_user_signature"));
  assert.equal(gw.signers.length, 1);
  await assert.rejects(agent.call(provInfo("decl"), PA, { body: {} }), code("DELEGATION_REFUSED"));
  assert.equal(gw.signers.length, 1, "the second call did not issue another delegated credential");
  // 擁有者的 signer 簽的憑證不受這個記錄影響：記錄只針對委派簽名
  assert.equal(agent._delegationRefusedFor(agent.clientId, providerWallet.address), true);
  assert.equal(agent._delegationRefusedFor("other-client", providerWallet.address), false);
});

// ── adoptSession ─────────────────────────────

test("adoptSession：預設（沒有 delegate）只接受擁有者本人簽的憑證；委派簽名的憑證被拒，與沒有委託功能時相同", async () => {
  const agent = mandateAgent();
  const plain = new Agent({ payer: owner.address, gatewayUrl: gwBase, deployment: { vault: VAULT, registry: REGISTRY } });
  for (const a of [plain]) {
    a.meta = { chainId: CHAIN_ID };
    a.ctx = ctx;
    a.usdc = USDC;
  }
  const c = await makePayment({});
  const sk = ethers.Wallet.createRandom();
  const grant = await session.signSessionKey(delegate, ctx, { macaroonId: c.macaroonId, sessionKey: sk.address, expiresAt: c.expiresAt });
  await assert.rejects(plain.adoptSession(provInfo("decl"), { paymentPayload: c.payment, grant, sessionSigner: sk }), code("CREDENTIAL_INVALID", "invalid_user_signature"));
  // 設定了 delegate：接受，回傳 payer、signer、delegated
  const s = await agent.adoptSession(provInfo("decl"), { paymentPayload: c.payment, grant, sessionSigner: sk });
  assert.deepEqual([s.payer, s.signer, s.delegated, s.macaroonIdHash], [owner.address, delegate.address, true, c.macaroonId]);
  const ev = await agent.evidenceOf(c.macaroonId);
  assert.deepEqual([ev.meta.delegated, ev.meta.signer, ev.meta.mandateHash], [true, delegate.address, MANDATE_HASH]);
  // 採用之後 call() 走同一條路徑，供應商接受（會話授權由委派金鑰簽）
  const r = await agent.call(provInfo("decl"), PA, { body: {}, allowNewSession: false });
  assert.equal(r.status, 200);
  assert.deepEqual([servedAs[0].signer, servedAs[0].delegated], [delegate.address, true]);
});

test("adoptSession（委託）：簽名者必須是設定的委派金鑰、供應商必須宣告、會話授權必須由憑證的簽名者簽；擁有者本人簽的憑證的會話授權不能由委派金鑰簽（AC-6）", async () => {
  const agent = mandateAgent();
  const sk = () => ethers.Wallet.createRandom();
  const grantFor = (w, c, key) => session.signSessionKey(w, ctx, { macaroonId: c.macaroonId, sessionKey: key.address, expiresAt: c.expiresAt });

  // 簽名者不是設定的委派金鑰
  let c = await makePayment({ signer: stranger });
  let key = sk();
  await assert.rejects(agent.adoptSession(provInfo("decl"), { paymentPayload: c.payment, grant: await grantFor(stranger, c, key), sessionSigner: key }), code("CREDENTIAL_INVALID", "wrong_delegate_signer"));
  // 供應商沒有宣告 delegatedSigners
  c = await makePayment({ declared: false });
  key = sk();
  await assert.rejects(agent.adoptSession(provInfo("plain"), { paymentPayload: c.payment, grant: await grantFor(delegate, c, key), sessionSigner: key }), code("CREDENTIAL_INVALID", "provider_did_not_declare_delegated_signers"));
  // 會話授權由擁有者簽，憑證卻是委派金鑰簽的
  c = await makePayment({});
  key = sk();
  await assert.rejects(agent.adoptSession(provInfo("decl"), { paymentPayload: c.payment, grant: await grantFor(owner, c, key), sessionSigner: key }), code("SESSION_KEY_INVALID", "session_not_signed_by_payer"));
  // 憑證是擁有者本人簽的，會話授權卻由委派金鑰簽
  c = await makePayment({ signer: owner });
  key = sk();
  await assert.rejects(agent.adoptSession(provInfo("decl"), { paymentPayload: c.payment, grant: await grantFor(delegate, c, key), sessionSigner: key }), code("SESSION_KEY_INVALID", "session_not_signed_by_payer"));
  // 擁有者本人簽的憑證與會話授權：照常（回歸）
  key = sk();
  const ok = await agent.adoptSession(provInfo("decl"), { paymentPayload: c.payment, grant: await grantFor(owner, c, key), sessionSigner: key });
  assert.deepEqual([ok.payer, ok.signer, ok.delegated], [owner.address, owner.address, false]);
  // 憑證的 auth.user 不是這個代理的 payer：拒絕
  c = await makePayment({ user: stranger, signer: delegate });
  key = sk();
  await assert.rejects(agent.adoptSession(provInfo("decl"), { paymentPayload: c.payment, grant: await grantFor(delegate, c, key), sessionSigner: key }), code("CREDENTIAL_INVALID", "wrong_payer"));
});

test("sdk 只依賴 ethers 與 Node 內建模組：新增的委託程式碼沒有引用 Backend/src", () => {
  const fs = require("fs");
  const path = require("path");
  for (const f of ["../../sdk/common/credential.js", "../../sdk/common/session.js", "../../sdk/provider/index.js", "../../sdk/provider/settle.js", "../../sdk/agent/index.js", "../../scripts/revoke-mandate.js"]) {
    const src = fs.readFileSync(path.join(__dirname, f), "utf8");
    for (const m of src.matchAll(/require\(\s*["']([^"']+)["']\s*\)/g)) {
      const spec = m[1];
      assert.ok(!/(^|\/)src(\/|$)/.test(spec), `${f} requires ${spec}`);
      assert.ok(spec.startsWith(".") || spec === "ethers" || require("module").builtinModules.includes(spec.replace(/^node:/, "")), `${f} requires ${spec}`);
    }
  }
});
