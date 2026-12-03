// 支出委託的 Gateway 面（AGENT_MANDATE_PLAN_2026-12 第 5 節；AC-2、AC-4、AC-5、AC-10、AC-14、AC-15 的 Gateway 項目）
//
// 真實的 anvil（Vault 含委託）＋ PostgreSQL ＋ Redis；Gateway 的程式、Indexer 與 gaslessRelayer 都沒有 mock：
//   - 登記與撤銷經 POST /mandates/register、/mandates/revoke 受理，由 gaslessRelayer 送出交易，Indexer 依事件更新 SpendingMandate 鏡像；
//   - 政策經 POST /policies 上傳，簽發時由 Gateway 執行（允許清單、每小時張數）；
//   - 委派金鑰簽的 LockAuthorization 經 /auth/macaroon/prepare 與 /auth/macaroon 簽發，額度以 used + open + maxCap ≤ totalCap 控制；
//   - 撤銷後簽發被拒（簽發前讀鏈上 latest），/x402/verify 回報 payer、signer 與撤銷狀態。
//
// 每個測試用自己的委託（新的委派金鑰、不同的 salt），彼此的額度與政策互不干擾。

"use strict";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const { ethers } = require("ethers");
const { setup, teardown, j } = require("./harness");

const USDC = (n) => BigInt(Math.round(n * 1e6));
let env;
let gw; // gaslessRelayer worker
let owner; // 擁有者（外部錢包）的 ethers Wallet
const rid = () => ethers.hexlify(crypto.randomBytes(32));

before(async () => {
  env = await setup();
  gw = require("../../src/workers/gaslessRelayer");
  owner = env.rawWallet("user");
  await env.registerProvider("provider", 100_000000n);
  await env.registerProvider("provider2", 100_000000n);
  await env.mintAndDeposit("user", USDC(1000));
  await env.sync();
});
after(async () => teardown(env));

const addr = (name) => env.address(name);
const chainNow = async () => (await env.provider.getBlock("latest")).timestamp;
const reject = (res, status, error) => {
  assert.equal(res.status, status, j(res.body));
  if (error) assert.equal(res.body.error, error, j(res.body));
};

/** 新的委託：新的委派金鑰、兩份簽名；o 可覆寫欄位 */
async function newMandate(o = {}) {
  const delegate = ethers.Wallet.createRandom();
  const now = await chainNow();
  const m = {
    owner: owner.address,
    delegate: delegate.address,
    maxPerLock: USDC(5),
    totalCap: USDC(20),
    validAfter: now - 120,
    expiresAt: now + 7 * 86400,
    registerBy: now + 3600,
    salt: rid(),
    ...o,
  };
  const hash = env.eip712.mandateHash(m);
  const td = env.eip712.buildSpendingMandateTypedData(m);
  const ownerSignature = await owner.signTypedData(td.domain, td.types, td.message);
  const dd = env.eip712.buildDelegateAcceptanceTypedData(hash);
  const delegateSignature = await delegate.signTypedData(dd.domain, dd.types, dd.message);
  const rd = env.eip712.buildRevokeMandateTypedData(m);
  const revokeSignature = await owner.signTypedData(rd.domain, rd.types, rd.message);
  const body = (x) => ({ ...x, mandate: Object.fromEntries(Object.entries(m).map(([k, v]) => [k, typeof v === "bigint" ? v.toString() : v])) });
  return { m, hash, delegate, ownerSignature, delegateSignature, revokeSignature, registerBody: body({ ownerSignature, delegateSignature }), revokeBody: body({ ownerSignature: revokeSignature }) };
}

/** 讓 gaslessRelayer 處理到該請求結案（CONFIRMED）；回傳 /gasless/requests/{id} 的內容 */
async function relayDone(relayId, want = "CONFIRMED") {
  let last;
  for (let i = 0; i < 20; i++) {
    await gw.runOnce();
    last = (await env.api("GET", `/gasless/requests/${relayId}`)).body;
    if (last.status === want) return last;
    if (["FAILED", "EXPIRED", "CANCELLED"].includes(last.status) && last.status !== want) throw new Error(`relay ${relayId} ended as ${last.status}: ${last.lastError}`);
  }
  throw new Error(`relay ${relayId} did not reach ${want}: ${j(last)}`);
}

