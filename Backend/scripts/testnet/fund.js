#!/usr/bin/env node
// scripts/testnet/fund.js
// 由部署者帳戶（PRIVATE_KEY_SHOOL_1）撥少量測試 ETH 與 USDC 給一次性測試帳戶。
// **會送出鏈上交易**（僅測試網）。已達目標餘額的帳戶會略過，可重複執行。
//
//   node scripts/testnet/fund.js                 Base Sepolia：sender、solver、user、provider、user2
//   node scripts/testnet/fund.js --chain ethereumSepolia   來源鏈：user、user2（跨鏈入金用）、sender（Gasless 跨鏈燒毀的代送者，只需 ETH）
//   node scripts/testnet/fund.js --chain arbitrumSepolia   同上（第二條來源鏈；部署者在該鏈要有 ETH 與 USDC）
//   node scripts/testnet/fund.js --dry-run       只顯示將撥出的金額

"use strict";

const { ethers } = require("ethers");
const { CHAINS, loadRoleKeys, addressesOf, provider } = require("./lib");
const { shortMessage } = require("../../sdk/common/redact");

const ERC20 = ["function balanceOf(address) view returns (uint256)", "function transfer(address,uint256) returns (bool)"];

// 目標餘額（低於才補到目標）
const TARGETS = {
  baseSepolia: {
    sender: { eth: "0.02", usdc: "0" }, // 只付 gas
    solver: { eth: "0.01", usdc: "30" }, // 跨鏈墊付的流動性
    user: { eth: "0.01", usdc: "40" },
    provider: { eth: "0.01", usdc: "25" }, // 質押 10 USDC
    user2: { eth: "0.01", usdc: "15" },
  },
  ethereumSepolia: {
    sender: { eth: "0.05", usdc: "0" }, // 來源鏈的代送者（與目標鏈的結算送出者同一個地址），只付 gas
    user: { eth: "0.3", usdc: "25" }, // 跨鏈實驗（EXP-2）要送數十筆燒毀
    user2: { eth: "0.05", usdc: "10" },
  },
  // Arbitrum Sepolia 的 gas 很便宜：ETH 目標值較低
  arbitrumSepolia: {
    sender: { eth: "0.01", usdc: "0" },
    user: { eth: "0.02", usdc: "15" },
    user2: { eth: "0.01", usdc: "5" },
  },
};

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

async function main() {
  const chainName = arg("--chain", "baseSepolia");
  const dryRun = process.argv.includes("--dry-run");
  const chain = CHAINS[chainName];
  if (!chain || !TARGETS[chainName]) throw new Error(`unknown chain ${chainName}（可用：${Object.keys(TARGETS).join(", ")}）`);

  const keys = loadRoleKeys();
  const addrs = addressesOf(keys);
  const p = provider(chainName);
  const chainId = Number(await p.send("eth_chainId", []));
  if (chainId !== chain.chainId) throw new Error(`RPC chainId 為 ${chainId}，預期 ${chain.chainId}；中止`);

  const owner = new ethers.Wallet(keys.owner, p);
  const usdc = new ethers.Contract(chain.usdc, ERC20, owner);
  const out = { chain: chainName, chainId, from: owner.address, dryRun, transfers: [] };

  for (const [role, target] of Object.entries(TARGETS[chainName])) {
    const to = addrs[role];
    const [eth, bal] = await Promise.all([p.getBalance(to), usdc.balanceOf(to)]);
    const wantEth = ethers.parseEther(target.eth);
    const wantUsdc = ethers.parseUnits(target.usdc, 6);
    const row = { role, address: to };
    if (eth < wantEth) {
      const amount = wantEth - eth;
      row.eth = ethers.formatEther(amount);
      if (!dryRun) {
        const tx = await owner.sendTransaction({ to, value: amount });
        await tx.wait();
        row.ethTx = tx.hash;
      }
    }
    if (bal < wantUsdc) {
      const amount = wantUsdc - bal;
      row.usdc = ethers.formatUnits(amount, 6);
      if (!dryRun) {
        const tx = await usdc.transfer(to, amount);
        await tx.wait();
        row.usdcTx = tx.hash;
      }
    }
    out.transfers.push(row);
  }
  out.ownerAfter = { eth: ethers.formatEther(await p.getBalance(owner.address)), usdc: ethers.formatUnits(await usdc.balanceOf(owner.address), 6) };
  p.destroy();
  console.log(JSON.stringify(out, null, 2));
}

main().catch((e) => {
  console.error(JSON.stringify({ error: shortMessage(e) }));
  process.exit(1);
});
