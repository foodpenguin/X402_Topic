#!/usr/bin/env node
// 產生 agent-typed-data-vectors.json：代理付款核准（AGENT_APPROVAL_PLAN_2026-12 第 7 節第 6 點）要簽的三種 EIP-712 型別的
// 固定測試向量：domain、訊息、期望的 digest，以及用公開測試金鑰簽出的簽名。
//
// 同一份 JSON 由各層驗證，型別、欄位順序或 domain 任一處改動，其中一層的測試就會失敗：
//   LockAuthorization          Solidity（X402TypesVector.t.sol 的常數）、後端、SDK、前端
//   SessionKey                 SDK、前端（只存在於鏈下協議）
//   TransferWithAuthorization  SDK、Gateway 的 exact、前端
//
// LockAuthorization 沿用 foundry/test/X402TypesVector.t.sol 與 test/unit/eip712-vector.test.js 的同一組固定輸入，
// 所以 digest 與 Solidity 端既有的常數 EXPECTED_LOCK_AUTH_DIGEST 相同；不另外新增 forge 測試。
//
// 用法：node test/fixtures/gen-agent-typed-data-vectors.js（輸出是固定的；測試金鑰是公開值，沒有任何價值）
"use strict";

const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const t = require("../../sdk/common/types");
const eip3009 = require("../../sdk/common/eip3009");

// 公開測試金鑰（0x01 重複 32 次、0x02 重複 32 次）：只用於產生向量，任何真實資產都不得使用。
const TEST_PRIVATE_KEY = "0x" + "01".repeat(32);
const SESSION_PRIVATE_KEY = "0x" + "02".repeat(32);

// 與 X402TypesVector.t.sol 相同的固定輸入
const VAULT = ethers.getAddress("0x" + "0".repeat(38) + "a1");
const USER = ethers.getAddress("0x" + "0".repeat(38) + "b2");
const PROVIDER = ethers.getAddress("0x" + "0".repeat(38) + "c3");
const CHAIN_ID = 11155111;
const MACAROON_ID = ethers.id("550e8400-e29b-41d4-a716-446655440000");

// exact 的 USDC domain（Base Sepolia 的 USDC 位址是公開值）
const USDC_CHAIN_ID = 84532;
const USDC = ethers.getAddress("0x036CbD53842c5426634e7929541eC2318f3dCF7e");
const PAY_TO = ethers.getAddress("0x" + "0".repeat(38) + "e5");

const DOMAIN_TYPE = "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)";
const coder = ethers.AbiCoder.defaultAbiCoder();

/**
 * 不經 ethers 的 TypedDataEncoder，直接依 EIP-712 的定義手算 digest（所有欄位都是靜態型別）。
 * 向量的期望值必須和這個獨立算法一致，避免整份向量只是「用同一套程式庫自己算自己」。
 */
function manualDigest(domain, primaryType, fields, message) {
  const typeString = `${primaryType}(${fields.map((f) => `${f.type} ${f.name}`).join(",")})`;
  const domainSeparator = ethers.keccak256(
    coder.encode(
      ["bytes32", "bytes32", "bytes32", "uint256", "address"],
      [ethers.id(DOMAIN_TYPE), ethers.id(domain.name), ethers.id(domain.version), domain.chainId, domain.verifyingContract]
    )
  );
  const structHash = ethers.keccak256(
    coder.encode(["bytes32", ...fields.map((f) => f.type)], [ethers.id(typeString), ...fields.map((f) => message[f.name])])
  );
  return { typeString, domainSeparator, structHash, digest: ethers.keccak256(ethers.concat(["0x1901", domainSeparator, structHash])) };
}

