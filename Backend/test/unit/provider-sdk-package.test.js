// test/unit/provider-sdk-package.test.js
// 供應商付款中介層套件（settle402-provider）的內容與確定性。不需要資料庫、Redis 或 RPC。

"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const zlib = require("zlib");

const pkgModule = require("../../src/api/services/providerSdkPackage");
const backendPackage = require("../../package.json");

/** 最小的 ustar 讀取器（只讀一般檔案） */
function untar(tgz) {
  const tar = zlib.gunzipSync(tgz);
  const files = new Map();
  for (let off = 0; off + 512 <= tar.length && tar[off] !== 0; ) {
    const header = tar.subarray(off, off + 512);
    const name = header.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
    const prefix = header.subarray(345, 500).toString("utf8").replace(/\0.*$/, "");
    const size = parseInt(header.subarray(124, 136).toString("ascii"), 8);
    // 檢查碼：以空白取代檢查碼欄位後的位元組總和
    const copy = Buffer.from(header);
    copy.fill(0x20, 148, 156);
    let sum = 0;
    for (const b of copy) sum += b;
    assert.equal(parseInt(header.subarray(148, 154).toString("ascii"), 8), sum, `checksum of ${name}`);
    assert.equal(header.subarray(257, 262).toString("ascii"), "ustar");
    files.set(prefix ? `${prefix}/${name}` : name, tar.subarray(off + 512, off + 512 + size));
    off += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}

test("套件：package.json 欄位、入口與相依", () => {
  const p = pkgModule.buildPackage();
  assert.equal(p.version, backendPackage.version);
  assert.equal(p.filename, `settle402-provider-${backendPackage.version}.tgz`);
  const files = untar(p.data);
  const pkg = JSON.parse(files.get("package/package.json").toString("utf8"));
  assert.equal(pkg.name, "settle402-provider");
  assert.equal(pkg.main, "provider/index.js");
  assert.equal(pkg.license, "UNLICENSED");
  assert.notEqual(pkg.private, true);
  assert.deepEqual(pkg.dependencies, { ethers: backendPackage.dependencies.ethers });
  assert.equal(pkg.engines.node, ">=22");
  assert.ok(files.has("package/" + pkg.main));
  assert.ok(files.has("package/README.md"));
  const readme = files.get("package/README.md").toString("utf8");
  assert.ok(readme.includes('require("settle402-provider")'));
  assert.ok(!readme.includes("{{VERSION}}"));
  assert.ok(readme.includes(backendPackage.version));
});

test("套件：provider 全部檔案與遞移 require 的 common 檔案，不含 agent；所有相對 require 都能在套件內解析", () => {
  const p = pkgModule.buildPackage();
  const files = untar(p.data);
  const inPackage = [...files.keys()].filter((n) => n.endsWith(".js")).map((n) => n.slice("package/".length));
  const providerFiles = fs.readdirSync(path.join(__dirname, "../../sdk/provider")).filter((f) => f.endsWith(".js"));
  for (const f of providerFiles) assert.ok(inPackage.includes(`provider/${f}`), f);
  assert.ok(inPackage.includes("common/types.js"));
  assert.ok(inPackage.includes("common/credential.js"));
  assert.ok(!inPackage.some((n) => n.startsWith("agent/")));
  // provider 不用的 common 檔案不放進去
  assert.ok(!inPackage.includes("common/providerProfile.js"));
  assert.deepEqual(p.files, [...files.keys()].map((n) => n.slice("package/".length)));

  // 每個相對 require 在套件內都找得到
  for (const [name, data] of files) {
    if (!name.endsWith(".js")) continue;
    for (const m of data.toString("utf8").matchAll(/\brequire\(\s*["'](\.{1,2}\/[^"']+)["']\s*\)/g)) {
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(name), m[1]));
      assert.ok(files.has(target) || files.has(`${target}.js`) || files.has(`${target}/index.js`), `${name} requires ${m[1]}`);
    }
  }
});

test("套件：內容與原始碼一致（換行正規化為 LF），且同一版產生相同 bytes", () => {
  const a = pkgModule.buildPackage();
  const b = pkgModule.buildPackage();
  assert.ok(a.data.equals(b.data));
  assert.ok(pkgModule.getPackage().data.equals(a.data));
  const files = untar(a.data);
  const src = fs.readFileSync(path.join(__dirname, "../../sdk/provider/index.js"), "utf8").replace(/\r\n/g, "\n");
  assert.equal(files.get("package/provider/index.js").toString("utf8"), src);
  // gzip 標頭：mtime 為 0、作業系統欄位固定
  assert.deepEqual([...a.data.subarray(4, 8)], [0, 0, 0, 0]);
  assert.equal(a.data[9], 3);
});

test("套件：CRLF 與 LF 的原始碼產生相同的 bytes", () => {
  const make = (eol) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdk-pack-"));
    fs.mkdirSync(path.join(dir, "provider"));
    fs.mkdirSync(path.join(dir, "common"));
    fs.writeFileSync(path.join(dir, "provider", "index.js"), `"use strict";${eol}const t = require("../common/types");${eol}module.exports = { t };${eol}`);
    fs.writeFileSync(path.join(dir, "common", "types.js"), `"use strict";${eol}module.exports = {};${eol}`);
    fs.writeFileSync(path.join(dir, "common", "unused.js"), `"use strict";${eol}`);
    try {
      return pkgModule.buildPackage({ sdkDir: dir, version: "1.2.3", ethersRange: "^6.0.0", readme: `v{{VERSION}}${eol}` });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
  const lf = make("\n");
  const crlf = make("\r\n");
  assert.ok(lf.data.equals(crlf.data));
  assert.deepEqual(lf.files, ["README.md", "common/types.js", "package.json", "provider/index.js"]);
});

test("套件：require 解析到 provider、common 以外的位置時拒絕打包", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdk-pack-"));
  try {
    fs.mkdirSync(path.join(dir, "provider"));
    fs.mkdirSync(path.join(dir, "agent"));
    fs.writeFileSync(path.join(dir, "agent", "index.js"), "");
    fs.writeFileSync(path.join(dir, "provider", "index.js"), `require("../agent");\n`);
    assert.throws(() => pkgModule.buildPackage({ sdkDir: dir, version: "1.0.0", ethersRange: "^6.0.0", readme: "" }), /outside/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
