// 供應商商家資料（ProviderProfile）的 Gateway 面
//
// 真實的 anvil（Registry 與 Vault）＋ PostgreSQL ＋ Redis；Gateway 的程式與 Indexer 都沒有 mock：
//   - 供應商以 domain A 簽 ProviderProfile，經 POST /providers/{address}/profile 提交；簽名者必須是供應商本人；
//   - 版本必須恰為現行版本加 1；未註冊的位址被拒；鏡像還沒有該列時改讀鏈上 Registry，讀不到鏈回 503；
//   - GET /providers 帶 profile 與 profileStatus，有資料者在前、q 依名稱搜尋；GET /providers/{address} 回傳簽名，第三方可自行驗證。

"use strict";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { ethers } = require("ethers");
const { setup, teardown, j } = require("./harness");
const pp = require("../../sdk/common/providerProfile");

const USDC = (n) => BigInt(Math.round(n * 1e6));
let env;
let domainCtx;

before(async () => {
  env = await setup();
  domainCtx = { chainId: env.config.chain.chainId, vault: env.config.chain.contracts.vault };
  await env.registerProvider("provider", USDC(100));
  await env.registerProvider("provider2", USDC(150));
  await env.registerProvider("other", USDC(300)); // 質押最高，但沒有商家資料
  await env.sync();
});
after(async () => teardown(env));

const addr = (name) => env.address(name);

/** 商家資料欄位（version 預設 1）；o 可覆寫 */
const fields = (name, o = {}) => ({
  provider: addr(name),
  name: "Alpha Translate",
  description: "Translation API for long documents.",
  refPrice: "2500",
  priceNote: "about 0.0025 USDC per call",
  website: "https://alpha.example/docs",
  version: 1,
  issuedAt: env.clock.nowSec(),
  ...o,
});

/** 簽名（預設由 provider 本人，signWith 可換成別人）並提交；回傳 API 回應 */
async function submit(name, o = {}, { signWith = env.rawWallet(name), path = addr(name), signature } = {}) {
  const f = fields(name, o);
  const td = pp.buildProviderProfileTypedData(domainCtx, f);
  const sig = signature ?? (await signWith.signTypedData(td.domain, td.types, td.message));
  return env.api("POST", `/providers/${path}/profile`, { ...f, signature: sig });
}

const reject = (res, status, code, error) => {
  assert.equal(res.status, status, j(res.body));
  assert.equal(res.body.code, code, j(res.body));
  if (error) assert.equal(res.body.error, error, j(res.body));
};

const list = async (query = "") => {
  const r = await env.api("GET", `/providers${query}`);
  assert.equal(r.status, 200, j(r.body));
  return r.body;
};

test("提交前：列表的每一列 profile 為 null、profileStatus 為 missing；排序依質押由大到小", async () => {
  const body = await list();
  assert.deepEqual(body.data.map((p) => p.address), [addr("other"), addr("provider2"), addr("provider")]);
  for (const p of body.data) {
    assert.equal(p.profile, null);
    assert.equal(p.profileStatus, "missing");
  }
  const d = (await env.api("GET", `/providers/${addr("provider")}`)).body;
  assert.equal(d.profile, null);
  assert.equal(d.profileStatus, "missing");
});

