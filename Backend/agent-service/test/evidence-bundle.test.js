// test/evidence-bundle.test.js
// 證據包的 RFC 8785（JCS）序列化與雜湊（Protocol_Spec_v3 §15「證據包」；規劃 §6.5、AC-8）：
//   - 與共用向量（Backend/test/fixtures/agent-evidence-vectors.json）逐案比對（前端 libs/__tests__/agent-evidence-hash.test.mjs 比對同一份）；
//   - JCS 的邊界行為；
//   - GET /console/credentials/:macaroonId/evidence 的 bundleHash 是依規格計算的雜湊，第三方可以只用回應內容重算。

"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { ethers } = require("ethers");
const t = require("../../sdk/common/types");
const { jcs, jcsBytes, jcsHash, pickBundle, evidenceBundleHash, BUNDLE_FIELDS, BUNDLE_VERSION } = require("../src/payments/evidenceBundle");
const { spawnSync } = require("node:child_process");
const { startPayEnv, consoleApprove, waitStatus, PRICE, P } = require("./pay-helpers");

const VECTORS = JSON.parse(fs.readFileSync(path.join(__dirname, "../../test/fixtures/agent-evidence-vectors.json"), "utf8"));
const hashOfText = (text) => ethers.keccak256(ethers.toUtf8Bytes(text));
const GENERATOR = path.join(__dirname, "../../test/fixtures/gen-agent-evidence-vectors.js");

/** 獨立於 jcs() 的算法（遞迴排鍵後交給 JSON.stringify），第三方重算時可以這樣做 */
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

