// src/indexer/handlers.js
// 鏈上事件處理器 — 設計文件 §13.2 流程 [F]
//
// 核心原則:
//   1. **鏈上是最高權威**。所有 handler 都以鏈上事件為真，覆寫 PG/Redis。
//   2. **全部冪等**。同一事件重複處理必須無副作用（reorg 重掃時會發生）。
//   3. **免審核**: 供應商建檔**只能**來自 ProviderRegistered 事件，
//      Gateway 沒有任何人工建檔路徑（syncedFromChain = true 恆成立）。

"use strict";

const { ethers } = require("ethers");
const { getPrisma, enqueueOutbox } = require("../core/db");
const redis = require("../redis");
const { DISPUTE_REASON, DISPUTE_RESOLUTION } = require("../chain/abis");

const ACTIVE_DISPUTE_STATUSES = ["OPENED", "EVIDENCE_PERIOD", "ARBITRATION"];

// ── Vault ───────────────────────────────────

/** 入金確認 → 熱帳本增額（這是使用者資金進入系統的唯一入口） */
async function onDeposit(ev, ctx) {
  const user = ethers.getAddress(ev.args.user);
  const amount = ev.args.amount;
  const prisma = getPrisma();

  await prisma.$transaction(async (tx) => {
    await tx.user.upsert({
      where: { address: user },
      create: { address: user, depositedTotal: amount, availableBalance: amount, primaryChainId: ctx.chainId },
      update: { depositedTotal: { increment: amount }, availableBalance: { increment: amount } },
    });

    await _recordTx(tx, ev, ctx, { type: "DEPOSIT", userAddress: user, grossAmount: amount, netAmount: amount });

    await enqueueOutbox(tx, {
      aggregateType: "User",
      aggregateId: user,
      eventType: "BALANCE_CREDITED",
      payload: { address: user, amount, reason: "deposit" },
    });
  });

  // 熱帳本同步（Outbox 亦會重放，此處為加速）
  await redis.balance.increaseAvailable(user, amount);
}

/** 出金確認 → 標記交易終態（餘額已於簽發 proof 時扣除） */
async function onUserWithdrawn(ev, ctx) {
  const user = ethers.getAddress(ev.args.user);
  const prisma = getPrisma();

  await prisma.$transaction(async (tx) => {
    await tx.user.update({
      where: { address: user },
      data: { withdrawnTotal: { increment: ev.args.amount } },
    });
    await _finalizeWithdrawTx(tx, ev, ctx, { userAddress: user, type: "USER_WITHDRAW" });
  });
}

async function onProviderWithdrawn(ev, ctx) {
  const provider = ethers.getAddress(ev.args.provider);
  const prisma = getPrisma();
  await prisma.$transaction(async (tx) => {
    await _finalizeWithdrawTx(tx, ev, ctx, { providerAddress: provider, type: "PROVIDER_WITHDRAW" });
  });
}

/** 結算入帳上鏈確認 — §13.3-E 的補記依據 */
async function onSettlementPosted(ev, ctx) {
  const batchRoot = ev.args.batchRoot;
  const prisma = getPrisma();

  const batch = await prisma.settlementBatch.findUnique({ where: { batchRoot } });
  if (!batch) {
    // 鏈上有但 PG 沒有：異常（可能是他人送的批次，或 PG 資料遺失）
    console.error(
      JSON.stringify({
        level: "alert",
        type: "settlement_batch_unknown_onchain",
        batchRoot,
        txHash: ev.transactionHash,
        hint: "鏈上出現本系統未記錄的結算批次，需人工核對",
      })
    );
    return;
  }

  if (batch.status === "POSTED") return; // 冪等

  await prisma.settlementBatch.update({
    where: { batchRoot },
    data: { status: "POSTED", txHash: ev.transactionHash, postedAt: new Date() },
  });
}

/** Exit 放款確認 — 免信任逃生梯完成 */
async function onExitExecuted(ev, ctx) {
  const account = ethers.getAddress(ev.args.account);
  const amount = ev.args.amount;
  const prisma = getPrisma();

  await prisma.$transaction(async (tx) => {
    await _recordTx(tx, ev, ctx, {
      type: "USER_WITHDRAW",
      userAddress: account,
      grossAmount: amount,
      netAmount: amount,
      status: "SUCCESS",
    });
  });

  // Exit 繞過 Gateway，熱帳本未曾扣款 → 此處必須同步扣除
  const { available } = await redis.balance.getBalance(account);
  const deduct = available < amount ? available : amount;
  if (deduct > 0n) await redis.balance.decreaseAvailable(account, deduct);

  console.log(
    JSON.stringify({
      level: "info",
      type: "exit_executed",
      account,
      amount: amount.toString(),
      hint: "使用者經免信任逃生梯取回資金",
    })
  );
}

