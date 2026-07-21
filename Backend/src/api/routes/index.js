// src/api/routes/index.js
// REST 路由 — 對應 docs/Gateway_interface.yaml
//
// 免審核: 使用者/供應商端點皆為純簽名認證，無 API key、無審批。

"use strict";

const express = require("express");
const { ethers } = require("ethers");

const { config } = require("../../core/config");
const { ApiError } = require("../../core/errors");
const eip712 = require("../../core/eip712");
const { getPrisma } = require("../../core/db");
const redis = require("../../redis");
const chain = require("../../chain");
const signer = require("../../signer");

const issuance = require("../services/issuanceService");
const settlement = require("../services/settlementService");
const withdraw = require("../services/withdrawService");

const mw = require("../middlewares");
const { asyncRoute, rateLimit, validateAddressParam, requireAdmin, requireInternal } = mw;

const router = express.Router();

// ============================================================
// Authentication — 兩段式憑證簽發
// ============================================================

router.post(
  "/auth/macaroon/prepare",
  rateLimit("auth_macaroon"),
  asyncRoute(async (req, res) => {
    const { userAddress, providerAddress, maxCapAmount, chainId, serviceId, ttlSeconds } = req.body || {};
    if (!userAddress || !providerAddress || !maxCapAmount || chainId === undefined) {
      throw new ApiError("BAD_REQUEST", "userAddress, providerAddress, maxCapAmount, chainId are required");
    }
    res.json(
      await issuance.prepare({
        userAddress,
        providerAddress,
        maxCapAmount,
        chainId: Number(chainId),
        serviceId,
        ttlSeconds: ttlSeconds !== undefined ? Number(ttlSeconds) : undefined,
      })
    );
  })
);

router.post(
  "/auth/macaroon",
  rateLimit("auth_macaroon"),
  asyncRoute(async (req, res) => {
    const { lockAuthorization, userSignature, macaroonUuid, serviceId, callbackUrl } = req.body || {};
    if (!lockAuthorization || !userSignature || !macaroonUuid) {
      throw new ApiError("BAD_REQUEST", "lockAuthorization, userSignature, macaroonUuid are required");
    }
    _assertSafeCallbackUrl(callbackUrl);
    res.json(
      await issuance.issue({ lockAuthorization, userSignature, macaroonUuid, serviceId, callbackUrl, requestId: req.id })
    );
  })
);

// ============================================================
// Settlement — 用量回報
// ============================================================

router.post(
  "/provider/report",
  rateLimit("provider_report", { keyExtractor: (r) => null }),
  asyncRoute(async (req, res) => {
    const { macaroonId, actualAmount, reportedAt, providerSignature, usageBreakdown, metadata } = req.body || {};
    if (!macaroonId || actualAmount === undefined || reportedAt === undefined || !providerSignature) {
      throw new ApiError("BAD_REQUEST", "macaroonId, actualAmount, reportedAt, providerSignature are required");
    }
    res.json(
      await settlement.reportUsage({
        macaroonId,
        actualAmount: String(actualAmount),
        reportedAt,
        providerSignature,
        usageBreakdown,
        metadata,
        requestId: req.id,
      })
    );
  })
);

router.post(
  "/provider/report/batch",
  rateLimit("provider_report_batch", { keyExtractor: (r) => null }),
  asyncRoute(async (req, res) => {
    const { reports, batchSignature } = req.body || {};
    res.json(await settlement.reportUsageBatch({ reports, batchSignature, requestId: req.id }));
  })
);

// ============================================================
// User
// ============================================================

router.get(
  "/user/:address/balance",
  validateAddressParam,
  rateLimit("user_balance"),
  asyncRoute(async (req, res) => {
    const addr = req.params.address;
    const { available, locked } = await redis.balance.getBalance(addr);
    const onChain = await chain.getVaultBalance(addr);

    const activeMacaroons = await getPrisma().macaroonTicket.count({
      where: { userAddress: addr, status: "LOCKED" },
    });

    res.json({
      availableBalance: available.toString(),
      lockedBalance: locked.toString(),
      totalBalance: (available + locked).toString(),
      // 兩層餘額語意（設計文件 §3）：出金上限以鏈上為準
      onChainBalance: onChain !== null ? onChain.toString() : null,
      activeMacaroons,
    });
  })
);

