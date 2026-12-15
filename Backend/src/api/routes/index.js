// src/api/routes/index.js
// Gateway API v3 路由（契約：docs/Gateway_interface.yaml）
//
// 資料來源：
//   - 資金判斷（簽發、回報、出金）只在服務層以 PostgreSQL 帳本進行。
//   - 餘額讀取端點先讀 Redis 投影，未命中時讀 PostgreSQL 並回填；兩者不一致由對帳修復。
//   - 讀取端點為公開：內容都是鏈上可得或可由鏈上推導的資料。
//     結算證據（含簽名）需以 AuthQuery 簽名證明是當事人才可取得。

"use strict";

const express = require("express");
const { ethers } = require("ethers");
const { config } = require("../../core/config");
const { ApiError } = require("../../core/errors");
const clock = require("../../core/clock");
const { getPrisma } = require("../../core/db");
const ledger = require("../../core/ledger");
const eip712 = require("../../core/eip712");
const credential = require("../../core/credential");
const redis = require("../../redis");
const chain = require("../../chain");
const signer = require("../../signer");
const abis = require("../../chain/abis");
const indexerStatus = require("../../indexer/status");
const indexer = require("../../indexer");
const reconciliation = require("../../workers/reconciliation");

const issuance = require("../services/issuanceService");
const settlement = require("../services/settlementService");
const withdraw = require("../services/withdrawService");
const crosschainService = require("../../crosschain/service");
const gaslessService = require("../../gasless/service");
const zapService = require("../../zap/service");
const gasless = require("../../gasless");
const x402Exact = require("../../x402/exact");
const mandateService = require("../services/mandateService");
const policyService = require("../services/policyService");
const providerProfileService = require("../services/providerProfileService");
const providerPaymentInfo = require("../services/providerPaymentInfo");
const providerSdkPackage = require("../services/providerSdkPackage");
const mandateChain = require("../services/mandateChain");

const mw = require("../middlewares");
const { asyncRoute, rateLimit, rateLimitSigner, validateAddressParam, requireAdmin, requireAuthQuery } = mw;

const router = express.Router();
const byIp = { keyExtractor: () => null };
// 擁有者自己要用的寫入端點：憑證簽發（/auth/macaroon/prepare、/auth/macaroon）、出金（/user|provider/:address/withdraw）
// 與 Gasless 受理（/gasless/deposit、/gasless/burn），以及供應商的證據匯出（/provider/:address/evidence）與中介層下載（/provider/:address/sdk）。驗簽之前請求裡的地址（body、路徑或 from）只是宣稱，
// 若以它為鍵，任何人都能打滿擁有者的桶讓本人被擋，所以只以來源 IP 限流。
// IP 桶的上限維持修正前同一個 IP 的總量上限（單一地址上限 × IP_FACTOR）：換成只看 IP 並不放寬，
// 同一 IP 的總量沒有變；驗簽後另以簽名者本人限流（服務層的 assertVerified：issuanceService.issue、
// withdrawService.requestWithdraw、gasless/service 的 _submitTransfer；證據匯出在路由上的 rateLimitSigner），簽名無效的請求只算在 IP 桶。
const byIpAuth = { keyExtractor: () => null, ipFactor: redis.rateLimiter.IP_FACTOR };
const TICKET_STATUSES = ["PREPARED", "LOCKED", "SETTLED", "EXPIRED", "DISPUTED", "CANCELLED", "VOID"];
const ISSUED_STATUSES = ["LOCKED", "SETTLED", "EXPIRED", "VOID", "DISPUTED"];
const ONCHAIN_STATUSES = ["NONE", "QUEUED", "SENDING", "POSTED", "VOID"];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ── helpers ─────────────────────────────────

function _pagination(req, defaultSize = 20, maxSize = 100) {
  const page = Math.min(100000, Math.max(1, Number.parseInt(req.query.page, 10) || 1));
  const pageSize = Math.min(maxSize, Math.max(1, Number.parseInt(req.query.pageSize, 10) || defaultSize));
  return { page, pageSize, skip: (page - 1) * pageSize, take: pageSize };
}

function _pageMeta(page, pageSize, totalItems) {
  return { page, pageSize, totalItems, totalPages: Math.max(1, Math.ceil(totalItems / pageSize)) };
}

const _unix = (d) => (d ? Math.floor(new Date(d).getTime() / 1000) : null);
const _str = (v) => (v === null || v === undefined ? null : v.toString());

/** 帳戶餘額：Redis 投影優先，未命中或 Redis 不可用時讀 PG（並回填） */
async function _readAccount(address) {
  try {
    const cached = await redis.projection.readSnapshot(address);
    if (cached) return cached;
  } catch {
    /* Redis 不可用：改讀 PG */
  }
  const account = await ledger.getAccount(getPrisma(), address);
  if (account.updatedAt) {
    redis.projection.writeSnapshot(account).catch(() => {});
    return { ...account, updatedAt: account.updatedAt.toISOString() };
  }
  return account;
}

async function _asOf(account) {
  const st = await indexerStatus.getStatus(getPrisma());
  return { appliedBlock: st.appliedBlock, updatedAt: account.updatedAt || null };
}

function _nextBatchEta(lastTx) {
  const interval = Math.floor(config.settlement.intervalMs / 1000);
  const now = clock.nowSec();
  const last = lastTx ? _unix(lastTx.createdAt) : null;
  // 上次送出時間加一個週期；無紀錄或已過期時以「最晚一個週期內」表示
  return last && last + interval > now ? last + interval : now + interval;
}

function _serializeTicket(t) {
  return {
    macaroonId: t.macaroonId,
    macaroonIdHash: t.macaroonIdHash,
    userAddress: t.userAddress,
    providerAddress: t.providerAddress,
    maxCapAmount: t.maxCapAmount.toString(),
    actualAmount: _str(t.actualAmount),
    refundedAmount: _str(t.refundedAmount),
    feeAmount: t.feeAmount.toString(),
    status: t.status,
    onChainStatus: t.onChainStatus,
    onChainAmount: _str(t.onChainAmount),
    onChainTxHash: t.onChainTxHash,
    legacy: !t.settleDeadline,
    lastRejectReason: t.lastRejectReason === null ? null : abis.SETTLEMENT_REJECT_REASON[t.lastRejectReason] || "UNKNOWN",
    conflict: t.conflict,
    chainId: t.chainId,
    expiresAt: _unix(t.expiresAt),
    settleDeadline: _unix(t.settleDeadline),
    settledAt: _unix(t.settledAt),
    createdAt: t.createdAt.toISOString(),
  };
}

/** profileRow：現行商家資料（ProviderProfile 列），沒有為 null／省略；profileStatus 以有無資料判定 */
/** delegation：是否接受委託憑證（只作顯示；見 services/providerPaymentInfo.js）；沒有資料時為 unknown */
function _serializeProvider(p, profileRow, opts, delegation) {
  return {
    address: p.address,
    endpointUrl: p.endpointUrl,
    pubKey: p.pubKey,
    openapiURI: p.openapiURI,
    stakeAmount: p.stakeAmount.toString(),
    isActive: p.isActive,
    tags: p.tags,
    supportedChains: p.supportedChains,
    cooldownEnd: _unix(p.cooldownEnd),
    profile: providerProfileService.serialize(profileRow, opts),
    profileStatus: profileRow ? "complete" : "missing",
    delegation: delegation || providerPaymentInfo.view(undefined),
  };
}