/** 經 API 登記並等鏡像（Indexer 依 finality 套用事件）；回傳委託（含 delegate 錢包） */
async function registered(o = {}) {
  const md = await newMandate(o);
  const r = await env.api("POST", "/mandates/register", md.registerBody);
  assert.equal(r.status, 202, j(r.body));
  assert.equal(r.body.mandateHash, md.hash);
  await relayDone(r.body.relayId);
  await env.sync();
  return md;
}

/** 擁有者簽名的政策；version 預設 1。providers 預設 [provider] */
async function uploadPolicy(md, { version = 1, providers = [addr("provider")], extra = {}, signer = owner, issuedAt } = {}) {
  const policy = { owner: owner.address, mandateHash: md.hash, version, issuedAt: issuedAt ?? env.clock.nowSec(), allowedProviders: providers, maxIssuedPerHour: 50, maxIssuedPerProviderPerHour: 50, ...extra };
  const agentPolicy = require("../../sdk/common/agentPolicy");
  const td = agentPolicy.buildPolicyTypedData({ chainId: env.config.chain.chainId, vault: env.config.chain.contracts.vault }, policy);
  const signature = await signer.signTypedData(td.domain, td.types, td.message);
  return env.api("POST", "/policies", { policy, signature });
}

/** 委派金鑰簽的憑證：prepare（user = 擁有者）→ 委派金鑰簽名 → issue */
async function issueDelegated(md, providerName, maxCap, { ttl = 600, signWith = md.delegate } = {}) {
  const prep = await env.api("POST", "/auth/macaroon/prepare", { userAddress: owner.address, providerAddress: addr(providerName), maxCapAmount: String(maxCap), ttlSeconds: ttl });
  if (prep.status !== 200) return { prep, res: prep };
  const td = prep.body.typedData;
  const sig = await signWith.signTypedData(td.domain, td.types, td.message);
  const res = await env.api("POST", "/auth/macaroon", { lockAuthorization: prep.body.lockAuthorization, userSignature: sig });
  return { prep, res, sig, uuid: prep.body.macaroonUuid, auth: prep.body.lockAuthorization };
}

const view = async (md) => (await env.api("GET", `/mandates/${md.hash}`)).body;

test("登記：經 POST /mandates/register 代送；RelayRequest 走完 → Indexer 鏡像 registered；重送冪等；GET 讀得到兩份簽名", async () => {
  const md = await newMandate();
  const r = await env.api("POST", "/mandates/register", md.registerBody);
  assert.equal(r.status, 202, j(r.body));
  assert.equal(r.body.status, "QUEUED");
  assert.ok(r.body.relayId);
  // 冪等：同一份委託重送回傳同一列
  const again = await env.api("POST", "/mandates/register", md.registerBody);
  assert.equal(again.status, 202);
  assert.equal(again.body.relayId, r.body.relayId);
  assert.equal(again.body.replay, true);

  const done = await relayDone(r.body.relayId);
  assert.equal(done.kind, "MANDATE_REGISTER");
  assert.equal(done.mandate.mandateHash, md.hash);
  assert.ok(done.txHash);
  assert.equal(await env.contracts(env.provider).vault.getDelegateMandate(md.delegate.address), md.hash, "鏈上已登記");

  await env.sync();
  const v = await view(md);
  assert.equal(v.registered, true);
  assert.equal(v.owner, owner.address);
  assert.equal(v.delegate, md.delegate.address);
  assert.equal(v.totalCap, USDC(20).toString());
  assert.equal(v.maxPerLock, USDC(5).toString());
  assert.equal(v.used, "0");
  assert.equal(v.open, "0");
  assert.equal(v.remaining, USDC(20).toString());
  assert.equal(v.revokedAt, null);
  assert.equal(v.policy, null);
  assert.equal(v.registerTxHash, done.txHash);
  assert.equal(v.ownerSignature, md.ownerSignature, "兩份簽名由登記交易的 calldata 解出");
  assert.equal(v.delegateSignature, md.delegateSignature);
  assert.ok(v.registerBlock > 0);

  const list = await env.api("GET", `/mandates?owner=${owner.address}`);
  assert.equal(list.status, 200);
  assert.ok(list.body.mandates.some((x) => x.mandateHash === md.hash && x.registered));
  // 鏈上已登記（含自己送出的）：不再代送
  const third = await env.api("POST", "/mandates/register", { ...md.registerBody, mandate: { ...md.registerBody.mandate } });
  assert.equal(third.status, 202, "同一列仍在，冪等回傳既有請求");
});