test("已註冊供應商提交第一份：201；詳細頁回傳簽名，第三方可自行驗證；列表不含簽名；稽核紀錄寫入", async () => {
  const f = fields("provider");
  const res = await submit("provider", { issuedAt: f.issuedAt });
  assert.equal(res.status, 201, j(res.body));
  assert.equal(res.body.address, addr("provider"));
  assert.equal(res.body.profile.version, 1);
  assert.equal(res.body.profile.name, "Alpha Translate");

  const d = (await env.api("GET", `/providers/${addr("provider")}`)).body;
  assert.equal(d.profileStatus, "complete");
  assert.equal(d.profile.name, "Alpha Translate");
  assert.equal(d.profile.description, "Translation API for long documents.");
  assert.equal(d.profile.refPrice, "2500");
  assert.equal(d.profile.priceNote, "about 0.0025 USDC per call");
  assert.equal(d.profile.website, "https://alpha.example/docs");
  assert.equal(d.profile.version, 1);
  assert.equal(d.profile.issuedAt, f.issuedAt);
  assert.match(d.profile.signature, /^0x[0-9a-f]{130}$/);
  // 第三方只靠回應內容就能驗證：Gateway 沒有改動任何字元
  const { signature, ...rest } = d.profile;
  assert.equal(pp.verifyProviderProfile(domainCtx, { provider: d.address, ...rest }, signature), true);
  assert.equal(pp.verifyProviderProfile(domainCtx, { provider: d.address, ...rest, name: "Alpha Translate " }, signature), false);
  // 其他欄位沒有被這次寫入影響
  assert.equal(d.endpointUrl, "https://provider.example/api");
  assert.equal(d.isActive, true);

  const row = (await list()).data.find((p) => p.address === addr("provider"));
  assert.equal(row.profileStatus, "complete");
  assert.equal(row.profile.name, "Alpha Translate");
  assert.equal("signature" in row.profile, false, "列表不含簽名");

  const a = await env.prisma.auditLog.findFirst({ where: { action: "PROVIDER_PROFILE_UPDATED", targetId: addr("provider") } });
  assert.ok(a, "稽核紀錄");
  assert.equal(a.actorAddress, addr("provider").toLowerCase());
  assert.equal(a.actorRole, "provider");
});

test("版本：跳號與重送都回 409（expected 為現行版本加 1）；恰為現行版本加 1 才成功；現行資料是最新版", async () => {
  reject(await submit("provider", { version: 3 }), 409, 40914, "version_mismatch");
  const again = await submit("provider", { version: 1 });
  reject(again, 409, 40914);
  assert.equal(again.body.expected, 2);
  // version 0 不合規（簽名端的 SDK 也不會簽它，這裡直接送出）
  const v0 = await env.api("POST", `/providers/${addr("provider")}/profile`, { ...fields("provider", { version: 0 }), signature: "0x" + "11".repeat(65) });
  reject(v0, 400, 40001, "invalid_profile");
  assert.equal(v0.body.path, "version");

  const ok = await submit("provider", { version: 2, description: "Version two", priceNote: "" });
  assert.equal(ok.status, 201, j(ok.body));
  const d = (await env.api("GET", `/providers/${addr("provider")}`)).body;
  assert.equal(d.profile.version, 2);
  assert.equal(d.profile.description, "Version two");
  assert.equal(d.profile.priceNote, "");
  // 每個版本一列
  const rows = await env.prisma.providerProfile.findMany({ where: { address: addr("provider") }, orderBy: { version: "asc" } });
  assert.deepEqual(rows.map((r) => Number(r.version)), [1, 2]);
});

test("並行提交同一版本：只有一個成功，另一個 409", async () => {
  const issuedAt = env.clock.nowSec();
  const rs = await Promise.all([
    submit("provider", { version: 3, name: "Race A", issuedAt }),
    submit("provider", { version: 3, name: "Race B", issuedAt }),
  ]);
  assert.deepEqual(rs.map((r) => r.status).sort(), [201, 409], j(rs.map((r) => r.body)));
  const rows = await env.prisma.providerProfile.findMany({ where: { address: addr("provider"), version: 3n } });
  assert.equal(rows.length, 1);
});

