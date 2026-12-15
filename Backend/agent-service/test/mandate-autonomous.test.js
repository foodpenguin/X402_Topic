// test/mandate-autonomous.test.js
// 自主付款：
//   擁有者在主控台把某個 OAuth 客戶端設為自主、有 ACTIVE 的委託、Gateway 上有擁有者簽名的政策，paid_call 才不經確認直接付款；
//   任何一項資格不符都退回每張確認，並在結果標出 autonomous_skipped。供應商、假 Gateway（會簽發委派憑證）都是真實的 HTTP 伺服器。

"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { ethers } = require("ethers");
const t = require("../../sdk/common/types");
const { startPayEnv, PRICE, P } = require("./pay-helpers");
const { installMandateGateway, DOMAIN_A } = require("./mandate-helpers");
const { siweLogin } = require("./helpers");
const { isEligible } = require("../src/payments/eligibility");

const paidHits = (env) => env.state.providerHits.filter((h) => h.endsWith("PAID"));
const issuePosts = (env) => env.state.gwHits.filter((h) => h === "POST /v1/auth/macaroon").length;

/**
 * 一個完整的自主付款環境：擁有者登入、假 Gateway 有委託與政策、供應商宣告 delegatedSigners、Claude（OAuth 客戶端）已授權。
 * mandate: null 表示不建立委託；activate:false 表示不同步成 ACTIVE（維持 PREPARED）
 */
async function setup({ autonomous = true, delegated = true, mandate = {}, policy = {}, withPolicy = true, activate = true, envOverrides = {} } = {}) {
  const env = await startPayEnv({ envOverrides: { APPROVAL_WAIT_SECONDS: "0", ...envOverrides } });
  const login = await siweLogin(env.app, env.owner);
  const api = env.consoleApi(login.token);
  const gw = installMandateGateway(env);
  env.setDelegatedSigners(delegated);
  const c = await env.connect(env.owner, login, { autonomous });
  const m = mandate === null ? null : await gw.registerMandate({ api, prepare: mandate, policy, withPolicy });
  if (m && activate) await api.get("/mandates");
  const ctx = { ownerAddress: login.address, familyId: c.familyId, clientId: c.clientId };
  const call = (extra = {}, hooks = { waitSeconds: 0 }) =>
    env.service.paidCall(ctx, { provider: env.providerAddress, path: P, method: "POST", body: { n: 1 }, bodyText: '{"n":1}', strict: true, ...extra }, hooks);
  return { env, login, api, gw, c, m, ctx, call, close: () => env.close() };
}

async function run(opts, fn) {
  const s = await setup(opts);
  try {
    await fn(s);
  } finally {
    await s.close();
  }
}

// ---------------------------------------------------------------------------
// 正常路徑
// ---------------------------------------------------------------------------

test("自主付款：不經確認直接付款；結果帶 autonomous 與剩餘額度；憑證由委派金鑰簽（user = 擁有者）、可重複使用、TTL 600 秒", async () => {
  await run({}, async ({ env, gw, m, ctx, call, api }) => {
    const r = await call();
    assert.equal(r.status, "completed", JSON.stringify(r));
    assert.equal(r.ok, true);
    assert.equal(r.autonomous, true);
    assert.equal(r.autonomous_skipped, undefined);
    assert.equal(r.mandate, `${m.hash.slice(0, 8)}…${m.hash.slice(-4)}`);
    assert.equal(r.mandate_remaining, (5_000_000n - PRICE * 10n).toString(), "剩餘額度 = 總額 − 這張憑證的圈存上限（price × 10）");
    assert.equal(r.untrusted_content.content.includes('"ok":true'), true);

    // Gateway 收到的是委派金鑰簽的 LockAuthorization，user 是擁有者；憑證 TTL 是 600 秒（Gateway 上限 900）
    assert.equal(gw.issued.length, 1);
    const g = gw.issued[0];
    assert.equal(g.signer, m.mandate.delegate);
    assert.equal(g.user, ctx.ownerAddress);
    assert.equal(g.maxCap, (PRICE * 10n).toString());
    assert.ok(g.ttl >= 590 && g.ttl <= 600, `ttl ${g.ttl}`);
    assert.equal(paidHits(env).length, 1);
    // 沒有待簽請求，也沒有 pending 的通知
    assert.deepEqual(await env.payRepo.listPendingRequests({ ownerAddress: ctx.ownerAddress.toLowerCase() }), []);

    // 會話在資料庫標記為委託：delegated、signerAddress、mandateHash；非嚴格、家族的目前憑證
    const [row] = await env.payRepo.listSessions({ ownerAddress: ctx.ownerAddress.toLowerCase() });
    assert.deepEqual([row.delegated, row.signerAddress, row.mandateHash, row.strict, row.requestId], [true, m.mandate.delegate.toLowerCase(), m.hash, false, null]);
    assert.equal(await env.payRepo.getCurrent(ctx.familyId, env.providerAddress), row.macaroonId);
    assert.equal(row.maxCap, PRICE * 10n);

    // 第二次呼叫：沿用同一張憑證（Gateway 沒有再簽發），剩餘額度不再減少；今日次數 2
    const r2 = await call({ body: { n: 2 }, bodyText: '{"n":2}' });
    assert.equal(r2.autonomous, true);
    assert.equal(r2.mandate_remaining, (5_000_000n - PRICE * 10n).toString());
    assert.equal(gw.issued.length, 1, "沿用憑證，沒有再簽發");
    assert.equal(paidHits(env).length, 2);
    assert.equal((await api.get("/mandates")).body.mandates[0].todayCalls, 2, "每個付費呼叫都計入今日次數（含開新憑證的那一次）");

    // 憑證清單：delegated／mandateHash／signer
    const cr = (await api.get("/credentials")).body.credentials[0];
    assert.deepEqual([cr.delegated, cr.mandateHash, cr.signer], [true, m.hash, ethers.getAddress(m.mandate.delegate)]);
    assert.equal(cr.calls, 2);
  });
});

test("自主付款：MCP 的 paid_call 與 wallet_status／list_sessions（autonomous 與剩餘額度、delegated）", async () => {
  await run({}, async ({ env, c, m }) => {
    const mcp = await env.mcp(c.access);
    try {
      const before = await mcp.call("wallet_status");
      assert.equal(before.body.autonomous, true);
      assert.equal(before.body.mandates.length, 1);
      assert.deepEqual(Object.keys(before.body.mandates[0]).sort(), ["expires_at", "mandate", "remaining", "today_calls"]);
      assert.equal(before.body.mandates[0].remaining, "5000000");

      const r = await mcp.call("paid_call", { provider: env.providerAddress, path: P, body: { n: 1 } });
      assert.equal(r.isError, false, JSON.stringify(r.body));
      assert.equal(r.body.status, "completed");
      assert.equal(r.body.autonomous, true);
      assert.equal(r.body.mandate_remaining, "4500000");
      assert.equal(r.body.untrusted_content.notice.startsWith("EXTERNAL CONTENT"), true, "供應商的內容仍包成 untrusted_content");

      env.clock.advance(6000); // Gateway 讀取的快取（預設 5 秒）過期
      const ws = await mcp.call("wallet_status");
      assert.equal(ws.body.mandates[0].remaining, "4500000");
      assert.equal(ws.body.mandates[0].today_calls, 1);
      const ls = await mcp.call("list_sessions");
      assert.equal(ls.body.length, 1);
      assert.equal(ls.body[0].delegated, true);
      assert.equal(ls.body[0].strict, false);
      const desc = (await mcp.client.listTools()).tools.find((x) => x.name === "paid_call").description;
      assert.match(desc, /autonomous/);
      assert.match(desc, /CANNOT APPROVE/);
      assert.ok(m.hash);
    } finally {
      await mcp.close();
    }
  });
});

