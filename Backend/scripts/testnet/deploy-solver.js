#!/usr/bin/env node
// scripts/testnet/deploy-solver.js
// 以 foundry/script/DeploySolver.s.sol 把跨鏈入金的 Solver 合約部署到 Base Sepolia（84532），
// 對著既有的 Vault（foundry/deployments/84532.json）。**會送出鏈上交易**；輸出會濾掉私鑰與 RPC 網址。
// 不授予任何 Vault 角色。來源鏈為 Ethereum Sepolia（CCTP domain 0）。
//
//   node scripts/testnet/deploy-solver.js                部署（已有跨鏈 manifest 時拒絕；加 --force 重新部署）
//   node scripts/testnet/deploy-solver.js --liquidity 25 參考 Solver 存入流動性（USDC；可重複執行，補到目標值）
//   node scripts/testnet/deploy-solver.js --check        只做唯讀檢查（Circle 合約的 domain 與對應關係）
//
// Circle CCTP V2 的合約位址取自 Circle 文件，並在送交易前以鏈上讀取核對（localDomain、對端 TokenMessenger）。

"use strict";

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { ethers } = require("ethers");
const { FOUNDRY, CHAINS, loadRoleKeys, addressesOf, rpcUrl, provider, manifestPath } = require("./lib");

const CCTP = {
  tokenMessenger: "0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA", // TokenMessengerV2（兩條測試網位址相同）
  messageTransmitter: "0xE737e5cEBEEBa77EFE34D4aa090756590b1CE275", // MessageTransmitterV2
};
const MT_ABI = ["function localDomain() view returns (uint32)"];
const TM_ABI = ["function remoteTokenMessengers(uint32) view returns (bytes32)", "function localMessageTransmitter() view returns (address)"];
const ERC20 = ["function balanceOf(address) view returns (uint256)", "function approve(address,uint256) returns (bool)", "function allowance(address,address) view returns (uint256)"];
const SOLVER_ABI = [
  "function depositLiquidity(uint256)",
  "function getSolverInfo(address) view returns (tuple(bool isAuthorized, uint256 liquidity, uint256 pending, uint256 totalFronted, uint256 totalReimbursed))",
];

const xManifestPath = (chainId) => path.join(FOUNDRY, "deployments", `${chainId}.crosschain.json`);
const b32 = (a) => ethers.zeroPadValue(a, 32).toLowerCase();

/** 唯讀核對 Circle 的合約：兩條鏈的 domain，以及 TokenMessenger 互相登記為對端 */
async function checkCctp() {
  const dst = provider("baseSepolia");
  const src = provider("ethereumSepolia");
  try {
    const problems = [];
    for (const [name, p, chain] of [
      ["baseSepolia", dst, CHAINS.baseSepolia],
      ["ethereumSepolia", src, CHAINS.ethereumSepolia],
    ]) {
      const chainId = Number(await p.send("eth_chainId", []));
      if (chainId !== chain.chainId) throw new Error(`${name} RPC chainId 為 ${chainId}，預期 ${chain.chainId}；中止`);
      for (const [k, a] of Object.entries(CCTP)) {
        if ((await p.getCode(a)) === "0x") problems.push(`${name}: ${k} ${a} 沒有合約`);
      }
      const domain = Number(await new ethers.Contract(CCTP.messageTransmitter, MT_ABI, p).localDomain());
      if (domain !== chain.cctpDomain) problems.push(`${name}: MessageTransmitter.localDomain = ${domain}，預期 ${chain.cctpDomain}`);
      const tm = new ethers.Contract(CCTP.tokenMessenger, TM_ABI, p);
      const mt = await tm.localMessageTransmitter();
      if (mt.toLowerCase() !== CCTP.messageTransmitter.toLowerCase()) problems.push(`${name}: TokenMessenger 的 MessageTransmitter 是 ${mt}`);
      const other = name === "baseSepolia" ? CHAINS.ethereumSepolia : CHAINS.baseSepolia;
      const remote = await tm.remoteTokenMessengers(other.cctpDomain);
      if (remote.toLowerCase() !== b32(CCTP.tokenMessenger)) problems.push(`${name}: domain ${other.cctpDomain} 的對端 TokenMessenger 是 ${remote}`);
    }
    if (problems.length > 0) throw new Error(`Circle 合約核對失敗:\n  - ${problems.join("\n  - ")}`);
    return { cctp: CCTP, destinationDomain: CHAINS.baseSepolia.cctpDomain, sourceDomain: CHAINS.ethereumSepolia.cctpDomain };
  } finally {
    dst.destroy();
    src.destroy();
  }
}

