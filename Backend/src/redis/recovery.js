// src/redis/recovery.js
// Redis 災難重建腳本 — 覆蓋設計文件 U 節 (第 445~508 行)
//
// 權威層級: 鏈上 > PostgreSQL > Redis
// Redis 作為純快取層，所有資料均可從 PostgreSQL 重建。
//
// 使用方式:
//   node src/redis/recovery.js              # 正式重建
//   node src/redis/recovery.js --dry-run    # 預覽模式 (不實際寫入)

"use strict";

require("dotenv/config");

const { PrismaClient } = require("@prisma/client");
const { getClient, disconnect } = require("./client");
const { keys, prefix } = require("./keyBuilder");

const isDryRun = process.argv.includes("--dry-run");
const prisma = new PrismaClient();

/**
 * 日誌工具
 */
function log(step, message) {
  const mode = isDryRun ? "[DRY-RUN]" : "[EXECUTE]";
  console.log(`${mode} Step ${step}: ${message}`);
}

function logDetail(message) {
  const indent = isDryRun ? "  [DRY-RUN] " : "  ";
  console.log(`${indent}${message}`);
}

/**
 * Step 1: 清除損壞資料
 * 只清除 x402:v1:* 前綴的 key，不影響其他應用
 */
async function step1_flushKeys(redis) {
  log(1, "清除現有 x402 key...");

  if (isDryRun) {
    // 統計將被清除的 key 數量
    let count = 0;
    let cursor = "0";
    do {
      const [nextCursor, foundKeys] = await redis.scan(
        cursor,
        "MATCH",
        `${prefix}:*`,
        "COUNT",
        1000
      );
      cursor = nextCursor;
      count += foundKeys.length;
    } while (cursor !== "0");
    logDetail(`將清除 ${count} 個 key`);
    return;
  }

  // 使用 SCAN + DEL 批次刪除 (避免 KEYS 阻塞)
  let cursor = "0";
  let deleted = 0;
  do {
    const [nextCursor, foundKeys] = await redis.scan(
      cursor,
      "MATCH",
      `${prefix}:*`,
      "COUNT",
      1000
    );
    cursor = nextCursor;
    if (foundKeys.length > 0) {
      await redis.del(...foundKeys);
      deleted += foundKeys.length;
    }
  } while (cursor !== "0");

  logDetail(`已清除 ${deleted} 個 key`);
}

/**
 * Step 2: 重建使用者餘額
 */
async function step2_rebuildUserBalances(redis) {
  log(2, "重建使用者餘額...");

  const users = await prisma.user.findMany({
    select: {
      address: true,
      availableBalance: true,
      lockedBalance: true,
    },
  });

  logDetail(`找到 ${users.length} 個使用者`);

  if (isDryRun) {
    for (const u of users) {
      logDetail(
        `SET ${keys.userAvailableBalance(u.address)} ${u.availableBalance}`
      );
      logDetail(
        `SET ${keys.userLockedBalance(u.address)} ${u.lockedBalance}`
      );
    }
    return;
  }

  const pipeline = redis.pipeline();
  for (const u of users) {
    pipeline.set(
      keys.userAvailableBalance(u.address),
      u.availableBalance.toString()
    );
    pipeline.set(
      keys.userLockedBalance(u.address),
      u.lockedBalance.toString()
    );
  }
  await pipeline.exec();
  logDetail(`已重建 ${users.length} 個使用者的餘額`);
}

/**
 * Step 3: 重建供應商餘額
 */
async function step3_rebuildProviderBalances(redis) {
  log(3, "重建供應商餘額...");

  const providers = await prisma.provider.findMany({
    select: {
      address: true,
      pendingBalance: true,
    },
  });

  logDetail(`找到 ${providers.length} 個供應商`);

  if (isDryRun) {
    for (const p of providers) {
      logDetail(
        `SET ${keys.providerPendingBalance(p.address)} ${p.pendingBalance}`
      );
    }
    return;
  }

  const pipeline = redis.pipeline();
  for (const p of providers) {
    pipeline.set(
      keys.providerPendingBalance(p.address),
      p.pendingBalance.toString()
    );
  }
  await pipeline.exec();
  logDetail(`已重建 ${providers.length} 個供應商的餘額`);
}

