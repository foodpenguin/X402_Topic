#!/usr/bin/env node
// 產生 provider-profile-vectors.json：供應商商家資料（ProviderProfile）的 EIP-712 固定測試向量。
// 內容：domain、訊息、typeString、typeHash、digest，以及用公開測試金鑰簽出的簽名。兩組：
//   chinese         含中文、非 BMP 字元（emoji）與換行的完整資料
//   emptyOptional   priceNote、website 都是空字串的最小資料
//
// 同一份 JSON 由後端（test/unit/provider-profile.test.js）與前端驗證各自的簽名實作：
// 型別、欄位順序、字串編碼或 domain 任一處改動，其中一層的測試就會失敗。
// digest 另以不經 ethers 的手算核對（string 欄位是 keccak256(UTF-8 位元組)），避免整份向量只是「用同一套程式庫自己算自己」。
//
// 用法：node test/fixtures/gen-provider-profile-vectors.js（輸出是固定的；測試金鑰是公開值，沒有任何價值）
"use strict";

const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const pp = require("../../sdk/common/providerProfile");
const t = require("../../sdk/common/types");

// 公開測試金鑰（0x01 重複 32 次）：只用於產生向量，任何真實資產都不得使用。
const TEST_PRIVATE_KEY = "0x" + "01".repeat(32);
const VAULT = ethers.getAddress("0x" + "0".repeat(38) + "a1");
const CHAIN_ID = 84532;

const DOMAIN_TYPE = "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)";
const coder = ethers.AbiCoder.defaultAbiCoder();

/** 不經 ethers 的 TypedDataEncoder，依 EIP-712 的定義手算：string 欄位編成 keccak256(UTF-8)，其餘是 32 位元組的靜態值 */
function manualDigest(domain, fields, message) {
  const typeString = `ProviderProfile(${fields.map((f) => `${f.type} ${f.name}`).join(",")})`;
  const domainSeparator = ethers.keccak256(
    coder.encode(
      ["bytes32", "bytes32", "bytes32", "uint256", "address"],
      [ethers.id(DOMAIN_TYPE), ethers.id(domain.name), ethers.id(domain.version), domain.chainId, domain.verifyingContract]
    )
  );
  const encoded = fields.map((f) => (f.type === "string" ? ethers.keccak256(ethers.toUtf8Bytes(message[f.name])) : message[f.name]));
  const structHash = ethers.keccak256(
    coder.encode(["bytes32", ...fields.map((f) => (f.type === "string" ? "bytes32" : f.type))], [ethers.id(typeString), ...encoded])
  );
  return { typeString, domainSeparator, structHash, digest: ethers.keccak256(ethers.concat(["0x1901", domainSeparator, structHash])) };
}

async function entry(wallet, domain, message, extra = {}) {
  const types = pp.PROVIDER_PROFILE_TYPES;
  const manual = manualDigest(domain, types.ProviderProfile, message);
  const digest = pp.providerProfileDigest(domain, message);
  if (digest !== manual.digest) throw new Error("ProviderProfile: SDK 與手算的 digest 不同");
  if (digest !== ethers.TypedDataEncoder.hash(domain, types, message)) throw new Error("ProviderProfile: SDK 與 ethers 的 digest 不同");
  const signature = await wallet.signTypedData(domain, types, message);
  return {
    primaryType: "ProviderProfile",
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
  const domain = t.domain(CHAIN_ID, VAULT);

  const chinese = {
    provider: wallet.address,
    name: "晨星 AI 翻譯",
    description: "提供繁體中文、English 與日本語的即時翻譯 API。\n支援長文件與術語表 \u{1F680}",
    refPrice: "2500",
    priceNote: "每次呼叫約 0.0025 USDC；長文件按字數加價\n實際收費以 402 回應為準",
    website: "https://example.com/翻譯?lang=zh-TW",
    version: "1",
    issuedAt: "1780000000",
  };
  const emptyOptional = {
    provider: wallet.address,
    name: "Minimal Provider",
    description: "A provider that leaves the optional fields empty.",
    refPrice: "1000000000000",
    priceNote: "",
    website: "",
    version: "2",
    issuedAt: "1780003600",
  };
  // 向量的訊息必須通過 SDK 的欄位驗證
  for (const m of [chinese, emptyOptional]) pp.assertProviderProfile(m);

  return {
    _comment:
      "供應商商家資料（ProviderProfile）的 EIP-712 固定測試向量。由 test/fixtures/gen-provider-profile-vectors.js 產生，請勿手改。" +
      "測試金鑰是公開的測試值（0x01 重複 32 次），沒有任何價值，不得用於任何真實資產。",
    version: 1,
    testKey: { privateKey: TEST_PRIVATE_KEY, address: wallet.address, note: "公開測試值，僅供產生向量；絕不可存放資產" },
    vectors: {
      chinese: await entry(wallet, domain, chinese, { note: "含中文、非 BMP 字元（emoji）、換行與 URL 內的中文；數字欄位是十進位字串" }),
      emptyOptional: await entry(wallet, domain, emptyOptional, { note: "priceNote、website 為空字串；refPrice 為上限值" }),
    },
  };
}

const FILE = path.join(__dirname, "provider-profile-vectors.json");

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