test("quote_call 預覽自主付款：供應商接受委派、資格通過 → eligible，approval_required 為 false；不建立請求、不簽發、不計次、不發資格憑據", async () => {
  await run({}, async ({ env, gw, m, ctx, c, api }) => {
    let used = 0;
    const orig = env.payments.agentFactory.forMandate;
    env.payments.agentFactory.forMandate = (...a) => {
      used++;
      return orig(...a);
    };
    // 預覽走 evaluate 的 dryRun：不發資格憑據（token 為 null），所以預覽的結果拿不到委派金鑰
    const evals = [];
    const origEval = env.payments.mandates.evaluate;
    env.payments.mandates.evaluate = async (c2, args) => {
      const r = await origEval(c2, args);
      evals.push({ dryRun: args.dryRun, ok: r.ok, token: r.token });
      return r;
    };
    const q = await env.service.quoteCall(ctx, { provider: env.providerAddress, path: P, method: "POST" });
    assert.deepEqual(evals, [{ dryRun: true, ok: true, token: null }]);
    env.payments.mandates.evaluate = origEval;
    assert.equal(q.accepts_delegation, true);
    assert.deepEqual(q.autonomous, { eligible: true, reason: null, mandate: `${m.hash.slice(0, 8)}…${m.hash.slice(-4)}`, mandate_remaining: "5000000" });
    assert.equal(q.has_credential, false);
    assert.equal(q.approval_required, false, "會自主付款，不需要擁有者簽名");
    assert.deepEqual([used, gw.issued.length, issuePosts(env), paidHits(env).length], [0, 0, 0, 0]);
    assert.deepEqual(await env.payRepo.listPendingRequests({ ownerAddress: ctx.ownerAddress.toLowerCase() }), []);
    assert.equal((await api.get("/mandates")).body.mandates[0].todayCalls, 0, "預覽不占今日名額");

    // MCP：同樣的欄位；工具說明提到 accepts_delegation 與 autonomous
    const mcp = await env.mcp(c.access);
    try {
      const r = await mcp.call("quote_call", { provider: env.providerAddress, path: P, expected_calls: 3 });
      assert.equal(r.isError, false, JSON.stringify(r.body));
      assert.equal(r.body.accepts_delegation, true);
      assert.equal(r.body.autonomous.eligible, true);
      assert.equal(r.body.approval_required, false);
      const desc = (await mcp.client.listTools()).tools.find((x) => x.name === "quote_call").description;
      assert.match(desc, /accepts_delegation/);
      assert.match(desc, /autonomous\.reason/);
    } finally {
      await mcp.close();
    }
  });
});

test("quote_call 預覽：單價超過服務的上限（MAX_PRICE_PER_CALL）→ price_above_service_limit，即使政策允許；paid_call 也確實直接拒絕", async () => {
  await run({ envOverrides: { MAX_PRICE_PER_CALL: String(PRICE - 1n) } }, async ({ env, gw, ctx, call }) => {
    const q = await env.service.quoteCall(ctx, { provider: env.providerAddress, path: P, method: "POST" });
    assert.equal(q.within_policy, false);
    assert.deepEqual(q.autonomous, { eligible: false, reason: "price_above_service_limit" });
    await assert.rejects(call(), (e) => e.code === "PRICE_ABOVE_POLICY");
    assert.equal(gw.issued.length, 0);
  });
});

test("quote_call 預覽本身失敗（資料庫錯誤）→ autonomous_check_failed，價格照常回傳", async () => {
  await run({}, async ({ env, ctx }) => {
    const orig = env.payments.mandates.isAutonomousClient;
    env.payments.mandates.isAutonomousClient = async () => {
      throw new Error("db down");
    };
    try {
      const q = await env.service.quoteCall(ctx, { provider: env.providerAddress, path: P, method: "POST" });
      assert.equal(q.price_per_call, PRICE.toString());
      assert.deepEqual(q.autonomous, { eligible: false, reason: "autonomous_check_failed" });
      assert.equal(q.approval_required, true);
    } finally {
      env.payments.mandates.isAutonomousClient = orig;
    }
  });
});

test("quote_call 預覽：沒有開自主的連線 → client_not_autonomous（仍回報供應商接受委派）；供應商不接受 → provider_no_delegation", async () => {
  await run({ autonomous: false }, async ({ env, ctx }) => {
    const q = await env.service.quoteCall(ctx, { provider: env.providerAddress, path: P, method: "POST" });
    assert.equal(q.accepts_delegation, true);
    assert.deepEqual(q.autonomous, { eligible: false, reason: "client_not_autonomous" });
    assert.equal(q.approval_required, true);
  });
  await run({ delegated: false }, async ({ env, ctx }) => {
    const q = await env.service.quoteCall(ctx, { provider: env.providerAddress, path: P, method: "POST" });
    assert.equal(q.accepts_delegation, false);
    assert.deepEqual(q.autonomous, { eligible: false, reason: "provider_no_delegation" });
    assert.equal(q.approval_required, true);
  });
});

test("自主付款：expected_calls 決定圈存上限；threshold 與 maxPerLock 把圈存上限夾住（仍能自主，只是少一點）", async () => {
  await run({ policy: { agent: { threshold: { maxCapPerCredential: "200000" } } } }, async ({ gw, call }) => {
    const r = await call();
    assert.equal(r.autonomous, true, JSON.stringify(r));
    assert.equal(gw.issued[0].maxCap, "200000", "min(單價 × 10, 政策門檻 200000)");
  });
  await run({ mandate: { maxPerLock: "120000" } }, async ({ gw, call }) => {
    const r = await call();
    assert.equal(r.autonomous, true, JSON.stringify(r));
    assert.equal(gw.issued[0].maxCap, "120000", "不超過委託的單張上限");
  });
  await run({}, async ({ gw, call }) => {
    const r = await call({ expectedCalls: 3 });
    assert.equal(r.autonomous, true);
    assert.equal(gw.issued[0].maxCap, (PRICE * 3n).toString());
  });
});

test("自主付款：strict 是每張確認的概念；自主憑證一律可重複使用（strict 預設 true 也一樣）", async () => {
  await run({}, async ({ env, call, ctx }) => {
    await call({ strict: true });
    await call({ strict: true, body: { n: 2 }, bodyText: '{"n":2}' });
    const rows = await env.payRepo.listSessions({ ownerAddress: ctx.ownerAddress.toLowerCase() });
    assert.equal(rows.length, 1, "兩次呼叫共用一張憑證");
    assert.equal(rows[0].strict, false);
    assert.equal(rows[0].calls, 2);
  });
});

test("自主付款：有多份 ACTIVE 委託時，挑剩餘額度最多、而且全部資格都通過的那份", async () => {
  await run({ mandate: { totalCap: "3000000" } }, async ({ env, api, gw, m, call }) => {
    const big = await gw.registerMandate({ api, prepare: { totalCap: "9000000" } });
    const mid = await gw.registerMandate({ api, prepare: { totalCap: "6000000" } });
    await api.get("/mandates");
    const r = await call();
    assert.equal(r.autonomous, true, JSON.stringify(r));
    assert.equal(gw.issued[0].signer, big.mandate.delegate, "剩餘最多的（9 USDC）");
    // 最大的那份政策不允許這個供應商：換第二大的
    await gw.setPolicy({ hash: big.hash, providers: [] });
    await env.payRepo.deactivateFamilySessions((await env.payRepo.listSessions({}))[0].familyId, "test", new Date());
    const r2 = await call({ body: { n: 2 }, bodyText: '{"n":2}' });
    assert.equal(r2.autonomous, true, JSON.stringify(r2));
    assert.equal(gw.issued[1].signer, mid.mandate.delegate, "最大的資格不符，挑次大的");
    assert.notEqual(gw.issued[1].signer, m.mandate.delegate);
  });
});

// ---------------------------------------------------------------------------
// 不是自主的客戶端：回歸（沒有擁有者簽名就付不出錢）
// ---------------------------------------------------------------------------

test("回歸：沒有開啟自主的客戶端，即使有完全合格的委託也不付款：建立待簽請求，沒有 autonomous_skipped，Gateway 沒有簽發，委派金鑰沒被碰", async () => {
  await run({ autonomous: false }, async ({ env, gw, ctx, call }) => {
    let used = 0;
    const orig = env.payments.agentFactory.forMandate;
    env.payments.agentFactory.forMandate = (...a) => {
      used++;
      return orig(...a);
    };
    const r = await call();
    assert.equal(r.status, "approval_required", JSON.stringify(r));
    assert.equal("autonomous_skipped" in r, false, "非自主的客戶端不顯示這個欄位");
    assert.equal("autonomous" in r, false);
    assert.deepEqual([used, gw.issued.length, paidHits(env).length], [0, 0, 0]);
    assert.equal(issuePosts(env), 0, "Gateway 沒有收到任何簽發請求");
    assert.equal((await env.payRepo.listPendingRequests({ ownerAddress: ctx.ownerAddress.toLowerCase() })).length, 1);
    // MCP 層同樣：wallet_status 對非自主的連線不顯示委託
    const c2 = await env.connect(env.owner, undefined, {});
    const mcp = await env.mcp(c2.access);
    try {
      const ws = await mcp.call("wallet_status");
      assert.equal(ws.body.autonomous, false);
      assert.equal("mandates" in ws.body, false);
    } finally {
      await mcp.close();
    }
  });
});