/**
 * Step 4: 重建 Solver 流動性
 */
async function step4_rebuildSolverLiquidity(redis) {
  log(4, "重建 Solver 流動性...");

  const solvers = await prisma.solver.findMany({
    select: {
      address: true,
      availableLiquidity: true,
    },
  });

  logDetail(`找到 ${solvers.length} 個 Solver`);

  if (isDryRun) {
    for (const s of solvers) {
      logDetail(
        `SET ${keys.solverLiquidity(s.address)} ${s.availableLiquidity}`
      );
    }
    return;
  }

  const pipeline = redis.pipeline();
  for (const s of solvers) {
    pipeline.set(
      keys.solverLiquidity(s.address),
      s.availableLiquidity.toString()
    );
  }
  await pipeline.exec();
  logDetail(`已重建 ${solvers.length} 個 Solver 的流動性`);
}

/**
 * Step 5: 重建出金 Nonce
 */
async function step5_rebuildNonces(redis) {
  log(5, "重建出金 Nonce...");

  const users = await prisma.user.findMany({
    select: { address: true, nonce: true },
  });
  const providers = await prisma.provider.findMany({
    select: { address: true, withdrawNonce: true },
  });
  const solvers = await prisma.solver.findMany({
    select: { address: true, withdrawNonce: true },
  });

  const total = users.length + providers.length + solvers.length;
  logDetail(`找到 ${total} 個 nonce 記錄 (${users.length} Users + ${providers.length} Providers + ${solvers.length} Solvers)`);

  if (isDryRun) {
    for (const u of users) {
      logDetail(`SET ${keys.withdrawNonce(u.address)} ${u.nonce}`);
    }
    for (const p of providers) {
      logDetail(`SET ${keys.withdrawNonce(p.address)} ${p.withdrawNonce}`);
    }
    for (const s of solvers) {
      logDetail(`SET ${keys.withdrawNonce(s.address)} ${s.withdrawNonce}`);
    }
    return;
  }

  const pipeline = redis.pipeline();
  for (const u of users) {
    pipeline.set(keys.withdrawNonce(u.address), u.nonce.toString());
  }
  for (const p of providers) {
    pipeline.set(keys.withdrawNonce(p.address), p.withdrawNonce.toString());
  }
  for (const s of solvers) {
    pipeline.set(keys.withdrawNonce(s.address), s.withdrawNonce.toString());
  }
  await pipeline.exec();
  logDetail(`已重建 ${total} 個 nonce`);
}

/**
 * Step 6: 重建進行中 Macaroon 圈存
 */
async function step6_rebuildMacaroonLocks(redis) {
  log(6, "重建進行中 Macaroon 圈存...");

  const activeMacaroons = await prisma.macaroonTicket.findMany({
    where: {
      status: "LOCKED",
      expiresAt: { gt: new Date() },
    },
    select: {
      macaroonId: true,
      userAddress: true,
      providerAddress: true,
      maxCapAmount: true,
      chainId: true,
      serviceId: true,
      caveats: true,
      expiresAt: true,
    },
  });

  logDetail(`找到 ${activeMacaroons.length} 個進行中的 Macaroon`);

  if (isDryRun) {
    for (const m of activeMacaroons) {
      const ttl = Math.max(
        0,
        Math.floor((m.expiresAt.getTime() - Date.now()) / 1000)
      );
      logDetail(
        `HSET ${keys.macaroonLocked(m.macaroonId)} ... TTL=${ttl}s`
      );
    }
    return;
  }

  const pipeline = redis.pipeline();
  for (const m of activeMacaroons) {
    const key = keys.macaroonLocked(m.macaroonId);
    const ttl = Math.max(
      1, // 至少 1 秒
      Math.floor((m.expiresAt.getTime() - Date.now()) / 1000)
    );

    const fields = {
      userAddress: m.userAddress.toLowerCase(),
      providerAddress: m.providerAddress.toLowerCase(),
      amount: m.maxCapAmount.toString(),
      chainId: m.chainId.toString(),
    };
    if (m.serviceId) fields.serviceId = m.serviceId;
    if (m.caveats) fields.caveats = JSON.stringify(m.caveats);

    pipeline.hset(key, fields);
    pipeline.expire(key, ttl);
  }
  await pipeline.exec();
  logDetail(`已重建 ${activeMacaroons.length} 個 Macaroon 圈存`);
}

