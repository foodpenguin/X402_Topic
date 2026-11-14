// test/unit/errors.test.js
// 錯誤碼表（src/core/errors.js）與實際使用一致：
//   - 每個錯誤碼要嘛有程式丟出（src/ 中以字串引用它的鍵），要嘛在同一行標示「保留」；
//   - 已移除的碼不再定義（不要重新使用）；
//   - 前端 frontend/libs/api/errors.ts 的 CODE_MESSAGES 只引用已定義的碼。
// 單元測試：只讀原始碼，不需要資料庫、Redis 或鏈。

"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { ERRORS } = require("../../src/core/errors");

const SRC = path.join(__dirname, "..", "..", "src");
const ERRORS_FILE = path.join(SRC, "core", "errors.js");
const REMOVED = [40030, 40040, 40041, 40042, 40045, 40046, 40403, 40903, 40904];

function sources(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...sources(p));
    else if (e.name.endsWith(".js") && p !== ERRORS_FILE) out.push(fs.readFileSync(p, "utf8"));
  }
  return out;
}

test("錯誤碼：每個碼都有程式丟出，或在定義處標示「保留」", () => {
  const code = sources(SRC).join("\n");
  const table = fs.readFileSync(ERRORS_FILE, "utf8").split(/\r?\n/);
  const unused = [];
  for (const key of Object.keys(ERRORS)) {
    if (code.includes(`"${key}"`)) continue;
    const line = table.find((l) => l.trimStart().startsWith(`${key}:`));
    if (!line || !line.includes("保留")) unused.push(key);
  }
  assert.deepEqual(unused, []);
});

test("錯誤碼：碼不重複，已移除的碼不再定義", () => {
  const codes = Object.values(ERRORS).map((e) => e.code);
  assert.equal(new Set(codes).size, codes.length);
  for (const c of REMOVED) assert.ok(!codes.includes(c), `${c} 已移除，不要重新使用`);
});

test("錯誤碼：前端 CODE_MESSAGES 只引用後端已定義的碼", () => {
  const file = path.join(__dirname, "..", "..", "..", "frontend", "libs", "api", "errors.ts");
  const text = fs.readFileSync(file, "utf8");
  const block = text.slice(text.indexOf("CODE_MESSAGES"), text.indexOf("}))", text.indexOf("CODE_MESSAGES")));
  const used = [...block.matchAll(/^\s*(\d{5}):/gm)].map((m) => Number(m[1]));
  assert.ok(used.length > 10, "沒有讀到前端的錯誤碼表");
  const defined = new Set(Object.values(ERRORS).map((e) => e.code));
  assert.deepEqual(used.filter((c) => !defined.has(c)), []);
});
