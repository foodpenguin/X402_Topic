// test/unit/mandate-vector.test.js
// 支出委託（AGENT_MANDATE_PLAN_2026-12 第 3 節）的跨語言 EIP-712 向量：SpendingMandate、DelegateAcceptance、RevokeMandate。
//
// 期望值與 foundry 的 Solidity 向量測試使用同一組輸入（沿用 eip712-vector.test.js 的 domain A：
// verifyingContract = 0x…a1、chainId = 11155111），兩邊各自斷言；常數是寫死的，不是由被測程式碼算出來的。
// 另外以不經過 ethers TypedDataEncoder 的手算（keccak 與 abi 編碼）確認這些常數，避免整份測試自己驗證自己。
// 單元測試：不需要資料庫、Redis 或鏈。

"use strict";

process.env.X402_ENV_FILE = "none";
process.env.DATABASE_URL = process.env.DATABASE_URL || "postgresql://unused/unit";
process.env.REDIS_URL = process.env.REDIS_URL || "redis://unused";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { ethers } = require("ethers");
const eip712 = require("../../src/core/eip712");
const t = require("../../sdk/common/types");

const VAULT = ethers.getAddress("0x" + "0".repeat(38) + "a1");
const OWNER = ethers.getAddress("0x" + "0".repeat(38) + "b2");
const DELEGATE = ethers.getAddress("0x" + "0".repeat(38) + "e5");
const CHAIN_ID = 11155111;
const opts = { chainId: CHAIN_ID, vault: VAULT };
const DOMAIN = t.domain(CHAIN_ID, VAULT);

const EXPECTED = {
  domainSeparator: "0x2a310cfb64a3c810d74159eaab748f178a5c174b2b7db3675d18f29958d4c369", // 與 eip712-vector.test.js 相同
  salt: "0xa9ba83fb7517071d908adf06eb8e8ed5db108a0978fd582b71b7cb30bbc64053", // keccak256("mandate-salt-1")
  spendingMandateTypeString:
    "SpendingMandate(address owner,address delegate,uint256 maxPerLock,uint256 totalCap,uint64 validAfter,uint64 expiresAt,uint64 registerBy,bytes32 salt)",
  delegateAcceptanceTypeString: "DelegateAcceptance(bytes32 mandateHash)",
  revokeMandateTypeString:
    "RevokeMandate(SpendingMandate mandate)SpendingMandate(address owner,address delegate,uint256 maxPerLock,uint256 totalCap,uint64 validAfter,uint64 expiresAt,uint64 registerBy,bytes32 salt)",
  spendingMandateTypehash: "0x362a81a0b23bf7a099f90239e842f4fe128ba2805542a0b991498281e75d7568",
  delegateAcceptanceTypehash: "0x0663b7318269845251195340536fe670f72bc0b1b2dc83aafe34b1c58f9b3833",
  revokeMandateTypehash: "0xff984f64aa1d6fab8d95390fc7336582d2c62af1b42d2836e312ca11038bbb29",
  mandateHash: "0x6815f1eb2ebd49dbdf457a0868dedddb1feb3e946d3ba551ddb395930c8beac1",
  delegateAcceptanceDigest: "0x8bcbdda98dd5e2fb88b0509dfdb8d4ee86c9e7f9a27d7cf984097c59d5ec51b5",
  revokeMandateDigest: "0x782d89b0f83e69f4ac99d60ed982eb108725b76a00067554c75760133bf1d930",
};

const mandate = {
  owner: OWNER,
  delegate: DELEGATE,
  maxPerLock: 5000000n,
  totalCap: 50000000n,
  validAfter: 1700000000n,
  expiresAt: 1700604800n,
  registerBy: 1700003600n,
  salt: ethers.keccak256(ethers.toUtf8Bytes("mandate-salt-1")),
};

const coder = ethers.AbiCoder.defaultAbiCoder();
const DOMAIN_TYPE = "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)";