function _serializeTx(t) {
  return {
    id: t.id,
    txHash: t.txHash,
    chainId: t.chainId,
    type: t.type,
    status: t.status,
    userAddress: t.userAddress,
    providerAddress: t.providerAddress,
    grossAmount: t.grossAmount.toString(),
    netAmount: t.netAmount.toString(),
    feeAmount: t.feeAmount.toString(),
    blockNumber: t.blockNumber === null ? null : Number(t.blockNumber),
    logIndex: t.logIndex,
    createdAt: t.createdAt.toISOString(),
  };
}

function _serializeDispute(d) {
  return {
    id: d.id,
    onChainDisputeId: d.onChainDisputeId,
    macaroonId: d.macaroonId,
    userAddress: d.userAddress,
    providerAddress: d.providerAddress,
    reason: d.reason,
    status: d.status,
    resolution: d.resolution,
    disputedAmount: d.disputedAmount.toString(),
    bondAmount: d.bondAmount.toString(),
    refundAmount: _str(d.refundAmount),
    slashAmount: _str(d.slashAmount),
    paidFromBalance: _str(d.paidFromBalance),
    paidFromStake: _str(d.paidFromStake),
    unpaid: _str(d.unpaid),
    evidenceDeadline: _unix(d.evidenceDeadline),
    resolvedAt: _unix(d.resolvedAt),
    openedTxHash: d.openedTxHash,
    closedTxHash: d.closedTxHash,
    createdAt: d.createdAt.toISOString(),
  };
}

// ============================================================
// Meta — 部署、協議參數與同步狀態
// ============================================================

router.get(
  "/meta",
  rateLimit("meta", byIp),
  asyncRoute(async (req, res) => {
    const params = chain.getParams();
    // 鏈上費率有短逾時：這個端點是狀態查詢，RPC 被節流時回 null（欄位本來就可為 null）比讓請求卡住好。
    // 沒有這個上限時，實測 RPC 回 429 期間 GET /v1/meta 超過 60 秒不回，而前端每次開頁都會打這支。
    const [idx, feeBps, xc] = await Promise.all([
      indexerStatus.getStatus(getPrisma()),
      chain.getSettlementFeeBps({ timeoutMs: config.chain.statusReadTimeoutMs }),
      crosschainService.metaSection(),
    ]);
    res.json({
      protocolVersion: config.chain.protocolVersion,
      chainId: config.chain.chainId,
      caip2: config.chain.caip2,
      deployment: {
        deployBlock: config.chain.deployBlock,
        contracts: Object.fromEntries(Object.entries(config.chain.contracts).map(([k, v]) => [k, ethers.getAddress(v)])),
      },
      usdcDecimals: config.chain.usdcDecimals,
      params: {
        maxMacaroonTtl: params.maxMacaroonTtl,
        reportGrace: config.macaroon.reportGraceSeconds,
        settlementGrace: params.settlementGrace,
        selfSettleWindow: params.selfSettleWindow,
        disputeWindow: params.disputeWindow,
        challengePeriod: params.challengePeriod,
        settlementIntervalSec: Math.floor(config.settlement.intervalMs / 1000),
        settlementFeeBps: feeBps === null ? null : Number(feeBps),
        providerExposureMultiplier: config.macaroon.providerExposureMultiplier,
        minWithdrawAmount: config.withdraw.minAmount.toString(),
      },
      signers: {
        attestation: signer.getAddresses().attestationSigner,
        withdraw: signer.getAddresses().withdrawSigner,
      },
      // 已揭露的信任假設：測試網沒有 timelock，owner 可即時升級與變更設定
      governance: { timelock: false },
      // 跨鏈入金（規格 v3 §12）；完整設定見 GET /crosschain/config
      crosschain: xc,
      // Gasless 代送（§13）與原子化 Zap（§14）；完整設定見 GET /gasless/config、GET /zap/config
      gasless: gaslessService.metaSection(),
      zap: zapService.metaSection(),
      indexer: idx,
      serverTime: clock.nowSec(),
    });
  })
);

// ============================================================
// 憑證簽發（兩段式）
// 限流：兩個端點在驗簽前都只以來源 IP 為鍵（byIpAuth）。prepare 本身不驗簽，PREPARED 沒有資金效果、約 120 秒後取消；
// issue 在驗簽後另以簽名者本人限流。因此第三方宣稱別人的地址，只會耗用自己 IP 的配額。
// ============================================================

router.post(
  "/auth/macaroon/prepare",
  rateLimit("auth_prepare", byIpAuth),
  asyncRoute(async (req, res) => {
    const { userAddress, providerAddress, maxCapAmount, chainId, ttlSeconds } = req.body || {};
    if (!userAddress || !providerAddress || maxCapAmount === undefined) {
      throw new ApiError("BAD_REQUEST", "userAddress, providerAddress, maxCapAmount are required");
    }
    res.json(await issuance.prepare({ userAddress, providerAddress, maxCapAmount: String(maxCapAmount), chainId, ttlSeconds }));
  })
);

router.post(
  "/auth/macaroon",
  rateLimit("auth_macaroon", byIpAuth),
  asyncRoute(async (req, res) => {
    const { lockAuthorization, userSignature } = req.body || {};
    if (!lockAuthorization || typeof lockAuthorization !== "object" || !userSignature) {
      throw new ApiError("BAD_REQUEST", "lockAuthorization and userSignature are required");
    }
    res.json(await issuance.issue({ lockAuthorization, userSignature, requestId: req.id }));
  })
);

// ============================================================
// 用量回報
// ============================================================

router.post(
  "/provider/report",
  rateLimit("provider_report", byIp),
  asyncRoute(async (req, res) => {
    const { macaroonId, actualAmount, reportedAt, providerSignature } = req.body || {};
    if (!macaroonId || actualAmount === undefined || reportedAt === undefined || !providerSignature) {
      throw new ApiError("BAD_REQUEST", "macaroonId, actualAmount, reportedAt, providerSignature are required");
    }
    res.json(await settlement.reportUsage({ macaroonId, actualAmount: String(actualAmount), reportedAt, providerSignature, requestId: req.id }));
  })
);

router.post(
  "/provider/report/batch",
  rateLimit("provider_report", byIp),
  asyncRoute(async (req, res) => {
    res.json(await settlement.reportUsageBatch({ reports: (req.body || {}).reports, requestId: req.id }));
  })
);

// ============================================================
// 結算證據（需當事人簽名）
// ============================================================

/** 單筆：使用者或供應商；AuthQuery.macaroonId = 路徑上的 id 字串 */
router.get(
  "/macaroons/:id/evidence",
  rateLimit("provider_evidence", byIp),
  requireAuthQuery((req) => req.params.id),
  asyncRoute(async (req, res) => {
    const prisma = getPrisma();
    const t = await settlement.findTicket(prisma, req.params.id);
    if (!t || t.status === "PREPARED" || t.status === "CANCELLED") throw new ApiError("CREDENTIAL_NOT_FOUND");
    if (settlement.isLegacy(t)) throw new ApiError("LEGACY_CREDENTIAL");
    if (req.authAccount !== t.userAddress && req.authAccount !== t.providerAddress) throw new ApiError("FORBIDDEN");
    const reports = await prisma.usageReportEvidence.findMany({ where: { macaroonId: t.macaroonId }, orderBy: { createdAt: "asc" } });
    res.json({
      ticket: _serializeTicket(t),
      evidence: credential.buildEvidence({ chainId: config.chain.chainId, vault: config.chain.contracts.vault, ticket: t }),
      // 收到過的全部供應商簽名回報（含被拒絕的衝突回報，可用於 Dispute.slashEquivocation）
      reports: reports.map((r) => ({
        actualAmount: r.actualAmount.toString(),
        reportedAt: r.reportedAt.toString(),
        signature: r.signature,
        accepted: r.accepted,
        rejectReason: r.rejectReason,
        receivedAt: r.createdAt.toISOString(),
      })),
    });
  })
);

