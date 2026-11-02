// src/workers/expiryCron.js
// 憑證到期處理（規格 v3 §3、§8；TASK-BE-02／BE-10）
//
// 三種轉移，全部以 PG 列鎖與唯一 opKey 保護（多行程並行不會重複釋放）：
//   1. PREPARED 逾時未簽發 → CANCELLED（無資金效果）。
//   2. LOCKED 且過了 settleDeadline、鏈上確認沒有結算紀錄 → EXPIRED，全額釋放圈存。
//   3. SETTLED（X > 0）尚未上鏈且過了 settleDeadline、鏈上確認沒有結算紀錄 → VOID，
//      依 D22 反向沖銷：使用者取回 X，供應商承擔損失。
//
// 「期限已過」以 **finality 區塊的時間**判定，不用本機時鐘：只有 finality 區塊時間已超過期限，
// 才能確定之後不會再有期限內的結算被納入。「鏈上沒有紀錄」也在同一個 finality 區塊查詢。
// 鏈上狀態未知（RPC 錯誤、不支援 safe）時本輪不做 2、3 —— 未知不等於未結算。
//
// 規則 2 不在寬限期一到就釋放：供應商在 settleDeadline 前都可能合法自行送鏈（D14）。

"use strict";

const { config } = require("../core/config");
const clock = require("../core/clock");
const { getPrisma, audit } = require("../core/db");
const ledger = require("../core/ledger");
const chain = require("../chain");
const { makeLoop, log } = require("./loop");

const TX_OPTS = { timeout: 15000, maxWait: 5000 };
// 每一類每輪最多處理多久；超過時留到下一輪（從頭掃，但已釋放的列不會再出現）
const TIME_BUDGET_MS = 30000;

/**
 * 依 (settleDeadline, macaroonId) 的游標往後掃，直到沒有符合的列或用完時間（FIX_PLAN B-5）。
 * 鏈上已結算、等 Indexer 入帳的列只被略過；以游標前進，它們不會永遠佔住每一輪的前 200 筆，讓後面的列無法處理。
 * fn 回傳 false 時停止（例如鏈上狀態未知：這一輪不再查）。
 */
async function scanByDeadline(prisma, where, fn) {
  const until = Date.now() + TIME_BUDGET_MS;
  let after = null;
  for (;;) {
    const page = await prisma.macaroonTicket.findMany({
      where: after
        ? { AND: [where, { OR: [{ settleDeadline: { gt: after.settleDeadline } }, { settleDeadline: after.settleDeadline, macaroonId: { gt: after.macaroonId } }] }] }
        : where,
      select: { macaroonId: true, macaroonIdHash: true, settleDeadline: true },
      orderBy: [{ settleDeadline: "asc" }, { macaroonId: "asc" }],
      take: config.workers.scanBatchSize,
    });
    for (const t of page) if ((await fn(t)) === false) return;
    if (page.length < config.workers.scanBatchSize || Date.now() > until) return;
    after = page[page.length - 1];
  }
}

async function cancelStalePrepared(prisma) {
  const cutoff = new Date(clock.nowMs() - config.macaroon.prepareTtlSeconds * 1000);
  const r = await prisma.macaroonTicket.updateMany({
    where: { status: "PREPARED", createdAt: { lt: cutoff } },
    data: { status: "CANCELLED" },
  });
  return r.count;
}

/** @returns {Promise<'expired'|'skipped'>} */
async function expireLocked(prisma, macaroonId) {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRawUnsafe(`SELECT 1 FROM "MacaroonTicket" WHERE "macaroonId" = $1 FOR UPDATE`, macaroonId);
    const t = await tx.macaroonTicket.findUnique({ where: { macaroonId } });
    if (!t || t.status !== "LOCKED") return "skipped"; // 期間已回報或已由鏈上事件結算
    await tx.macaroonTicket.update({
      where: { macaroonId },
      data: { status: "EXPIRED", refundedAmount: t.maxCapAmount },
    });
    await ledger.applyOp(tx, {
      opKey: `expire:${macaroonId}`,
      kind: "expire",
      refType: "MacaroonTicket",
      refId: macaroonId,
      entries: [
        { address: t.userAddress, bucket: ledger.BUCKET.LOCKED, delta: -t.maxCapAmount },
        { address: t.userAddress, bucket: ledger.BUCKET.AVAILABLE, delta: t.maxCapAmount },
      ],
    });
    await audit(tx, {
      action: "MACAROON_EXPIRED",
      actorRole: "system",
      targetId: macaroonId,
      targetType: "MacaroonTicket",
      details: { released: t.maxCapAmount },
    });
    return "expired";
  }, TX_OPTS);
}