test("簽名：他人簽的被拒（40013）；簽名格式錯誤被拒；欄位被竄改被拒；路徑與 provider 不符被拒", async () => {
  // 以另一個錢包簽，欄位仍寫 provider（冒用）
  reject(await submit("provider2", {}, { signWith: env.rawWallet("other") }), 400, 40013, "bad_signature");
  reject(await submit("provider2", {}, { signature: "0x1234" }), 400, 40013, "bad_signature");
  // 簽名之後改欄位（簽的是別的內容）
  const f = fields("provider2");
  const td = pp.buildProviderProfileTypedData(domainCtx, f);
  const sig = await env.rawWallet("provider2").signTypedData(td.domain, td.types, td.message);
  const tampered = await env.api("POST", `/providers/${addr("provider2")}/profile`, { ...f, name: "Tampered", signature: sig });
  reject(tampered, 400, 40013, "bad_signature");
  // 沒有 signature
  const missing = await env.api("POST", `/providers/${addr("provider2")}/profile`, f);
  reject(missing, 400, 40001, "invalid_profile");
  assert.equal(missing.body.path, "signature");
  // 路徑上是別人的位址：即使簽名是 provider2 本人的也不行
  const wrongPath = await submit("provider2", {}, { path: addr("other") });
  reject(wrongPath, 400, 40001, "invalid_profile");
  assert.equal(wrongPath.body.reason, "provider_mismatch");
  // 路徑不是合法位址
  const badAddr = await env.api("POST", `/providers/0x123/profile`, { ...f, signature: sig });
  reject(badAddr, 400, 40010);
  // 以上都沒有寫入
  assert.equal(await env.prisma.providerProfile.count({ where: { address: addr("provider2") } }), 0);
  // 空的 body
  reject(await env.api("POST", `/providers/${addr("provider2")}/profile`, {}), 400, 40001, "invalid_profile");
});

test("欄位不合規：400 invalid_profile，帶 path 與 reason；伺服器不自動修剪", async () => {
  const cases = [
    [{ name: " Alpha" }, "name", "not_trimmed"],
    [{ name: "" }, "name", "empty"],
    [{ name: "x".repeat(61) }, "name", "too_long"],
    [{ description: "a\u0000b" }, "description", "control_character"],
    [{ description: "a\r\nb" }, "description", "control_character"],
    [{ priceNote: "x".repeat(201) }, "priceNote", "too_long"],
    [{ website: "http://alpha.example" }, "website", "not_https"],
    [{ website: "https://u:p@alpha.example" }, "website", "invalid_url"],
    [{ refPrice: "0" }, "refPrice", "invalid_amount"],
    [{ refPrice: "1000000000001" }, "refPrice", "ref_price_too_large"],
  ];
  for (const [o, path, reasonCode] of cases) {
    // 簽名涵蓋不合規的內容也一樣被拒（格式檢查在簽名之前，不需要有效簽名）
    const res = await env.api("POST", `/providers/${addr("provider2")}/profile`, { ...fields("provider2", o), signature: "0x" + "11".repeat(65) });
    reject(res, 400, 40001, "invalid_profile");
    assert.equal(res.body.path, path, j(res.body));
    assert.equal(res.body.reason, reasonCode, j(res.body));
  }
  // 未知欄位
  const extra = await env.api("POST", `/providers/${addr("provider2")}/profile`, { ...fields("provider2"), tags: ["x"], signature: "0x" + "11".repeat(65) });
  reject(extra, 400, 40001, "invalid_profile");
  assert.equal(extra.body.reason, "unknown_field");
  assert.equal(await env.prisma.providerProfile.count({ where: { address: addr("provider2") } }), 0);
});

test("issuedAt：超過伺服器時間 300 秒被拒（40060）；300 秒以內可以", async () => {
  const now = env.clock.nowSec();
  reject(await submit("provider2", { issuedAt: now + 400 }), 400, 40060, "issued_in_future");
  const ok = await submit("provider2", { issuedAt: now + 200, name: "beta 貝塔 Search", description: "Search API", website: "", priceNote: "", refPrice: "100" });
  assert.equal(ok.status, 201, j(ok.body));
  assert.equal(ok.body.profile.issuedAt, now + 200);
});

