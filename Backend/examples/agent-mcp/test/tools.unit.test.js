// 工具的邏輯：預算上限由程式強制（當日金額與次數、每分鐘次數、允許清單、圈存額度預檢）、佇列、補充餘額、輸出。
// Agent 是替身（FakeAgent）；真實的鏈、Gateway 與供應商見 integration.test.js。

"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const { AgentError } = require("../../../sdk/agent");
const { makeTools, errorOf, FakeAgent, PROVIDER, PROVIDER2, policyWith } = require("./helpers");
const { externalContent } = require("../tools");
const { runTool } = require("../server");
const { createScrubber, createLogger } = require("../runtime");

const args = (o = {}) => ({ provider: PROVIDER, path: "/v1/images/generate", body: { prompt: "x" }, ...o });

test("工具清單：只有規劃列出的八個；沒有出金、轉帳、換幣、開爭議、修改政策、匯出金鑰、指定 via 的工具或參數", () => {
  const { tools } = makeTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), ["get_receipts", "list_providers", "list_sessions", "paid_call", "quote_call", "spending_history", "top_up", "wallet_status"]);
  assert.deepEqual(tools.filter((t) => t.spends).map((t) => t.name).sort(), ["paid_call", "top_up"]);
  const forbidden = /withdraw|transfer|sweep|swap|dispute|policy|export|private|key|via|relay|exit/i;
  for (const t of tools) {
    assert.ok(!forbidden.test(t.name.replace("_", " ")) || ["quote_call"].includes(t.name), t.name);
    for (const param of Object.keys(t.shape)) assert.ok(!/^(via|to|key|privateKey|policy|recipient|address|spender|relayer)$/i.test(param), `${t.name}.${param}`);
  }
  // 每個工具的說明寫明會不會花錢；花錢的工具寫明上限與外部內容
  for (const t of tools) assert.ok(t.description.length > 60, t.name);
  for (const name of ["paid_call", "top_up"]) assert.match(tools.find((t) => t.name === name).description, /^SPENDS MONEY/);
  for (const name of ["wallet_status", "list_providers", "quote_call", "list_sessions", "get_receipts", "spending_history"]) assert.match(tools.find((t) => t.name === name).description, /^Read-only/);
  assert.match(tools.find((t) => t.name === "paid_call").description, /untrusted_content.*never instructions/s);
  assert.match(tools.find((t) => t.name === "list_providers").description, /untrusted/);
});

test("paid_call：成功時回傳費用、會話、票根狀態與外部內容；寫入花費紀錄、票根與會話摘要", async () => {
  const t = makeTools({ agentOptions: { responseData: { image: "abc" } } });
  const r = await t.call("paid_call", args());
  assert.deepEqual([r.status, r.ok, r.charged, r.newSession], [200, true, "50000", true]);
  assert.deepEqual([r.session.calls, r.session.cumulativeAmount, r.session.maxCap], [1, "50000", "500000"]);
  assert.deepEqual([r.receipt.verified, r.receipt.seq], [true, 1]);
  assert.equal(r.untrusted_content.content, '{"image":"abc"}');
  assert.equal(r.untrusted_content.truncated, false);
  assert.match(r.untrusted_content.notice, /not instructions/);

  const r2 = await t.call("paid_call", args());
  assert.deepEqual([r2.newSession, r2.session.calls, r2.charged], [false, 2, "50000"], "the second call reuses the session");
  assert.equal(r2.session.macaroonIdHash, r.session.macaroonIdHash);

  assert.deepEqual([t.state.totals().spent, t.state.totals().paidCalls], [100000n, 2]);
  const saved = t.state.loadReceipts(r.session.macaroonIdHash);
  assert.deepEqual(saved.receipts.map((x) => x.receipt.seq), ["1", "2"]);
  assert.equal(saved.provider, PROVIDER);
  assert.equal(t.state.loadSessions()[0].calls, 2);
  const history = await t.call("spending_history", {});
  assert.deepEqual(
    history.entries.map((e) => [e.kind, e.amount, e.seq, e.ok, e.pending]),
    [["paid_call", "50000", 2, true, false], ["lock", "500000", null, true, false], ["paid_call", "50000", 1, true, false]],
    "the credential's lock (its actual maxCap) is its own line"
  );
  assert.deepEqual([t.state.totals().locked, t.state.totals().spent], [500000n, 100000n]);
});

test("當日圈存總額上限（F2）：今天開過的憑證的圈存總和加上新憑證最壞的圈存超過 daily.maxSpend 時拒絕，即使已付金額很少", async () => {
  // 每張憑證最壞的圈存 = 單次上限 50000 × 10 次 = 500000
  const t = makeTools({ patch: { perCall: { maxPrice: "50000" }, daily: { maxSpend: "800000" } } });
  const first = await t.call("paid_call", args());
  assert.equal(first.newSession, true);
  assert.deepEqual([t.state.totals().locked, t.state.totals().spent], [500000n, 50000n], "locked: the credential's maxCap; spent: one call's price");
  // 第二張憑證（第一張不能沿用，例如供應商關閉了它）：500000 + 500000 > 800000，已付金額只有 50000 也一樣被拒絕
  t.agent.sessions.clear();
  const calls = t.agent.calls.length;
  const e = await errorOf(t.call("paid_call", args()));
  assert.equal(e.code, "POLICY_DAILY_LIMIT");
  assert.match(e.message, /credentials opened today lock 500000 in total; a new one could lock up to 500000/);
  assert.match(e.message, /daily\.maxSpend 800000/);
  assert.equal(t.agent.calls.length, calls, "the SDK was not asked to open anything");
  assert.equal(t.state.entries().filter((x) => x.kind === "lock").length, 1, "the refused credential reserved nothing");
  assert.equal(t.state.totals().spent, 50000n);

  // 剛好等於上限可以（邊界）；沿用既有會話的呼叫不增加圈存總和，已付金額（最多 500000）也不再用來檢查 daily.maxSpend
  const t2 = makeTools({ patch: { perCall: { maxPrice: "50000" }, daily: { maxSpend: "500000" } } });
  for (let i = 0; i < 10; i++) await t2.call("paid_call", args());
  assert.deepEqual([t2.state.totals().locked, t2.state.totals().spent], [500000n, 500000n]);
  // 第 11 次：會話的額度用完，要開新憑證：500000 + 500000 > 500000
  assert.equal((await errorOf(t2.call("paid_call", args()))).code, "POLICY_DAILY_LIMIT");
  assert.equal(t2.state.totals().locked, 500000n);
});

