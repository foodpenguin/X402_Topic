#!/usr/bin/env node
// 由 foundry 編譯產物產生後端使用的 ABI（TASK-IX-01／TASK-TST-03）
//
// 後端不再手寫事件 ABI：手寫版本曾因 `indexed` 標記與合約不一致而讓事件被靜默略過（CR-IDX-01）。
//
// 用法：
//   node scripts/gen-abis.js           由 ../foundry/out 重新產生 src/chain/abis.generated.json
//   node scripts/gen-abis.js --check   只比對；產物與已提交的檔案不一致時 exit 1（CI 用）
//
// 需先在 foundry/ 執行 `forge build`。
"use strict";

const fs = require("fs");
const path = require("path");

const OUT_DIR = path.resolve(__dirname, "../../foundry/out");
const TARGET = path.resolve(__dirname, "../src/chain/abis.generated.json");
const CONTRACTS = ["Vault", "Registry", "Dispute", "ExitManager", "Solver", "DepositRouter", "SourceRouter"];

function load(name) {
  const p = path.join(OUT_DIR, `${name}.sol`, `${name}.json`);
  if (!fs.existsSync(p)) {
    throw new Error(`找不到編譯產物 ${p}；請先在 foundry/ 執行 forge build`);
  }
  const abi = JSON.parse(fs.readFileSync(p, "utf8")).abi;
  // 只保留事件、函式與錯誤；依 (type, name, inputs) 排序使輸出穩定
  const keep = abi.filter((e) => ["event", "function", "error"].includes(e.type));
  const sig = (e) => `${e.type}:${e.name}(${(e.inputs || []).map((i) => i.type).join(",")})`;
  return keep.sort((a, b) => sig(a).localeCompare(sig(b)));
}

const generated = {};
for (const c of CONTRACTS) generated[c] = load(c);
const text = JSON.stringify(generated, null, 2) + "\n";

if (process.argv.includes("--check")) {
  const current = fs.existsSync(TARGET) ? fs.readFileSync(TARGET, "utf8") : "";
  if (current.replace(/\r\n/g, "\n") !== text) {
    console.error("[abi] src/chain/abis.generated.json 與 foundry/out 不一致。請執行 node scripts/gen-abis.js 並提交結果。");
    process.exit(1);
  }
  console.log("[abi] 與編譯產物一致");
} else {
  fs.writeFileSync(TARGET, text);
  const counts = CONTRACTS.map((c) => `${c}: ${generated[c].filter((e) => e.type === "event").length} events`);
  console.log(`[abi] 已產生 ${path.relative(process.cwd(), TARGET)}（${counts.join("，")}）`);
}
