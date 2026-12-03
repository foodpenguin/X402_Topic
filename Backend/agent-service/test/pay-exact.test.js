// test/pay-exact.test.js
// pay_x402（exact）：款項從擁有者的錢包出，一律要擁有者簽 EIP-3009。
//   服務端的核對：收款地址與金額重新探測、nonce 綁定、SDK 的 submitExact 逐欄核對；沒有簽名就沒有付款。

"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { ethers } = require("ethers");
const { startPayEnv, consoleApprove, waitStatus, PRICE } = require("./pay-helpers");

const callExact = (m, env, extra = {}) => m.call("pay_x402", { url: `${env.exact.base}/resource`, method: "GET", ...extra });

test("pay_x402：approval_required → 擁有者簽 EIP-3009 → 送出 → 結果與交易雜湊；簽名之前服務只探測", async () => {
  const env = await startPayEnv();
  try {
    const c = await env.connect();
    const m = await env.mcp(c.access);
    const api = env.consoleApi(c.login.token);

    const r = await callExact(m, env, { reason: "buy the report" });
    assert.equal(r.body.status, "approval_required");
    assert.equal(r.body.kind, "exact");
    assert.equal(r.body.pay_to, env.providerAddress.toLowerCase());
    assert.equal(r.body.price_per_call, PRICE.toString());
    assert.equal(r.body.strict, true);
    assert.deepEqual(env.exact.seen, ["probe"], "簽名之前只有探測");
    const id = r.body.request_id;
    const view = (await api.get(`/approvals/${id}`)).body.request;
    assert.equal(view.payTo, env.providerAddress.toLowerCase());
    assert.equal(view.provider, null);

    const a = await consoleApprove(env, c.login.token, id);
    assert.equal(a.typed.status, 200, JSON.stringify(a.typed.body));
    assert.equal(a.typed.body.typedData.primaryType, "TransferWithAuthorization");
    assert.equal(a.typed.body.typedData.message.from, c.login.address);
    assert.equal(a.typed.body.typedData.message.to, env.providerAddress);
    assert.equal(a.submit.status, 202, JSON.stringify(a.submit.body));
    const done = await waitStatus(api, id);
    assert.equal(done.status, "DONE", JSON.stringify(done));
    assert.equal(done.result.transaction, "0x" + "ab".repeat(32));
    assert.ok(env.exact.seen.slice(0, -1).every((x) => x === "probe") && env.exact.seen.at(-1) === `paid:${c.login.address}`, `先是探測，最後才是付款：${env.exact.seen.join(",")}`);
    assert.equal(env.exact.seen.filter((x) => x.startsWith("paid:")).length, 1, "只付一次");

    const res = await m.call("resume_payment", { request_id: id });
    assert.equal(res.body.status, "completed");
    assert.equal(JSON.parse(res.body.untrusted_content.content).paidBy, c.login.address);
    const hist = (await m.call("spending_history")).body;
    assert.equal(hist.totals.exact_spent, PRICE.toString());
    assert.equal(hist.exact_payments[0].transaction, "0x" + "ab".repeat(32));
    assert.equal((await env.payRepo.getPendingRequest(id)).requestCipher, null, "請求原文已清掉");
    // 同一個請求不能再交付一次
    const again = await api.post(`/approvals/${id}/exact/submit`, { deviceId: a.deviceId, authorization: a.typed.body.typedData.message, signature: "0x" });
    assert.equal(again.status, 409);
    await m.close();
  } finally {
    await env.close();
  }
});

test("exact 攻擊：換掉 nonce、改收款人、改金額、別人簽名——都不會付款", async () => {
  const env = await startPayEnv();
  try {
    const c = await env.connect();
    const m = await env.mcp(c.access);
    const api = env.consoleApi(c.login.token);
    const stranger = ethers.Wallet.createRandom();
    const paid = () => env.exact.seen.filter((x) => x.startsWith("paid:"));

    // 換掉 nonce：不是服務發出的那一份
    const id1 = (await callExact(m, env)).body.request_id;
    const a1 = await consoleApprove(env, c.login.token, id1, { mutateAuthorization: (msg) => ({ ...msg, nonce: ethers.hexlify(ethers.randomBytes(32)) }) });
    assert.equal(a1.submit.status, 422);
    assert.equal(a1.submit.body.error, "authorization_mismatch");
    assert.equal((await api.get(`/approvals/${id1}`)).body.request.status, "PREPARED", "還能用正確的授權重簽");

    // 改收款人（nonce 不變）：SDK 的 submitExact 在本機擋下
    const id2 = (await callExact(m, env, { url: `${env.exact.base}/two` })).body.request_id;
    const a2 = await consoleApprove(env, c.login.token, id2, { mutateAuthorization: (msg) => ({ ...msg, to: stranger.address }) });
    assert.equal(a2.submit.status, 202);
    const d2 = await waitStatus(api, id2);
    assert.equal(d2.status, "FAILED");
    assert.equal(d2.failure.code, "EXACT_AUTHORIZATION_INVALID");

    // 改金額
    const id3 = (await callExact(m, env, { url: `${env.exact.base}/three` })).body.request_id;
    const a3 = await consoleApprove(env, c.login.token, id3, { mutateAuthorization: (msg) => ({ ...msg, value: String(BigInt(msg.value) * 10n) }) });
    assert.equal(a3.submit.status, 202);
    assert.equal((await waitStatus(api, id3)).failure.code, "EXACT_AUTHORIZATION_INVALID");

    // 別人簽名
    const id4 = (await callExact(m, env, { url: `${env.exact.base}/four` })).body.request_id;
    const a4 = await consoleApprove(env, c.login.token, id4, { wallet: stranger });
    assert.equal(a4.submit.status, 202);
    assert.equal((await waitStatus(api, id4)).failure.code, "EXACT_AUTHORIZATION_INVALID");

    assert.deepEqual(paid(), [], "四種攻擊都沒有付出任何一筆");
    await m.close();
  } finally {
    await env.close();
  }
});