test("登記的拒絕：欄位、時間、簽名、委派金鑰已使用、已撤銷", async () => {
  const md = await newMandate();
  const post = (b) => env.api("POST", "/mandates/register", b);

  let r = await post({ ...md.registerBody, mandate: { ...md.registerBody.mandate, delegate: owner.address } });
  reject(r, 400, "invalid_mandate");
  assert.equal(r.body.reason, "delegate_is_owner");
  r = await post({ ...md.registerBody, mandate: { ...md.registerBody.mandate, maxPerLock: "0" } });
  assert.equal(r.body.reason, "max_per_lock_zero");
  r = await post({ ...md.registerBody, mandate: { ...md.registerBody.mandate, maxPerLock: USDC(30).toString() } });
  assert.equal(r.body.reason, "max_per_lock_above_total_cap");
  r = await post({ ...md.registerBody, mandate: "nope" });
  reject(r, 400, "invalid_mandate");

  // 時間：registerBy 已過、已到期、期間超過 30 天
  const now = await chainNow();
  for (const [o, reason] of [
    [{ registerBy: now - 10 }, "register_by_passed"],
    [{ validAfter: now - 7200, expiresAt: now - 3600, registerBy: now + 3600 }, "expired"],
    [{ expiresAt: now + 31 * 86400 }, "duration_too_long"],
    [{ registerBy: now + 5 }, "register_by_too_soon"],
  ]) {
    const x = await newMandate(o);
    r = await post(x.registerBody);
    reject(r, 400, "invalid_mandate");
    assert.equal(r.body.reason, reason, j(r.body));
  }

  // 簽名：擁有者簽名被換成別人、委派簽名被換成別人
  const other = ethers.Wallet.createRandom();
  const td = env.eip712.buildSpendingMandateTypedData(md.m);
  r = await post({ ...md.registerBody, ownerSignature: await other.signTypedData(td.domain, td.types, td.message) });
  reject(r, 400, "bad_signature");
  const dd = env.eip712.buildDelegateAcceptanceTypedData(md.hash);
  r = await post({ ...md.registerBody, delegateSignature: await other.signTypedData(dd.domain, dd.types, dd.message) });
  reject(r, 400, "bad_signature");
  r = await post({ ...md.registerBody, delegateSignature: "0x1234" });
  reject(r, 400, "bad_signature");
  assert.equal(await env.prisma.relayRequest.count({ where: { account: owner.address, authNonce: md.hash } }), 0, "被拒的請求不建立任何代送");

  // 委派金鑰已登記給另一份委託（一把金鑰只能登記一次）
  const first = await registered();
  const dup = await newMandate({ salt: rid() });
  // 以第一份委託的委派金鑰重新簽一份委託
  const m2 = { ...dup.m, delegate: first.delegate.address };
  const h2 = env.eip712.mandateHash(m2);
  const td2 = env.eip712.buildSpendingMandateTypedData(m2);
  const dd2 = env.eip712.buildDelegateAcceptanceTypedData(h2);
  r = await post({
    mandate: Object.fromEntries(Object.entries(m2).map(([k, v]) => [k, typeof v === "bigint" ? v.toString() : v])),
    ownerSignature: await owner.signTypedData(td2.domain, td2.types, td2.message),
    delegateSignature: await first.delegate.signTypedData(dd2.domain, dd2.types, dd2.message),
  });
  reject(r, 409, "delegate_used");

  // 尚未登記就先撤銷的委託，不能再登記
  const doomed = await newMandate();
  const rv = await env.api("POST", "/mandates/revoke", doomed.revokeBody);
  assert.equal(rv.status, 202, j(rv.body));
  await relayDone(rv.body.relayId);
  r = await post(doomed.registerBody);
  reject(r, 409, "mandate_revoked");
});