/**
 * Step 6b: 重建結算冪等鎖 (Key Pattern F) — v2.0 新增
 *
 * 為何必須重建（審計發現 F12）:
 *   `idempotent:settle:{macaroonId}` 是防止供應商對同一憑證重複回報結算的鎖。
 *   Redis 全毀後若不重建，該鎖消失，7 天內已結算的憑證可被重放回報。
 *
 *   PostgreSQL 的樂觀鎖（UPDATE ... WHERE status='LOCKED'）是最終防線，
 *   但那是「事後擋下」；重建冪等鎖能讓重放在進入結算邏輯前就被拒絕，
 *   屬縱深防禦，且成本極低。
 *
 * TTL 對齊: 冪等鎖原始 TTL 為 7 天（自 settledAt 起算），
 *           重建時依剩餘時間設定，已逾 7 天者不需重建。
 */
async function step6b_rebuildSettlementIdempotency(redis) {
  log("6b", "重建結算冪等鎖...");

  const IDEMPOTENT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
  const cutoff = new Date(Date.now() - IDEMPOTENT_TTL_MS);

  const recentlySettled = await prisma.macaroonTicket.findMany({
    where: {
      status: { in: ["SETTLED", "DISPUTED"] },
      settledAt: { gt: cutoff },
    },
    select: { macaroonId: true, settledAt: true },
  });

  logDetail(`找到 ${recentlySettled.length} 筆 7 天內已結算的憑證`);

  if (isDryRun) {
    for (const m of recentlySettled) {
      logDetail(`SET ${keys.idempotentSettle(m.macaroonId)} 1 EX <剩餘秒數>`);
    }
    return;
  }

  const pipeline = redis.pipeline();
  let rebuilt = 0;
  for (const m of recentlySettled) {
    const elapsedMs = Date.now() - m.settledAt.getTime();
    const ttl = Math.floor((IDEMPOTENT_TTL_MS - elapsedMs) / 1000);
    if (ttl <= 0) continue;
    pipeline.set(keys.idempotentSettle(m.macaroonId), "1", "EX", ttl);
    rebuilt++;
  }
  await pipeline.exec();
  logDetail(`已重建 ${rebuilt} 個結算冪等鎖`);
}

/**
 * Step 7: 重建供應商索引
 */
async function step7_rebuildProviderIndices(redis) {
  log(7, "重建供應商索引...");

  const activeProviders = await prisma.provider.findMany({
    where: { isActive: true },
    select: {
      address: true,
      stakeAmount: true,
      supportedChains: true,
    },
  });

  logDetail(`找到 ${activeProviders.length} 個活躍供應商`);

  if (isDryRun) {
    for (const p of activeProviders) {
      logDetail(
        `ZADD ${keys.providersActive()} ${p.stakeAmount} ${p.address}`
      );
      for (const chainId of p.supportedChains || []) {
        logDetail(`SADD ${keys.providersChain(chainId)} ${p.address}`);
      }
    }
    return;
  }

  const pipeline = redis.pipeline();
  for (const p of activeProviders) {
    const addr = p.address.toLowerCase();
    pipeline.zadd(keys.providersActive(), Number(p.stakeAmount), addr);
    for (const chainId of p.supportedChains || []) {
      pipeline.sadd(keys.providersChain(chainId), addr);
    }
  }
  await pipeline.exec();
  logDetail(`已重建 ${activeProviders.length} 個供應商索引`);
}

/**
 * Step 8: 重建爭議凍結標記
 */
