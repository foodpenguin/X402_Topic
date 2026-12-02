#!/usr/bin/env node
// 產生 agent-evidence-vectors.json：代管代理服務的證據包（Protocol_Spec_v3 §15「證據包」；規劃 AGENT_APPROVAL_PLAN_2026-12 §6.5、AC-8）
// 的 RFC 8785（JCS）序列化與雜湊的固定向量。
//
//   bundleHash = keccak256( UTF-8( JCS( 證據包 ) ) )
//
// 同一份 JSON 由兩邊驗證，任何一邊的 JCS 實作偏離，其中一邊的測試就會失敗：
//   代理服務  Backend/agent-service/src/payments/evidenceBundle.js   測試 Backend/agent-service/test/evidence-bundle.test.js
//   前端      frontend/libs/agent-evidence-hash.ts                   測試 frontend/libs/__tests__/agent-evidence-hash.test.mjs
//
// 向量的期望值不靠「用同一個實作自己算自己」：
//   - JCS 案例的 canonical 字串是手寫的字面值（含 RFC 8785 的數字、跳脫與鍵排序規則的邊界），產生器先確認實作的輸出與它一致；
//   - 完整證據包的 canonical 以另一條獨立路徑（遞迴排鍵再 JSON.stringify）計算，必須與實作一致；
//   - 雜湊一律直接以 ethers.keccak256(UTF-8 位元組) 計算。
//
// 用法：node test/fixtures/gen-agent-evidence-vectors.js（輸出是固定的；沒有任何金鑰）
"use strict";

const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const { jcs, jcsHash, evidenceBundleHash, pickBundle, BUNDLE_FIELDS, BUNDLE_VERSION } = require("../../agent-service/src/payments/evidenceBundle");

/** 以碼位組字串，讓原始碼維持純 ASCII（避免編輯器或檔案工具正規化組合字元與特殊分隔符） */
const U = (...cps) => String.fromCodePoint(...cps);
const hashOf = (text) => ethers.keccak256(ethers.toUtf8Bytes(text));

