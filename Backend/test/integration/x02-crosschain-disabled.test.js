// X02：未設定 CROSSCHAIN_MANIFEST 的部署 —— 跨鏈端點明確回報未啟用，核心功能不受影響。

"use strict";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { setup, teardown } = require("./harness");

let env;
before(async () => {
  env = await setup();
});
after(async () => teardown(env));

test("跨鏈未啟用：config 回 enabled=false，其餘端點回 501，/meta 標示未啟用，Indexer 不監看 Solver", async () => {
  const cfg = await env.api("GET", "/crosschain/config");
  assert.equal(cfg.status, 200);
  assert.deepEqual(cfg.body, { enabled: false });

  for (const [method, path, body] of [
    ["GET", "/crosschain/quote?amount=1000000"],
    ["POST", "/crosschain/deposits", { sourceChainId: 11155111, txHash: "0x" + "11".repeat(32) }],
    ["GET", "/crosschain/deposits/00000000-0000-4000-8000-000000000000"],
    ["GET", `/user/${env.address("user")}/crosschain/deposits`],
  ]) {
    const r = await env.api(method, path, body);
    assert.equal(r.status, 501, `${method} ${path}`);
    assert.equal(r.body.code, 50003);
  }

  const meta = await env.api("GET", "/meta");
  assert.deepEqual(meta.body.crosschain, { enabled: false });
  assert.equal(require("../../src/indexer/handlers").watchedAddresses().length, 4);

  // 跨鏈 worker 不做任何事
  const w = require("../../src/workers");
  assert.deepEqual(await w.cctpWatcher.runOnce(), { disabled: true });
  assert.deepEqual(await w.solverBot.runOnce(), { disabled: true });
  assert.deepEqual(await w.cctpRelayer.runOnce(), { disabled: true });

  // 核心流程照常
  await env.mintAndDeposit("user", 5_000000n);
  await env.sync();
  assert.equal((await env.account("user")).available, 5_000000n);
});
