// test/provider-data.test.js
// 供應商資料的單元測試：Gateway reader 的 getProviders／getProvider（快取鍵、筆數上限、錯誤不快取、404 → null）、
// 搜尋字串的檢查、不可信文字的清理與商家資料的簽名驗證（不經 MCP 與 HTTP）。

"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { ethers } = require("ethers");
const providerProfile = require("../../sdk/common/providerProfile");
const inputs = require("../src/payments/inputs");
const providerData = require("../src/payments/providerData");
const { createGatewayReader } = require("../src/payments/gateway");

const VAULT = ethers.getAddress("0x" + "0".repeat(38) + "a1");
const DOMAIN = { chainId: 84532, vault: VAULT };
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function reader(handler, o = {}) {
  const calls = [];
  let t = 1_000_000;
  const r = createGatewayReader({
    gatewayUrl: "http://gw.test/v1",
    fetch: async (url) => {
      calls.push(String(url));
      return handler(String(url));
    },
    now: () => t,
    ...o,
  });
  return { r, calls, advance: (ms) => (t += ms) };
}

test("getProviders：pageSize 與 q 組成快取鍵；相同鍵走快取、TTL 後再讀；回傳資料取得的時間", async () => {
  const { r, calls, advance } = reader(() => json(200, { data: [{ address: "0x1" }], pagination: {} }), { providerCacheTtlMs: 60_000 });
  const a = await r.getProviders({ limit: 20 });
  assert.deepEqual(a.data, [{ address: "0x1" }]);
  assert.equal(a.at, 1_000_000);
  await r.getProviders({ limit: 20 });
  assert.equal(calls.length, 1);
  assert.match(calls[0], /\/v1\/providers\?pageSize=20$/);
  await r.getProviders({ limit: 20, q: "a b&c" });
  assert.match(calls[1], /pageSize=20&q=a\+b%26c$/, "q 被正確編碼");
  await r.getProviders({ limit: 21 });
  await r.getProviders({ limit: 20, q: "a b&c" });
  assert.equal(calls.length, 3);
  advance(60_001);
  await r.getProviders({ limit: 20 });
  assert.equal(calls.length, 4);
  // pageSize 上限 100
  await r.getProviders({ limit: 5000 });
  assert.match(calls[4], /pageSize=100$/);
});

test("getProviders：快取有筆數上限（最舊的先丟），不同的搜尋字串不能無限撐大記憶體", async () => {
  const { r, calls } = reader(() => json(200, { data: [] }), { maxEntries: 3 });
  for (const q of ["a", "b", "c", "d"]) await r.getProviders({ q });
  assert.equal(calls.length, 4);
  await r.getProviders({ q: "d" });
  await r.getProviders({ q: "c" });
  await r.getProviders({ q: "b" });
  assert.equal(calls.length, 4, "最近的三個仍在快取");
  await r.getProviders({ q: "a" });
  assert.equal(calls.length, 5, "最舊的 a 已被丟掉");
});

test("getProviders／getProvider：錯誤不快取；404 → value null（不快取）；單一供應商的路徑編碼；同時多個相同請求只送一次", async () => {
  let mode = 503;
  const { r, calls } = reader((url) => {
    if (url.includes("/providers/")) return mode === 404 ? json(404, { error: "provider_not_found" }) : json(200, { address: "0xabc" });
    return mode === 503 ? json(503, {}) : json(200, { data: [{ address: "0x1" }] });
  });
  await assert.rejects(r.getProviders({}), (e) => e.code === "gateway_error" && e.status === 503);
  await assert.rejects(r.getProviders({}), (e) => e.status === 503);
  assert.equal(calls.length, 2, "錯誤不快取");
  mode = 200;
  assert.equal((await r.getProviders({})).data.length, 1);
  mode = 404;
  assert.equal((await r.getProvider("0xabc")).value, null);
  assert.equal((await r.getProvider("0xabc")).value, null);
  assert.equal(calls.filter((c) => c.includes("/providers/0xabc")).length, 2, "404 不快取");
  mode = 200;
  const [x, y] = await Promise.all([r.getProvider("0xdef"), r.getProvider("0xdef")]);
  assert.deepEqual(x, y);
  assert.equal(calls.filter((c) => c.includes("0xdef")).length, 1, "single-flight");
  // 路徑不能被位址字串竄改
  await r.getProvider("../mandates?x=");
  assert.ok(calls[calls.length - 1].endsWith("/providers/..%2Fmandates%3Fx%3D"));
});