router.post(
  "/user/:address/withdraw",
  validateAddressParam,
  rateLimit("user_withdraw"),
  asyncRoute(async (req, res) => {
    const { amount, chainId, signature, timestamp } = req.body || {};
    res.json(
      await withdraw.requestWithdraw({
        address: req.params.address,
        amount: String(amount),
        chainId,
        signature,
        timestamp,
        role: "user",
        requestId: req.id,
      })
    );
  })
);

router.get(
  "/user/:address/transactions",
  validateAddressParam,
  rateLimit("user_transactions"),
  asyncRoute(async (req, res) => {
    const { page, pageSize, skip, take } = _pagination(req);
    const where = { userAddress: req.params.address };
    if (req.query.type) where.type = req.query.type;
    if (req.query.status) where.status = req.query.status;

    const [data, total] = await Promise.all([
      getPrisma().onChainTransaction.findMany({ where, orderBy: { createdAt: "desc" }, skip, take }),
      getPrisma().onChainTransaction.count({ where }),
    ]);
    res.json({ data: data.map(_serializeTx), pagination: _pageMeta(page, pageSize, total) });
  })
);

router.get(
  "/user/:address/macaroons",
  validateAddressParam,
  rateLimit("user_macaroons"),
  asyncRoute(async (req, res) => {
    const { page, pageSize, skip, take } = _pagination(req);
    const where = { userAddress: req.params.address };
    if (req.query.status) where.status = req.query.status;

    const [data, total] = await Promise.all([
      getPrisma().macaroonTicket.findMany({ where, orderBy: { createdAt: "desc" }, skip, take }),
      getPrisma().macaroonTicket.count({ where }),
    ]);
    res.json({ data: data.map(_serializeMacaroon), pagination: _pageMeta(page, pageSize, total) });
  })
);

/**
 * 取回 LockAuthorization 與雙簽 — 爭議 / Exit 挑戰證據
 *
 * 免信任性質: 取回後使用者可**直接呼叫鏈上合約**開啟爭議或挑戰，
 * 完全不需要 Gateway 配合。Gateway 拒絕服務無法阻止求償。
 */
router.get(
  "/user/:address/macaroons/:macaroonId/authorization",
  validateAddressParam,
  rateLimit("user_macaroons"),
  asyncRoute(async (req, res) => {
    const { address, macaroonId } = req.params;
    const { signature, timestamp } = req.query;

    if (!signature || !timestamp) {
      throw new ApiError("BAD_REQUEST", "signature and timestamp query params are required");
    }
    const ts = Number(timestamp);
    const now = Math.floor(Date.now() / 1000);
    if (!Number.isFinite(ts) || Math.abs(now - ts) > config.auth.signatureWindowSeconds) {
      throw new ApiError("INVALID_SIGNATURE", "timestamp outside allowed window");
    }

    let recovered;
    try {
      recovered = eip712.recoverAuthQuerySigner({ account: address, macaroonId, timestamp: ts }, signature);
    } catch {
      throw new ApiError("INVALID_SIGNATURE");
    }
    if (!eip712.addressEquals(recovered, address)) throw new ApiError("INVALID_SIGNATURE");

    const t = await getPrisma().macaroonTicket.findUnique({ where: { macaroonId } });
    if (!t || !eip712.addressEquals(t.userAddress, address)) throw new ApiError("MACAROON_NOT_FOUND");
    if (!t.userLockSignature || !t.gatewayAttestation) {
      throw new ApiError("MACAROON_NOT_FOUND", "This macaroon predates the signature evidence chain");
    }

    const expiresAtSec = Math.floor(t.expiresAt.getTime() / 1000);
    res.json({
      lockAuthorization: {
        user: ethers.getAddress(t.userAddress),
        provider: ethers.getAddress(t.providerAddress),
        macaroonId: eip712.macaroonIdToBytes32(t.macaroonId),
        maxCap: t.maxCapAmount.toString(),
        chainId: t.chainId,
        expiresAt: expiresAtSec,
        nonce: (t.lockNonce ?? 0n).toString(),
      },
      userSignature: t.userLockSignature,
      gatewayAttestation: t.gatewayAttestation,
      macaroonUuid: t.macaroonId,
      // 14 天 DISPUTE_WINDOW（對應 Dispute.DISPUTE_WINDOW）
      disputeDeadline: expiresAtSec + 14 * 24 * 3600,
      disputeContractAddress: config.chain.contracts.dispute,
      exitManagerAddress: config.chain.contracts.exitManager,
      vaultAddress: config.chain.contracts.vault,
    });
  })
);