// ── Registry（免審核上架的機制基礎）────────

/**
 * 供應商註冊 → 自動建檔
 *
 * 這是「免審核」的實作點：供應商資料**只能**由本 handler 建立，
 * Gateway 沒有任何人工新增路徑。信任來源是鏈上質押金，不是平台審核。
 */
async function onProviderRegistered(ev, ctx) {
  const provider = ethers.getAddress(ev.args.provider);
  const pubKeyBytes = ev.args.pubKey;
  // pubKey 為選填 metadata（純支付定位）：空 bytes → null
  const pubKey =
    pubKeyBytes && pubKeyBytes !== "0x" && ethers.dataLength(pubKeyBytes) === 32
      ? Buffer.from(ethers.getBytes(pubKeyBytes)).toString("base64")
      : null;

  const prisma = getPrisma();
  const data = {
    endpointUrl: ev.args.endpointUrl,
    pubKey,
    openapiURI: ev.args.openapiURI || null,
    stakeToken: ethers.getAddress(ev.args.stakeToken),
    stakeAmount: ev.args.stakeAmount,
    isActive: true,
    chainId: ctx.chainId,
    syncedFromChain: true, // 免審核原則標記
  };

  await prisma.$transaction(async (tx) => {
    await tx.provider.upsert({
      where: { address: provider },
      create: { address: provider, ...data },
      update: data,
    });
    await enqueueOutbox(tx, {
      aggregateType: "Provider",
      aggregateId: provider,
      eventType: "PROVIDER_SYNCED",
      payload: {
        address: provider,
        metadata: {
          endpointUrl: data.endpointUrl,
          pubKey: pubKey || "",
          openapiURI: data.openapiURI || "",
          stakeAmount: data.stakeAmount.toString(),
          isActive: "true",
          tags: [],
          supportedChains: [ctx.chainId],
        },
      },
    });
  });

  await redis.provider.addActiveProvider(provider, Number(data.stakeAmount));
  await redis.provider.addToChainIndex(provider, ctx.chainId);
}

async function onProviderUpdated(ev, ctx) {
  const provider = ethers.getAddress(ev.args.provider);
  const isActive = ev.args.isActive;
  const prisma = getPrisma();

  const existing = await prisma.provider.findUnique({ where: { address: provider } });
  if (!existing) return; // 未註冊即更新：忽略（鏈上不可能發生）

  await prisma.provider.update({
    where: { address: provider },
    data: { endpointUrl: ev.args.endpointUrl, isActive, openapiURI: ev.args.openapiURI || null },
  });

  await redis.provider.invalidateMetadata(provider);
  if (isActive) {
    await redis.provider.addActiveProvider(provider, Number(existing.stakeAmount));
  } else {
    await redis.provider.removeActiveProvider(provider);
  }
}

async function onProviderUnstakeInitiated(ev, ctx) {
  const provider = ethers.getAddress(ev.args.provider);
  await getPrisma().provider.update({
    where: { address: provider },
    data: {
      isActive: false,
      cooldownEnd: new Date(Number(ev.args.cooldownEndTimestamp) * 1000),
    },
  });
  await redis.provider.removeActiveProvider(provider);
  await redis.provider.invalidateMetadata(provider);
}

async function onProviderUnstaked(ev, ctx) {
  const provider = ethers.getAddress(ev.args.provider);
  await getPrisma().provider.update({
    where: { address: provider },
    data: { isActive: false, stakeAmount: 0n, cooldownEnd: null },
  });
  await redis.provider.removeActiveProvider(provider);
}

async function onProviderSlashed(ev, ctx) {
  const provider = ethers.getAddress(ev.args.provider);
  const amount = ev.args.slashedAmount;
  const prisma = getPrisma();

  await prisma.$transaction(async (tx) => {
    await tx.provider.update({
      where: { address: provider },
      data: { stakeAmount: { decrement: amount } },
    });
    await tx.treasuryLedger.create({
      data: { type: "SLASH_INCOME", amount, chainId: ctx.chainId, note: `dispute:${ev.args.disputeId}` },
    });
    await tx.auditLog.create({
      data: {
        action: "PROVIDER_SLASHED",
        actorAddress: provider,
        actorRole: "provider",
        targetId: ev.args.disputeId,
        targetType: "Dispute",
        details: { slashedAmount: amount.toString(), txHash: ev.transactionHash },
      },
    });
  });
}

// ── Dispute ─────────────────────────────────

/**
 * 爭議開啟 → 凍結供應商
 *
 * 資料流原則（§9）: 鏈上為唯一權威，PG/Redis 一律由 Indexer 回寫。
 * Gateway 不在同一請求內同步寫三個系統。
 */
