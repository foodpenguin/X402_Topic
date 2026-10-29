// E11：供應商先保存證據 → Gateway 停機 → 自行送鏈結算
// 沒有在線的 Gateway，供應商仍可驗證憑證並完成收款；Gateway 恢復後帳本依鏈上事實對齊。
//
// 供應商端使用 scripts/provider-verify.js 與 scripts/provider-settle.js，以獨立行程執行，
// 環境中沒有 Gateway 的資料庫、Redis 或金鑰設定，只有 RPC 與自己的私鑰。

"use strict";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { setup, teardown, j, BACKEND } = require("./harness");

let env;
let dir;
const saved = {};

before(async () => {
  env = await setup();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "x402-provider-"));
  await env.registerProvider("provider", 1000_000000n);
  await env.mintAndDeposit("user", 20_000000n);
  await env.sync();
});
after(async () => {
  fs.rmSync(dir, { recursive: true, force: true });
  await teardown(env);
});

/** 以供應商的立場執行腳本：乾淨的環境，只有 RPC 與私鑰 */
function providerRun(script, args, { expectFail = false } = {}) {
  const cleanEnv = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, PROVIDER_KEY: env.keys[env.ROLE.provider] };
  try {
    const out = execFileSync(process.execPath, [path.join(BACKEND, "scripts", script), "--rpc", env.anvil.rpcUrl, ...args], {
      env: cleanEnv,
      encoding: "utf8",
      stdio: "pipe",
    });
    return { code: 0, out: JSON.parse(out) };
  } catch (e) {
    if (!expectFail) throw new Error(script + " failed: " + (e.stdout || "") + (e.stderr || ""));
    return { code: e.status, out: e.stdout ? JSON.parse(e.stdout) : null, err: e.stderr };
  }
}

function save(name, obj) {
  const f = path.join(dir, name);
  fs.writeFileSync(f, j(obj));
  return f;
}

test("E11 Gateway 正常時：供應商取得並保存證據；證據匯出需本人簽名", async () => {
  // T1：已回報，證據來自回報回應（含結算附署）
  const t1 = await env.issue("user", "provider", 2_000000n);
  const r1 = await env.report("provider", t1.res.body.macaroonId, t1.res.body.macaroonIdHash, 1_000000n);
  assert.equal(r1.status, 200, j(r1.body));
  assert.ok(r1.body.evidence.settlementAttestation);
  saved.t1 = { ...t1.res.body, file: save("t1.json", r1.body.evidence) };

  // T2：已回報，證據改由整批匯出端點取得
  const t2 = await env.issue("user", "provider", 2_000000n);
  await env.report("provider", t2.res.body.macaroonId, t2.res.body.macaroonIdHash, 500000n);
  // T3：從未回報 —— 供應商手上只有收到的 PaymentPayload
  const t3 = await env.issue("user", "provider", 2_000000n);
  saved.t3 = { ...t3.res.body, file: save("t3-payment.json", t3.res.body.paymentPayload) };
  // T4：從未回報，之後錯過結算期限
  const t4 = await env.issue("user", "provider", 2_000000n);
  saved.t4 = { ...t4.res.body, file: save("t4-payment.json", t4.res.body.paymentPayload) };

  const provider = env.address("provider");
  const unauth = await env.api("GET", "/provider/" + provider + "/evidence");
  assert.equal(unauth.status, 401);
  const wrong = await env.api("GET", "/provider/" + provider + "/evidence", undefined, await env.authHeaders("other", "*"));
  assert.equal(wrong.status, 403);
  // 為單筆簽的授權不能拿來整批匯出
  const scoped = await env.api("GET", "/provider/" + provider + "/evidence", undefined, await env.authHeaders("provider", t2.res.body.macaroonId));
  assert.equal(scoped.status, 401);

  const exp = await env.api("GET", "/provider/" + provider + "/evidence?pageSize=100", undefined, await env.authHeaders("provider", "*"));
  assert.equal(exp.status, 200, j(exp.body));
  assert.equal(exp.body.data.length, 4);
  const e2 = exp.body.data.find((d) => d.macaroonId === t2.res.body.macaroonId).evidence;
  assert.equal(e2.report.actualAmount, "500000");
  // 驗證階段二不需要結算附署：保存時刻意拿掉
  saved.t2 = { ...t2.res.body, file: save("t2.json", { ...e2, settlementAttestation: null }) };

  // 單筆證據：當事人（使用者或供應商）可取得，第三人不可
  const one = await env.api("GET", "/macaroons/" + t2.res.body.macaroonId + "/evidence", undefined, await env.authHeaders("user", t2.res.body.macaroonId));
  assert.equal(one.status, 200);
  assert.equal(one.body.reports.length, 1);
  const third = await env.api("GET", "/macaroons/" + t2.res.body.macaroonId + "/evidence", undefined, await env.authHeaders("other", t2.res.body.macaroonId));
  assert.equal(third.status, 403);
});

