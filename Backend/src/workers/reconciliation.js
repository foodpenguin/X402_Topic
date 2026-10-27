// src/workers/reconciliation.js
// 三方對帳：鏈上 ↔ PostgreSQL 帳本 ↔ Redis 投影（D8；TASK-BE-12）
//
// 對帳式（規格 v3 §7）：Indexer 已掃描到區塊 B 時，
//   Vault.getUserBalance(addr, B) = AVAILABLE + LOCKED + SPENT_UNPOSTED + WITHDRAW_PENDING
// 鏈下操作（圈存、回報、到期、出金簽發、回收）只在桶之間搬移，不改變右式；只有鏈上事件會改變它。
// 因此以同一個 PG 快照讀取 scannedBlock 與帳戶列，再查詢鏈上在該區塊的餘額，即可逐帳戶比對。
//
// 快照必須恰好對應 scannedBlock（FIX_PLAN B-8）：Indexer 逐事件提交、整輪結束才推進 scannedBlock，
// 一輪的中途帳本已含 scannedBlock 之後的事件。所以在同一個 REPEATABLE READ 快照裡同時讀 scannedBlock（S）
// 與已套用事件的最高區塊（M）：M > S 代表 Indexer 正在一輪的中途，這一輪不比對鏈上餘額（不會誤報）。
// （不用 advisory lock：Indexer 經連線池執行，每個事件各自一筆交易，session 鎖可能取得與釋放在不同的連線上。）
//
// 處理方式：
//   - Redis 與 PG 不一致 → 以 PG 重寫 Redis（Redis 是投影，可安全覆寫）。
//   - 鏈上與 PG 不一致 → 不自動調整帳本（金額差異必須由人查明來源），但「帳本高於鏈上」的帳戶寫入
//     ReconciliationHold，在解除前停止該帳戶的簽發與出金（FIX_PLAN BP-1）；之後一次比對一致即解除。
//     「帳本低於鏈上」只告警（風險在使用者自己）。無法讀取鏈上餘額時以帳戶 '*' 暫停全部（決策 D-h）。
//   - 有死信的帳戶另外標示為缺口（差異是預期的），不計入不一致，也不改變它的暫停狀態。
//   - 每一輪的結果寫入 ReconciliationRun，/admin/metrics 由此讀取（BP-2）。

"use strict";

const { config } = require("../core/config");
const { getPrisma, audit } = require("../core/db");
const redis = require("../redis");
const chain = require("../chain");
const { stateId } = require("../indexer/status");
const { makeLoop, log } = require("./loop");

let _last = null;

function sumOnChainBuckets(a) {
  return a.available + a.locked + a.spentUnposted + a.withdrawPending;
}

