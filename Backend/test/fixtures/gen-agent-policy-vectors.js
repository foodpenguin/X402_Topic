#!/usr/bin/env node
// 產生 agent-policy-vectors.json：代理政策（sdk/common/agentPolicy.js；AGENT_MANDATE_PLAN_2026-12 第 5.3 節）的固定測試向量。
//
// 每個案例有：原始輸入、正規化後的文件、JCS 字串、policyHash、AgentPolicy 的 typed data 與 digest（以及以公開測試金鑰簽出的簽名）；
// 另有一組應被拒絕的輸入（欄位路徑與原因碼）。後端的 test/unit/agent-policy.test.js 與前端的政策模組用同一份檔案驗證，
// 欄位、預設值、正規化、JCS 或型別任何一處改動，其中一層的測試就會失敗。
//
// digest 的期望值同時由 ethers 的 TypedDataEncoder 與下面獨立的手算（keccak 與 abi 編碼）得出，兩者不同就拋錯。
// 用法：node test/fixtures/gen-agent-policy-vectors.js（輸出是固定的；測試金鑰是公開值，沒有任何價值，不得用於任何真實資產）
"use strict";

const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const t = require("../../sdk/common/types");
const policy = require("../../sdk/common/agentPolicy");
const { jcs } = require("../../sdk/common/jcs");

// 公開測試金鑰（0x01 重複 32 次）：只用於產生向量
const TEST_PRIVATE_KEY = "0x" + "01".repeat(32);

// 與 eip712-vector.test.js 相同的 domain 輸入
const VAULT = ethers.getAddress("0x" + "0".repeat(38) + "a1");
const CHAIN_ID = 11155111;
const DOMAIN_PARAMS = { chainId: CHAIN_ID, vault: VAULT };

// 與 mandate-vector.test.js 相同的委託（mandateHash 是該測試寫死的常數）
const MANDATE_HASH = "0x6815f1eb2ebd49dbdf457a0868dedddb1feb3e946d3ba551ddb395930c8beac1";
const OWNER = ethers.getAddress("0x" + "0".repeat(38) + "b2");
const P1 = ethers.getAddress("0x" + "0".repeat(38) + "c3");
const P2 = ethers.getAddress("0x" + "0".repeat(38) + "d4");
const P3 = ethers.getAddress("0x" + "0".repeat(36) + "01f0"); // 排序時在 0x…c3 之前
const P4 = ethers.getAddress("0xabcdef0123456789abcdef0123456789abcdef01"); // 含大小寫混合的 EIP-55
// 把第一個英文字母的大小寫反轉：混合大小寫但校驗和錯誤
const BAD_CHECKSUM = P4.replace(/[a-fA-F]/, (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()));

const POLICY_TYPE_STRING =
  "AgentPolicy(address owner,bytes32 mandateHash,uint64 version,uint64 issuedAt,address[] allowedProviders,uint32 maxIssuedPerHour,uint32 maxIssuedPerProviderPerHour,bytes32 policyHash)";
const DOMAIN_TYPE = "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)";
const coder = ethers.AbiCoder.defaultAbiCoder();

/** 不經 TypedDataEncoder 的手算。address[] 的編碼：每個元素補成 32 bytes 後串接再 keccak（空陣列為 keccak256("0x")） */
function manualDigest(message) {
  const domainSeparator = ethers.keccak256(
    coder.encode(["bytes32", "bytes32", "bytes32", "uint256", "address"], [ethers.id(DOMAIN_TYPE), ethers.id("Settle402 Agent"), ethers.id("1"), CHAIN_ID, VAULT])
  );
  const providersHash = ethers.keccak256(ethers.concat(message.allowedProviders.map((a) => ethers.zeroPadValue(a, 32))));
  const structHash = ethers.keccak256(
    coder.encode(
      ["bytes32", "address", "bytes32", "uint64", "uint64", "bytes32", "uint32", "uint32", "bytes32"],
      [
        ethers.id(POLICY_TYPE_STRING),
        message.owner,
        message.mandateHash,
        message.version,
        message.issuedAt,
        providersHash,
        message.maxIssuedPerHour,
        message.maxIssuedPerProviderPerHour,
        message.policyHash,
      ]
    )
  );
  return { domainSeparator, providersHash, structHash, digest: ethers.keccak256(ethers.concat(["0x1901", domainSeparator, structHash])) };
}