// ============================================================
// Provider
// ============================================================

router.post(
  "/provider/:address/withdraw",
  validateAddressParam,
  rateLimit("provider_withdraw"),
  asyncRoute(async (req, res) => {
    const { amount, chainId, signature, timestamp } = req.body || {};
    res.json(
      await withdraw.requestWithdraw({
        address: req.params.address,
        amount: String(amount),
        chainId,
        signature,
        timestamp,
        role: "provider",
        requestId: req.id,
      })
    );
  })
);

router.get(
  "/provider/:address/balance",
  validateAddressParam,
  rateLimit("provider_balance"),
  asyncRoute(async (req, res) => {
    const addr = req.params.address;
    const pending = await redis.provider.getPendingBalance(addr);
    const onChain = await chain.getVaultBalance(addr);
    const row = await getPrisma().provider.findUnique({ where: { address: addr } });

    const frozen = await redis.dispute.isProviderFrozen(addr);
    const activeMacaroons = await getPrisma().macaroonTicket.count({
      where: { providerAddress: addr, status: "LOCKED" },
    });

    res.json({
      pendingBalance: pending.toString(),
      onChainBalance: onChain !== null ? onChain.toString() : null,
      awaitingSettlement: onChain !== null ? (pending > onChain ? (pending - onChain).toString() : "0") : null,
      nextBatchEta: _nextSettlementEta(),
      totalEarned: row ? row.totalEarned.toString() : "0",
      activeMacaroons,
      isFrozen: frozen.frozen,
    });
  })
);

// ============================================================
// Discovery — 免審核服務發現
// ============================================================

router.get(
  "/providers",
  rateLimit("providers_list"),
  asyncRoute(async (req, res) => {
    const { page, pageSize, skip, take } = _pagination(req);
    const where = { isActive: true };
    if (req.query.chainId) where.supportedChains = { has: Number(req.query.chainId) };
    if (req.query.tag) where.tags = { has: String(req.query.tag) };

    const [rows, total] = await Promise.all([
      getPrisma().provider.findMany({ where, orderBy: { stakeAmount: "desc" }, skip, take }),
      getPrisma().provider.count({ where }),
    ]);

    // x402 Bazaar 相容格式（設計文件 §10.3）
    if (req.query.format === "x402-bazaar") {
      return res.json({
        x402Version: 2,
        items: rows.map((p) => ({
          resource: { url: p.endpointUrl, description: p.tags.join(", ") || undefined },
          accepts: [_paymentRequirements(p)],
          metadata: {
            providerAddress: p.address,
            stakeAmount: p.stakeAmount.toString(),
            tags: p.tags,
          },
        })),
        pagination: _pageMeta(page, pageSize, total),
      });
    }

    res.json({ data: rows.map(_serializeProvider), pagination: _pageMeta(page, pageSize, total) });
  })
);

router.get(
  "/providers/:address",
  validateAddressParam,
  rateLimit("provider_detail"),
  asyncRoute(async (req, res) => {
    const row = await getPrisma().provider.findUnique({ where: { address: req.params.address } });
    if (!row) throw new ApiError("PROVIDER_NOT_FOUND");

    const spec = await redis.provider.getOpenapiSpec(req.params.address);
    const activeDisputeCount = await getPrisma().dispute.count({
      where: { providerAddress: req.params.address, status: { in: ["OPENED", "EVIDENCE_PERIOD", "ARBITRATION"] } },
    });

    res.json({
      ..._serializeProvider(row),
      openapiSpec: spec ? JSON.parse(spec) : null,
      registeredAt: Math.floor(row.registeredAt.getTime() / 1000),
      totalEarned: row.totalEarned.toString(),
      activeDisputeCount,
      cooldownEnd: row.cooldownEnd ? Math.floor(row.cooldownEnd.getTime() / 1000) : null,
    });
  })
);

