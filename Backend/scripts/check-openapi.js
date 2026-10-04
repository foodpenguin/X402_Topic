#!/usr/bin/env node
// scripts/check-openapi.js
// 比對 Express 路由與 docs/Gateway_interface.yaml 的路徑與方法（TASK-TST-03）。
// 只比對「有哪些端點」；欄位層級的一致性由整合測試與前端的回應驗證器負責。
//   node scripts/check-openapi.js      有差異時 exit 1

"use strict";

process.env.X402_ENV_FILE = "none"; // 檢查工具不依賴本機 .env
process.env.DATABASE_URL = process.env.DATABASE_URL || "postgresql://unused/check";
process.env.REDIS_URL = process.env.REDIS_URL || "redis://unused";

const fs = require("fs");
const path = require("path");

function specEndpoints() {
  const text = fs.readFileSync(path.join(__dirname, "..", "docs", "Gateway_interface.yaml"), "utf8");
  const out = new Set();
  let inPaths = false;
  let current = null;
  for (const line of text.split(/\r?\n/)) {
    if (/^paths:\s*$/.test(line)) inPaths = true;
    else if (/^[a-zA-Z]/.test(line)) inPaths = false;
    if (!inPaths) continue;
    const p = /^ {2}(\/[^:]*):\s*$/.exec(line);
    if (p) current = p[1];
    const m = /^ {4}(get|post|put|patch|delete):\s*$/.exec(line);
    if (m && current) out.add(`${m[1].toUpperCase()} ${current}`);
  }
  return out;
}

function routeEndpoints() {
  const router = require("../src/api/routes");
  const out = new Set();
  for (const layer of router.stack) {
    if (!layer.route) continue;
    const p = layer.route.path.replace(/:([A-Za-z0-9_]+)/g, "{$1}");
    for (const method of Object.keys(layer.route.methods)) out.add(`${method.toUpperCase()} ${p}`);
  }
  return out;
}

const spec = specEndpoints();
const routes = routeEndpoints();
const missingInSpec = [...routes].filter((r) => !spec.has(r)).sort();
const missingInCode = [...spec].filter((r) => !routes.has(r)).sort();

if (missingInSpec.length || missingInCode.length) {
  if (missingInSpec.length) console.error("[openapi] 路由存在但文件沒有:\n  " + missingInSpec.join("\n  "));
  if (missingInCode.length) console.error("[openapi] 文件有但路由不存在:\n  " + missingInCode.join("\n  "));
  process.exit(1);
}
console.log(`[openapi] 路由與文件一致（${routes.size} 個端點）`);
process.exit(0);
