#!/usr/bin/env node
// experiments/exp3-gas.js
// EXP-3：結算的 gas 與實際費用。
//
//   node experiments/exp3-gas.js                 以 forge 量測批次結算（foundry/test/GasBenchmark.t.sol）→ data/exp3-gas-batch.csv
//   node experiments/exp3-gas.js --collect       由測試網驗收的證據檔整理出交易清單 → data/exp3-receipts.json
//                                                只取 Vault 與目前部署（foundry/deployments/84532.json）相同的證據檔；
//                                                另併入 data/exp3-receipts.extra.json（若存在：常駐服務在同一部署上送出的交易）
//   node experiments/exp3-gas.js --receipts <f>  讀取測試網上實際交易的收據 → data/exp3-baselines.csv
//
// 批次量測：每個批次大小是一個獨立的測試函式（冷的儲存槽），forge 回報的是 postSettlement 呼叫本身的 gas。
// 一筆交易的總 gas = 21,000（固定成本）+ calldata 費用（非零位元組 16、零位元組 4）+ 執行 gas；本腳本依位元組數補上前兩項。
//
// 收據檔 <f> 的格式：[{ "label": "...", "chain": "baseSepolia" | "ethereumSepolia", "tx": "0x..." }, ...]
// 輸出每筆交易的 gasUsed、L2 執行費（gasUsed × effectiveGasPrice）與 L1 資料費（OP Stack 收據的 l1Fee；L1 上為 0）。
// 只做唯讀的 RPC 查詢；RPC 取自 foundry/.env（不輸出網址）。

"use strict";

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { csvWriter, saveRunInfo, arg } = require("./lib");

const FOUNDRY = path.resolve(__dirname, "..", "..", "foundry");

function batch() {
  const r = spawnSync("forge", ["test", "--match-contract", "GasBenchmarkTest", "-vv"], {
    cwd: FOUNDRY,
    env: { ...process.env, FOUNDRY_DISABLE_NIGHTLY_WARNING: "1" },
    encoding: "utf8",
    shell: process.platform === "win32",
    maxBuffer: 1 << 26,
  });
  if (r.status !== 0) throw new Error("forge test failed:\n" + (r.stdout + r.stderr).split(/\r?\n/).slice(-20).join("\n"));
  const rows = [];
  for (const line of r.stdout.split(/\r?\n/)) {
    const m = /GASBENCH,(\w+),(\d+),(\d+),(\d+),(\d+)/.exec(line);
    if (!m) continue;
    const [scenario, n, exec, bytes, nonzero] = [m[1], Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5])];
    const calldataGas = nonzero * 16 + (bytes - nonzero) * 4;
    const total = 21000 + calldataGas + exec;
    rows.push({ scenario, n, exec_gas: exec, calldata_bytes: bytes, nonzero_bytes: nonzero, calldata_gas: calldataGas, total_gas: total, gas_per_item: Math.round(total / n), calldata_bytes_per_item: Math.round(bytes / n) });
  }
  if (rows.length === 0) throw new Error("no GASBENCH lines in forge output");
  rows.sort((a, b) => (a.scenario === b.scenario ? a.n - b.n : a.scenario < b.scenario ? 1 : -1));
  const out = csvWriter("exp3-gas-batch.csv", Object.keys(rows[0]));
  for (const row of rows) out.row(row);
  saveRunInfo("exp3-gas-batch", { source: "forge test --match-contract GasBenchmarkTest", forge: spawnSync("forge", ["--version"], { encoding: "utf8", shell: process.platform === "win32" }).stdout.split(/\r?\n/)[0] });
  console.log(`[exp3] wrote ${out.file} (${rows.length} rows)`);
  for (const row of rows) console.log(`  ${row.scenario.padEnd(8)} n=${String(row.n).padStart(3)}  total ${String(row.total_gas).padStart(9)}  per item ${row.gas_per_item}`);
}