test("向量檔與產生器的輸出一致（改了實作或向量要重跑 node test/fixtures/gen-agent-evidence-vectors.js）", () => {
  const r = spawnSync(process.execPath, [GENERATOR, "--check"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(VECTORS.version, "settle402-agent-evidence-v1");
  assert.deepEqual(VECTORS.hashedFields, [...BUNDLE_FIELDS]);
});

test("向量：JCS 案例的 canonical 與雜湊", () => {
  assert.ok(VECTORS.jcs.length >= 15);
  for (const c of VECTORS.jcs) {
    assert.equal(jcs(c.input), c.canonical, c.name);
    assert.equal(ethers.hexlify(jcsBytes(c.input)), ethers.hexlify(ethers.toUtf8Bytes(c.canonical)), c.name);
    assert.equal(jcsHash(c.input), c.hash, c.name);
    assert.equal(hashOfText(c.canonical), c.hash, c.name);
  }
});

test("向量：證據包的 canonical 與 bundleHash（不參與雜湊的欄位、欄位順序都不影響）", () => {
  for (const b of VECTORS.bundles) {
    assert.equal(jcs(pickBundle(b.response)), b.canonical, b.name);
    assert.equal(independentCanonical(pickBundle(b.response)), b.canonical, b.name);
    assert.equal(evidenceBundleHash(b.response), b.bundleHash, b.name);
    assert.equal(hashOfText(b.canonical), b.bundleHash, b.name);
  }
  // 不參與雜湊的欄位不在允許清單裡
  const full = VECTORS.bundles[0].response;
  for (const k of ["generatedAt", "note", "state", "calls", "cumulative", "keyDestroyedAt", "requestId", "strict", "bundleHash"]) {
    assert.ok(!BUNDLE_FIELDS.includes(k), k);
    assert.ok(!(k in pickBundle(full)), k);
  }
});

// ---------------------------------------------------------------------------
// JCS 的邊界
// ---------------------------------------------------------------------------

test("JCS：bigint 一律轉成十進位字串；負零與整數浮點依 ES6 Number 序列化；undefined 的處理同 JSON.stringify", () => {
  assert.equal(jcs({ a: 10n ** 30n, b: -5n, c: 0n }), '{"a":"1000000000000000000000000000000","b":"-5","c":"0"}');
  assert.equal(jcs(-0), "0");
  assert.equal(jcs([1e21, 1e-7, 100, 1.0, 0.5]), "[1e+21,1e-7,100,1,0.5]");
  assert.equal(jcs({ a: undefined, b: 1 }), '{"b":1}');
  assert.equal(jcs([undefined, 1]), "[null,1]");
});

test("JCS：不是 JSON 資料模型的值一律拒絕（兩端不能靜默地序列化成不同的位元組）", () => {
  for (const bad of [NaN, Infinity, -Infinity, new Date(0), new Map(), new Set(), () => 1, Symbol("x"), new (class X {})(), { a: NaN }, [Infinity]]) {
    assert.throws(() => jcs(bad), TypeError, String(typeof bad));
  }
  assert.throws(() => jcs(undefined), TypeError, "最上層的 undefined 不是 JSON 值");
});

test("pickBundle：缺少的欄位不補（缺少與 null 的雜湊不同）；未知欄位不進證據包", () => {
  const base = VECTORS.bundles[3].response;
  const noCred = { ...base };
  delete noCred.credential;
  assert.notEqual(evidenceBundleHash(noCred), evidenceBundleHash(base));
  assert.equal(evidenceBundleHash({ ...base, extra: "x", bundleHash: "0x00" }), evidenceBundleHash(base));
  assert.notEqual(evidenceBundleHash({ ...base, chainId: 1 }), evidenceBundleHash(base));
  assert.notEqual(evidenceBundleHash({ ...base, vouchers: [{ seq: "1" }] }), evidenceBundleHash(base));
});

// ---------------------------------------------------------------------------
// 代理服務的證據端點
// ---------------------------------------------------------------------------

test("GET /console/credentials/:id/evidence：回應帶 bundleHash，第三方只用回應內容就能重算；既有欄位不變", async () => {
  const env = await startPayEnv();
  try {
    const c = await env.connect();
    const m = await env.mcp(c.access);
    const api = env.consoleApi(c.login.token);
    const r = await m.call("paid_call", { provider: env.providerAddress, path: P, body: { n: 1 }, strict: false, expected_calls: 3 });
    const ap = await consoleApprove(env, c.login.token, r.body.request_id);
    await waitStatus(api, r.body.request_id);
    assert.equal((await m.call("paid_call", { provider: env.providerAddress, path: P, body: { n: 2 }, strict: false })).body.status, "completed");

    const first = (await api.get(`/credentials/${ap.uuid}/evidence`)).body;
    // 既有欄位仍在
    for (const k of ["version", "generatedAt", "note", "macaroonId", "macaroonIdHash", "owner", "provider", "requestId", "strict", "state", "maxCap", "price", "expiresAt", "calls", "cumulative", "keyDestroyedAt", "credential", "sessionKey", "sessionKeyGrant", "vouchers", "receipts", "invalidReceipts", "events"]) {
      assert.ok(k in first, `缺少 ${k}`);
    }
    assert.equal(first.version, BUNDLE_VERSION);
    assert.equal(first.chainId, env.config.chainId);
    assert.match(first.bundleHash, /^0x[0-9a-f]{64}$/);
    assert.deepEqual(first.vouchers.map((v) => v.seq), ["1", "2"]);

    // 第三方重算：只取規格列出的欄位，依 JCS 序列化，UTF-8 的 keccak256（這裡用獨立的算法：遞迴排鍵 + JSON.stringify）
    const hashed = Object.fromEntries(BUNDLE_FIELDS.filter((k) => k in first).map((k) => [k, first[k]]));
    assert.deepEqual(Object.keys(hashed), [...BUNDLE_FIELDS], "回應包含規格列出的每個欄位");
    assert.equal(hashOfText(independentCanonical(hashed)), first.bundleHash);

    // 不參與雜湊的欄位（generatedAt）改變，雜湊不變；兩個 id 寫法（UUID 與雜湊）得到相同的雜湊
    env.clock.advance(60_000);
    const again = (await api.get(`/credentials/${t.macaroonIdToBytes32(ap.uuid)}/evidence`)).body;
    assert.notEqual(again.generatedAt, first.generatedAt);
    assert.equal(again.bundleHash, first.bundleHash);

    // 內容增加（又一次呼叫）：雜湊改變
    assert.equal((await m.call("paid_call", { provider: env.providerAddress, path: P, body: { n: 3 }, strict: false })).body.status, "completed");
    const third = (await api.get(`/credentials/${ap.uuid}/evidence`)).body;
    assert.equal(third.vouchers.length, 3);
    assert.equal(third.receipts[2].receipt.cumulativeAmount, (PRICE * 3n).toString());
    assert.notEqual(third.bundleHash, first.bundleHash);
    assert.equal(hashOfText(independentCanonical(pickBundle(third))), third.bundleHash);

    // 不含任何私鑰
    assert.ok(!/privateKey|sessionWallet/i.test(JSON.stringify(third)));
    await m.close();
  } finally {
    await env.close();
  }
});

test("證據：session 紀錄的 meta.clientId 是請求專屬的槽位字串（家族#req:請求編號），嚴格與非嚴格都一樣（非嚴格憑證執行完才升為家族的目前憑證）；回應的 sessionKey 是會話金鑰的地址", async () => {
  const env = await startPayEnv();
  try {
    const c = await env.connect();
    const m = await env.mcp(c.access);
    const api = env.consoleApi(c.login.token);
    const r = await m.call("paid_call", { provider: env.providerAddress, path: P, body: { n: 1 } }); // 預設嚴格
    const ap = await consoleApprove(env, c.login.token, r.body.request_id);
    await waitStatus(api, r.body.request_id);
    const hash = t.macaroonIdToBytes32(ap.uuid);
    const ev = (await api.get(`/credentials/${ap.uuid}/evidence`)).body;
    assert.equal(ev.strict, true);
    assert.equal(ev.requestId, r.body.request_id);
    assert.equal(ev.sessionKey, ap.sessionKey.body.sessionKeyAddress);
    assert.equal(ev.bundleHash, evidenceBundleHash(ev));

    const row = await env.payRepo.getSession(hash);
    const meta = (await env.payRepo.getEvidence(hash)).find((e) => e.kind === "session").meta;
    assert.equal(meta.clientId, `${row.familyId}#req:${r.body.request_id}`);
    assert.notEqual(meta.clientId, row.familyId);

    // 非嚴格：採用時一樣用請求專屬的槽位
    const r2 = await m.call("paid_call", { provider: env.providerAddress, path: P, body: { n: 2 }, strict: false, expected_calls: 2 });
    const ap2 = await consoleApprove(env, c.login.token, r2.body.request_id);
    await waitStatus(api, r2.body.request_id);
    const hash2 = t.macaroonIdToBytes32(ap2.uuid);
    const row2 = await env.payRepo.getSession(hash2);
    assert.equal((await env.payRepo.getEvidence(hash2)).find((e) => e.kind === "session").meta.clientId, `${row2.familyId}#req:${r2.body.request_id}`, "非嚴格：採用時同樣在請求專屬的槽位");
    assert.equal(row2.strict, false);
    assert.equal(await env.payRepo.getCurrent(row2.familyId, env.providerAddress), hash2, "執行完仍有額度：升為家族的目前憑證");
    await m.close();
  } finally {
    await env.close();
  }
});
