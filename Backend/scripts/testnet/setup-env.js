#!/usr/bin/env node
// scripts/testnet/setup-env.js
// 產生一次性測試金鑰（若尚未存在）並寫出 Base Sepolia 用的 Backend/.env。
// 只寫本機、被 git 忽略的檔案；不送任何交易。輸出只含地址，不含私鑰。
// 已部署跨鏈模組（foundry/deployments/84532.crosschain.json 存在）時，一併寫入跨鏈設定（多來源鏈格式，規格 v3 §12.10）：
// 來源鏈依 lib.js 的 SOURCE_CHAINS（Ethereum Sepolia、Arbitrum Sepolia），只寫入「Solver 合約已登記其 domain」
// 且 foundry/.env 有該鏈 RPC 的來源鏈（唯讀查詢 getRemoteTokenMessenger；未登記的會列在輸出的 skipped）。
// 各來源鏈掃描的起始區塊為首次寫入該鏈時的區塊（之後重跑會保留；舊格式的 CROSSCHAIN_SOURCE_START_BLOCK 視為 Ethereum Sepolia 的值）。
//
// 已部署周邊合約（84532.deposit-router.json、<來源鏈>.source-router.json）時，寫入其 manifest 並啟用 Gasless 代送。
// 資料庫名稱帶有核心合約的部署區塊：重新部署後自然換成新的資料庫，舊部署的資料庫原樣保留。
//
//   node scripts/testnet/setup-env.js
//   node scripts/testnet/setup-env.js --new-deployment   重新部署後使用：來源鏈的掃描起點重設為目前的區塊

"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const dotenv = require("dotenv");
const { ethers } = require("ethers");
const { BACKEND, FOUNDRY, CHAINS, SOURCE_CHAINS, loadRoleKeys, addressesOf, loadFoundryEnv, rpcUrl, provider } = require("./lib");
const { shortMessage } = require("../../sdk/common/redact");

