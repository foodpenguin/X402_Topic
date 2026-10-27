// src/workers/reclaimCron.js
// 回收逾期未使用的出金 proof（TASK-BE-05；CR-WD-01）
//
// 一張 proof 的款項只在下列條件**全部確定**時才退回可用餘額：
//   1. finality 區塊的時間已超過 proof 的 deadline（之後不可能再有期限內的出金被納入）；
//   2. 在同一個 finality 區塊查詢 Vault.isNonceUsed 為 false。
// RPC 錯誤或狀態未知 → 不動作，下一輪再試。nonce 已使用 → 由 Indexer 依 Withdrawn 事件銷帳。
// 舊版在查詢失敗時當成「未使用」而退款，造成已出金的款項再次入帳；此處一律不猜。

"use strict";

const { config } = require("../core/config");
const { getPrisma, audit } = require("../core/db");
const ledger = require("../core/ledger");
const chain = require("../chain");
const { makeLoop, log } = require("./loop");

const TIME_BUDGET_MS = 30000;

/** @returns {Promise<'reclaimed'|'skipped'>} */
async function reclaim(prisma, id) {
  return prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRawUnsafe(`SELECT "status"::text AS status FROM "Withdrawal" WHERE "id" = $1::uuid FOR UPDATE`, id);
    if (rows.length === 0 || rows[0].status !== "PENDING") return "skipped";
    const w = await tx.withdrawal.findUnique({ where: { id } });
    await tx.withdrawal.update({ where: { id }, data: { status: "RECLAIMED", reclaimedAt: new Date() } });
    await ledger.applyOp(tx, {
      opKey: `reclaim:${id}`,
      kind: "reclaim",
      refType: "Withdrawal",
      refId: id,
      entries: [
        { address: w.account, bucket: ledger.BUCKET.WITHDRAW_PENDING, delta: -w.amount },
        { address: w.account, bucket: ledger.BUCKET.AVAILABLE, delta: w.amount },
      ],
    });
    await audit(tx, {
      action: "WITHDRAW_PROOF_RECLAIMED",
      actorRole: "system",
      targetId: id,
      targetType: "Withdrawal",
      details: { account: w.account, amount: w.amount, nonce: w.nonce },
    });
    return "reclaimed";
  });
}

async function runOnce() {
  const prisma = getPrisma();
  const out = { checked: 0, reclaimed: 0, used: 0, unknown: 0 };

  const fin = await chain.getFinalityHeader();
  if (!fin) {
    log("error", "reclaim", "finality block unavailable; nothing reclaimed this round");
    return { ...out, chainUnknown: true };
  }
  // deadline + 緩衝 < finality 區塊時間
  const cutoff = new Date((fin.timestamp - config.withdraw.reclaimMarginSeconds) * 1000);

  // 依 (deadline, id) 的游標往後掃（FIX_PLAN B-5）：已在鏈上使用、等 Indexer 銷帳的 proof 只被略過，
  // 不會永遠佔住每一輪的前 200 筆，讓後面逾期的 proof 無法回收
  const base = { status: "PENDING", chainId: config.chain.chainId, deadline: { lt: cutoff } };
  const until = Date.now() + TIME_BUDGET_MS;
  let after = null;
  scan: for (;;) {
    const candidates = await prisma.withdrawal.findMany({
      where: after ? { AND: [base, { OR: [{ deadline: { gt: after.deadline } }, { deadline: after.deadline, id: { gt: after.id } }] }] } : base,
      orderBy: [{ deadline: "asc" }, { id: "asc" }],
      take: config.workers.scanBatchSize,
    });
    for (const w of candidates) {
      out.checked++;
      const used = await chain.isNonceUsed(w.account, w.nonce, fin.number);
      if (used === null) {
        out.unknown++;
        break scan; // RPC 不可用：這一輪不再查
      }
      if (used) {
        out.used++; // 已在鏈上使用：等待 Indexer 套用 Withdrawn 事件
        continue;
      }
      if ((await reclaim(prisma, w.id)) === "reclaimed") out.reclaimed++;
    }
    if (candidates.length < config.workers.scanBatchSize || Date.now() > until) break;
    after = candidates[candidates.length - 1];
  }

  if (out.reclaimed || out.unknown) log("info", "reclaim", "round complete", out);
  return out;
}

const loop = makeLoop("reclaim", () => config.workers.reclaimCronMs, runOnce);

module.exports = { ...loop, runOnce, reclaim };
