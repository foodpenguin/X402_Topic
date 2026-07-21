// src/workers/reclaimCron.js
// 逾期未上鏈的出金回收 — 設計文件 §13.3-D
//
// 情境: 使用者取得 WithdrawProof 後**未上鏈**（放棄、錢包出錯、gas 不足）。
//   此時 Redis/PG 餘額已扣，鏈上卻沒有對應交易 —— 錢被卡在帳面上消失。
//
// 本 worker 於 proof deadline 過後查證鏈上 isNonceUsed:
//   false → proof 確定作廢（deadline 已過，鏈上不會再接受）→ 安全退回餘額
//   true  → 使用者其實已上鏈，等 Indexer 確認即可，不動作
//
// 為何 nonce 消耗是安全的: nonce 已遞增且該筆 proof 已逾期，
//   即使攻擊者持有舊 proof 也無法再使用（鏈上 deadline 檢查會擋下）。

"use strict";

const { config } = require("../core/config");
const { getPrisma, enqueueOutbox } = require("../core/db");
const redis = require("../redis");
const chain = require("../chain");

let _running = false;
let _timer = null;

/** 單筆回收 */
async function reclaimOne(tx) {
  const prisma = getPrisma();
  const isProvider = tx.type === "PROVIDER_WITHDRAW";
  const account = isProvider ? tx.providerAddress : tx.userAddress;
  if (!account) return false;

  // 查證鏈上是否其實已使用該 nonce
  const nonceRow = isProvider
    ? await prisma.provider.findUnique({ where: { address: account }, select: { withdrawNonce: true } })
    : await prisma.user.findUnique({ where: { address: account }, select: { nonce: true } });
  const nonce = isProvider ? nonceRow?.withdrawNonce : nonceRow?.nonce;
  if (nonce === undefined || nonce === null) return false;

  const used = await chain.isNonceUsed(account, nonce);
  if (used === null) {
    // 查不到鏈上狀態 → 不動作（fail-closed：寧可晚點退，不可誤退）
    return false;
  }
  if (used) {
    // 其實已上鏈，交由 Indexer 更新終態
    return false;
  }

  // 樂觀鎖：只有仍為 PENDING 才回收
  const result = await prisma.$transaction(async (t) => {
    const updated = await t.onChainTransaction.updateMany({
      where: { id: tx.id, status: "PENDING" },
      data: { status: "FAILED" },
    });
    if (updated.count === 0) return { handled: false };

    if (isProvider) {
      await t.provider.update({
        where: { address: account },
        data: { pendingBalance: { increment: tx.grossAmount } },
      });
    } else {
      await t.user.update({
        where: { address: account },
        data: { availableBalance: { increment: tx.grossAmount } },
      });
    }

    await enqueueOutbox(t, {
      aggregateType: isProvider ? "Provider" : "User",
      aggregateId: account,
      eventType: "BALANCE_CREDITED",
      payload: { address: account, amount: tx.grossAmount, reason: "withdraw_proof_expired" },
    });

    return { handled: true };
  });

  if (!result.handled) return false;

  // Redis 退回（冪等；失敗由 Outbox 兜底）
  try {
    if (isProvider) {
      await redis.provider.increasePending(account, tx.grossAmount);
    } else {
      await redis.balance.increaseAvailable(account, tx.grossAmount);
    }
  } catch (e) {
    console.warn(
      JSON.stringify({
        level: "warn",
        type: "reclaim_redis_deferred",
        txId: tx.id,
        error: e.message,
        hint: "PG 已退回，Redis 將由 Outbox Worker 重放",
      })
    );
  }

  console.log(
    JSON.stringify({
      level: "info",
      type: "withdraw_proof_reclaimed",
      account,
      amount: tx.grossAmount.toString(),
      txId: tx.id,
      hint: "proof 逾期未上鏈，餘額已安全退回（nonce 已耗損，舊 proof 不可重放）",
    })
  );
  return true;
}

async function runOnce() {
  const prisma = getPrisma();

  // proof 有效期 + 緩衝，確保確實已逾期
  const cutoff = new Date(Date.now() - (config.withdraw.proofTtlSeconds + 300) * 1000);

  const stale = await prisma.onChainTransaction.findMany({
    where: {
      status: "PENDING",
      type: { in: ["USER_WITHDRAW", "PROVIDER_WITHDRAW"] },
      txHash: null,
      createdAt: { lt: cutoff },
    },
    take: 100,
  });

  let reclaimed = 0;
  for (const tx of stale) {
    try {
      if (await reclaimOne(tx)) reclaimed++;
    } catch (e) {
      console.error(
        JSON.stringify({ level: "error", type: "reclaim_failed", txId: tx.id, error: e.message })
      );
    }
  }

  if (reclaimed > 0) {
    console.log(JSON.stringify({ level: "info", type: "withdraw_proofs_reclaimed", count: reclaimed }));
  }
  return reclaimed;
}

async function start() {
  _running = true;
  const loop = async () => {
    if (!_running) return;
    try {
      await runOnce();
    } catch (e) {
      console.error(JSON.stringify({ level: "error", type: "reclaim_cron_error", error: e.message }));
    }
    _timer = setTimeout(loop, config.workers.expiryCronMs);
  };
  loop();
  console.log(JSON.stringify({ level: "info", msg: "reclaimCron started" }));
}

function stop() {
  _running = false;
  if (_timer) clearTimeout(_timer);
}

module.exports = { start, stop, runOnce, reclaimOne };