/** 手寫的 JCS 案例：input 是 JSON 值，canonical 是 RFC 8785 的輸出（字面值） */
const JCS_CASES = [
  { name: "空物件", input: {}, canonical: "{}" },
  { name: "空陣列", input: [], canonical: "[]" },
  { name: "巢狀的空容器", input: { b: {}, a: [], c: [[], {}] }, canonical: '{"a":[],"b":{},"c":[[],{}]}' },
  { name: "最上層是字串", input: "settle402", canonical: '"settle402"' },
  { name: "最上層是 null", input: null, canonical: "null" },
  { name: "布林與 null", input: { z: null, y: [true, false, null], x: false }, canonical: '{"x":false,"y":[true,false,null],"z":null}' },
  {
    name: "鍵排序：空字串、數字字元、大小寫（UTF-16 code unit 順序）",
    input: { b: 1, a: 2, B: 3, 10: 4, 2: 5, "": 6 },
    canonical: '{"":6,"10":4,"2":5,"B":3,"a":2,"b":1}',
  },
  {
    name: "鍵排序：BMP 外的字元依 UTF-16 code unit 排序（U+1F600 的前導 surrogate D83D 排在 U+FF5E 之前，與 code point 順序相反）",
    input: { [U(0xff5e)]: 4, [U(0x1f600)]: 3, [U(0xe9)]: 2, a: 1 },
    canonical: `{"a":1,"${U(0xe9)}":2,"${U(0x1f600)}":3,"${U(0xff5e)}":4}`,
  },
  {
    name: "Unicode 字串：中文、組合字元、emoji 不跳脫，U+2028 與 DEL 原樣輸出",
    input: { [U(0x8def, 0x5f91)]: `/v1/${U(0x67e5, 0x8a62)}?q=${U(0x5496, 0x5561)}`, nfc: U(0xe9), nfd: U(0x65, 0x301), emoji: U(0x1f980), sep: `a${U(0x2028)}b`, del: U(0x7f) },
    canonical: `{"del":"${U(0x7f)}","emoji":"${U(0x1f980)}","nfc":"${U(0xe9)}","nfd":"${U(0x65, 0x301)}","sep":"a${U(0x2028)}b","${U(0x8def, 0x5f91)}":"/v1/${U(0x67e5, 0x8a62)}?q=${U(0x5496, 0x5561)}"}`,
  },
  {
    name: "字串跳脫：引號、反斜線、\\b \\f \\n \\r \\t 用短跳脫，其他控制字元用小寫 \\u00xx，斜線不跳脫",
    input: { s: '"\\/\b\f\n\r\t\u0000\u001f' },
    canonical: '{"s":"\\"\\\\/\\b\\f\\n\\r\\t\\u0000\\u001f"}',
  },
  { name: "孤立的 surrogate 輸出成小寫 \\udXXX", input: { s: "\ud800", t: "\udfff" }, canonical: '{"s":"\\ud800","t":"\\udfff"}' },
  {
    name: "數字（ES6 Number::toString）：整數、小數、指數、RFC 8785 的浮點範例",
    input: [0, 1, -1, 1.5, 0.1, 0.002, 1e21, 1e-7, 123456789012345680000, 333333333.33333329, 9007199254740991, 4.5],
    canonical: "[0,1,-1,1.5,0.1,0.002,1e+21,1e-7,123456789012345680000,333333333.3333333,9007199254740991,4.5]",
  },
  {
    name: "大整數一律是字串（金額）：uint256 最大值、6 位小數的 USDC 最小單位、前導零不變",
    input: { maxCap: "1000000", cumulativeAmount: "115792089237316195423570985008687907853269984665640564039457584007913129639935", price: "0000012", zero: "0" },
    canonical: '{"cumulativeAmount":"115792089237316195423570985008687907853269984665640564039457584007913129639935","maxCap":"1000000","price":"0000012","zero":"0"}',
  },
  {
    name: "RFC 8785 §3.2.3 的範例（鍵排序、數字、跳脫、字面值）",
    // 反斜線一律以 U(0x5c) 組出，避免原始碼的跳脫混淆。值是：歐元符號、$、U+000F、LF、A'B、引號、兩個反斜線、引號、斜線
    input: { numbers: [333333333.33333329, 1e30, 4.5, 2e-3, 1e-27], string: U(0x20ac) + "$" + U(0x0f, 0x0a) + "A'B" + U(0x22, 0x5c, 0x5c, 0x22) + "/", literals: [null, true, false] },
    // 輸出的跳脫依序是 \u000f、\n、\"、\\、\\、\"
    canonical: '{"literals":[null,true,false],"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27],"string":"' + U(0x20ac) + "$" + U(0x5c) + "u000f" + U(0x5c) + "nA'B" + U(0x5c, 0x22, 0x5c, 0x5c, 0x5c, 0x5c, 0x5c, 0x22) + '/"}',
  },
  { name: "陣列保持原順序、物件在陣列中各自排鍵", input: [3, 1, 2, "b", "a", { y: 1, x: 2 }], canonical: '[3,1,2,"b","a",{"x":2,"y":1}]' },
  { name: "字串內的空白不變", input: { s: "  a \t b  " }, canonical: '{"s":"  a \\t b  "}' },
  {
    name: "深層巢狀",
    input: { l1: { l2: { l3: { l4: [{ z: [1, { b: 2, a: 1 }], a: "x" }] } } } },
    canonical: '{"l1":{"l2":{"l3":{"l4":[{"a":"x","z":[1,{"a":1,"b":2}]}]}}}}',
  },
];

/** 獨立的算法：遞迴排鍵後交給 JSON.stringify（與 jcs() 的實作路徑不同） */
function independentCanonical(value) {
  const sort = (v) => {
    if (Array.isArray(v)) return v.map(sort);
    if (v && typeof v === "object") {
      const o = {};
      for (const k of Object.keys(v).sort()) o[k] = sort(v[k]);
      return o;
    }
    return v;
  };
  return JSON.stringify(sort(value));
}

