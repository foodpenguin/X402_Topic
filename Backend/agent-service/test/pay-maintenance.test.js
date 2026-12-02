// test/pay-maintenance.test.js
// 定期工作與證據（規劃 §6.5）：會話金鑰在 expiresAt + 寬限後銷毀、結果內容超過保存期限清掉、舊的請求列清理；
// 證據持久保存，主控台可以取得一張憑證的證據（JSON），不含任何私鑰。

"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const t = require("../../sdk/common/types");
const { startPayEnv, consoleApprove, waitStatus, PRICE, P } = require("./pay-helpers");

async function approved(env, c, m, extra = {}) {
  const r = await m.call("paid_call", { provider: env.providerAddress, path: P, body: { n: 1 }, ...extra });
  const id = r.body.request_id;
  const ap = await consoleApprove(env, c.login.token, id);
  assert.equal(ap.deliver.status, 202, JSON.stringify(ap.deliver.body));
  await waitStatus(env.consoleApi(c.login.token), id);
  return { id, uuid: ap.uuid, hash: t.macaroonIdToBytes32(ap.uuid) };
}

const longTokens = { ACCESS_TOKEN_TTL_SECONDS: "864000", CONSOLE_SESSION_TTL_SECONDS: "864000", REFRESH_TOKEN_TTL_SECONDS: "8640000" };

test("會話金鑰：期限內保留，expiresAt + 回報寬限之後才銷毀；證據保留並記下銷毀", async () => {
  const env = await startPayEnv({ envOverrides: longTokens });
  try {
    const c = await env.connect();
    const m = await env.mcp(c.access);
    const { hash } = await approved(env, c, m, { strict: false, expected_calls: 3 });
    const grace = env.config.payments.sessionKeyGraceSeconds;
    assert.equal(grace, 900);

    // 憑證有效期 1200 秒：到期之前、以及到期後還在寬限內，金鑰都在（供應商可能還在回報用量）
    env.clock.advance(1200_000 + 100_000);
    await env.service.runMaintenance();
    assert.ok((await env.payRepo.getSession(hash)).blobCipher, "寬限內金鑰還在");

    env.clock.advance((grace - 100) * 1000 + 5000);
    const r = await env.service.runMaintenance();
    assert.ok(r.keysDestroyed >= 1);
    const row = await env.payRepo.getSession(hash);
    assert.equal(row.blobCipher, null);
    assert.ok(row.keyDestroyedAt);
    const ev = await env.payRepo.getEvidence(hash);
    assert.ok(ev.some((e) => e.event === "key_destroyed" && e.reason === "expired"));
    assert.ok(ev.some((e) => e.kind === "voucher") && ev.some((e) => e.kind === "receipt"), "Voucher 與票根證據永久保留");
    // 再跑一次沒有副作用：證據裡只有一筆銷毀紀錄
    await env.service.runMaintenance();
    assert.equal((await env.payRepo.getEvidence(hash)).filter((e) => e.event === "key_destroyed").length, 1);
    // 金鑰沒了：這個家族的下一次呼叫要新的簽名
    const next = await m.call("paid_call", { provider: env.providerAddress, path: P, strict: false });
    assert.equal(next.body.status, "approval_required");
    await m.close();
  } finally {
    await env.close();
  }
});

test("結果內容超過保存期限就清掉（至少保存 1 小時）；已結束的請求列在更久之後才整列刪除；憑證與證據不受影響", async () => {
  const env = await startPayEnv({ envOverrides: longTokens });
  try {
    const c = await env.connect();
    const m = await env.mcp(c.access);
    const { id, hash } = await approved(env, c, m);
    assert.equal((await m.call("resume_payment", { request_id: id })).body.status, "completed");
    assert.ok(env.config.payments.resultRetentionSeconds >= 3600, "結果至少保存 1 小時");

    env.clock.advance(3600_000 + 5000);
    await env.service.runMaintenance();
    assert.ok((await env.payRepo.getPendingRequest(id)).resultCipher, "1 小時內結果還在");

    env.clock.advance((env.config.payments.resultRetentionSeconds - 3600) * 1000 + 5000);
    const r = await env.service.runMaintenance();
    assert.ok(r.resultsWiped >= 1);
    assert.equal((await env.payRepo.getPendingRequest(id)).resultCipher, null);
    const res = await m.call("resume_payment", { request_id: id });
    assert.equal(res.body.status, "completed");
    assert.match(res.body.note, /已超過保存期限/);
    assert.equal(res.body.untrusted_content, undefined);

    env.clock.advance(env.config.payments.terminalRetentionSeconds * 1000 + 5000);
    const r2 = await env.service.runMaintenance();
    assert.ok(r2.purged >= 1);
    assert.equal(await env.payRepo.getPendingRequest(id), null);
    assert.ok((await env.payRepo.getEvidence(hash)).length > 0, "證據不隨請求列刪除");
    assert.ok(await env.payRepo.getSession(hash));
    await m.close();
  } finally {
    await env.close();
  }
});