/** 不經 TypedDataEncoder 的手算：所有欄位都是靜態型別，struct 雜湊 = keccak(abi.encode(typehash, 各欄位)) */
function manual() {
  const domainSeparator = ethers.keccak256(
    coder.encode(["bytes32", "bytes32", "bytes32", "uint256", "address"], [ethers.id(DOMAIN_TYPE), ethers.id("X402"), ethers.id("1"), CHAIN_ID, VAULT])
  );
  const digest = (structHash) => ethers.keccak256(ethers.concat(["0x1901", domainSeparator, structHash]));
  const mandateStruct = ethers.keccak256(
    coder.encode(
      ["bytes32", "address", "address", "uint256", "uint256", "uint64", "uint64", "uint64", "bytes32"],
      [
        ethers.id(EXPECTED.spendingMandateTypeString),
        mandate.owner,
        mandate.delegate,
        mandate.maxPerLock,
        mandate.totalCap,
        mandate.validAfter,
        mandate.expiresAt,
        mandate.registerBy,
        mandate.salt,
      ]
    )
  );
  const mHash = digest(mandateStruct);
  const acceptance = digest(ethers.keccak256(coder.encode(["bytes32", "bytes32"], [ethers.id(EXPECTED.delegateAcceptanceTypeString), mHash])));
  // 巢狀 struct：RevokeMandate 的 struct 雜湊把內層 SpendingMandate 的 struct 雜湊當成欄位值
  const revoke = digest(ethers.keccak256(coder.encode(["bytes32", "bytes32"], [ethers.id(EXPECTED.revokeMandateTypeString), mandateStruct])));
  return { domainSeparator, mHash, acceptance, revoke };
}

test("固定輸入的 salt 與 domain separator", () => {
  assert.equal(mandate.salt, EXPECTED.salt);
  assert.equal(ethers.TypedDataEncoder.hashDomain(DOMAIN), EXPECTED.domainSeparator);
  assert.equal(DOMAIN.name, "X402");
});

test("型別字串與 typehash 固定（欄位順序與 X402Types.sol 相同；巢狀型別附在後面）", () => {
  const enc = (types, primary) => ethers.TypedDataEncoder.from(types).encodeType(primary);
  assert.equal(enc(t.SPENDING_MANDATE_TYPES, "SpendingMandate"), EXPECTED.spendingMandateTypeString);
  assert.equal(enc(t.DELEGATE_ACCEPTANCE_TYPES, "DelegateAcceptance"), EXPECTED.delegateAcceptanceTypeString);
  assert.equal(enc(t.REVOKE_MANDATE_TYPES, "RevokeMandate"), EXPECTED.revokeMandateTypeString);
  assert.equal(ethers.id(EXPECTED.spendingMandateTypeString), EXPECTED.spendingMandateTypehash);
  assert.equal(ethers.id(EXPECTED.delegateAcceptanceTypeString), EXPECTED.delegateAcceptanceTypehash);
  assert.equal(ethers.id(EXPECTED.revokeMandateTypeString), EXPECTED.revokeMandateTypehash);
});

test("mandateHash、DelegateAcceptance、RevokeMandate 的 digest 與 Solidity 常數相同", () => {
  assert.equal(t.mandateHash(DOMAIN, mandate), EXPECTED.mandateHash);
  assert.equal(t.delegateAcceptanceDigest(DOMAIN, EXPECTED.mandateHash), EXPECTED.delegateAcceptanceDigest);
  assert.equal(t.revokeMandateDigest(DOMAIN, mandate), EXPECTED.revokeMandateDigest);
  // src/core/eip712.js 的薄包裝得到相同結果
  assert.equal(eip712.mandateHash(mandate, opts), EXPECTED.mandateHash);
  assert.equal(eip712.delegateAcceptanceDigest(EXPECTED.mandateHash, opts), EXPECTED.delegateAcceptanceDigest);
  assert.equal(eip712.revokeMandateDigest(mandate, opts), EXPECTED.revokeMandateDigest);
});

test("手算（不經 TypedDataEncoder）與寫死的常數相同", () => {
  const m = manual();
  assert.equal(m.domainSeparator, EXPECTED.domainSeparator);
  assert.equal(m.mHash, EXPECTED.mandateHash);
  assert.equal(m.acceptance, EXPECTED.delegateAcceptanceDigest);
  assert.equal(m.revoke, EXPECTED.revokeMandateDigest);
});

