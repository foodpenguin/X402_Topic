// test/pay-review-fixes.test.js
// 審查發現的修正（付款層）：結果不確定一律是 UNKNOWN（不是 FAILED）、每個核准的請求只在自己的憑證上執行、
// 收尾寫入失敗不能讓請求卡在 EXECUTING、max_price 不能被重新探測繞過、請求專屬槽位的索引不留。
// 每個案例在修正之前都會失敗（見各案例的註解）。

"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const t = require("../../sdk/common/types");
const { slotClientId } = require("../src/payments/sessionStore");
const { startPayEnv, consoleApprove, waitStatus, PRICE, P } = require("./pay-helpers");

const paidHits = (env) => env.state.providerHits.filter((h) => h.endsWith("PAID"));
const call = (m, env, extra = {}) => m.call("paid_call", { provider: env.providerAddress, path: P, body: { n: 1 }, ...extra });
const callExact = (m, env, extra = {}) => m.call("pay_x402", { url: `${env.exact.base}/resource`, method: "GET", ...extra });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function makeRequest(m, env, extra = {}) {
  const r = await call(m, env, extra);
  assert.equal(r.body.status, "approval_required", JSON.stringify(r.body));
  return r.body.request_id;
}

/** 讓終局寫回（DONE／FAILED／UNKNOWN）失敗：模擬「供應商已計入、結局寫不進資料庫」。回傳還原函式 */
function breakTerminalWrites(env) {
  const orig = env.payRepo.casPendingRequest;
  env.payRepo.casPendingRequest = async (id, version, patch) => {
    if (["DONE", "FAILED", "UNKNOWN"].includes(patch.status)) throw new Error("db down (simulated)");
    return orig.call(env.payRepo, id, version, patch);
  };
  return () => {
    env.payRepo.casPendingRequest = orig;
  };
}

/** 「重啟」：同一份資料庫與金鑰的新付款層實例；記憶體版整個資料庫都是這個測試的，共用的 Postgres 只恢復這個家族 */
async function restartAndRecover(env, c) {
  const { createPayments } = require("../src/payments");
  const { createMemoryLocks } = require("../src/payments/locks");
  const second = createPayments({ config: env.config, repo: env.repo, payRepo: env.payRepo, keyring: env.keyring, locks: createMemoryLocks(), providerFetch: fetch, log: () => {} });
  return second.service.recoverOnStartup(env.backend === "prisma" ? { scope: { ownerAddress: c.login.address.toLowerCase(), familyId: c.familyId } } : {});
}

// ---------------------------------------------------------------------------
// 1. exact：402 settlement_pending／queued 或帶交易雜湊，款項可能已付出 → UNKNOWN，不是 FAILED
// ---------------------------------------------------------------------------

test("exact：402 settlement_pending 帶交易、settlement_queued、duplicate_settlement → UNKNOWN（交易雜湊保留、spending_history 列出）；明確拒絕且沒有交易才是 FAILED", async () => {
  const env = await startPayEnv();
  try {
    const c = await env.connect();
    const m = await env.mcp(c.access);
    const api = env.consoleApi(c.login.token);
    const run = async (rejectPaid) => {
      env.exact.state.rejectPaid = rejectPaid;
      const id = (await callExact(m, env)).body.request_id;
      const a = await consoleApprove(env, c.login.token, id);
      assert.equal(a.submit.status, 202, JSON.stringify(a.submit.body));
      return { id, done: await waitStatus(api, id) };
    };

    const tx = "0x" + "cd".repeat(32);
    const pending = await run({ error: "settlement_pending", transaction: tx });
    assert.equal(pending.done.status, "UNKNOWN", JSON.stringify(pending.done));
    assert.equal(pending.done.failure.code, "payment_pending_or_unknown");
    assert.match(pending.done.failure.reason, new RegExp(tx));
    assert.equal(pending.done.result.transaction, tx, "交易雜湊留在結果摘要，主控台看得到");
    const view = (await m.call("resume_payment", { request_id: pending.id })).body;
    assert.equal(view.status, "unknown");
    assert.equal(view.charged, "probably");
    assert.equal(view.result_summary.transaction, tx, "Claude 看得到交易雜湊");
    assert.match(view.note, /不要直接再付一次/);
    const hist = (await m.call("spending_history")).body;
    assert.ok(hist.exact_payments.some((p) => p.request_id === pending.id && p.status === "UNKNOWN" && p.transaction === tx), "UNKNOWN 的 exact 付款列在 spending_history");

    const queued = await run({ error: "settlement_queued", transaction: "" });
    assert.equal(queued.done.status, "UNKNOWN", JSON.stringify(queued.done));
    const dup = await run({ error: "duplicate_settlement", transaction: "" });
    assert.equal(dup.done.status, "UNKNOWN", JSON.stringify(dup.done));

    // 明確的拒絕（沒有交易、原因是確定沒有付款的）：FAILED
    const rejected = await run({ error: "invalid_signature", transaction: "" });
    assert.equal(rejected.done.status, "FAILED", JSON.stringify(rejected.done));
    assert.equal(rejected.done.failure.code, "PAYMENT_REJECTED");
    await m.close();
  } finally {
    await env.close();
  }
});

