#!/usr/bin/env node
// scripts/testnet/deploy.js
// 以 foundry/script/Deploy.s.sol 部署 v3 核心合約到 Base Sepolia（84532）。
// **會送出鏈上交易**。只允許 chainId 84532；輸出會濾掉私鑰與 RPC 網址。
//
//   node scripts/testnet/deploy.js            已有 manifest 時拒絕重複部署
//   node scripts/testnet/deploy.js --force    重新部署（之後必須換新的資料庫，見 Runbook §3）。
//                                             舊部署的 manifest（核心、跨鏈、周邊合約）會先搬到 deployments/archive/ 留存
//
// 參數（可用環境變數覆寫）：MIN_STAKE 預設 10 USDC、EVIDENCE_PERIOD 預設 1 天（合約下限）、
// CHALLENGE_PERIOD 預設 12 小時（合約下限）、SETTLEMENT_FEE_BPS 預設 0。
// 部署前先確認後端的 ABI 檔與要部署的合約一致，並把它的雜湊寫入 manifest（abiVersion；Gateway 啟動時核對）。

"use strict";

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { FOUNDRY, CHAINS, SOURCE_CHAINS, loadRoleKeys, addressesOf, rpcUrl, provider, manifestPath } = require("./lib");
const { shortMessage } = require("../../sdk/common/redact");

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

  // 舊部署的紀錄仍是歷史證據（定時情境的驗收以它為準）：以部署區塊為名留存，並把依附它的 manifest 一起搬走，
  // 避免之後把舊的 Solver／Router 配到新的 Vault
  const archived = [];
  if (fs.existsSync(file)) {
    const old = JSON.parse(fs.readFileSync(file, "utf8"));
    const dir = path.join(FOUNDRY, "deployments", "archive");
    fs.mkdirSync(dir, { recursive: true });
    const tag = String(old.deployBlock);
    fs.copyFileSync(file, path.join(dir, `${chain.chainId}.${tag}.json`));
    archived.push(`archive/${chain.chainId}.${tag}.json`);
    // 每條來源鏈的 SourceRouter 都屬於舊的 Solver，一併封存
    for (const name of [`${chain.chainId}.crosschain.json`, `${chain.chainId}.deposit-router.json`, ...SOURCE_CHAINS.map((n) => `${CHAINS[n].chainId}.source-router.json`)]) {
      const src = path.join(FOUNDRY, "deployments", name);
      if (!fs.existsSync(src)) continue;
      const dst = name.replace(/\.json$/, `.${tag}.json`);
      fs.renameSync(src, path.join(dir, dst));
      archived.push(`archive/${dst}`);
    }
  }

  // 送交易前再確認一次鏈
  const p = provider("baseSepolia");
  const chainId = Number(await p.send("eth_chainId", []));
  p.destroy();
  if (chainId !== chain.chainId) throw new Error(`RPC chainId 為 ${chainId}，預期 ${chain.chainId}；中止`);

  // 先編譯，再確認 src/chain/abis.generated.json 與編譯產物一致：不一致時部署的合約與 Gateway 的 ABI 不同版
  const build = spawnSync("forge", ["build"], { cwd: FOUNDRY, encoding: "utf8", shell: process.platform === "win32" });
  if (build.status !== 0) {
    console.error(String(build.stderr || build.stdout).split(/\r?\n/).slice(-20).join("\n"));
    process.exit(1);
  }
  const abiCheck = spawnSync(process.execPath, [path.join(__dirname, "..", "gen-abis.js"), "--check"], { encoding: "utf8" });
  if (abiCheck.status !== 0) {
    console.error("[deploy] 後端 ABI 與合約編譯產物不一致：先執行 npm run abis:gen 並提交，再部署");
    process.exit(1);
  }
  // 在 gen-abis --check 之後才載入，讀到的是已確認一致的檔案
  const { ABI_VERSION } = require("../../src/chain/abis");

  const env = {
    ...process.env,
    ABI_VERSION,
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
        abiVersion: manifest.abiVersion,
        owner: addrs.owner,
        manifest: `foundry/deployments/${chain.chainId}.json`,
        archivedPreviousDeployment: archived,
        forgeSummary: out.split(/\r?\n/).filter((l) => /ONCHAIN EXECUTION COMPLETE|Paid:|Total Paid|Transactions saved/.test(l)).slice(-6),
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