const SOLVER_ABI = ["function getRemoteTokenMessenger(uint32) view returns (bytes32)"];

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
  const sourceStart = {}; // chainId → 起始區塊（字串）
  if (fs.existsSync(ENV_FILE)) {
    const old = dotenv.parse(fs.readFileSync(ENV_FILE));
    if (old.X402_TESTNET_ENV === "1" && old.ADMIN_API_KEY) admin = old.ADMIN_API_KEY;
    if (old.X402_TESTNET_ENV === "1" && !process.argv.includes("--new-deployment")) {
      // 舊格式（單一來源）的起點屬於 Ethereum Sepolia
      if (old.CROSSCHAIN_SOURCE_START_BLOCK) sourceStart[CHAINS.ethereumSepolia.chainId] = old.CROSSCHAIN_SOURCE_START_BLOCK;
      for (const name of SOURCE_CHAINS) {
        const v = old[`CROSSCHAIN_SOURCE_${CHAINS[name].chainId}_START_BLOCK`];
        if (v) sourceStart[CHAINS[name].chainId] = v;
      }
    }
  }

  const xManifest = path.join(FOUNDRY, "deployments", CHAINS.baseSepolia.chainId + ".crosschain.json");
  const depositRouter = path.join(FOUNDRY, "deployments", CHAINS.baseSepolia.chainId + ".deposit-router.json");
  const sourceRouterFile = (chainId) => path.join(FOUNDRY, "deployments", chainId + ".source-router.json");
  const crosschain = [];
  const sources = []; // 寫入的來源鏈
  const skipped = [];
  if (fs.existsSync(xManifest)) {
    const xm = JSON.parse(fs.readFileSync(xManifest, "utf8"));
    const foundryEnv = loadFoundryEnv();
    // 唯讀：Solver 合約登記了哪些來源 domain（未登記的來源鏈寫進設定會讓 Gateway 拒絕啟動）
    const dst = provider("baseSepolia");
    const solver = new ethers.Contract(xm.contracts.solver, SOLVER_ABI, dst);
    try {
      for (const name of SOURCE_CHAINS) {
        const c = CHAINS[name];
        if (!foundryEnv[c.rpcVar]) {
          skipped.push({ chain: name, reason: `foundry/.env 沒有 ${c.rpcVar}` });
          continue;
        }
        const remote = await solver.getRemoteTokenMessenger(c.cctpDomain);
        if (BigInt(remote) === 0n) {
          skipped.push({ chain: name, reason: `Solver 沒有登記 domain ${c.cctpDomain}（先執行 deploy-solver.js --add-source ${name}）` });
          continue;
        }
        sources.push(name);
      }
    } finally {
      dst.destroy();
    }
    for (const name of sources) {
      const c = CHAINS[name];
      if (sourceStart[c.chainId] === undefined) {
        const p = provider(name);
        sourceStart[c.chainId] = String(await p.getBlockNumber());
        p.destroy();
      }
    }
    if (sources.length > 0) {
      crosschain.push(
        "# 跨鏈入金：" + sources.map((n) => CHAINS[n].name).join("、") + " → Base Sepolia（Circle CCTP V2 ＋ 白名單 Solver；規格 v3 §12.10）",
        "CROSSCHAIN_MANIFEST=../foundry/deployments/" + CHAINS.baseSepolia.chainId + ".crosschain.json",
        "CROSSCHAIN_SOURCES=" + sources.map((n) => CHAINS[n].chainId).join(","),
        "CCTP_ATTESTATION_API=https://iris-api-sandbox.circle.com",
        "SOLVER_KEY=" + keys.solver,
        // 測試網的流動性只有數十 USDC：單筆與總墊付額都壓低
        "SOLVER_MAX_AMOUNT=10000000",
        "SOLVER_MAX_PENDING=25000000"
      );
      for (const name of sources) {
        const c = CHAINS[name];
        const pre = `CROSSCHAIN_SOURCE_${c.chainId}_`;
        crosschain.push(
          `# 來源鏈 ${c.name}（CCTP domain ${c.cctpDomain}）`,
          `${pre}NAME=${c.name}`,
          `${pre}RPC_URL=${rpcUrl(name)}`,
          `${pre}USDC=${c.usdc}`,
          `${pre}DOMAIN=${c.cctpDomain}`,
          `${pre}START_BLOCK=${sourceStart[c.chainId]}`,
          `${pre}CONFIRMATIONS=${c.confirmations}`,
          `${pre}BLOCK_SECONDS=${c.blockSeconds}`,
          `${pre}MAX_RANGE=2000`,
          `${pre}EXPLORER=${c.explorer}`
        );
        const rf = sourceRouterFile(c.chainId);
        if (fs.existsSync(depositRouter) && fs.existsSync(rf)) {
          const rm = JSON.parse(fs.readFileSync(rf, "utf8"));
          if (String(rm.destinationSolver).toLowerCase() === String(xm.contracts.solver).toLowerCase()) {
            crosschain.push(`${pre}ROUTER_MANIFEST=../foundry/deployments/${c.chainId}.source-router.json`);
          } else {
            skipped.push({ chain: name, router: true, reason: "source-router manifest 屬於另一個 Solver" });
          }
        }
      }
      crosschain.push("");
    }
  }

  // 周邊合約（Gasless 代送與 Zap）
  const routers = [];
  if (fs.existsSync(depositRouter)) {
    routers.push(
      "# 入金周邊合約：Gasless 代送與原子化 Zap（來源鏈的 SourceRouter 在上面各來源鏈的 *_ROUTER_MANIFEST）",
      "DEPOSIT_ROUTER_MANIFEST=../foundry/deployments/" + CHAINS.baseSepolia.chainId + ".deposit-router.json",
      "GASLESS_ENABLED=true",
      // 來源鏈的代送者使用結算送出者的同一個地址；需要該地址在各來源鏈有 ETH（scripts/testnet/fund.js --chain <來源鏈>）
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
        crosschain:
          crosschain.length > 0
            ? {
                sources: sources.map((n) => ({
                  chain: n,
                  chainId: CHAINS[n].chainId,
                  startBlock: Number(sourceStart[CHAINS[n].chainId]),
                  sourceRouter: crosschain.some((l) => l.startsWith(`CROSSCHAIN_SOURCE_${CHAINS[n].chainId}_ROUTER_MANIFEST=`)),
                })),
                skipped,
              }
            : null,
        routers: { depositRouter: fs.existsSync(depositRouter), gasless: routers.length > 0 },
        addresses: addrs,
      },
      null,
      2
    )
  );
}

main().catch((e) => {
  console.error(JSON.stringify({ error: shortMessage(e) }));
  process.exit(1);
});