/** 證據匯出的游標：上一頁最後一列的 (createdAt, macaroonId)；以 base64url 的 JSON 傳遞，內容不是秘密 */
function _encodeCursor(t) {
  return Buffer.from(JSON.stringify({ t: t.createdAt.toISOString(), m: t.macaroonId }), "utf8").toString("base64url");
}
function _decodeCursor(text) {
  try {
    const c = JSON.parse(Buffer.from(String(text), "base64url").toString("utf8"));
    const t = new Date(c.t);
    if (typeof c.t !== "string" || Number.isNaN(t.getTime()) || typeof c.m !== "string" || !UUID_RE.test(c.m)) throw new Error("bad");
    return { createdAt: t, macaroonId: c.m };
  } catch {
    throw new ApiError("BAD_REQUEST", "invalid cursor");
  }
}

/**
 * 整批匯出：供應商備份自己的證據以便 Gateway 失聯時自行結算；AuthQuery.macaroonId = "*"
 * - onChainStatus 可用逗號分隔多個值（例如 QUEUED,SENDING：等待上鏈與交易在途，Gateway 停機時最需要的兩種）
 * - 帶 cursor（空字串為第一頁）時以 (createdAt, macaroonId) 的游標分頁，回應帶 nextCursor（null 表示沒有下一頁）：
 *   匯出期間有憑證新增或狀態改變時，offset 分頁會漏掉或重複，游標不會。不帶 cursor 時維持頁碼分頁
 * - 每頁最多 200 筆（減少頁數；AuthQuery 簽名的時間窗只有 SIGNATURE_WINDOW_SECONDS）
 */
router.get(
  "/provider/:address/evidence",
  validateAddressParam,
  // 驗簽前只以來源 IP 限流（路徑上的地址只是宣稱，若以它為鍵，任何人都能讓供應商下載不了證據），驗簽後以簽名者本人限流
  rateLimit("provider_evidence", byIpAuth),
  requireAuthQuery(() => "*"),
  rateLimitSigner("provider_evidence"),
  asyncRoute(async (req, res) => {
    if (req.authAccount !== req.params.address) throw new ApiError("FORBIDDEN");
    const { page, pageSize, skip, take } = _pagination(req, 50, 200);
    const where = {
      providerAddress: req.params.address,
      chainId: config.chain.chainId,
      status: { in: ["LOCKED", "SETTLED"] },
      settleDeadline: { not: null },
    };
    if (req.query.onChainStatus) {
      const wanted = [...new Set(String(req.query.onChainStatus).split(",").map((x) => x.trim()))];
      if (wanted.length === 0 || wanted.some((x) => !ONCHAIN_STATUSES.includes(x))) throw new ApiError("BAD_REQUEST", "Unknown onChainStatus");
      where.onChainStatus = { in: wanted };
    }
    if (req.query.since) {
      const since = Number(req.query.since);
      if (!Number.isSafeInteger(since) || since < 0 || since > 4102444800) throw new ApiError("BAD_REQUEST", "since must be unix seconds");
      where.createdAt = { gte: new Date(since * 1000) };
    }
    const cursorMode = req.query.cursor !== undefined;
    const after = cursorMode && req.query.cursor !== "" ? _decodeCursor(req.query.cursor) : null;
    const pageWhere = after
      ? { AND: [where, { OR: [{ createdAt: { gt: after.createdAt } }, { createdAt: after.createdAt, macaroonId: { gt: after.macaroonId } }] }] }
      : where;
    const prisma = getPrisma();
    const [rows, total] = await Promise.all([
      prisma.macaroonTicket.findMany({
        where: pageWhere,
        orderBy: [{ createdAt: "asc" }, { macaroonId: "asc" }],
        ...(cursorMode ? { take } : { skip, take }),
      }),
      prisma.macaroonTicket.count({ where }),
    ]);
    res.json({
      data: rows.map((t) => ({
        macaroonId: t.macaroonId,
        status: t.status,
        onChainStatus: t.onChainStatus,
        evidence: credential.buildEvidence({ chainId: config.chain.chainId, vault: config.chain.contracts.vault, ticket: t }),
      })),
      pagination: _pageMeta(cursorMode ? 1 : page, pageSize, total),
      ...(cursorMode ? { nextCursor: rows.length === take ? _encodeCursor(rows[rows.length - 1]) : null } : {}),
    });
  })
);

/**
 * 付款中介層（settle402-provider，npm 的 .tgz）：只給已註冊的供應商下載（repo 是私有的，這是外部取得中介層的唯一管道）。
 * AuthQuery.macaroonId = "sdk"；簽名者必須是路徑上的地址，且在本鏈已註冊為供應商。內容在記憶體中產生並快取，同一版程式的 bytes 固定。
 */
router.get(
  "/provider/:address/sdk",
  validateAddressParam,
  rateLimit("provider_sdk", byIpAuth),
  requireAuthQuery(() => "sdk"),
  rateLimitSigner("provider_sdk"),
  asyncRoute(async (req, res) => {
    if (req.authAccount !== req.params.address) throw new ApiError("FORBIDDEN");
    await providerProfileService.assertRegisteredProvider(getPrisma(), req.params.address);
    const pkg = providerSdkPackage.getPackage();
    res.set({
      "Content-Type": "application/gzip",
      "Content-Disposition": `attachment; filename="${pkg.filename}"`,
      "Content-Length": String(pkg.data.length),
      "Cache-Control": "no-store",
    });
    res.send(pkg.data);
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
    const [a, onChain, activeMacaroons] = await Promise.all([
      _readAccount(addr),
      chain.getVaultBalance(addr),
      getPrisma().macaroonTicket.count({ where: { userAddress: addr, status: "LOCKED", settleDeadline: { not: null } } }),
    ]);
    res.json({
      address: addr,
      availableBalance: a.available.toString(),
      lockedBalance: a.locked.toString(),
      spentUnposted: a.spentUnposted.toString(),
      withdrawPending: a.withdrawPending.toString(),
      bondHeld: a.bondHeld.toString(),
      disputeReserved: a.disputeReserved.toString(),
      totalBalance: (BigInt(a.available) + BigInt(a.locked)).toString(),
      onChainBalance: onChain === null ? null : onChain.toString(), // 未知是 null，不是 0
      activeMacaroons,
      deficit: BigInt(a.available) < 0n,
      asOf: await _asOf(a),
    });
  })
);

router.post(
  "/user/:address/withdraw",
  validateAddressParam,
  rateLimit("user_withdraw", byIpAuth),
  asyncRoute(async (req, res) => {
    const { amount, timestamp, signature, relay } = req.body || {};
    if (amount === undefined || timestamp === undefined || !signature) {
      throw new ApiError("BAD_REQUEST", "amount, timestamp, signature are required");
    }
    res.json(
      await withdraw.requestWithdraw({
        role: "user",
        account: req.params.address,
        amount: String(amount),
        timestamp,
        signature,
        relay: relay === undefined ? false : relay,
        requestId: req.id,
      })
    );
  })
);