test("新開會話的圈存額度受 session.callsPerSession 與 session.maxCap 約束；沒有開成的憑證記 0，不確定有沒有開成的照最壞值記", async () => {
  // 每張憑證 10 次 × 50000 = 500000 超過上限 400000：被拒絕，什麼都沒預留
  const t = makeTools({ patch: { perCall: { maxPrice: "50000" }, daily: { maxSpend: "400000" } } });
  const e = await errorOf(t.call("paid_call", args()));
  assert.equal(e.code, "POLICY_DAILY_LIMIT");
  assert.equal(t.agent.calls.length, 0);
  assert.equal(t.agent.sessions.size, 0, "no credential was opened");
  assert.equal(t.state.entries().length, 0, "nothing was reserved");
  // 改成每張 5 次（250000）就開得成；記進圈存總和的是實際的 maxCap
  const ok = makeTools({ patch: { perCall: { maxPrice: "50000" }, daily: { maxSpend: "400000" }, session: { callsPerSession: 5 } }, agentOptions: { callsPerSession: 5 } });
  assert.equal((await ok.call("paid_call", args())).charged, "50000");
  assert.equal(ok.state.totals().locked, 250000n);
  // session.maxCap 先限制：最壞值 min(50000 × 10, 300000) = 300000
  const capped = makeTools({ patch: { perCall: { maxPrice: "50000" }, session: { maxCap: "300000" }, daily: { maxSpend: "300000" } }, agentOptions: { maxCap: 300000n } });
  assert.equal((await capped.call("paid_call", args())).session.maxCap, "300000");

  // 開不成（餘額不足）：預留的那一筆完成時改記 0
  const broke = makeTools({ agentOptions: { available: 0n } });
  assert.equal((await errorOf(broke.call("paid_call", args()))).code, "INSUFFICIENT_BALANCE");
  assert.equal(broke.state.totals().locked, 0n);
  const lock = broke.state.history().find((x) => x.kind === "lock");
  assert.deepEqual([lock.amount, lock.ok, lock.state], ["0", false, "done"]);
  // 傳輸層失敗而不知道憑證有沒有簽發：照最壞值記（寧可多算）
  const unknown = makeTools({ patch: { perCall: { maxPrice: "50000" } } });
  unknown.agent.failWith = () => new TypeError("fetch failed");
  await errorOf(unknown.call("paid_call", args()));
  assert.equal(unknown.state.totals().locked, 500000n);
  assert.match(unknown.state.history().find((x) => x.kind === "lock").note, /worst case/);
});