router.get(
  "/providers/:address/openapi",
  validateAddressParam,
  rateLimit("provider_openapi"),
  asyncRoute(async (req, res) => {
    const spec = await redis.provider.getOpenapiSpec(req.params.address);
    if (!spec) throw new ApiError("PROVIDER_NOT_FOUND", "No cached OpenAPI spec");
    res.type("application/json").send(spec);
  })
);

// ============================================================
// x402 v2 Facilitator（batch-settlement scheme）
// ============================================================

router.get(
  "/x402/supported",
  asyncRoute(async (req, res) => {
    res.json({
      kinds: [{ x402Version: 2, scheme: "batch-settlement", network: config.chain.caip2 }],
      extensions: [],
      signers: { [`eip155:*`]: [signer.getAddresses().attestationSigner].filter(Boolean) },
    });
  })
);

router.post(
  "/x402/verify",
  rateLimit("x402_verify"),
  asyncRoute(async (req, res) => {
    const { paymentPayload, paymentRequirements } = req.body || {};
    const out = await _x402Verify(paymentPayload, paymentRequirements);
    res.json(out);
  })
);

router.post(
  "/x402/settle",
  rateLimit("x402_settle"),
  asyncRoute(async (req, res) => {
    const { paymentPayload } = req.body || {};
    const verify = await _x402Verify(paymentPayload, req.body?.paymentRequirements);
    if (!verify.isValid) {
      return res.json({
        success: false,
        errorReason: verify.invalidReason,
        payer: verify.payer,
        transaction: "",
        network: config.chain.caip2,
      });
    }

    // batch-settlement: settle 階段**不廣播交易**，而是接受並儲存 commitment
    const p = paymentPayload.payload;
    const result = await issuance.issue({
      lockAuthorization: p.authorization,
      userSignature: p.signature,
      macaroonUuid: p.macaroonUuid,
      requestId: req.id,
    });

    res.json({
      success: true,
      payer: verify.payer,
      transaction: "", // 依 x402 規格，batch-settlement 的價值於 Redeem 階段移轉
      network: config.chain.caip2,
      amount: result.lockedAmount,
      extensions: { commitmentId: result.macaroonId, redeemEta: _nextSettlementEta() },
    });
  })
);

// ============================================================
// Settlement Batches — 公開審計
// ============================================================

router.get(
  "/settlement/batches",
  asyncRoute(async (req, res) => {
    const { page, pageSize, skip, take } = _pagination(req);
    const where = {};
    if (req.query.status) where.status = req.query.status;

    const [data, total] = await Promise.all([
      getPrisma().settlementBatch.findMany({ where, orderBy: { createdAt: "desc" }, skip, take }),
      getPrisma().settlementBatch.count({ where }),
    ]);
    res.json({ data: data.map(_serializeBatch), pagination: _pageMeta(page, pageSize, total) });
  })
);

router.get(
  "/settlement/batches/:batchRoot",
  asyncRoute(async (req, res) => {
    const batch = await getPrisma().settlementBatch.findUnique({
      where: { batchRoot: req.params.batchRoot },
      include: { macaroons: { select: { macaroonId: true } } },
    });
    if (!batch) throw new ApiError("MACAROON_NOT_FOUND", "Settlement batch not found");
    res.json({
      ..._serializeBatch(batch),
      macaroonIds: batch.macaroons.map((m) => m.macaroonId),
      onChainVerified: await chain.isBatchPosted(req.params.batchRoot),
    });
  })
);

// ============================================================
// System
// ============================================================

