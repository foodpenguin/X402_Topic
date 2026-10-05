#!/usr/bin/env node
// scripts/testnet/setup-env.js
// 產生一次性測試金鑰（若尚未存在）並寫出 Base Sepolia 用的 Backend/.env。
// 只寫本機、被 git 忽略的檔案；不送任何交易。輸出只含地址，不含私鑰。
// 已部署跨鏈模組（foundry/deployments/84532.crosschain.json 存在）時，一併寫入跨鏈設定：
// 來源鏈為 Ethereum Sepolia，來源鏈掃描的起始區塊為首次執行當下的區塊（之後重跑會保留）。
//
// 已部署周邊合約（84532.deposit-router.json、11155111.source-router.json）時，寫入其 manifest 並啟用 Gasless 代送。
// 資料庫名稱帶有核心合約的部署區塊：重新部署後自然換成新的資料庫，舊部署的資料庫原樣保留。
//
//   node scripts/testnet/setup-env.js
//   node scripts/testnet/setup-env.js --new-deployment   重新部署後使用：來源鏈的掃描起點重設為目前的區塊

"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const dotenv = require("dotenv");
const { BACKEND, FOUNDRY, CHAINS, loadRoleKeys, addressesOf, rpcUrl, provider } = require("./lib");

const ENV_FILE = path.join(BACKEND, ".env");
const PG_BASE = process.env.TEST_PG_ADMIN_URL || "postgresql://x402_test:x402_test_local_only@127.0.0.1:55432";
const coreManifestFile = path.join(FOUNDRY, "deployments", CHAINS.baseSepolia.chainId + ".json");
// 第一次部署（部署區塊 47659833）沿用原本的資料庫名稱；之後的部署各用自己的資料庫
const FIRST_DEPLOY_BLOCK = 47659833;
function dbName() {
  if (!fs.existsSync(coreManifestFile)) return "x402_base_sepolia";
  const block = Number(JSON.parse(fs.readFileSync(coreManifestFile, "utf8")).deployBlock);
  return block === FIRST_DEPLOY_BLOCK ? "x402_base_sepolia" : "x402_base_sepolia_" + block;
}
const DB_NAME = dbName();

