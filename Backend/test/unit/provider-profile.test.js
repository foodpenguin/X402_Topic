// test/unit/provider-profile.test.js
// 供應商商家資料（ProviderProfile）：欄位規則的邊界、EIP-712 型別與簽名、跨語言向量（test/fixtures/provider-profile-vectors.json）。
// 單元測試：不需要資料庫、Redis 或鏈。

"use strict";

process.env.X402_ENV_FILE = "none";
process.env.DATABASE_URL = process.env.DATABASE_URL || "postgresql://unused/unit";
process.env.REDIS_URL = process.env.REDIS_URL || "redis://unused";
process.env.CHAIN_ID = "84532";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { ethers } = require("ethers");
const pp = require("../../sdk/common/providerProfile");
const t = require("../../sdk/common/types");
const eip712 = require("../../src/core/eip712");
const service = require("../../src/api/services/providerProfileService");
const { buildVectors, manualDigest } = require("../fixtures/gen-provider-profile-vectors");

const FIXTURE = require("../fixtures/provider-profile-vectors.json");
const { chinese: ZH, emptyOptional: EMPTY } = FIXTURE.vectors;
const wallet = new ethers.Wallet(FIXTURE.testKey.privateKey);
const DOMAIN = ZH.domain;

const base = () => ({
  provider: wallet.address,
  name: "Acme",
  description: "Translation API",
  refPrice: "1000",
  priceNote: "",
  website: "",
  version: 1,
  issuedAt: 1780000000,
});
const check = (o) => pp.validateProviderProfile({ ...base(), ...o });
const reason = (o) => {
  const r = check(o);
  assert.equal(r.ok, false, `expected rejection: ${JSON.stringify(o, (_k, x) => (typeof x === "bigint" ? `${x}n` : x))}`);
  return `${r.path}:${r.reason}`;
};
const accepted = (o) => {
  const r = check(o);
  assert.equal(r.ok, true, r.message);
  return r.fields;
};

// ── 向量 ─────────────────────────────────────────────────────────────────────

test("向量檔沒有過期：與產生器的輸出完全相同（金鑰是公開測試值）", async () => {
  assert.deepEqual(JSON.parse(JSON.stringify(await buildVectors())), FIXTURE);
  assert.equal(FIXTURE.testKey.privateKey, "0x" + "01".repeat(32));
  assert.equal(wallet.address, FIXTURE.testKey.address);
});

test("每個向量：digest 與獨立手算相同；typeHash 正確；簽名可還原出測試金鑰；SDK 與後端各自重算得到同一個 digest", () => {
  for (const [name, v] of Object.entries(FIXTURE.vectors)) {
    const m = manualDigest(v.domain, v.types.ProviderProfile, v.message);
    assert.equal(m.digest, v.digest, `${name} digest`);
    assert.equal(m.typeString, v.typeString, `${name} type string`);
    assert.equal(
      v.typeString,
      "ProviderProfile(address provider,string name,string description,uint256 refPrice,string priceNote,string website,uint256 version,uint256 issuedAt)"
    );
    assert.equal(ethers.id(v.typeString), v.typeHash, `${name} typehash`);
    assert.deepEqual(v.types, pp.PROVIDER_PROFILE_TYPES);
    assert.deepEqual(v.domain, t.domain(v.domain.chainId, v.domain.verifyingContract));
    assert.equal(pp.providerProfileDigest(v.domain, v.message), v.digest, `${name} SDK digest`);
    // 後端以 domain A（eip712.domain）組出同一個 domain
    assert.equal(pp.providerProfileDigest(eip712.domain(v.domain.chainId, v.domain.verifyingContract), v.message), v.digest);
    assert.equal(ethers.recoverAddress(v.digest, v.signature), wallet.address);
    assert.equal(ethers.verifyTypedData(v.domain, v.types, v.message, v.signature), wallet.address);
    assert.equal(pp.verifyProviderProfile(v.domain, v.message, v.signature), true, `${name} verify`);
    assert.equal(pp.recoverProviderProfileSigner(v.domain, v.message, v.signature), wallet.address);
  }
});

test("向量的訊息通過欄位驗證，且 buildProviderProfileTypedData 與向量一致", () => {
  for (const v of Object.values(FIXTURE.vectors)) {
    assert.equal(pp.validateProviderProfile(v.message).ok, true);
    const td = pp.buildProviderProfileTypedData(v.domain, v.message);
    assert.deepEqual(td.domain, v.domain);
    assert.deepEqual(td.types, v.types);
    assert.equal(td.primaryType, "ProviderProfile");
    assert.deepEqual(td.message, v.message);
  }
});