router.get(
  "/health",
  asyncRoute(async (req, res) => {
    const services = { redis: "down", postgresql: "down", blockchain: "down" };
    try {
      await redis.getClient().ping();
      services.redis = "up";
    } catch { /* stays down */ }
    try {
      await getPrisma().$queryRaw`SELECT 1`;
      services.postgresql = "up";
    } catch { /* stays down */ }
    try {
      if (await chain.getVaultBalance(ethers.ZeroAddress) !== null) services.blockchain = "up";
    } catch { /* stays down */ }

    const healthy = Object.values(services).every((s) => s === "up");
    const degraded = services.redis === "up" && services.postgresql === "up";

    res.status(healthy || degraded ? 200 : 503).json({
      status: healthy ? "healthy" : degraded ? "degraded" : "unhealthy",
      version: require("../../../package.json").version,
      uptime: Math.floor(process.uptime()),
      timestamp: new Date().toISOString(),
      services,
    });
  })
);

router.get(
  "/admin/metrics",
  requireAdmin,
  asyncRoute(async (req, res) => {
    const prisma = getPrisma();
    const [totalUsers, totalProviders, activeProviders, activeMacaroons, lastBatch, batchFailures] =
      await Promise.all([
        prisma.user.count(),
        prisma.provider.count(),
        prisma.provider.count({ where: { isActive: true } }),
        prisma.macaroonTicket.count({ where: { status: "LOCKED" } }),
        prisma.settlementBatch.findFirst({ where: { status: "POSTED" }, orderBy: { postedAt: "desc" } }),
        prisma.settlementBatch.count({
          where: { status: "FAILED", createdAt: { gt: new Date(Date.now() - 86400000) } },
        }),
      ]);

    const awaiting = await prisma.macaroonTicket.aggregate({
      where: { status: "SETTLED", settlementBatchId: null },
      _sum: { actualAmount: true },
    });

    const oldestOutbox = await prisma.outboxEvent.findFirst({
      where: { processed: false },
      orderBy: { createdAt: "asc" },
      select: { createdAt: true },
    });

    const lastSnapshot = await prisma.balanceSnapshot.findFirst({
      where: { isConsistent: false },
      orderBy: { createdAt: "desc" },
    });

    res.json({
      totalUsers,
      totalProviders,
      activeProviders,
      activeMacaroons,
      // §13.6 告警紅線
      reconciliationDiscrepancy: lastSnapshot ? (lastSnapshot.discrepancy ?? 0n).toString() : "0",
      awaitingSettlementTotal: (awaiting._sum.actualAmount ?? 0n).toString(),
      lastBatchPostedAt: lastBatch?.postedAt ? Math.floor(lastBatch.postedAt.getTime() / 1000) : null,
      batchPostFailures24h: batchFailures,
      outboxLagSeconds: oldestOutbox ? Math.floor((Date.now() - oldestOutbox.createdAt.getTime()) / 1000) : 0,
    });
  })
);

// ============================================================
// Deprecated — F6
// ============================================================

router.post("/x402/external-pay", (req, res, next) => {
  next(
    new ApiError(
      "FEATURE_DISABLED",
      "External payment is disabled pending F6 resolution. " +
        "x402 `exact` scheme requires an EOA payer signing EIP-3009; " +
        "the Vault is a contract and USDC does not support ERC-1271."
    )
  );
});

// ============================================================
// Helpers
// ============================================================

async function _x402Verify(paymentPayload, paymentRequirements) {
  if (!paymentPayload || paymentPayload.x402Version !== 2) {
    return { isValid: false, invalidReason: "unsupported_version" };
  }
  const accepted = paymentPayload.accepted || paymentRequirements;
  if (!accepted || accepted.scheme !== "batch-settlement") {
    return { isValid: false, invalidReason: "unsupported_scheme" };
  }
  if (accepted.network !== config.chain.caip2) {
    return { isValid: false, invalidReason: "unsupported_network" };
  }

  const p = paymentPayload.payload;
  if (!p?.signature || !p?.authorization) {
    return { isValid: false, invalidReason: "malformed_payload" };
  }

  let payer;
  try {
    payer = eip712.recoverLockAuthSigner(p.authorization, p.signature);
  } catch {
    return { isValid: false, invalidReason: "invalid_signature" };
  }
  if (!eip712.addressEquals(payer, p.authorization.user)) {
    return { isValid: false, invalidReason: "invalid_signature", payer };
  }

  // capital-backed：確認使用者確有足額資本
  const { available } = await redis.balance.getBalance(payer);
  if (available < BigInt(p.authorization.maxCap)) {
    return { isValid: false, invalidReason: "insufficient_funds", payer };
  }

  return { isValid: true, payer };
}

