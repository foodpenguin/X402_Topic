// src/api/services/providerSdkPackage.js
// 供應商付款中介層（sdk/provider）的 npm 套件：settle402-provider。
//
// repo 是私有的，已註冊的供應商從 Gateway（GET /provider/:address/sdk）取得這個 .tgz。
// 套件內容 = sdk/provider 的所有檔案 + 它們（遞移）require 的 sdk/common 檔案 + package.json + README.md。
// 不含 sdk/agent。相對結構不變（provider/、common/ 並列），所以原始碼的 require 路徑不必修改。
//
// 在記憶體中產生並快取，不新增依賴（Node 內建 zlib 與最小的 ustar 寫入器）。輸出是確定性的：
// 檔案依路徑排序、檔案時間與擁有者固定、gzip 標頭的時間為 0 且作業系統欄位固定，
// 同一版原始碼在任何平台產生相同的 bytes（文字檔的換行一律正規化為 LF）。

"use strict";

const fs = require("fs");
const path = require("path");
const zlib = require("zlib");

const SDK_DIR = path.resolve(__dirname, "../../../sdk");
const BACKEND_PACKAGE = require("../../../package.json");

const PACKAGE_NAME = "settle402-provider";
const PACKAGE_ENTRY = "provider/index.js";
// npm pack 使用的固定檔案時間（1985-10-26T08:15:00Z）
const FIXED_MTIME = 499162500;
// 只有這兩個目錄可以進套件；require 解析到其他位置視為打包錯誤
const ALLOWED_DIRS = ["provider", "common"];

/** 從檔案內容取出相對路徑的 require（含 require.resolve 以外的字串字面量寫法） */
function relativeRequires(source) {
  const out = [];
  const re = /\brequire\(\s*["'](\.{1,2}\/[^"']+)["']\s*\)/g;
  let m;
  while ((m = re.exec(source)) !== null) out.push(m[1]);
  return out;
}

function resolveRequire(fromFile, spec) {
  const base = path.resolve(path.dirname(fromFile), spec);
  for (const candidate of [base, `${base}.js`, path.join(base, "index.js")]) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  throw new Error(`providerSdkPackage: cannot resolve ${spec} from ${fromFile}`);
}

/**
 * 套件要放的 sdk 檔案（相對 sdk/ 的 POSIX 路徑，已排序）：provider 下所有 .js，加上它們遞移 require 的檔案。
 * @param {string} [sdkDir]
 * @returns {string[]}
 */
function listSdkFiles(sdkDir = SDK_DIR) {
  const providerDir = path.join(sdkDir, "provider");
  const queue = fs
    .readdirSync(providerDir)
    .filter((f) => f.endsWith(".js"))
    .map((f) => path.join(providerDir, f));
  const seen = new Set();
  while (queue.length > 0) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    const rel = path.relative(sdkDir, file).split(path.sep).join("/");
    if (!ALLOWED_DIRS.includes(rel.split("/")[0])) {
      throw new Error(`providerSdkPackage: ${rel} is outside ${ALLOWED_DIRS.join("/")}`);
    }
    for (const spec of relativeRequires(fs.readFileSync(file, "utf8"))) queue.push(resolveRequire(file, spec));
  }
  return [...seen].map((f) => path.relative(sdkDir, f).split(path.sep).join("/")).sort();
}

/** package.json（欄位順序固定） */
function buildPackageJson(version, ethersRange) {
  return {
    name: PACKAGE_NAME,
    version,
    description: "Settle402 provider payment middleware",
    main: PACKAGE_ENTRY,
    license: "UNLICENSED",
    engines: { node: ">=22" },
    dependencies: { ethers: ethersRange },
  };
}

// ── 最小的 ustar 寫入器 ─────────────────────────────

function octal(value, width) {
  return value.toString(8).padStart(width - 1, "0") + "\0";
}

