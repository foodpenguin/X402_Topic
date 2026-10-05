// src/workers/cctpWatcher.js
// 來源鏈監看（規格 v3 §12）：掃描來源鏈 TokenMessengerV2 的 DepositForBurn，
// 把指向本部署 Solver 合約的燒毀寫入 CrossChainDeposit。
//
// 只掃到 head − 確認數：未達確認數的燒毀由 POST /crosschain/deposits 以交易雜湊登記（同一個唯一鍵，不會重複）。
// 這裡不動帳本，也不送任何交易。來源鏈 RPC 失敗時進度停在原地，下一輪重試。

"use strict";

const { config } = require("../core/config");
const { getPrisma } = require("../core/db");
const { makeLoop, log } = require("./loop");
const crosschain = require("../crosschain");
const cctp = require("../crosschain/cctp");

const MAX_RANGES_PER_RUN = 20;

async function ensureCursor(prisma) {
  const id = crosschain.cursorId();
  const existing = await prisma.crossChainCursor.findUnique({ where: { id } });
  if (existing) return existing;
  const start = config.crosschain.source.startBlock;
  if (start === null || start === undefined) throw new Error("CROSSCHAIN_SOURCE_START_BLOCK 未設定");
  return prisma.crossChainCursor.create({
    data: { id, sourceChainId: config.crosschain.source.chainId, startBlock: BigInt(start), scannedBlock: BigInt(start) - 1n },
  });
}

async function runOnce() {
  if (!crosschain.enabled()) return { disabled: true };
  const prisma = getPrisma();
  const src = config.crosschain.source;
  const provider = crosschain.getSourceProvider();
  const cursor = await ensureCursor(prisma);
  const out = { scannedTo: Number(cursor.scannedBlock), found: 0, head: null };

  let head;
  try {
    head = await provider.getBlockNumber();
  } catch (e) {
    await prisma.crossChainCursor.update({ where: { id: cursor.id }, data: { lastError: String(e.shortMessage || e.message).slice(0, 500) } });
    return { ...out, error: e.shortMessage || e.message };
  }
  out.head = head;
  const target = head - src.confirmations;
  let scanned = Number(cursor.scannedBlock);

  try {
    for (let i = 0; i < MAX_RANGES_PER_RUN && scanned < target; i++) {
      const from = scanned + 1;
      const to = Math.min(target, from + src.maxRange - 1);
      const logs = await provider.getLogs({
        address: src.tokenMessenger,
        topics: [cctp.DEPOSIT_FOR_BURN_TOPIC],
        fromBlock: from,
        toBlock: to,
      });
      const parsed = logs.map((l) => cctp.parseDepositLog(l));
      // 經 SourceRouter 的燒毀：同一段區塊內 Router 的 Burned 事件帶有實際付款人
      if (config.routers.source && parsed.some(Boolean)) {
        const routerLogs = await provider.getLogs({
          address: config.routers.source.address,
          topics: [cctp.ROUTER_BURNED_TOPIC],
          fromBlock: from,
          toBlock: to,
        });
        cctp.attachPayers(parsed.filter(Boolean), routerLogs);
      }
      const timestamps = new Map();
      for (let k = 0; k < logs.length; k++) {
        const l = logs[k];
        const d = parsed[k];
        if (!d) continue;
        if (!timestamps.has(l.blockNumber)) {
          const b = await provider.getBlock(l.blockNumber);
          timestamps.set(l.blockNumber, b ? b.timestamp : null);
        }
        await crosschain.upsertDeposit(prisma, d, timestamps.get(l.blockNumber));
        out.found++;
      }
      scanned = to;
      await prisma.crossChainCursor.update({
        where: { id: cursor.id },
        data: { scannedBlock: BigInt(scanned), headBlock: BigInt(head), lastError: null },
      });
    }
    if (scanned >= target) {
      // 沒有新區塊可掃時仍更新 head，讓 API 能算出確認數
      await prisma.crossChainCursor.update({ where: { id: cursor.id }, data: { headBlock: BigInt(head), lastError: null } });
    }
  } catch (e) {
    await prisma.crossChainCursor.update({
      where: { id: cursor.id },
      data: { scannedBlock: BigInt(scanned), headBlock: BigInt(head), lastError: String(e.shortMessage || e.message).slice(0, 500) },
    });
    log("error", "cctp-watcher", "source scan failed; will retry", { from: scanned + 1, error: e.shortMessage || e.message });
    return { ...out, scannedTo: scanned, error: e.shortMessage || e.message };
  }
  out.scannedTo = scanned;
  if (out.found > 0) log("info", "cctp-watcher", "burns detected", { count: out.found, scannedTo: scanned });
  return out;
}

const loop = makeLoop("cctpWatcher", () => config.crosschain.watcherPollMs, runOnce);

module.exports = { ...loop, runOnce };