router.get(
  "/user/:address/macaroons",
  validateAddressParam,
  rateLimit("user_macaroons"),
  asyncRoute(async (req, res) => {
    const { page, pageSize, skip, take } = _pagination(req);
    const where = { userAddress: req.params.address };
    // 預設只列出已簽發的憑證；PREPARED／CANCELLED 沒有資金效果
    if (req.query.status) {
      if (!TICKET_STATUSES.includes(String(req.query.status))) throw new ApiError("BAD_REQUEST", "Unknown status");
      where.status = String(req.query.status);
    } else {
      where.status = { in: ISSUED_STATUSES };
    }
    const prisma = getPrisma();
    const [rows, total] = await Promise.all([
      prisma.macaroonTicket.findMany({ where, orderBy: { createdAt: "desc" }, skip, take }),
      prisma.macaroonTicket.count({ where }),
    ]);
    res.json({ data: rows.map(_serializeTicket), pagination: _pageMeta(page, pageSize, total) });
  })
);

router.get(
  "/user/:address/transactions",
  validateAddressParam,
  rateLimit("user_transactions"),
  asyncRoute(async (req, res) => {
    const { page, pageSize, skip, take } = _pagination(req);
    const addr = req.params.address;
    const where = { OR: [{ userAddress: addr }, { providerAddress: addr }], chainId: config.chain.chainId };
    const prisma = getPrisma();
    const [rows, total] = await Promise.all([
      prisma.onChainTransaction.findMany({ where, orderBy: [{ blockNumber: "desc" }, { logIndex: "desc" }], skip, take }),
      prisma.onChainTransaction.count({ where }),
    ]);
    res.json({ data: rows.map(_serializeTx), pagination: _pageMeta(page, pageSize, total) });
  })
);

/** 進行中的 Exit（鏡像自鏈上事件） */
router.get(
  "/user/:address/exit",
  validateAddressParam,
  rateLimit("user_balance"),
  asyncRoute(async (req, res) => {
    const rows = await getPrisma().exitRequest.findMany({
      where: { account: req.params.address, chainId: config.chain.chainId },
      orderBy: { exitId: "desc" },
      take: 10,
    });
    res.json({
      data: rows.map((e) => ({
        exitId: e.exitId.toString(),
        amount: e.amount.toString(),
        claimable: e.claimable.toString(),
        outstandingChallenged: e.outstandingChallenged.toString(),
        requestedAt: _unix(e.requestedAt),
        claimableAt: _unix(e.claimableAt),
        status: e.status,
        payout: _str(e.payout),
      })),
    });
  })
);

// ============================================================
// Provider
// ============================================================

router.get(
  "/providers",
  rateLimit("providers_list", byIp),
  asyncRoute(async (req, res) => {
    const { page, pageSize, skip, take } = _pagination(req, 24);
    const q = providerProfileService.parseQuery(req.query.q);
    // 有商家資料者在前，其餘維持質押由大到小、位址；q 依商家名稱搜尋
    const { rows, profiles, total } = await providerProfileService.listPage({ q, skip, take });
    const delegation = await providerPaymentInfo.delegationFor(rows.map((p) => p.address));
    res.json({
      data: rows.map((p) => _serializeProvider(p, profiles.get(p.address), undefined, delegation.get(p.address.toLowerCase()))),
      pagination: _pageMeta(page, pageSize, total),
    });
  })
);

router.get(
  "/providers/:address",
  validateAddressParam,
  rateLimit("provider_detail", byIp),
  asyncRoute(async (req, res) => {
    const prisma = getPrisma();
    const addr = req.params.address;
    const p = await prisma.provider.findUnique({ where: { address: addr } });
    if (!p || p.chainId !== config.chain.chainId) throw new ApiError("PROVIDER_NOT_FOUND");
    const [account, activeDisputeCount] = await Promise.all([
      _readAccount(addr),
      // 合約只寫入 EVIDENCE_PERIOD 與各種結案狀態（OPENED、ARBITRATION 是保留值，仲裁期以時間判定）；
      // 結案前資料庫一直是 EVIDENCE_PERIOD，因此它涵蓋證據期與仲裁期
      prisma.dispute.count({ where: { providerAddress: addr, status: "EVIDENCE_PERIOD" } }),
    ]);
    // 詳細頁的 profile 附上供應商的簽名，讓第三方可以自行驗證（Gateway 不能竄改內容）
    const [profileRow, delegation] = await Promise.all([providerProfileService.currentProfile(prisma, addr), providerPaymentInfo.delegationFor([p.address])]);
    res.json({
      ..._serializeProvider(p, profileRow, { includeSignature: true }, delegation.get(p.address.toLowerCase())),
      registeredAt: _unix(p.registeredAt),
      totalEarned: account.totalEarned.toString(),
      activeDisputeCount,
      openapiSpec: null,
    });
  })
);

/**
 * 供應商現行的商家資料（含簽名），不依賴 Indexer 鏡像：
 * 商家資料在提交時已讀鏈確認並存進資料庫，而 GET /providers/:address 要等鏡像到 safe 區塊（可能落後 20 分鐘以上）才有。
 * 沒有資料（或位址不是供應商）時回 profile: null，不回 404；公開讀取。
 */
router.get(
  "/providers/:address/profile",
  validateAddressParam,
  rateLimit("provider_detail", byIp),
  asyncRoute(async (req, res) => {
    const address = req.params.address;
    res.json({ address, profile: await providerProfileService.getCurrent(address) });
  })
);

/**
 * 供應商提交商家資料（簽名者必須是該供應商；欄位規則見 sdk/common/providerProfile.js）。
 * 驗簽前只以來源 IP 限流（請求裡的位址只是宣稱），驗簽後由服務層另以簽名者本人限流。
 */
router.post(
  "/providers/:address/profile",
  validateAddressParam,
  rateLimit("provider_profile_write", byIpAuth),
  asyncRoute(async (req, res) => {
    res.status(201).json(await providerProfileService.submit({ address: req.params.address, body: req.body, requestId: req.id }));
  })
);

router.get(
  "/provider/:address/balance",
  validateAddressParam,
  rateLimit("provider_balance"),
  asyncRoute(async (req, res) => {
    const addr = req.params.address;
    const prisma = getPrisma();
    const [a, onChain, activeMacaroons, lastTx] = await Promise.all([
      _readAccount(addr),
      chain.getVaultBalance(addr),
      prisma.macaroonTicket.count({ where: { providerAddress: addr, status: "LOCKED", settleDeadline: { not: null } } }),
      prisma.settlementTx.findFirst({ where: { chainId: config.chain.chainId }, orderBy: { createdAt: "desc" } }),
    ]);
    const available = BigInt(a.available);
    const reserved = BigInt(a.disputeReserved);
    // 可提領是顯示用的值，爭議保留超過可用餘額時為 0（使用者 2026-11-14 同意）。差額沒有被掩蓋：
    // availableBalance 與 disputeReserved 一併回傳，帳本本身不截斷。
    const withdrawable = available - reserved > 0n ? available - reserved : 0n;
    res.json({
      address: addr,
      totalEarned: a.totalEarned.toString(),
      pendingBalance: a.earnedUnposted.toString(),
      availableBalance: available.toString(),
      disputeReserved: reserved.toString(),
      withdrawableBalance: withdrawable.toString(),
      withdrawPending: a.withdrawPending.toString(),
      onChainBalance: onChain === null ? null : onChain.toString(),
      awaitingSettlement: a.earnedUnposted.toString(),
      nextBatchEta: _nextBatchEta(lastTx),
      activeMacaroons,
      isFrozen: reserved > 0n,
      deficit: available < 0n,
      asOf: await _asOf(a),
    });
  })
);

