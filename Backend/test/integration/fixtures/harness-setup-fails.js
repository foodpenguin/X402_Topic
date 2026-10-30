// h01 的測試對象：建立環境途中失敗（Gateway 讀不到跨鏈 manifest）。此時已啟動兩條 anvil、資料庫、RPC 代理與證明服務。
"use strict";
const { test, before, after } = require("node:test");
const { setup, teardown } = require("../crosschain-harness");

let env;
before(async () => {
  env = await setup({ routers: true, env: { CROSSCHAIN_MANIFEST: "/nonexistent/x402-h01-manifest.json" } });
});
after(async () => teardown(env));
test("never reached", () => {});