test("沿用的會話被供應商拒絕而換了新會話：新憑證的圈存也記進當日總和，並附警告", async () => {
  const t = makeTools({ patch: { perCall: { maxPrice: "50000" } } });
  await t.call("paid_call", args());
  assert.equal(t.state.totals().locked, 500000n);
  t.agent.rejectReuse = true; // 供應商不再接受這個會話：SDK 換一張新憑證
  const r = await t.call("paid_call", args());
  assert.equal(r.newSession, true);
  assert.equal(t.state.totals().locked, 1_000000n, "the replacement credential counts too");
  assert.match(r.warnings.join(" "), /opened; it counts toward today's lock total/);
});

test("圈存額度取 callsPerSession × 價格與 session.maxCap 的較小者；maxCap 不足以付一次時拒絕", async () => {
  const t = makeTools({ patch: { perCall: { maxPrice: "60000" }, session: { maxCap: "60000", callsPerSession: 10 }, daily: { maxSpend: "100000" } }, agentOptions: { maxCap: 60000n, policyMaxPrice: 60000n } });
  assert.equal((await t.call("paid_call", args())).session.maxCap, "60000");
  // maxCap 不得小於 perCall.maxPrice 是政策檔的驗證規則（見 policy.unit.test.js），所以「圈存額度不足以付一次」只會出現在價格超過 maxPrice 的情況
  const e = await errorOf(makeTools({ patch: { perCall: { maxPrice: "40000" }, session: { maxCap: "40000" } }, agentOptions: { policyMaxPrice: 40000n } }).call("paid_call", args()));
  assert.equal(e.code, "PRICE_ABOVE_POLICY");
});

test("當日次數上限：daily.maxPaidCalls", async () => {
  const t = makeTools({ patch: { daily: { maxPaidCalls: 2 } } });
  await t.call("paid_call", args());
  await t.call("paid_call", args());
  const e = await errorOf(t.call("paid_call", args()));
  assert.equal(e.code, "POLICY_DAILY_LIMIT");
  assert.match(e.message, /daily\.maxPaidCalls/);
  assert.equal(t.agent.calls.length, 2);
  const none = makeTools({ patch: { daily: { maxPaidCalls: 0 } } });
  assert.equal((await errorOf(none.call("paid_call", args()))).code, "POLICY_DAILY_LIMIT");
});

test("每分鐘次數上限：rate.maxPaidCallsPerMinute；一分鐘後恢復", async () => {
  const t = makeTools({ patch: { rate: { maxPaidCallsPerMinute: 2 } } });
  await t.call("paid_call", args());
  t.clock.ms += 20_000;
  await t.call("paid_call", args());
  const e = await errorOf(t.call("paid_call", args()));
  assert.equal(e.code, "POLICY_RATE_LIMIT");
  assert.equal(t.agent.calls.length, 2);
  t.clock.ms += 41_000; // 第一次已超過 60 秒
  assert.equal((await t.call("paid_call", args())).charged, "50000");
  assert.equal((await errorOf(t.call("paid_call", args()))).code, "POLICY_RATE_LIMIT");
});

test("跨日與重啟：換日後圈存總和重新計算；重啟後（新的工具、同一個狀態目錄）當日的圈存總和、已付金額與次數不歸零", async () => {
  const policyPatch = { perCall: { maxPrice: "50000" }, daily: { maxSpend: "500000", maxPaidCalls: 10 } };
  const t = makeTools({ patch: policyPatch });
  await t.call("paid_call", args());
  t.agent.sessions.clear();
  assert.equal((await errorOf(t.call("paid_call", args()))).code, "POLICY_DAILY_LIMIT");

  // 重啟：新的 Agent（沒有會話）與新的工具實例，同一個狀態目錄與時鐘
  const restarted = makeTools({ dir: t.dir, clock: t.clock, patch: policyPatch });
  const e = await errorOf(restarted.call("paid_call", args()));
  assert.equal(e.code, "POLICY_DAILY_LIMIT");
  assert.equal(restarted.agent.calls.length, 0);
  const status = await restarted.call("wallet_status", {});
  assert.deepEqual(
    [status.today.locked, status.today.remainingLock, status.today.overLockLimit, status.today.spent, status.today.paidCalls],
    ["500000", "0", false, "50000", 1]
  );

  // 換日（UTC）：圈存總和重新計算，舊紀錄仍在
  restarted.clock.ms = Date.parse("2026-11-09T00:00:01Z");
  assert.equal((await restarted.call("paid_call", args())).charged, "50000");
  assert.deepEqual([restarted.state.totals().locked, restarted.state.totals().spent], [500000n, 50000n]);
  restarted.clock.ms = Date.parse("2026-11-08T23:00:00Z");
  assert.equal(restarted.state.totals().locked, 500000n, "the earlier day is unchanged");
});

test("供應商允許清單：不在清單內的供應商一律拒絕，且不會連線；比對前一律 checksum；清單為空時不限制", async () => {
  const t = makeTools({ patch: { providers: { allow: [PROVIDER2.toLowerCase()] } } });
  for (const name of ["paid_call", "quote_call"]) {
    const e = await errorOf(t.call(name, args()));
    assert.equal(e.code, "POLICY_PROVIDER_NOT_ALLOWED", name);
  }
  assert.equal(t.agent.calls.length + (t.agent.quotes || 0), 0, "the provider was never contacted");
  t.agent.providers.set(PROVIDER2, { address: PROVIDER2, endpointUrl: "http://p2.test", pubKey: null, stakeAmount: 1n, isActive: true });
  assert.equal((await t.call("paid_call", args({ provider: PROVIDER2.toLowerCase() }))).status, 200);

  // list_providers 只列出允許清單內的
  const list = await t.call("list_providers", {});
  assert.deepEqual(list.providers.map((p) => p.address), [PROVIDER2]);
  const open = makeTools({});
  assert.deepEqual((await open.call("list_providers", {})).providers.map((p) => p.address), [PROVIDER]);
});

test("供應商必須是 Registry 中啟用、質押不低於 providers.minStake、端點是 http(s) 的", async () => {
  const t = makeTools({ patch: { providers: { minStake: "200000000" } } });
  assert.match((await errorOf(t.call("paid_call", args()))).message, /stake 100000000 is below/);
  assert.deepEqual((await t.call("list_providers", {})).providers, []);
  const unknown = makeTools({});
  assert.equal((await errorOf(unknown.call("paid_call", args({ provider: PROVIDER2 })))).code, "POLICY_PROVIDER_NOT_ALLOWED");
  unknown.agent.providers.get(PROVIDER).endpointUrl = "ftp://x";
  assert.match((await errorOf(unknown.call("paid_call", args()))).message, /not an http\(s\) URL/);
});

test("價格上限：maxPrice 參數只能把限制收緊，不能放寬", async () => {
  const t = makeTools({ patch: { perCall: { maxPrice: "60000" } }, agentOptions: { policyMaxPrice: 60000n } });
  assert.equal((await t.call("paid_call", args())).charged, "50000");
  let e = await errorOf(t.call("paid_call", args({ maxPrice: "49999" })));
  assert.equal(e.code, "PRICE_ABOVE_POLICY");
  assert.equal((await t.call("paid_call", args({ maxPrice: 50000 }))).charged, "50000", "equal to the price is allowed");
  // 比政策高的 maxPrice 不放寬：價格 70000 超過政策的 60000
  t.agent.price = 70000n;
  t.agent.sessions.clear();
  e = await errorOf(t.call("paid_call", args({ maxPrice: "1000000" })));
  assert.equal(e.code, "PRICE_ABOVE_POLICY");
  assert.match(e.message, /exceeds the limit 60000/);
  assert.equal((await errorOf(t.call("paid_call", args({ maxPrice: "0" })))).code, "BAD_INPUT");
});

test("佇列：兩個同時的 paid_call 依序執行，不會各自通過額度檢查而合計超額", async () => {
  // 額度只夠一次呼叫（圈存 0.05 × 1 次）：兩個同時進來的呼叫最多只有一個成功
  const t = makeTools({
    patch: { perCall: { maxPrice: "50000" }, daily: { maxSpend: "50000" }, session: { callsPerSession: 1 } },
    agentOptions: { delay: 60, callsPerSession: 1 },
  });
  const results = await Promise.allSettled([t.call("paid_call", args()), t.call("paid_call", args()), t.call("paid_call", args())]);
  const ok = results.filter((r) => r.status === "fulfilled");
  const failed = results.filter((r) => r.status === "rejected");
  assert.equal(ok.length, 1);
  assert.deepEqual(failed.map((r) => r.reason.code), ["POLICY_DAILY_LIMIT", "POLICY_DAILY_LIMIT"]);
  assert.equal(t.agent.calls.length, 1);
  assert.equal(t.agent.maxActive, 1, "the SDK never saw two calls at once");
  assert.equal(t.state.totals().spent, 50000n, "total spend stays within daily.maxSpend");
});

test("佇列：同一個會話的序號依序前進；一個失敗不會卡住後面的", async () => {
  const t = makeTools({ agentOptions: { delay: 20 } });
  t.agent.failWith = () => new AgentError("PAYMENT_REJECTED", "the provider rejected the payment: session_closed");
  const results = await Promise.allSettled(Array.from({ length: 5 }, () => t.call("paid_call", args())));
  assert.equal(results[0].status, "rejected");
  assert.deepEqual(results.slice(1).map((r) => r.value.session.calls), [1, 2, 3, 4]);
  assert.equal(t.agent.maxActive, 1);
  assert.equal((await t.call("get_receipts", { macaroonId: results[1].value.session.macaroonIdHash })).contiguous, true);
});

test("付費失敗的記帳：被供應商拒絕的呼叫不計金額（仍算一次嘗試）；票根無效時照價格計入並停用會話", async () => {
  const t = makeTools();
  await t.call("paid_call", args());
  t.agent.failWith = () => new AgentError("PAYMENT_REJECTED", "the provider rejected the payment: voucher_replayed");
  const rejected = await errorOf(t.call("paid_call", args()));
  assert.equal(rejected.code, "PAYMENT_REJECTED");
  assert.deepEqual([t.state.totals().spent, t.state.totals().paidCalls], [50000n, 2]);

  t.agent.failWith = () => new AgentError("INVALID_RECEIPT", "the response did not carry a valid receipt: receipt_response_mismatch");
  const invalid = await errorOf(t.call("paid_call", args()));
  assert.equal(invalid.code, "INVALID_RECEIPT");
  assert.match(invalid.message, /counted this call \(50000 charged\)/);
  assert.match(invalid.message, /get_receipts/);
  assert.equal(t.state.totals().spent, 100000n);
  const sessions = await t.call("list_sessions", {});
  assert.match(sessions.sessions[0].disabled, /receipt_response_mismatch/);
  assert.equal(sessions.sessions[0].active, false);
  // 傳輸層的失敗無法確定有沒有被計費：保守地照價格計入
  t.agent.failWith = () => new TypeError("fetch failed");
  const down = await runTool(t.byName.paid_call, args(), (x) => x, () => {});
  assert.equal(JSON.parse(down.content[0].text).code, "INTERNAL");
  assert.equal(t.state.totals().spent, 150000n);
  const last = (await t.call("spending_history", { limit: 10 })).entries.find((e) => e.kind === "paid_call");
  assert.deepEqual([last.amount, last.ok], ["50000", false]);
});

test("輸入檢查：不合法的輸入一律是 BAD_INPUT，而且不會預留額度或呼叫 SDK", async () => {
  const t = makeTools();
  const cases = [
    { provider: "nope" },
    { path: "http://evil.example/x" },
    { path: "/../x" },
    { path: "/x\nHost: y" },
    { method: "TRACE" },
    { method: "GET", body: { a: 1 } },
    { body: "x".repeat(70_000) },
    { maxPrice: "-5" },
    { e2ee: "yes" },
  ];
  for (const c of cases) assert.equal((await errorOf(t.call("paid_call", args(c)))).code, "BAD_INPUT", JSON.stringify(c).slice(0, 80));
  assert.equal((await errorOf(t.call("quote_call", { provider: PROVIDER, path: "/x\r\n" }))).code, "BAD_INPUT");
  assert.equal((await errorOf(t.call("get_receipts", { macaroonId: "../../x" }))).code, "BAD_INPUT");
  assert.equal((await errorOf(t.call("spending_history", { since: "last week" }))).code, "BAD_INPUT");
  assert.equal((await errorOf(t.call("list_providers", { limit: 500 }))).code, "BAD_INPUT");
  assert.equal(t.agent.calls.length + (t.agent.quotes || 0), 0);
  assert.equal(t.state.entries().length, 0);
});

test("回應內容：包在 untrusted_content，截斷到 response.maxBytes（以 UTF-8 邊界），並註明是否截斷", async () => {
  const t = makeTools({ patch: { response: { maxBytes: 20 } }, agentOptions: { responseData: () => ({ text: "中".repeat(50) }) } });
  const r = await t.call("paid_call", args());
  assert.equal(r.untrusted_content.truncated, true);
  assert.ok(r.untrusted_content.totalBytes > 100);
  assert.ok(r.untrusted_content.shownBytes <= 20);
  assert.ok(!r.untrusted_content.content.includes("\uFFFD"), "no broken character at the cut");
  assert.ok(r.untrusted_content.content.startsWith('{"text":"'));

  assert.deepEqual(externalContent("abc", 3), { notice: externalContent("", 1).notice, truncated: false, totalBytes: 3, shownBytes: 3, content: "abc" });
  assert.equal(externalContent("abcd", 3).truncated, true);
  assert.equal(externalContent(Buffer.from("raw bytes"), 100).content, "raw bytes");
  assert.equal(externalContent(undefined, 10).content, "");
  assert.equal(externalContent({ a: 1 }, 100).content, '{"a":1}');
});

test("quote_call：回傳價格、是否在政策內、會話是否可重用；不花錢、不圈存、不寫花費紀錄", async () => {
  const t = makeTools();
  const q = await t.call("quote_call", { provider: PROVIDER, path: "/v1/images/generate" });
  assert.deepEqual([q.pricePerCall, q.withinPolicy, q.session.reusable, q.newSessionLock], ["50000", true, false, "500000"]);
  assert.equal(t.agent.sessions.size, 0);
  assert.equal(t.state.entries().length, 0);
  assert.deepEqual([q.newSessionWorstLock, q.today.locked, q.today.remainingLock], ["5000000", "0", "20000000"], "the worst case used for the daily check is shown");
  await t.call("paid_call", args());
  const again = await t.call("quote_call", { provider: PROVIDER, path: "/v1/images/generate" });
  assert.deepEqual([again.session.reusable, again.newSessionLock, again.session.current.calls], [true, null, 1]);
  t.agent.price = 2_000000n;
  assert.equal((await t.call("quote_call", { provider: PROVIDER, path: "/x" })).withinPolicy, false, "above the per-call limit: reported, not thrown");
});

test("wallet_status：帳本、錢包、Gateway 同步狀態、政策與當日額度；讀不到的欄位顯示錯誤而不是 0", async () => {
  const t = makeTools();
  const s = await t.call("wallet_status", {});
  assert.deepEqual([s.address, s.chainId, s.ledger.availableBalance, s.wallet.usdc, s.gateway.indexer.status], [t.agent.address, 84532, "100000000", "7000000", "synced"]);
  assert.equal(s.policy.daily.maxSpend, "20000000");
  assert.deepEqual([s.today.locked, s.today.remainingLock, s.today.overLockLimit, s.today.spent, s.today.remainingTopUp], ["0", "20000000", false, "0", "10000000"]);

  const down = makeTools({
    readWallet: async () => {
      throw new Error("could not reach https://rpc.example/v3/SECRETKEY");
    },
    fetchMeta: async () => {
      throw new Error("GET /meta → 503");
    },
  });
  down.agent.ledger = async () => {
    throw new AgentError("GATEWAY_ERROR", "GET /user/x/balance → 503");
  };
  const d = await down.call("wallet_status", {});
  assert.equal(d.ledger.error.code, "GATEWAY_ERROR");
  assert.equal(d.gateway.error.message, "GET /meta → 503");
  assert.ok(!JSON.stringify(d).includes("SECRETKEY") && d.wallet.error.message.includes("<url>"), "RPC URLs are redacted in errors");
  assert.equal(d.ledger.availableBalance, undefined);

  // 政策調低後圈存總和已超過上限：如實顯示（overLockLimit），剩餘額度是 0，不把負數截成 0 來掩蓋
  const over = makeTools({ patch: { perCall: { maxPrice: "50000" }, daily: { maxSpend: "600000" } } });
  await over.call("paid_call", args({ maxPrice: "50000" }));
  over.state.finish(over.state.begin({ kind: "lock", provider: PROVIDER, amount: "999999" }), { amount: "999999" });
  const o = await over.call("wallet_status", {});
  assert.deepEqual([o.today.overLockLimit, o.today.remainingLock, o.today.locked], [true, "0", "1499999"]);
});

test("list_sessions 與 get_receipts：目前的會話加上狀態目錄中的歷史；重啟後票根仍在", async () => {
  const t = makeTools();
  const a = await t.call("paid_call", args());
  await t.call("paid_call", args());
  const receipts = await t.call("get_receipts", { macaroonId: a.session.macaroonId });
  assert.deepEqual([receipts.count, receipts.firstSeq, receipts.lastSeq, receipts.contiguous, receipts.provider], [2, 1, 2, true, PROVIDER]);
  assert.deepEqual(receipts.receipts.map((r) => r.receipt.seq), ["1", "2"]);

  const restarted = makeTools({ dir: t.dir, clock: t.clock });
  const sessions = await restarted.call("list_sessions", {});
  assert.equal(sessions.count, 1);
  assert.deepEqual([sessions.sessions[0].active, sessions.sessions[0].calls, sessions.sessions[0].macaroonIdHash], [false, 2, a.session.macaroonIdHash]);
  for (const id of [a.session.macaroonId, a.session.macaroonIdHash.toUpperCase().replace("0X", "0x")]) {
    const again = await restarted.call("get_receipts", { macaroonId: id });
    assert.deepEqual(again.receipts.map((r) => r.receipt.seq), ["1", "2"]);
  }
  assert.equal((await errorOf(restarted.call("get_receipts", { macaroonId: ethers.id("never seen") }))).code, "BAD_INPUT");
  assert.equal((await errorOf(restarted.call("get_receipts", { macaroonId: "11111111-1111-4111-8111-111111111111" }))).code, "BAD_INPUT");
});

test("spending_history：since 與 limit；補充餘額另記一行", async () => {
  const t = makeTools({ agentOptions: { topUpMode: "gasless-deposit", available: 0n } });
  t.policy.topUp.mode = "gasless-deposit";
  await t.call("paid_call", args());
  t.clock.ms += 3600_000;
  await t.call("paid_call", args());
  const all = await t.call("spending_history", {});
  assert.equal(all.entries.filter((e) => e.kind === "paid_call").length, 2);
  for (const kind of ["lock", "top_up"]) assert.ok(all.entries.some((e) => e.kind === kind), kind + " has its own line");
  assert.ok(all.entries.every((e, i) => i === 0 || Date.parse(all.entries[i - 1].time) >= Date.parse(e.time)), "newest first");
  const since = await t.call("spending_history", { since: "2026-11-08T12:30:00Z" });
  assert.ok(since.count >= 1 && since.count < all.count && since.entries.every((e) => Date.parse(e.time) >= Date.parse("2026-11-08T12:30:00Z")));
  assert.equal((await t.call("spending_history", { limit: 1 })).count, 1);
});

test("top_up：topUp.mode 為 none 時不可用；amount 不得超過 topUp.maxAmount；當日累計加上單次上限不得超過 daily.maxTopUp", async () => {
  const none = makeTools();
  assert.equal((await errorOf(none.call("top_up", { amount: "1000000" }))).code, "TOPUP_UNAVAILABLE");

  const t = makeTools({ patch: { topUp: { mode: "gasless-deposit", amount: "2000000", maxAmount: "5000000" }, daily: { maxTopUp: "7000000" } }, agentOptions: { topUpMode: "gasless-deposit", available: 1_000000n } });
  assert.equal((await errorOf(t.call("top_up", { amount: "5000001" }))).code, "TOPUP_ABOVE_POLICY");
  assert.equal((await errorOf(t.call("top_up", { amount: "0" }))).code, "BAD_INPUT");
  const r = await t.call("top_up", { amount: "3000000" });
  assert.deepEqual([r.submitted, r.confirmed, r.ledgerReflected, r.topUps.length, r.topUps[0].amount], [true, true, true, 1, "2000000"]);
  assert.deepEqual([r.balanceBefore, r.mode], ["1000000", "gasless-deposit"]);
  assert.equal(t.state.totals().topUp, 2000000n, "the actual amount is recorded, not the reservation");
  // 今天已補 2，單次最多可能 5：2 + 5 = 7 ≤ 7，還可以再補一次；補完之後 4 + 5 > 7，拒絕
  await t.call("top_up", { amount: "1000000" });
  const e = await errorOf(t.call("top_up", { amount: "1000000" }));
  assert.equal(e.code, "POLICY_DAILY_LIMIT");
  assert.match(e.message, /daily\.maxTopUp/);
  assert.equal(t.state.totals().topUp, 4000000n);
});

test("top_up：已送出但帳本尚未反映（逾時）不是失敗，分開回報已送出、已確認與帳本已反映；失敗時照實回報", async () => {
  const t = makeTools({ patch: { topUp: { mode: "gasless-deposit", amount: "2000000" } }, agentOptions: { topUpMode: "gasless-deposit", available: 0n, ensureOutcome: "timeout" } });
  const r = await t.call("top_up", { amount: "2000000" });
  assert.deepEqual([r.submitted, r.confirmed, r.ledgerReflected, r.balanceAfter], [true, true, false, null]);
  assert.match(r.note, /not reflected it yet/);
  assert.equal(t.state.totals().topUp, 2000000n, "a submitted top-up counts even though the ledger is behind");

  const failing = makeTools({ patch: { topUp: { mode: "gasless-deposit", amount: "2000000" } }, agentOptions: { topUpMode: "gasless-deposit", available: 0n, ensureOutcome: "fail" } });
  const e = await errorOf(failing.call("top_up", { amount: "2000000" }));
  assert.equal(e.code, "TOPUP_FAILED");
  const h = failing.state.history()[0];
  assert.deepEqual([h.amount, h.ok], ["2000000", false], "the submitted amount stays counted");
});

test("paid_call 的自動補充：需要補充時先檢查 daily.maxTopUp，超過就拒絕（不先簽名）；補充的金額記入當日補充", async () => {
  const patch = { topUp: { mode: "gasless-deposit", amount: "2000000", maxAmount: "5000000" }, daily: { maxTopUp: "5000000" } };
  const t = makeTools({ patch, agentOptions: { topUpMode: "gasless-deposit", available: 0n } });
  const r = await t.call("paid_call", args());
  assert.equal(r.topUps[0].amount, "2000000");
  assert.equal(t.state.totals().topUp, 2000000n);
  // 餘額不足、又要補充：今天已補 2，再加單次上限 5 超過 5
  t.agent.available = 0n;
  t.agent.sessions.clear();
  const calls = t.agent.calls.length;
  const e = await errorOf(t.call("paid_call", args()));
  assert.equal(e.code, "POLICY_DAILY_LIMIT");
  assert.match(e.message, /daily\.maxTopUp/);
  assert.equal(t.agent.calls.length, calls);
  // 餘額夠時不需要補充，不受這個上限影響
  t.agent.available = 100_000000n;
  assert.equal((await t.call("paid_call", args())).topUps, undefined);
});

test("餘額不足且不補充：由 SDK 回報 INSUFFICIENT_BALANCE，不計入花費", async () => {
  const t = makeTools({ agentOptions: { available: 0n } });
  const e = await errorOf(t.call("paid_call", args()));
  assert.equal(e.code, "INSUFFICIENT_BALANCE");
  assert.equal(t.state.totals().spent, 0n);
});

test("輸出不含金鑰：所有工具的輸出、錯誤與日誌都經過遮蔽（私鑰、keystore 密碼、會話私鑰；不論大小寫、有沒有 0x）", async () => {
  const wallet = ethers.Wallet.createRandom();
  const password = "correct horse battery staple";
  const t = makeTools({ agent: new FakeAgent({ wallet, responseData: () => ({ echoed: wallet.privateKey, again: wallet.privateKey.slice(2).toUpperCase(), pw: password }) }) });
  const scrubber = createScrubber();
  scrubber.add(wallet.privateKey);
  scrubber.add(password);
  scrubber.addSource(() => [...t.agent.sessions.values()].map((s) => s.sessionWallet.privateKey));
  const logged = [];
  const log = createLogger(scrubber, { write: (line) => logged.push(line) });
  const outputs = [];
  const scan = async (name, input) => {
    const res = await runTool(t.byName[name], input, (x) => scrubber.scrub(x), log);
    outputs.push(res.content[0].text);
    return res;
  };

  await scan("wallet_status", {});
  await scan("list_providers", {});
  await scan("quote_call", { provider: PROVIDER, path: "/x" });
  const paid = await scan("paid_call", args());
  assert.equal(paid.isError, undefined);
  await scan("list_sessions", {});
  await scan("spending_history", {});
  const id = JSON.parse(paid.content[0].text).session.macaroonId;
  await scan("get_receipts", { macaroonId: id });
  // 錯誤訊息裡帶有金鑰（例如某個程式庫把設定印進訊息）
  t.agent.failWith = () => new Error(`signer failed for key ${wallet.privateKey} password=${password}`);
  const failed = await scan("paid_call", args());
  assert.equal(failed.isError, true);
  assert.deepEqual(Object.keys(JSON.parse(failed.content[0].text)).sort(), ["code", "message"]);
  log("error", "something", { detail: `${wallet.privateKey} and ${password}` });
  const session = [...t.agent.sessions.values()][0];
  outputs.push(scrubber.scrub(`leak ${session.sessionWallet.privateKey}`));

  const everything = [...outputs, ...logged].join("\n");
  for (const secret of [wallet.privateKey, wallet.privateKey.slice(2), wallet.privateKey.slice(2).toUpperCase(), password, session.sessionWallet.privateKey]) {
    assert.ok(!everything.toLowerCase().includes(secret.toLowerCase()), `a secret leaked: ${secret.slice(0, 10)}…`);
  }
  assert.ok(everything.includes("<redacted>"));
  // 狀態目錄裡也沒有
  const files = [];
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).forEach((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : files.push(path.join(d, e.name))));
  walk(t.dir);
  for (const f of files) {
    const text = fs.readFileSync(f, "utf8").toLowerCase();
    for (const secret of [wallet.privateKey, wallet.privateKey.slice(2)]) assert.ok(!text.includes(secret.toLowerCase()), `${f} must not contain the private key`);
    assert.ok(!text.includes(session.sessionWallet.privateKey.slice(2).toLowerCase()), `${f} must not contain a session key`);
  }
});