test("digest 綁定 verifyingContract 與 chainId；三個型別的 digest 彼此不同", () => {
  const other = ethers.getAddress("0x" + "0".repeat(38) + "ff");
  assert.notEqual(t.mandateHash(t.domain(CHAIN_ID, other), mandate), EXPECTED.mandateHash);
  assert.notEqual(t.mandateHash(t.domain(1, VAULT), mandate), EXPECTED.mandateHash);
  assert.equal(new Set([EXPECTED.mandateHash, EXPECTED.delegateAcceptanceDigest, EXPECTED.revokeMandateDigest]).size, 3);
  // 任何欄位改動都會改變委託編號
  for (const [k, v] of Object.entries({ maxPerLock: 5000001n, totalCap: 50000001n, validAfter: 1700000001n, expiresAt: 1700604801n, registerBy: 1700003601n, delegate: OWNER, owner: DELEGATE })) {
    assert.notEqual(t.mandateHash(DOMAIN, { ...mandate, [k]: v }), EXPECTED.mandateHash, k);
  }
});

test("輸入格式：字串數字、小寫位址與大小寫不同的 salt 得到相同雜湊", () => {
  const loose = {
    owner: OWNER.toLowerCase(),
    delegate: DELEGATE.toLowerCase(),
    maxPerLock: "5000000",
    totalCap: "50000000",
    validAfter: 1700000000,
    expiresAt: "1700604800",
    registerBy: 1700003600n,
    salt: EXPECTED.salt.toUpperCase().replace("0X", "0x"),
  };
  assert.equal(t.mandateHash(DOMAIN, loose), EXPECTED.mandateHash);
  assert.throws(() => t.mandateHash(DOMAIN, { ...mandate, salt: "0x1234" }));
});

test("typed data builder：可簽名，recover 回簽署者；內容與 digest 一致", async () => {
  const owner = ethers.Wallet.createRandom();
  const delegate = ethers.Wallet.createRandom();
  const m = { ...mandate, owner: owner.address, delegate: delegate.address };
  const h = t.mandateHash(DOMAIN, m);

  const smTd = eip712.buildSpendingMandateTypedData(m, opts);
  assert.equal(smTd.primaryType, "SpendingMandate");
  assert.equal(smTd.message.maxPerLock, "5000000"); // 數字是十進位字串
  const smSig = await owner.signTypedData(smTd.domain, smTd.types, smTd.message);
  assert.equal(eip712.recoverMandateOwnerSigner(m, smSig, opts), owner.address);
  assert.equal(ethers.TypedDataEncoder.hash(smTd.domain, smTd.types, smTd.message), h);

  const daTd = eip712.buildDelegateAcceptanceTypedData(h, opts);
  assert.equal(daTd.primaryType, "DelegateAcceptance");
  const daSig = await delegate.signTypedData(daTd.domain, daTd.types, daTd.message);
  assert.equal(eip712.recoverDelegateAcceptanceSigner(h, daSig, opts), delegate.address);

  const rvTd = eip712.buildRevokeMandateTypedData(m, opts);
  assert.equal(rvTd.primaryType, "RevokeMandate");
  assert.deepEqual(Object.keys(rvTd.types), ["RevokeMandate", "SpendingMandate"]);
  const rvSig = await owner.signTypedData(rvTd.domain, rvTd.types, rvTd.message);
  assert.equal(eip712.recoverRevokeMandateSigner(m, rvSig, opts), owner.address);
  assert.equal(ethers.TypedDataEncoder.hash(rvTd.domain, rvTd.types, rvTd.message), t.revokeMandateDigest(DOMAIN, m));

  // 簽名不能跨型別冒用：撤銷簽名不是登記簽名，反之亦然
  assert.notEqual(eip712.recoverMandateOwnerSigner(m, rvSig, opts), owner.address);
  assert.notEqual(eip712.recoverRevokeMandateSigner(m, smSig, opts), owner.address);
  // 竄改欄位後還原出別人
  assert.notEqual(eip712.recoverMandateOwnerSigner({ ...m, totalCap: 1n }, smSig, opts), owner.address);
});