test("向量涵蓋中文、非 BMP 字元與空的選填欄位", () => {
  assert.match(ZH.message.name, /[一-鿿]/);
  assert.ok(/\p{Extended_Pictographic}/u.test(ZH.message.description) && ZH.message.description.includes("\n"));
  assert.equal(EMPTY.message.priceNote, "");
  assert.equal(EMPTY.message.website, "");
  assert.notEqual(ZH.digest, EMPTY.digest);
});

test("簽名驗證：改任何一個欄位、換 domain、換型別都不成立；64 bytes 展開形式也成立", () => {
  const v = ZH;
  for (const [k, val] of Object.entries({ name: "晨星 AI 翻譯2", description: "x", refPrice: "2501", priceNote: "", website: "", version: "2", issuedAt: "1780000001" })) {
    assert.equal(pp.verifyProviderProfile(v.domain, { ...v.message, [k]: val }, v.signature), false, `${k} 被改動`);
  }
  const otherVault = ethers.getAddress("0x" + "0".repeat(38) + "ff");
  assert.equal(pp.verifyProviderProfile({ ...v.domain, verifyingContract: otherVault }, v.message, v.signature), false);
  assert.equal(pp.verifyProviderProfile({ ...v.domain, chainId: 1 }, v.message, v.signature), false);
  // 別人簽的
  const other = new ethers.Wallet("0x" + "02".repeat(32));
  const td = pp.buildProviderProfileTypedData(v.domain, v.message);
  return other.signTypedData(td.domain, td.types, td.message).then((sig) => {
    assert.equal(pp.verifyProviderProfile(v.domain, v.message, sig), false);
    // 簽名格式錯誤不拋錯，回 false
    assert.equal(pp.verifyProviderProfile(v.domain, v.message, "0x1234"), false);
    assert.equal(pp.verifyProviderProfile(v.domain, v.message, undefined), false);
    // EIP-2098（64 bytes）
    const compact = ethers.Signature.from(v.signature).compactSerialized;
    assert.equal((compact.length - 2) / 2, 64);
    assert.equal(pp.verifyProviderProfile(v.domain, v.message, compact), true);
  });
});

test("LockAuthorization 等其他型別的簽名不能冒用（型別名稱不同）", async () => {
  // 同一 domain、同一把金鑰簽的 SessionKey 不會被當成 ProviderProfile
  const sig = await wallet.signTypedData(ZH.domain, t.SESSION_KEY_TYPES, { macaroonId: ethers.id("x"), sessionKey: wallet.address, expiresAt: "1" });
  assert.equal(pp.verifyProviderProfile(ZH.domain, ZH.message, sig), false);
});

test("欄位不合規時 digest 與 typed data 拋錯（不簽未通過驗證的內容）", () => {
  assert.throws(() => pp.providerProfileDigest(DOMAIN, { ...ZH.message, name: " 前後空白 " }), pp.ProviderProfileError);
  assert.throws(() => pp.buildProviderProfileTypedData(DOMAIN, { ...ZH.message, refPrice: "0" }), /refPrice/);
  assert.equal(pp.verifyProviderProfile(DOMAIN, { ...ZH.message, name: "" }, ZH.signature), false);
});

// ── 欄位規則 ─────────────────────────────────────────────────────────────────

test("通過的資料：欄位原樣保留（不改寫），省略的選填欄位補空字串，version、issuedAt 轉成 number", () => {
  const f = accepted({ name: "晨星 AI", description: "第一行\n第二行", priceNote: "a\nb", website: "https://example.com/a?b=c", version: "3", issuedAt: "1780000000" });
  assert.equal(f.name, "晨星 AI");
  assert.equal(f.description, "第一行\n第二行");
  assert.equal(f.priceNote, "a\nb");
  assert.equal(f.website, "https://example.com/a?b=c");
  assert.equal(f.version, 3);
  assert.equal(f.issuedAt, 1780000000);
  const { priceNote: _p, website: _w, ...noOptional } = base();
  const r = pp.validateProviderProfile(noOptional);
  assert.equal(r.ok, true);
  assert.equal(r.fields.priceNote, "");
  assert.equal(r.fields.website, "");
  // 小寫位址轉 EIP-55
  assert.equal(accepted({ provider: wallet.address.toLowerCase() }).provider, wallet.address);
});