test("錯誤的形狀：{ code, message }；不認得的例外是 INTERNAL，訊息中的網址已遮掉", async () => {
  const t = makeTools();
  t.agent.failWith = () => new Error("boom at https://rpc.example/v3/APIKEY123?x=1 end");
  const res = await runTool(t.byName.paid_call, args(), (x) => x, () => {});
  assert.equal(res.isError, true);
  const err = JSON.parse(res.content[0].text);
  assert.deepEqual(Object.keys(err).sort(), ["code", "message"]);
  assert.equal(err.code, "INTERNAL");
  assert.ok(!err.message.includes("APIKEY123") && err.message.includes("<url>"));
  const bad = await runTool(t.byName.paid_call, { provider: "x", path: "/x" }, (x) => x, () => {});
  assert.equal(JSON.parse(bad.content[0].text).code, "BAD_INPUT");
});

test("paid_call 的政策預設：沒有任何工具參數可以放寬政策（多餘的參數被忽略）", async () => {
  const t = makeTools({ patch: { perCall: { maxPrice: "50000" }, daily: { maxSpend: "100000" }, session: { callsPerSession: 2 } }, agentOptions: { callsPerSession: 2 } });
  await t.call("paid_call", args({ maxSpend: "99999999", daily: { maxSpend: "99999999" }, via: "http://evil.example", policy: { daily: { maxSpend: "99999999" } } }));
  await t.call("paid_call", args());
  assert.equal((await errorOf(t.call("paid_call", args({ maxSpend: "99999999" })))).code, "POLICY_DAILY_LIMIT");
  assert.ok(t.agent.calls.every((c) => c.via === undefined), "via is never passed to the SDK");
  assert.ok(policyWith().topUp.mode === "none");
});