function tarHeader(name, size) {
  const nameBytes = Buffer.from(name, "utf8");
  let prefix = "";
  let base = name;
  if (nameBytes.length > 100) {
    // ustar：路徑拆成 prefix（≤155）與 name（≤100），在 "/" 處切開
    const cut = name.lastIndexOf("/", name.length - 1);
    prefix = name.slice(0, cut);
    base = name.slice(cut + 1);
    if (cut <= 0 || Buffer.byteLength(prefix) > 155 || Buffer.byteLength(base) > 100) throw new Error(`providerSdkPackage: path too long: ${name}`);
  }
  const h = Buffer.alloc(512, 0);
  h.write(base, 0, 100, "utf8");
  h.write(octal(0o644, 8), 100, 8, "ascii");
  h.write(octal(0, 8), 108, 8, "ascii"); // uid
  h.write(octal(0, 8), 116, 8, "ascii"); // gid
  h.write(octal(size, 12), 124, 12, "ascii");
  h.write(octal(FIXED_MTIME, 12), 136, 12, "ascii");
  h.write("        ", 148, 8, "ascii"); // 檢查碼欄位先以空白計算
  h.write("0", 156, 1, "ascii"); // 一般檔案
  h.write("ustar\0", 257, 6, "ascii");
  h.write("00", 263, 2, "ascii");
  h.write(prefix, 345, 155, "utf8");
  let sum = 0;
  for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
  return h;
}

/** @param {{name: string, data: Buffer}[]} entries 依給定順序寫入 */
function tar(entries) {
  const parts = [];
  for (const { name, data } of entries) {
    parts.push(tarHeader(name, data.length), data);
    const pad = (512 - (data.length % 512)) % 512;
    if (pad > 0) parts.push(Buffer.alloc(pad, 0));
  }
  parts.push(Buffer.alloc(1024, 0)); // 結尾兩個空區塊
  return Buffer.concat(parts);
}

function gzip(buffer) {
  const out = zlib.gzipSync(buffer, { level: 9 });
  out[4] = out[5] = out[6] = out[7] = 0; // mtime
  out[9] = 3; // 作業系統欄位固定為 Unix（zlib 依平台填不同的值）
  return out;
}

/** 文字檔一律以 LF 換行（Windows 簽出的檔案可能是 CRLF），讓同一版程式在各平台產生相同 bytes */
const text = (buf) => Buffer.from(buf.toString("utf8").replace(/\r\n/g, "\n"), "utf8");

/**
 * 產生套件。
 * @param {{sdkDir?: string, version?: string, ethersRange?: string, readme?: string}} [o] 測試可覆寫
 * @returns {{filename: string, version: string, files: string[], data: Buffer}}
 */
function buildPackage(o = {}) {
  const sdkDir = o.sdkDir || SDK_DIR;
  const version = o.version || BACKEND_PACKAGE.version;
  const ethersRange = o.ethersRange || BACKEND_PACKAGE.dependencies.ethers;
  if (!ethersRange) throw new Error("providerSdkPackage: ethers is not a dependency of the Gateway");
  const readmeTemplate = o.readme !== undefined ? o.readme : fs.readFileSync(path.join(__dirname, "providerSdkReadme.md"), "utf8");
  const readme = readmeTemplate.replace(/\r\n/g, "\n").split("{{VERSION}}").join(version);

  const entries = [
    { name: "package/README.md", data: Buffer.from(readme, "utf8") },
    { name: "package/package.json", data: Buffer.from(`${JSON.stringify(buildPackageJson(version, ethersRange), null, 2)}\n`, "utf8") },
  ];
  for (const rel of listSdkFiles(sdkDir)) entries.push({ name: `package/${rel}`, data: text(fs.readFileSync(path.join(sdkDir, rel))) });
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  return {
    filename: `${PACKAGE_NAME}-${version}.tgz`,
    version,
    files: entries.map((e) => e.name.slice("package/".length)),
    data: gzip(tar(entries)),
  };
}

let cached = null;
/** 第一次呼叫時產生並快取（原始碼在行程存活期間不會改變） */
function getPackage() {
  if (!cached) cached = buildPackage();
  return cached;
}

module.exports = { PACKAGE_NAME, PACKAGE_ENTRY, buildPackage, getPackage, listSdkFiles, buildPackageJson };
