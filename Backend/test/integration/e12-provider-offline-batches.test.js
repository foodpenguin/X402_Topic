// E12：Gateway 長時間停機後，供應商自行結算大量憑證（FIX_PLAN B-1、FP-1、F-4／F-7）
//
// 單筆交易有 gas 上限（Base 為 16,777,216）。這裡把 anvil 的區塊 gas 上限調低到 3,000,000，讓單筆交易約 25 筆就送不出去，
// 用來模擬「累積上百筆待結算」的情境：自行結算必須分成多筆交易、全部上鏈，沒有任何一筆逾期。
// 證據以游標分頁的整批匯出取得，存成前端整批匯出的檔案格式（{ format, items }），再交給官方的 scripts/provider-settle.js。

"use strict";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { ethers } = require("ethers");
const { setup, teardown, j, BACKEND } = require("./harness");

const N = 60;
let env;
let dir;
const tickets = [];

before(async () => {
  env = await setup();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "x402-provider-batches-"));
  await env.registerProvider("provider", 1000_000000n);
  await env.mintAndDeposit("user", 100_000000n);
  await env.sync();
});
after(async () => {
  fs.rmSync(dir, { recursive: true, force: true });
  await teardown(env);
});

function providerRun(script, args) {
  const cleanEnv = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, PROVIDER_KEY: env.keys[env.ROLE.provider] };
  try {
    const out = execFileSync(process.execPath, [path.join(BACKEND, "scripts", script), "--rpc", env.anvil.rpcUrl, ...args], { env: cleanEnv, encoding: "utf8", stdio: "pipe" });
    return { code: 0, out: JSON.parse(out) };
  } catch (e) {
    return { code: e.status, out: e.stdout ? JSON.parse(e.stdout) : null, err: e.stderr };
  }
}

test("E12 Gateway 正常時：游標分頁匯出全部證據；多個 onChainStatus；匯出期間新增的憑證不漏不重", async () => {
  for (let i = 0; i < N; i++) {
    const t = await env.issue("user", "provider", 1_000000n);
    assert.equal(t.res.status, 200, j(t.res.body));
    const r = await env.report("provider", t.res.body.macaroonId, t.res.body.macaroonIdHash, 200000n);
    assert.equal(r.status, 200, j(r.body));
    tickets.push(t.res.body);
  }
  const provider = env.address("provider");
  const auth = await env.authHeaders("provider", "*");
  const get = (q) => env.api("GET", `/provider/${provider}/evidence?${q}`, undefined, auth);

  // 多個狀態以逗號分隔；未知值被拒
  assert.equal((await get("onChainStatus=QUEUED,SENDING&pageSize=200")).body.data.length, N);
  assert.equal((await get("onChainStatus=QUEUED,BOGUS")).status, 400);
  assert.equal((await get("cursor=not-a-cursor")).status, 400);

  // 游標分頁：每頁 25 筆；第二頁之後插入一張新的憑證（狀態仍符合篩選）
  const seen = [];
  let cursor = "";
  let extra = null;
  for (let page = 0; page < 10; page++) {
    const r = await get(`onChainStatus=QUEUED,SENDING&pageSize=25&cursor=${encodeURIComponent(cursor)}`);
    assert.equal(r.status, 200, j(r.body));
    seen.push(...r.body.data.map((d) => d.macaroonId));
    if (page === 1) {
      extra = await env.issue("user", "provider", 1_000000n);
      await env.report("provider", extra.res.body.macaroonId, extra.res.body.macaroonIdHash, 200000n);
    }
    if (r.body.nextCursor === null) break;
    cursor = r.body.nextCursor;
  }
  assert.equal(new Set(seen).size, seen.length, "no duplicates");
  assert.equal(seen.length, N + 1, "the credential added during the export is included at the end");
  assert.ok(seen.includes(extra.res.body.macaroonId));
  tickets.push(extra.res.body);

  // 不帶 cursor：舊的頁碼分頁照常可用；pageSize 上限 200
  const paged = await get("pageSize=500");
  assert.equal(paged.status, 200);
  assert.equal(paged.body.pagination.pageSize, 200);
  assert.equal(paged.body.nextCursor, undefined);

  // 以前端整批匯出的格式保存（{ format, items }）
  const all = await get("onChainStatus=QUEUED,SENDING&pageSize=200&cursor=");
  assert.equal(all.body.nextCursor, null);
  const file = {
    format: "settle402-evidence-export-v1",
    exportedAt: new Date().toISOString(),
    provider,
    chainId: Number(env.manifest.chainId),
    vault: env.manifest.contracts.vault,
    filter: "QUEUED,SENDING",
    totalItems: all.body.pagination.totalItems,
    complete: true,
    count: all.body.data.length,
    items: all.body.data,
  };
  fs.writeFileSync(path.join(dir, "export.json"), j(file));
});

test("E12 Gateway 停機超過寬限期：單筆交易裝不下全部時分成多筆交易，全部上鏈、沒有逾期，只收款一次", async () => {
  env.http.closeAllConnections();
  await new Promise((r) => env.http.close(r));
  await env.warp(600 + 2 * 3600 + 60); // 階段二：不需要 Gateway 的結算附署

  await env.provider.send("evm_setBlockGasLimit", [ethers.toQuantity(3_000_000)]);
  const before = await env.chainBalance("provider");
  let s;
  try {
    s = providerRun("provider-settle.js", ["--evidence", path.join(dir, "export.json")]);
  } finally {
    await env.provider.send("evm_setBlockGasLimit", [ethers.toQuantity(30_000_000)]);
  }
  assert.equal(s.code, 0, j(s.out) + (s.err || ""));
  assert.equal(s.out.applied, N + 1, j(s.out.items.filter((i) => !i.applied)));
  assert.ok(s.out.txs.length >= 2, `expected several transactions, got ${s.out.txs.length}`);
  for (const x of s.out.txs) {
    const r = await env.provider.getTransactionReceipt(x.hash);
    assert.ok(r.gasUsed <= 3_000_000n, `each transaction fits the per-transaction limit (${r.gasUsed})`);
  }
  for (const t of tickets) assert.equal(await env.read.vault.isSettled(t.macaroonIdHash), true);
  assert.equal((await env.chainBalance("provider")) - before, BigInt(N + 1) * 200000n);

  // 重送同一個檔案：全部是已結算，不再收款
  const again = providerRun("provider-settle.js", ["--evidence", path.join(dir, "export.json")]);
  assert.equal(again.out.posted, 0);
  assert.ok(again.out.items.every((i) => /already settled/.test(i.reason)));
});

test("E12 Gateway 恢復：依鏈上事件對齊，每張憑證 POSTED、代送 worker 不重送；三方對帳無差異", async () => {
  await env.sync();
  const ids = tickets.map((t) => t.macaroonId);
  assert.equal(await env.prisma.macaroonTicket.count({ where: { macaroonId: { in: ids }, onChainStatus: "POSTED" } }), N + 1);
  const run = await env.workers.settlement.runOnce();
  assert.equal(run.sent, 0);
  const u = await env.account("user");
  assert.equal(u.spentUnposted, 0n);
  assert.equal(u.locked, 0n);
  await env.assertReconciled(assert);
});