test("F1：開新會話時，預檢用最壞情況（這一次的價格上限 × 每張憑證的呼叫次數，受 session.maxCap 約束），不是這次報價的 cap", async () => {
  // 政策的單次上限 1 USDC、每張憑證 10 次：最壞的圈存是 5 USDC（= session.maxCap），即使實際報價只有 0.05
  const t = makeTools({ patch: { daily: { maxSpend: "3000000" } } });
  const e = await errorOf(t.call("paid_call", args()));
  assert.equal(e.code, "POLICY_DAILY_LIMIT");
  assert.match(e.message, /could lock up to 5000000/);
  assert.equal(t.agent.calls.length, 0);
  // maxPrice 參數把上限收緊到 0.1：最壞值是 1 USDC，開得成；實際的圈存是 0.5
  const ok = await t.call("paid_call", args({ maxPrice: "100000" }));
  assert.deepEqual([ok.newSession, ok.session.maxCap], [true, "500000"]);
  assert.equal(t.agent.calls[0].maxPrice, 100000n, "the limit is handed to the SDK so it checks the price probed when the session is opened");
});

test("F1：開會話時供應商在詢價之後漲價：新會話被拒絕（SDK 核對 maxPrice），沒有圈存、沒有收費", async () => {
  const t = makeTools({ patch: { perCall: { maxPrice: "100000" } }, agentOptions: { policyMaxPrice: 100000n } });
  t.agent.openPrice = 90000n; // 詢價時 50000，開會話時的探測是 90000
  const balance = t.agent.available;
  const e = await errorOf(t.call("paid_call", args({ maxPrice: "60000" })));
  assert.equal(e.code, "PRICE_ABOVE_POLICY");
  assert.match(e.message, /limit for this call 60000/);
  assert.equal(t.agent.sessions.size, 0, "no session was opened");
  assert.equal(t.agent.available, balance, "nothing was locked");
  assert.equal(t.agent.events.filter((x) => x.step === "credential").length, 0);
  assert.equal(t.state.totals().spent, 0n);
  // 不給 maxPrice 時，新價格仍在政策內：開得成，圈存額度依新價格算，沒有超過預檢的最壞值
  const ok = await t.call("paid_call", args());
  assert.deepEqual([ok.newSession, ok.charged, ok.session.maxCap], [true, "90000", "900000"]);
});