router.post(
  "/provider/:address/withdraw",
  validateAddressParam,
  rateLimit("provider_withdraw", byIpAuth),
  asyncRoute(async (req, res) => {
    const { amount, timestamp, signature, relay } = req.body || {};
    if (amount === undefined || timestamp === undefined || !signature) {
      throw new ApiError("BAD_REQUEST", "amount, timestamp, signature are required");
    }
    res.json(
      await withdraw.requestWithdraw({
        role: "provider",
        account: req.params.address,
        amount: String(amount),
        timestamp,
        signature,
        relay: relay === undefined ? false : relay,
        requestId: req.id,
      })
    );
  })
);

router.get(
  "/provider/:address/macaroons",
  validateAddressParam,
  rateLimit("user_macaroons"),
  asyncRoute(async (req, res) => {
    const { page, pageSize, skip, take } = _pagination(req);
    const where = { providerAddress: req.params.address, status: { in: ISSUED_STATUSES } };
    const prisma = getPrisma();
    const [rows, total] = await Promise.all([
      prisma.macaroonTicket.findMany({ where, orderBy: { createdAt: "desc" }, skip, take }),
      prisma.macaroonTicket.count({ where }),
    ]);
    res.json({ data: rows.map(_serializeTicket), pagination: _pageMeta(page, pageSize, total) });
  })
);

// ============================================================
// 結算紀錄與爭議（公開讀取）
// ============================================================

/** 一筆憑證的結算狀態：鏈下狀態、鏈上紀錄、爭議窗口與開爭議所需參數 */
router.get(
  "/settlements/:id",
  rateLimit("settlements", byIp),
  asyncRoute(async (req, res) => {
    const prisma = getPrisma();
    const t = await settlement.findTicket(prisma, req.params.id);
    if (!t || t.status === "PREPARED" || t.status === "CANCELLED") throw new ApiError("CREDENTIAL_NOT_FOUND");
    if (settlement.isLegacy(t)) throw new ApiError("LEGACY_CREDENTIAL");
    let rec = await chain.getSettlement(t.macaroonIdHash);
    // 雙簽補償後，Dispute 只接受剩下的金額（record.amount − getCompensated）；讀不到補償額時整體視為鏈上狀態未知
    const compensated = rec && rec.settled ? await chain.getCompensated(t.macaroonIdHash) : 0n;
    if (compensated === null) rec = null;
    const params = chain.getParams();
    const dispute = await prisma.dispute.findUnique({ where: { macaroonId: t.macaroonId } });
    const limits = rec && rec.settled ? settlement.disputeLimits(BigInt(rec.amount), BigInt(compensated)) : null;
    res.json({
      ticket: _serializeTicket(t),
      // null = 鏈上狀態未知（RPC 不可用），不是「未結算」
      onChain:
        rec === null
          ? null
          : rec.settled
            ? { settled: true, user: rec.user, provider: rec.provider, amount: rec.amount.toString(), postedAt: rec.postedAt }
            : { settled: false },
      dispute: dispute ? _serializeDispute(dispute) : null,
      disputeParams:
        rec && rec.settled
          ? {
              contract: ethers.getAddress(config.chain.contracts.dispute),
              macaroonId: t.macaroonIdHash,
              // 鏈上結算額扣掉已因雙簽補償的金額（與 Dispute.openDispute 的上限相同）
              maxDisputableAmount: limits.maxDisputableAmount.toString(),
              windowEndsAt: rec.postedAt + params.disputeWindow,
              // 以上限爭議時的保證金；實際值為 max(0.1 USDC, 爭議金額 × 10%)，由合約計算
              bondForFullAmount: limits.bondForFullAmount.toString(),
            }
          : null,
    });
  })
);

router.get(
  "/settlement/txs",
  rateLimit("settlements", byIp),
  asyncRoute(async (req, res) => {
    const { page, pageSize, skip, take } = _pagination(req);
    const where = { chainId: config.chain.chainId };
    const prisma = getPrisma();
    const [rows, total] = await Promise.all([
      prisma.settlementTx.findMany({ where, orderBy: { createdAt: "desc" }, skip, take }),
      prisma.settlementTx.count({ where }),
    ]);
    res.json({
      data: rows.map((s) => ({
        txHash: s.txHash,
        status: s.status,
        itemCount: s.itemCount,
        appliedCount: s.appliedCount,
        skippedCount: s.skippedCount,
        blockNumber: s.blockNumber === null ? null : Number(s.blockNumber),
        sentAt: _unix(s.sentAt),
        minedAt: _unix(s.minedAt),
      })),
      pagination: _pageMeta(page, pageSize, total),
    });
  })
);

router.get(
  "/disputes",
  rateLimit("disputes", byIp),
  asyncRoute(async (req, res) => {
    const { page, pageSize, skip, take } = _pagination(req);
    const where = {};
    for (const k of ["userAddress", "providerAddress"]) {
      if (req.query[k]) {
        if (!ethers.isAddress(String(req.query[k]))) throw new ApiError("INVALID_ADDRESS");
        where[k] = ethers.getAddress(String(req.query[k]));
      }
    }
    if (req.query.status) {
      if (!abis.DISPUTE_STATUS.includes(String(req.query.status))) throw new ApiError("BAD_REQUEST", "Unknown status");
      where.status = String(req.query.status);
    }
    const prisma = getPrisma();
    const [rows, total] = await Promise.all([
      prisma.dispute.findMany({ where, orderBy: { createdAt: "desc" }, skip, take }),
      prisma.dispute.count({ where }),
    ]);
    res.json({ data: rows.map(_serializeDispute), pagination: _pageMeta(page, pageSize, total) });
  })
);

router.get(
  "/disputes/:id",
  rateLimit("disputes", byIp),
  asyncRoute(async (req, res) => {
    const id = req.params.id;
    const prisma = getPrisma();
    const d = eip712.isBytes32(id)
      ? await prisma.dispute.findUnique({ where: { onChainDisputeId: id.toLowerCase() }, include: { evidences: true } })
      : UUID_RE.test(id)
        ? await prisma.dispute.findUnique({ where: { id }, include: { evidences: true } })
        : null;
    if (!d) throw new ApiError("CREDENTIAL_NOT_FOUND", "Dispute not found");
    res.json({
      ..._serializeDispute(d),
      evidences: d.evidences.map((e) => ({
        submitterAddress: e.submitterAddress,
        submitterRole: e.submitterRole,
        evidenceHash: e.evidenceHash,
        createdAt: e.createdAt.toISOString(),
      })),
    });
  })
);

// ============================================================
// 支出委託與代理政策（規格 v3 §5.1）
//   委託的鏈上狀態以 Vault 為準；GET 讀 Indexer 的鏡像（公開：資料本來就在鏈上事件裡，不以簽名隱藏）。
//   register／revoke 把擁有者簽名的內容交給代送者送上鏈（沒有 Vault 角色，只付 gas）；進度用 GET /gasless/requests/{relayId} 查。
//   政策由主控台直接上傳擁有者的簽名（不經代理服務）。簽發時的執行見 services/issuanceService.js。
// ============================================================