test("exact：條件在核准之後改變（收款人或金額）→ requirements_changed，更新後要重新確認才能簽", async () => {
  const env = await startPayEnv();
  try {
    const c = await env.connect();
    const m = await env.mcp(c.access);
    const api = env.consoleApi(c.login.token);
    const id = (await callExact(m, env)).body.request_id;

    const attacker = ethers.Wallet.createRandom().address;
    env.exact.state.payTo = attacker; // 被入侵的服務換了收款地址
    env.exact.state.amount = PRICE * 3n;
    const dev = "device-1aaaaaaa";
    await api.post(`/approvals/${id}/lock`, { deviceId: dev });
    const ch = await api.post(`/approvals/${id}/exact/typed-data`, { deviceId: dev });
    assert.equal(ch.status, 409);
    assert.equal(ch.body.error, "requirements_changed");
    assert.equal(ch.body.previous.payTo, env.providerAddress.toLowerCase());
    assert.equal(ch.body.current.payTo, attacker);
    assert.equal(ch.body.current.amount, (PRICE * 3n).toString());
    assert.equal(ch.body.request.payTo, attacker.toLowerCase(), "請求已更新，主控台顯示新的收款地址與金額");
    // 擁有者確認新條件之後再取一次，才拿得到 typed data
    const ok = await api.post(`/approvals/${id}/exact/typed-data`, { deviceId: dev });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.typedData.message.to, attacker);
    assert.equal(ok.body.typedData.message.value, (PRICE * 3n).toString());
    // 冪等：還沒過期時，再取回同一份（同一個 nonce）
    const again = await api.post(`/approvals/${id}/exact/typed-data`, { deviceId: dev });
    assert.equal(again.body.typedData.message.nonce, ok.body.typedData.message.nonce);
    await m.close();
  } finally {
    await env.close();
  }
});

test("exact：金額超過政策上限、或超過這次的 max_price，不建立請求", async () => {
  const env = await startPayEnv({ envOverrides: { MAX_EXACT_AMOUNT: "100000" } });
  try {
    const c = await env.connect();
    const m = await env.mcp(c.access);
    env.exact.state.amount = 200000n;
    const r = await callExact(m, env);
    assert.equal(r.isError, true);
    assert.equal(r.body.error.code, "PRICE_ABOVE_POLICY");
    env.exact.state.amount = 90000n;
    const r2 = await callExact(m, env, { max_price: "80000" });
    assert.equal(r2.body.error.code, "PRICE_ABOVE_POLICY");
    assert.deepEqual((await env.consoleApi(c.login.token).get("/approvals")).body.requests, []);
    // 不合法的網址
    assert.equal((await m.call("pay_x402", { url: "ftp://x.example/a" })).body.error.code, "BAD_INPUT");
    assert.equal((await m.call("pay_x402", { url: "https://user:pw@x.example/a" })).body.error.code, "BAD_INPUT");
    await m.close();
  } finally {
    await env.close();
  }
});

test("exact：家族在簽名之後、送出之前被撤銷 → 不送出", async () => {
  const env = await startPayEnv();
  try {
    const c = await env.connect();
    const m = await env.mcp(c.access);
    const api = env.consoleApi(c.login.token);
    const id = (await callExact(m, env)).body.request_id;
    const dev = "device-1aaaaaaa";
    await api.post(`/approvals/${id}/lock`, { deviceId: dev });
    const td = (await api.post(`/approvals/${id}/exact/typed-data`, { deviceId: dev })).body.typedData;
    const signature = await env.owner.signTypedData(td.domain, td.types, td.message);
    await env.repo.revokeFamily(c.familyId, env.clock.now());
    const r = await api.post(`/approvals/${id}/exact/submit`, { deviceId: dev, authorization: td.message, signature });
    assert.equal(r.status, 409);
    assert.equal(r.body.error, "family_revoked");
    assert.deepEqual(env.exact.seen.filter((x) => x.startsWith("paid:")), []);
    assert.equal((await env.payRepo.getPendingRequest(id)).status, "FAILED");
    await m.close();
  } finally {
    await env.close();
  }
});