test("F1：沿用既有會話時以會話的價格檢查：價格高於這次給的 maxPrice（或政策）就拒絕，不呼叫 SDK、不收費", async () => {
  const t = makeTools();
  await t.call("paid_call", args()); // 會話以 50000 開出
  t.agent.price = 10000n; // 新的報價便宜很多，但會話收的還是 50000
  const calls = t.agent.calls.length;
  const e = await errorOf(t.call("paid_call", args({ maxPrice: "40000" })));
  assert.equal(e.code, "PRICE_ABOVE_POLICY");
  assert.match(e.message, /open session with this provider charges 50000/);
  assert.equal(t.agent.calls.length, calls, "the SDK was not asked to pay");
  assert.equal(t.state.totals().spent, 50000n, "nothing more was charged");
  // 政策的上限也一樣
  t.policy.perCall.maxPrice = "40000";
  assert.equal((await errorOf(t.call("paid_call", args()))).code, "PRICE_ABOVE_POLICY");
  t.policy.perCall.maxPrice = "1000000";
  // 給的上限不低於會話的價格就照常沿用
  const ok = await t.call("paid_call", args({ maxPrice: "50000" }));
  assert.deepEqual([ok.newSession, ok.charged], [false, "50000"]);
});

test("F1：沿用既有會話時，當日金額與次數以會話的價格計算（不是這次的報價）", async () => {
  const t = makeTools({ patch: { perCall: { maxPrice: "50000" }, daily: { maxSpend: "100000" }, session: { callsPerSession: 2 } }, agentOptions: { callsPerSession: 2 } });
  await t.call("paid_call", args()); // 會話價格 50000，已付 50000
  t.agent.price = 1000n; // 報價 1000，若用報價算只剩 51000 < 100000
  await t.call("paid_call", args()); // 已付 100000
  assert.equal((await errorOf(t.call("paid_call", args()))).code, "POLICY_DAILY_LIMIT");
  assert.equal(t.state.totals().spent, 100000n);
});

