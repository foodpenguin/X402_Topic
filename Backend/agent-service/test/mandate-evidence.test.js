// test/mandate-evidence.test.js
// 證據包 v2（委託模式；Protocol_Spec_v3 §15.2、AC-9）：
//   - 共用向量 test/fixtures/agent-evidence-v2-vectors.json（前端 libs/agent-evidence-hash.ts 比對同一份）：canonical、雜湊、簽名者
//   - GET /console/credentials/:id/evidence 對委派簽名的憑證輸出 v2（mandate 取自 Gateway），擁有者本人簽的憑證維持 v1

"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { ethers } = require("ethers");
const t = require("../../sdk/common/types");
const { jcs, pickBundle, evidenceBundleHash, BUNDLE_FIELDS, BUNDLE_FIELDS_V2, BUNDLE_VERSION, BUNDLE_VERSION_V2 } = require("../src/payments/evidenceBundle");
const { startPayEnv, consoleApprove, waitStatus, P } = require("./pay-helpers");
const { installMandateGateway, DOMAIN_A } = require("./mandate-helpers");
const { siweLogin } = require("./helpers");

const VECTORS = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures/agent-evidence-v2-vectors.json"), "utf8"));
const GENERATOR = path.join(__dirname, "fixtures/gen-agent-evidence-v2-vectors.js");
const hashOfText = (text) => ethers.keccak256(ethers.toUtf8Bytes(text));
/** 獨立於 jcs() 的算法（遞迴排鍵後交給 JSON.stringify） */
function independentCanonical(value) {
  const sort = (v) => {
    if (Array.isArray(v)) return v.map(sort);
    if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sort(v[k])]));
    return v;
  };
  return JSON.stringify(sort(value));
}

// ---------------------------------------------------------------------------
// 向量
// ---------------------------------------------------------------------------

