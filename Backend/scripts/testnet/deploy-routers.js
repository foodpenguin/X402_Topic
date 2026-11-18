#!/usr/bin/env node
// scripts/testnet/deploy-routers.js
// 以 foundry/script/DeployRouters.s.sol 部署入金周邊合約（規格 v3 §13、§14）：
//   Base Sepolia（84532）                目標鏈的 DepositRouter：Gasless 入金、同鏈 Zap
//   Ethereum Sepolia（11155111）          來源鏈的 SourceRouter：Gasless 跨鏈燒毀、跨鏈 Zap
//   Arbitrum Sepolia（421614）            同上（多條來源鏈；規格 v3 §12.10）
// **會送出鏈上交易**；只允許這些測試網。輸出會濾掉私鑰與 RPC 網址。
// 合約都不可升級、沒有 owner，也不需要任何 Vault 角色；部署者在部署後對它們沒有任何權限。
//
//   node scripts/testnet/deploy-routers.js --check [--source <鏈>]   唯讀：核對 Uniswap v3 的合約與 WETH/USDC 池
//   node scripts/testnet/deploy-routers.js [--source <鏈>]           部署 DepositRouter 與該來源鏈的 SourceRouter
//                                                                    （已有 manifest 的會略過；加 --force 重新部署）
//   node scripts/testnet/deploy-routers.js --only deposit|source [--source arbitrumSepolia]
//   --source        來源鏈名稱或 chainId（ethereumSepolia、arbitrumSepolia）；預設 ethereumSepolia
//   --gas-multiplier N  直接指定 forge 的 --gas-estimate-multiplier（百分比，例如 800）；省略時先模擬，
//                   以節點的 eth_estimateGas 算出（forge 的本機模擬會低估；見 forge-deploy.js）
//
// manifest 寫到 foundry/deployments/<chainId>.{deposit,source}-router.json。廣播後以交易收據確認合約位址有程式碼，
// deployBlock 改為收據的區塊號（Arbitrum 上 EVM 的 block.number 是近似的 L1 區塊號，不能用）；確認失敗時刪除 manifest。
// Uniswap v3 的位址取自 Uniswap 的部署文件，並在送交易前以鏈上讀取核對（factory、WETH9、池是否存在）。

"use strict";

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { ethers } = require("ethers");
const { FOUNDRY, CHAINS, SOURCE_CHAINS, chainByName, loadRoleKeys, rpcUrl, provider, manifestPath } = require("./lib");
const { deployWithForge } = require("./forge-deploy");
const { shortMessage } = require("../../sdk/common/redact");

const TOKEN_MESSENGER = "0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA"; // Circle TokenMessengerV2（兩條測試網位址相同）
const UNISWAP = {
  baseSepolia: {
    swapRouter: "0x94cC0AaC535CCDB3C01d6787D6413C739ae12bc4",
    factory: "0x4752ba5DBc23f44D87826276BF6Fd6b1C372aD24",
    quoter: "0xC5290058841028F1614F3A6F0F5816cAd0df5E27",
    weth: "0x4200000000000000000000000000000000000006",
  },
  ethereumSepolia: {
    swapRouter: "0x3bFA4769FB09eefC5a80d6E87c3B9C650f7Ae48E",
    factory: "0x0227628f3F023bb0B980b67D528571c95c6DaC1c",
    quoter: "0xEd1f6473345F45b75F8179591dd5bA1888cf2FB3",
    weth: "0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14",
  },
  // SwapRouter02／QuoterV2／Factory 取自 Uniswap 文件；WETH 由 SwapRouter02.WETH9() 讀出（checkDex 每次再核對）
  arbitrumSepolia: {
    swapRouter: "0x101F443B4d1b059569D643917553c771E1b9663E",
    factory: "0x248AB79Bbb9bC29bB72f7Cd42F17e054Fc40188e",
    quoter: "0x2779a0CC1c3e0E44D2542EC3e79e3864Ae93Ef0B",
    weth: "0x980B62Da83eFf3D4576C647993b0c1D7faf17c73",
  },
};
const FEE_TIERS = [100, 500, 3000, 10000];
const PERIPHERY_ABI = ["function factory() view returns (address)", "function WETH9() view returns (address)"];
const FACTORY_ABI = ["function getPool(address,address,uint24) view returns (address)"];
const ERC20_ABI = ["function balanceOf(address) view returns (uint256)"];

