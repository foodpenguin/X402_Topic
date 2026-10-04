#!/usr/bin/env node
// scripts/testnet/deploy.js
// 以 foundry/script/Deploy.s.sol 部署 v3 核心合約到 Base Sepolia（84532）。
// **會送出鏈上交易**。只允許 chainId 84532；輸出會濾掉私鑰與 RPC 網址。
//
//   node scripts/testnet/deploy.js            已有 manifest 時拒絕重複部署
//   node scripts/testnet/deploy.js --force    重新部署（之後必須換新的資料庫，見 Runbook §3）
//
// 參數（可用環境變數覆寫）：MIN_STAKE 預設 10 USDC、EVIDENCE_PERIOD 預設 1 天（合約下限）、
// CHALLENGE_PERIOD 預設 12 小時（合約下限）、SETTLEMENT_FEE_BPS 預設 0。

"use strict";

const fs = require("fs");
const { spawnSync } = require("child_process");
const { FOUNDRY, CHAINS, loadRoleKeys, addressesOf, rpcUrl, provider, manifestPath } = require("./lib");

async function main() {
  const chain = CHAINS.baseSepolia;
  const file = manifestPath(chain.chainId);
  if (fs.existsSync(file) && !process.argv.includes("--force")) {
    console.error(`[deploy] ${file} 已存在；要重新部署請加 --force`);
    process.exit(2);
  }

  const keys = loadRoleKeys();
  const addrs = addressesOf(keys);
  const url = rpcUrl("baseSepolia");

  // 送交易前再確認一次鏈
  const p = provider("baseSepolia");
  const chainId = Number(await p.send("eth_chainId", []));
  p.destroy();
  if (chainId !== chain.chainId) throw new Error(`RPC chainId 為 ${chainId}，預期 ${chain.chainId}；中止`);

  const env = {
    ...process.env,
    WITHDRAW_SIGNER: addrs.withdrawSigner,
    ATTESTATION_SIGNER: addrs.attestationSigner,
    USDC_ADDRESS: chain.usdc,
    MIN_STAKE: process.env.MIN_STAKE || "10000000",
    EVIDENCE_PERIOD: process.env.EVIDENCE_PERIOD || "86400",
    CHALLENGE_PERIOD: process.env.CHALLENGE_PERIOD || "43200",
    SETTLEMENT_FEE_BPS: process.env.SETTLEMENT_FEE_BPS || "0",
    FOUNDRY_DISABLE_NIGHTLY_WARNING: "1",
  };
  const r = spawnSync("forge", ["script", "script/Deploy.s.sol", "--rpc-url", url, "--broadcast", "--private-key", keys.owner, "--slow"], {
    cwd: FOUNDRY,
    env,
    encoding: "utf8",
    shell: process.platform === "win32",
    maxBuffer: 32 * 1024 * 1024,
  });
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

  const manifest = JSON.parse(fs.readFileSync(file, "utf8"));
  console.log(
    JSON.stringify(
      {
        chainId: manifest.chainId,
        deployBlock: manifest.deployBlock,
        contracts: manifest.contracts,
        params: manifest.params,
        roles: manifest.roles,
        owner: addrs.owner,
        manifest: `foundry/deployments/${chain.chainId}.json`,
        forgeSummary: out.split(/\r?\n/).filter((l) => /ONCHAIN EXECUTION COMPLETE|Paid:|Total Paid|Transactions saved/.test(l)).slice(-6),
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
