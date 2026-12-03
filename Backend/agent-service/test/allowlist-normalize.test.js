// test/allowlist-normalize.test.js
// 收款對象白名單的輸入正規化（純函式，離線）。

"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { ethers } = require("ethers");

const { AllowlistInputError, normalizeAddress, normalizeUrlHost, normalizeLabel, normalizeEntry, MAX_LABEL_LENGTH } = require("../src/allowlist");

const rejects = (fn, ...args) => assert.throws(() => fn(...args), AllowlistInputError);

// 固定的測試位址（EIP-55 範例）
const CHECKSUM = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
const LOWER = CHECKSUM.toLowerCase();

test("address：全小寫、全大寫、正確校驗和都接受，一律存成 EIP-55 校驗和", () => {
  assert.equal(normalizeAddress(LOWER), CHECKSUM);
  assert.equal(normalizeAddress(`0x${LOWER.slice(2).toUpperCase()}`), CHECKSUM);
  assert.equal(normalizeAddress(CHECKSUM), CHECKSUM);
  const w = ethers.Wallet.createRandom().address;
  assert.equal(normalizeAddress(w.toLowerCase()), w);
});

test("address：校驗和錯誤、長度不對、缺 0x、非十六進位、非字串、前後空白都拒絕", () => {
  // 把校驗和位址的某個字母大小寫翻轉，變成大小寫混用但校驗和錯誤
  const flipped = CHECKSUM.replace(/[a-fA-F]/, (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()));
  assert.notEqual(flipped, CHECKSUM);
  rejects(normalizeAddress, flipped);
  rejects(normalizeAddress, CHECKSUM.slice(0, -1));
  rejects(normalizeAddress, `${CHECKSUM}0`);
  rejects(normalizeAddress, CHECKSUM.slice(2));
  rejects(normalizeAddress, `0x${"g".repeat(40)}`);
  rejects(normalizeAddress, ` ${CHECKSUM}`);
  rejects(normalizeAddress, "");
  rejects(normalizeAddress, null);
  rejects(normalizeAddress, 42);
});

test("url：沒有 scheme 補 https，只留主機（與非預設埠），主機轉小寫", () => {
  assert.equal(normalizeUrlHost("api.example.com"), "api.example.com");
  assert.equal(normalizeUrlHost("API.Example.COM"), "api.example.com");
  assert.equal(normalizeUrlHost("api.example.com:8443"), "api.example.com:8443");
  assert.equal(normalizeUrlHost("https://api.example.com/v1/x?y=1"), "api.example.com");
  assert.equal(normalizeUrlHost("https://API.example.com:8443/v1#frag"), "api.example.com:8443");
  assert.equal(normalizeUrlHost("http://api.example.com/v1"), "api.example.com");
  assert.equal(normalizeUrlHost("HTTPS://api.example.com"), "api.example.com");
  assert.equal(normalizeUrlHost("localhost:3000"), "localhost:3000");
  assert.equal(normalizeUrlHost("[::1]:8080"), "[::1]:8080");
});

test("url：預設埠去掉（https 的 443、http 的 80），另一個協定的預設埠要保留", () => {
  assert.equal(normalizeUrlHost("https://api.example.com:443/x"), "api.example.com");
  assert.equal(normalizeUrlHost("api.example.com:443"), "api.example.com");
  assert.equal(normalizeUrlHost("http://api.example.com:80/x"), "api.example.com");
  assert.equal(normalizeUrlHost("http://api.example.com:443"), "api.example.com:443");
  assert.equal(normalizeUrlHost("https://api.example.com:80"), "api.example.com:80");
});

test("url：IDN 轉 punycode；結尾的點保留", () => {
  assert.equal(normalizeUrlHost("https://例え.jp/path"), "xn--r8jz45g.jp");
  assert.equal(normalizeUrlHost("BÜCHER.example"), "xn--bcher-kva.example");
  assert.equal(normalizeUrlHost("api.example.com."), "api.example.com.");
});