async function onDisputeOpened(ev, ctx) {
  const onChainId = ev.args.disputeId;
  const user = ethers.getAddress(ev.args.user);
  const provider = ethers.getAddress(ev.args.provider);
  const reason = DISPUTE_REASON[Number(ev.args.reason)] || "SERVICE_NOT_DELIVERED";
  const prisma = getPrisma();

  // 冪等：同一鏈上 disputeId 只建一次
  const existing = await prisma.dispute.findFirst({ where: { onChainDisputeId: onChainId } });
  if (existing) return;

  // macaroonId 為 bytes32，需回查 UUID（PG 以 UUID 為主鍵）
  const macaroonBytes32 = ev.args.macaroonId;
  const ticket = await _findMacaroonByBytes32(macaroonBytes32);
  if (!ticket) {
    console.error(
      JSON.stringify({
        level: "alert",
        type: "dispute_macaroon_unknown",
        onChainDisputeId: onChainId,
        macaroonBytes32,
        hint: "鏈上爭議指向本系統未知的 Macaroon（雙簽驗證應已阻擋，需人工核對）",
      })
    );
    return;
  }

  const created = await prisma.$transaction(async (tx) => {
    const d = await tx.dispute.create({
      data: {
        macaroonId: ticket.macaroonId,
        userAddress: user,
        providerAddress: provider,
        reason,
        status: "EVIDENCE_PERIOD",
        disputedAmount: ev.args.amount,
        evidenceDeadline: new Date(Date.now() + 48 * 3600 * 1000),
        onChainDisputeId: onChainId,
      },
    });
    await tx.macaroonTicket.update({
      where: { macaroonId: ticket.macaroonId },
      data: { status: "DISPUTED" },
    });
    await enqueueOutbox(tx, {
      aggregateType: "Dispute",
      aggregateId: d.id,
      eventType: "DISPUTE_OPENED",
      payload: {
        userAddress: user,
        providerAddress: provider,
        macaroonId: ticket.macaroonId,
        disputedAmount: ev.args.amount,
        status: "EVIDENCE_PERIOD",
        onChainDisputeId: onChainId,
        evidenceDeadline: Math.floor(Date.now() / 1000) + 48 * 3600,
      },
    });
    return d;
  });

  // 凍結（Set；多筆爭議正確累積 — F8）
  await redis.dispute.freezeProvider(provider, created.id);
}

async function onDisputeResolved(ev, ctx) {
  await _closeDispute(ev, ctx, {
    resolution: DISPUTE_RESOLUTION[Number(ev.args.resolution)],
    refundAmount: ev.args.refundAmount,
    slashAmount: ev.args.slashAmount,
    status: Number(ev.args.resolution) === 2 ? "REJECTED" : "RESOLVED",
  });
}

async function onDisputeAutoResolved(ev, ctx) {
  await _closeDispute(ev, ctx, {
    resolution: "FULL_REFUND",
    refundAmount: ev.args.refundAmount,
    slashAmount: 0n,
    status: "AUTO_RESOLVED",
  });
}

async function _closeDispute(ev, ctx, { resolution, refundAmount, slashAmount, status }) {
  const onChainId = ev.args.disputeId;
  const prisma = getPrisma();

  const d = await prisma.dispute.findFirst({ where: { onChainDisputeId: onChainId } });
  if (!d) return;
  if (["RESOLVED", "REJECTED", "AUTO_RESOLVED"].includes(d.status)) return; // 冪等

  await prisma.$transaction(async (tx) => {
    await tx.dispute.update({
      where: { id: d.id },
      data: { status, resolution, refundAmount, slashAmount, resolvedAt: new Date() },
    });
    if (refundAmount > 0n) {
      await tx.user.update({
        where: { address: d.userAddress },
        data: { availableBalance: { increment: refundAmount } },
      });
    }
    await enqueueOutbox(tx, {
      aggregateType: "Dispute",
      aggregateId: d.id,
      eventType: "DISPUTE_RESOLVED",
      payload: { providerAddress: d.providerAddress, status, refundAmount, slashAmount },
    });
  });

  // 只解除該筆爭議 —— 供應商若仍有其他爭議，凍結必須維持（F8）
  await redis.dispute.unfreezeProvider(d.providerAddress, d.id);
  if (refundAmount > 0n) {
    await redis.balance.increaseAvailable(d.userAddress, refundAmount);
  }
}

