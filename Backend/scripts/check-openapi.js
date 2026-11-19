#!/usr/bin/env node
// scripts/check-openapi.js
// 比對 Express 路由與 docs/Gateway_interface.yaml 的路徑與方法（TASK-TST-03）。
// 先以 yaml 套件解析整份文件：語法錯誤（例如 flow mapping 內未加引號的 {address}）直接失敗，
// 不讓逐行比對放過不合法的 YAML。
// 只比對「有哪些端點」；欄位層級的一致性由整合測試、test/unit/openapi-meta.test.js 與前端的回應驗證器負責。
//   node scripts/check-openapi.js      YAML 不合法或有差異時 exit 1

"use strict";

process.env.X402_ENV_FILE = "none"; // 檢查工具不依賴本機 .env
process.env.DATABASE_URL = process.env.DATABASE_URL || "postgresql://unused/check";
process.env.REDIS_URL = process.env.REDIS_URL || "redis://unused";

const fs = require("fs");
const path = require("path");
const YAML = require("yaml");

const SPEC_FILE = path.join(__dirname, "..", "docs", "Gateway_interface.yaml");
const METHODS = ["get", "post", "put", "patch", "delete"];

/** 解析整份 OpenAPI；任何語法錯誤都讓檢查失敗（不只 paths 區段） */
function parseSpec() {
  const doc = YAML.parseDocument(fs.readFileSync(SPEC_FILE, "utf8"));
  if (doc.errors.length) {
    console.error(`[openapi] YAML 解析失敗（${doc.errors.length} 個錯誤），第一個：\n  ${doc.errors[0].message}`);
    process.exit(1);
  }
  const spec = doc.toJS();
  if (!spec || typeof spec.paths !== "object" || spec.paths === null) {
    console.error("[openapi] 文件沒有 paths");
    process.exit(1);
  }
  return spec;
}

function specEndpoints(spec) {
  const out = new Set();
  for (const [p, item] of Object.entries(spec.paths)) {
    for (const m of METHODS) if (item && item[m]) out.add(`${m.toUpperCase()} ${p}`);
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

const spec = specEndpoints(parseSpec());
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