test("結果不明或停用的會話，維護工作立即銷毀它的金鑰（營運方之後不能再補簽 Voucher）", async () => {
  const env = await startPayEnv();
  try {
    const c = await env.connect();
    const m = await env.mcp(c.access);
    env.state.handler = (req) => req.socket.destroy();
    const r = await m.call("paid_call", { provider: env.providerAddress, path: P, strict: false, expected_calls: 3 });
    const ap = await consoleApprove(env, c.login.token, r.body.request_id);
    assert.equal(ap.deliver.status, 202);
    const done = await waitStatus(env.consoleApi(c.login.token), r.body.request_id);
    assert.equal(done.status, "UNKNOWN");
    const hash = t.macaroonIdToBytes32(ap.uuid);
    assert.equal((await env.payRepo.getSession(hash)).broken, "unknown_in_flight");
    assert.ok((await env.payRepo.getSession(hash)).blobCipher, "非嚴格模式：標為 UNKNOWN 後金鑰還在，等維護工作銷毀");
    const mt = await env.service.runMaintenance();
    assert.ok(mt.keysDestroyed >= 1);
    assert.equal((await env.payRepo.getSession(hash)).blobCipher, null);
    await m.close();
  } finally {
    await env.close();
  }
});

test("證據：主控台取得一張憑證的證據（憑證、SessionKey 授權、Voucher、票根、事件），不含私鑰；只有擁有者本人能取得", async () => {
  const env = await startPayEnv();
  try {
    const c = await env.connect();
    const m = await env.mcp(c.access);
    const api = env.consoleApi(c.login.token);
    const r = await m.call("paid_call", { provider: env.providerAddress, path: P, body: { n: 1 }, strict: false, expected_calls: 3 });
    const ap = await consoleApprove(env, c.login.token, r.body.request_id);
    await waitStatus(api, r.body.request_id);
    for (let i = 0; i < 2; i++) assert.equal((await m.call("paid_call", { provider: env.providerAddress, path: P, body: { n: i + 2 }, strict: false })).body.status, "completed");

    const list = (await api.get("/credentials")).body.credentials;
    assert.equal(list.length, 1);
    assert.equal(list[0].macaroon_id, ap.uuid);
    assert.equal(list[0].calls, 3);

    for (const id of [ap.uuid, t.macaroonIdToBytes32(ap.uuid)]) {
      const ev = await api.get(`/credentials/${id}/evidence`);
      assert.equal(ev.status, 200);
      const e = ev.body;
      assert.equal(e.version, "settle402-agent-evidence-v1");
      assert.equal(e.macaroonId, ap.uuid);
      assert.equal(e.owner, c.login.address.toLowerCase());
      assert.equal(e.provider, env.providerAddress.toLowerCase());
      assert.equal(e.credential.payload.authorization.user, c.login.address);
      assert.ok(e.credential.payload.signature && e.credential.payload.gatewayAttestation);
      assert.equal(e.sessionKeyGrant.grant.sessionKey.toLowerCase(), ap.sessionKey.body.sessionKeyAddress.toLowerCase());
      assert.deepEqual(e.vouchers.map((v) => v.seq), ["1", "2", "3"]);
      assert.deepEqual(e.receipts.map((x) => x.receipt.seq), ["1", "2", "3"]);
      assert.equal(e.receipts[2].receipt.cumulativeAmount, (PRICE * 3n).toString());
      assert.equal(e.cumulative, (PRICE * 3n).toString());
      // 不含任何私鑰
      assert.ok(!/privateKey|sessionWallet/i.test(JSON.stringify(e)));
    }
    // 沒有這張憑證 → 404；格式錯誤 → 400
    assert.equal((await api.get(`/credentials/${t.macaroonIdToBytes32("55555555-5555-4555-8555-555555555555")}/evidence`)).status, 404);
    assert.equal((await api.get(`/credentials/garbage/evidence`)).status, 400);
    await m.close();
  } finally {
    await env.close();
  }
});
