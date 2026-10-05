#!/usr/bin/env node
// scripts/testnet/deploy-routers.js
// 以 foundry/script/DeployRouters.s.sol 部署入金周邊合約（規格 v3 §13、§14）：
//   Base Sepolia（84532）       DepositRouter：Gasless 入金、同鏈 Zap
//   Ethereum Sepolia（11155111） SourceRouter：Gasless 跨鏈燒毀、跨鏈 Zap
// **會送出鏈上交易**；只允許這兩條測試網。輸出會濾掉私鑰與 RPC 網址。
// 兩個合約都不可升級、沒有 owner，也不需要任何 Vault 角色；部署者在部署後對它們沒有任何權限。
//
//   node scripts/testnet/deploy-routers.js --check     唯讀：核對 Uniswap v3 的合約與 WETH/USDC 池
//   node scripts/testnet/deploy-routers.js             兩條鏈都部署（已有 manifest 的那條會略過；加 --force 重新部署）
//   node scripts/testnet/deploy-routers.js --only deposit|source
//
// Uniswap v3 的位址取自 Uniswap 的部署文件，並在送交易前以鏈上讀取核對（factory、WETH9、池是否存在）。

"use strict";

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { ethers } = require("ethers");
const { FOUNDRY, CHAINS, loadRoleKeys, rpcUrl, provider, manifestPath } = require("./lib");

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

function forge(target, chainName, key, env) {
  const url = rpcUrl(chainName);
  const r = spawnSync("forge", ["script", target, "--rpc-url", url, "--broadcast", "--private-key", key, "--slow"], {
    cwd: FOUNDRY,
    env: { ...process.env, FOUNDRY_DISABLE_NIGHTLY_WARNING: "1", ...env },
    encoding: "utf8",
    shell: process.platform === "win32",
    maxBuffer: 32 * 1024 * 1024,
  });
  const redact = (s) => String(s || "").split(key).join("<redacted-key>").split(key.slice(2)).join("<redacted-key>").split(url).join("<rpc>");
  const out = redact(r.stdout) + redact(r.stderr);
  if (r.status !== 0) {
    console.error(out.split(/\r?\n/).slice(-40).join("\n"));
    process.exit(1);
  }
  return out.split(/\r?\n/).filter((l) => /ONCHAIN EXECUTION COMPLETE|Paid:|Total Paid/.test(l)).slice(-3);
}

async function main() {
  const only = process.argv.includes("--only") ? process.argv[process.argv.indexOf("--only") + 1] : null;
  const force = process.argv.includes("--force");
  const dex = { baseSepolia: await checkDex("baseSepolia"), ethereumSepolia: await checkDex("ethereumSepolia") };
  if (process.argv.includes("--check")) return console.log(JSON.stringify({ ok: true, uniswap: dex }, null, 2));

  const base = CHAINS.baseSepolia;
  const src = CHAINS.ethereumSepolia;
  const coreFile = manifestPath(base.chainId);
  if (!fs.existsSync(coreFile)) throw new Error("尚未部署核心合約：先執行 node scripts/testnet/deploy.js");
  const core = JSON.parse(fs.readFileSync(coreFile, "utf8"));
  const keys = loadRoleKeys();
  const out = { vault: core.contracts.vault };

  if (only !== "source") {
    const file = routerManifest(base.chainId, "deposit");
    if (fs.existsSync(file) && !force && eq(JSON.parse(fs.readFileSync(file, "utf8")).vault, core.contracts.vault)) {
      out.depositRouter = { skipped: "manifest already exists for this Vault", ...JSON.parse(fs.readFileSync(file, "utf8")) };
    } else {
      const u = UNISWAP.baseSepolia;
      const summary = forge("script/DeployRouters.s.sol:DeployDepositRouter", "baseSepolia", keys.owner, {
        VAULT: core.contracts.vault,
        SWAP_ROUTER: u.swapRouter,
        WETH: u.weth,
        QUOTER: u.quoter,
      });
      out.depositRouter = { ...JSON.parse(fs.readFileSync(file, "utf8")), forgeSummary: summary };
    }
  }

  if (only !== "deposit") {
    if (!fs.existsSync(xManifestPath(base.chainId))) throw new Error("尚未部署 Solver：先執行 node scripts/testnet/deploy-solver.js");
    const x = JSON.parse(fs.readFileSync(xManifestPath(base.chainId), "utf8"));
    if (!eq(x.contracts.vault, core.contracts.vault)) throw new Error("跨鏈 manifest 的 Vault 與核心 manifest 不同；先重新部署 Solver");
    const file = routerManifest(src.chainId, "source");
    if (fs.existsSync(file) && !force && eq(JSON.parse(fs.readFileSync(file, "utf8")).destinationSolver, x.contracts.solver)) {
      out.sourceRouter = { skipped: "manifest already exists for this Solver", ...JSON.parse(fs.readFileSync(file, "utf8")) };
    } else {
      const u = UNISWAP.ethereumSepolia;
      const summary = forge("script/DeployRouters.s.sol:DeploySourceRouter", "ethereumSepolia", keys.owner, {
        USDC: src.usdc,
        TOKEN_MESSENGER,
        DESTINATION_DOMAIN: String(base.cctpDomain),
        DESTINATION_SOLVER: x.contracts.solver,
        SWAP_ROUTER: u.swapRouter,
        WETH: u.weth,
        QUOTER: u.quoter,
      });
      out.sourceRouter = { ...JSON.parse(fs.readFileSync(file, "utf8")), forgeSummary: summary };
    }
  }
  console.log(JSON.stringify(out, null, 2));
}

main().catch((e) => {
  console.error(JSON.stringify({ error: e.shortMessage || e.message }));
  process.exit(1);
});
