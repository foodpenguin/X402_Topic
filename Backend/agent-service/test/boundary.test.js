// test/boundary.test.js
// 邊界檢查（AGENT_APPROVAL_PLAN §6.1）：agent-service 不得引用 Backend/src（Gateway 的程式）。
// 另外確認：src 沒有 cookie 使用、套件依賴釘死精確版本。
// 允許引用 ../sdk（Backend/sdk，之後採用會話時使用）；本輪沒有用到。

"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");

function jsFiles(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === "node_modules") continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...jsFiles(p));
    else if (e.name.endsWith(".js")) out.push(p);
  }
  return out;
}

test("src 與 test 沒有 require 到 Backend/src（Gateway）", () => {
  const files = [...jsFiles(path.join(root, "src")), ...jsFiles(path.join(root, "test"))];
  assert.ok(files.length > 10);
  const backendSrc = path.resolve(root, "..", "src");
  const re = /require\(\s*["'`]([^"'`]+)["'`]\s*\)/g;
  for (const f of files) {
    const text = fs.readFileSync(f, "utf8");
    for (const m of text.matchAll(re)) {
      const spec = m[1];
      if (!spec.startsWith(".")) continue;
      const target = path.resolve(path.dirname(f), spec);
      assert.ok(!(target === backendSrc || target.startsWith(backendSrc + path.sep)), `${path.relative(root, f)} 引用了 Backend/src：${spec}`);
      // 只能引用本套件內，或 Backend/sdk
      const inPackage = target === root || target.startsWith(root + path.sep);
      const inSdk = target.startsWith(path.resolve(root, "..", "sdk"));
      assert.ok(inPackage || inSdk, `${path.relative(root, f)} 引用了套件外的路徑：${spec}`);
    }
  }
});

test("src 不使用 cookie（主控台只接受 Bearer）", () => {
  for (const f of jsFiles(path.join(root, "src"))) {
    if (f.includes(`${path.sep}net${path.sep}`)) continue;
    const text = fs.readFileSync(f, "utf8").replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
    assert.ok(!/set-cookie|res\.cookie|cookie-parser|req\.cookies/i.test(text), `${path.relative(root, f)} 出現 cookie 用法`);
  }
});

test("package.json：private、node >= 22、所有相依套件釘死精確版本", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  assert.equal(pkg.private, true);
  assert.equal(pkg.engines.node, ">=22");
  assert.equal(pkg.scripts.test, 'node --test "test/*.test.js"');
  for (const group of [pkg.dependencies, pkg.devDependencies]) {
    for (const [name, v] of Object.entries(group || {})) assert.match(v, /^\d+\.\d+\.\d+$/, `${name} 必須釘死精確版本：${v}`);
  }
  assert.equal(pkg.dependencies["@modelcontextprotocol/sdk"], "1.32.2");
  assert.equal(pkg.dependencies.zod, "4.6.7");
});