router.get(
  "/mandates",
  rateLimit("mandate_read", byIp),
  asyncRoute(async (req, res) => {
    res.json(await mandateService.listByOwner(req.query.owner));
  })
);

router.post(
  "/mandates/register",
  rateLimit("mandate_write", byIpAuth),
  asyncRoute(async (req, res) => {
    const b = req.body || {};
    const out = await mandateService.register({ mandate: b.mandate, ownerSignature: b.ownerSignature, delegateSignature: b.delegateSignature, requestId: req.id });
    res.status(out.relayId ? 202 : 200).json(out); // 鏈上已登記時沒有代送：200
  })
);

router.post(
  "/mandates/revoke",
  rateLimit("mandate_write", byIpAuth),
  asyncRoute(async (req, res) => {
    const b = req.body || {};
    const out = await mandateService.revoke({ mandate: b.mandate, ownerSignature: b.ownerSignature, requestId: req.id });
    res.status(out.relayId ? 202 : 200).json(out); // 鏈上已撤銷時沒有代送：200
  })
);

router.get(
  "/mandates/:mandateHash",
  rateLimit("mandate_read", byIp),
  asyncRoute(async (req, res) => {
    res.json(await mandateService.getOne(req.params.mandateHash));
  })
);

router.post(
  "/policies",
  rateLimit("policy_write", byIpAuth),
  asyncRoute(async (req, res) => {
    const b = req.body || {};
    if (b.policy === undefined || b.signature === undefined) throw new ApiError("BAD_REQUEST", "policy and signature are required");
    res.status(201).json(await policyService.upload({ policy: b.policy, signature: b.signature, requestId: req.id }));
  })
);

router.get(
  "/policies/:mandateHash",
  rateLimit("mandate_read", byIp),
  asyncRoute(async (req, res) => {
    res.json(await policyService.get(req.params.mandateHash, req.query.version));
  })
);

// ============================================================
// x402 Facilitator
//   settle402-batch  本專案的 scheme（舊名 batch-settlement 在過渡期仍接受）：Vault 帳戶加鏈下圈存，
//                    settle 是圈存並附署，不廣播交易；價值在之後的批次結算上鏈時移轉。
//   exact            x402 標準 scheme（EIP-3009）：Gateway 代送付款人簽名的 transferWithAuthorization 並付 gas，
//                    款項直接轉給 payTo，不經過 Vault（src/x402/exact.js；X402_EXACT_ENABLED 開啟時才提供）。
// ============================================================

router.get(
  "/x402/supported",
  rateLimit("x402_supported", byIp),
  asyncRoute(async (req, res) => {
    const kinds = [
      {
        x402Version: 2,
        scheme: credential.SCHEME,
        network: config.chain.caip2,
        extra: {
          vault: ethers.getAddress(config.chain.contracts.vault),
          asset: ethers.getAddress(config.chain.contracts.usdc),
          commitmentModel: "capital-backed",
        },
      },
    ];
    // 簽名者：settle402-batch 的 Gateway 附署者（供應商以此或 Vault.isValidAttestationSigner 驗證附署）；
    // exact 的代送者（送出 transferWithAuthorization 的地址）
    const signers = [signer.getAddresses().attestationSigner];
    if (x402Exact.enabled()) {
      kinds.push(x402Exact.supportedKind());
      signers.push(gasless.relayerAddress(gasless.KIND.EXACT));
    }
    res.json({ kinds, extensions: [], signers: { [config.chain.caip2]: [...new Set(signers.filter(Boolean))] } });
  })
);

/**
 * settle402-batch：驗證 PaymentPayload 是否滿足供應商提出的 paymentRequirements。
 * 以**請求中的 requirements**（供應商的條件）為準，不採信 payload 自述的 accepted。
 * requirements.amount 是單次價格：圈存上限必須涵蓋它。
 */
async function _x402Verify(paymentPayload, requirements) {
  const invalid = (invalidReason, payer) => ({ isValid: false, invalidReason, payer: payer || undefined });
  if (!paymentPayload || paymentPayload.x402Version !== 2) return invalid("unsupported_version");
  if (!requirements || typeof requirements !== "object") return invalid("missing_payment_requirements");
  if (!credential.isSettleScheme(requirements.scheme)) return invalid("unsupported_scheme");
  if (requirements.network !== config.chain.caip2) return invalid("unsupported_network");
  if (!requirements.payTo || !ethers.isAddress(requirements.payTo)) return invalid("invalid_payment_requirements");
  if (!requirements.asset || !eip712.addressEquals(requirements.asset, config.chain.contracts.usdc)) return invalid("unsupported_asset");
  if (typeof requirements.amount !== "string" || !/^[0-9]+$/.test(requirements.amount)) return invalid("invalid_payment_requirements");

  const p = paymentPayload.payload;
  if (!p || !p.authorization || !p.signature) return invalid("malformed_payload");
  let auth;
  let payer;
  try {
    auth = eip712.normalizeLockAuth(p.authorization);
    payer = eip712.recoverLockAuthSigner(auth, p.signature);
  } catch {
    return invalid("malformed_payload");
  }
  // 簽名者不是 auth.user：只有「已附署」的委託憑證可能是委派金鑰簽的（委託憑證只經 /auth/macaroon 簽發，settle 不接受未附署者）。
  // 這時 payer 是付款人 auth.user，簽名者另外回報在 signer；委託與撤銷狀態在下面的附署分支驗證
  let delegation = null;
  let signerAddress = null;
  if (payer !== auth.user) {
    if (!p.gatewayAttestation) return invalid("invalid_signature");
    delegation = await issuance.findDelegation(getPrisma(), payer, auth.user);
    if (!delegation) return invalid("invalid_signature");
    signerAddress = payer;
    payer = auth.user;
  }
  if (Number(auth.chainId) !== config.chain.chainId) return invalid("unsupported_network", payer);
  if (auth.provider !== ethers.getAddress(requirements.payTo)) return invalid("recipient_mismatch", payer);
  if (auth.maxCap < BigInt(requirements.amount)) return invalid("insufficient_amount", payer);

  const now = clock.nowSec();
  if (auth.expiresAt <= BigInt(now)) return invalid("expired", payer);
  if (auth.expiresAt - BigInt(now) > BigInt(config.macaroon.maxTtlSeconds)) return invalid("ttl_too_long", payer);

  const prisma = getPrisma();
  const provider = await prisma.provider.findUnique({ where: { address: auth.provider } });
  if (!provider || !provider.isActive || provider.cooldownEnd || provider.chainId !== config.chain.chainId) {
    return invalid("provider_inactive", payer);
  }

  const ticket = await prisma.macaroonTicket.findUnique({ where: { macaroonIdHash: auth.macaroonId } });

  if (p.gatewayAttestation) {
    // 已簽發的憑證：附署必須有效，且 Gateway 帳本中仍為有效圈存
    let attester;
    try {
      attester = eip712.recoverLockAuthSigner(auth, p.gatewayAttestation);
    } catch {
      return invalid("invalid_attestation", payer);
    }
    const ours = signer.getAddresses().attestationSigner;
    if (attester !== ours) {
      const vault = chain.getVault();
      const ok = vault ? await vault.isValidAttestationSigner(attester).catch(() => null) : null;
      if (ok !== true) return invalid("invalid_attestation", payer);
    }
    if (!ticket || settlement.isLegacy(ticket) || ticket.status !== "LOCKED" || ticket.userLockSignature !== eip712.normalizeSignature(p.signature)) {
      return invalid("credential_not_active", payer);
    }
    if (delegation) {
      // 委託憑證：帳本中的簽發紀錄必須記著同一份委託與簽名者；委託未撤銷（鏡像與鏈上 latest 都要看）、憑證期限在委託的時間界線內
      const m = delegation.mandate;
      if (ticket.mandateHash !== m.mandateHash || ticket.signerAddress !== signerAddress) return invalid("credential_not_active", payer);
      if (m.revokedAt !== null) return invalid("mandate_revoked", payer);
      const at = await mandateChain.getRevokedAtLatest(m.mandateHash, { timeoutMs: config.chain.statusReadTimeoutMs });
      if (at === null) return invalid("chain_unavailable", payer);
      if (at !== 0n) return invalid("mandate_revoked", payer);
      const exp = Number(auth.expiresAt);
      if (!(exp > Number(m.validAfter) && exp <= Number(m.expiresAt) + chain.getParams().maxMacaroonTtl)) return invalid("mandate_invalid", payer);
      return { isValid: true, payer, signer: signerAddress, delegated: true, extra: { commitmentId: ticket.macaroonId, mandateHash: m.mandateHash } };
    }
    // x402 v2 的 VerifyResponse 只有 isValid／invalidReason／payer／extensions／extra：本 scheme 的附加資訊放在 extra
    return { isValid: true, payer, extra: { commitmentId: ticket.macaroonId } };
  }

  // 尚未簽發（由 /x402/settle 圈存）：ID 不得已存在，且餘額需足夠（非鎖定檢查，最終以 settle 為準）
  if (ticket) return invalid("duplicate_commitment", payer);
  const account = await ledger.getAccount(prisma, auth.user);
  if (ledger.spendable(account) < auth.maxCap) return invalid("insufficient_funds", payer);
  return { isValid: true, payer };
}