test("撤銷（未登記的委託也可以）：鏡像出現「未登記」的列；重送冪等；鏈上已撤銷時回 200 alreadyRevoked", async () => {
  const md = await newMandate();
  const bad = await env.api("POST", "/mandates/revoke", { ...md.revokeBody, ownerSignature: md.ownerSignature }); // 簽的是 SpendingMandate，不是 RevokeMandate
  reject(bad, 400, "bad_signature");
  const r = await env.api("POST", "/mandates/revoke", md.revokeBody);
  assert.equal(r.status, 202, j(r.body));
  const same = await env.api("POST", "/mandates/revoke", md.revokeBody);
  assert.equal(same.body.relayId, r.body.relayId);
  const done = await relayDone(r.body.relayId);
  assert.equal(done.kind, "MANDATE_REVOKE");
  assert.ok((await env.read.vault.getMandateRevokedAt(md.hash)) > 0n);

  await env.sync();
  const list = await env.api("GET", `/mandates?owner=${owner.address}`);
  const row = list.body.mandates.find((x) => x.mandateHash === md.hash);
  assert.ok(row, "尚未登記就被撤銷的雜湊也列出");
  assert.equal(row.registered, false);
  assert.ok(row.revokedAt > 0);
  assert.equal(row.totalCap, null);
  assert.equal(row.remaining, null);

  // 鏈上已撤銷：不再代送（但這份請求還在，冪等回傳既有列）；另一份新簽名的撤銷（換 salt 即換雜湊）仍可
  const fresh = await newMandate();
  const x = await env.api("POST", "/mandates/revoke", fresh.revokeBody);
  assert.equal(x.status, 202);
  await relayDone(x.body.relayId);
  await env.prisma.relayRequest.deleteMany({ where: { authNonce: fresh.hash } }); // 模擬「鏈上已撤銷、Gateway 沒有紀錄」（例如擁有者自己送的）
  const y = await env.api("POST", "/mandates/revoke", fresh.revokeBody);
  assert.equal(y.status, 200, j(y.body));
  assert.equal(y.body.alreadyRevoked, true);
  assert.equal(y.body.relayId, null);
});

test("政策：沒有政策拒絕簽發；上傳、讀回；版本規則；錯誤簽名；未登記的委託", async () => {
  const md = await registered();
  // 沒有政策
  let r = await issueDelegated(md, "provider", USDC(1));
  reject(r.res, 403, "policy_missing");

  // 未登記的委託（只有雜湊）不能上傳政策
  const ghost = await newMandate();
  reject(await uploadPolicy(ghost), 404, "mandate_not_found");

  // 第一份：version 1
  const up = await uploadPolicy(md);
  assert.equal(up.status, 201, j(up.body));
  assert.equal(up.body.version, 1);
  const got = await env.api("GET", `/policies/${md.hash}`);
  assert.equal(got.status, 200);
  assert.equal(got.body.policyHash, up.body.policyHash);
  assert.deepEqual(got.body.policy.allowedProviders, [addr("provider")]);
  assert.equal(ethers.verifyTypedData(got.body.typedData.domain, got.body.typedData.types, got.body.typedData.message, got.body.signature), owner.address);
  assert.equal((await view(md)).policy.version, 1);
  assert.equal((await env.api("GET", `/policies/${md.hash}?version=1`)).status, 200);
  reject(await env.api("GET", `/policies/${md.hash}?version=9`), 404, "not_found");
  reject(await env.api("GET", `/policies/0x${"cd".repeat(32)}`), 404, "not_found");

  // 版本規則（AC-15）：必須是現行版本 + 1；跳號、重複、很大的版本都被拒，現行版本不變
  for (const v of [1, 3, 99, Number.MAX_SAFE_INTEGER]) {
    r = await uploadPolicy(md, { version: v });
    reject(r, 409, "version_mismatch");
    assert.equal(r.body.expected, 2);
  }
  // issuedAt 在未來（AC-10）
  reject(await uploadPolicy(md, { version: 2, issuedAt: env.clock.nowSec() + 600 }), 400, "issued_in_future");
  // 別人簽的
  reject(await uploadPolicy(md, { version: 2, signer: ethers.Wallet.createRandom() }), 401, "bad_signature");
  // 未知欄位
  r = await env.api("POST", "/policies", { policy: { owner: owner.address, mandateHash: md.hash, version: 2, issuedAt: env.clock.nowSec(), agentId: "x" }, signature: "0x" });
  reject(r, 400, "invalid_policy");
  assert.equal(r.body.path, "agentId");
  // 被拒的上傳之後，現行版本仍是 1，version 2 仍可上傳
  assert.equal((await uploadPolicy(md, { version: 2 })).status, 201);
});

