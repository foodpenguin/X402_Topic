#!/usr/bin/env node
// scripts/testnet/preflight.js
// 測試網唯讀預檢：不送任何交易、不寫任何檔案。
//
// 檢查 RPC 的 chainId、safe／finalized 區塊標籤、eth_getLogs 的區塊範圍上限、USDC 合約、
// Circle CCTP V2 合約是否存在，以及各金鑰地址的 ETH／USDC 餘額。來源鏈：Ethereum Sepolia、Arbitrum Sepolia（env 檔有其 RPC 時）。
//
// 金鑰與 RPC 網址取自 env 檔（預設 ../foundry/.env）；本腳本只輸出**地址、餘額與 RPC 主機名**，
// 不輸出私鑰，也不輸出可能含 API key 的完整 RPC 網址。
//
//   node scripts/testnet/preflight.js [--env ../foundry/.env]

"use strict";

const fs = require("fs");
const path = require("path");
const dotenv = require("dotenv");
const { ethers } = require("ethers");
const { shortMessage } = require("../../sdk/common/redact");

const USDC = {
  84532: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", // Base Sepolia
  11155111: "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238", // Ethereum Sepolia
  421614: "0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d", // Arbitrum Sepolia
};
// 跨鏈入金的來源鏈（env 檔沒有該鏈的 RPC 時略過並註明）
const SOURCE_CHAINS = [
  { key: "ethereumSepolia", label: "Ethereum Sepolia", rpcVar: "ETHEREUM_SEPOLIA", chainId: 11155111 },
  { key: "arbitrumSepolia", label: "Arbitrum Sepolia", rpcVar: "ARBITRUM_SEPOLIA", chainId: 421614 },
];
// Circle 文件所列的 CCTP V2 測試網地址（各鏈相同）；此處只確認該地址上有合約
const CCTP_V2 = {
  tokenMessenger: "0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA",
  messageTransmitter: "0xE737e5cEBEEBa77EFE34D4aa090756590b1CE275",
};
const ERC20 = ["function decimals() view returns (uint8)", "function symbol() view returns (string)", "function balanceOf(address) view returns (uint256)"];

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

function host(url) {
  try {
    return new URL(url).host;
  } catch {
    return "(invalid url)";
  }
}

async function logsRangeLimit(provider, head) {
  // 以不存在事件的地址查詢，只測試「範圍」是否被接受
  const probe = "0x000000000000000000000000000000000000dEaD";
  for (const range of [10000, 2000, 1000, 500, 100, 10]) {
    try {
      await provider.getLogs({ address: probe, fromBlock: Math.max(0, head - range + 1), toBlock: head });
      return { accepted: range };
    } catch (e) {
      if (range === 10) return { accepted: 0, error: shortMessage(e).slice(0, 160) };
    }
  }
  return { accepted: 0 };
}

async function checkChain(label, url, expectedChainId, addresses) {
  const out = { chain: label, rpcHost: host(url), expectedChainId };
  if (!url) return { ...out, error: "RPC url not set" };
  const provider = new ethers.JsonRpcProvider(url, undefined, { staticNetwork: false });
  try {
    out.chainId = Number((await provider.getNetwork()).chainId);
    out.chainIdMatches = out.chainId === expectedChainId;
    const head = await provider.getBlock("latest");
    out.head = head.number;
    out.headAgeSec = Math.floor(Date.now() / 1000) - head.timestamp;
    for (const tag of ["safe", "finalized"]) {
      try {
        const b = await provider.getBlock(tag);
        out[tag] = b ? { number: b.number, lagBlocks: head.number - b.number, lagSec: head.timestamp - b.timestamp } : { supported: false };
      } catch (e) {
        out[tag] = { supported: false, error: shortMessage(e).slice(0, 120) };
      }
    }
    out.getLogsMaxRange = await logsRangeLimit(provider, head.number);
    const fee = await provider.getFeeData();
    out.gasPriceGwei = fee.gasPrice ? Number(ethers.formatUnits(fee.gasPrice, "gwei")).toFixed(4) : null;

    const usdc = new ethers.Contract(USDC[expectedChainId], ERC20, provider);
    out.usdc = { address: USDC[expectedChainId], symbol: await usdc.symbol(), decimals: Number(await usdc.decimals()) };
    out.cctpV2 = {};
    for (const [name, a] of Object.entries(CCTP_V2)) out.cctpV2[name] = (await provider.getCode(a)) !== "0x";

    out.accounts = {};
    for (const [name, a] of Object.entries(addresses)) {
      const [eth, bal] = await Promise.all([provider.getBalance(a), usdc.balanceOf(a)]);
      out.accounts[name] = { address: a, eth: ethers.formatEther(eth), usdc: ethers.formatUnits(bal, 6) };
    }
  } catch (e) {
    out.error = shortMessage(e).slice(0, 200);
  } finally {
    provider.destroy();
  }
  return out;
}

async function main() {
  const envPath = path.resolve(arg("--env", path.join(__dirname, "..", "..", "..", "foundry", ".env")));
  const env = dotenv.parse(fs.readFileSync(envPath));
  const addresses = {};
  for (const k of Object.keys(env).filter((n) => /^PRIVATE_KEY/.test(n)).sort()) {
    try {
      addresses[k] = new ethers.Wallet(env[k].startsWith("0x") ? env[k] : "0x" + env[k]).address;
    } catch {
      addresses[k] = "(invalid key)";
    }
  }
  const valid = Object.fromEntries(Object.entries(addresses).filter(([, a]) => ethers.isAddress(a)));

  const result = {
    envFile: path.basename(path.dirname(envPath)) + "/" + path.basename(envPath),
    keys: addresses,
    baseSepolia: await checkChain("Base Sepolia", env.BASE_SEPOLIA, 84532, valid),
  };
  for (const c of SOURCE_CHAINS) {
    result[c.key] = env[c.rpcVar] ? await checkChain(c.label, env[c.rpcVar], c.chainId, valid) : { chain: c.label, skipped: `${c.rpcVar} not set` };
  }
  console.log(JSON.stringify(result, null, 2));
}

main().catch((e) => {
  console.error(JSON.stringify({ error: shortMessage(e) }));
  process.exit(1);
});
