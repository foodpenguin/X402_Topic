// test/unit/gasless-signature.test.js
// Gasless 入金與跨鏈燒毀的簽名格式（規格 v3 §4）：與其他入口相同，接受 65-byte 或 64-byte（EIP-2098），
// 一律正規化為 65-byte、low-s、v ∈ {27, 28} 後才拆成 Router 需要的 (v, r, s)。
// 先前 src/gasless/service.js 只接受 130 個 hex 字元，64-byte 簽名在這兩個端點被拒。單元測試：不需要資料庫、Redis 或鏈。

"use strict";

process.env.X402_ENV_FILE = "none"; // 單元測試不依賴本機 .env
process.env.DATABASE_URL = process.env.DATABASE_URL || "postgresql://unused/unit";
process.env.REDIS_URL = process.env.REDIS_URL || "redis://unused";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { ethers } = require("ethers");
const { _test } = require("../../src/gasless/service");

const N = BigInt("0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141"); // secp256k1 的階
const wallet = ethers.Wallet.createRandom();
const digest = ethers.id("gasless signature length");
const sig = wallet.signingKey.sign(digest);

const rejects = (v) =>
  assert.throws(
    () => _test.signature(v),
    (e) => e.name === "ApiError" && e.key === "INVALID_SIGNATURE"
  );

test("Gasless：64-byte（EIP-2098）簽名展開成與 65-byte 相同的標準形式，且可還原出簽署者", () => {
  const full = sig.serialized;
  const compact = sig.compactSerialized;
  assert.equal((compact.length - 2) / 2, 64);
  const a = _test.signature(full);
  const b = _test.signature(compact);
  assert.equal(a, full.toLowerCase());
  assert.equal(b, a);
  const parsed = ethers.Signature.from(b);
  assert.ok(parsed.v === 27 || parsed.v === 28);
  assert.equal(ethers.recoverAddress(digest, b), wallet.address);
});

test("Gasless：其他長度、high-s、非字串與非 hex 都回 INVALID_SIGNATURE", () => {
  rejects(undefined);
  rejects(123);
  rejects("0x" + "zz".repeat(65));
  rejects(sig.serialized.slice(0, -1)); // 奇數個 hex 字元
  rejects("0x" + "11".repeat(63));
  rejects("0x" + "11".repeat(66));
  // 同一份簽名的 high-s 形式（s' = n − s，v 翻轉）：鏈上 OpenZeppelin ECDSA 會拒絕，入口也必須拒絕
  const highS = ethers.concat([sig.r, ethers.toBeHex(N - BigInt(sig.s), 32), ethers.toBeHex(sig.v === 27 ? 28 : 27, 1)]);
  rejects(highS);
});