test("政策執行：允許清單外的供應商被拒；允許清單內成功並記錄委託與簽名者；每小時簽發張數上限", async () => {
  const md = await registered();
  reject((await uploadPolicy(md, { providers: [addr("provider")], extra: { maxIssuedPerHour: 3, maxIssuedPerProviderPerHour: 2 } })), 201);

  // 供應商不在允許清單
  let r = await issueDelegated(md, "provider2", USDC(1));
  reject(r.res, 403, "provider_not_allowed");

  r = await issueDelegated(md, "provider", USDC(1));
  assert.equal(r.res.status, 200, j(r.res.body));
  assert.equal(r.res.body.delegated, true);
  assert.equal(r.res.body.signer, md.delegate.address);
  assert.equal(r.res.body.mandateHash, md.hash);
  assert.equal(r.res.body.lockAuthorization.user, owner.address, "付款人（auth.user）是擁有者");
  const t = await env.ticket(r.uuid);
  assert.equal(t.status, "LOCKED");
  assert.equal(t.mandateHash, md.hash);
  assert.equal(t.signerAddress, md.delegate.address);
  const audit = await env.prisma.auditLog.findFirst({ where: { targetId: r.uuid, action: "LOCK_AUTH_ISSUED" } });
  assert.equal(audit.details.delegated, true);
  assert.equal(audit.details.signer, md.delegate.address);

  // 對同一個供應商的上限（2）：第二張可以，第三張 policy_rate_limited
  assert.equal((await issueDelegated(md, "provider", USDC(1))).res.status, 200);
  r = await issueDelegated(md, "provider", USDC(1));
  reject(r.res, 429, "policy_rate_limited");
  assert.equal(r.res.body.scope, "provider");

  // 緊急停用（AC-5）：版本 + 1、允許清單清空 → 立即生效，不需要任何鏈上交易
  assert.equal((await uploadPolicy(md, { version: 2, providers: [], extra: { maxIssuedPerHour: 50, maxIssuedPerProviderPerHour: 50 } })).status, 201);
  r = await issueDelegated(md, "provider", USDC(1));
  reject(r.res, 403, "provider_not_allowed");
  // 恢復後（版本 3）再次可簽發
  assert.equal((await uploadPolicy(md, { version: 3, providers: [addr("provider")], extra: { maxIssuedPerHour: 50, maxIssuedPerProviderPerHour: 50 } })).status, 201);
  assert.equal((await issueDelegated(md, "provider", USDC(1))).res.status, 200);
});

test("AC-4 額度：並行簽發不超過 totalCap（used + open + maxCap ≤ totalCap）；額度不足回 403 mandate_quota_exceeded；沒有死結", async () => {
  const md = await registered({ maxPerLock: USDC(5), totalCap: USDC(20) });
  assert.equal((await uploadPolicy(md)).status, 201);
  // 8 個並行的簽發，每張上限 5：只有 4 張放得下
  const results = await Promise.all(Array.from({ length: 8 }, () => issueDelegated(md, "provider", USDC(5))));
  const ok = results.filter((r) => r.res.status === 200);
  const denied = results.filter((r) => r.res.status !== 200);
  assert.equal(ok.length, 4, j(results.map((r) => [r.res.status, r.res.body.error || r.res.body.code])));
  for (const d of denied) reject(d.res, 403, "mandate_quota_exceeded");

  const v = await view(md);
  assert.equal(v.open, USDC(20).toString());
  assert.equal(v.used, "0");
  assert.equal(v.remaining, "0");
  assert.ok(BigInt(v.used) + BigInt(v.open) <= BigInt(v.totalCap));
  // 被拒的簽發沒有留下 LOCKED 憑證，也沒有動帳本
  assert.equal(await env.prisma.macaroonTicket.count({ where: { mandateHash: md.hash, status: "LOCKED" } }), 4);
});