test("validateMandateFields：每條規則與檢查順序", () => {
  const code = (patch) => {
    const r = t.validateMandateFields({ ...mandate, ...patch });
    return r.ok ? "ok" : r.code;
  };
  const MAX96 = (1n << 96n) - 1n;
  assert.equal(code({}), "ok");
  assert.equal(code({ owner: ethers.ZeroAddress }), "owner_zero");
  assert.equal(code({ delegate: ethers.ZeroAddress }), "delegate_zero");
  assert.equal(code({ delegate: OWNER }), "delegate_is_owner");
  assert.equal(code({ delegate: OWNER.toLowerCase() }), "delegate_is_owner");
  assert.equal(code({ maxPerLock: 0n }), "max_per_lock_zero");
  assert.equal(code({ totalCap: 0n }), "total_cap_zero");
  assert.equal(code({ totalCap: MAX96 + 1n }), "total_cap_too_large");
  assert.equal(code({ maxPerLock: MAX96 + 1n, totalCap: MAX96 + 2n }), "max_per_lock_too_large");
  assert.equal(code({ maxPerLock: MAX96, totalCap: MAX96 }), "ok"); // 邊界值：uint96 最大值
  assert.equal(code({ maxPerLock: 50000001n }), "max_per_lock_above_total_cap");
  assert.equal(code({ maxPerLock: 50000000n }), "ok"); // maxPerLock == totalCap
  assert.equal(code({ validAfter: mandate.expiresAt }), "valid_window_empty");
  assert.equal(code({ validAfter: mandate.expiresAt + 1n }), "valid_window_empty");
  assert.equal(code({ validAfter: 0n }), "ok"); // validAfter 不限制過去
  // 格式錯誤
  assert.equal(code({ owner: "0x1234" }), "malformed");
  assert.equal(code({ salt: "0x12" }), "malformed");
  assert.equal(code({ totalCap: -1n }), "malformed");
  assert.equal(code({ totalCap: "0x10" }), "malformed");
  assert.equal(code({ totalCap: "1.5" }), "malformed");
  assert.equal(code({ totalCap: undefined }), "malformed");
  assert.equal(code({ expiresAt: 1n << 64n }), "malformed");
  assert.equal(t.validateMandateFields(null).code, "malformed");
  // 傳回正規化的委託
  const ok = t.validateMandateFields({ ...mandate, owner: OWNER.toLowerCase(), maxPerLock: "5000000" });
  assert.equal(ok.mandate.owner, OWNER);
  assert.equal(ok.mandate.maxPerLock, 5000000n);
  // 多個錯誤時，回傳鏈上檢查順序中的第一個
  assert.equal(code({ owner: ethers.ZeroAddress, totalCap: 0n }), "owner_zero");
});

test("checkMandateTime：registerBy、已過期、最長 30 天", () => {
  const m = mandate; // registerBy 1700003600、expiresAt 1700604800（validAfter + 7 天）
  const code = (now, patch = {}) => {
    const r = t.checkMandateTime({ ...m, ...patch }, now);
    return r.ok ? "ok" : r.code;
  };
  assert.equal(code(1700000000), "ok");
  assert.equal(code(1700003600), "ok"); // now == registerBy 仍可登記
  assert.equal(code(1700003601), "register_by_passed");
  assert.equal(code(1700000000, { registerBy: 1700000000 }), "ok");
  assert.equal(code(1700000001, { registerBy: 1700000000 }), "register_by_passed");
  // 已過期（now ≥ expiresAt）：registerBy 放寬以單獨測這條
  assert.equal(code(1700604799, { registerBy: 1800000000 }), "ok");
  assert.equal(code(1700604800, { registerBy: 1800000000 }), "expired");
  // 最長 30 天：expiresAt ≤ now + 30 天
  const now = 1700000000;
  const lim = now + t.MAX_MANDATE_DURATION;
  assert.equal(t.MAX_MANDATE_DURATION, 2592000);
  assert.equal(code(now, { expiresAt: lim }), "ok");
  assert.equal(code(now, { expiresAt: lim + 1 }), "duration_too_long");
  // 接受 bigint 與字串欄位
  assert.equal(t.checkMandateTime({ registerBy: "1700003600", expiresAt: 1700604800n }, 1700000000n).ok, true);
});
