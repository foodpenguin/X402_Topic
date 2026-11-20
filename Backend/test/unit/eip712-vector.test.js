// test/unit/eip712-vector.test.js
// 跨語言 EIP-712 一致性：Gateway（JS）與鏈上（Solidity）對同一組固定輸入必須得到相同 digest。
//
// 期望值與 foundry/test/X402TypesVector.t.sol 中的常數相同；兩邊各自斷言。
// 修改簽名格式時必須同步更新兩邊。單元測試：不需要資料庫、Redis 或鏈。

"use strict";

process.env.X402_ENV_FILE = "none"; // 單元測試不依賴本機 .env
process.env.DATABASE_URL = process.env.DATABASE_URL || "postgresql://unused/unit";
process.env.REDIS_URL = process.env.REDIS_URL || "redis://unused";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { ethers } = require("ethers");
const eip712 = require("../../src/core/eip712");

const VAULT = ethers.getAddress("0x" + "0".repeat(38) + "a1");
const USER = ethers.getAddress("0x" + "0".repeat(38) + "b2");
const PROVIDER = ethers.getAddress("0x" + "0".repeat(38) + "c3");
const TOKEN = ethers.getAddress("0x" + "0".repeat(38) + "d4"); // WithdrawProof 的 token（USDC）
const CHAIN_ID = 11155111;
const UUID = "550e8400-e29b-41d4-a716-446655440000";
const opts = { chainId: CHAIN_ID, vault: VAULT };

const EXPECTED = {
  domainSeparator: "0x2a310cfb64a3c810d74159eaab748f178a5c174b2b7db3675d18f29958d4c369",
  macaroonId: "0x2f779c94a35dceba72fe536ce28c5fea7566753044cdf9da29f6402ea964b7f9",
  lockAuthDigest: "0x1505ffec8b3f6238400135cbcc23280c0b4a67c2e1c6f4bf6449fa058d5e6e94",
  usageReportDigest: "0x70c97f797ec4f8e26c3dc9be9e5401e8c2bc25e072a9977264b24f9161809e1b",
  settlementAttestationDigest: "0xa056e157a1c94f86d6ae2ad2ef0fb9e02e76200267989c1656a95ec355b48603",
  withdrawRequestDigest: "0x822a6e2a24a59b13a9ca92efb7f8fdee15fc545b2f5f046ebde74f89aa561ea8",
  // domain B（X402Vault）：Vault 自己的 EIP712 domain，用於 WithdrawProof
  vaultDomainSeparator: "0x9671abeb2869f4decc6267392ab06bf88fcf7649d49e1d07b34476442e791a55",
  withdrawProofDigest: "0xbf3898ec156de6d4b41293024610a1dc8c98df755f721ae6325a583a16b9ae07",
};

const auth = {
  user: USER,
  provider: PROVIDER,
  macaroonId: EXPECTED.macaroonId,
  maxCap: 500000n,
  chainId: CHAIN_ID,
  expiresAt: 1716120000,
  nonce: 42,
};
const report = { macaroonId: EXPECTED.macaroonId, actualAmount: 450000n, reportedAt: 1716120000 };
const withdrawRequest = { account: USER, amount: 1234567n, timestamp: 1716120000n };
const withdrawProof = { account: USER, amount: 1234567n, token: TOKEN, deadline: 1716120000n, nonce: 7n };

test("macaroonId = keccak256(utf8(小寫 uuid))", () => {
  assert.equal(eip712.macaroonIdToBytes32(UUID), EXPECTED.macaroonId);
  assert.equal(eip712.macaroonIdToBytes32(UUID.toUpperCase()), EXPECTED.macaroonId);
});

test("domain separator 與 Solidity 相同", () => {
  assert.equal(ethers.TypedDataEncoder.hashDomain(eip712.domain(CHAIN_ID, VAULT)), EXPECTED.domainSeparator);
});

test("LockAuthorization digest 與 Solidity 相同", () => {
  assert.equal(eip712.lockAuthorizationDigest(auth, opts), EXPECTED.lockAuthDigest);
});

test("UsageReport digest 與 Solidity 相同", () => {
  assert.equal(eip712.usageReportDigest(report, opts), EXPECTED.usageReportDigest);
});

test("SettlementAttestation digest 與 Solidity 相同", () => {
  assert.equal(eip712.settlementAttestationDigest(EXPECTED.macaroonId, 450000n, opts), EXPECTED.settlementAttestationDigest);
});

test("WithdrawRequest digest 與 Solidity 相同（後端驗證出金申請；Vault 驗證代送出金的同意）", () => {
  assert.equal(eip712.withdrawRequestDigest(withdrawRequest, opts), EXPECTED.withdrawRequestDigest);
  // 型別字串與 X402Types.WITHDRAW_REQUEST_TYPEHASH 相同
  assert.equal(ethers.TypedDataEncoder.from(eip712.WITHDRAW_REQUEST_TYPES).encodeType("WithdrawRequest"), "WithdrawRequest(address account,uint256 amount,uint256 timestamp)");
});