// 輸入文件。故意包含：全小寫位址、混合大小寫、重複、亂序、省略欄位（取預設值）、host 未排序與重複
const CASES = [
  {
    name: "minimal-defaults",
    note: "只給必填欄位：allowedProviders 預設為空（= 不允許任何供應商），其餘取預設值",
    input: { owner: OWNER.toLowerCase(), mandateHash: MANDATE_HASH.toUpperCase().replace("0X", "0x"), version: 1, issuedAt: 1700000000 },
  },
  {
    name: "full-unsorted-deduped",
    note: "供應商亂序、含重複與大小寫不同的同一位址；exactHosts 未排序且有重複；所有欄位明列",
    input: {
      owner: OWNER,
      mandateHash: MANDATE_HASH,
      version: 2,
      issuedAt: 1700000600,
      allowedProviders: [P2, P1.toLowerCase(), P4.toLowerCase(), P1, P3, P2],
      maxIssuedPerHour: 40,
      maxIssuedPerProviderPerHour: 8,
      agent: {
        maxPricePerCall: "250000",
        exactHosts: ["api.example.com", "alpha.example.org:8443", "api.example.com"],
        maxCallsPerDay: 500,
        threshold: { maxCapPerCredential: "2000000" },
      },
    },
  },
  {
    name: "emergency-stop",
    note: "緊急停用：允許清單明列為空、簽發上限為 0、agent 區塊省略（取預設值）；版本 3 = 現行版本 2 加 1",
    input: { owner: OWNER, mandateHash: MANDATE_HASH, version: 3, issuedAt: 1700001200, allowedProviders: [], maxIssuedPerHour: 0, maxIssuedPerProviderPerHour: 0 },
  },
];

// 應被拒絕的輸入：path 與 code 是 PolicyError 的欄位
const base = () => ({ owner: OWNER, mandateHash: MANDATE_HASH, version: 1, issuedAt: 1700000000 });
const INVALID = [
  { name: "unknown-top-level-field", input: { ...base(), policyHash: "0x" + "00".repeat(32) }, path: "policyHash", code: "unknown_field" },
  { name: "unknown-agent-field", input: { ...base(), agent: { maxPriceperCall: "1" } }, path: "agent.maxPriceperCall", code: "unknown_field" },
  { name: "missing-version", input: { owner: OWNER, mandateHash: MANDATE_HASH, issuedAt: 1700000000 }, path: "version", code: "missing_field" },
  { name: "version-zero", input: { ...base(), version: 0 }, path: "version", code: "out_of_range" },
  { name: "version-string", input: { ...base(), version: "1" }, path: "version", code: "invalid_integer" },
  { name: "version-fraction", input: { ...base(), version: 1.5 }, path: "version", code: "invalid_integer" },
  { name: "owner-bad-checksum", input: { ...base(), owner: BAD_CHECKSUM }, path: "owner", code: "invalid_address" },
  { name: "owner-zero-address", input: { ...base(), owner: ethers.ZeroAddress }, path: "owner", code: "zero_address" },
  { name: "mandate-hash-short", input: { ...base(), mandateHash: "0x1234" }, path: "mandateHash", code: "invalid_bytes32" },
  { name: "provider-not-address", input: { ...base(), allowedProviders: [P1, "not-an-address"] }, path: "allowedProviders[1]", code: "invalid_address" },
  { name: "provider-zero-address", input: { ...base(), allowedProviders: [ethers.ZeroAddress] }, path: "allowedProviders[0]", code: "zero_address" },
  { name: "providers-not-array", input: { ...base(), allowedProviders: P1 }, path: "allowedProviders", code: "invalid_type" },
  { name: "rate-negative", input: { ...base(), maxIssuedPerHour: -1 }, path: "maxIssuedPerHour", code: "out_of_range" },
  { name: "rate-above-uint32", input: { ...base(), maxIssuedPerProviderPerHour: 4294967296 }, path: "maxIssuedPerProviderPerHour", code: "out_of_range" },
  { name: "amount-number", input: { ...base(), agent: { maxPricePerCall: 1000000 } }, path: "agent.maxPricePerCall", code: "invalid_amount" },
  { name: "amount-decimal", input: { ...base(), agent: { maxPricePerCall: "1.5" } }, path: "agent.maxPricePerCall", code: "invalid_amount" },
  { name: "amount-leading-zero", input: { ...base(), agent: { maxPricePerCall: "01" } }, path: "agent.maxPricePerCall", code: "invalid_amount" },
  { name: "amount-zero", input: { ...base(), agent: { threshold: { maxCapPerCredential: "0" } } }, path: "agent.threshold.maxCapPerCredential", code: "invalid_amount" },
  { name: "amount-above-uint96", input: { ...base(), agent: { maxPricePerCall: String((1n << 96n)) } }, path: "agent.maxPricePerCall", code: "invalid_amount" },
  { name: "calls-zero", input: { ...base(), agent: { maxCallsPerDay: 0 } }, path: "agent.maxCallsPerDay", code: "out_of_range" },
  { name: "host-with-scheme", input: { ...base(), agent: { exactHosts: ["https://api.example.com"] } }, path: "agent.exactHosts[0]", code: "invalid_host" },
  { name: "host-uppercase", input: { ...base(), agent: { exactHosts: ["API.example.com"] } }, path: "agent.exactHosts[0]", code: "invalid_host" },
  { name: "host-default-port", input: { ...base(), agent: { exactHosts: ["api.example.com:443"] } }, path: "agent.exactHosts[0]", code: "invalid_host" },
  { name: "host-with-path", input: { ...base(), agent: { exactHosts: ["api.example.com/v1"] } }, path: "agent.exactHosts[0]", code: "invalid_host" },
  { name: "host-wildcard", input: { ...base(), agent: { exactHosts: ["*.example.com"] } }, path: "agent.exactHosts[0]", code: "invalid_host" },
];