test("額度占用的定義：LOCKED 與未上鏈的 SETTLED（含回報 0）計入；EXPIRED／VOID／POSTED 與已釋放者不計；單張上限與期限", async () => {
  const md = await registered({ maxPerLock: USDC(5), totalCap: USDC(30) });
  assert.equal((await uploadPolicy(md)).status, 201);
  const a = await issueDelegated(md, "provider", USDC(5));
  const b = await issueDelegated(md, "provider", USDC(5));
  const c = await issueDelegated(md, "provider", USDC(5));
  const d = await issueDelegated(md, "provider", USDC(5));
  for (const x of [a, b, c, d]) assert.equal(x.res.status, 200, j(x.res.body));
  let v = await view(md);
  assert.equal(v.open, USDC(20).toString());
  assert.equal(v.openZeroReport, "0");

  // a：回報 0（SETTLED、onChainStatus NONE）仍占用額度，並計入 openZeroReport
  const rep = await env.report("provider", a.uuid, a.res.body.macaroonIdHash, 0);
  assert.equal(rep.status, 200, j(rep.body));
  v = await view(md);
  assert.equal(v.open, USDC(20).toString(), "回報 0 在釋放之前仍占用 maxCap");
  assert.equal(v.openZeroReport, USDC(5).toString());

  // 已釋放（mandateReleasedAt）、POSTED、EXPIRED／VOID 都結案：不再占用
  await env.prisma.macaroonTicket.update({ where: { macaroonId: a.uuid }, data: { mandateReleasedAt: new Date() } });
  await env.prisma.macaroonTicket.update({ where: { macaroonId: b.uuid }, data: { status: "SETTLED", onChainStatus: "POSTED", actualAmount: 1000000n } });
  await env.prisma.macaroonTicket.update({ where: { macaroonId: c.uuid }, data: { status: "EXPIRED" } });
  v = await view(md);
  assert.equal(v.open, USDC(5).toString(), "只剩 d（LOCKED）");
  assert.equal(v.openZeroReport, "0");
  assert.equal(v.remaining, USDC(25).toString());
  await env.prisma.macaroonTicket.update({ where: { macaroonId: d.uuid }, data: { status: "SETTLED", onChainStatus: "QUEUED", actualAmount: 2000000n } });
  assert.equal((await view(md)).open, USDC(5).toString(), "SETTLED 而尚未上鏈（QUEUED）仍占用");

  // 鏡像 used 追上時 remaining 保留負值，不截斷成 0：把 used 直接設得比 totalCap 還大（模擬鏡像與帳本不同步）
  await env.prisma.spendingMandate.update({ where: { mandateHash: md.hash }, data: { used: USDC(40).toString() } });
  v = await view(md);
  assert.equal(v.remaining, (USDC(30) - USDC(40) - USDC(5)).toString());
  assert.ok(BigInt(v.remaining) < 0n);
  const e = await issueDelegated(md, "provider", USDC(1));
  reject(e.res, 403, "mandate_quota_exceeded");
  assert.equal(e.res.body.remaining, v.remaining);
  await env.prisma.spendingMandate.update({ where: { mandateHash: md.hash }, data: { used: "0" } });

  // 單張上限：maxCap > maxPerLock
  const big = await issueDelegated(md, "provider", USDC(5) + 1n);
  reject(big.res, 400, "mandate_invalid");
  assert.equal(big.res.body.reason, "cap_per_lock");
});

test("簽名者與 TTL：非委派金鑰的簽名維持原本的錯誤；委託憑證 TTL 上限 900 秒", async () => {
  const md = await registered();
  assert.equal((await uploadPolicy(md)).status, 201);
  const stranger = ethers.Wallet.createRandom();
  const r = await issueDelegated(md, "provider", USDC(1), { signWith: stranger });
  assert.equal(r.res.status, 400);
  assert.equal(r.res.body.code, 40017, "INVALID_LOCK_AUTH");
  const long = await issueDelegated(md, "provider", USDC(1), { ttl: 901 });
  assert.equal(long.res.status, 400, j(long.res.body));
  assert.match(long.res.body.message, /DELEGATED_MAX_TTL/);
  assert.equal((await issueDelegated(md, "provider", USDC(1), { ttl: 900 })).res.status, 200);
  // 擁有者自己簽的憑證完全不受委託約束
  const own = await env.issue("user", "provider", USDC(1));
  assert.equal(own.res.status, 200, j(own.res.body));
  assert.equal(own.res.body.delegated, undefined);
  assert.equal((await env.ticket(own.uuid)).mandateHash, null);
});

test("時間：validAfter 尚未到 → 409 mandate_not_yet_valid", async () => {
  const now = await chainNow();
  const md = await registered({ validAfter: now + 1800, expiresAt: now + 86400 });
  assert.equal((await uploadPolicy(md)).status, 201);
  const r = await issueDelegated(md, "provider", USDC(1));
  reject(r.res, 409, "mandate_not_yet_valid");
});