test("未註冊的位址：404（40402，provider_not_registered），不寫入", async () => {
  // user 沒有在 Registry 註冊（鏡像沒有、鏈上也沒有）
  const res = await submit("user");
  reject(res, 404, 40402, "provider_not_registered");
  assert.equal(await env.prisma.providerProfile.count({ where: { address: addr("user") } }), 0);
});

test("鏡像還沒有該列：改讀鏈上 Registry 確認（剛註冊、Indexer 尚未追上）；讀不到鏈回 503，不當成通過", async () => {
  // user2 在鏈上註冊，但這裡不跑 Indexer：鏡像沒有這一列
  await env.registerProvider("user2", USDC(100));
  assert.equal(await env.prisma.provider.findUnique({ where: { address: addr("user2") } }), null, "鏡像尚未有列");

  // 讀鏈失敗（eth_call 回錯誤）：不當成通過
  env.faults.rules.push({ method: "eth_call", mode: "error", times: 3 });
  const down = await submit("user2");
  env.faults.rules.length = 0;
  reject(down, 503, 50301);
  assert.equal(await env.prisma.providerProfile.count({ where: { address: addr("user2") } }), 0);

  // 鏈可讀：確認已註冊，成功
  const ok = await submit("user2", { name: "Late Registered" });
  assert.equal(ok.status, 201, j(ok.body));
  assert.equal(await env.prisma.provider.findUnique({ where: { address: addr("user2") } }), null, "仍然沒有鏡像列：提交不依賴鏡像");

  // 詳細頁依鏡像：還沒有列就是 404；現行商家資料端點不依賴鏡像，回剛存的資料與簽名
  reject(await env.api("GET", `/providers/${addr("user2")}`), 404, 40402);
  const cur = await env.api("GET", `/providers/${addr("user2")}/profile`);
  assert.equal(cur.status, 200, j(cur.body));
  assert.deepEqual(Object.keys(cur.body).sort(), ["address", "profile"]);
  assert.equal(cur.body.address, addr("user2"));
  assert.equal(cur.body.profile.name, "Late Registered");
  assert.equal(cur.body.profile.version, 1);
  assert.equal(cur.body.profile.refPrice, "2500");
  assert.equal(cur.body.profile.issuedAt, ok.body.profile.issuedAt);
  assert.match(cur.body.profile.signature, /^0x[0-9a-f]{130}$/);
  const { signature: curSig, ...curRest } = cur.body.profile;
  assert.equal(pp.verifyProviderProfile(domainCtx, { provider: cur.body.address, ...curRest }, curSig), true, "第三方可自行驗證");
  assert.equal(pp.verifyProviderProfile(domainCtx, { provider: cur.body.address, ...curRest, name: "Late Registered!" }, curSig), false);
  // 小寫位址也接受，回應的位址是 EIP-55
  const lower = await env.api("GET", `/providers/${addr("user2").toLowerCase()}/profile`);
  assert.equal(lower.status, 200, j(lower.body));
  assert.equal(lower.body.address, addr("user2"));
  // 鏡像追上之後出現在列表，帶著先前提交的資料
  await env.sync();
  const row = (await list()).data.find((p) => p.address === addr("user2"));
  assert.equal(row.profile.name, "Late Registered");
});

test("GET /providers/{address}/profile：沒有資料時回 200 與 profile: null（不是 404）；位址不合法 400；多個版本時回現行版本，與詳細頁一致", async () => {
  // other 已註冊、沒有商家資料；user 完全不是供應商：這個端點都不回 404
  for (const a of [addr("other"), addr("user")]) {
    const r = await env.api("GET", `/providers/${a}/profile`);
    assert.equal(r.status, 200, j(r.body));
    assert.deepEqual(r.body, { address: a, profile: null });
  }
  reject(await env.api("GET", "/providers/not-an-address/profile"), 400, 40010);

  // provider 前面的測試已提交到版本 3：回現行（version 最大）的一列，內容與詳細頁的 profile 完全相同
  const cur = (await env.api("GET", `/providers/${addr("provider")}/profile`)).body;
  assert.equal(cur.address, addr("provider"));
  assert.ok(cur.profile.version >= 3, j(cur.profile));
  assert.deepEqual(cur.profile, (await env.api("GET", `/providers/${addr("provider")}`)).body.profile);
});