function _paymentRequirements(p) {
  return {
    scheme: "batch-settlement",
    network: config.chain.caip2,
    amount: "0", // 由 client 於 LockAuthorization 中指定 maxCap
    asset: config.chain.contracts.usdc,
    payTo: p.address,
    maxTimeoutSeconds: config.macaroon.maxTtlSeconds,
    extra: {
      name: "USDC",
      version: "2",
      commitmentModel: "capital-backed",
      vault: config.chain.contracts.vault,
    },
  };
}

function _assertSafeCallbackUrl(url) {
  if (!url) return;
  let u;
  try {
    u = new URL(url);
  } catch {
    throw new ApiError("BAD_REQUEST", "callbackUrl is not a valid URL");
  }
  // SSRF 防護（Gateway_interface.yaml 約束）
  if (u.protocol !== "https:") throw new ApiError("BAD_REQUEST", "callbackUrl must use https");
  const host = u.hostname;
  const blocked =
    /^(localhost|\[?::1\]?)$/i.test(host) ||
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    /^169\.254\./.test(host) ||
    /^0\./.test(host);
  if (blocked) throw new ApiError("BAD_REQUEST", "callbackUrl must not target private networks");
}

function _pagination(req) {
  const page = Math.max(1, Number(req.query.page) || 1);
  const pageSize = Math.min(100, Math.max(1, Number(req.query.pageSize) || 20));
  return { page, pageSize, skip: (page - 1) * pageSize, take: pageSize };
}

function _pageMeta(page, pageSize, totalItems) {
  return { page, pageSize, totalItems, totalPages: Math.ceil(totalItems / pageSize) };
}

function _nextSettlementEta() {
  const i = config.settlement.intervalMs;
  return Math.floor((Math.ceil(Date.now() / i) * i) / 1000);
}

function _serializeProvider(p) {
  return {
    address: p.address,
    endpointUrl: p.endpointUrl,
    pubKey: p.pubKey || null, // 選填 metadata
    openapiURI: p.openapiURI || null,
    stakeAmount: p.stakeAmount.toString(),
    isActive: p.isActive,
    tags: p.tags,
    supportedChains: p.supportedChains,
  };
}

function _serializeTx(t) {
  return {
    id: t.id,
    txHash: t.txHash,
    chainId: t.chainId,
    type: t.type,
    status: t.status,
    grossAmount: t.grossAmount.toString(),
    netAmount: t.netAmount.toString(),
    feeAmount: t.feeAmount.toString(),
    tokenAddress: t.tokenAddress,
    blockNumber: t.blockNumber ? Number(t.blockNumber) : null,
    confirmations: t.confirmations,
    createdAt: t.createdAt.toISOString(),
  };
}

function _serializeMacaroon(m) {
  return {
    macaroonId: m.macaroonId,
    providerAddress: m.providerAddress,
    maxCapAmount: m.maxCapAmount.toString(),
    actualAmount: m.actualAmount ? m.actualAmount.toString() : null,
    refundedAmount: m.refundedAmount ? m.refundedAmount.toString() : null,
    status: m.status,
    chainId: m.chainId,
    serviceId: m.serviceId,
    expiresAt: Math.floor(m.expiresAt.getTime() / 1000),
    settledAt: m.settledAt ? m.settledAt.toISOString() : null,
    settlementBatchId: m.settlementBatchId,
    createdAt: m.createdAt.toISOString(),
  };
}

function _serializeBatch(b) {
  return {
    batchRoot: b.batchRoot,
    chainId: b.chainId,
    status: b.status,
    txHash: b.txHash,
    totalDebits: b.totalDebits.toString(),
    totalCredits: b.totalCredits.toString(),
    treasuryFee: b.treasuryFee.toString(),
    macaroonCount: b.macaroonCount,
    userCount: b.userCount,
    providerCount: b.providerCount,
    postedAt: b.postedAt ? b.postedAt.toISOString() : null,
    createdAt: b.createdAt.toISOString(),
  };
}

module.exports = router;