function clone(v) {
  return JSON.parse(JSON.stringify(v));
}

async function buildVectors() {
  const wallet = new ethers.Wallet(TEST_PRIVATE_KEY);
  const cases = [];
  for (const c of CASES) {
    const normalized = policy.normalizePolicy(c.input);
    const hash = policy.policyHash(c.input);
    const td = policy.buildPolicyTypedData(DOMAIN_PARAMS, c.input);
    const manual = manualDigest(td.message);
    const digest = policy.policyDigest(DOMAIN_PARAMS, c.input);
    if (digest !== manual.digest) throw new Error(`${c.name}: ethers 與手算的 digest 不同`);
    const signature = await wallet.signTypedData(td.domain, td.types, td.message);
    cases.push({
      name: c.name,
      note: c.note,
      input: clone(c.input),
      normalized,
      jcs: jcs(normalized),
      policyHash: hash,
      typedData: td,
      domainSeparator: manual.domainSeparator,
      allowedProvidersHash: manual.providersHash,
      structHash: manual.structHash,
      digest,
      signer: wallet.address,
      signature,
    });
  }
  const invalid = INVALID.map((c) => {
    try {
      policy.normalizePolicy(c.input);
    } catch (e) {
      if (e.path !== c.path || e.code !== c.code) throw new Error(`${c.name}: 預期 ${c.path}/${c.code}，實際 ${e.path}/${e.code}`);
      return { name: c.name, input: clone(c.input), path: c.path, code: c.code };
    }
    throw new Error(`${c.name}: 應被拒絕卻通過`);
  });

  return {
    _comment:
      "代理政策（AgentPolicy）的固定測試向量（AGENT_MANDATE_PLAN_2026-12 第 5.3 節）。由 test/fixtures/gen-agent-policy-vectors.js 產生，請勿手改。" +
      "policyHash = keccak256(UTF-8(JCS(normalized)))；digest 是 AgentPolicy 的 EIP-712 digest。測試金鑰是公開的測試值（0x01 重複 32 次），沒有任何價值，不得用於任何真實資產。",
    version: 1,
    testKey: { privateKey: TEST_PRIVATE_KEY, address: wallet.address, note: "公開測試值，僅供產生向量；絕不可存放資產" },
    domainParams: { chainId: CHAIN_ID, vault: VAULT },
    domain: policy.policyDomain(DOMAIN_PARAMS),
    typeString: POLICY_TYPE_STRING,
    typeHash: ethers.id(POLICY_TYPE_STRING),
    types: policy.AGENT_POLICY_TYPES,
    defaults: clone(policy.POLICY_DEFAULTS),
    cases,
    invalid,
  };
}

const FILE = path.join(__dirname, "agent-policy-vectors.json");

async function main() {
  const vectors = await buildVectors();
  fs.writeFileSync(FILE, JSON.stringify(vectors, null, 2) + "\n");
  console.log(`wrote ${path.relative(process.cwd(), FILE)}（${vectors.cases.length} 個案例、${vectors.invalid.length} 個拒絕案例；測試金鑰 ${vectors.testKey.address}）`);
}

module.exports = { buildVectors, manualDigest, FILE, POLICY_TYPE_STRING, DOMAIN_PARAMS };

if (require.main === module) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