const hex = (n, fill) => "0x" + fill.repeat(n);
const MACAROON_UUID = "550e8400-e29b-41d4-a716-446655440000";
const MACAROON_HASH = ethers.id(MACAROON_UUID);
const OWNER = "0x" + "0".repeat(38) + "b2";
const PROVIDER = "0x" + "0".repeat(38) + "c3";
const SESSION_KEY = "0x" + "0".repeat(38) + "d4";

/** 一個完整的證據包回應（結構與 GET /console/credentials/:macaroonId/evidence 相同，內容是固定的假資料） */
function sampleResponse() {
  const voucher = (seq, cumulative, requestHash) => ({
    seq: String(seq),
    method: "POST",
    path: "/v1/查詢",
    at: 1796212800000 + seq * 1000,
    voucher: { voucher: { macaroonId: MACAROON_HASH, seq: String(seq), cumulativeAmount: cumulative, requestHash }, signature: hex(130, "a") },
  });
  const receipt = (seq, cumulative, responseHash) => ({
    receipt: { macaroonId: MACAROON_HASH, seq: String(seq), cumulativeAmount: cumulative, responseHash },
    signature: hex(130, "b"),
  });
  return {
    version: BUNDLE_VERSION,
    generatedAt: "2026-12-02T12:00:00.000Z",
    note: "不參與雜湊的說明文字",
    chainId: 84532,
    macaroonId: MACAROON_UUID,
    macaroonIdHash: MACAROON_HASH,
    owner: OWNER,
    provider: PROVIDER,
    requestId: "11111111-2222-4333-8444-555555555555",
    strict: false,
    state: "active",
    maxCap: "3000000",
    price: "1000000",
    expiresAt: "2026-12-02T12:20:00.000Z",
    calls: 2,
    cumulative: "2000000",
    keyDestroyedAt: null,
    credential: {
      x402Version: 2,
      scheme: "settle402-batch",
      network: "eip155:84532",
      payload: {
        authorization: { user: OWNER, provider: PROVIDER, macaroonId: MACAROON_HASH, maxCap: "3000000", expiresAt: "1796214000" },
        signature: hex(130, "c"),
        gatewayAttestation: { signature: hex(130, "d"), deadline: "1796213400" },
      },
    },
    sessionKey: SESSION_KEY,
    sessionKeyGrant: { grant: { macaroonId: MACAROON_HASH, sessionKey: SESSION_KEY, expiresAt: "1796214000" }, signature: hex(130, "e") },
    vouchers: [voucher(1, "1000000", ethers.id("req-1")), voucher(2, "2000000", ethers.id("req-2"))],
    receipts: [receipt(1, "1000000", ethers.id("res-1")), receipt(2, "2000000", ethers.id("res-2"))],
    invalidReceipts: [],
    events: [
      { event: "retired", reason: "到期（expired）", seq: null, at: 1796213000000 },
      { event: "key_destroyed", reason: null, seq: "2", at: 1796213900000 },
    ],
  };
}

function minimalResponse() {
  return {
    version: BUNDLE_VERSION,
    generatedAt: "2026-12-02T12:00:00.000Z",
    chainId: 84532,
    macaroonId: MACAROON_UUID,
    macaroonIdHash: MACAROON_HASH,
    owner: OWNER,
    provider: PROVIDER,
    maxCap: "1000000",
    price: "1000000",
    expiresAt: "2026-12-02T12:20:00.000Z",
    credential: null,
    sessionKey: null,
    sessionKeyGrant: null,
    vouchers: [],
    receipts: [],
    invalidReceipts: [],
    events: [],
  };
}

function bundleEntry(name, response, description) {
  const hashed = pickBundle(response);
  const canonical = jcs(hashed);
  const independent = independentCanonical(hashed);
  if (canonical !== independent) throw new Error(`證據包「${name}」：jcs() 與獨立算法的 canonical 不同`);
  const hash = hashOf(canonical);
  if (evidenceBundleHash(response) !== hash) throw new Error(`證據包「${name}」：evidenceBundleHash() 與直接雜湊不同`);
  return { name, description, response, canonical, bundleHash: hash };
}