test("關閉客戶端的自主旗標後立即生效：下一次呼叫改走每張確認，並停用已開的委託會話", async () => {
  await run({}, async ({ env, api, c, ctx, call }) => {
    assert.equal((await call()).autonomous, true);
    await api.post(`/clients/${c.clientId}/autonomous`, { enabled: false });
    const r = await call({ body: { n: 2 }, bodyText: '{"n":2}' });
    assert.equal(r.status, "approval_required");
    assert.equal("autonomous_skipped" in r, false, "旗標關閉的客戶端不顯示欄位（client_not_autonomous 是它的正常狀態）");
    const [row] = await env.payRepo.listSessions({ ownerAddress: ctx.ownerAddress.toLowerCase() });
    assert.equal(row.deactivatedReason, "client_not_autonomous");
    assert.equal(row.blobCipher, null, "會話金鑰一併銷毀");
    assert.equal(paidHits(env).length, 1, "第二次沒有送出任何付費請求");
  });
});

test("pay_x402（exact）永遠需要擁有者逐張簽名：自主客戶端、有合格委託、政策的 exactHosts 列出該主機也一樣", async () => {
  await run({ policy: { agent: { exactHosts: ["127.0.0.1"] } } }, async ({ env, gw, ctx }) => {
    let used = 0;
    const orig = env.payments.agentFactory.forMandate;
    env.payments.agentFactory.forMandate = (...a) => {
      used++;
      return orig(...a);
    };
    const r = await env.service.payX402(ctx, { url: new URL(`${env.exact.base}/pay`), method: "GET", bodyText: null }, { waitSeconds: 0 });
    assert.equal(r.status, "approval_required", JSON.stringify(r));
    assert.equal(r.kind, "exact");
    assert.deepEqual([used, gw.issued.length], [0, 0]);
    assert.deepEqual(env.exact.seen.filter((x) => x.startsWith("paid")), [], "沒有送出任何 exact 付款");
  });
});

// ---------------------------------------------------------------------------
// 資格檢查：每一個分支都退回每張確認，並說明原因
// ---------------------------------------------------------------------------

/** 資格不符的表：{ 名稱, 設定, 預期原因 }。每一列都驗證：結果是 approval_required、autonomous_skipped 是預期原因、Gateway 沒有簽發、供應商沒有收到付費請求 */
const SKIPS = [
  ["沒有任何 ACTIVE 的委託", { mandate: null }, "no_active_mandate"],
  ["委託還是 PREPARED（Gateway 沒有登記）", { activate: false }, "no_active_mandate"],
  ["供應商沒有宣告 delegatedSigners", { delegated: false }, "provider_no_delegation"],
  ["Gateway 沒有政策", { withPolicy: false }, "policy_missing"],
  ["政策不允許這個供應商", { policy: { providers: [ethers.Wallet.createRandom().address] } }, "provider_not_allowed"],
  ["政策允許清單是空的（緊急停用）", { policy: { providers: [] } }, "provider_not_allowed"],
  ["單價超過政策的 maxPricePerCall", { policy: { agent: { maxPricePerCall: String(PRICE - 1n) } } }, "price_above_policy_limit"],
  ["單價超過政策的單張門檻", { policy: { agent: { threshold: { maxCapPerCredential: String(PRICE - 1n) } } } }, "cap_above_threshold"],
  ["單價超過委託的單張上限", { mandate: { maxPerLock: String(PRICE - 1n) } }, "cap_above_max_per_lock"],
  ["剩餘額度小於圈存上限（已用額度 4.8 USDC，剩 0.2 USDC）", { prep: (s) => s.gw.patch(s.m.hash, { used: 4_800_000n }) }, "insufficient_quota"],
  ["剩餘額度被未結案的憑證占滿（open 為負值方向的對帳：remaining 可為負）", { prep: (s) => s.gw.patch(s.m.hash, { used: 3_000_000n, open: 2_500_000n }) }, "insufficient_quota"],
];

for (const [name, { prep, ...opts }, reason] of SKIPS) {
  test(`資格不符 → 每張確認：${name}（${reason}）`, async () => {
    await run(opts, async (s) => {
      const { env, gw, ctx, call } = s;
      if (prep) prep(s);
      // quote_call 預先說出同一個原因，而且不建立請求
      const q = await env.service.quoteCall(ctx, { provider: env.providerAddress, path: P, method: "POST" });
      assert.deepEqual(q.autonomous, { eligible: false, reason }, JSON.stringify(q));
      assert.equal(q.approval_required, true);
      assert.equal(q.accepts_delegation, opts.delegated !== false);
      assert.deepEqual(await env.payRepo.listPendingRequests({ ownerAddress: ctx.ownerAddress.toLowerCase() }), []);
      const r = await call();
      assert.equal(r.status, "approval_required", JSON.stringify(r));
      assert.equal(r.autonomous_skipped, reason);
      assert.equal("autonomous" in r, false);
      assert.equal(gw.issued.length, 0);
      assert.equal(paidHits(env).length, 0);
      assert.equal(issuePosts(env), 0, "資格檢查在本機就擋下，沒有打擾 Gateway 的簽發端");
      const pending = await env.payRepo.listPendingRequests({ ownerAddress: ctx.ownerAddress.toLowerCase() });
      assert.equal(pending.length, 1, "退回既有的每張確認流程：建立了待簽請求");
    });
  });
}

test("資格不符：委託的 Gateway 狀態（撤銷、暫停、尚未生效、已到期、未登記）", async () => {
  const now = Math.floor(Date.now() / 1000);
  const cases = [
    ["mandate_revoked", (gw, h) => gw.revoke(h)],
    ["mandate_paused", (gw, h) => gw.pause(h)],
    ["mandate_not_yet_valid", (gw, h) => gw.patch(h, { validAfter: now + 3600 })],
    ["mandate_expired", (gw, h) => gw.patch(h, { expiresAt: now - 5 })],
    ["mandate_not_registered", (gw, h) => gw.patch(h, { registered: false })],
  ];
  for (const [reason, mutate] of cases) {
    await run({}, async ({ env, gw, m, call }) => {
      mutate(gw, m.hash);
      const r = await call();
      assert.equal(r.status, "approval_required", `${reason}: ${JSON.stringify(r)}`);
      assert.equal(r.autonomous_skipped, reason);
      assert.equal(gw.issued.length, 0);
      assert.equal(paidHits(env).length, 0);
    });
  }
});

test("資格不符：政策的簽名與雜湊由服務自己驗證（不信 Gateway 回傳的文件）：別人簽的、雜湊被改、綁定別的委託", async () => {
  // 別人（不是擁有者）簽的政策
  await run({ withPolicy: false }, async ({ gw, m, call }) => {
    await gw.setPolicy({ hash: m.hash, signWith: ethers.Wallet.createRandom() });
    const r = await call();
    assert.equal(r.autonomous_skipped, "policy_signature_invalid", JSON.stringify(r));
    assert.equal(gw.issued.length, 0);
  });
  // Gateway 回報的 policyHash 與文件重算的不同
  await run({}, async ({ gw, m, call }) => {
    gw.policies.get(m.hash).policyHash = "0x" + "ab".repeat(32);
    const r = await call();
    assert.equal(r.autonomous_skipped, "policy_hash_mismatch", JSON.stringify(r));
    assert.equal(gw.issued.length, 0);
  });
  // 文件被改（允許清單加入別的供應商）而簽名沒換：簽名還原成別人 → 無效
  await run({}, async ({ gw, m, call }) => {
    const pol = gw.policies.get(m.hash);
    pol.policy = { ...pol.policy, allowedProviders: [...pol.policy.allowedProviders, ethers.Wallet.createRandom().address] };
    const r = await call();
    assert.equal(r.autonomous_skipped, "policy_signature_invalid", JSON.stringify(r));
  });
  // 政策綁定的是另一份委託
  await run({}, async ({ api, gw, m, call }) => {
    const other = await gw.registerMandate({ api, withPolicy: true });
    gw.policies.set(m.hash, { ...gw.policies.get(other.hash), mandateHash: m.hash });
    const r = await call();
    assert.ok(["policy_signature_invalid", "policy_hash_mismatch"].includes(r.autonomous_skipped), JSON.stringify(r));
    assert.equal(gw.issued.length, 0);
  });
});

