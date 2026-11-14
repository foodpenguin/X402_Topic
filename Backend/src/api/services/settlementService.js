// src/api/services/settlementService.js
// 用量回報與鏈下結算（規格 v3 §3、§7；TASK-BE-01／BE-04／BE-18）
//
// 供應商提供服務後回報實際用量 X（0 ≤ X ≤ maxCap）。Gateway 接受後：
//   - 同一個 PG 交易：憑證 LOCKED → SETTLED、帳本分錄（消費 X、釋放 cap − X）、保存證據。
//   - X > 0：簽出結算附署並排入代送；X = 0：全額釋放、不上鏈（D15）。
//   - 回應包含完整證據包；供應商保存後可在 Gateway 失聯時自行送鏈（D14）。
//
// 一張憑證只接受一個金額。相同金額的重送回傳相同結果；不同金額一律拒絕並**保存為衝突證據**
// （即使回應是錯誤，證據也已提交 —— 不會因交易回滾而消失）。

"use strict";

const { ethers } = require("ethers");
const { config } = require("../../core/config");
const { ApiError } = require("../../core/errors");
const clock = require("../../core/clock");
const { getPrisma, audit } = require("../../core/db");
const ledger = require("../../core/ledger");
const eip712 = require("../../core/eip712");
const credential = require("../../core/credential");
const signer = require("../../signer");
const chain = require("../../chain");

const TX_OPTS = { timeout: 15000, maxWait: 5000 };
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function _parseAmount(v) {
  if (typeof v !== "string" || !/^[0-9]{1,19}$/.test(v)) throw new ApiError("INVALID_AMOUNT");
  return BigInt(v);
}

/** 以 UUID 或 bytes32 ID 找憑證 */
async function findTicket(client, id) {
  if (typeof id !== "string") return null;
  if (eip712.isBytes32(id)) return client.macaroonTicket.findUnique({ where: { macaroonIdHash: id.toLowerCase() } });
  if (UUID_RE.test(id)) return client.macaroonTicket.findUnique({ where: { macaroonId: id.toLowerCase() } });
  return null;
}

/**
 * 舊部署（v2）遺留的憑證：沒有 v3 的結算期限，其簽名綁定的是舊 Vault。
 * v3 的帳本沒有它們的圈存，任何 v3 流程都不得處理（scripts/migrate-v3.js 另標記 settleSource = "LEGACY"）。
 */
function isLegacy(ticket) {
  return !ticket.settleDeadline || !ticket.macaroonIdHash || ticket.settleSource === "LEGACY";
}

// 鏈上手續費率快取：只影響鏈下對供應商淨收入的預估，上鏈後以事件中的實際費用為準
let _feeBps = { value: null, at: 0 };
async function _settlementFeeBps() {
  if (_feeBps.value !== null && Date.now() - _feeBps.at < 60_000) return _feeBps.value;
  const v = await chain.getSettlementFeeBps();
  if (v === null) {
    if (_feeBps.value !== null) return _feeBps.value; // RPC 暫時不可用：沿用最後已知值
    throw new ApiError("CHAIN_UNAVAILABLE");
  }
  _feeBps = { value: BigInt(v), at: Date.now() };
  return _feeBps.value;
}

async function _saveEvidence(client, ticket, report, signature, accepted, rejectReason) {
  // 唯一鍵 (macaroonIdHash, signature)：同一份簽名只存一次
  await client.usageReportEvidence.upsert({
    where: { macaroonIdHash_signature: { macaroonIdHash: ticket.macaroonIdHash, signature } },
    create: {
      macaroonId: ticket.macaroonId,
      macaroonIdHash: ticket.macaroonIdHash,
      providerAddress: ticket.providerAddress,
      actualAmount: report.actualAmount,
      reportedAt: report.reportedAt,
      signature,
      accepted,
      rejectReason: rejectReason || null,
    },
    update: {},
  });
}

function _result(ticket, extra = {}) {
  return {
    success: true,
    macaroonId: ticket.macaroonId,
    macaroonIdHash: ticket.macaroonIdHash,
    settledAmount: ticket.actualAmount.toString(),
    refundedAmount: (ticket.maxCapAmount - ticket.actualAmount).toString(),
    feeAmount: ticket.feeAmount.toString(),
    onChainStatus: ticket.onChainStatus,
    settlementAttestation: ticket.settlementAttestation || null,
    // 供應商應保存此證據包：寬限期後可不經 Gateway 自行送鏈（scripts/provider-settle.js）
    evidence: credential.buildEvidence({
      chainId: config.chain.chainId,
      vault: config.chain.contracts.vault,
      ticket,
    }),
    selfSettleAfter: Math.floor(ticket.expiresAt.getTime() / 1000) + chain.getParams().settlementGrace,
    settleDeadline: Math.floor(ticket.settleDeadline.getTime() / 1000),
    ...extra,
  };
}