async function receipts(file) {
  const lib = require("../scripts/testnet/lib");
  const list = JSON.parse(fs.readFileSync(file, "utf8"));
  const providers = {};
  const out = csvWriter("exp3-baselines.csv", ["label", "chain", "tx", "block", "gas_used", "effective_gas_price_wei", "l2_fee_wei", "l1_fee_wei", "total_fee_wei", "items"]);
  for (const e of list) {
    providers[e.chain] = providers[e.chain] || lib.provider(e.chain);
    // 直接取原始收據：OP Stack 的 l1Fee 等欄位不在 ethers 的標準型別裡
    const raw = await providers[e.chain].send("eth_getTransactionReceipt", [e.tx]);
    if (!raw) throw new Error(`no receipt for ${e.label} (${e.tx})`);
    const gasUsed = BigInt(raw.gasUsed);
    const price = BigInt(raw.effectiveGasPrice);
    const l1 = raw.l1Fee ? BigInt(raw.l1Fee) : 0n;
    const l2 = gasUsed * price;
    out.row({ label: e.label, chain: e.chain, tx: e.tx, block: Number(raw.blockNumber), gas_used: gasUsed, effective_gas_price_wei: price, l2_fee_wei: l2, l1_fee_wei: l1, total_fee_wei: l2 + l1, items: e.items ?? "" });
    console.log(`  ${e.label}: gas ${gasUsed}, L2 fee ${l2} wei, L1 fee ${l1} wei`);
  }
  for (const p of Object.values(providers)) p.destroy();
  saveRunInfo("exp3-baselines", { source: path.basename(file), count: list.length });
  console.log(`[exp3] wrote ${out.file}`);
}

/** 由測試網驗收的證據檔與實驗資料整理出要查收據的交易清單 → data/exp3-receipts.json */
function collect() {
  const dir = path.join(__dirname, '..', 'test', 'testnet', 'evidence');
  const vault = JSON.parse(fs.readFileSync(path.join(FOUNDRY, 'deployments', '84532.json'), 'utf8')).contracts.vault.toLowerCase();
  const out = [];
  const rename = { 't06-agent: agent account funded with USDC only (no ETH)': 'ERC-20 transfer (USDC)' };
  for (const name of ['t01-core', 't04-gasless', 't05-zap', 't06-agent']) {
    const file = path.join(dir, name + '.json');
    if (!fs.existsSync(file)) continue;
    const evidence = JSON.parse(fs.readFileSync(file, 'utf8'));
    // 舊部署留下的證據不算：合約或程式可能已不同
    if (String((evidence.contracts || {}).vault || '').toLowerCase() !== vault) {
      console.log('[exp3] skip ' + name + '.json (not the current deployment)');
      continue;
    }
    for (const step of evidence.steps || []) {
      const add = (key, tx, suffix, items) => {
        if (typeof tx !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(tx)) return;
        const label = name + ': ' + step.name + (suffix ? ' [' + suffix + ']' : '');
        const chain = key === 'tx' && /Ethereum Sepolia/.test(step.name) ? 'ethereumSepolia' : 'baseSepolia';
        out.push({ label: (rename[label] || label).replace(/,/g, ';'), chain, tx, ...(items ? { items } : {}) });
      };
      // 結算交易涵蓋的憑證數：t01 的證據記在步驟內；t06 的那一筆只有一張憑證
      add('tx', step.tx, '', step.items ?? (/settled on-chain by the gateway/.test(step.name) ? 1 : undefined));
      add('creditTx', step.creditTx, 'credit');
      add('settleTx', step.settleTx, 'settle');
      for (const k of ['provider', 'user']) if (step[k] && step[k].tx) add('tx', step[k].tx, k + ' withdraw');
    }
  }
  // 逐筆鏈上支付的基準：真實 USDC 的 EIP-3009 transferWithAuthorization（exp1-testnet 的模式 A）
  const csv = path.join(__dirname, 'data', 'exp1-testnet.csv');
  if (fs.existsSync(csv)) {
    const a = fs.readFileSync(csv, "utf8").trim().split(/\r?\n/).slice(1).map((l) => l.split(",")).filter((r) => r[0] === "A" && r[3]);
    a.slice(0, 3).forEach((r, i) => out.push({ label: 'EIP-3009 transferWithAuthorization (USDC) #' + (i + 1), chain: 'baseSepolia', tx: r[3] }));
  }
  const extra = path.join(__dirname, 'data', 'exp3-receipts.extra.json');
  if (fs.existsSync(extra)) for (const e of JSON.parse(fs.readFileSync(extra, 'utf8'))) out.push(e);
  const target = path.join(__dirname, 'data', 'exp3-receipts.json');
  fs.writeFileSync(target, JSON.stringify(out, null, 2) + "\n");
  console.log('[exp3] wrote ' + target + ' (' + out.length + ' transactions)');
  return target;
}

(async () => {
  if (process.argv.includes('--collect')) return void collect();
  const f = arg("--receipts");
  if (f) await receipts(f);
  else batch();
})().catch((e) => {
  console.error("[exp3] FAILED:", e.shortMessage || e.message);
  process.exit(1);
});
