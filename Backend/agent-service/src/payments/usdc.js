// src/payments/usdc.js
// 擁有者錢包的 USDC 餘額（鏈上 balanceOf，唯讀）。USDC 位址與 RPC 來自 Agent 的初始化（Vault 回報的 USDC；不是設定檔裡的字串）。

"use strict";

const { ethers } = require("ethers");

const ERC20_BALANCE_ABI = ["function balanceOf(address) view returns (uint256)"];

/**
 * @param {{ rpc?: any, usdc?: string }} agent  已初始化的 Agent（要有 rpc 與 usdc）
 * @param {string} owner
 * @returns {Promise<bigint>}
 */
async function readUsdcBalance(agent, owner) {
  if (!agent || !agent.rpc || !agent.usdc) throw new Error("no RPC provider or USDC address configured");
  return BigInt(await new ethers.Contract(agent.usdc, ERC20_BALANCE_ABI, agent.rpc).balanceOf(ethers.getAddress(owner)));
}

module.exports = { readUsdcBalance };