test("v2 向量檔與產生器的輸出一致（改了實作要重跑 node test/fixtures/gen-agent-evidence-v2-vectors.js）", () => {
  const r = spawnSync(process.execPath, [GENERATOR, "--check"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(VECTORS.version, BUNDLE_VERSION_V2);
  assert.equal(BUNDLE_VERSION_V2, "settle402-agent-evidence-v2");
  assert.deepEqual(VECTORS.hashedFields, [...BUNDLE_FIELDS_V2]);
  assert.deepEqual(BUNDLE_FIELDS_V2, [...BUNDLE_FIELDS, "mandate", "signer"], "v2 = v1 的十六個欄位加 mandate 與 signer");
  assert.equal(BUNDLE_FIELDS_V2.length, 18);
});

test("v2 向量：每個案例的 canonical 與 bundleHash（實作、獨立算法、直接 keccak256 三者一致）", () => {
  assert.ok(VECTORS.bundles.length >= 8);
  for (const b of VECTORS.bundles) {
    const picked = pickBundle(b.response);
    assert.equal(jcs(picked), b.canonical, b.name);
    assert.equal(independentCanonical(picked), b.canonical, b.name);
    assert.equal(evidenceBundleHash(b.response), b.bundleHash, b.name);
    assert.equal(hashOfText(b.canonical), b.bundleHash, b.name);
  }
  const by = Object.fromEntries(VECTORS.bundles.map((b) => [b.name.split("：")[0].split("（")[0], b]));
  const full = VECTORS.bundles[0];
  assert.equal(full.response.bundleHash, full.bundleHash, "完整回應帶著自己的 bundleHash（不參與雜湊）");
  // 欄位順序與不參與雜湊的欄位不影響
  assert.equal(VECTORS.bundles[1].bundleHash, full.bundleHash);
  // 缺少、null、有值是三個不同的證據包；改動 mandate 的任何欄位雜湊就不同
  const hashes = [full, VECTORS.bundles[3], VECTORS.bundles[4], VECTORS.bundles[5], VECTORS.bundles[6], VECTORS.bundles[2]].map((b) => b.bundleHash);
  assert.equal(new Set(hashes).size, hashes.length);
  // v1 版本字串的文件只取 v1 的十六個欄位：mandate 與 signer 不參與
  const v1doc = VECTORS.bundles[7];
  assert.deepEqual(Object.keys(JSON.parse(v1doc.canonical)).sort(), [...BUNDLE_FIELDS].sort());
  assert.ok(by);
});

test("v2 向量：內容本身是可驗證的簽名鏈（擁有者簽委託、委派金鑰簽 DelegateAcceptance、憑證、會話授權；供應商簽票根）", () => {
  const b = VECTORS.bundles[0].response;
  const m = b.mandate;
  const s = VECTORS.signers;
  // mandateHash 由委託欄位重算
  const hash = t.mandateHash(DOMAIN_A, m);
  assert.equal(hash, VECTORS.mandateHash);
  // 擁有者對 SpendingMandate、委派金鑰對 DelegateAcceptance
  const sm = t.buildSpendingMandateTypedData(DOMAIN_A, m);
  assert.equal(ethers.verifyTypedData(sm.domain, sm.types, sm.message, m.ownerSignature), s.owner);
  assert.equal(s.owner, m.owner);
  const da = t.buildDelegateAcceptanceTypedData(DOMAIN_A, hash);
  assert.equal(ethers.verifyTypedData(da.domain, da.types, da.message, m.delegateSignature), s.delegate);
  assert.equal(s.delegate, m.delegate);
  // 憑證：user 是擁有者，簽名者是委派金鑰（與 signer 欄位一致，小寫）
  const auth = t.normalizeLockAuth(b.credential.payload.authorization);
  assert.equal(auth.user, ethers.getAddress(b.owner));
  assert.equal(ethers.verifyTypedData(DOMAIN_A, t.LOCK_AUTHORIZATION_TYPES, auth, t.normalizeSignature(b.credential.payload.signature)), s.delegate);
  assert.equal(b.signer, s.delegate.toLowerCase());
  assert.equal(ethers.verifyTypedData(DOMAIN_A, t.LOCK_AUTHORIZATION_TYPES, auth, t.normalizeSignature(b.credential.payload.gatewayAttestation)), s.gateway);
  // 會話授權由同一把委派金鑰簽（規格 §15：SessionKey 的簽名者必須等於憑證的簽名者）
  const g = b.sessionKeyGrant;
  assert.equal(ethers.verifyTypedData(DOMAIN_A, t.SESSION_KEY_TYPES, { macaroonId: g.grant.macaroonId, sessionKey: g.grant.sessionKey, expiresAt: BigInt(g.grant.expiresAt) }, g.signature), s.delegate);
  assert.equal(b.sessionKey, s.sessionKey);
  // Voucher 由會話金鑰簽、票根由供應商簽
  for (const v of b.vouchers) assert.equal(ethers.verifyTypedData(DOMAIN_A, t.VOUCHER_TYPES, { ...v.voucher.voucher ?? v.voucher, seq: BigInt((v.voucher.voucher ?? v.voucher).seq), cumulativeAmount: BigInt((v.voucher.voucher ?? v.voucher).cumulativeAmount) }, v.voucher.signature), s.sessionKey);
  for (const r of b.receipts) assert.equal(ethers.verifyTypedData(DOMAIN_A, t.RECEIPT_TYPES, { ...r.receipt, seq: BigInt(r.receipt.seq), cumulativeAmount: BigInt(r.receipt.cumulativeAmount) }, r.signature), s.provider);
  // 型別規則：金額字串、時間是 JSON 數字
  assert.equal(typeof m.maxPerLock, "string");
  assert.equal(typeof m.totalCap, "string");
  for (const k of ["validAfter", "expiresAt", "registerBy", "registerBlock"]) assert.equal(typeof m[k], "number", k);
  assert.match(m.salt, /^0x[0-9a-f]{64}$/);
});

test("pickBundle：依 version 決定欄位表（v1 不取 mandate 與 signer；v2 取）", () => {
  const doc = { version: BUNDLE_VERSION, chainId: 1, mandate: { x: 1 }, signer: "0xabc" };
  assert.deepEqual(Object.keys(pickBundle(doc)).sort(), ["chainId", "version"]);
  assert.deepEqual(Object.keys(pickBundle({ ...doc, version: BUNDLE_VERSION_V2 })).sort(), ["chainId", "mandate", "signer", "version"]);
});

// ---------------------------------------------------------------------------
// 證據端點
// ---------------------------------------------------------------------------

async function autonomousEnv(fn) {
  const env = await startPayEnv({ envOverrides: { APPROVAL_WAIT_SECONDS: "0" } });
  try {
    const login = await siweLogin(env.app, env.owner);
    const api = env.consoleApi(login.token);
    const gw = installMandateGateway(env);
    env.setDelegatedSigners(true);
    const c = await env.connect(env.owner, login, { autonomous: true });
    const m = await gw.registerMandate({ api });
    await api.get("/mandates");
    const ctx = { ownerAddress: login.address, familyId: c.familyId, clientId: c.clientId };
    const call = (extra = {}) => env.service.paidCall(ctx, { provider: env.providerAddress, path: P, method: "POST", body: { n: 1 }, bodyText: '{"n":1}', strict: true, ...extra }, { waitSeconds: 0 });
    await fn({ env, login, api, gw, c, m, ctx, call });
  } finally {
    await env.close();
  }
}

test("證據端點：委派簽名的憑證輸出 v2；mandate 取自 Gateway；bundleHash 可只用回應內容重算；不含任何私鑰", async () => {
  await autonomousEnv(async ({ env, api, gw, m, ctx, call }) => {
    assert.equal((await call()).autonomous, true);
    await call({ body: { n: 2 }, bodyText: '{"n":2}' });
    const [row] = await env.payRepo.listSessions({ ownerAddress: ctx.ownerAddress.toLowerCase() });
    const r = await api.get(`/credentials/${row.macaroonId}/evidence`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const b = r.body;
    assert.equal(b.version, BUNDLE_VERSION_V2);
    for (const k of BUNDLE_FIELDS_V2) assert.ok(k in b, `缺少欄位 ${k}`);
    assert.equal(b.owner, ctx.ownerAddress.toLowerCase());
    assert.equal(b.signer, m.mandate.delegate.toLowerCase(), "委派金鑰的地址（小寫）");
    // mandate：SpendingMandate 的欄位、兩份簽名、登記交易與區塊（Gateway 的 Indexer 鏡像）
    assert.deepEqual(Object.keys(b.mandate).sort(), ["delegate", "delegateSignature", "expiresAt", "maxPerLock", "owner", "ownerSignature", "registerBlock", "registerBy", "registerTxHash", "salt", "totalCap", "validAfter"]);
    assert.equal(b.mandate.owner, ctx.ownerAddress);
    assert.equal(b.mandate.delegate, ethers.getAddress(m.mandate.delegate));
    assert.equal(b.mandate.totalCap, "5000000");
    assert.equal(typeof b.mandate.validAfter, "number");
    assert.equal(b.mandate.registerTxHash, gw.mandates.get(m.hash).registerTxHash);
    assert.equal(b.mandate.registerBlock, 1234);
    // 第三方可驗證整條鏈：mandateHash 由欄位重算 = 會話綁定的、兩份簽名還原出擁有者與委派金鑰
    assert.equal(t.mandateHash(DOMAIN_A, b.mandate), m.hash);
    const sm = t.buildSpendingMandateTypedData(DOMAIN_A, b.mandate);
    assert.equal(ethers.verifyTypedData(sm.domain, sm.types, sm.message, b.mandate.ownerSignature), ctx.ownerAddress);
    const da = t.buildDelegateAcceptanceTypedData(DOMAIN_A, m.hash);
    assert.equal(ethers.verifyTypedData(da.domain, da.types, da.message, b.mandate.delegateSignature), b.mandate.delegate);
    // 憑證與會話授權由委派金鑰簽（user = 擁有者）；憑證本身有保存
    assert.ok(b.credential, "憑證本身寫進證據");
    const auth = t.normalizeLockAuth(b.credential.payload.authorization);
    assert.equal(auth.user, ctx.ownerAddress);
    assert.equal(ethers.verifyTypedData(DOMAIN_A, t.LOCK_AUTHORIZATION_TYPES, auth, t.normalizeSignature(b.credential.payload.signature)), b.mandate.delegate);
    assert.equal(ethers.verifyTypedData(DOMAIN_A, t.SESSION_KEY_TYPES, { macaroonId: b.sessionKeyGrant.grant.macaroonId, sessionKey: b.sessionKeyGrant.grant.sessionKey, expiresAt: BigInt(b.sessionKeyGrant.grant.expiresAt) }, b.sessionKeyGrant.signature), b.mandate.delegate);
    assert.equal(b.vouchers.length, 2);
    assert.equal(b.receipts.length, 2);
    // bundleHash：只含十八個欄位、依 JCS、keccak256；回應裡其他欄位不參與
    const picked = Object.fromEntries(BUNDLE_FIELDS_V2.map((k) => [k, b[k]]));
    assert.equal(b.bundleHash, hashOfText(independentCanonical(picked)));
    assert.equal(b.bundleHash, evidenceBundleHash(b));
    // 沒有任何私鑰
    const text = JSON.stringify(b);
    const key = await env.keyring.open(ctx.ownerAddress, "delegatekey", m.hash, (await env.payRepo.getDelegateKey(m.hash)).keyCipher);
    assert.ok(!text.includes(key.toString("utf8").slice(2)), "證據包不含委派金鑰的私鑰");
    // 不同時間取得、內容不變 → 雜湊相同
    assert.equal((await api.get(`/credentials/${row.macaroonId}/evidence`)).body.bundleHash, b.bundleHash);
  });
});

test("證據端點：擁有者本人簽的憑證維持 v1（沒有 mandate 與 signer）；舊憑證的歷史證據不動", async () => {
  const env = await startPayEnv({ envOverrides: { APPROVAL_WAIT_SECONDS: "0" } });
  try {
    const c = await env.connect();
    const m = await env.mcp(c.access);
    const api = env.consoleApi(c.login.token);
    const r = await m.call("paid_call", { provider: env.providerAddress, path: P, body: { n: 1 } });
    assert.equal(r.body.status, "approval_required");
    const out = await consoleApprove(env, c.login.token, r.body.request_id);
    assert.equal(out.deliver.status, 202, JSON.stringify(out.deliver.body));
    await waitStatus(api, r.body.request_id);
    const [row] = await env.payRepo.listSessions({ ownerAddress: c.login.address.toLowerCase() });
    assert.equal(row.delegated, false);
    const ev = (await api.get(`/credentials/${row.macaroonId}/evidence`)).body;
    assert.equal(ev.version, BUNDLE_VERSION);
    assert.ok(!("mandate" in ev) && !("signer" in ev));
    assert.equal(ev.bundleHash, evidenceBundleHash(ev));
    const cr = (await api.get("/credentials")).body.credentials[0];
    assert.deepEqual([cr.delegated, cr.mandateHash, cr.signer], [false, null, null]);
    await m.close();
  } finally {
    await env.close();
  }
});

test("證據端點：Gateway 讀不到或沒有登記與簽名時回 503（不輸出殘缺的 v2）；欄位算出的 mandateHash 不符回 502", async () => {
  await autonomousEnv(async ({ env, api, gw, m, ctx, call }) => {
    await call();
    const [row] = await env.payRepo.listSessions({ ownerAddress: ctx.ownerAddress.toLowerCase() });
    const url = `/credentials/${row.macaroonId}/evidence`;
    // 沒有簽名（Indexer 還沒解出登記交易的 calldata）
    const rec = gw.mandates.get(m.hash);
    const sig = rec.ownerSignature;
    rec.ownerSignature = null;
    let r = await api.get(url);
    assert.deepEqual([r.status, r.body.error], [503, "mandate_evidence_unavailable"]);
    rec.ownerSignature = sig;
    // Gateway 不可達
    const routes = env.state.gwRoutes;
    env.state.gwRoutes = async (req, res) => {
      res.statusCode = 503;
      res.end("{}");
      return true;
    };
    r = await api.get(url);
    assert.deepEqual([r.status, r.body.error], [503, "mandate_evidence_unavailable"]);
    env.state.gwRoutes = routes;
    // Gateway 回傳的欄位被改（totalCap）：重算的 mandateHash 不符
    rec.totalCap = "9999999";
    gw.patch(m.hash, {});
    r = await api.get(url);
    assert.deepEqual([r.status, r.body.error], [502, "mandate_evidence_mismatch"]);
    rec.totalCap = "5000000";
    gw.patch(m.hash, {});
    r = await api.get(url);
    assert.equal(r.status, 200);
    assert.equal(r.body.version, BUNDLE_VERSION_V2);
  });
});