test("資格不符：今日呼叫次數（agent.maxCallsPerDay）用完 → 每張確認；隔天（UTC）重新計", async () => {
  await run({ policy: { agent: { maxCallsPerDay: 2 } } }, async ({ env, api, gw, m, ctx, call }) => {
    assert.equal((await call()).autonomous, true);
    assert.equal((await call({ body: { n: 2 }, bodyText: '{"n":2}' })).autonomous, true);
    const r = await call({ body: { n: 3 }, bodyText: '{"n":3}' });
    assert.equal(r.status, "approval_required", JSON.stringify(r));
    assert.equal(r.autonomous_skipped, "daily_calls_exhausted");
    assert.equal(paidHits(env).length, 2, "第三次沒有送出付費請求");
    const [row] = await env.payRepo.listSessions({ ownerAddress: ctx.ownerAddress.toLowerCase() });
    assert.equal(row.deactivatedReason, "daily_calls_exhausted", "沿用路徑：會話停用並記錄原因");
    assert.equal((await api.get("/mandates")).body.mandates[0].todayCalls, 2);
    // 隔天：重新計算（日界線是 UTC）
    const day1 = new Date(env.clock.now()).toISOString().slice(0, 10);
    env.clock.advance(24 * 3600_000);
    const day2 = new Date(env.clock.now()).toISOString().slice(0, 10);
    const r2 = await call({ body: { n: 4 }, bodyText: '{"n":4}' });
    assert.equal(r2.autonomous, true, JSON.stringify(r2));
    assert.equal(gw.issued.length, 2, "新的一天開了新憑證");
    assert.equal(await env.payRepo.getMandateCalls(m.hash, day1), 2);
    assert.equal(await env.payRepo.getMandateCalls(m.hash, day2), 1, "新的一天從 1 開始");
  });
});

test("每日呼叫次數持久化：另一個服務實例（模擬重啟）看到同一份計數", async () => {
  await run({ policy: { agent: { maxCallsPerDay: 1 } } }, async ({ env, ctx, call, m }) => {
    assert.equal((await call()).autonomous, true);
    const day = new Date(env.clock.now()).toISOString().slice(0, 10);
    assert.equal(await env.payRepo.getMandateCalls(m.hash, day), 1);
    // 同一個 repo 上的全新服務實例：次數仍是 1，已達上限
    const again = await env.payRepo.bumpMandateCalls(m.hash, day, 1);
    assert.deepEqual(again, { ok: false, calls: 1 });
    assert.equal((await call({ body: { n: 2 }, bodyText: '{"n":2}' })).autonomous_skipped, "daily_calls_exhausted");
    assert.ok(ctx);
  });
});

// ---------------------------------------------------------------------------
// 每日呼叫次數的計法：每個「真的把 Voucher／付款送給供應商」的付費呼叫只計一次；
// 沒有送出的嘗試（任何跳過／退回每張確認的路徑，含例外）不計；上限在送出前就擋（並行不超過）
// ---------------------------------------------------------------------------

const todayCalls = (env, m) => env.payRepo.getMandateCalls(m.hash, new Date(env.clock.now()).toISOString().slice(0, 10));
const bodyN = (n) => ({ body: { n }, bodyText: JSON.stringify({ n }) });

/** 讓這個家族目前的委託會話「過期」：改寫加密的會話本體與資料列（SDK 與服務看到的都是過期） */
async function expireCurrentSession(env, ctx) {
  const { createSessionStore } = require("../src/payments/sessionStore");
  const id = await env.payRepo.getCurrent(ctx.familyId, env.providerAddress);
  const store = createSessionStore({ payRepo: env.payRepo, keyring: env.keyring, locks: env.locks, ctx: { ownerAddress: ctx.ownerAddress, familyId: ctx.familyId }, now: env.clock.now });
  const s = await store.getSession(id);
  s.expiresAt = Math.floor(Date.now() / 1000) - 5;
  await store.putSession(s);
  return id;
}

test("每日次數：沿用的委託會話被供應商 402 關閉後改開新憑證，這一次呼叫只計 1 次（不是沿用路徑與自主路徑各計一次）；不因重複計算而提早把有效會話停用", async () => {
  await run({ policy: { agent: { maxCallsPerDay: 3 } } }, async ({ env, gw, m, ctx, call }) => {
    assert.equal((await call()).autonomous, true);
    assert.equal(await todayCalls(env, m), 1);
    // 供應商對沿用的會話回 402（session_closed）；Gateway 簽發新憑證時解除，讓新憑證可以付款
    env.state.forceReject = "session_closed";
    const routes = env.state.gwRoutes;
    env.state.gwRoutes = async (req, res, u, b) => {
      if (u.pathname === "/v1/auth/macaroon") env.state.forceReject = null;
      return routes(req, res, u, b);
    };
    const r2 = await call(bodyN(2));
    assert.equal(r2.autonomous, true, JSON.stringify(r2));
    assert.equal(gw.issued.length, 2, "沿用的被拒絕，改開了新憑證");
    assert.equal(await todayCalls(env, m), 2, "第 2 次付費呼叫只計 1 次（被 402 拒絕的沿用嘗試沒有收費，不計）");
    // 第 3 次：沿用新憑證，今日次數 3 才達上限；會話仍有效，不能因為先前的重複計算而被停用
    const r3 = await call(bodyN(3));
    assert.equal(r3.autonomous, true, JSON.stringify(r3));
    assert.equal(gw.issued.length, 2);
    assert.equal(await todayCalls(env, m), 3);
    const rows = await env.payRepo.listSessions({ ownerAddress: ctx.ownerAddress.toLowerCase() });
    assert.equal(rows.filter((r) => !r.deactivatedAt).length, 1, "有效的會話沒有被停用");
    // 第 4 次：真的達到上限 → 才停用（記錄原因）並退回每張確認；次數不再增加
    const r4 = await call(bodyN(4));
    assert.equal(r4.status, "approval_required");
    assert.equal(r4.autonomous_skipped, "daily_calls_exhausted");
    assert.equal(await todayCalls(env, m), 3);
    const after = await env.payRepo.listSessions({ ownerAddress: ctx.ownerAddress.toLowerCase() });
    assert.equal(after.filter((r) => r.deactivatedReason === "daily_calls_exhausted").length, 1);
  });
});

test("每日次數：委託會話的額度用完（再一次會超過圈存上限）→ 直接開新憑證，這一次呼叫只計 1 次；不先送出沿用的嘗試", async () => {
  await run({}, async ({ env, gw, m, call }) => {
    assert.equal((await call({ expectedCalls: 1 })).autonomous, true); // 圈存上限 = 單價 × 1：這張憑證只夠一次
    assert.equal(await todayCalls(env, m), 1);
    const hits = paidHits(env).length;
    const r2 = await call({ expectedCalls: 1, ...bodyN(2) });
    assert.equal(r2.autonomous, true, JSON.stringify(r2));
    assert.equal(gw.issued.length, 2);
    assert.equal(paidHits(env).length, hits + 1, "只有新憑證那一次送出付費請求");
    assert.equal(await todayCalls(env, m), 2, "每次付費呼叫計 1 次");
  });
});

test("每日次數：maxCallsPerDay=4、每次都要開新憑證 → 4 次真的付款都能自主進行，第 5 次才因上限退回（不是只有 3 次）", async () => {
  await run({ policy: { agent: { maxCallsPerDay: 4 } } }, async ({ env, m, call }) => {
    for (let i = 1; i <= 4; i++) {
      const r = await call({ expectedCalls: 1, ...bodyN(i) });
      assert.equal(r.autonomous, true, `第 ${i} 次：${JSON.stringify(r)}`);
    }
    assert.equal(paidHits(env).length, 4);
    assert.equal(await todayCalls(env, m), 4);
    const r5 = await call({ expectedCalls: 1, ...bodyN(5) });
    assert.equal(r5.status, "approval_required");
    assert.equal(r5.autonomous_skipped, "daily_calls_exhausted");
    assert.equal(paidHits(env).length, 4);
    assert.equal(await todayCalls(env, m), 4);
  });
});