async function main() {
  const keys = loadRoleKeys({ create: true });
  const addrs = addressesOf(keys);

  // 保留既有的 ADMIN_API_KEY 與來源鏈起始區塊（若這份 .env 已是本腳本產生的）
  let admin = crypto.randomBytes(24).toString("hex");
  let sourceStart = null;
  if (fs.existsSync(ENV_FILE)) {
    const old = dotenv.parse(fs.readFileSync(ENV_FILE));
    if (old.X402_TESTNET_ENV === "1" && old.ADMIN_API_KEY) admin = old.ADMIN_API_KEY;
    if (old.X402_TESTNET_ENV === "1" && old.CROSSCHAIN_SOURCE_START_BLOCK && !process.argv.includes("--new-deployment")) {
      sourceStart = old.CROSSCHAIN_SOURCE_START_BLOCK;
    }
  }

  const xManifest = path.join(FOUNDRY, "deployments", CHAINS.baseSepolia.chainId + ".crosschain.json");
  const crosschain = [];
  if (fs.existsSync(xManifest)) {
    if (sourceStart === null) {
      const p = provider("ethereumSepolia");
      sourceStart = String(await p.getBlockNumber());
      p.destroy();
    }
    crosschain.push(
      "# 跨鏈入金：Ethereum Sepolia → Base Sepolia（Circle CCTP V2 ＋ 白名單 Solver）",
      "CROSSCHAIN_MANIFEST=../foundry/deployments/" + CHAINS.baseSepolia.chainId + ".crosschain.json",
      "CROSSCHAIN_SOURCE_CHAIN_ID=" + CHAINS.ethereumSepolia.chainId,
      "CROSSCHAIN_SOURCE_NAME=Ethereum Sepolia",
      "CROSSCHAIN_SOURCE_RPC_URL=" + rpcUrl("ethereumSepolia"),
      "CROSSCHAIN_SOURCE_USDC=" + CHAINS.ethereumSepolia.usdc,
      "CROSSCHAIN_SOURCE_START_BLOCK=" + sourceStart,
      "CROSSCHAIN_SOURCE_CONFIRMATIONS=2",
      "CROSSCHAIN_SOURCE_MAX_RANGE=2000",
      "CCTP_ATTESTATION_API=https://iris-api-sandbox.circle.com",
      "SOLVER_KEY=" + keys.solver,
      // 測試網的流動性只有數十 USDC：單筆與總墊付額都壓低
      "SOLVER_MAX_AMOUNT=10000000",
      "SOLVER_MAX_PENDING=25000000",
      ""
    );
  }

  // 周邊合約（Gasless 代送與 Zap）
  const routers = [];
  const depositRouter = path.join(FOUNDRY, "deployments", CHAINS.baseSepolia.chainId + ".deposit-router.json");
  const sourceRouter = path.join(FOUNDRY, "deployments", CHAINS.ethereumSepolia.chainId + ".source-router.json");
  if (fs.existsSync(depositRouter)) {
    routers.push(
      "# 入金周邊合約：Gasless 代送與原子化 Zap",
      "DEPOSIT_ROUTER_MANIFEST=../foundry/deployments/" + CHAINS.baseSepolia.chainId + ".deposit-router.json"
    );
    if (fs.existsSync(sourceRouter) && crosschain.length > 0) {
      routers.push("SOURCE_ROUTER_MANIFEST=../foundry/deployments/" + CHAINS.ethereumSepolia.chainId + ".source-router.json");
    }
    routers.push(
      "GASLESS_ENABLED=true",
      // 來源鏈（Ethereum Sepolia）的代送者使用結算送出者的同一個地址；需要該地址在來源鏈有 ETH（scripts/testnet/fund.js --chain ethereumSepolia）
      "GASLESS_DEPOSIT_MIN_FEE=10000",
      "GASLESS_BURN_MIN_FEE=50000",
      // Base Sepolia 的 WETH/USDC 池只有 0.3% 這一檔有流動性；報價仍會逐檔嘗試
      "ZAP_FEE_TIERS=500,3000,100,10000",
      ""
    );
  }

  const lines = [
    "# 由 scripts/testnet/setup-env.js 產生：Base Sepolia 測試網用。含測試金鑰，不要提交。",
    "X402_TESTNET_ENV=1",
    "NODE_ENV=development",
    "PORT=3001",
    "PUBLIC_URL=http://localhost:3001",
    "CORS_ORIGINS=http://localhost:3000,http://127.0.0.1:3000",
    `DATABASE_URL=${PG_BASE}/${DB_NAME}`,
    "REDIS_URL=redis://127.0.0.1:56379/15",
    `RPC_URL=${rpcUrl("baseSepolia")}`,
    "DEPLOYMENT_MANIFEST=../foundry/deployments/84532.json",
    `WITHDRAW_SIGNER_KEY=${keys.withdrawSigner}`,
    `ATTESTATION_SIGNER_KEY=${keys.attestationSigner}`,
    `SETTLEMENT_POSTER_KEY=${keys.sender}`,
    `ADMIN_API_KEY=${admin}`,
    "INDEXER_FINALITY=safe",
    "INDEXER_POLL_MS=5000",
    "INDEXER_MAX_RANGE=2000",
    // Base Sepolia 的 safe 區塊落後 head 約 230 個區塊（約 8 分鐘）；Indexer 追上 safe 即視為同步
    "INDEXER_LAG_TOLERANCE=10",
    "INDEXER_STALE_MS=120000",
    // 公開 RPC 有流量限制：逐筆送出，遇 429 由 ethers 退避重試（合併的請求在節流時會整批失敗）
    "RPC_BATCH_MAX_COUNT=1",
    "",
    ...crosschain,
    ...routers,
  ];
  fs.writeFileSync(ENV_FILE, lines.join("\n"), { mode: 0o600 });

  console.log(
    JSON.stringify(
      {
        wrote: ["Backend/.env", "Backend/.env.testnet-keys"],
        database: DB_NAME,
        chain: CHAINS.baseSepolia.chainId,
        crosschain: crosschain.length > 0 ? { sourceChain: CHAINS.ethereumSepolia.chainId, sourceStartBlock: Number(sourceStart) } : null,
        routers: { depositRouter: fs.existsSync(depositRouter), sourceRouter: fs.existsSync(sourceRouter) && crosschain.length > 0, gasless: routers.length > 0 },
        addresses: addrs,
      },
      null,
      2
    )
  );
}

main().catch((e) => {
  console.error(JSON.stringify({ error: e.shortMessage || e.message }));
  process.exit(1);
});
