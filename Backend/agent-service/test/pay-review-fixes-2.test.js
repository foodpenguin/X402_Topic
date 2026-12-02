// test/pay-review-fixes-2.test.js
// 第二輪審查發現的修正（付款層）。每個案例在修正之前都會失敗（見各案例的註解）：
//   1. deliver 遇到暫時性錯誤退回 CREDENTIAL_ISSUED 後，不能留下「待結案」登記；重試成功開始執行後，維護工作不能把它當孤兒結案
//   2. 直接路徑（沿用既有憑證）要遵守 Claude 的 max_price
//   3. 採用憑證做到一半失敗（會話已寫入、證據或索引沒寫完），重試要能補完，請求結束時沒用過的金鑰要銷毀
//   4. exact：確定沒送出的失敗是 FAILED（exact_not_sent），不是 UNKNOWN

"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const t = require("../../sdk/common/types");
const { startPayEnv, consoleApprove, waitStatus, PRICE, P } = require("./pay-helpers");

const paidHits = (env) => env.state.providerHits.filter((h) => h.endsWith("PAID"));
const call = (m, env, extra = {}) => m.call("paid_call", { provider: env.providerAddress, path: P, body: { n: 1 }, ...extra });
const callExact = (m, env, extra = {}) => m.call("pay_x402", { url: `${env.exact.base}/resource`, method: "GET", ...extra });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(fn, ms = 5000) {
  const end = Date.now() + ms;
  while (!(await fn())) {
    if (Date.now() > end) throw new Error("逾時：條件一直沒有成立");
    await sleep(20);
  }
}

async function makeRequest(m, env, extra = {}) {
  const r = await call(m, env, extra);
  assert.equal(r.body.status, "approval_required", JSON.stringify(r.body));
  return r.body.request_id;
}

const deliverBody = (ap) => ({ deviceId: ap.deviceId, macaroonId: ap.uuid, paymentPayload: ap.paymentPayload, grant: ap.grant });

// ---------------------------------------------------------------------------
// 1. 暫時性錯誤後的重試：不留下過期的「待結案」登記
// ---------------------------------------------------------------------------

test("deliver 暫時性失敗（退回 CREDENTIAL_ISSUED）後重試：重試正常執行期間，維護工作不會把它當孤兒結案；結果完整取回、只付一次", async () => {
  // 修正前：第一次失敗的 catch 無條件登記 stranded，重試成功後登記還在，維護工作的 settleByEvidence('orphan') 把執行中的請求結成 UNKNOWN／FAILED
  const env = await startPayEnv();
  let release;
  try {
    const c = await env.connect();
    const m = await env.mcp(c.access);
    const api = env.consoleApi(c.login.token);
    const id = await makeRequest(m, env);
    const ap = await consoleApprove(env, c.login.token, id, { stopAfter: "signed" });

    // 第一次交付：供應商查詢暫時失敗（RPC 之類）→ 503，請求退回 CREDENTIAL_ISSUED
    env.state.registry.get = () => undefined;
    const d1 = await api.post(`/approvals/${id}/deliver`, deliverBody(ap));
    delete env.state.registry.get;
    assert.equal(d1.status, 503, JSON.stringify(d1.body));
    assert.equal(d1.body.error, "temporarily_unavailable");
    assert.equal((await env.payRepo.getPendingRequest(id)).status, "CREDENTIAL_ISSUED");

    // 重試（主控台會自動重試）：供應商的處理卡住，請求停在 EXECUTING、背景執行正在等回應
    const gate = new Promise((r) => (release = r));
    env.state.handler = async (_req, res) => {
      await gate;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ ok: true }));
    };
    const d2 = await api.post(`/approvals/${id}/deliver`, deliverBody(ap));
    assert.equal(d2.status, 202, JSON.stringify(d2.body));
    await until(() => paidHits(env).length === 1);

    // 維護工作每分鐘跑：正常執行中的請求不是孤兒
    await env.service.runMaintenance();
    assert.equal((await env.payRepo.getPendingRequest(id)).status, "EXECUTING", "維護工作沒有碰正在執行的請求");
    const hash = t.macaroonIdToBytes32(ap.uuid);
    assert.ok(!(await env.payRepo.getSession(hash)).deactivatedAt, "憑證沒有被中途停用");

    release();
    const done = await waitStatus(api, id);
    assert.equal(done.status, "DONE", JSON.stringify(done));
    const res = await m.call("resume_payment", { request_id: id });
    assert.equal(res.body.status, "completed");
    assert.equal(paidHits(env).length, 1, "只付一次");
    await m.close();
  } finally {
    release?.();
    await env.close();
  }
});