/**
 * 供應商回報用量
 * @param {object} p
 * @param {string} p.macaroonId       UUID 或 bytes32
 * @param {string} p.actualAmount     USDC 最小單位字串；允許 "0"
 * @param {string|number} p.reportedAt
 * @param {string} p.providerSignature
 */
async function reportUsage({ macaroonId, actualAmount, reportedAt, providerSignature, requestId }) {
  const actual = _parseAmount(String(actualAmount));
  const ts = Number(reportedAt);
  if (!Number.isSafeInteger(ts) || ts <= 0) throw new ApiError("BAD_REQUEST", "reportedAt is required (unix seconds)");

  const prisma = getPrisma();
  const found = await findTicket(prisma, macaroonId);
  if (!found || found.status === "PREPARED" || found.status === "CANCELLED") throw new ApiError("MACAROON_NOT_FOUND");
  if (isLegacy(found)) throw new ApiError("LEGACY_CREDENTIAL");

  // 1. 供應商簽名（正規化後驗證與保存）
  const report = { macaroonId: found.macaroonIdHash, actualAmount: actual, reportedAt: BigInt(ts) };
  let providerSig;
  let recovered;
  try {
    providerSig = eip712.normalizeSignature(providerSignature);
    recovered = eip712.recoverUsageReportSigner(report, providerSig);
  } catch {
    throw new ApiError("INVALID_PROVIDER_SIG");
  }
  if (recovered !== ethers.getAddress(found.providerAddress)) {
    throw new ApiError("INVALID_PROVIDER_SIG", "Signature does not match the credential's provider");
  }
  if (actual > found.maxCapAmount) {
    // 有效簽名但超過上限：保存為證據後拒絕
    await _saveEvidence(prisma, found, report, providerSig, false, "AMOUNT_EXCEEDS_CAP");
    throw new ApiError("AMOUNT_EXCEEDS_CAP");
  }

  const feeBps = actual > 0n ? await _settlementFeeBps() : 0n;
  const fee = (actual * feeBps) / 10000n;

  // 2. 鎖定憑證列後依狀態處理
  const outcome = await prisma.$transaction(async (tx) => {
    await tx.$queryRawUnsafe(`SELECT 1 FROM "MacaroonTicket" WHERE "macaroonId" = $1 FOR UPDATE`, found.macaroonId);
    const ticket = await tx.macaroonTicket.findUnique({ where: { macaroonId: found.macaroonId } });

    if (ticket.status === "SETTLED") {
      if (ticket.actualAmount === actual) {
        await _saveEvidence(tx, ticket, report, providerSig, ticket.usageReportSignature === providerSig, null);
        return { kind: "replay", ticket };
      }
      return { kind: "reject", ticket, key: "CONFLICTING_REPORT", reason: "CONFLICTING_REPORT" };
    }
    if (ticket.status !== "LOCKED") {
      return { kind: "reject", ticket, key: "MACAROON_EXPIRED", reason: `STATUS_${ticket.status}` };
    }

    const nowSec = clock.nowSec();
    const reportDeadline = Math.floor(ticket.expiresAt.getTime() / 1000) + config.macaroon.reportGraceSeconds;
    if (nowSec > reportDeadline) {
      return { kind: "reject", ticket, key: "MACAROON_EXPIRED", reason: "REPORT_WINDOW_CLOSED" };
    }

    const attestation =
      actual > 0n ? (await signer.signSettlementAttestation(ticket.macaroonIdHash, actual)).signature : null;

    const data = {
      status: "SETTLED",
      actualAmount: actual,
      refundedAmount: ticket.maxCapAmount - actual,
      feeAmount: fee,
      settledAt: clock.now(),
      reportedAt: BigInt(ts),
      usageReportSignature: providerSig,
      settlementAttestation: attestation,
      settleSource: "GATEWAY",
      onChainStatus: actual > 0n ? "QUEUED" : "NONE",
    };
    const updated = await tx.macaroonTicket.updateMany({
      where: { macaroonId: ticket.macaroonId, status: "LOCKED" },
      data,
    });
    if (updated.count !== 1) throw new Error("ticket state changed under lock"); // 不可能：已持有列鎖

    const net = actual - fee;
    await ledger.applyOp(tx, {
      opKey: `settle:${ticket.macaroonId}`,
      kind: "settle",
      refType: "MacaroonTicket",
      refId: ticket.macaroonId,
      entries: [
        { address: ticket.userAddress, bucket: ledger.BUCKET.LOCKED, delta: -ticket.maxCapAmount },
        { address: ticket.userAddress, bucket: ledger.BUCKET.AVAILABLE, delta: ticket.maxCapAmount - actual },
        { address: ticket.userAddress, bucket: ledger.BUCKET.SPENT_UNPOSTED, delta: actual },
        { address: ticket.providerAddress, bucket: ledger.BUCKET.EARNED_UNPOSTED, delta: net },
      ],
      earned: [{ address: ticket.providerAddress, delta: net }],
    });

    await _saveEvidence(tx, ticket, report, providerSig, true, null);
    await audit(tx, {
      action: "MACAROON_SETTLED",
      actorAddress: ticket.providerAddress,
      actorRole: "provider",
      targetId: ticket.macaroonId,
      targetType: "MacaroonTicket",
      details: { actualAmount: actual, maxCap: ticket.maxCapAmount, fee, zeroAmount: actual === 0n },
      requestId,
    });

    return { kind: "settled", ticket: { ...ticket, ...data } };
  }, TX_OPTS);

  if (outcome.kind === "reject") {
    // 3. 被拒絕的有效簽名另行提交保存（交易外，確保不隨上方交易回滾）
    await _saveEvidence(prisma, outcome.ticket, report, providerSig, false, outcome.reason);
    if (outcome.key === "CONFLICTING_REPORT") {
      console.error(
        JSON.stringify({
          level: "alert",
          type: "conflicting_usage_report",
          macaroonId: outcome.ticket.macaroonId,
          accepted: outcome.ticket.actualAmount?.toString(),
          conflicting: actual.toString(),
          hint: "供應商對同一憑證簽了不同金額；兩份簽名皆已保存，可用於 Dispute.slashEquivocation",
        })
      );
      throw new ApiError("CONFLICTING_REPORT", undefined, {
        acceptedAmount: outcome.ticket.actualAmount.toString(),
      });
    }
    throw new ApiError("MACAROON_EXPIRED", undefined, {
      status: outcome.ticket.status,
      selfSettleAfter: Math.floor(outcome.ticket.expiresAt.getTime() / 1000) + chain.getParams().settlementGrace,
      settleDeadline: Math.floor(outcome.ticket.settleDeadline.getTime() / 1000),
    });
  }

  return _result(outcome.ticket, { replay: outcome.kind === "replay" });
}