/** 依 paymentRequirements.scheme 分流；不認得的 scheme 由 settle402-batch 的驗證回 unsupported_scheme */
function _isExact(requirements) {
  return !!requirements && typeof requirements === "object" && requirements.scheme === x402Exact.SCHEME;
}

router.post(
  "/x402/verify",
  rateLimit("x402_verify", byIp),
  asyncRoute(async (req, res) => {
    const { paymentPayload, paymentRequirements } = req.body || {};
    if (_isExact(paymentRequirements)) {
      const { _auth, ...out } = await x402Exact.verifyWithState(paymentPayload, paymentRequirements);
      return res.json(out);
    }
    res.json(await _x402Verify(paymentPayload, paymentRequirements));
  })
);

/**
 * settle402-batch 的 settle：不廣播交易，而是由 Gateway 圈存並附署（capital-backed commitment）；
 * 價值在之後的批次結算上鏈時移轉，所以 transaction 為空字串、不回傳 amount（沒有「本次結算的金額」），
 * 圈存額在 extensions.lockedAmount。已附署的憑證再次 settle 回傳同一結果（冪等）。
 * exact 的 settle：見 src/x402/exact.js（代送交易，等待結果到 X402_EXACT_SETTLE_WAIT_MS）。
 */
router.post(
  "/x402/settle",
  rateLimit("x402_settle", byIp),
  asyncRoute(async (req, res) => {
    const { paymentPayload, paymentRequirements } = req.body || {};
    if (_isExact(paymentRequirements)) return res.json(await x402Exact.settle(paymentPayload, paymentRequirements, req.id));

    const verify = await _x402Verify(paymentPayload, paymentRequirements);
    const base = { transaction: "", network: config.chain.caip2, payer: verify.payer };
    if (!verify.isValid) return res.json({ success: false, errorReason: verify.invalidReason, ...base });

    const p = paymentPayload.payload;
    let result;
    try {
      result = await issuance.issue({
        lockAuthorization: p.authorization,
        userSignature: p.signature,
        allowUnprepared: true,
        requestId: req.id,
      });
    } catch (e) {
      if (e instanceof ApiError) return res.json({ success: false, errorReason: e.key.toLowerCase(), ...base });
      throw e;
    }
    res.json({
      success: true,
      ...base,
      extensions: {
        commitmentId: result.macaroonId,
        lockedAmount: result.lockedAmount,
        gatewayAttestation: result.gatewayAttestation,
        paymentPayload: result.paymentPayload,
        settleDeadline: result.expiresAt + chain.getParams().settleSpan,
      },
    });
  })
);

// ============================================================
// 跨鏈入金（規格 v3 §12）：CCTP V2 ＋ 白名單 Solver 墊付
// 這些端點不經手資金。入帳只來自 Vault 的 Deposit 事件；這裡只回報流程進度。
// ============================================================

router.get(
  "/crosschain/config",
  rateLimit("crosschain_read", byIp),
  asyncRoute(async (req, res) => {
    res.json(await crosschainService.getConfig());
  })
);

router.get(
  "/crosschain/quote",
  rateLimit("crosschain_read", byIp),
  asyncRoute(async (req, res) => {
    res.json(
      await crosschainService.getQuote({
        amount: req.query.amount,
        mode: req.query.mode === undefined ? "solver" : String(req.query.mode),
        sourceChainId: req.query.sourceChainId,
      })
    );
  })
);

/** 以來源鏈交易雜湊登記入金；內容由 Gateway 自行向來源鏈取得，不採信請求中的其他欄位 */
router.post(
  "/crosschain/deposits",
  rateLimit("crosschain_register", byIp),
  asyncRoute(async (req, res) => {
    const body = req.body || {};
    res.json(await crosschainService.registerDeposit({ sourceChainId: body.sourceChainId, txHash: body.txHash }));
  })
);

router.get(
  "/crosschain/deposits/:id",
  rateLimit("crosschain_read", byIp),
  asyncRoute(async (req, res) => {
    res.json(await crosschainService.getDeposit(req.params.id));
  })
);

router.get(
  "/user/:address/crosschain/deposits",
  validateAddressParam,
  rateLimit("crosschain_read"),
  asyncRoute(async (req, res) => {
    const { page, pageSize, skip, take } = _pagination(req);
    const r = await crosschainService.listDeposits(req.params.address, { skip, take });
    res.json({ data: r.data, pagination: _pageMeta(page, pageSize, r.total) });
  })
);

// ============================================================
// Gasless 代送（規格 v3 §13）
// 使用者只簽名；代送者付 gas 送出交易，沒有任何鏈上特權，也不能更改簽名涵蓋的條件。
// 這些端點不改帳本：入帳只來自 Vault 的 Deposit 事件，出金由 Withdrawn 事件銷帳。
// 出金的代送由既有的 withdraw 端點以 relay: true 要求。
// ============================================================

router.get(
  "/gasless/config",
  rateLimit("gasless_read", byIp),
  asyncRoute(async (req, res) => {
    res.json(await gaslessService.getConfig());
  })
);

router.post(
  "/gasless/deposit",
  rateLimit("gasless_submit", byIpAuth),
  asyncRoute(async (req, res) => {
    res.json(await gaslessService.submitDeposit(req.body, req.id));
  })
);

router.post(
  "/gasless/burn",
  rateLimit("gasless_submit", byIpAuth),
  asyncRoute(async (req, res) => {
    res.json(await gaslessService.submitBurn(req.body, req.id));
  })
);