const routerManifest = (chainId, kind) => path.join(FOUNDRY, "deployments", `${chainId}.${kind}-router.json`);
const xManifestPath = (chainId) => path.join(FOUNDRY, "deployments", `${chainId}.crosschain.json`);
const eq = (a, b) => ethers.getAddress(a) === ethers.getAddress(b);

/** 唯讀核對 Uniswap 的合約與 WETH/USDC 池 */
async function checkDex(chainName) {
  const chain = CHAINS[chainName];
  const u = UNISWAP[chainName];
  const p = provider(chainName);
  try {
    const chainId = Number(await p.send("eth_chainId", []));
    if (chainId !== chain.chainId) throw new Error(`${chainName} RPC chainId 為 ${chainId}，預期 ${chain.chainId}；中止`);
    const problems = [];
    for (const k of ["swapRouter", "factory", "quoter", "weth"]) {
      if ((await p.getCode(u[k])) === "0x") problems.push(`${k} ${u[k]} 沒有合約`);
    }
    if (problems.length === 0) {
      for (const k of ["swapRouter", "quoter"]) {
        const c = new ethers.Contract(u[k], PERIPHERY_ABI, p);
        if (!eq(await c.factory(), u.factory)) problems.push(`${k} 的 factory 不是 ${u.factory}`);
        if (!eq(await c.WETH9(), u.weth)) problems.push(`${k} 的 WETH9 不是 ${u.weth}`);
      }
    }
    const pools = [];
    if (problems.length === 0) {
      const factory = new ethers.Contract(u.factory, FACTORY_ABI, p);
      const usdc = new ethers.Contract(chain.usdc, ERC20_ABI, p);
      for (const fee of FEE_TIERS) {
        const pool = await factory.getPool(u.weth, chain.usdc, fee);
        if (pool !== ethers.ZeroAddress) pools.push({ fee, pool, usdc: ethers.formatUnits(await usdc.balanceOf(pool), 6) });
      }
      if (pools.length === 0) problems.push("沒有任何 WETH/USDC 池");
    }
    if (problems.length > 0) throw new Error(`${chainName} 的 Uniswap 核對失敗:\n  - ${problems.join("\n  - ")}`);
    return { chainId, ...u, wethUsdcPools: pools };
  } finally {
    p.destroy();
  }
}

function arg(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : null;
}

/** manifest 指向的位址有沒有程式碼（較早的腳本在交易失敗時也會留下 manifest；這種 manifest 不算已部署） */
async function hasCode(chainName, address) {
  if (!address || !ethers.isAddress(address)) return false;
  const p = provider(chainName);
  try {
    const code = await p.getCode(address);
    if (code === "0x") console.error(`[deploy-routers] 既有的 manifest 指向 ${address}，但該位址沒有程式碼：重新部署`);
    return code !== "0x";
  } finally {
    p.destroy();
  }
}

function deploy(target, chainName, key, env, manifestFile, addressField, gasMultiplier) {
  return deployWithForge({
    foundryDir: FOUNDRY,
    target,
    rpcUrl: rpcUrl(chainName),
    chainId: CHAINS[chainName].chainId,
    key,
    env,
    manifestFile,
    addressField,
    gasMultiplier,
  });
}