test("deliver 在 EXECUTING 時意外離開（結局沒能退回）：仍登記待結案，維護工作依證據結案；沒有送出的是 FAILED", async () => {
  // 保留原本的保護：stillExecuting 才登記
  const env = await startPayEnv();
  try {
    const c = await env.connect();
    const m = await env.mcp(c.access);
    const api = env.consoleApi(c.login.token);
    const id = await makeRequest(m, env);
    const ap = await consoleApprove(env, c.login.token, id, { stopAfter: "signed" });
    // 供應商查詢失敗，而且「退回」的寫入也失敗：請求留在 EXECUTING
    env.state.registry.get = () => undefined;
    const orig = env.payRepo.casPendingRequest;
    env.payRepo.casPendingRequest = async (rid, version, patch) => {
      if (patch.status === "CREDENTIAL_ISSUED") throw new Error("db down (simulated)");
      return orig.call(env.payRepo, rid, version, patch);
    };
    const d1 = await api.post(`/approvals/${id}/deliver`, deliverBody(ap));
    env.payRepo.casPendingRequest = orig;
    delete env.state.registry.get;
    assert.ok(d1.status >= 500, JSON.stringify(d1.body));
    assert.equal((await env.payRepo.getPendingRequest(id)).status, "EXECUTING");
    const mt = await env.service.runMaintenance();
    assert.equal(mt.settled, 1);
    const row = await env.payRepo.getPendingRequest(id);
    assert.equal(row.status, "FAILED");
    assert.equal(row.failureCode, "orphaned_before_send");
    await m.close();
  } finally {
    await env.close();
  }
});

// ---------------------------------------------------------------------------
// 2. 直接路徑遵守 max_price
// ---------------------------------------------------------------------------

test("直接路徑：既有憑證的單次價格超過這次的 max_price → PRICE_ABOVE_LIMIT，不呼叫供應商、不扣款；不超過就照常使用", async () => {
  // 修正前：SDK 沿用既有會話時不檢查 maxPrice，照憑證的價格扣款
  const env = await startPayEnv();
  try {
    const c = await env.connect();
    const m = await env.mcp(c.access);
    const api = env.consoleApi(c.login.token);
    const id = await makeRequest(m, env, { strict: false, expected_calls: 3 });
    const ap = await consoleApprove(env, c.login.token, id);
    assert.equal(ap.deliver.status, 202, JSON.stringify(ap.deliver.body));
    await waitStatus(api, id);
    const hash = t.macaroonIdToBytes32(ap.uuid);
    assert.equal(paidHits(env).length, 1);

    const hits = env.state.providerHits.length;
    const r = await call(m, env, { strict: false, max_price: (PRICE - 1n).toString() });
    assert.equal(r.isError, true, JSON.stringify(r.body));
    assert.equal(r.body.error.code, "PRICE_ABOVE_LIMIT");
    assert.equal(env.state.providerHits.length, hits, "供應商完全沒收到請求");
    assert.equal((await env.payRepo.getSession(hash)).calls, 1, "沒有扣款");
    assert.deepEqual((await api.get("/approvals")).body.requests, [], "也沒有因此建立新的待簽請求");

    const ok = await call(m, env, { strict: false, max_price: PRICE.toString() });
    assert.equal(ok.body.status, "completed", JSON.stringify(ok.body));
    assert.equal((await env.payRepo.getSession(hash)).calls, 2);
    await m.close();
  } finally {
    await env.close();
  }
});