async function step8_rebuildDisputeFlags(redis) {
  log(8, "重建爭議凍結標記...");

  // 查詢所有進行中的爭議
  const activeDisputeStatuses = ["OPENED", "EVIDENCE_PERIOD", "ARBITRATION"];
  const activeDisputes = await prisma.dispute.findMany({
    where: { status: { in: activeDisputeStatuses } },
    select: {
      id: true,
      status: true,
      userAddress: true,
      providerAddress: true,
      macaroonId: true,
      disputedAmount: true,
      evidenceDeadline: true,
    },
  });

  logDetail(`找到 ${activeDisputes.length} 個進行中的爭議`);

  if (isDryRun) {
    for (const d of activeDisputes) {
      logDetail(
        `SADD ${keys.disputeFreezeProvider(d.providerAddress)} ${d.id}`
      );
      logDetail(`HSET ${keys.disputeStatus(d.id)} status=${d.status} ...`);
    }
    return;
  }

  const pipeline = redis.pipeline();
  for (const d of activeDisputes) {
    // 凍結標記 (v2.0: Set)
    // 舊版用 SET 會讓同一供應商的多筆爭議互相覆蓋，重建後只剩最後一筆，
    // 其餘進行中的爭議失去凍結保護 (F8)。SADD 可正確累積。
    pipeline.sadd(
      keys.disputeFreezeProvider(d.providerAddress),
      d.id.toString()
    );

    // 狀態快取
    const statusFields = {
      status: d.status,
      userAddress: d.userAddress.toLowerCase(),
      providerAddress: d.providerAddress.toLowerCase(),
      macaroonId: d.macaroonId,
      disputedAmount: d.disputedAmount.toString(),
    };
    if (d.evidenceDeadline) {
      statusFields.evidenceDeadline = Math.floor(
        d.evidenceDeadline.getTime() / 1000
      ).toString();
    }
    pipeline.hset(keys.disputeStatus(d.id), statusFields);
  }
  await pipeline.exec();
  logDetail(`已重建 ${activeDisputes.length} 個爭議標記`);
}

/**
 * Step 9 & 10 是手動步驟 (重啟服務 + 驗證)，這裡只輸出提示
 */
function step9_10_instructions() {
  log(9, "請依序重啟服務:");
  logDetail("1. Indexer (從 PostgreSQL IndexerCursor 繼續掃描)");
  logDetail("2. Outbox Worker (處理未消費的 OutboxEvent)");
  logDetail("3. Gateway");

  log(10, "驗證步驟:");
  logDetail("1. 觸發 BalanceSnapshot 對帳，確認 Redis <-> PostgreSQL 一致");
  logDetail("2. 檢查 key 數量是否合理");
  logDetail("3. 供應商 metadata (D) 和 OpenAPI spec (N) 會自然重建 (TTL 過期後重拉)");
  logDetail("4. Solver intent (R) 和 CCTP attestation (S) 會自然重建 (Solver Bot 重新查詢)");
  logDetail("5. Indexer 去重 key (O) 不需重建 (IndexerCursor 已記錄水位)");
}

/**
 * 主流程
 */
async function main() {
  console.log("=".repeat(60));
  console.log("  X402 Redis 災難重建腳本");
  console.log(`  模式: ${isDryRun ? "DRY-RUN (預覽，不實際寫入)" : "EXECUTE (正式執行)"}`);
  console.log(`  前綴: ${prefix}`);
  console.log("=".repeat(60));
  console.log();

  const redis = getClient();

  try {
    // 確認 Redis 連線
    await redis.ping();
    logDetail("Redis 連線正常\n");

    await step1_flushKeys(redis);
    console.log();
    await step2_rebuildUserBalances(redis);
    console.log();
    await step3_rebuildProviderBalances(redis);
    console.log();
    await step4_rebuildSolverLiquidity(redis);
    console.log();
    await step5_rebuildNonces(redis);
    console.log();
    await step6_rebuildMacaroonLocks(redis);
    console.log();
    await step6b_rebuildSettlementIdempotency(redis);
    console.log();
    await step7_rebuildProviderIndices(redis);
    console.log();
    await step8_rebuildDisputeFlags(redis);
    console.log();
    step9_10_instructions();

    console.log("\n" + "=".repeat(60));
    if (isDryRun) {
      console.log("  DRY-RUN 完成。確認無誤後，移除 --dry-run 旗標正式執行。");
    } else {
      console.log("  重建完成！請依照 Step 9~10 的指示重啟服務並驗證。");
    }
    console.log("=".repeat(60));
  } catch (err) {
    console.error("\n[FATAL] 重建過程中發生錯誤:", err);
    process.exit(1);
  } finally {
    await prisma.$disconnect();
    await disconnect();
  }
}

// 若直接執行此檔案
if (require.main === module) {
  main();
}

module.exports = { main };
