// src/indexer/index.js
// Indexer — 設計文件 §13.1 ④、§13.2 流程 [F]
//
// 職責: 鏈上（最高權威層）→ PostgreSQL → Redis 的單向同步。
//
// 三道防護:
//   1. **確認數等待** — 防 reorg（ETH=12, L2=1）
//   2. **雙層冪等** — Redis SETNX indexer:event:{chain}:{tx}:{log}
//                     + DB @@unique([chainId, txHash, logIndex])
//   3. **水位持久化** — IndexerCursor，重啟後從斷點續掃
//
// 為何這是端到端運作的必要條件:
//   沒有 Indexer，使用者鏈上 deposit 的資金永遠不會出現在 Redis 熱帳本，
//   供應商註冊也不會出現在服務發現 —— 整個系統的入口是關閉的。

"use strict";

const { ethers } = require("ethers");
const { config, validate } = require("../core/config");
const { getPrisma, disconnect } = require("../core/db");
const redis = require("../redis");
const chain = require("../chain");
const abis = require("../chain/abis");
const { HANDLERS } = require("./handlers");

// 各鏈所需確認數（防 reorg）
const CONFIRMATIONS = {
  1: 12,        // Ethereum mainnet
  11155111: 3,  // Sepolia（測試網，較快）
  8453: 1,      // Base
  84532: 1,     // Base Sepolia
  10: 1,        // Optimism
  42161: 1,     // Arbitrum
};

const POLL_INTERVAL_MS = Number(process.env.INDEXER_POLL_MS || 5000);
const MAX_BLOCK_RANGE = Number(process.env.INDEXER_MAX_RANGE || 2000);

let _running = false;
let _timer = null;

/** 監聽目標: 合約地址 + 事件 ABI */
function buildTargets() {
  const c = config.chain.contracts;
  const targets = [];
  const add = (name, address, events) => {
    if (address) targets.push({ name, address: ethers.getAddress(address), iface: new ethers.Interface(events) });
  };
  add("Vault", c.vault, abis.VAULT_EVENTS);
  add("Registry", c.registry, abis.REGISTRY_EVENTS);
  add("Dispute", c.dispute, abis.DISPUTE_EVENTS);
  add("ExitManager", c.exitManager, abis.EXIT_MANAGER_EVENTS);
  add("CrossChainSettlement", c.crossChainSettlement, abis.CROSS_CHAIN_EVENTS);
  add("Solver", c.solver, abis.SOLVER_EVENTS);
  return targets;
}

function requiredConfirmations() {
  return CONFIRMATIONS[config.chain.chainId] ?? 12;
}

/** 讀取水位；首次啟動從 INDEXER_START_BLOCK 或當前區塊起算 */
async function getCursor(target, provider) {
  const id = `${config.chain.chainId}:${target.address}:*`;
  const row = await getPrisma().indexerCursor.findUnique({ where: { id } });
  if (row) return Number(row.lastBlockNumber);

  const start = process.env.INDEXER_START_BLOCK
    ? Number(process.env.INDEXER_START_BLOCK)
    : await provider.getBlockNumber();

  await getPrisma().indexerCursor.create({
    data: {
      id,
      chainId: config.chain.chainId,
      contractAddress: target.address,
      eventName: "*",
      lastBlockNumber: BigInt(start),
    },
  });
  return start;
}

async function setCursor(target, blockNumber, logIndex = 0) {
  const id = `${config.chain.chainId}:${target.address}:*`;
  await getPrisma().indexerCursor.update({
    where: { id },
    data: { lastBlockNumber: BigInt(blockNumber), lastLogIndex: logIndex },
  });
}

/**
 * 處理單一事件 — 雙層冪等
 * @returns {Promise<'processed'|'duplicate'|'unhandled'|'failed'>}
 */
