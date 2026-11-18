// scripts/testnet/forge-deploy.js
// 以 forge script 部署合約的共用流程（deploy-routers.js 使用）。
//
// 解決兩個在測試網實際遇到的問題：
//   1. forge 的本機模擬低估 gas（例如 Ethereum Sepolia 上建立 SourceRouter 實際約 985 萬，模擬只估約 140 萬；
//      Arbitrum 的 gas 另含 L1 資料費，本機模擬也算不到），交易以 gasUsed == gasLimit 失敗。
//      → 先做一次不廣播的模擬取得交易內容，以**節點的 eth_estimateGas** 算出 --gas-estimate-multiplier；
//        也可以 --gas-multiplier 直接指定（百分比，例如 800 = 8 倍）。
//   2. DeployRouters.s.sol 在模擬階段就寫出 manifest，而 Arbitrum 上 EVM 的 block.number 是近似的 L1 區塊號。
//      → 廣播成功後以交易收據確認：狀態成功、contractAddress 就是 manifest 的位址、該位址有程式碼；
//        並把 manifest 的 deployBlock 改成收據的區塊號（L2 的實際區塊）。任何一項不符即刪除這次寫出的 manifest
//        （有先前的 manifest 時還原）並以非零結束。
//
// 純函式（gasMultiplierFor、findDeployTx、broadcastPath）有單元測試：test/unit/forge-deploy.test.js。

"use strict";

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { ethers } = require("ethers");
const { redactUrls } = require("../../sdk/common/redact");

const DEFAULT_MIN_MULTIPLIER = 130; // 節點估計與 forge 估計相近時仍留 30%
const ESTIMATE_MARGIN = 1.25; // 節點估計再加 25%
const FALLBACK_MULTIPLIER = 1000; // 節點估計失敗時：10 倍（未用掉的 gas 不收費，只需要帳戶餘額足夠支付上限）

/** foundry/broadcast/<腳本檔>/<chainId>/[dry-run/]run-latest.json */
function broadcastPath(foundryDir, target, chainId, { dryRun = false } = {}) {
  const scriptFile = path.basename(target.split(":")[0]);
  return path.join(foundryDir, "broadcast", scriptFile, String(chainId), ...(dryRun ? ["dry-run"] : []), "run-latest.json");
}

const _bn = (v) => (v === undefined || v === null ? null : BigInt(v));

/**
 * 依 forge 的估計與節點的估計算出 --gas-estimate-multiplier（百分比）。
 * @param {{forgeGas: bigint|string|number, nodeGas: bigint|string|number|null}[]} pairs  每筆交易
 * @returns {number}
 */
function gasMultiplierFor(pairs, { min = DEFAULT_MIN_MULTIPLIER, margin = ESTIMATE_MARGIN, fallback = FALLBACK_MULTIPLIER } = {}) {
  if (!Array.isArray(pairs) || pairs.length === 0) return fallback;
  let worst = 0;
  for (const p of pairs) {
    const f = _bn(p.forgeGas);
    const n = _bn(p.nodeGas);
    if (n === null || f === null || f <= 0n) return fallback; // 任何一筆估不出來：用保守的預設值
    const ratio = Number((n * 10000n) / f) / 10000;
    if (ratio > worst) worst = ratio;
  }
  return Math.max(min, Math.ceil(worst * margin * 100));
}

/**
 * 在 forge 的 broadcast 紀錄中找出建立 address 的交易。
 * @returns {{hash:string, blockNumber:number|null}|null}
 */
function findDeployTx(broadcast, address) {
  if (!broadcast || !address) return null;
  const want = address.toLowerCase();
  for (const r of broadcast.receipts || []) {
    if (r.contractAddress && r.contractAddress.toLowerCase() === want) {
      return { hash: r.transactionHash, blockNumber: r.blockNumber === undefined ? null : Number(BigInt(r.blockNumber)) };
    }
  }
  for (const t of broadcast.transactions || []) {
    if (t.contractAddress && t.contractAddress.toLowerCase() === want && t.hash) return { hash: t.hash, blockNumber: null };
  }
  return null;
}

