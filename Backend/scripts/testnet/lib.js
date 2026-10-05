// scripts/testnet/lib.js
// 測試網腳本共用：讀取金鑰與 RPC 設定。任何函式都不輸出私鑰或完整 RPC 網址。
//
// 金鑰來源：
//   foundry/.env                 使用者提供：PRIVATE_KEY_SHOOL_1（部署者兼 owner）、_2（出金簽署）、_3（附署）、各鏈 RPC
//   Backend/.env.testnet-keys    本機產生的一次性測試金鑰（結算送出者、Solver、測試使用者與供應商）；被 git 忽略

"use strict";

const fs = require("fs");
const path = require("path");
const dotenv = require("dotenv");
const { ethers } = require("ethers");

const BACKEND = path.resolve(__dirname, "..", "..");
const FOUNDRY = path.resolve(BACKEND, "..", "foundry");
const FOUNDRY_ENV = path.join(FOUNDRY, ".env");
const KEYS_FILE = path.join(BACKEND, ".env.testnet-keys");

const CHAINS = {
  baseSepolia: { chainId: 84532, rpcVar: "BASE_SEPOLIA", usdc: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", cctpDomain: 6 },
  ethereumSepolia: { chainId: 11155111, rpcVar: "ETHEREUM_SEPOLIA", usdc: "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238", cctpDomain: 0 },
};

// 一次性金鑰的角色
const EPHEMERAL = ["sender", "solver", "user", "provider", "user2"];

function norm(key) {
  return key.startsWith("0x") ? key : "0x" + key;
}

function loadFoundryEnv() {
  if (!fs.existsSync(FOUNDRY_ENV)) throw new Error("foundry/.env 不存在");
  return dotenv.parse(fs.readFileSync(FOUNDRY_ENV));
}

/** 讀取（必要時產生）一次性測試金鑰 */
function loadEphemeralKeys({ create = false } = {}) {
  let keys = {};
  if (fs.existsSync(KEYS_FILE)) keys = dotenv.parse(fs.readFileSync(KEYS_FILE));
  let changed = false;
  for (const role of EPHEMERAL) {
    const name = `TESTNET_${role.toUpperCase()}_KEY`;
    if (!keys[name]) {
      if (!create) throw new Error(`${path.basename(KEYS_FILE)} 缺少 ${name}；先執行 scripts/testnet/setup-env.js`);
      keys[name] = ethers.Wallet.createRandom().privateKey;
      changed = true;
    }
  }
  if (changed) {
    const body =
      "# 本機產生的一次性測試網金鑰（只用於 Base Sepolia／Ethereum Sepolia）。不要提交、不要用於主網。\n" +
      Object.entries(keys)
        .map(([k, v]) => `${k}=${v}`)
        .join("\n") +
      "\n";
    fs.writeFileSync(KEYS_FILE, body, { mode: 0o600 });
  }
  return keys;
}

/**
 * 全部角色的私鑰（僅供程式內使用）
 * @returns {Record<string,string>} owner、withdrawSigner、attestationSigner、sender、solver、user、provider、user2
 */
function loadRoleKeys(opts) {
  const f = loadFoundryEnv();
  const e = loadEphemeralKeys(opts);
  for (const k of ["PRIVATE_KEY_SHOOL_1", "PRIVATE_KEY_SHOOL_2", "PRIVATE_KEY_SHOOL_3"]) {
    if (!f[k]) throw new Error(`foundry/.env 缺少 ${k}`);
  }
  return {
    owner: norm(f.PRIVATE_KEY_SHOOL_1),
    withdrawSigner: norm(f.PRIVATE_KEY_SHOOL_2),
    attestationSigner: norm(f.PRIVATE_KEY_SHOOL_3),
    sender: e.TESTNET_SENDER_KEY,
    solver: e.TESTNET_SOLVER_KEY,
    user: e.TESTNET_USER_KEY,
    provider: e.TESTNET_PROVIDER_KEY,
    user2: e.TESTNET_USER2_KEY,
  };
}

function addressesOf(keys) {
  return Object.fromEntries(Object.entries(keys).map(([k, v]) => [k, new ethers.Wallet(v).address]));
}

function rpcUrl(chain) {
  const url = loadFoundryEnv()[CHAINS[chain].rpcVar];
  if (!url) throw new Error(`foundry/.env 缺少 ${CHAINS[chain].rpcVar}`);
  return url;
}

function provider(chain) {
  // batchMaxCount: 1 —— 公開 RPC 節流時，合併的請求會整批失敗；逐筆送出才能由 ethers 依 429 退避重試
  return new ethers.JsonRpcProvider(rpcUrl(chain), CHAINS[chain].chainId, { staticNetwork: true, batchMaxCount: 1 });
}

function manifestPath(chainId) {
  return path.join(FOUNDRY, "deployments", `${chainId}.json`);
}

module.exports = { BACKEND, FOUNDRY, KEYS_FILE, CHAINS, loadFoundryEnv, loadEphemeralKeys, loadRoleKeys, addressesOf, rpcUrl, provider, manifestPath };