async function processLog(log, target, ctx) {
  let parsed;
  try {
    parsed = target.iface.parseLog({ topics: [...log.topics], data: log.data });
  } catch {
    return "unhandled"; // 非本合約關注的事件
  }
  if (!parsed) return "unhandled";

  const handler = HANDLERS[parsed.name];
  if (!handler) return "unhandled";

  // 第一層冪等: Redis SETNX（24h TTL）
  const fresh = await redis.indexer.markEventProcessed(ctx.chainId, log.transactionHash, log.index);
  if (!fresh) return "duplicate";

  const ev = {
    args: parsed.args,
    name: parsed.name,
    transactionHash: log.transactionHash,
    blockNumber: log.blockNumber,
    index: log.index,
  };

  try {
    // 第二層冪等在各 handler 內（DB 唯一鍵 / 狀態檢查）
    await handler(ev, ctx);
    return "processed";
  } catch (e) {
    // 處理失敗 → 撤銷 Redis 標記，讓下一輪重試
    try {
      await redis.getClient().del(
        require("../redis/keyBuilder").keys.indexerEvent(ctx.chainId, log.transactionHash, log.index)
      );
    } catch { /* 撤銷失敗則靠 24h TTL 自然過期 */ }

    console.error(
      JSON.stringify({
        level: "error",
        type: "indexer_handler_failed",
        event: parsed.name,
        contract: target.name,
        txHash: log.transactionHash,
        logIndex: log.index,
        error: e.message,
      })
    );
    return "failed";
  }
}

/** 掃描單一合約的區塊區間 */
async function scanTarget(target, provider, safeBlock) {
  const from = (await getCursor(target, provider)) + 1;
  if (from > safeBlock) return { scanned: 0, processed: 0 };

  const to = Math.min(safeBlock, from + MAX_BLOCK_RANGE - 1);

  const logs = await provider.getLogs({ address: target.address, fromBlock: from, toBlock: to });

  const ctx = { chainId: config.chain.chainId, requiredConfirmations: requiredConfirmations() };
  let processed = 0;
  let failed = 0;

  for (const log of logs) {
    const r = await processLog(log, target, ctx);
    if (r === "processed") processed++;
    if (r === "failed") failed++;
  }

  // 有失敗事件時**不推進水位**，下一輪重掃該區間（冪等保證重掃安全）
  if (failed === 0) {
    await setCursor(target, to);
  } else {
    console.warn(
      JSON.stringify({
        level: "warn",
        type: "indexer_cursor_held",
        contract: target.name,
        range: [from, to],
        failed,
        hint: "有事件處理失敗，水位不推進以便重試",
      })
    );
  }

  return { scanned: to - from + 1, processed, failed };
}

async function runOnce() {
  const provider = chain.getProvider();
  if (!provider) throw new Error("RPC 未設定，Indexer 無法運作");

  const head = await provider.getBlockNumber();
  const safeBlock = head - requiredConfirmations();
  if (safeBlock < 0) return { skipped: true };

  const targets = buildTargets();
  const results = [];
  for (const t of targets) {
    results.push({ target: t.name, ...(await scanTarget(t, provider, safeBlock)) });
  }

  const totalProcessed = results.reduce((a, r) => a + (r.processed || 0), 0);
  if (totalProcessed > 0) {
    console.log(JSON.stringify({ level: "info", type: "indexer_batch", head, safeBlock, results }));
  }
  return { head, safeBlock, results };
}

async function start() {
  validate("indexer");
  await redis.initialize();

  const targets = buildTargets();
  if (targets.length === 0) {
    throw new Error("未設定任何合約地址，Indexer 無事可做");
  }

  _running = true;
  const loop = async () => {
    if (!_running) return;
    try {
      await runOnce();
    } catch (e) {
      console.error(JSON.stringify({ level: "error", type: "indexer_loop_error", error: e.message }));
    }
    _timer = setTimeout(loop, POLL_INTERVAL_MS);
  };
  loop();

  console.log(
    JSON.stringify({
      level: "info",
      msg: "indexer started",
      chainId: config.chain.chainId,
      confirmations: requiredConfirmations(),
      targets: targets.map((t) => `${t.name}@${t.address}`),
    })
  );

  const shutdown = async (sig) => {
    console.log(JSON.stringify({ level: "info", msg: `received ${sig}, stopping indexer` }));
    stop();
    await disconnect();
    process.exit(0);
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

function stop() {
  _running = false;
  if (_timer) clearTimeout(_timer);
}

if (require.main === module) {
  start().catch((e) => {
    console.error(JSON.stringify({ level: "fatal", msg: e.message, stack: e.stack }));
    process.exit(1);
  });
}

module.exports = { start, stop, runOnce, processLog, scanTarget, buildTargets, requiredConfirmations, CONFIRMATIONS };
