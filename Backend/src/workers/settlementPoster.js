// src/workers/settlementPoster.js
// 結算入帳 — 設計文件 §13.2 流程 [E]、§13.3-E
//
// 這是 F1 的解法：鏈下 Redis 熱帳本結算後，供應商在鏈上並無真實餘額，
// 出金必定失敗。本 worker 每小時把 netting 後的淨額批次上鏈，
// 使鏈上餘額追上熱帳本（帳實誤差上限 = 單小時結算量）。
//
// 冪等鍵: batchRoot（批內 macaroonIds 的 Merkle root）
//   同一 root 重送會被鏈上 Vault__BatchAlreadyPosted 安全擋下。

"use strict";

const { ethers } = require("ethers");
const { config } = require("../core/config");
const { getPrisma, enqueueOutbox, audit } = require("../core/db");
const chain = require("../chain");
const signer = require("../signer");

let _running = false;
let _timer = null;

/**
 * 計算批次 Merkle root
 * 排序後配對雜湊，順序無關（sorted pair）以確保任何人可獨立重算驗證
 */
function computeBatchRoot(macaroonIds) {
  if (macaroonIds.length === 0) return ethers.ZeroHash;
  let layer = macaroonIds
    .map((id) => ethers.keccak256(ethers.toUtf8Bytes(id)))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  while (layer.length > 1) {
    const next = [];
    for (let i = 0; i < layer.length; i += 2) {
      if (i + 1 === layer.length) {
        next.push(layer[i]); // 奇數節點直接上浮
      } else {
        const [x, y] = layer[i] < layer[i + 1] ? [layer[i], layer[i + 1]] : [layer[i + 1], layer[i]];
        next.push(ethers.keccak256(ethers.concat([x, y])));
      }
    }
    layer = next;
  }
  return layer[0];
}

/**
 * 啟動時補記 — §13.3-E
 *
 * 若上一輪在「上鏈成功」與「PG 標記 POSTED」之間崩潰，
 * PG 會停留在 PENDING 而鏈上其實已入帳。以鏈上為權威補記。
 */
async function reconcilePendingBatches() {
  const prisma = getPrisma();
  const pending = await prisma.settlementBatch.findMany({ where: { status: "PENDING" } });

  for (const b of pending) {
    const posted = await chain.isBatchPosted(b.batchRoot);
    if (posted === true) {
      await prisma.settlementBatch.update({
        where: { id: b.id },
        data: { status: "POSTED", postedAt: new Date() },
      });
      console.log(
        JSON.stringify({
          level: "info",
          type: "batch_reconciled_from_chain",
          batchRoot: b.batchRoot,
          hint: "上鏈已成功但 PG 未標記，已依鏈上權威補記",
        })
      );
    }
  }
}

/** 組批：撈出已結算但尚未入帳的憑證，netting 後寫入 SettlementBatch */
async function buildBatch() {
  const prisma = getPrisma();

  return prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw`
      SELECT "macaroonId", "userAddress", "providerAddress", "actualAmount"
      FROM "MacaroonTicket"
      WHERE status = 'SETTLED' AND "settlementBatchId" IS NULL
      ORDER BY "settledAt" ASC
      LIMIT ${config.settlement.batchSize}
      FOR UPDATE SKIP LOCKED
    `;

    if (rows.length === 0) return null;

    // netting: 逐使用者扣款、逐供應商入帳
    const debits = new Map();
    const credits = new Map();
    let treasuryFee = 0n;

    for (const r of rows) {
      const amt = BigInt(r.actualAmount);
      const fee = (amt * BigInt(config.settlement.feeBps)) / 10000n;
      treasuryFee += fee;

      debits.set(r.userAddress, (debits.get(r.userAddress) || 0n) + amt);
      credits.set(r.providerAddress, (credits.get(r.providerAddress) || 0n) + (amt - fee));
    }

    const macaroonIds = rows.map((r) => r.macaroonId);
    const batchRoot = computeBatchRoot(macaroonIds);

    const totalDebits = [...debits.values()].reduce((a, b) => a + b, 0n);
    const totalCredits = [...credits.values()].reduce((a, b) => a + b, 0n);

    // 不變式必須先在鏈下成立，否則上鏈必 revert 而白費 gas
    if (totalDebits !== totalCredits + treasuryFee) {
      throw new Error(
        `批次不變式不成立: Σdebits(${totalDebits}) != Σcredits(${totalCredits}) + fee(${treasuryFee})`
      );
    }

    const batch = await tx.settlementBatch.create({
      data: {
        batchRoot,
        chainId: config.chain.chainId,
        status: "PENDING",
        totalDebits,
        totalCredits,
        treasuryFee,
        macaroonCount: rows.length,
        userCount: debits.size,
        providerCount: credits.size,
      },
    });

    await tx.macaroonTicket.updateMany({
      where: { macaroonId: { in: macaroonIds } },
      data: { settlementBatchId: batch.id },
    });

    return {
      batch,
      users: [...debits.keys()],
      debits: [...debits.values()],
      providers: [...credits.keys()],
      credits: [...credits.values()],
      treasuryFee,
      macaroonIds,
    };
  });
}