test("WithdrawProof（domain B，X402Vault）digest 與 Solidity 相同", async () => {
  // 與 src/signer/index.js 的 signWithdrawProof 相同：eip712.vaultDomain() ＋ eip712.WITHDRAW_TYPES
  const d = eip712.vaultDomain(CHAIN_ID, VAULT);
  assert.equal(ethers.TypedDataEncoder.hashDomain(d), EXPECTED.vaultDomainSeparator);
  assert.equal(ethers.TypedDataEncoder.hash(d, eip712.WITHDRAW_TYPES, withdrawProof), EXPECTED.withdrawProofDigest);
  // 型別字串與 Vault.sol 的 WITHDRAW_TYPEHASH 相同
  assert.equal(
    ethers.TypedDataEncoder.from(eip712.WITHDRAW_TYPES).encodeType("WithdrawProof"),
    "WithdrawProof(address account,uint256 amount,address token,uint256 deadline,uint256 nonce)"
  );
  // 簽名往返：出金簽署金鑰的簽名可由固定 digest 還原
  const w = ethers.Wallet.createRandom();
  const sig = await w.signTypedData(d, eip712.WITHDRAW_TYPES, withdrawProof);
  assert.equal(ethers.recoverAddress(EXPECTED.withdrawProofDigest, sig), w.address);
});

test("digest 綁定 verifyingContract 與 chainId（防跨部署、跨鏈重放）", () => {
  const other = ethers.getAddress("0x" + "0".repeat(38) + "ff");
  assert.notEqual(eip712.lockAuthorizationDigest(auth, { chainId: CHAIN_ID, vault: other }), EXPECTED.lockAuthDigest);
  assert.notEqual(eip712.lockAuthorizationDigest(auth, { chainId: 1, vault: VAULT }), EXPECTED.lockAuthDigest);
  // WithdrawProof 使用不同的 domain 名稱：同樣內容的簽名不能在兩個 domain 間互用
  assert.notEqual(
    ethers.TypedDataEncoder.hashDomain(eip712.vaultDomain(CHAIN_ID, VAULT)),
    ethers.TypedDataEncoder.hashDomain(eip712.domain(CHAIN_ID, VAULT))
  );
});

test("簽名往返：recover 回簽署者；竄改任一欄位即不同", async () => {
  const w = ethers.Wallet.createRandom();
  const a = { ...auth, user: w.address };
  const sig = await w.signTypedData(eip712.domain(CHAIN_ID, VAULT), eip712.LOCK_AUTHORIZATION_TYPES, eip712.normalizeLockAuth(a));
  assert.equal(eip712.recoverLockAuthSigner(a, sig, opts), w.address);
  assert.notEqual(eip712.recoverLockAuthSigner({ ...a, maxCap: 999999n }, sig, opts), w.address);
  assert.notEqual(eip712.recoverLockAuthSigner({ ...a, provider: USER }, sig, opts), w.address);

  const rsig = await w.signTypedData(eip712.domain(CHAIN_ID, VAULT), eip712.USAGE_REPORT_TYPES, eip712.normalizeUsageReport(report));
  assert.equal(eip712.recoverUsageReportSigner(report, rsig, opts), w.address);
  assert.notEqual(eip712.recoverUsageReportSigner({ ...report, actualAmount: 1n }, rsig, opts), w.address);
});

test("簽名正規化：64-byte（EIP-2098）展開為 65-byte；鏈上只接受後者", async () => {
  const w = ethers.Wallet.createRandom();
  const a = { ...auth, user: w.address };
  const sig = await w.signTypedData(eip712.domain(CHAIN_ID, VAULT), eip712.LOCK_AUTHORIZATION_TYPES, eip712.normalizeLockAuth(a));
  const compact = ethers.Signature.from(sig).compactSerialized;
  assert.equal((compact.length - 2) / 2, 64);
  const normalized = eip712.normalizeSignature(compact);
  assert.equal((normalized.length - 2) / 2, 65);
  assert.equal(normalized, sig.toLowerCase());
  assert.equal(eip712.recoverLockAuthSigner(a, compact, opts), w.address);
});

test("簽名正規化：拒絕錯誤長度、非 hex、high-s", async () => {
  assert.throws(() => eip712.normalizeSignature("0x1234"));
  assert.throws(() => eip712.normalizeSignature("not-hex"));
  assert.throws(() => eip712.normalizeSignature(undefined));
  const w = ethers.Wallet.createRandom();
  const sig = ethers.Signature.from(await w.signMessage("x"));
  const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
  const highS = ethers.toBeHex(N - BigInt(sig.s), 32);
  const malleated = ethers.concat([sig.r, highS, sig.v === 27 ? "0x1c" : "0x1b"]);
  assert.throws(() => eip712.normalizeSignature(malleated));
});

test("toSettlementItem：欄位順序與型別符合 X402Types.SettlementItem", async () => {
  const w = ethers.Wallet.createRandom();
  const sig = await w.signMessage("x");
  const item = eip712.toSettlementItem({
    authorization: { ...auth, maxCap: "500000", chainId: String(CHAIN_ID), expiresAt: "1716120000", nonce: "42" },
    userSignature: sig,
    lockAttestation: sig,
    report: { macaroonId: EXPECTED.macaroonId, actualAmount: "450000", reportedAt: "1716120000" },
    providerSignature: sig,
    settlementAttestation: null,
  });
  assert.deepEqual(Object.keys(item), ["auth", "userSig", "lockAttestation", "report", "providerSig", "settlementAttestation"]);
  assert.equal(item.settlementAttestation, "0x");
  assert.equal(item.auth.maxCap, 500000n);
  // 可被產物 ABI 編碼
  const abi = require("../../src/chain/abis.generated.json").Vault;
  const iface = new ethers.Interface(abi);
  assert.ok(iface.encodeFunctionData("postSettlement", [[item]]).length > 10);
});