async function onEvidenceSubmitted(ev, ctx) {
  const d = await getPrisma().dispute.findFirst({ where: { onChainDisputeId: ev.args.disputeId } });
  if (!d) return;

  const submitter = ethers.getAddress(ev.args.submitter);
  const role = submitter.toLowerCase() === d.userAddress.toLowerCase() ? "user" : "provider";

  // 冪等：同一 (dispute, submitter, hash) 只記一次
  const exists = await getPrisma().disputeEvidence.findFirst({
    where: { disputeId: d.id, submitterAddress: submitter, evidenceHash: ev.args.evidenceHash },
  });
  if (exists) return;

  await getPrisma().disputeEvidence.create({
    data: {
      disputeId: d.id,
      submitterAddress: submitter,
      submitterRole: role,
      evidenceHash: ev.args.evidenceHash,
    },
  });
}

// ── ExitManager ─────────────────────────────

async function onExitRequested(ev, ctx) {
  const account = ethers.getAddress(ev.args.account);
  console.log(
    JSON.stringify({
      level: "info",
      type: "exit_requested",
      account,
      exitId: ev.args.exitId.toString(),
      amount: ev.args.amount.toString(),
      claimableAt: Number(ev.args.claimableAt),
      hint: "挑戰服務應於 claimableAt 前完成挑戰",
    })
  );
  // 實際挑戰由 exitChallenger worker 處理（監聽同一事件）
}

async function onExitChallenged(ev, ctx) {
  console.log(
    JSON.stringify({
      level: "info",
      type: "exit_challenged",
      account: ethers.getAddress(ev.args.account),
      challengedAmount: ev.args.challengedAmount.toString(),
      remainingClaimable: ev.args.remainingClaimable.toString(),
    })
  );
}

// ── 內部 helpers ────────────────────────────

async function _recordTx(tx, ev, ctx, fields) {
  return tx.onChainTransaction.create({
    data: {
      txHash: ev.transactionHash,
      chainId: ctx.chainId,
      logIndex: ev.index ?? ev.logIndex,
      blockNumber: BigInt(ev.blockNumber),
      status: fields.status || "SUCCESS",
      confirmations: ctx.requiredConfirmations,
      requiredConfirms: ctx.requiredConfirmations,
      ...fields,
    },
  });
}

/** 出金上鏈確認：更新既有的 PENDING 記錄，而非新增 */
async function _finalizeWithdrawTx(tx, ev, ctx, { userAddress, providerAddress, type }) {
  const where = {
    status: "PENDING",
    type,
    txHash: null,
    ...(userAddress ? { userAddress } : { providerAddress }),
    grossAmount: ev.args.amount,
  };
  const pending = await tx.onChainTransaction.findFirst({ where, orderBy: { createdAt: "asc" } });

  if (pending) {
    await tx.onChainTransaction.update({
      where: { id: pending.id },
      data: {
        txHash: ev.transactionHash,
        logIndex: ev.index ?? ev.logIndex,
        blockNumber: BigInt(ev.blockNumber),
        status: "SUCCESS",
        confirmations: ctx.requiredConfirmations,
      },
    });
  } else {
    // 找不到對應 PENDING（可能是 Exit 路徑或災難重建後）→ 補記
    await _recordTx(tx, ev, ctx, {
      type,
      userAddress,
      providerAddress,
      grossAmount: ev.args.amount,
      netAmount: ev.args.amount,
      status: "SUCCESS",
    });
  }
}

/** bytes32 macaroonId → PG UUID 主鍵 */
async function _findMacaroonByBytes32(bytes32) {
  const eip712 = require("../core/eip712");
  // 無反向映射，只能掃描近期憑證比對雜湊
  const candidates = await getPrisma().macaroonTicket.findMany({
    where: { createdAt: { gt: new Date(Date.now() - 30 * 24 * 3600 * 1000) } },
    select: { macaroonId: true },
    take: 10000,
  });
  for (const c of candidates) {
    if (eip712.macaroonIdToBytes32(c.macaroonId).toLowerCase() === bytes32.toLowerCase()) {
      return c;
    }
  }
  return null;
}

// ── 事件路由表 ──────────────────────────────

const HANDLERS = {
  // Vault
  Deposit: onDeposit,
  UserWithdrawn: onUserWithdrawn,
  ProviderWithdrawn: onProviderWithdrawn,
  SettlementPosted: onSettlementPosted,
  ExitExecuted: onExitExecuted,
  // Registry
  ProviderRegistered: onProviderRegistered,
  ProviderUpdated: onProviderUpdated,
  ProviderUnstakeInitiated: onProviderUnstakeInitiated,
  ProviderUnstaked: onProviderUnstaked,
  ProviderSlashed: onProviderSlashed,
  // Dispute
  DisputeOpened: onDisputeOpened,
  DisputeResolved: onDisputeResolved,
  DisputeAutoResolved: onDisputeAutoResolved,
  EvidenceSubmitted: onEvidenceSubmitted,
  // ExitManager
  ExitRequested: onExitRequested,
  ExitChallenged: onExitChallenged,
};

module.exports = { HANDLERS, ACTIVE_DISPUTE_STATUSES };
