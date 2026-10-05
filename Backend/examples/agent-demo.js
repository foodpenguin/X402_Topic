#!/usr/bin/env node
// examples/agent-demo.js
// 無頭代理的示範：沒有人介入，從發現服務到完成數次付費呼叫，並印出時間軸。
//
// 用法（環境變數）：
//   AGENT_KEY      使用者金鑰（只在本機使用）
//   RPC_URL        目標鏈的 RPC
//   GATEWAY_URL    例如 http://localhost:3001/v1
//   VAULT、REGISTRY  代理信任的合約位址（必填；代理不從 Gateway 取得合約位址）
//   DEPOSIT_ROUTER   使用 gasless-deposit 或 zap-deposit 補充餘額時必填
//   TOPUP_MIN_USDC   zap-deposit：TOPUP_ETH 至少要換到的 USDC（最小單位；必填）
//   PROVIDER       指定供應商地址；省略時取鏈上 Registry 的第一個可用供應商
//   CALLS          呼叫次數，預設 3
//   PROMPT         預設 "a penguin paying for an API call"
//   E2EE=1         以供應商在鏈上登記的公鑰加密請求與回應
//   VIA            經由轉送代理（examples/logging-proxy.js）的位址
//   TOPUP          餘額不足時的補充方式：none（預設）｜gasless-deposit｜zap-deposit｜gasless-burn
//   TOPUP_AMOUNT   gasless 的金額（USDC 最小單位），預設 2000000
//   TOPUP_ETH      zap 的 ETH 數量（wei），預設 1000000000000000
//   MAX_PRICE      單次呼叫願意付的上限，預設 1000000

"use strict";

const { ethers } = require("ethers");
const { Agent } = require("../sdk/agent");

async function main() {
  for (const k of ["AGENT_KEY", "RPC_URL", "GATEWAY_URL", "VAULT", "REGISTRY"]) {
    if (!process.env[k]) throw new Error(`${k} is required`);
  }
  const rpc = new ethers.JsonRpcProvider(process.env.RPC_URL);
  const wallet = new ethers.Wallet(process.env.AGENT_KEY, rpc);
  const agent = new Agent({
    wallet,
    gatewayUrl: process.env.GATEWAY_URL,
    deployment: { vault: process.env.VAULT, registry: process.env.REGISTRY, depositRouter: process.env.DEPOSIT_ROUTER || undefined },
    policy: {
      maxPricePerCall: BigInt(process.env.MAX_PRICE || "1000000"),
      callsPerSession: Number(process.env.CALLS || 3) + 2,
      topUp: {
        mode: process.env.TOPUP || "none",
        amount: BigInt(process.env.TOPUP_AMOUNT || "2000000"),
        ethAmount: BigInt(process.env.TOPUP_ETH || "1000000000000000"),
        minUsdcOut: BigInt(process.env.TOPUP_MIN_USDC || "0"),
      },
    },
    onEvent: (e) => console.log(`[${String(e.ms).padStart(6)} ms] ${e.step} ${JSON.stringify({ ...e, ms: undefined, step: undefined })}`),
  });

  await agent.init();
  let provider;
  if (process.env.PROVIDER) provider = await agent.resolveProvider(process.env.PROVIDER);
  else {
    const found = await agent.discover();
    if (found.length === 0) throw new Error("no active provider found in the Registry");
    provider = found[0];
  }
  console.log(`provider ${provider.address} at ${provider.endpointUrl} (stake ${provider.stakeAmount}, e2ee key ${provider.pubKey ? "registered" : "none"})`);

  const calls = Number(process.env.CALLS || 3);
  const prompt = process.env.PROMPT || "a penguin paying for an API call";
  const latencies = [];
  for (let i = 0; i < calls; i++) {
    const r = await agent.call(provider, "/v1/images/generate", {
      body: { prompt: `${prompt} #${i + 1}` },
      e2ee: process.env.E2EE === "1",
      via: process.env.VIA || undefined,
    });
    latencies.push(r.elapsedMs);
    console.log(`call ${i + 1}: status ${r.status}, image sha256 ${r.data?.image?.sha256?.slice(0, 16)}…, cumulative ${r.session.cumulativeAmount}`);
  }

  console.log(JSON.stringify({ sessions: agent.summary(), latenciesMs: latencies }, null, 2));
  console.log("用量由供應商在憑證到期前回報，之後隨批次結算上鏈；未用完的圈存在結算時釋放。");
}

main().catch((e) => {
  console.error(JSON.stringify({ error: e.code || "ERROR", message: e.message }));
  process.exit(1);
});