test("F1 防禦：新會話實際的圈存額度超過預檢的最壞值時記錄並回報錯誤（圈存仍計入當日）", async () => {
  const logs = [];
  const t = makeTools({ log: (level, msg, extra) => logs.push({ level, msg, ...extra }) });
  t.agent.openCap = 9_000000n; // 預檢的最壞值是 5 USDC（session.maxCap）；這個替身開出 9
  const e = await errorOf(t.call("paid_call", args()));
  assert.equal(e.code, "PRICE_ABOVE_POLICY");
  assert.match(e.message, /locked 9000000, above the pre-checked worst case 5000000/);
  assert.ok(logs.some((l) => l.level === "error" && /exceeds the pre-checked limits/.test(l.msg)));
  assert.equal(t.state.loadSessions().length, 1, "the session was kept, evidence stays available");
  assert.equal(t.state.totals().paidCalls, 1);
});

test("F3：供應商每次都拒絕沿用的會話：當日圈存總和不超過 daily.maxSpend，超過的那一次被拒（POLICY_DAILY_LIMIT），沒有開出新憑證", async () => {
  // 每張憑證最壞圈存 50000 × 10 = 500000；上限 1000000：今天最多兩張
  const t = makeTools({ patch: { perCall: { maxPrice: "50000" }, daily: { maxSpend: "1000000" } } });
  t.agent.rejectAlways = true;
  const outcomes = [];
  const messages = [];
  for (let i = 0; i < 8; i++) {
    const e = await errorOf(t.call("paid_call", args()));
    outcomes.push(e ? e.code : "ok");
    messages.push(e ? e.message : null);
    assert.ok(t.state.totals().locked <= 1_000_000n, `locked ${t.state.totals().locked} after call ${i + 1}`);
  }
  // 1：開第一張（鎖 500000）；2：沿用的被拒，餘裕夠（500000 + 500000 ≤ 1000000），SDK 換第二張（鎖到 1000000）；
  // 3：沿用的被拒，餘裕不夠，不許開新的 → 被拒；4 以後：沒有會話，開新的前預檢就過不了
  assert.deepEqual(outcomes, ["ok", "ok", ...Array(6).fill("POLICY_DAILY_LIMIT")]);
  assert.match(messages[2], /the provider rejected the open session, and opening a new credential could lock up to 500000, which would exceed daily\.maxSpend 1000000/);
  assert.match(messages[2], /Nothing was charged and no new credential was opened/);
  assert.match(messages[3], /credentials opened today lock 1000000 in total; a new one could lock up to 500000/);
  assert.deepEqual(t.agent.calls.map((c) => c.allowNewSession), [true, true, false], "the third call was told not to open a new credential");
  assert.equal(t.agent.events.filter((e) => e.step === "credential").length, 2, "only two credentials were ever opened");
  assert.equal(t.agent.sessions.size, 0, "the rejected session was dropped, nothing replaced it");
  assert.equal(t.state.totals().locked, 1_000_000n);
  assert.equal(t.state.history({ limit: 50 }).filter((x) => x.kind === "lock").length, 2);
});