test("provider：格式、校驗和、零位址", () => {
  assert.equal(reason({ provider: "0x123" }), "provider:invalid_address");
  assert.equal(reason({ provider: 5 }), "provider:invalid_address");
  // 混合大小寫但校驗和錯誤
  const wrong = wallet.address.replace(/[a-f]/i, (c) => (c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase()));
  assert.equal(reason({ provider: wrong }), "provider:invalid_address");
  assert.equal(reason({ provider: ethers.ZeroAddress }), "provider:zero_address");
});

test("name：必填、1～60 個 code point、不接受換行與前後空白", () => {
  assert.equal(reason({ name: "" }), "name:empty");
  assert.equal(reason({ name: "   " }), "name:empty");
  assert.equal(reason({ name: undefined }), "name:missing_field");
  assert.equal(reason({ name: 5 }), "name:invalid_type");
  assert.equal(reason({ name: null }), "name:invalid_type");
  accepted({ name: "a" });
  accepted({ name: "x".repeat(60) });
  assert.equal(reason({ name: "x".repeat(61) }), "name:too_long");
  // 以 code point 計：60 個 emoji（每個 2 個 UTF-16 單位）合格，61 個不合格
  accepted({ name: "\u{1F600}".repeat(60) });
  assert.equal(reason({ name: "\u{1F600}".repeat(61) }), "name:too_long");
  accepted({ name: "中".repeat(60) });
  assert.equal(reason({ name: "中".repeat(61) }), "name:too_long");
  assert.equal(reason({ name: "a\nb" }), "name:control_character");
  assert.equal(reason({ name: " a" }), "name:not_trimmed");
  assert.equal(reason({ name: "a " }), "name:not_trimmed");
  assert.equal(reason({ name: "a " }), "name:not_trimmed"); // 不斷行空白
  accepted({ name: "a b" }); // 中間的空白可以
});

test("description：必填、1～500、可含換行、其他控制字元一律拒絕", () => {
  assert.equal(reason({ description: "" }), "description:empty");
  assert.equal(reason({ description: undefined }), "description:missing_field");
  accepted({ description: "x".repeat(500) });
  assert.equal(reason({ description: "x".repeat(501) }), "description:too_long");
  accepted({ description: "x".repeat(250) + "\n" + "y".repeat(249) });
  assert.equal(reason({ description: "x".repeat(250) + "\n" + "y".repeat(250) }), "description:too_long"); // 換行也算 1 個字元：251 + 250 = 501
  for (const c of ["\r", "\t", "\u0000", "\u001B", "\u007F", "\u0085", "\u009F", "\u000B", "\u000C"]) {
    assert.equal(reason({ description: `a${c}b` }), "description:control_character", JSON.stringify(c));
  }
  assert.equal(reason({ description: "a\r\nb" }), "description:control_character"); // CRLF 不接受，只接受 LF
  assert.equal(reason({ description: "abc\n" }), "description:not_trimmed");
  assert.equal(reason({ description: "\nabc" }), "description:not_trimmed");
});

test("不成對的代理碼位無法編成 UTF-8：拒絕", () => {
  assert.equal(reason({ name: "a\uD800b" }), "name:invalid_encoding");
  assert.equal(reason({ description: "\uDC00" }), "description:invalid_encoding");
});

test("priceNote：選填、0～200、可含換行", () => {
  accepted({ priceNote: "" });
  accepted({ priceNote: "x".repeat(200) });
  assert.equal(reason({ priceNote: "x".repeat(201) }), "priceNote:too_long");
  accepted({ priceNote: "a\nb" });
  assert.equal(reason({ priceNote: "a\tb" }), "priceNote:control_character");
  assert.equal(reason({ priceNote: " " }), "priceNote:not_trimmed");
  assert.equal(reason({ priceNote: null }), "priceNote:invalid_type");
});