async function main() {
  const only = arg("--only");
  if (only && !["deposit", "source"].includes(only)) throw new Error("--only 必須是 deposit 或 source");
  const force = process.argv.includes("--force");
  const sourceName = chainByName(arg("--source") || "ethereumSepolia");
  if (!SOURCE_CHAINS.includes(sourceName) || !UNISWAP[sourceName]) throw new Error(`${sourceName} 不是支援的來源鏈（${SOURCE_CHAINS.join(", ")}）`);
  const gm = arg("--gas-multiplier");
  const gasMultiplier = gm === null ? null : Number(gm);
  if (gm !== null && !(Number.isInteger(gasMultiplier) && gasMultiplier >= 100)) throw new Error("--gas-multiplier 必須是 >= 100 的整數（百分比）");
  const dex = {};
  if (only !== "source") dex.baseSepolia = await checkDex("baseSepolia");
  if (only !== "deposit") dex[sourceName] = await checkDex(sourceName);
  if (process.argv.includes("--check")) return console.log(JSON.stringify({ ok: true, uniswap: dex }, null, 2));

  const base = CHAINS.baseSepolia;
  const src = CHAINS[sourceName];
  const coreFile = manifestPath(base.chainId);
  if (!fs.existsSync(coreFile)) throw new Error("尚未部署核心合約：先執行 node scripts/testnet/deploy.js");
  const core = JSON.parse(fs.readFileSync(coreFile, "utf8"));
  const keys = loadRoleKeys();
  const out = { vault: core.contracts.vault };

  if (only !== "source") {
    const file = routerManifest(base.chainId, "deposit");
    const existing = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
    if (existing && !force && eq(existing.vault, core.contracts.vault) && (await hasCode("baseSepolia", existing.depositRouter))) {
      out.depositRouter = { skipped: "manifest already exists for this Vault", ...JSON.parse(fs.readFileSync(file, "utf8")) };
    } else {
      const u = UNISWAP.baseSepolia;
      const r = await deploy(
        "script/DeployRouters.s.sol:DeployDepositRouter",
        "baseSepolia",
        keys.owner,
        { VAULT: core.contracts.vault, SWAP_ROUTER: u.swapRouter, WETH: u.weth, QUOTER: u.quoter },
        file,
        "depositRouter",
        gasMultiplier
      );
      out.depositRouter = { ...r.manifest, gasMultiplier: r.gasMultiplier, gasEstimate: r.gasEstimate, gasUsed: r.gasUsed, forgeSummary: r.forgeSummary };
    }
  }

  if (only !== "deposit") {
    if (!fs.existsSync(xManifestPath(base.chainId))) throw new Error("尚未部署 Solver：先執行 node scripts/testnet/deploy-solver.js");
    const x = JSON.parse(fs.readFileSync(xManifestPath(base.chainId), "utf8"));
    if (!eq(x.contracts.vault, core.contracts.vault)) throw new Error("跨鏈 manifest 的 Vault 與核心 manifest 不同；先重新部署 Solver");
    const file = routerManifest(src.chainId, "source");
    const existing = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
    if (existing && !force && eq(existing.destinationSolver, x.contracts.solver) && (await hasCode(sourceName, existing.sourceRouter))) {
      out.sourceRouter = { skipped: "manifest already exists for this Solver", ...JSON.parse(fs.readFileSync(file, "utf8")) };
    } else {
      const u = UNISWAP[sourceName];
      const r = await deploy(
        "script/DeployRouters.s.sol:DeploySourceRouter",
        sourceName,
        keys.owner,
        {
          USDC: src.usdc,
          TOKEN_MESSENGER,
          DESTINATION_DOMAIN: String(base.cctpDomain),
          DESTINATION_SOLVER: x.contracts.solver,
          SWAP_ROUTER: u.swapRouter,
          WETH: u.weth,
          QUOTER: u.quoter,
        },
        file,
        "sourceRouter",
        gasMultiplier
      );
      out.sourceRouter = { ...r.manifest, gasMultiplier: r.gasMultiplier, gasEstimate: r.gasEstimate, gasUsed: r.gasUsed, forgeSummary: r.forgeSummary };
      out.next = `在 Backend/.env 設定 CROSSCHAIN_SOURCE_${src.chainId}_ROUTER_MANIFEST=../foundry/deployments/${src.chainId}.source-router.json（或重跑 setup-env.js）；Solver 也必須已登記 domain ${src.cctpDomain}（deploy-solver.js --add-source ${sourceName}）`;
    }
  }
  console.log(JSON.stringify(out, null, 2));
}

main().catch((e) => {
  console.error(JSON.stringify({ error: shortMessage(e) }));
  process.exit(1);
});