// ---------------------------------------------------------------------------
// 2. 結局寫回失敗／當機：不能說成「沒有送出」
// ---------------------------------------------------------------------------

test("送出並計費之後、結局寫回之前當機：重啟後是 UNKNOWN（不是 FAILED restart_before_send）；憑證金鑰已銷毀、證據保留", async () => {
  const env = await startPayEnv();
  try {
    const c = await env.connect();
    const m = await env.mcp(c.access);
    const api = env.consoleApi(c.login.token);
    const id = await makeRequest(m, env);
    const restore = breakTerminalWrites(env); // 供應商已計入，但結局寫不進去（等同這個時間點行程當機）
    const ap = await consoleApprove(env, c.login.token, id);
    assert.equal(ap.deliver.status, 202);
    await env.service.idle();
    restore();
    const hash = t.macaroonIdToBytes32(ap.uuid);
    assert.equal((await env.payRepo.getPendingRequest(id)).status, "EXECUTING", "結局沒寫進去：仍是 EXECUTING");
    assert.equal(await env.payRepo.getInFlight(hash), null, "SDK 已清掉進行中紀錄（舊的恢復邏輯因此誤判為沒送出）");
    assert.equal((await env.payRepo.getSession(hash)).calls, 1);
    assert.equal(paidHits(env).length, 1);

    const rec = await restartAndRecover(env, c);
    assert.equal(rec.requests, 1);
    const row = await env.payRepo.getPendingRequest(id);
    assert.equal(row.status, "UNKNOWN", `${row.status} ${row.failureCode}`);
    assert.equal(row.failureCode, "unknown_after_restart");
    assert.equal((await api.get(`/approvals/${id}`)).body.request.status, "UNKNOWN");
    assert.equal((await env.payRepo.getSession(hash)).blobCipher, null, "嚴格憑證：金鑰銷毀");
    assert.ok((await env.payRepo.getEvidence(hash)).some((e) => e.kind === "voucher"), "Voucher 證據保留");
    assert.equal(paidHits(env).length, 1, "不重送");
    await m.close();
  } finally {
    await env.close();
  }
});

test("結局寫回失敗不會讓請求永遠卡在 EXECUTING：維護工作用記著的結局重試，結果（付款已完成）原樣取回", async () => {
  const env = await startPayEnv();
  try {
    const c = await env.connect();
    const m = await env.mcp(c.access);
    const api = env.consoleApi(c.login.token);
    const id = await makeRequest(m, env);
    const restore = breakTerminalWrites(env);
    const ap = await consoleApprove(env, c.login.token, id);
    assert.equal(ap.deliver.status, 202);
    await env.service.idle();
    assert.equal((await env.payRepo.getPendingRequest(id)).status, "EXECUTING");
    // 卡住期間：不能拒絕（正在執行），但也不會被當成沒送出
    assert.equal((await api.post(`/approvals/${id}/reject`)).status, 409);

    restore(); // 資料庫恢復
    const mt = await env.service.runMaintenance();
    assert.equal(mt.settled, 1);
    const done = await waitStatus(api, id);
    assert.equal(done.status, "DONE", JSON.stringify(done));
    const res = await m.call("resume_payment", { request_id: id });
    assert.equal(res.body.status, "completed");
    assert.equal(paidHits(env).length, 1);
    await m.close();
  } finally {
    await env.close();
  }
});

// ---------------------------------------------------------------------------
// 3. 逾時（結果不明）時家族被撤銷：仍是 UNKNOWN
// ---------------------------------------------------------------------------