test("暫停：pausedReason 與 MANDATE_LEDGER_BEHIND hold 只停止委託簽發，擁有者自己簽的憑證不受影響", async () => {
  const md = await registered();
  assert.equal((await uploadPolicy(md)).status, 201);
  await env.prisma.spendingMandate.update({ where: { mandateHash: md.hash }, data: { pausedReason: "ledger_below_chain" } });
  let r = await issueDelegated(md, "provider", USDC(1));
  reject(r.res, 409, "mandate_paused");
  assert.equal((await view(md)).pausedReason, "ledger_below_chain");
  await env.prisma.spendingMandate.update({ where: { mandateHash: md.hash }, data: { pausedReason: null } });
  assert.equal((await issueDelegated(md, "provider", USDC(1))).res.status, 200);

  const hold = await env.prisma.reconciliationHold.create({ data: { chainId: env.config.chain.chainId, account: "*", kind: "MANDATE_LEDGER_BEHIND", detail: { test: true } } });
  r = await issueDelegated(md, "provider", USDC(1));
  reject(r.res, 409, "mandate_paused");
  assert.equal(r.res.body.reason, "MANDATE_LEDGER_BEHIND");
  const own = await env.issue("user", "provider", USDC(1));
  assert.equal(own.res.status, 200, "擁有者自己簽的憑證不受 MANDATE_LEDGER_BEHIND 影響：" + j(own.res.body));
  await env.prisma.reconciliationHold.update({ where: { id: hold.id }, data: { clearedAt: new Date() } });
  assert.equal((await issueDelegated(md, "provider", USDC(1))).res.status, 200);
});

test("AC-2 撤銷：撤銷上鏈後簽發立即被拒（簽發前讀鏈上 latest，鏡像還沒更新也一樣）；/x402/verify 回報 payer、signer 與撤銷", async () => {
  const md = await registered();
  assert.equal((await uploadPolicy(md)).status, 201);
  const cred = await issueDelegated(md, "provider", USDC(2));
  assert.equal(cred.res.status, 200);

  // /x402/verify：付款人是擁有者，signer 是委派金鑰
  const credential = require("../../src/core/credential");
  const requirements = { scheme: credential.SCHEME, network: env.config.chain.caip2, asset: env.manifest.contracts.usdc, payTo: addr("provider"), amount: "1000" };
  let v = await env.api("POST", "/x402/verify", { paymentPayload: cred.res.body.paymentPayload, paymentRequirements: requirements });
  assert.equal(v.status, 200, j(v.body));
  assert.equal(v.body.isValid, true, j(v.body));
  assert.equal(v.body.payer, owner.address);
  assert.equal(v.body.signer, md.delegate.address);
  assert.equal(v.body.delegated, true);
  assert.equal(v.body.extra.commitmentId, cred.uuid);

  // 已簽發憑證的 settle 仍冪等（回傳既有的圈存，沒有新的簽發）；沒有第二張憑證
  const settleAgain = await env.api("POST", "/x402/settle", { paymentPayload: cred.res.body.paymentPayload, paymentRequirements: requirements });
  assert.equal(settleAgain.body.success, true, j(settleAgain.body));
  assert.equal(settleAgain.body.extensions.commitmentId, cred.uuid);
  assert.equal(await env.prisma.macaroonTicket.count({ where: { mandateHash: md.hash } }), 1);

  // /x402/settle 不簽發委託憑證：未經 prepare 的委派簽名被拒（verify 先擋下，回 invalid_signature）
  const prep = await env.api("POST", "/auth/macaroon/prepare", { userAddress: owner.address, providerAddress: addr("provider"), maxCapAmount: "1000000" });
  const td = prep.body.typedData;
  const sig = await md.delegate.signTypedData(td.domain, td.types, td.message);
  const settle = await env.api("POST", "/x402/settle", {
    paymentPayload: { x402Version: 2, accepted: requirements, payload: { authorization: prep.body.lockAuthorization, signature: sig } },
    paymentRequirements: requirements,
  });
  assert.equal(settle.body.success, false, j(settle.body));
  assert.equal(settle.body.errorReason, "invalid_signature");
  assert.equal(await env.prisma.macaroonTicket.count({ where: { macaroonIdHash: prep.body.lockAuthorization.macaroonId, status: "LOCKED" } }), 0);

  // 撤銷（經 API 代送）。簽發在鏈上撤銷生效後立即被拒：不等 Indexer 更新鏡像
  const rv = await env.api("POST", "/mandates/revoke", md.revokeBody);
  assert.equal(rv.status, 202, j(rv.body));
  await relayDone(rv.body.relayId);
  assert.equal((await view(md)).revokedAt, null, "鏡像還沒更新（Indexer 依 finality 套用）");
  const after = await issueDelegated(md, "provider", USDC(1));
  reject(after.res, 409, "mandate_revoked");
  assert.ok(after.res.body.revokedAt > 0);
  assert.equal(await env.prisma.macaroonTicket.count({ where: { mandateHash: md.hash, status: "LOCKED" } }), 1, "被拒的簽發沒有圈存");

  // 鏡像追上後：GET 顯示撤銷；verify 回 mandate_revoked（已簽發的憑證在鏈上仍可依界線結算，但 Gateway 不再附署新的）
  await env.sync();
  assert.ok((await view(md)).revokedAt > 0);
  v = await env.api("POST", "/x402/verify", { paymentPayload: cred.res.body.paymentPayload, paymentRequirements: requirements });
  assert.equal(v.body.isValid, false);
  assert.equal(v.body.invalidReason, "mandate_revoked");
  assert.equal(v.body.payer, owner.address);
  const again = await issueDelegated(md, "provider", USDC(1));
  reject(again.res, 409, "mandate_revoked");
});