test("每日次數：委託會話已過期 → 不走沿用路徑（不計次、不呼叫供應商），直接開新憑證，這一次呼叫只計 1 次", async () => {
  await run({}, async ({ env, gw, m, ctx, call }) => {
    assert.equal((await call()).autonomous, true);
    await expireCurrentSession(env, ctx); // 這張會話已過期
    const hits = paidHits(env).length;
    const r2 = await call(bodyN(2));
    assert.equal(r2.autonomous, true, JSON.stringify(r2));
    assert.equal(gw.issued.length, 2, "過期的會話不沿用，開了新憑證");
    assert.equal(paidHits(env).length, hits + 1, "沒有對過期的會話送出任何 Voucher");
    assert.equal(await todayCalls(env, m), 2);
  });
  // 過期的會話遇到真的達到上限：不因為「沿用檢查」而被標成 daily_calls_exhausted（它根本沒走沿用路徑），改走每張確認
  await run({ policy: { agent: { maxCallsPerDay: 1 } } }, async ({ env, m, ctx, call }) => {
    assert.equal((await call()).autonomous, true);
    await expireCurrentSession(env, ctx);
    const r2 = await call(bodyN(2));
    assert.equal(r2.autonomous_skipped, "daily_calls_exhausted");
    assert.equal(await todayCalls(env, m), 1);
  });
});

test("每日次數：沒有送出付款的嘗試不計次（Gateway 簽發被拒、供應商以簽名不符拒絕、委派金鑰無法使用）；恢復後付款才計 1 次", async () => {
  // Gateway 簽發被拒（連續多次）
  await run({}, async ({ env, gw, m, call }) => {
    for (let i = 1; i <= 3; i++) {
      gw.failIssue = { status: 500, body: { code: 50000, message: "boom" } }; // 只用一次就清掉：每次嘗試前重設
      assert.equal((await call()).autonomous_skipped, "gateway_error_500"); // 相同請求：待簽請求去重，不觸發每個連線的待簽上限
    }
    assert.equal(await todayCalls(env, m), 0, "三次都沒有送出任何 Voucher，不計次");
    gw.failIssue = { status: 503, body: { code: 50304, error: "mandate_status_unavailable" } };
    assert.equal((await call()).autonomous_skipped, "mandate_status_unavailable");
    assert.equal(await todayCalls(env, m), 0);
    assert.equal((await call()).autonomous, true);
    assert.equal(await todayCalls(env, m), 1, "真的付款才計 1 次");
  });
  // 供應商以簽名不符拒絕委派憑證（402，沒有計費）
  await run({}, async ({ env, m, call }) => {
    env.state.forceReject = "invalid_user_signature";
    assert.equal((await call()).autonomous_skipped, "provider_rejected_delegation");
    assert.equal(await todayCalls(env, m), 0, "被供應商拒絕、沒有計費：不計次");
  });
  // 委派金鑰無法使用（forMandate 丟例外）
  await run({}, async ({ env, m, call }) => {
    const orig = env.payments.agentFactory.forMandate;
    env.payments.agentFactory.forMandate = async () => {
      throw new Error("boom");
    };
    assert.equal((await call()).autonomous_skipped, "mandate_key_unavailable");
    assert.equal(await todayCalls(env, m), 0);
    env.payments.agentFactory.forMandate = orig;
    assert.equal((await call(bodyN(2))).autonomous, true);
    assert.equal(await todayCalls(env, m), 1);
  });
});

test("每日次數：可能已經送出而結果不明（供應商計了費卻沒有有效票根）仍計次——不退還；沿用路徑與開新憑證路徑都一樣", async () => {
  await run({}, async ({ env, m, call }) => {
    env.state.dropReceipt = true;
    await assert.rejects(call(), (e) => e.code === "INVALID_RECEIPT");
    assert.equal(await todayCalls(env, m), 1, "開新憑證路徑：已送出 Voucher，計 1 次");
  });
  await run({}, async ({ env, m, call }) => {
    assert.equal((await call()).autonomous, true);
    env.state.dropReceipt = true;
    await assert.rejects(call(bodyN(2)), (e) => e.code === "INVALID_RECEIPT");
    assert.equal(await todayCalls(env, m), 2, "沿用路徑：已送出 Voucher，計 1 次");
  });
});

test("每日次數：沿用路徑在送出前就失敗（Gateway 讀不到、不能確認）不計次", async () => {
  await run({}, async ({ env, m, call }) => {
    assert.equal((await call()).autonomous, true);
    const routes = env.state.gwRoutes;
    env.state.gwRoutes = async (req, res, u, b) => {
      if (u.pathname.startsWith("/v1/mandates") || u.pathname.startsWith("/v1/policies")) {
        res.statusCode = 503;
        res.end("{}");
        return true;
      }
      return routes(req, res, u, b);
    };
    env.payments.gatewayReader.clearCache();
    assert.equal((await call(bodyN(2))).autonomous_skipped, "gateway_unavailable");
    assert.equal(await todayCalls(env, m), 1, "沒有送出，維持 1");
  });
});

test("每日次數：並行的呼叫不會一起越過 maxCallsPerDay；失敗的嘗試退還的名額讓後面的呼叫用", async () => {
  await run({ policy: { agent: { maxCallsPerDay: 3 } } }, async ({ env, m, call }) => {
    const rs = await Promise.all(Array.from({ length: 8 }, (_, i) => call(bodyN(i + 1)).then((r) => r, (e) => ({ error: e.code }))));
    const paid = rs.filter((r) => r.autonomous === true).length;
    assert.ok(paid <= 3, `最多 3 次真的付款：${paid}`);
    const counted = await todayCalls(env, m);
    assert.ok(counted <= 3, `計數不超過上限：${counted}`);
    assert.equal(counted, paid, "計數 = 真的送出的付費呼叫數（沒有送出的都已退還）");
    assert.equal(paidHits(env).length, paid);
  });
});

// ---------------------------------------------------------------------------
// Gateway／供應商拒絕：退回每張確認，不重試、不重開
// ---------------------------------------------------------------------------

const GATEWAY_FAILS = [
  [403, { code: 40308, error: "provider_not_allowed" }, "provider_not_allowed"],
  [403, { code: 40307, error: "policy_missing" }, "policy_missing"],
  [403, { code: 40306, error: "mandate_quota_exceeded" }, "mandate_quota_exceeded"],
  [409, { code: 40910, error: "mandate_revoked" }, "mandate_revoked"],
  [409, { code: 40911, error: "mandate_paused" }, "mandate_paused"],
  [429, { code: 42903, error: "policy_rate_limited" }, "policy_rate_limited"],
  [503, { code: 50304, error: "mandate_status_unavailable" }, "mandate_status_unavailable"],
  [500, { code: 50000, message: "boom" }, "gateway_error_500"],
];

for (const [status, body, reason] of GATEWAY_FAILS) {
  test(`Gateway 簽發被拒（${status} ${reason}）→ 每張確認，只嘗試一次，沒有送出任何 Voucher`, async () => {
    await run({}, async ({ env, gw, call }) => {
      gw.failIssue = { status, body };
      const r = await call();
      assert.equal(r.status, "approval_required", JSON.stringify(r));
      assert.equal(r.autonomous_skipped, reason);
      assert.equal(issuePosts(env), 1, "只嘗試一次，沒有迴圈重試");
      assert.equal(paidHits(env).length, 0);
      // 下一次呼叫仍會重新評估（Gateway 恢復後可以自主），不是永久封鎖
      const r2 = await call({ body: { n: 2 }, bodyText: '{"n":2}' });
      assert.equal(r2.autonomous, true, JSON.stringify(r2));
    });
  });
}

test("Gateway 不可達（讀取委託失敗）→ 每張確認，原因 gateway_unavailable；錯誤不快取，恢復後自主", async () => {
  await run({}, async ({ env, gw, call }) => {
    const routes = env.state.gwRoutes;
    env.state.gwRoutes = async (req, res, u) => {
      if (u.pathname.startsWith("/v1/mandates")) {
        res.statusCode = 503;
        res.end("{}");
        return true;
      }
      return routes(req, res, u, {});
    };
    const r = await call();
    assert.equal(r.autonomous_skipped, "gateway_unavailable");
    env.state.gwRoutes = routes;
    const r2 = await call({ body: { n: 2 }, bodyText: '{"n":2}' });
    assert.equal(r2.autonomous, true, "失敗沒有被快取");
    assert.ok(gw);
  });
});