/** 批次回報：逐筆獨立處理（各筆自帶供應商簽名），單筆失敗不影響其他筆 */
async function reportUsageBatch({ reports, requestId }) {
  if (!Array.isArray(reports) || reports.length === 0 || reports.length > 50) {
    throw new ApiError("BAD_REQUEST", "reports must be an array of 1-50 items");
  }
  const results = [];
  for (const r of reports) {
    try {
      const out = await reportUsage({ ...r, requestId });
      results.push({ macaroonId: r.macaroonId, ...out });
    } catch (e) {
      results.push({
        macaroonId: r.macaroonId,
        success: false,
        error: e instanceof ApiError ? { code: e.code, message: e.message } : { code: 50000, message: "internal error" },
      });
      if (!(e instanceof ApiError)) console.error(JSON.stringify({ level: "error", requestId, error: e.message }));
    }
  }
  return {
    totalSettled: results.filter((r) => r.success).length,
    totalFailed: results.filter((r) => !r.success).length,
    results,
  };
}

/**
 * 開爭議的上限與全額爭議的保證金（GET /settlements/{id} 的 disputeParams）。
 * 與 Dispute.openDispute 相同：可爭議額 = 鏈上結算額 − 已因雙簽補償的金額（規格 v3 §6.1、§6.4）；
 * 保證金 = max(0.1 USDC, 爭議額 / 10)（D2，整數除法，與 Dispute.computeBond 相同）。
 * @param {bigint} amount       鏈上結算紀錄的金額
 * @param {bigint} compensated  Dispute.getCompensated
 */
function disputeLimits(amount, compensated) {
  const max = amount > compensated ? amount - compensated : 0n;
  const bond = max / 10n > 100000n ? max / 10n : 100000n;
  return { maxDisputableAmount: max, bondForFullAmount: bond };
}

module.exports = { reportUsage, reportUsageBatch, findTicket, isLegacy, disputeLimits };