// ---------------------------------------------------------------------------
// 3. 採用憑證做到一半失敗：重試補完註冊；請求結束時金鑰不留
// ---------------------------------------------------------------------------

/** 讓某一種寫入失敗一次。回傳 restore */
function failOnce(env, which) {
  const repo = env.payRepo;
  let armed = true;
  if (which === "evidence") {
    const orig = repo.appendEvidence;
    repo.appendEvidence = async (hash, entry, at) => {
      if (armed && entry.kind === "session") {
        armed = false;
        throw new Error("db hiccup (simulated)");
      }
      return orig.call(repo, hash, entry, at);
    };
    return () => (repo.appendEvidence = orig);
  }
  const orig = repo.setCurrent;
  repo.setCurrent = async (...args) => {
    if (armed) {
      armed = false;
      throw new Error("db hiccup (simulated)");
    }
    return orig.apply(repo, args);
  };
  return () => (repo.setCurrent = orig);
}

for (const which of ["evidence", "setCurrent"]) {
  test(`採用憑證時${which === "evidence" ? "寫證據" : "設索引"}暫時失敗：重試補完註冊並執行成功，不是 SESSION_EXISTS 而 FAILED；證據只有一筆 session 紀錄`, async () => {
    // 修正前：第二次交付遇到 SESSION_EXISTS（會話列已存在），請求 FAILED、資金鎖到期限
    const env = await startPayEnv();
    try {
      const c = await env.connect();
      const m = await env.mcp(c.access);
      const api = env.consoleApi(c.login.token);
      const id = await makeRequest(m, env);
      const restore = failOnce(env, which);
      const ap = await consoleApprove(env, c.login.token, id);
      restore();
      assert.equal(ap.deliver.status, 503, JSON.stringify(ap.deliver.body));
      assert.equal((await env.payRepo.getPendingRequest(id)).status, "CREDENTIAL_ISSUED");
      const hash = t.macaroonIdToBytes32(ap.uuid);
      assert.ok((await env.payRepo.getSession(hash)).blobCipher, "第一次嘗試留下了會話列（半截註冊）");

      const d2 = await api.post(`/approvals/${id}/deliver`, deliverBody(ap));
      assert.equal(d2.status, 202, JSON.stringify(d2.body));
      const done = await waitStatus(api, id);
      assert.equal(done.status, "DONE", JSON.stringify(done));
      assert.equal(paidHits(env).length, 1);
      const sessions = (await env.payRepo.getEvidence(hash)).filter((e) => e.kind === "session");
      assert.equal(sessions.length, 1, "證據裡只有一筆 session 紀錄");
      await m.close();
    } finally {
      await env.close();
    }
  });
}

