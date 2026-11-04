// 依序執行互通測試。預設只跑 T1、T2（不需要資料庫）；加上 --full 時另跑 T3（需要 npm run test:env:up）。
"use strict";

const { spawnSync } = require("child_process");
const path = require("path");

const tests = ["t1-official-client-vs-project-provider.js", "t2-project-agent-vs-official-server.js"];
if (process.argv.includes("--full")) tests.push("t3-official-facilitator-client-vs-gateway.js");

let failed = 0;
for (const f of tests) {
  console.log(`\n##### ${f}`);
  const r = spawnSync(process.execPath, [path.join(__dirname, f)], { stdio: "inherit", timeout: 600000 });
  if (r.status !== 0) failed++;
}
process.exit(failed ? 1 : 0);