test("送出後逾時、期間家族被撤銷（金鑰已銷毀、會話已停用）：結局是 UNKNOWN，不是 FAILED", async () => {
  const env = await startPayEnv({ envOverrides: { CALL_TIMEOUT_MS: "1000" } });
  let release;
  try {
    const c = await env.connect();
    const m = await env.mcp(c.access);
    const api = env.consoleApi(c.login.token);
    const id = await makeRequest(m, env);
    const gate = new Promise((r) => (release = r));
    env.state.handler = async (_req, res) => {
      await gate;
      res.setHeader("Content-Type", "application/json");
      res.end("{}");
    };
    const ap = await consoleApprove(env, c.login.token, id);
    assert.equal(ap.deliver.status, 202);
    const hash = t.macaroonIdToBytes32(ap.uuid);
    for (let i = 0; i < 200 && !(await env.payRepo.getInFlight(hash)); i++) await sleep(20);
    assert.ok(await env.payRepo.getInFlight(hash), "Voucher 已送出");
    assert.equal((await api.post(`/clients/${c.clientId}/revoke`)).status, 200);
    assert.equal((await env.payRepo.getSession(hash)).blobCipher, null, "撤銷：金鑰已銷毀");

    const done = await waitStatus(api, id, undefined, 15_000);
    assert.equal(done.status, "UNKNOWN", `舊程式讀到 null 會話而判成 FAILED：${JSON.stringify(done)}`);
    assert.equal(done.failure.code, "unknown_in_flight");
    release();
    await m.close();
  } finally {
    release && release();
    env.state.handler = null;
    await env.close();
  }
});

// ---------------------------------------------------------------------------
// 4. 每個核准的請求只在自己的憑證上執行
// ---------------------------------------------------------------------------

test("同一家族、同一供應商的兩個非嚴格請求：R2 的採用不會取代 R1 還沒用的憑證；各自在自己簽的憑證上執行、各用一次", async () => {
  const env = await startPayEnv();
  try {
    const c = await env.connect();
    const m = await env.mcp(c.access);
    const api = env.consoleApi(c.login.token);
    const id1 = await makeRequest(m, env, { strict: false, expected_calls: 3, body: { n: 1 } });
    const id2 = await makeRequest(m, env, { strict: false, expected_calls: 3, body: { n: 2 } });

    // R1 的背景執行卡在讀請求原文（交付已經回 202、憑證已採用，但還沒開始呼叫）
    let hold = false;
    let heldResolve;
    const held = new Promise((r) => (heldResolve = r));
    const origOpen = env.keyring.openJson;
    env.keyring.openJson = async (...a) => {
      if (hold && a[1] === "request" && a[2] === id1) await held;
      return origOpen.apply(env.keyring, a);
    };
    const a1 = await consoleApprove(env, c.login.token, id1, { stopAfter: "signed" });
    hold = true;
    const d1 = await api.post(`/approvals/${id1}/deliver`, { deviceId: a1.deviceId, macaroonId: a1.uuid, paymentPayload: a1.paymentPayload, grant: a1.grant });
    assert.equal(d1.status, 202, JSON.stringify(d1.body));
    // R2 在 R1 還沒執行時完成採用：舊程式在這裡把 R1 的憑證當成「被取代」退役
    const a2 = await consoleApprove(env, c.login.token, id2);
    assert.equal(a2.deliver.status, 202, JSON.stringify(a2.deliver.body));
    assert.equal((await waitStatus(api, id2)).status, "DONE");
    hold = false;
    heldResolve();
    const done1 = await waitStatus(api, id1);
    env.keyring.openJson = origOpen;
    assert.equal(done1.status, "DONE", JSON.stringify(done1));

    const h1 = t.macaroonIdToBytes32(a1.uuid);
    const h2 = t.macaroonIdToBytes32(a2.uuid);
    const done2 = (await api.get(`/approvals/${id2}`)).body.request;
    assert.equal(done1.result.macaroon_id, a1.uuid, "R1 在它自己的憑證上執行");
    assert.equal(done2.result.macaroon_id, a2.uuid, "R2 在它自己的憑證上執行");
    assert.equal((await env.payRepo.getSession(h1)).calls, 1);
    assert.equal((await env.payRepo.getSession(h2)).calls, 1);
    assert.equal(paidHits(env).length, 2);

    // 之後家族的目前憑證是兩張之一（有剩餘額度的才升），另一張被取代；不會有兩張都留著
    const cur = await env.payRepo.getCurrent(c.familyId, env.providerAddress);
    assert.ok([h1, h2].includes(cur), "有一張升為目前憑證");
    // 槽位索引都清掉了
    assert.deepEqual(await env.payRepo.listCurrent(slotClientId(c.familyId, id1)), []);
    assert.deepEqual(await env.payRepo.listCurrent(slotClientId(c.familyId, id2)), []);
    const next = await call(m, env, { strict: false, body: { n: 3 } });
    assert.equal(next.body.status, "completed", "之後 Claude 的直接呼叫用目前憑證，不需要再簽名");
    await m.close();
  } finally {
    await env.close();
  }
});