function buildVectors() {
  const jcsCases = JCS_CASES.map((c) => {
    const actual = jcs(c.input);
    if (actual !== c.canonical) throw new Error(`JCS 案例「${c.name}」：實作輸出與手寫的 canonical 不同\n  實作 ${actual}\n  手寫 ${c.canonical}`);
    return { name: c.name, input: c.input, canonical: c.canonical, hash: hashOf(c.canonical) };
  });

  const full = sampleResponse();
  const noExtras = pickBundle(full);
  const reordered = Object.fromEntries(Object.entries(full).reverse());

  const bundles = [
    bundleEntry("完整證據包（含不參與雜湊的欄位）", full, "response 帶有 generatedAt、note、requestId、strict、state、calls、cumulative、keyDestroyedAt；這些欄位不屬於證據包，不參與雜湊。"),
    bundleEntry("同一份內容、欄位順序顛倒", reordered, "JCS 與輸入的鍵順序無關：雜湊必須與上一筆相同。"),
    bundleEntry("只有證據包欄位", noExtras, "與第一筆相同的雜湊：不參與雜湊的欄位有沒有都一樣。"),
    bundleEntry("最小證據包（沒有憑證、沒有 SessionKey、空列表）", minimalResponse(), "credential、sessionKey、sessionKeyGrant 是 null（有這個欄位但沒有值）；四個列表是空陣列。"),
    bundleEntry(
      "金額與 Unicode",
      { ...full, maxCap: "115792089237316195423570985008687907853269984665640564039457584007913129639935", events: [{ event: "note", reason: "\u{1f980} 咖啡 \"quoted\" \\ \n", seq: null, at: 1796213000000 }] },
      "uint256 最大值的金額是字串；事件原因含 emoji、中文、引號、反斜線與換行。",
    ),
  ];
  if (bundles[0].bundleHash !== bundles[1].bundleHash || bundles[0].bundleHash !== bundles[2].bundleHash) throw new Error("前三筆證據包的雜湊必須相同");
  if (new Set(bundles.map((b) => b.bundleHash)).size !== 3) throw new Error("證據包的雜湊重複，向量沒有區別力");

  // 欄位缺少與 null 不同：缺少 credential 欄位的雜湊與 credential: null 的不同
  const missing = minimalResponse();
  delete missing.credential;
  const missingHash = evidenceBundleHash(missing);
  if (missingHash === evidenceBundleHash(minimalResponse())) throw new Error("缺少欄位與 null 的雜湊不應相同");
  bundles.push(bundleEntry("缺少 credential 欄位（與 null 不同）", missing, "欄位不存在與值是 null 是不同的證據包，雜湊不同；代理服務一律輸出欄位（沒有值時 null）。"));

  return {
    description: "Settle402 代理證據包的 RFC 8785（JCS）序列化與雜湊向量。bundleHash = keccak256(UTF-8(JCS(證據包)))。規格見 Backend/docs/Protocol_Spec_v3.md §15。由 test/fixtures/gen-agent-evidence-vectors.js 產生；沒有任何金鑰。",
    version: BUNDLE_VERSION,
    hashedFields: [...BUNDLE_FIELDS],
    jcs: jcsCases,
    bundles,
  };
}

const FILE = path.join(__dirname, "agent-evidence-vectors.json");

function main() {
  const vectors = buildVectors();
  const text = `${JSON.stringify(vectors, null, 2)}
`;
  // --check：不寫檔，檔案內容與目前實作的輸出不同就以非零結束（測試用）
  if (process.argv.includes("--check")) {
    const same = fs.existsSync(FILE) && fs.readFileSync(FILE, "utf8") === text;
    if (!same) {
      console.error("agent-evidence-vectors.json 與目前的輸出不同：請重跑 node test/fixtures/gen-agent-evidence-vectors.js");
      process.exit(1);
    }
    return;
  }
  fs.writeFileSync(FILE, text);
  console.log(`wrote ${path.relative(process.cwd(), FILE)}（JCS 案例 ${vectors.jcs.length}、證據包 ${vectors.bundles.length}）`);
}

module.exports = { buildVectors, independentCanonical, FILE, jcsHash };

if (require.main === module) main();