test("供應商以簽名不符拒絕委派憑證（402 invalid_user_signature）→ 每張確認；沒有計入；不重開；一小時內不再對它自主付款", async () => {
  await run({}, async ({ env, gw, ctx, call }) => {
    env.state.forceReject = "invalid_user_signature";
    const r = await call();
    assert.equal(r.status, "approval_required", JSON.stringify(r));
    assert.equal(r.autonomous_skipped, "provider_rejected_delegation");
    assert.equal(gw.issued.length, 1, "只開了一張，被拒絕後沒有重開");
    const [row] = await env.payRepo.listSessions({ ownerAddress: ctx.ownerAddress.toLowerCase() });
    assert.ok(row.deactivatedAt, "被拒絕的會話已停用（SDK 刪除、金鑰銷毀）");
    assert.ok((await env.payRepo.getEvidence(row.macaroonId)).some((e) => e.event === "retired" && /^rejected:/.test(e.reason)), "證據記錄供應商以 402 拒絕");
    assert.equal(row.calls, 0, "供應商沒有計入");
    // 供應商恢復正常也一樣：這個行程內一小時不再對它自主付款（不再占用委託額度）
    env.state.forceReject = null;
    const r2 = await call({ body: { n: 2 }, bodyText: '{"n":2}' });
    assert.equal(r2.autonomous_skipped, "provider_refused_delegation");
    assert.equal(gw.issued.length, 1);
    env.clock.advance(3601_000);
    const r3 = await call({ body: { n: 3 }, bodyText: '{"n":3}' });
    assert.equal(r3.autonomous, true, "一小時後重新嘗試");
  });
});

test("已送出 Voucher 之後才失敗（供應商計了費卻沒有有效票根）：不退回每張確認（會再付一次），丟出錯誤、證據保留", async () => {
  await run({}, async ({ env, ctx, call }) => {
    env.state.dropReceipt = true;
    await assert.rejects(call(), (e) => e.code === "INVALID_RECEIPT" && e.extra && e.extra.charged === "probably");
    assert.deepEqual(await env.payRepo.listPendingRequests({ ownerAddress: ctx.ownerAddress.toLowerCase() }), [], "沒有建立待簽請求");
    const [row] = await env.payRepo.listSessions({ ownerAddress: ctx.ownerAddress.toLowerCase() });
    assert.equal(row.delegated, true);
    const ev = await env.payRepo.getEvidence(row.macaroonId);
    assert.ok(ev.some((e) => e.kind === "voucher"), "Voucher 證據保留");
    assert.ok(ev.some((e) => e.kind === "credential"), "憑證本身也寫進證據（供證據包 v2）");
  });
});

// ---------------------------------------------------------------------------
// 沿用已開的委託會話：每次呼叫前重新檢查（緊急停用立即生效）
// ---------------------------------------------------------------------------

const REUSE_STOPS = [
  ["緊急停用（政策允許清單改成空）", (s) => s.gw.emergencyStop(s.m.hash), "provider_not_allowed"],
  ["政策改成不含這個供應商", (s) => s.gw.setPolicy({ hash: s.m.hash, providers: [ethers.Wallet.createRandom().address] }), "provider_not_allowed"],
  ["委託被撤銷", (s) => s.gw.revoke(s.m.hash), "mandate_revoked"],
  ["委託被暫停（對帳不符）", (s) => s.gw.pause(s.m.hash), "mandate_paused"],
  ["委託已到期", (s) => s.gw.patch(s.m.hash, { expiresAt: Math.floor(Date.now() / 1000) - 5 }), "mandate_expired"],
  ["政策被別人偽造簽名", (s) => s.gw.setPolicy({ hash: s.m.hash, signWith: ethers.Wallet.createRandom() }), "policy_signature_invalid"],
  ["政策單價上限降到憑證單價以下", (s) => s.gw.setPolicy({ hash: s.m.hash, agent: { maxPricePerCall: String(PRICE - 1n) } }), "price_above_policy_limit"],
  ["擁有者把客戶端的自主關掉", async (s) => s.api.post(`/clients/${s.c.clientId}/autonomous`, { enabled: false }), "client_not_autonomous"],
];

for (const [name, stop, reason] of REUSE_STOPS) {
  test(`沿用中的委託會話：${name} → 下一次呼叫就停止（不送出付費請求）、會話停用並記錄原因、改走每張確認`, async () => {
    const s = await setup({});
    try {
      assert.equal((await s.call()).autonomous, true);
      assert.equal(paidHits(s.env).length, 1);
      await stop(s);
      s.env.payments.gatewayReader.clearCache();
      const r = await s.call({ body: { n: 2 }, bodyText: '{"n":2}' });
      assert.equal(r.status, "approval_required", `${name}: ${JSON.stringify(r)}`);
      assert.equal(paidHits(s.env).length, 1, "這次沒有任何付費請求送給供應商");
      if (reason !== "client_not_autonomous") assert.equal(r.autonomous_skipped, reason);
      const [row] = await s.env.payRepo.listSessions({ ownerAddress: s.ctx.ownerAddress.toLowerCase() });
      assert.equal(row.deactivatedReason, reason);
      assert.equal(row.blobCipher, null, "會話金鑰銷毀，之後不可能再簽 Voucher");
      assert.equal(await s.env.payRepo.getCurrent(s.ctx.familyId, s.env.providerAddress), null);
      const ev = await s.env.payRepo.getEvidence(row.macaroonId);
      assert.ok(ev.some((e) => e.event === "retired" && e.reason === reason), "證據記錄停用原因");
    } finally {
      await s.close();
    }
  });
}

test("沿用中的委託會話：Gateway 暫時讀不到 → 這次不付款（fail closed），但不銷毀會話；恢復後繼續沿用", async () => {
  await run({}, async ({ env, ctx, call }) => {
    assert.equal((await call()).autonomous, true);
    const routes = env.state.gwRoutes;
    env.state.gwRoutes = async (req, res, u, b) => {
      if (u.pathname.startsWith("/v1/mandates") || u.pathname.startsWith("/v1/policies")) {
        res.statusCode = 503;
        res.end("{}");
        return true;
      }
      return routes(req, res, u, b);
    };
    env.payments.gatewayReader.clearCache();
    const r = await call({ body: { n: 2 }, bodyText: '{"n":2}' });
    assert.equal(r.status, "approval_required");
    assert.equal(r.autonomous_skipped, "gateway_unavailable");
    assert.equal(paidHits(env).length, 1);
    const [row] = await env.payRepo.listSessions({ ownerAddress: ctx.ownerAddress.toLowerCase() });
    assert.equal(row.deactivatedAt, null, "只是無法確認，不是確定不能用");
    assert.ok(row.blobCipher);
    env.state.gwRoutes = routes;
    const r3 = await call({ body: { n: 3 }, bodyText: '{"n":3}' });
    assert.equal(r3.autonomous, true);
    assert.equal(r3.mandate_remaining, "4500000");
  });
});

test("政策讀取的快取：mandateCacheTtlMs 內不重複讀 Gateway（沿用路徑每次呼叫只讀一次委託與一次政策，快取期內不讀）", async () => {
  await run({ envOverrides: { MANDATE_CACHE_TTL_MS: "5000" } }, async ({ env, gw, call }) => {
    await call();
    await call({ body: { n: 9 }, bodyText: '{"n":9}' }); // 第一次沿用：讀一次這份委託與政策
    const reads = gw.gwReads.length;
    for (let i = 0; i < 5; i++) await call({ body: { n: i + 10 }, bodyText: `{"n":${i + 10}}` });
    assert.equal(gw.gwReads.length, reads, "快取期內的沿用呼叫沒有再讀 Gateway");
    env.clock.advance(6000);
    await call({ body: { n: 99 }, bodyText: '{"n":99}' });
    assert.ok(gw.gwReads.length > reads, "過了 TTL 就重新讀");
  });
});

// ---------------------------------------------------------------------------
// 撤銷與維護
// ---------------------------------------------------------------------------