test("非嚴格請求在自己的槽位執行完才升為目前憑證：執行期間，直接路徑的 paid_call 看不到它（不能先消耗它的額度）", async () => {
  const env = await startPayEnv();
  try {
    const c = await env.connect();
    const m = await env.mcp(c.access);
    const m2 = await env.mcp(c.access);
    const api = env.consoleApi(c.login.token);
    const id = await makeRequest(m, env, { strict: false, expected_calls: 1 });
    let seenCurrent = "unset";
    let concurrent = null;
    const orig = env.payRepo.updateSessionMeta;
    env.payRepo.updateSessionMeta = async (...a) => {
      // 採用完成、背景執行還沒開始：家族索引仍是空的
      seenCurrent = await env.payRepo.getCurrent(c.familyId, env.providerAddress);
      concurrent = await call(m2, env, { strict: false, body: { n: 9 } });
      return orig.apply(env.payRepo, a);
    };
    const ap = await consoleApprove(env, c.login.token, id);
    env.payRepo.updateSessionMeta = orig;
    assert.equal(ap.deliver.status, 202);
    assert.equal(seenCurrent, null, "採用後家族的目前憑證仍是空的");
    assert.equal(concurrent.body.status, "approval_required", "並行的 paid_call 沒有用到這張憑證");
    assert.equal((await waitStatus(api, id)).status, "DONE");
    assert.equal(paidHits(env).length, 1, "這張憑證只付了它自己的請求");
    // expected_calls=1：用完了，不升為目前憑證
    assert.equal(await env.payRepo.getCurrent(c.familyId, env.providerAddress), null);
    await m.close();
    await m2.close();
  } finally {
    await env.close();
  }
});

// ---------------------------------------------------------------------------
// 5. 採用憑證之後的收尾寫入失敗：背景執行照樣開始
// ---------------------------------------------------------------------------

test("採用憑證之後 updateSessionMeta／credential 證據寫入失敗：請求仍會執行並完成（不會卡在 EXECUTING 而永遠不執行）", async () => {
  const env = await startPayEnv();
  try {
    const c = await env.connect();
    const m = await env.mcp(c.access);
    const api = env.consoleApi(c.login.token);
    const id = await makeRequest(m, env);
    const origMeta = env.payRepo.updateSessionMeta;
    const origEv = env.payRepo.appendEvidence;
    env.payRepo.updateSessionMeta = async () => {
      throw new Error("db hiccup (simulated)");
    };
    env.payRepo.appendEvidence = async (hash, entry, at) => {
      if (entry.kind === "credential") throw new Error("db hiccup (simulated)");
      return origEv.call(env.payRepo, hash, entry, at);
    };
    const ap = await consoleApprove(env, c.login.token, id);
    env.payRepo.updateSessionMeta = origMeta;
    env.payRepo.appendEvidence = origEv;
    assert.equal(ap.deliver.status, 202, JSON.stringify(ap.deliver.body));
    const done = await waitStatus(api, id);
    assert.equal(done.status, "DONE", JSON.stringify(done));
    assert.equal(paidHits(env).length, 1);
    await m.close();
  } finally {
    await env.close();
  }
});

// ---------------------------------------------------------------------------
// 7. 槽位索引清理
// ---------------------------------------------------------------------------

test("嚴格請求執行完：請求專屬槽位的索引已清掉；撤銷家族時也清掉家族索引", async () => {
  const env = await startPayEnv();
  try {
    const c = await env.connect();
    const m = await env.mcp(c.access);
    const api = env.consoleApi(c.login.token);
    const id = await makeRequest(m, env);
    assert.equal((await consoleApprove(env, c.login.token, id)).deliver.status, 202);
    assert.equal((await waitStatus(api, id)).status, "DONE");
    assert.deepEqual(await env.payRepo.listCurrent(slotClientId(c.familyId, id)), [], "嚴格槽位的索引不留");

    const id2 = await makeRequest(m, env, { strict: false, expected_calls: 3, body: { n: 2 } });
    const ap = await consoleApprove(env, c.login.token, id2);
    assert.equal((await waitStatus(api, id2)).status, "DONE");
    assert.equal(await env.payRepo.getCurrent(c.familyId, env.providerAddress), t.macaroonIdToBytes32(ap.uuid), "非嚴格：升為家族的目前憑證");
    assert.deepEqual(await env.payRepo.listCurrent(slotClientId(c.familyId, id2)), [], "非嚴格槽位的索引不留");

    assert.equal((await api.post(`/clients/${c.clientId}/revoke`)).status, 200);
    assert.equal(await env.payRepo.getCurrent(c.familyId, env.providerAddress), null, "撤銷：家族索引也清掉");
    await m.close();
  } finally {
    await env.close();
  }
});