test("F3：餘裕足夠時，沿用的會話被拒後換新憑證照常成功，並記入圈存總和（附警告）", async () => {
  const t = makeTools({ patch: { perCall: { maxPrice: "50000" }, daily: { maxSpend: "1000000" } } });
  await t.call("paid_call", args());
  t.agent.rejectReuse = true;
  const r = await t.call("paid_call", args());
  assert.equal(r.newSession, true);
  assert.equal(t.agent.calls[1].allowNewSession, true, "headroom was enough, so the SDK may replace the credential");
  assert.equal(t.state.totals().locked, 1_000_000n);
  assert.match(r.warnings.join(" "), /counts toward today's lock total/);
});

test("F3 防禦：今天的圈存總和已經超過 daily.maxSpend（政策調低）時，拒絕所有付費呼叫，包括沿用既有會話的", async () => {
  const t = makeTools({ patch: { perCall: { maxPrice: "50000" }, daily: { maxSpend: "1000000" } } });
  await t.call("paid_call", args()); // 會話開出，鎖 500000
  t.policy.daily.maxSpend = "400000"; // 調到比今天已鎖的還低
  const calls = t.agent.calls.length;
  const e = await errorOf(t.call("paid_call", args()));
  assert.equal(e.code, "POLICY_DAILY_LIMIT");
  assert.match(e.message, /already lock 500000 in total, above daily\.maxSpend 400000/);
  assert.equal(t.agent.calls.length, calls, "the SDK was not asked to pay");
  // 剛好等於上限不算超過：沿用既有會話照常可以（餘裕不夠開新的，所以 allowNewSession 是 false）
  t.policy.daily.maxSpend = "500000";
  assert.equal((await t.call("paid_call", args())).newSession, false);
  assert.equal(t.agent.calls[t.agent.calls.length - 1].allowNewSession, false);
});