test("getProviders：Gateway 回傳的不是預期的形狀（沒有 data）→ 空清單，不拋 TypeError", async () => {
  const { r } = reader(() => json(200, { weird: true }));
  assert.deepEqual((await r.getProviders({})).data, []);
});

test("parseProviderQuery：修剪、空白視為沒有、最多 60 個字元（以 code point 計）、不得含控制字元", () => {
  assert.equal(inputs.parseProviderQuery(undefined), undefined);
  assert.equal(inputs.parseProviderQuery(null), undefined);
  assert.equal(inputs.parseProviderQuery("   "), undefined);
  assert.equal(inputs.parseProviderQuery("  晨星  "), "晨星");
  assert.equal(inputs.parseProviderQuery("x".repeat(60)), "x".repeat(60));
  assert.equal(inputs.parseProviderQuery("😀".repeat(60)), "😀".repeat(60), "code point 計算，不是 UTF-16 長度");
  assert.throws(() => inputs.parseProviderQuery("x".repeat(61)), /at most 60/);
  for (const bad of ["a\nb", "a\u0000b", "\u007f", 123, {}, ["a"]]) assert.throws(() => inputs.parseProviderQuery(bad), (e) => e.code === "BAD_INPUT", String(bad));
});

test("listView：位址不合法的列丟掉、數字欄位不是十進位字串就沒有值（null，不是 0）、meets_min_stake 以服務的下限判斷", () => {
  const good = { address: ethers.Wallet.createRandom().address.toLowerCase(), stakeAmount: "100", isActive: true, endpointUrl: "https://x.example", profile: null };
  const v = providerData.listView(
    [good, { ...good, address: "nope" }, null, "x", { ...good, address: ethers.Wallet.createRandom().address, stakeAmount: "-5", isActive: "yes" }],
    { query: "q", at: 5, minProviderStake: 1000n },
  );
  assert.equal(v.count, 2);
  assert.equal(v.providers[0].address, ethers.getAddress(good.address), "回傳 EIP-55 位址");
  assert.equal(v.providers[0].meets_min_stake, false);
  assert.equal(v.providers[1].stake, null);
  assert.equal(v.providers[1].active, false, "isActive 不是 true 就不當成啟用");
  assert.equal(v.providers[1].meets_min_stake, false);
  assert.equal(v.query, "q");
  assert.equal(v.as_of, new Date(5).toISOString());
});

test("checkProfile：只有簽名出自供應商本人、欄位完全一致才是 verified；沒有 Vault 設定時無法驗證（不回內容）", async () => {
  const w = ethers.Wallet.createRandom();
  const fields = { provider: w.address, name: "N", description: "D", refPrice: "10", priceNote: "", website: "", version: 1, issuedAt: 1 };
  const td = providerProfile.buildProviderProfileTypedData(DOMAIN, fields);
  const signature = await w.signTypedData(td.domain, td.types, td.message);
  const { provider, ...rest } = fields; // eslint-disable-line no-unused-vars
  const prof = { ...rest, signature };

  const ok = providerData.checkProfile(DOMAIN, w.address, prof);
  assert.deepEqual([ok.status, ok.verified], ["verified", true]);
  assert.equal(ok.profile.name, "N");
  // 同一份簽名套在別的供應商位址上不成立
  const other = ethers.Wallet.createRandom().address;
  assert.equal(providerData.checkProfile(DOMAIN, other, prof).status, "invalid_signature");
  // 欄位被改
  assert.equal(providerData.checkProfile(DOMAIN, w.address, { ...prof, version: 2 }).status, "invalid_signature");
  assert.equal(providerData.checkProfile(DOMAIN, w.address, { ...prof, provider: other }).status, "invalid_signature", "Gateway 回傳裡的 provider 欄位不能改變簽署對象");
  // 其他部署（chainId 不同）
  assert.equal(providerData.checkProfile({ ...DOMAIN, chainId: 1 }, w.address, prof).status, "invalid_signature");
  // 缺資料
  assert.equal(providerData.checkProfile(DOMAIN, w.address, null).status, "missing");
  assert.equal(providerData.checkProfile(DOMAIN, w.address, { ...prof, signature: "" }).status, "unsigned");
  assert.equal(providerData.checkProfile(null, w.address, prof).status, "unverifiable");
  assert.equal(providerData.checkProfile(DOMAIN, w.address, [1, 2]).status, "invalid_signature");
  for (const r of [providerData.checkProfile(DOMAIN, other, prof), providerData.checkProfile(null, w.address, prof)]) assert.equal(r.profile, null);
});