test("website：空字串或 https://、可解析、≤ 200、不含帳密與空白", () => {
  accepted({ website: "" });
  accepted({ website: "https://example.com" });
  accepted({ website: "https://example.com:8443/path?q=1#frag" });
  accepted({ website: "https://" + "a".repeat(100) + ".com" });
  accepted({ website: "https://example.com/" + "a".repeat(200 - "https://example.com/".length) }); // 剛好 200
  assert.equal(reason({ website: "https://example.com/" + "a".repeat(200 - "https://example.com/".length + 1) }), "website:too_long");
  assert.equal(reason({ website: "http://example.com" }), "website:not_https");
  assert.equal(reason({ website: "ftp://example.com" }), "website:not_https");
  assert.equal(reason({ website: "javascript:alert(1)" }), "website:not_https");
  assert.equal(reason({ website: "HTTPS://example.com" }), "website:not_https"); // 只接受小寫的 https://
  assert.equal(reason({ website: "https://" }), "website:invalid_url");
  assert.equal(reason({ website: "https://exa mple.com" }), "website:invalid_url");
  assert.equal(reason({ website: "https://example.com/a b" }), "website:invalid_url");
  assert.equal(reason({ website: "https://user:pw@example.com" }), "website:invalid_url");
  assert.equal(reason({ website: "https://user@example.com" }), "website:invalid_url");
  assert.equal(reason({ website: "https://example.com/\n" }), "website:control_character");
  assert.equal(reason({ website: 5 }), "website:invalid_type");
});

test("refPrice：正的十進位整數字串，≤ 1,000,000 USDC", () => {
  accepted({ refPrice: "1" });
  accepted({ refPrice: "1000000000000" });
  assert.equal(reason({ refPrice: "1000000000001" }), "refPrice:ref_price_too_large");
  assert.equal(reason({ refPrice: "99999999999999999999999999" }), "refPrice:ref_price_too_large");
  for (const bad of ["0", "-1", "01", "1.5", "1e3", "0x10", " 1", "1 ", "", "abc"]) assert.equal(reason({ refPrice: bad }), "refPrice:invalid_amount", JSON.stringify(bad));
  assert.equal(reason({ refPrice: 1000 }), "refPrice:invalid_amount"); // number 不接受
  assert.equal(reason({ refPrice: 1000n }), "refPrice:invalid_amount");
  assert.equal(reason({ refPrice: undefined }), "refPrice:missing_field");
});

test("version 與 issuedAt：正整數（number 須為安全整數，或不含前導 0 的字串）", () => {
  accepted({ version: 1 });
  accepted({ version: "12" });
  for (const bad of [0, -1, 1.5, "0", "01", "x", "", null, NaN, Infinity, 2 ** 53, "9".repeat(17)]) {
    assert.equal(reason({ version: bad }), "version:invalid_version", String(bad));
  }
  assert.equal(reason({ issuedAt: 0 }), "issuedAt:invalid_issued_at");
  assert.equal(reason({ issuedAt: -5 }), "issuedAt:invalid_issued_at");
  assert.equal(reason({ version: undefined }), "version:missing_field");
  assert.equal(reason({ issuedAt: undefined }), "issuedAt:missing_field");
});

test("未知欄位與非物件一律拒絕", () => {
  assert.equal(reason({ extra: 1 }), "extra:unknown_field");
  assert.equal(reason({ signature: "0x" }), "signature:unknown_field"); // 簽名在文件之外
  for (const x of [null, undefined, [], "x", 5]) assert.equal(pp.validateProviderProfile(x).ok, false);
  // 過長的欄位名稱不原樣回傳
  const long = pp.validateProviderProfile({ ...base(), ["k".repeat(500)]: 1 });
  assert.ok(long.path.length <= 70);
});

test("驗證函式不修改輸入物件", () => {
  const input = base();
  const copy = JSON.parse(JSON.stringify(input));
  pp.validateProviderProfile(input);
  assert.deepEqual(input, copy);
});

// ── Gateway 的 q 參數 ────────────────────────────────────────────────────────

test("GET /providers 的 q：空白視為沒有；修剪；限 60 個字元；拒絕陣列與控制字元", () => {
  assert.equal(service.parseQuery(undefined), null);
  assert.equal(service.parseQuery(""), null);
  assert.equal(service.parseQuery("   "), null);
  assert.equal(service.parseQuery("  Acme "), "Acme");
  assert.equal(service.parseQuery("中文"), "中文");
  assert.equal(service.parseQuery("x".repeat(60)), "x".repeat(60));
  assert.throws(() => service.parseQuery("x".repeat(61)), (e) => e.key === "BAD_REQUEST");
  assert.throws(() => service.parseQuery("\u{1F600}".repeat(61)), (e) => e.key === "BAD_REQUEST");
  assert.throws(() => service.parseQuery(["a", "b"]), (e) => e.key === "BAD_REQUEST");
  assert.throws(() => service.parseQuery({ a: 1 }), (e) => e.key === "BAD_REQUEST");
  assert.throws(() => service.parseQuery("a\u0000b"), (e) => e.key === "BAD_REQUEST");
});
