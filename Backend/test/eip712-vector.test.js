// test/eip712-vector.test.js
// 跨語言 EIP-712 一致性驗證 — Gateway (JS) vs 鏈上 (Solidity)
//
// 為何這是最重要的一個測試:
//   Gateway 以 JS 產生的 digest 若與鏈上 X402Types 不一致，
//   系統會**靜默失效**：簽發正常、結算正常、餘額正常，
//   直到使用者要開爭議或走 exit 逃生梯時才發現附署無法通過驗證 ——
//   那時資金已經在系統裡，且使用者失去所有鏈上救濟手段。
//
// 向量來源: foundry/test/X402TypesVector.t.sol
//   forge test --match-contract X402TypesVector -vv
//
// 執行: node test/eip712-vector.test.js

"use strict";

process.env.DATABASE_URL = process.env.DATABASE_URL || "postgresql://x/y";
process.env.REDIS_URL = process.env.REDIS_URL || "redis://localhost:6379";

const { ethers } = require("ethers");
const eip712 = require("../src/core/eip712");

// ── 固定測試向量（與 Solidity 端硬編碼相同）──
const VAULT = ethers.getAddress("0x" + "0".repeat(38) + "a1");
const USER = ethers.getAddress("0x" + "0".repeat(38) + "b2");
const PROVIDER = ethers.getAddress("0x" + "0".repeat(38) + "c3");
const CHAIN_ID = 11155111;
const MACAROON_UUID = "550e8400-e29b-41d4-a716-446655440000";

// ── Solidity 產出的權威值 ──
const EXPECTED = {
  domainSeparator: "0x2a310cfb64a3c810d74159eaab748f178a5c174b2b7db3675d18f29958d4c369",
  macaroonIdBytes32: "0x2f779c94a35dceba72fe536ce28c5fea7566753044cdf9da29f6402ea964b7f9",
  lockAuthDigest: "0x1505ffec8b3f6238400135cbcc23280c0b4a67c2e1c6f4bf6449fa058d5e6e94",
  usageReportDigest: "0x70c97f797ec4f8e26c3dc9be9e5401e8c2bc25e072a9977264b24f9161809e1b",
};

let pass = 0;
let fail = 0;

function check(name, actual, expected) {
  const ok = String(actual).toLowerCase() === String(expected).toLowerCase();
  if (ok) {
    pass++;
    console.log(`  ✓ ${name}`);
  } else {
    fail++;
    console.log(`  ✗ ${name}`);
    console.log(`      Solidity: ${expected}`);
    console.log(`      JS      : ${actual}`);
  }
}

function assert(name, cond) {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}`);
  } else {
    fail++;
    console.log(`  ✗ ${name}`);
  }
}

console.log("\n=== EIP-712 跨語言一致性 (JS vs Solidity) ===\n");

// 1. macaroonId 映射
console.log("[1] macaroonId UUID → bytes32 映射");
check(
  "keccak256(utf8(uuid))",
  eip712.macaroonIdToBytes32(MACAROON_UUID),
  EXPECTED.macaroonIdBytes32
);

// 2. Domain separator
console.log("\n[2] EIP-712 Domain Separator");
const jsDomainSeparator = ethers.TypedDataEncoder.hashDomain(
  eip712.domain(CHAIN_ID, VAULT)
);
check("domainSeparator(vault)", jsDomainSeparator, EXPECTED.domainSeparator);

// 3. LockAuthorization digest
console.log("\n[3] LockAuthorization digest");
const auth = {
  user: USER,
  provider: PROVIDER,
  macaroonId: eip712.macaroonIdToBytes32(MACAROON_UUID),
  maxCap: 500000n,
  chainId: CHAIN_ID,
  expiresAt: 1716120000,
  nonce: 42,
};
check(
  "lockAuthorizationDigest",
  eip712.lockAuthorizationDigest(auth, { chainId: CHAIN_ID, vault: VAULT }),
  EXPECTED.lockAuthDigest
);

// 4. UsageReport digest
console.log("\n[4] UsageReport digest");
const report = {
  macaroonId: eip712.macaroonIdToBytes32(MACAROON_UUID),
  actualAmount: 450000n,
  reportedAt: 1716120000,
};
check(
  "usageReportDigest",
  eip712.usageReportDigest(report, { chainId: CHAIN_ID, vault: VAULT }),
  EXPECTED.usageReportDigest
);

// 5. 簽名往返：JS 簽的名，recover 必須回到同一地址
console.log("\n[5] 簽名往返驗證");
(async () => {
  const wallet = ethers.Wallet.createRandom();
  const authForSign = { ...auth, user: wallet.address };

  const sig = await wallet.signTypedData(
    eip712.domain(CHAIN_ID, VAULT),
    eip712.LOCK_AUTHORIZATION_TYPES,
    eip712.normalizeLockAuth(authForSign)
  );

  const recovered = eip712.recoverLockAuthSigner(authForSign, sig, {
    chainId: CHAIN_ID,
    vault: VAULT,
  });
  assert("LockAuthorization 簽名 recover 回原地址", recovered === wallet.address);

  // 竄改任一欄位都必須導致 recover 出不同地址
  const tampered = { ...authForSign, maxCap: 999999n };
  const recoveredTampered = eip712.recoverLockAuthSigner(tampered, sig, {
    chainId: CHAIN_ID,
    vault: VAULT,
  });
  assert("竄改 maxCap 後 recover 出不同地址", recoveredTampered !== wallet.address);

  // UsageReport 往返
  const reportSig = await wallet.signTypedData(
    eip712.domain(CHAIN_ID, VAULT),
    eip712.USAGE_REPORT_TYPES,
    eip712.normalizeUsageReport(report)
  );
  assert(
    "UsageReport 簽名 recover 回原地址",
    eip712.recoverUsageReportSigner(report, reportSig, {
      chainId: CHAIN_ID,
      vault: VAULT,
    }) === wallet.address
  );

  // 6. domain 綁定：換 Vault 地址必須產生不同 digest
  console.log("\n[6] Domain 綁定");
  const otherVault = ethers.getAddress("0x" + "0".repeat(38) + "ff");
  const d1 = eip712.lockAuthorizationDigest(auth, { chainId: CHAIN_ID, vault: VAULT });
  const d2 = eip712.lockAuthorizationDigest(auth, { chainId: CHAIN_ID, vault: otherVault });
  assert("不同 verifyingContract 產生不同 digest（防跨部署重放）", d1 !== d2);

  const d3 = eip712.lockAuthorizationDigest(auth, { chainId: 1, vault: VAULT });
  assert("不同 chainId 產生不同 digest（防跨鏈重放）", d1 !== d3);

  console.log(`\n結果: ${pass} passed, ${fail} failed\n`);
  process.exit(fail > 0 ? 1 : 0);
})();