/** 上鏈 */
async function postBatch(prepared) {
  const prisma = getPrisma();
  const { batch } = prepared;

  const provider = chain.getProvider();
  if (!provider) throw new Error("RPC 未設定，無法上鏈");

  const wallet = signer.getSettlementSigner(provider);
  const vault = chain.getVault(wallet);

  try {
    const tx = await vault.postSettlementBatch(
      prepared.users,
      prepared.debits,
      prepared.providers,
      prepared.credits,
      prepared.treasuryFee,
      batch.batchRoot
    );
    const receipt = await tx.wait();

    await prisma.$transaction(async (t) => {
      await t.settlementBatch.update({
        where: { id: batch.id },
        data: { status: "POSTED", txHash: receipt.hash, postedAt: new Date() },
      });
      await t.onChainTransaction.create({
        data: {
          txHash: receipt.hash,
          chainId: config.chain.chainId,
          type: "SETTLEMENT_POSTED",
          status: "SUCCESS",
          grossAmount: batch.totalDebits,
          netAmount: batch.totalCredits,
          feeAmount: batch.treasuryFee,
        },
      });
      await enqueueOutbox(t, {
        aggregateType: "SettlementBatch",
        aggregateId: batch.id,
        eventType: "SETTLEMENT_BATCH_POSTED",
        payload: { batchRoot: batch.batchRoot, txHash: receipt.hash },
      });
      await audit(t, {
        action: "SETTLEMENT_BATCH_POSTED",
        actorRole: "system",
        targetId: batch.id,
        targetType: "SettlementBatch",
        details: {
          batchRoot: batch.batchRoot,
          txHash: receipt.hash,
          totalDebits: batch.totalDebits,
          macaroonCount: batch.macaroonCount,
        },
      });
    });

    console.log(
      JSON.stringify({
        level: "info",
        type: "settlement_batch_posted",
        batchRoot: batch.batchRoot,
        txHash: receipt.hash,
        macaroonCount: batch.macaroonCount,
      })
    );
    return { success: true, txHash: receipt.hash };
  } catch (e) {
    // §13.3-E: 標記 FAILED、解除成員歸屬，下一輪以新 root 重組
    await prisma.$transaction(async (t) => {
      await t.macaroonTicket.updateMany({
        where: { settlementBatchId: batch.id },
        data: { settlementBatchId: null },
      });
      await t.settlementBatch.update({
        where: { id: batch.id },
        data: { status: "FAILED", failureReason: e.message, retryCount: { increment: 1 } },
      });
    });

    console.error(
      JSON.stringify({
        level: "alert",
        type: "settlement_batch_failed",
        batchRoot: batch.batchRoot,
        error: e.message,
        hint: "成員已解除歸屬，下一輪會以新 batchRoot 重組；連續 2 次失敗需人工介入",
      })
    );
    return { success: false, error: e.message };
  }
}

async function runOnce() {
  await reconcilePendingBatches();
  const prepared = await buildBatch();
  if (!prepared) return { skipped: true, reason: "no settled macaroons awaiting posting" };
  return postBatch(prepared);
}

async function start() {
  _running = true;
  const loop = async () => {
    if (!_running) return;
    try {
      await runOnce();
    } catch (e) {
      console.error(JSON.stringify({ level: "error", type: "settlement_poster_error", error: e.message }));
    }
    _timer = setTimeout(loop, config.settlement.intervalMs);
  };
  loop();
  console.log(
    JSON.stringify({ level: "info", msg: "settlementPoster started", intervalMs: config.settlement.intervalMs })
  );
}

function stop() {
  _running = false;
  if (_timer) clearTimeout(_timer);
}

module.exports = { start, stop, runOnce, buildBatch, postBatch, computeBatchRoot, reconcilePendingBatches };