test("委託在 Gateway 被撤銷 → 維護工作退役委派金鑰（清密文）並停用這份委託的全部會話；證據保留", async () => {
  await run({}, async ({ env, gw, m, ctx, call }) => {
    assert.equal((await call()).autonomous, true);
    const [row0] = await env.payRepo.listSessions({ ownerAddress: ctx.ownerAddress.toLowerCase() });
    assert.ok(row0.blobCipher);
    gw.revoke(m.hash);
    const out = await env.service.runMaintenance();
    assert.ok(out.mandates.retired >= 1);
    const key = await env.payRepo.getDelegateKey(m.hash);
    assert.deepEqual([key.status, key.retiredReason, key.keyCipher], ["RETIRED", "revoked", null]);
    const [row] = await env.payRepo.listSessions({ ownerAddress: ctx.ownerAddress.toLowerCase() });
    assert.equal(row.deactivatedReason, "revoked");
    assert.equal(row.blobCipher, null);
    assert.ok(row.keyDestroyedAt);
    const ev = await env.payRepo.getEvidence(row.macaroonId);
    assert.ok(ev.some((e) => e.kind === "voucher") && ev.some((e) => e.event === "retired"), "證據保留並追加停用事件");
    // 之後即使 Gateway 說委託沒被撤銷、也不可能再自主付款：金鑰已永久清除
    gw.patch(m.hash, { revokedAt: null });
    const r = await call({ body: { n: 2 }, bodyText: '{"n":2}' });
    assert.equal(r.autonomous_skipped, "no_active_mandate");
    assert.equal(paidHits(env).length, 1);
  });
});

test("維護：PREPARED 在 Gateway 登記後變 ACTIVE；到期退役 expired；沒登記過了 registerBy 加寬限才退役 not_registered", async () => {
  const s = await setup({ mandate: null });
  try {
    const { env, api, gw } = s;
    // a：之後才登記；b：永遠不登記；c：登記後到期
    const a = await gw.registerMandate({ api, register: false });
    const b = await gw.registerMandate({ api, register: false });
    const c = await gw.registerMandate({ api, prepare: { expiresAt: Math.floor(Date.now() / 1000) + 7200, registerBy: Math.floor(Date.now() / 1000) + 3000 } });
    let out = await env.service.runMaintenance();
    assert.ok(out.mandates.activated >= 1, "c 已登記 → ACTIVE");
    assert.equal((await env.payRepo.getDelegateKey(c.hash)).status, "ACTIVE");
    // a 現在才登記
    const td = t.buildSpendingMandateTypedData(DOMAIN_A, a.mandate);
    const ownerSignature = t.normalizeSignature(await env.owner.signTypedData(td.domain, td.types, td.message));
    gw.mandates.set(a.hash, { mandateHash: a.hash, owner: ethers.getAddress(a.mandate.owner), delegate: ethers.getAddress(a.mandate.delegate), ...a.mandate, registered: true, ownerSignature, delegateSignature: a.delegateSignature, used: 0n, open: 0n });
    env.payments.gatewayReader.clearCache();
    out = await env.service.runMaintenance();
    assert.equal((await env.payRepo.getDelegateKey(a.hash)).status, "ACTIVE");
    // registerBy（+1 小時）剛過、還在寬限（15 分鐘）內：b 先不退役（Indexer 看到鏈上登記要時間）
    env.clock.advance(3600_000 + 60_000);
    await env.service.runMaintenance();
    assert.equal((await env.payRepo.getDelegateKey(b.hash)).status, "PREPARED", "寬限內不退役");
    env.clock.advance(15 * 60_000);
    env.payments.gatewayReader.clearCache();
    await env.service.runMaintenance();
    const kb = await env.payRepo.getDelegateKey(b.hash);
    assert.deepEqual([kb.status, kb.retiredReason, kb.keyCipher], ["RETIRED", "not_registered", null]);
    assert.equal((await env.payRepo.getDelegateKey(a.hash)).status, "ACTIVE", "已登記的不受影響");
    // c 到期（過了 expiresAt）：退役 expired
    env.clock.advance(3600_000);
    env.payments.gatewayReader.clearCache();
    await env.service.runMaintenance();
    const kc = await env.payRepo.getDelegateKey(c.hash);
    assert.deepEqual([kc.status, kc.retiredReason, kc.keyCipher], ["RETIRED", "expired", null]);
  } finally {
    await s.close();
  }
});

test("維護：Gateway 讀不到的那一輪不退役、不啟用任何東西（下一輪再試），也不影響其他維護工作", async () => {
  const s = await setup({ mandate: null });
  try {
    const { env, api, gw } = s;
    const a = await gw.registerMandate({ api, register: false });
    env.state.gwRoutes = async (req, res) => {
      res.statusCode = 503;
      res.end("{}");
      return true;
    };
    env.clock.advance(3600_000 + 16 * 60_000); // 過了 registerBy 加寬限
    const out = await env.service.runMaintenance();
    assert.ok(out.mandates.errors >= 1, "這一輪有擁有者讀不到 Gateway（共用資料庫時可能不只一個）");
    assert.equal((await env.payRepo.getDelegateKey(a.hash)).status, "PREPARED", "讀不到 Gateway 就不能說「沒登記」");
    assert.ok((await env.payRepo.getDelegateKey(a.hash)).keyCipher);
  } finally {
    await s.close();
  }
});

test("退役一份委託（owner_retired）時，它綁定的會話一併停用、金鑰銷毀", async () => {
  await run({}, async ({ env, api, m, ctx, call }) => {
    assert.equal((await call()).autonomous, true);
    assert.equal((await api.post(`/mandates/${m.hash}/retire`)).status, 200);
    const [row] = await env.payRepo.listSessions({ ownerAddress: ctx.ownerAddress.toLowerCase() });
    assert.equal(row.deactivatedReason, "owner_retired");
    assert.equal(row.blobCipher, null);
    const r = await call({ body: { n: 2 }, bodyText: '{"n":2}' });
    assert.equal(r.status, "approval_required");
    assert.equal(paidHits(env).length, 1);
  });
});

// ---------------------------------------------------------------------------
// 委派金鑰只有一條路徑；委託模式的 Agent 仍沒有付款人的簽名者
// ---------------------------------------------------------------------------

test("forContext 建出的 Agent 沒有 signer、沒有 delegate；任何需要擁有者簽名的路徑都拋 signer_required", async () => {
  await run({}, async ({ env, ctx }) => {
    const agent = await env.payments.agentFactory.forContext(ctx);
    assert.equal(agent.signer, null);
    assert.equal(agent.delegate, null);
    assert.equal(agent._delegateSigner, null);
    await assert.rejects(agent._requireSessionSigner("opening a new session"), (e) => e.code === "signer_required");
    await assert.rejects(agent.payExact(`${env.exact.base}/pay`, { method: "GET" }), (e) => e.code === "EXACT_DISABLED", "預設連 exact 都是關閉的");
    agent.policy.exact.enabled = true; // 即使被誤開：沒有 signer 還是付不出
    await assert.rejects(agent.payExact(`${env.exact.base}/pay`, { method: "GET" }), (e) => e.code === "signer_required");
    const withCtx = await env.payments.agentFactory.forContext({ ...ctx, requestId: "r1", strict: true });
    assert.equal(withCtx.signer, null);
    assert.equal(withCtx.delegate, null);
    assert.equal((await env.payments.agentFactory.forContext(ctx, { init: false })).delegate, null);
  });
});