async function runOnce({ repairRedis = true } = {}) {
  const prisma = getPrisma();
  const startedAt = new Date();

  // 同一個快照讀取進度、已套用事件的最高區塊與帳戶
  const snap = await prisma.$transaction(
    async (tx) => {
      const state = await tx.indexerState.findUnique({ where: { id: stateId() } });
      const applied = await tx.processedEvent.aggregate({
        where: { chainId: config.chain.chainId, status: "APPLIED" },
        _max: { blockNumber: true },
      });
      const accounts = await tx.account.findMany();
      const dead = await tx.processedEvent.findMany({
        where: { chainId: config.chain.chainId, status: "DEAD" },
        select: { accounts: true },
      });
      return { state, maxApplied: applied._max.blockNumber, accounts, dead };
    },
    { isolationLevel: "RepeatableRead" }
  );
  // Indexer 正在一輪的中途：帳本含 scannedBlock 之後的事件，不能以 scannedBlock 的鏈上餘額比對
  const midRound = !!snap.state && snap.maxApplied !== null && snap.maxApplied > snap.state.scannedBlock;

  const out = {
    startedAt: startedAt.toISOString(),
    block: snap.state ? Number(snap.state.scannedBlock) : null,
    accounts: snap.accounts.length,
    chainMismatches: [],
    chainUnknown: 0,
    gapAccounts: 0,
    deficits: [],
    redisRepaired: 0,
    redisMismatches: 0,
    skipped: midRound ? "indexer is in the middle of a round; on-chain comparison skipped" : null,
    holds: { opened: 0, cleared: 0, open: 0 },
  };
  const compared = new Set(); // 這一輪比對一致或帳本低於鏈上的帳戶（可解除暫停）

  const gapAll = snap.dead.some((d) => d.accounts.includes("*"));
  const gapSet = new Set(snap.dead.flatMap((d) => d.accounts));

  for (const a of snap.accounts) {
    if (a.available < 0n) out.deficits.push({ address: a.address, available: a.available.toString() });

    // 鏈上 ↔ PG
    if (!midRound && snap.state && snap.state.scannedBlock >= snap.state.startBlock) {
      // 讀不到時再試一次：一次的 RPC 失誤不應該讓全部帳戶停止
      let onChain = await chain.getVaultBalance(a.address, Number(snap.state.scannedBlock));
      if (onChain === null) onChain = await chain.getVaultBalance(a.address, Number(snap.state.scannedBlock));
      if (onChain === null) {
        out.chainUnknown++;
      } else if (gapAll || gapSet.has(a.address)) {
        out.gapAccounts++;
      } else {
        const expected = sumOnChainBuckets(a);
        if (BigInt(onChain) !== expected) {
          out.chainMismatches.push({
            address: a.address,
            onChain: onChain.toString(),
            ledger: expected.toString(),
            diff: (BigInt(onChain) - expected).toString(),
          });
        }
        if (BigInt(onChain) >= expected) compared.add(a.address);
      }
    }

    // PG ↔ Redis
    try {
      const cached = await redis.projection.readSnapshot(a.address);
      const same =
        cached &&
        cached.version === a.version &&
        redis.projection.FIELDS.every((f) => cached[f] === BigInt(a[f]));
      // Redis 版本較新代表 PG 在快照後又有變動（投影領先於此快照），不算不一致
      if (!same && !(cached && cached.version > a.version)) {
        out.redisMismatches++;
        if (repairRedis) {
          const fresh = await prisma.account.findUnique({ where: { address: a.address } });
          await redis.projection.repairSnapshot(fresh);
          out.redisRepaired++;
        }
      }
    } catch (e) {
      log("error", "reconciliation", "redis check failed", { address: a.address, error: e.message });
    }
  }

  if (!midRound && snap.state) await _updateHolds(prisma, out, compared);
  out.holds.open = await prisma.reconciliationHold.count({ where: { chainId: config.chain.chainId, clearedAt: null } });

  out.finishedAt = new Date().toISOString();
  out.consistent =
    !midRound && out.chainMismatches.length === 0 && out.deficits.length === 0 && out.gapAccounts === 0 && out.chainUnknown === 0;

  if (out.chainMismatches.length > 0 || out.deficits.length > 0) {
    log("alert", "reconciliation", "ledger does not match on-chain balances", {
      block: out.block,
      chainMismatches: out.chainMismatches.slice(0, 20),
      deficits: out.deficits.slice(0, 20),
    });
    await audit(prisma, {
      action: "RECONCILIATION_MISMATCH",
      actorRole: "system",
      details: { block: out.block, chainMismatches: out.chainMismatches.slice(0, 100), deficits: out.deficits.slice(0, 100) },
    });
  } else if (out.redisRepaired > 0) {
    log("info", "reconciliation", "redis projection repaired from PostgreSQL", { repaired: out.redisRepaired });
  }

  _last = out;
  // 對帳在 worker 行程執行；/admin/metrics 在 API 行程，從資料庫讀（BP-2）
  await prisma.reconciliationRun
    .upsert({
      where: { id: stateId() },
      create: { id: stateId(), chainId: config.chain.chainId, lastRunAt: startedAt, result: out },
      update: { lastRunAt: startedAt, result: out },
    })
    .catch((e) => log("error", "reconciliation", "could not persist the result", { error: e.message }));
  return out;
}

/**
 * 依這一輪的結果開啟或解除暫停（BP-1）：
 *   帳本高於鏈上 → 開啟該帳戶的 LEDGER_ABOVE_CHAIN；比對一致或帳本低於鏈上 → 解除。
 *   有帳戶讀不到鏈上餘額 → 開啟 '*' 的 CHAIN_UNKNOWN；全部讀得到 → 解除。
 */
async function _updateHolds(prisma, out, compared) {
  const chainId = config.chain.chainId;
  const open = async (account, kind, detail) => {
    try {
      await prisma.reconciliationHold.create({ data: { chainId, account, kind, detail } });
      out.holds.opened++;
      log("alert", "reconciliation", "fund operations paused for an account", { account, kind, detail });
    } catch (e) {
      if (e.code !== "P2002") throw e; // 已有未解除的同一種暫停
    }
  };
  const clear = async (where) => {
    const r = await prisma.reconciliationHold.updateMany({ where: { chainId, clearedAt: null, ...where }, data: { clearedAt: new Date() } });
    out.holds.cleared += r.count;
    if (r.count > 0) log("info", "reconciliation", "fund operations resumed", where);
  };

  for (const m of out.chainMismatches) {
    if (BigInt(m.diff) < 0n) await open(m.address, "LEDGER_ABOVE_CHAIN", { block: out.block, onChain: m.onChain, ledger: m.ledger });
  }
  if (compared.size > 0) await clear({ kind: "LEDGER_ABOVE_CHAIN", account: { in: [...compared] } });
  if (out.chainUnknown > 0) await open("*", "CHAIN_UNKNOWN", { block: out.block, accounts: out.chainUnknown });
  else await clear({ kind: "CHAIN_UNKNOWN", account: "*" });
}

function lastResult() {
  return _last;
}

/** 最近一次對帳（任何行程執行的）；沒有紀錄時為 null */
async function lastPersisted(prisma = getPrisma()) {
  const row = await prisma.reconciliationRun.findUnique({ where: { id: stateId() } });
  return row ? { ...row.result, lastRunAt: row.lastRunAt.toISOString() } : null;
}

const loop = makeLoop("reconciliation", () => config.workers.reconciliationMs, () => runOnce());

module.exports = { ...loop, runOnce, lastResult, lastPersisted };