test("GET /providers：有資料者在前、其餘維持質押由大到小；q 依名稱不分大小寫搜尋；分頁", async () => {
  // 現況：user2（質押 100，Late Registered）、provider2（150，beta 貝塔 Search）、provider（100，Race 版本）有資料；other（300）沒有
  const body = await list();
  const order = body.data.map((p) => p.address);
  assert.equal(order.at(-1), addr("other"), "沒有商家資料者排在最後，即使質押最高");
  assert.equal(order[0], addr("provider2"), "有資料者之間依質押由大到小");
  assert.deepEqual(new Set(order.slice(0, 3)), new Set([addr("provider2"), addr("provider"), addr("user2")]));
  assert.equal(body.pagination.totalItems, 4);
  assert.equal(body.data.at(-1).profileStatus, "missing");
  assert.equal(body.data[0].profileStatus, "complete");

  // 現行版本才會被搜到：provider 的現行名稱是 Race A 或 Race B（版本 3），舊名稱 Alpha Translate 不再符合
  assert.equal((await list("?q=alpha")).data.length, 0);
  const cur = (await env.api("GET", `/providers/${addr("provider")}`)).body.profile;
  assert.match(cur.name, /^Race [AB]$/);
  const race = await list("?q=RACE");
  assert.deepEqual(race.data.map((p) => p.address), [addr("provider")]);
  assert.equal(race.pagination.totalItems, 1);

  // 不分大小寫、子字串
  assert.deepEqual((await list("?q=BETA")).data.map((p) => p.address), [addr("provider2")]);
  assert.deepEqual((await list("?q=eta%20")).data.map((p) => p.address), [addr("provider2")]);
  // 中文
  assert.deepEqual((await list(`?q=${encodeURIComponent("貝塔")}`)).data.map((p) => p.address), [addr("provider2")]);
  // 沒有符合
  const none = await list("?q=zzz-no-such");
  assert.deepEqual(none.data, []);
  assert.equal(none.pagination.totalItems, 0);
  // LIKE 萬用字元當成一般字元：% 與 _ 不會符合所有名稱
  assert.equal((await list("?q=%25")).data.length, 0);
  assert.equal((await list("?q=_")).data.length, 0);
  // 空白的 q 視為沒有 q；前後空白被修剪
  assert.equal((await list("?q=%20%20")).pagination.totalItems, 4);
  assert.deepEqual((await list("?q=%20beta%20")).data.map((p) => p.address), [addr("provider2")]);
  // 不合法的 q
  for (const bad of [`?q=${"x".repeat(61)}`, "?q=a&q=b", "?q=a%00b"]) {
    const r = await env.api("GET", `/providers${bad}`);
    reject(r, 400, 40001);
  }

  // 分頁沿用既有的 _pagination
  const p1 = await list("?pageSize=2&page=1");
  const p2 = await list("?pageSize=2&page=2");
  assert.equal(p1.pagination.totalItems, 4);
  assert.equal(p1.pagination.totalPages, 2);
  assert.deepEqual([...p1.data, ...p2.data].map((p) => p.address), order);
});

test("停用的供應商不在列表中；已保存的商家資料不受影響（詳細頁仍可讀）", async () => {
  await env.send(env.contracts(env.wallets.provider2).registry.initiateUnstake());
  await env.sync();
  const body = await list();
  assert.equal(body.data.some((p) => p.address === addr("provider2")), false);
  assert.equal(body.pagination.totalItems, 3);
  const d = await env.api("GET", `/providers/${addr("provider2")}`);
  assert.equal(d.status, 200);
  assert.equal(d.body.profile.name, "beta 貝塔 Search");
  // 搜尋也不會列出停用者
  assert.equal((await list("?q=beta")).data.length, 0);
});