/** 模擬紀錄中的交易 → eth_estimateGas 的參數與 forge 的估計 */
function txsOf(dryRun) {
  return (dryRun.transactions || [])
    .filter((t) => t.transaction)
    .map((t) => {
      const x = t.transaction;
      return {
        call: { from: x.from, to: x.to || null, data: x.input || x.data || "0x", value: x.value ? BigInt(x.value) : 0n },
        forgeGas: x.gas,
      };
    });
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

/**
 * 部署一個合約並確認結果。
 * @param {object} o
 * @param {string} o.foundryDir
 * @param {string} o.target         例如 "script/DeployRouters.s.sol:DeploySourceRouter"
 * @param {string} o.rpcUrl
 * @param {number} o.chainId
 * @param {string} o.key            部署者私鑰（只傳給 forge；輸出會濾掉）
 * @param {object} o.env            傳給 forge script 的環境變數
 * @param {string} o.manifestFile   腳本寫出的 manifest
 * @param {string} o.addressField   manifest 中合約位址的欄位
 * @param {number|null} [o.gasMultiplier]  指定 --gas-estimate-multiplier（百分比）；省略時依節點的估計
 * @param {(msg:string)=>void} [o.log]
 */
async function deployWithForge(o) {
  const log = o.log || ((m) => console.error(m));
  // 先去掉已知的金鑰與這次用的 RPC 網址，再用共用規則掃掉任何其他網址：
  // forge 的錯誤可能提到備援端點或其他網址，只比對 o.rpcUrl 會漏掉
  const redact = (s) => redactUrls(String(s || "").split(o.key).join("<redacted-key>").split(o.key.slice(2)).join("<redacted-key>").split(o.rpcUrl).join("<rpc>"));
  const prev = fs.existsSync(o.manifestFile) ? fs.readFileSync(o.manifestFile) : null;
  const restore = () => {
    if (prev) fs.writeFileSync(o.manifestFile, prev);
    else if (fs.existsSync(o.manifestFile)) fs.unlinkSync(o.manifestFile);
  };
  const forge = (extra) => {
    const r = spawnSync("forge", ["script", o.target, "--rpc-url", o.rpcUrl, "--private-key", o.key, "--slow", ...extra], {
      cwd: o.foundryDir,
      env: { ...process.env, FOUNDRY_DISABLE_NIGHTLY_WARNING: "1", ...o.env },
      encoding: "utf8",
      shell: process.platform === "win32",
      maxBuffer: 32 * 1024 * 1024,
    });
    return { status: r.status, out: redact(r.stdout) + redact(r.stderr) };
  };
  const fail = (msg, out) => {
    restore();
    if (out) log(out.split(/\r?\n/).slice(-40).join("\n"));
    throw new Error(msg);
  };

  const provider = new ethers.JsonRpcProvider(o.rpcUrl, o.chainId, { staticNetwork: true, batchMaxCount: 1 });
  try {
    // 1. gas 倍數
    let multiplier = o.gasMultiplier;
    let estimate = null;
    if (!multiplier) {
      const sim = forge([]); // 不廣播：只模擬並寫出 dry-run 紀錄（腳本也會在此寫出 manifest，之後還原）
      restore();
      if (sim.status !== 0) fail("forge 模擬失敗", sim.out);
      const txs = txsOf(readJson(broadcastPath(o.foundryDir, o.target, o.chainId, { dryRun: true })));
      const pairs = [];
      for (const t of txs) {
        let nodeGas = null;
        try {
          nodeGas = await provider.estimateGas(t.call);
        } catch (e) {
          log(`eth_estimateGas 失敗（改用預設倍數 ${FALLBACK_MULTIPLIER}%）: ${redact(e.shortMessage || e.message)}`);
        }
        pairs.push({ forgeGas: t.forgeGas, nodeGas });
      }
      multiplier = gasMultiplierFor(pairs);
      estimate = pairs.map((p) => ({ forgeGas: p.forgeGas === undefined ? null : String(BigInt(p.forgeGas)), nodeGas: p.nodeGas === null ? null : String(p.nodeGas) }));
    }

    // 2. 廣播
    const r = forge(["--broadcast", "--gas-estimate-multiplier", String(multiplier)]);
    if (r.status !== 0) fail("forge 部署失敗", r.out);
    if (!fs.existsSync(o.manifestFile)) fail("forge 沒有寫出 manifest", r.out);

    // 3. 以收據與鏈上程式碼確認，並改用收據的區塊號
    const m = readJson(o.manifestFile);
    const address = m[o.addressField];
    if (!address || !ethers.isAddress(address)) fail(`manifest 沒有有效的 ${o.addressField}`, r.out);
    const found = findDeployTx(readJson(broadcastPath(o.foundryDir, o.target, o.chainId)), address);
    if (!found) fail(`broadcast 紀錄中找不到建立 ${address} 的交易`, r.out);
    let receipt = null;
    for (let i = 0; i < 10 && !receipt; i++) {
      receipt = await provider.getTransactionReceipt(found.hash).catch(() => null);
      if (!receipt) await new Promise((s) => setTimeout(s, 3000));
    }
    if (!receipt) fail(`查不到部署交易 ${found.hash} 的收據`, r.out);
    if (receipt.status !== 1) fail(`部署交易 ${found.hash} 執行失敗（gasUsed ${receipt.gasUsed}）`, r.out);
    if (!receipt.contractAddress || ethers.getAddress(receipt.contractAddress) !== ethers.getAddress(address)) {
      fail(`部署交易的 contractAddress (${receipt.contractAddress}) 不是 manifest 的 ${address}`, r.out);
    }
    if ((await provider.getCode(address, receipt.blockNumber)) === "0x") fail(`${address} 沒有程式碼`, r.out);
    m.deployBlock = receipt.blockNumber; // L2 的實際區塊（Arbitrum 上 EVM 的 block.number 是近似的 L1 區塊號）
    m.deployTxHash = receipt.hash;
    fs.writeFileSync(o.manifestFile, JSON.stringify(m, null, 2));
    return {
      manifest: m,
      gasMultiplier: multiplier,
      gasEstimate: estimate,
      gasUsed: String(receipt.gasUsed),
      forgeSummary: r.out.split(/\r?\n/).filter((l) => /ONCHAIN EXECUTION COMPLETE|Paid:|Total Paid/.test(l)).slice(-3),
    };
  } finally {
    provider.destroy();
  }
}

module.exports = { deployWithForge, gasMultiplierFor, findDeployTx, broadcastPath, txsOf, FALLBACK_MULTIPLIER, DEFAULT_MIN_MULTIPLIER };
