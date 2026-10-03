// src/workers/reconciliation.js
// 三方對帳：鏈上 ↔ PostgreSQL 帳本 ↔ Redis 投影（D8；TASK-BE-12）
//
// 對帳式（規格 v3 §7）：Indexer 已掃描到區塊 B 時，
//   Vault.getUserBalance(addr, B) = AVAILABLE + LOCKED + SPENT_UNPOSTED + WITHDRAW_PENDING
// 鏈下操作（圈存、回報、到期、出金簽發、回收）只在桶之間搬移，不改變右式；只有鏈上事件會改變它。
// 因此以同一個 PG 快照讀取 scannedBlock 與帳戶列，再查詢鏈上在該區塊的餘額，即可逐帳戶比對。
//
// 修復範圍：
//   - Redis 與 PG 不一致 → 以 PG 重寫 Redis（Redis 是投影，可安全覆寫）。
//   - 鏈上與 PG 不一致 → **只告警與記錄**，不自動調整帳本。金額差異必須由人查明來源。
//   - 有死信的帳戶另外標示為缺口（差異是預期的），不計入不一致。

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

  // 同一個快照讀取進度與帳戶
  const snap = await prisma.$transaction(
    async (tx) => {
      const state = await tx.indexerState.findUnique({ where: { id: stateId() } });
      const accounts = await tx.account.findMany();
      const dead = await tx.processedEvent.findMany({
        where: { chainId: config.chain.chainId, status: "DEAD" },
        select: { accounts: true },
      });
      return { state, accounts, dead };
    },
    { isolationLevel: "RepeatableRead" }
  );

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
  };

  const gapAll = snap.dead.some((d) => d.accounts.includes("*"));
  const gapSet = new Set(snap.dead.flatMap((d) => d.accounts));

  for (const a of snap.accounts) {
    if (a.available < 0n) out.deficits.push({ address: a.address, available: a.available.toString() });

    // 鏈上 ↔ PG
    if (snap.state && snap.state.scannedBlock >= snap.state.startBlock) {
      const onChain = await chain.getVaultBalance(a.address, Number(snap.state.scannedBlock));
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

  out.finishedAt = new Date().toISOString();
  out.consistent = out.chainMismatches.length === 0 && out.deficits.length === 0 && out.gapAccounts === 0 && out.chainUnknown === 0;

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
  return out;
}

function lastResult() {
  return _last;
}

const loop = makeLoop("reconciliation", () => config.workers.reconciliationMs, () => runOnce());

module.exports = { ...loop, runOnce, lastResult };