test("採用憑證做到一半失敗後，請求被拒絕或到期：沒用過的會話金鑰立即銷毀（不留到憑證期限），證據保留", async () => {
  // 修正前：孤兒會話的金鑰一直留著，直到憑證期限加寬限
  const env = await startPayEnv();
  try {
    const c = await env.connect();
    const m = await env.mcp(c.access);
    const api = env.consoleApi(c.login.token);

    // 拒絕
    const id = await makeRequest(m, env);
    const restore = failOnce(env, "setCurrent");
    const ap = await consoleApprove(env, c.login.token, id);
    restore();
    assert.equal(ap.deliver.status, 503);
    const hash = t.macaroonIdToBytes32(ap.uuid);
    assert.ok((await env.payRepo.getSession(hash)).blobCipher);
    assert.equal((await api.post(`/approvals/${id}/reject`)).status, 200);
    const row = await env.payRepo.getSession(hash);
    assert.equal(row.blobCipher, null, "金鑰已銷毀");
    assert.ok(row.deactivatedAt);
    assert.ok((await env.payRepo.getEvidence(hash)).length > 0, "證據保留");

    // 到期（交付期限過了）
    const id2 = await makeRequest(m, env, { body: { n: 2 } });
    const restore2 = failOnce(env, "evidence");
    const ap2 = await consoleApprove(env, c.login.token, id2);
    restore2();
    assert.equal(ap2.deliver.status, 503);
    const hash2 = t.macaroonIdToBytes32(ap2.uuid);
    assert.ok((await env.payRepo.getSession(hash2)).blobCipher);
    env.clock.advance((env.config.payments.deliverWindowSeconds + 5) * 1000);
    const mt = await env.service.runMaintenance();
    assert.ok(mt.expired >= 1);
    assert.equal((await env.payRepo.getPendingRequest(id2)).status, "EXPIRED");
    assert.equal((await env.payRepo.getSession(hash2)).blobCipher, null, "到期的請求：金鑰也銷毀");
    await m.close();
  } finally {
    await env.close();
  }
});

test("採用憑證做到一半失敗後，重試時憑證本身有問題（CREDENTIAL_INVALID）：請求 FAILED，沒用過的會話金鑰銷毀", async () => {
  const env = await startPayEnv();
  try {
    const c = await env.connect();
    const m = await env.mcp(c.access);
    const api = env.consoleApi(c.login.token);
    const id = await makeRequest(m, env);
    const restore = failOnce(env, "setCurrent");
    const ap = await consoleApprove(env, c.login.token, id);
    restore();
    assert.equal(ap.deliver.status, 503);
    const hash = t.macaroonIdToBytes32(ap.uuid);
    // 重試時帶了竄改過的憑證（maxCap 改大：簽名對不上）
    const forged = structuredClone(ap.paymentPayload);
    forged.payload.authorization.maxCap = String(BigInt(forged.payload.authorization.maxCap) + 1n);
    const d2 = await api.post(`/approvals/${id}/deliver`, { ...deliverBody(ap), paymentPayload: forged });
    assert.equal(d2.status, 422, JSON.stringify(d2.body));
    assert.equal((await env.payRepo.getPendingRequest(id)).status, "FAILED");
    assert.equal((await env.payRepo.getSession(hash)).blobCipher, null);
    assert.equal(paidHits(env).length, 0);
    await m.close();
  } finally {
    await env.close();
  }
});

// ---------------------------------------------------------------------------
// 4. exact：確定沒送出的失敗是 FAILED
// ---------------------------------------------------------------------------

/** 走到擁有者簽好、送出之前的那一步，回傳 { submit() }：之後的錯誤由測試在 submit 之前製造 */
async function exactReadyToSubmit(env, c, m) {
  const id = (await callExact(m, env)).body.request_id;
  const api = env.consoleApi(c.login.token);
  const ap = await consoleApprove(env, c.login.token, id, { stopAfter: "typed" });
  assert.equal(ap.typed.status, 200, JSON.stringify(ap.typed.body));
  const td = ap.typed.body.typedData;
  const signature = await env.owner.signTypedData(td.domain, td.types, td.message);
  return { id, api, submit: () => api.post(`/approvals/${id}/exact/submit`, { deviceId: ap.deviceId, authorization: td.message, signature }) };
}