router.get(
  "/gasless/requests/:id",
  rateLimit("gasless_read", byIp),
  asyncRoute(async (req, res) => {
    res.json(await gaslessService.getRequest(req.params.id));
  })
);

router.get(
  "/user/:address/gasless/requests",
  validateAddressParam,
  rateLimit("gasless_read"),
  asyncRoute(async (req, res) => {
    const { page, pageSize, skip, take } = _pagination(req);
    const r = await gaslessService.listRequests(req.params.address, { skip, take });
    res.json({ data: r.data, pagination: _pageMeta(page, pageSize, r.total) });
  })
);

// ============================================================
// 原子化 Zap（規格 v3 §14）：唯讀的設定與報價。交易由使用者自己送出。
// ============================================================

router.get(
  "/zap/config",
  rateLimit("zap_read", byIp),
  asyncRoute(async (req, res) => {
    res.json(zapService.getConfig());
  })
);

router.get(
  "/zap/quote",
  rateLimit("zap_quote", byIp),
  asyncRoute(async (req, res) => {
    res.json(
      await zapService.getQuote({
        // 跨鏈 Zap 可用 sourceChainId 指定來源鏈（與 chainId 同義）；都沒給時為目標鏈的同鏈 Zap
        chainId: req.query.chainId === undefined && req.query.sourceChainId === undefined ? config.chain.chainId : req.query.chainId,
        sourceChainId: req.query.sourceChainId,
        tokenIn: req.query.tokenIn === undefined ? "ETH" : String(req.query.tokenIn),
        amountIn: req.query.amountIn,
        slippageBps: req.query.slippageBps,
        mode: req.query.mode === undefined ? "solver" : String(req.query.mode),
      })
    );
  })
);

// ============================================================
// System
// ============================================================

router.get(
  "/health",
  asyncRoute(async (req, res) => {
    const services = { postgresql: "down", redis: "down", blockchain: "down" };
    try {
      await getPrisma().$queryRawUnsafe("SELECT 1");
      services.postgresql = "up";
    } catch {
      /* down */
    }
    try {
      await redis.getClient().ping();
      services.redis = "up";
    } catch {
      /* down */
    }
    // 短逾時：健康檢查不能依賴它要回報的對象。沒有上限時，RPC 壞掉的時候這支端點也跟著沒反應
    // （ethers 遇 429 會自行退避重試，單次呼叫可達數分鐘），而這支沒有驗證也沒有限流。
    // "down" 的語意是「在期限內無法確認鏈可用」，不是「確定鏈故障」。
    if ((await chain.getSettlementFeeBps({ timeoutMs: config.chain.statusReadTimeoutMs })) !== null) services.blockchain = "up";

    let idx = { status: "unknown" };
    if (services.postgresql === "up") idx = await indexerStatus.getStatus(getPrisma());

    // PostgreSQL 是權威帳本：不可用即不健康。其餘元件不可用或 Indexer 有缺口為降級。
    const healthy = Object.values(services).every((s) => s === "up") && idx.status === "synced";
    const status = services.postgresql !== "up" ? "unhealthy" : healthy ? "healthy" : "degraded";
    res.status(status === "unhealthy" ? 503 : 200).json({
      status,
      version: require("../../../package.json").version,
      uptime: Math.floor(process.uptime()),
      timestamp: new Date().toISOString(),
      services,
      indexer: { status: idx.status, reason: idx.reason ?? null, appliedBlock: idx.appliedBlock ?? null, gaps: idx.gaps ?? null },
    });
  })
);

// ============================================================
// Admin（營運；需 X-Admin-Api-Key）
// ============================================================

router.get(
  "/admin/metrics",
  requireAdmin,
  asyncRoute(async (req, res) => {
    const prisma = getPrisma();
    const cid = config.chain.chainId;
    const [users, providers, activeProviders, locked, queued, sending, inFlightTx, dead, oldestOutbox, deficits, lastTx, conflicts] =
      await Promise.all([
        prisma.account.count(),
        prisma.provider.count(),
        prisma.provider.count({ where: { isActive: true } }),
        prisma.macaroonTicket.aggregate({ where: { status: "LOCKED", chainId: cid }, _count: { _all: true }, _sum: { maxCapAmount: true } }),
        prisma.macaroonTicket.aggregate({ where: { onChainStatus: "QUEUED", chainId: cid }, _count: { _all: true }, _sum: { actualAmount: true } }),
        prisma.macaroonTicket.count({ where: { onChainStatus: "SENDING", chainId: cid } }),
        prisma.settlementTx.count({ where: { chainId: cid, status: { in: ["PENDING", "SENDING"] } } }),
        prisma.processedEvent.count({ where: { chainId: cid, status: "DEAD" } }),
        prisma.outboxEvent.findFirst({ where: { processed: false }, orderBy: { createdAt: "asc" }, select: { createdAt: true } }),
        prisma.account.count({ where: { available: { lt: 0 } } }),
        prisma.settlementTx.findFirst({ where: { chainId: cid, status: "MINED" }, orderBy: { minedAt: "desc" } }),
        prisma.macaroonTicket.count({ where: { conflict: true, chainId: cid } }),
      ]);
    res.json({
      accounts: users,
      totalProviders: providers,
      activeProviders,
      activeMacaroons: locked._count._all,
      lockedTotal: (locked._sum.maxCapAmount ?? 0n).toString(),
      awaitingSettlementCount: queued._count._all,
      awaitingSettlementTotal: (queued._sum.actualAmount ?? 0n).toString(),
      itemsInFlight: sending,
      settlementTxInFlight: inFlightTx,
      lastSettlementMinedAt: lastTx ? _unix(lastTx.minedAt) : null,
      deadLetters: dead,
      deficitAccounts: deficits,
      conflictingTickets: conflicts,
      outboxLagSeconds: oldestOutbox ? Math.floor((Date.now() - oldestOutbox.createdAt.getTime()) / 1000) : 0,
      indexer: await indexerStatus.getStatus(prisma),
      lastReconciliation: await reconciliation.lastPersisted(prisma),
    });
  })
);

router.get(
  "/admin/dead-letters",
  requireAdmin,
  asyncRoute(async (req, res) => {
    const rows = await getPrisma().processedEvent.findMany({
      where: { chainId: config.chain.chainId, status: "DEAD" },
      orderBy: [{ blockNumber: "asc" }, { logIndex: "asc" }],
      take: 200,
    });
    res.json({
      data: rows.map((r) => ({
        id: r.id.toString(),
        txHash: r.txHash,
        logIndex: r.logIndex,
        blockNumber: Number(r.blockNumber),
        contract: r.contract,
        eventName: r.eventName,
        accounts: r.accounts,
        error: r.error,
        attempts: r.attempts,
        args: r.args?.decoded ?? null,
      })),
    });
  })
);

router.post(
  "/admin/dead-letters/:id/retry",
  requireAdmin,
  asyncRoute(async (req, res) => {
    if (!/^[0-9]+$/.test(req.params.id)) throw new ApiError("BAD_REQUEST");
    res.json(await indexer.retryDead(req.params.id));
  })
);

router.post(
  "/admin/reconcile",
  requireAdmin,
  asyncRoute(async (req, res) => {
    res.json(await reconciliation.runOnce());
  })
);

module.exports = router;
module.exports._x402Verify = _x402Verify;