test("forMandate 沒有資格憑據就不解密金鑰：自己湊的憑據、別份委託的憑據、過期（已退役）的金鑰都拒絕", async () => {
  await run({}, async ({ env, api, gw, m, ctx }) => {
    const f = env.payments.agentFactory;
    const key = await env.payRepo.getDelegateKey(m.hash);
    const fam = { ownerAddress: ctx.ownerAddress, familyId: ctx.familyId };
    await assert.rejects(f.forMandate(fam, key, undefined), /資格憑據/);
    await assert.rejects(f.forMandate(fam, key, null), /資格憑據/);
    const forged = { mandateHash: m.hash, capLimit: 1_000_000n, maxPricePerCall: 1_000_000n, callsPerSession: 10, ttlSeconds: 600 };
    await assert.rejects(f.forMandate(fam, key, forged), /資格憑據/, "欄位完全相同的自製物件不是 mandates.evaluate 發的");
    await assert.rejects(f.forMandate(fam, key, Object.freeze({ ...forged })), /資格憑據/);

    // 真的憑據：evaluate 通過才有
    const ev = await env.payments.mandates.evaluate(ctx, { provider: env.providerAddress, price: PRICE, callsPerSession: 10 });
    assert.equal(ev.ok, true);
    assert.equal(isEligible(ev.token, m.hash), true);
    // 別份委託的憑據不能用來開這份的金鑰
    const other = await gw.registerMandate({ api, prepare: { totalCap: "9000000" } });
    await api.get("/mandates");
    const otherKey = await env.payRepo.getDelegateKey(other.hash);
    await assert.rejects(f.forMandate(fam, otherKey, ev.token), /資格憑據/);
    // 別的擁有者不能用
    await assert.rejects(f.forMandate({ ownerAddress: ethers.Wallet.createRandom().address, familyId: ctx.familyId }, key, ev.token), /不屬於/);

    // 通過檢查的 Agent：有 delegate、沒有付款人的 signer
    const agent = await f.forMandate(fam, key, ev.token);
    assert.equal(agent.signer, null, "沒有付款人的 signer");
    assert.equal(agent.delegate.mandateHash, m.hash);
    assert.equal(agent.policy.maxCapPerSession, ev.token.capLimit);
    assert.equal(agent.policy.ttlSeconds, 600);
    assert.equal(agent.policy.exact.enabled, false);
    assert.equal(agent.policy.topUp.mode, "none");
    // payExact 與補充餘額仍拋 signer_required（委派金鑰永遠不會被這些路徑取用）
    await assert.rejects(agent.payExact(`${env.exact.base}/pay`, { method: "GET" }), (e) => e.code === "EXACT_DISABLED");
    agent.policy.exact.enabled = true; // 即使被誤開，委派金鑰也不會被 exact 取用
    await assert.rejects(agent.payExact(`${env.exact.base}/pay`, { method: "GET" }), (e) => e.code === "signer_required");
    agent.policy.topUp = { ...agent.policy.topUp, mode: "gasless-deposit", amount: 1000000n, maxAmount: 9000000n };
    await assert.rejects(agent._topUpGasless("deposit", 1000000n), (e) => e.code === "signer_required");
    agent.policy.topUp = { ...agent.policy.topUp, mode: "zap-deposit", ethAmount: 1n, minUsdcOut: 1n };
    await assert.rejects(agent._topUpZap(), (e) => e.code === "signer_required");
    // 委派簽名者只簽 LockAuthorization（user = payer）與 SessionKey：簽入金授權（EIP-3009）會被拒
    const { signer } = await agent._requireSessionSigner("test");
    await assert.rejects(
      signer.signTypedData({ name: "USDC", version: "2", chainId: 84532, verifyingContract: env.config.vaultAddress }, { ReceiveWithAuthorization: [{ name: "from", type: "address" }] }, { from: ctx.ownerAddress }),
      (e) => e.code === "DELEGATE_SCOPE",
    );
    await assert.rejects(
      signer.signTypedData(DOMAIN_A, t.LOCK_AUTHORIZATION_TYPES, t.normalizeLockAuth({ user: ethers.Wallet.createRandom().address, provider: env.providerAddress, macaroonId: "0x" + "11".repeat(32), maxCap: "1", chainId: "84532", expiresAt: "9999999999", nonce: "1" })),
      (e) => e.code === "DELEGATE_SCOPE",
      "LockAuthorization.user 必須是付款人",
    );

    // 退役後（金鑰已清除）即使有資格憑據也解不開
    await api.post(`/mandates/${m.hash}/retire`);
    await assert.rejects(f.forMandate(fam, key, ev.token), /已不可用/);
  });
});

test("原始碼層級：只有 agentFactory.js 解密委派金鑰、只有它組出帶 delegate 的 Agent", async () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const root = path.resolve(__dirname, "..", "src");
  const files = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".js")) files.push(p);
    }
  };
  walk(root);
  const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  const rel = (f) => path.relative(root, f).replace(/\\/g, "/");
  const decrypt = files.filter((f) => /["'`]delegatekey["'`]/.test(strip(fs.readFileSync(f, "utf8"))) && /\.open\(/.test(strip(fs.readFileSync(f, "utf8")))).map(rel);
  assert.deepEqual(decrypt, ["payments/agentFactory.js"], "解密委派金鑰的檔案");
  const keyPurpose = files.filter((f) => /KEY_PURPOSE/.test(strip(fs.readFileSync(f, "utf8"))) && /\.open\(/.test(strip(fs.readFileSync(f, "utf8")))).map(rel);
  assert.deepEqual(keyPurpose, [], "沒有人用 KEY_PURPOSE 常數去 open（只有 seal）");
  const delegateOpt = files.filter((f) => /\bdelegate:\s*\{/.test(strip(fs.readFileSync(f, "utf8")))).map(rel);
  assert.deepEqual(delegateOpt, ["payments/agentFactory.js"], "只有這裡組出帶 delegate 的 Agent");
  // 其餘建立 Agent 的地方都沒有 signer／wallet
  for (const f of files) {
    const text = strip(fs.readFileSync(f, "utf8"));
    if (/new Agent\(/.test(text)) assert.ok(!/\b(signer|wallet)\s*:/.test(text.slice(text.search(/new Agent\(/))), `${rel(f)} 的 Agent 不應該有 signer／wallet`);
  }
});

test("委託模式的 Agent 即使被呼叫端誤用也不會替擁有者簽 EIP-3009：pay_x402 的整條路徑沒有 forMandate", async () => {
  await run({}, async ({ env, ctx }) => {
    let used = 0;
    const orig = env.payments.agentFactory.forMandate;
    env.payments.agentFactory.forMandate = (...a) => {
      used++;
      return orig(...a);
    };
    const row = await env.service.payX402(ctx, { url: new URL(`${env.exact.base}/pay`), method: "GET", bodyText: null }, { waitSeconds: 0 });
    assert.equal(row.status, "approval_required");
    assert.equal(used, 0);
    assert.deepEqual(env.exact.seen.filter((x) => x.startsWith("paid")), []);
  });
});

test("沒有擁有者簽名的路徑：自主付款以外，approval 的交付仍要擁有者簽好的憑證（既有流程不變）", async () => {
  await run({ autonomous: false }, async ({ env, c, ctx, call }) => {
    const r = await call();
    assert.equal(r.status, "approval_required");
    const { consoleApprove, waitStatus } = require("./pay-helpers");
    const token = (await siweLogin(env.app, env.owner)).token;
    const out = await consoleApprove(env, token, r.request_id);
    assert.equal(out.deliver.status, 202, JSON.stringify(out.deliver.body));
    const done = await waitStatus(env.consoleApi(token), r.request_id);
    assert.equal(done.status, "DONE");
    const [row] = await env.payRepo.listSessions({ ownerAddress: ctx.ownerAddress.toLowerCase() });
    assert.equal(row.delegated, false, "擁有者簽的憑證不是委託會話");
    assert.equal(row.mandateHash, null);
    assert.ok(c.clientId);
  });
});

test("每張確認的交付路徑不接受委派簽名的憑證：即使簽名者是擁有者名下登記的委派金鑰", async () => {
  await run({ autonomous: false }, async ({ env, m, ctx, call }) => {
    const { consoleApprove } = require("./pay-helpers");
    const r = await call();
    assert.equal(r.status, "approval_required");
    const token = (await siweLogin(env.app, env.owner)).token;
    // 走到簽發憑證與取得會話金鑰地址為止，再自己造一張由委託憑證交付
    const out = await consoleApprove(env, token, r.request_id, { stopAfter: "session-key" });
    assert.equal(out.sessionKey.status, 200, JSON.stringify(out.sessionKey.body));
    const delegate = new ethers.Wallet((await env.keyring.open(ctx.ownerAddress, "delegatekey", m.hash, (await env.payRepo.getDelegateKey(m.hash)).keyCipher)).toString("utf8"));
    const a = out.paymentPayload.payload.authorization;
    const norm = t.normalizeLockAuth(a);
    const forged = JSON.parse(JSON.stringify(out.paymentPayload));
    forged.payload.signature = t.normalizeSignature(await delegate.signTypedData(DOMAIN_A, t.LOCK_AUTHORIZATION_TYPES, norm));
    forged.payload.gatewayAttestation = t.normalizeSignature(await env.gatewayWallet.signTypedData(DOMAIN_A, t.LOCK_AUTHORIZATION_TYPES, norm));
    const session = require("../../sdk/common/session");
    const grant = await session.signSessionKey(delegate, { chainId: 84532, vault: env.config.vaultAddress }, { macaroonId: t.macaroonIdToBytes32(out.uuid), sessionKey: out.sessionKey.body.sessionKeyAddress, expiresAt: a.expiresAt });
    const api = env.consoleApi(token);
    const d = await api.post(`/approvals/${r.request_id}/deliver`, { deviceId: out.deviceId, macaroonId: out.uuid, paymentPayload: forged, grant });
    assert.equal(d.status, 422, JSON.stringify(d.body));
    assert.equal(d.body.error, "CREDENTIAL_INVALID");
    assert.equal(paidHits(env).length, 0, "沒有付款");
  });
});