function deploy(keys, addrs, core) {
  const chain = CHAINS.baseSepolia;
  const url = rpcUrl("baseSepolia");
  const env = {
    ...process.env,
    VAULT: core.contracts.vault,
    MESSAGE_TRANSMITTER: CCTP.messageTransmitter,
    TOKEN_MESSENGER: CCTP.tokenMessenger,
    SOURCE_DOMAIN: String(CHAINS.ethereumSepolia.cctpDomain),
    REMOTE_TOKEN_MESSENGER: CCTP.tokenMessenger,
    PLATFORM_FEE_BPS: process.env.PLATFORM_FEE_BPS || "10",
    SOLVER_SPREAD_BPS: process.env.SOLVER_SPREAD_BPS || "20",
    SOLVERS: addrs.solver,
    FOUNDRY_DISABLE_NIGHTLY_WARNING: "1",
  };
  const r = spawnSync(
    "forge",
    ["script", "script/DeploySolver.s.sol:DeploySolver", "--rpc-url", url, "--broadcast", "--private-key", keys.owner, "--slow"],
    { cwd: FOUNDRY, env, encoding: "utf8", shell: process.platform === "win32", maxBuffer: 32 * 1024 * 1024 }
  );
  const redact = (s) =>
    String(s || "")
      .split(keys.owner)
      .join("<redacted-key>")
      .split(keys.owner.slice(2))
      .join("<redacted-key>")
      .split(url)
      .join("<rpc>");
  const out = redact(r.stdout) + redact(r.stderr);
  if (r.status !== 0) {
    console.error(out.split(/\r?\n/).slice(-40).join("\n"));
    process.exit(1);
  }
  const m = JSON.parse(fs.readFileSync(xManifestPath(chain.chainId), "utf8"));
  return {
    manifest: `foundry/deployments/${chain.chainId}.crosschain.json`,
    deployBlock: m.deployBlock,
    contracts: m.contracts,
    source: m.source,
    params: m.params,
    owner: m.owner,
    solvers: m.solvers,
    forgeSummary: out.split(/\r?\n/).filter((l) => /ONCHAIN EXECUTION COMPLETE|Paid:|Total Paid/.test(l)).slice(-4),
  };
}

async function addLiquidity(keys, target) {
  const chain = CHAINS.baseSepolia;
  const m = JSON.parse(fs.readFileSync(xManifestPath(chain.chainId), "utf8"));
  const p = provider("baseSepolia");
  try {
    const w = new ethers.Wallet(keys.solver, p);
    const usdc = new ethers.Contract(chain.usdc, ERC20, w);
    const solver = new ethers.Contract(m.contracts.solver, SOLVER_ABI, w);
    const info = await solver.getSolverInfo(w.address);
    const want = ethers.parseUnits(String(target), 6);
    const have = info.liquidity + info.pending;
    const out = { solver: w.address, contract: m.contracts.solver, liquidityBefore: info.liquidity.toString(), pending: info.pending.toString(), txs: [] };
    if (have >= want) return { ...out, note: "already at target" };
    const amount = want - have;
    const balance = await usdc.balanceOf(w.address);
    if (balance < amount) throw new Error(`Solver 錢包的 USDC 不足：需要 ${amount}，只有 ${balance}`);
    if ((await usdc.allowance(w.address, m.contracts.solver)) < amount) {
      const a = await usdc.approve(m.contracts.solver, amount);
      await a.wait(2);
      out.txs.push({ approve: a.hash });
    }
    // 公開 RPC 的節點可能還沒看到剛才的授權：估算失敗時稍後重試（交易尚未送出）
    let tx;
    for (let i = 0; ; i++) {
      try {
        tx = await solver.depositLiquidity(amount);
        break;
      } catch (e) {
        if (e.action !== "estimateGas" || i >= 5) throw e;
        await new Promise((r) => setTimeout(r, 3000));
      }
    }
    await tx.wait(2);
    out.txs.push({ depositLiquidity: tx.hash, amount: amount.toString() });
    out.liquidityAfter = (await solver.getSolverInfo(w.address)).liquidity.toString();
    return out;
  } finally {
    p.destroy();
  }
}

async function main() {
  const chain = CHAINS.baseSepolia;
  const keys = loadRoleKeys();
  const addrs = addressesOf(keys);
  const checked = await checkCctp();
  if (process.argv.includes("--check")) return console.log(JSON.stringify({ ok: true, ...checked }, null, 2));

  const i = process.argv.indexOf("--liquidity");
  if (i >= 0) return console.log(JSON.stringify(await addLiquidity(keys, process.argv[i + 1] || "25"), null, 2));

  const coreFile = manifestPath(chain.chainId);
  if (!fs.existsSync(coreFile)) throw new Error("尚未部署核心合約：先執行 node scripts/testnet/deploy.js");
  if (fs.existsSync(xManifestPath(chain.chainId)) && !process.argv.includes("--force")) {
    console.error(`[deploy-solver] ${xManifestPath(chain.chainId)} 已存在；要重新部署請加 --force`);
    process.exit(2);
  }
  const core = JSON.parse(fs.readFileSync(coreFile, "utf8"));
  console.log(JSON.stringify({ chainId: chain.chainId, vault: core.contracts.vault, referenceSolver: addrs.solver, ...deploy(keys, addrs, core) }, null, 2));
}

main().catch((e) => {
  console.error(JSON.stringify({ error: e.shortMessage || e.message }));
  process.exit(1);
});