test("url：帳密、非 http(s)、空白與控制字元、空值、缺主機、過長都拒絕", () => {
  rejects(normalizeUrlHost, "https://user:pw@api.example.com");
  rejects(normalizeUrlHost, "https://user@api.example.com");
  rejects(normalizeUrlHost, "https://@api.example.com");
  rejects(normalizeUrlHost, "user:pw@api.example.com");
  rejects(normalizeUrlHost, "https://api.example.com@evil.example.com");
  rejects(normalizeUrlHost, "ftp://api.example.com");
  rejects(normalizeUrlHost, "file:///etc/passwd");
  rejects(normalizeUrlHost, "javascript:alert(1)");
  rejects(normalizeUrlHost, " api.example.com");
  rejects(normalizeUrlHost, "api.example.com ");
  rejects(normalizeUrlHost, "api .example.com");
  rejects(normalizeUrlHost, "api.example.com\n");
  rejects(normalizeUrlHost, "api.example.com\u0000");
  rejects(normalizeUrlHost, "api.example.com\u0085");
  rejects(normalizeUrlHost, "");
  rejects(normalizeUrlHost, "https://");
  rejects(normalizeUrlHost, "https:///path");
  rejects(normalizeUrlHost, "api.example.com:99999");
  rejects(normalizeUrlHost, `https://api.example.com/${"a".repeat(2048)}`);
  rejects(normalizeUrlHost, null);
  rejects(normalizeUrlHost, 42);
  // 剛好 2048 字元可以
  assert.equal(normalizeUrlHost(`https://api.example.com/${"a".repeat(2048 - "https://api.example.com/".length)}`), "api.example.com");
});

test("label：缺少視為空字串；去頭尾空白與控制字元；最多 32 個字元，超過拒絕而不是截斷", () => {
  assert.equal(normalizeLabel(undefined), "");
  assert.equal(normalizeLabel(null), "");
  assert.equal(normalizeLabel(""), "");
  assert.equal(normalizeLabel("  我的供應商  "), "我的供應商");
  assert.equal(normalizeLabel("a\u0000b\u0007c\u007fd\u009fe"), "abcde");
  assert.equal(normalizeLabel("\n\tx\r\n"), "x");
  assert.equal(normalizeLabel("a".repeat(MAX_LABEL_LENGTH)), "a".repeat(MAX_LABEL_LENGTH));
  rejects(normalizeLabel, "a".repeat(MAX_LABEL_LENGTH + 1));
  // 以字元（code point）計，不是 UTF-16 單位：32 個表情符號可以，33 個不行
  assert.equal(Array.from(normalizeLabel("\u{1F600}".repeat(32))).length, 32);
  rejects(normalizeLabel, "\u{1F600}".repeat(33));
  // 清理後才算長度：控制字元不佔額度
  assert.equal(normalizeLabel(`${"a".repeat(32)}\u0000\u0000`), "a".repeat(32));
  rejects(normalizeLabel, 42);
  rejects(normalizeLabel, {});
});

test("normalizeEntry：kind 只能是 address 或 url；body 必須是物件", () => {
  assert.deepEqual(normalizeEntry({ kind: "address", value: LOWER, label: " 店家 " }), { kind: "address", value: CHECKSUM, label: "店家" });
  assert.deepEqual(normalizeEntry({ kind: "url", value: "https://API.example.com:443/x" }), { kind: "url", value: "api.example.com", label: "" });
  rejects(normalizeEntry, { kind: "host", value: "api.example.com" });
  rejects(normalizeEntry, { value: "api.example.com" });
  rejects(normalizeEntry, { kind: "url" });
  rejects(normalizeEntry, { kind: "address", value: "api.example.com" });
  rejects(normalizeEntry, { kind: "url", value: LOWER.slice(0, 10), label: "x".repeat(40) });
  rejects(normalizeEntry, null);
  rejects(normalizeEntry, "string");
  rejects(normalizeEntry, []);
});