/** @returns {Promise<'voided'|'skipped'>} */
async function voidUnposted(prisma, macaroonId) {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRawUnsafe(`SELECT 1 FROM "MacaroonTicket" WHERE "macaroonId" = $1 FOR UPDATE`, macaroonId);
    const t = await tx.macaroonTicket.findUnique({ where: { macaroonId } });
    if (!t || t.status !== "SETTLED" || !["QUEUED", "SENDING"].includes(t.onChainStatus)) return "skipped";
    const x = t.actualAmount ?? 0n;
    const net = x - t.feeAmount;
    await tx.macaroonTicket.update({ where: { macaroonId }, data: { status: "VOID", onChainStatus: "VOID" } });
    await ledger.applyOp(tx, {
      opKey: `void:${macaroonId}`,
      kind: "void",
      refType: "MacaroonTicket",
      refId: macaroonId,
      entries: [
        { address: t.userAddress, bucket: ledger.BUCKET.SPENT_UNPOSTED, delta: -x },
        { address: t.userAddress, bucket: ledger.BUCKET.AVAILABLE, delta: x },
        { address: t.providerAddress, bucket: ledger.BUCKET.EARNED_UNPOSTED, delta: -net },
      ],
      earned: [{ address: t.providerAddress, delta: -net }],
    });
    await audit(tx, {
      action: "SETTLEMENT_VOIDED",
      actorRole: "system",
      targetId: macaroonId,
      targetType: "MacaroonTicket",
      details: { amount: x, provider: t.providerAddress, lastRejectReason: t.lastRejectReason, rule: "D22" },
    });
    return "voided";
  }, TX_OPTS);
}

async function runOnce() {
  const prisma = getPrisma();
  const out = { cancelled: 0, expired: 0, voided: 0, pendingOnChain: 0, chainUnknown: false };

  out.cancelled = await cancelStalePrepared(prisma);

  const fin = await chain.getFinalityHeader();
  if (!fin) {
    out.chainUnknown = true;
    log("error", "expiry", "finality block unavailable; skipping releases this round");
    return out;
  }
  const cutoff = new Date(fin.timestamp * 1000); // settleDeadline < finality 區塊時間 → 期限確定已過

  await scanByDeadline(prisma, { status: "LOCKED", chainId: config.chain.chainId, settleDeadline: { lt: cutoff } }, async (t) => {
    const rec = await chain.getSettlement(t.macaroonIdHash, fin.number);
    if (rec === null) {
      out.chainUnknown = true;
      return false; // RPC 不可用：這一輪不再查
    }
    if (rec.settled) {
      out.pendingOnChain++; // 鏈上已結算：由 Indexer 依事件入帳
      return true;
    }
    if ((await expireLocked(prisma, t.macaroonId)) === "expired") out.expired++;
    return true;
  });

  await scanByDeadline(
    prisma,
    { status: "SETTLED", onChainStatus: { in: ["QUEUED", "SENDING"] }, chainId: config.chain.chainId, settleDeadline: { lt: cutoff } },
    async (t) => {
      const rec = await chain.getSettlement(t.macaroonIdHash, fin.number);
      if (rec === null) {
        out.chainUnknown = true;
        return false;
      }
      if (rec.settled) {
        out.pendingOnChain++;
        return true;
      }
      if ((await voidUnposted(prisma, t.macaroonId)) === "voided") {
        out.voided++;
        log("alert", "expiry", "settlement voided (never posted before deadline)", { macaroonId: t.macaroonId });
      }
      return true;
    }
  );

  if (out.cancelled || out.expired || out.voided) log("info", "expiry", "round complete", out);
  return out;
}

const loop = makeLoop("expiry", () => config.workers.expiryCronMs, runOnce);

module.exports = { ...loop, runOnce, expireLocked, voidUnposted };