// ---------------------------------------------------------------------------
// 8. max_price 不能被重新探測繞過
// ---------------------------------------------------------------------------

test("max_price：重新探測發現價格漲到超過 Claude 給的上限，請求取消、不簽發憑證（settle402）", async () => {
  const env = await startPayEnv();
  try {
    const c = await env.connect();
    const m = await env.mcp(c.access);
    const api = env.consoleApi(c.login.token);
    const id = await makeRequest(m, env, { max_price: PRICE.toString() });
    env.state.price = PRICE * 2n; // 仍在政策上限內，但超過 Claude 的 max_price
    const dev = "device-1aaaaaaa";
    assert.equal((await api.post(`/approvals/${id}/lock`, { deviceId: dev })).status, 200);
    const rp = await api.post(`/approvals/${id}/reprobe`, { deviceId: dev });
    assert.equal(rp.status, 409, JSON.stringify(rp.body));
    assert.equal(rp.body.error, "price_above_limit");
    const row = (await api.get(`/approvals/${id}`)).body.request;
    assert.equal(row.status, "FAILED");
    assert.equal(row.failure.code, "price_above_limit");
    assert.deepEqual(paidHits(env), []);
    // 沒有 max_price 的請求不受影響（reprobe 照舊更新價格）
    env.state.price = PRICE;
    const id2 = await makeRequest(m, env, { body: { n: 2 } });
    env.state.price = PRICE * 2n;
    const dev2 = "device-2bbbbbbb";
    await api.post(`/approvals/${id2}/lock`, { deviceId: dev2 });
    const rp2 = await api.post(`/approvals/${id2}/reprobe`, { deviceId: dev2 });
    assert.equal(rp2.status, 200);
    assert.equal(rp2.body.probe.priceChanged, true);
    await m.close();
  } finally {
    await env.close();
  }
});

test("max_price：exact 的條件改變使金額超過 Claude 給的上限，請求取消、不給 typed data", async () => {
  const env = await startPayEnv();
  try {
    const c = await env.connect();
    const m = await env.mcp(c.access);
    const api = env.consoleApi(c.login.token);
    const id = (await callExact(m, env, { max_price: PRICE.toString() })).body.request_id;
    env.exact.state.amount = PRICE * 3n;
    const dev = "device-1aaaaaaa";
    await api.post(`/approvals/${id}/lock`, { deviceId: dev });
    const td = await api.post(`/approvals/${id}/exact/typed-data`, { deviceId: dev });
    assert.equal(td.status, 409, JSON.stringify(td.body));
    assert.equal(td.body.error, "price_above_limit");
    const row = (await api.get(`/approvals/${id}`)).body.request;
    assert.equal(row.status, "FAILED");
    assert.equal(row.failure.code, "price_above_limit");
    assert.equal(env.exact.seen.filter((x) => x.startsWith("paid:")).length, 0);
    await m.close();
  } finally {
    await env.close();
  }
});

// ---------------------------------------------------------------------------
// 9. 背景的 INVALID_RECEIPT：已被收費，不能報成 FAILED
// ---------------------------------------------------------------------------

test("背景執行收到沒有有效票根的回應：供應商已計入，結局是 UNKNOWN（invalid_receipt，文字說明很可能已被收費），不是 FAILED", async () => {
  const env = await startPayEnv();
  try {
    const c = await env.connect();
    const m = await env.mcp(c.access);
    const api = env.consoleApi(c.login.token);
    const id = await makeRequest(m, env);
    env.state.dropReceipt = true;
    const ap = await consoleApprove(env, c.login.token, id);
    assert.equal(ap.deliver.status, 202);
    const done = await waitStatus(api, id);
    env.state.dropReceipt = false;
    assert.equal(done.status, "UNKNOWN", JSON.stringify(done));
    assert.equal(done.failure.code, "invalid_receipt");
    assert.match(done.failure.reason, /已計入用量/);
    assert.match(done.failure.reason, /不要重試/);
    const view = (await m.call("resume_payment", { request_id: id })).body;
    assert.equal(view.status, "unknown");
    assert.equal(view.charged, "probably");
    assert.equal(paidHits(env).length, 1);
    await m.close();
  } finally {
    await env.close();
  }
});