test("撤銷狀態讀不到時（RPC 故障）：委託簽發失敗回 503 mandate_status_unavailable，不簽發；擁有者自己簽的憑證不受影響", async () => {
  const md = await registered();
  assert.equal((await uploadPolicy(md)).status, 201);
  env.faults.rules.push({ method: "eth_call", mode: "error", times: 1000 });
  try {
    const r = await issueDelegated(md, "provider", USDC(1));
    reject(r.res, 503, "mandate_status_unavailable");
  } finally {
    env.faults.rules.length = 0;
  }
  assert.equal(await env.prisma.macaroonTicket.count({ where: { mandateHash: md.hash, status: "LOCKED" } }), 0);
  assert.equal((await issueDelegated(md, "provider", USDC(1))).res.status, 200, "RPC 恢復後可簽發");
});

test("代送的預算與排隊上限：每日全體預算用完回 429 relay_limit_reached（不建立請求、不佔名額）；FAILED 的請求可重新排入", async () => {
  const cfg = env.config.mandate.relay;
  const saved = cfg.dailyTxBudget;
  const md = await newMandate();
  cfg.dailyTxBudget = 0;
  try {
    const r = await env.api("POST", "/mandates/register", md.registerBody);
    assert.equal(r.status, 429, j(r.body));
    assert.equal(r.body.code, 42902);
    assert.equal(await env.prisma.relayRequest.count({ where: { authNonce: md.hash } }), 0);
  } finally {
    cfg.dailyTxBudget = saved;
  }
  const ok = await env.api("POST", "/mandates/register", md.registerBody);
  assert.equal(ok.status, 202, j(ok.body));
  // 模擬鏈上拒絕後的 FAILED，再送一次：同一列重新排入（不需要重簽）
  await env.prisma.relayRequest.update({ where: { id: ok.body.relayId }, data: { status: "FAILED", lastError: "test", budgetRefunded: true } });
  const re = await env.api("POST", "/mandates/register", md.registerBody);
  assert.equal(re.status, 202, j(re.body));
  assert.equal(re.body.relayId, ok.body.relayId);
  assert.equal(re.body.status, "QUEUED");
  await relayDone(ok.body.relayId);
  await env.sync();
  assert.equal((await view(md)).registered, true);
});

test("鏡像的已用額度：Vault 結算委託憑證後 used 與 open 一起更新，兩者合計不超過 totalCap", async () => {
  const md = await registered({ maxPerLock: USDC(5), totalCap: USDC(10) });
  assert.equal((await uploadPolicy(md)).status, 201);
  const c = await issueDelegated(md, "provider", USDC(4));
  assert.equal(c.res.status, 200, j(c.res.body));
  const rep = await env.report("provider", c.uuid, c.res.body.macaroonIdHash, 3_000000n);
  assert.equal(rep.status, 200, j(rep.body));
  // 結算前：SETTLED 尚未上鏈，仍占用 maxCap（4），used 為 0
  let v = await view(md);
  assert.equal(v.used, "0");
  assert.equal(v.open, USDC(4).toString());
  await env.workers.settlement.runOnce();
  await env.sync();
  v = await view(md);
  const spent = await env.read.vault.getMandateSpent(md.hash);
  assert.ok(spent > 0n, "鏈上已用額度增加");
  assert.equal(v.used, spent.toString(), "鏡像 = 鏈上 mandateSpent");
  assert.equal(v.open, "0", "POSTED 後不再占用");
  assert.equal(v.remaining, (USDC(10) - spent).toString());
  await env.assertReconciled(assert);
});