test("E11 Gateway 停機：供應商仍可離線驗證憑證，並在階段一以含附署的證據自行送鏈", async () => {
  // 停止 Gateway：API 不可達；Indexer 與 workers 都不執行
  env.http.closeAllConnections();
  await new Promise((r) => env.http.close(r));
  await assert.rejects(() => fetch(env.baseUrl + "/meta"));

  // 驗證憑證：只讀鏈
  const v = providerRun("provider-verify.js", ["--payment", saved.t3.file, "--provider", env.address("provider"), "--min-cap", "1000000"]);
  assert.equal(v.out.ok, true, j(v.out));
  assert.equal(v.out.payer, env.address("user"));
  // 收款對象不是自己：拒絕
  const bad = providerRun("provider-verify.js", ["--payment", saved.t3.file, "--provider", env.address("provider2")], { expectFail: true });
  assert.equal(bad.code, 1);
  assert.equal(bad.out.reason, "wrong_recipient");

  // 階段一：T1 有結算附署 → 可立即自行送鏈
  const s1 = providerRun("provider-settle.js", ["--evidence", saved.t1.file]);
  assert.equal(s1.out.applied, 1, j(s1.out));
  assert.equal(await env.read.vault.isSettled(saved.t1.macaroonIdHash), true);

  // 階段一：沒有結算附署者不能送（腳本事先說明；合約也會拒絕）。這張憑證還沒有最終結果：不等待（--max-wait-minutes 0），以 3 結束（第三輪審查 T-2）
  const s2 = providerRun("provider-settle.js", ["--evidence", saved.t2.file, "--max-wait-minutes", "0"], { expectFail: true });
  assert.equal(s2.code, 3, j(s2.out));
  assert.equal(s2.out.posted, 0);
  assert.match(s2.out.items[0].reason, /settlement attestation/);
  assert.equal(s2.out.items[0].final, false);
  assert.equal(await env.read.vault.isSettled(saved.t2.macaroonIdHash), false);
  const { toSettlementItem } = env.eip712;
  const ev2 = JSON.parse(fs.readFileSync(saved.t2.file, "utf8"));
  const [applied] = await env.read.vault.postSettlement.staticCall([toSettlementItem(ev2)]);
  assert.equal(applied, 0n, "contract rejects phase-one settlement without the Gateway attestation");
});

test("E11 寬限期後（階段二）：不需 Gateway 附署，供應商自行送鏈完成收款", async () => {
  const providerBefore = await env.chainBalance("provider");
  // 憑證 TTL 600 秒；階段二自 E + 2h 起
  await env.warp(600 + 2 * 3600 + 60);

  const s2 = providerRun("provider-settle.js", ["--evidence", saved.t2.file]);
  assert.equal(s2.out.applied, 1, j(s2.out));

  // T3 從未回報：以 PaymentPayload 自簽用量後送鏈
  const dry = providerRun("provider-settle.js", ["--from-payment", saved.t3.file, "--amount", "300000", "--dry-run"]);
  assert.equal(dry.out.items[0].action, "post");
  assert.equal(await env.read.vault.isSettled(saved.t3.macaroonIdHash), false);
  const s3 = providerRun("provider-settle.js", ["--from-payment", saved.t3.file, "--amount", "300000"]);
  assert.equal(s3.out.applied, 1, j(s3.out));

  // 超過上限的金額：合約拒絕
  const over = providerRun("provider-settle.js", ["--from-payment", saved.t4.file, "--amount", "2000001", "--dry-run"]);
  assert.equal(over.out.posted, 0);

  assert.equal((await env.chainBalance("provider")) - providerBefore, 800000n);
  // 重送同一份證據：不會重複收款
  const again = providerRun("provider-settle.js", ["--evidence", saved.t2.file]);
  assert.equal(again.out.posted, 0);
  assert.match(again.out.items[0].reason, /already settled/);
});

test("E11 超過結算期限（E+4h）：不能再結算", async () => {
  await env.warp(2 * 3600 + 60);
  const late = providerRun("provider-settle.js", ["--from-payment", saved.t4.file, "--amount", "100000"]);
  assert.equal(late.out.posted, 0);
  assert.match(late.out.items[0].reason, /deadline/);
  assert.equal(await env.read.vault.isSettled(saved.t4.macaroonIdHash), false);
});

test("E11 Gateway 恢復：依鏈上事件對齊帳本；未結算者到期釋放", async () => {
  await env.sync();
  const t1 = await env.ticket(saved.t1.macaroonId);
  const t2 = await env.ticket(saved.t2.macaroonId);
  const t3 = await env.ticket(saved.t3.macaroonId);
  assert.equal(t1.onChainStatus, "POSTED");
  assert.equal(t2.onChainStatus, "POSTED");
  assert.equal(t2.conflict, false);
  // T3：Gateway 從未收到回報，依鏈上金額結算並釋放其餘圈存
  assert.equal(t3.status, "SETTLED");
  assert.equal(t3.settleSource, "CHAIN");
  assert.equal(t3.actualAmount, 300000n);
  assert.equal(t3.refundedAmount, 1_700000n);

  // 代送 worker 不會重送已上鏈的項目
  const run = await env.workers.settlement.runOnce();
  assert.equal(run.sent, 0);

  const ex = await env.workers.expiry.runOnce();
  assert.equal(ex.expired, 1);
  assert.equal((await env.ticket(saved.t4.macaroonId)).status, "EXPIRED");

  const u = await env.account("user");
  assert.equal(u.locked, 0n);
  assert.equal(u.spentUnposted, 0n);
  assert.equal(u.available, 20_000000n - 1_800000n);
  const p = await env.account("provider");
  assert.equal(p.available, 1_800000n);
  assert.equal(p.earnedUnposted, 0n);
  assert.equal(p.totalEarned, 1_800000n);
  await env.assertReconciled(assert);
});