test("exact：解開請求原文失敗（呼叫 submitExact 之前）→ FAILED exact_not_sent，沒有任何請求送到服務", async () => {
  // 修正前：一律 UNKNOWN unknown_after_send
  const env = await startPayEnv();
  try {
    const c = await env.connect();
    const m = await env.mcp(c.access);
    const { id, api, submit } = await exactReadyToSubmit(env, c, m);
    const orig = env.keyring.openJson;
    env.keyring.openJson = async (...args) => {
      if (args[1] === "request") throw new Error("kms unavailable (simulated)");
      return orig.apply(env.keyring, args);
    };
    const paidBefore = env.exact.seen.filter((x) => x.startsWith("paid:")).length;
    const s = await submit();
    assert.equal(s.status, 202, JSON.stringify(s.body));
    const done = await waitStatus(api, id);
    env.keyring.openJson = orig;
    assert.equal(done.status, "FAILED", JSON.stringify(done));
    assert.equal(done.failure.code, "exact_not_sent");
    assert.equal(env.exact.seen.filter((x) => x.startsWith("paid:")).length, paidBefore, "服務沒有收到付款請求");
    await m.close();
  } finally {
    await env.close();
  }
});

test("exact：服務連線被拒（ECONNREFUSED，safeFetch 的 connection_failed）→ FAILED exact_not_sent（送出之後的連線中斷仍是 UNKNOWN，見下方的分類測試）", async () => {
  // 修正前：connection_failed 一律 UNKNOWN（真正的原因在 detail.cause，沒被讀）
  const env = await startPayEnv();
  try {
    const c = await env.connect();
    const m = await env.mcp(c.access);
    const { id, api, submit } = await exactReadyToSubmit(env, c, m);
    await env.exact.close(); // 之後的連線一律被拒
    const s = await submit();
    assert.equal(s.status, 202, JSON.stringify(s.body));
    const done = await waitStatus(api, id);
    assert.equal(done.status, "FAILED", JSON.stringify(done));
    assert.equal(done.failure.code, "exact_not_sent");
    assert.match(done.failure.reason, /ECONNREFUSED/);
    await m.close();
  } finally {
    await env.close();
  }
});

test("classifyExactFailure：只有證明送出之前的失敗才是 FAILED；送出之後可能已付款的一律 UNKNOWN", () => {
  const { createPaymentsService } = require("../src/payments/service");
  const svc = createPaymentsService({ config: { payments: {} }, payRepo: {}, keyring: {}, locks: {}, agentFactory: {}, gatewayReader: {}, familyStatus: async () => ({}) });
  const classify = svc._classifyExactFailure;
  const err = (code, extra = {}) => Object.assign(new Error(code), { code, ...extra });
  // FAILED：沒送出
  assert.equal(classify(err("connection_failed", { detail: { cause: "ECONNREFUSED" } })).status, "FAILED");
  assert.equal(classify(err("connection_failed", { detail: { cause: "ENOTFOUND" } })).failureCode, "exact_not_sent");
  assert.equal(classify(err("connection_failed", { detail: { cause: "EAI_AGAIN" } })).status, "FAILED");
  assert.equal(classify(err("TIMEOUT", { sendStarted: false })).failureCode, "exact_not_sent");
  assert.equal(classify(err("whatever"), { submitted: false }).failureCode, "exact_not_sent");
  assert.equal(classify(err("EXACT_AUTHORIZATION_INVALID", { sendStarted: false })).failureCode, "EXACT_AUTHORIZATION_INVALID", "已知的本機核對失敗保留自己的碼");
  // UNKNOWN：可能已送出
  for (const cause of ["ECONNRESET", "EPIPE", "ETIMEDOUT", "response was truncated", undefined]) {
    const r = classify(err("connection_failed", { detail: cause === undefined ? undefined : { cause } }));
    assert.equal(r.status, "UNKNOWN", `cause=${cause}`);
    assert.equal(r.failureCode, "unknown_after_send");
  }
  assert.equal(classify(err("timeout")).status, "UNKNOWN");
  assert.equal(classify(err("TIMEOUT", { sendStarted: true })).status, "UNKNOWN");
  assert.equal(classify(err("PAYMENT_REJECTED", { detail: { reason: "settlement_pending", transaction: "0xabc" } })).status, "UNKNOWN");
  assert.equal(classify(err("PAYMENT_REJECTED", { detail: { reason: "invalid_signature", transaction: null } })).status, "FAILED");
});