async function entry(wallet, domain, types, message, extra = {}) {
  const primaryType = Object.keys(types)[0];
  const encoder = ethers.TypedDataEncoder;
  const manual = manualDigest(domain, primaryType, types[primaryType], message);
  const digest = encoder.hash(domain, types, message);
  if (digest !== manual.digest) throw new Error(`${primaryType}: ethers 與手算的 digest 不同`);
  const signature = await wallet.signTypedData(domain, types, message);
  return {
    primaryType,
    domain,
    types,
    typeString: manual.typeString,
    typeHash: ethers.id(manual.typeString),
    message,
    domainSeparator: manual.domainSeparator,
    structHash: manual.structHash,
    digest,
    signer: wallet.address,
    signature,
    ...extra,
  };
}

async function buildVectors() {
  const wallet = new ethers.Wallet(TEST_PRIVATE_KEY);
  const sessionWallet = new ethers.Wallet(SESSION_PRIVATE_KEY);
  const x402Domain = t.domain(CHAIN_ID, VAULT);
  const usdcDomain = { name: "USDC", version: "2", chainId: USDC_CHAIN_ID, verifyingContract: USDC };

  // LockAuthorization：與 Solidity 向量相同的輸入（user 是 0xb2，不是測試金鑰；簽名只用來驗證 digest 與簽名格式）
  const lockMessage = {
    user: USER,
    provider: PROVIDER,
    macaroonId: MACAROON_ID,
    maxCap: "500000",
    chainId: String(CHAIN_ID),
    expiresAt: "1716120000",
    nonce: "42",
  };
  // SessionKey：會話金鑰地址是測試金鑰 0x02…02 的地址
  const sessionMessage = { macaroonId: MACAROON_ID, sessionKey: sessionWallet.address, expiresAt: "1716120000" };
  // TransferWithAuthorization：付款人是測試金鑰本人，這和真實流程一致
  const transferMessage = {
    from: wallet.address,
    to: PAY_TO,
    value: "10000",
    validAfter: "0",
    validBefore: "1716120000",
    nonce: ethers.id("agent-typed-data-vector/transfer-nonce"),
  };

  return {
    _comment:
      "代理付款核准的 EIP-712 固定測試向量（AGENT_APPROVAL_PLAN_2026-12 第 7 節第 6 點）。由 test/fixtures/gen-agent-typed-data-vectors.js 產生，請勿手改。" +
      "測試金鑰是公開的測試值（0x01 與 0x02 各重複 32 次），沒有任何價值，不得用於任何真實資產。",
    version: 1,
    testKey: { privateKey: TEST_PRIVATE_KEY, address: wallet.address, note: "公開測試值，僅供產生向量；絕不可存放資產" },
    sessionKey: { privateKey: SESSION_PRIVATE_KEY, address: sessionWallet.address, note: "公開測試值，僅供產生向量；絕不可存放資產" },
    vectors: {
      LockAuthorization: await entry(wallet, x402Domain, t.LOCK_AUTHORIZATION_TYPES, lockMessage, {
        layers: ["solidity", "backend", "sdk", "frontend"],
        solidity: { file: "foundry/test/X402TypesVector.t.sol", digestConstant: "EXPECTED_LOCK_AUTH_DIGEST" },
      }),
      SessionKey: await entry(wallet, x402Domain, t.SESSION_KEY_TYPES, sessionMessage, { layers: ["sdk", "frontend"] }),
      TransferWithAuthorization: await entry(wallet, usdcDomain, eip3009.TRANSFER_TYPES, transferMessage, {
        layers: ["sdk", "gateway-exact", "frontend"],
        // Circle FiatToken v2 的公開常數 TRANSFER_WITH_AUTHORIZATION_TYPEHASH
        canonicalTypeHash: "0x7c7c6cdb67a18743f49ec6fa9b35f50d52ed05cbed4cc592e13b44501c1a2267",
      }),
    },
  };
}

const FILE = path.join(__dirname, "agent-typed-data-vectors.json");

async function main() {
  const vectors = await buildVectors();
  fs.writeFileSync(FILE, JSON.stringify(vectors, null, 2) + "\n");
  console.log(`wrote ${path.relative(process.cwd(), FILE)}（測試金鑰 ${vectors.testKey.address}）`);
}

module.exports = { buildVectors, manualDigest, FILE };

if (require.main === module) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
