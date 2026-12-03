// src/api/services/issuanceService.js
// 憑證簽發（規格 v3 §4、§7、§8；TASK-BE-03／BE-02／BE-16）
//
// 兩段式：
//   prepare  伺服器產生 UUID 與待簽的 LockAuthorization，寫入 PREPARED 紀錄（無資金效果）。
//            ID 由伺服器配發並與使用者、供應商、金額、期限綁定 —— 用戶端不能指定他人的 ID（CR-ISS-01）。
//   issue    驗證使用者簽名與 PREPARED 紀錄完全相符 → 在同一個 PG 交易內鎖定帳戶、檢查可動用額、
//            寫入圈存分錄、把憑證改為 LOCKED、保存雙簽。PG 提交成功才回傳憑證。
//
// 沒有任何 Redis 寫入；失敗即交易回滾，不存在「Redis 已圈存、PG 沒紀錄」或補償誤刪他人資料的情況。
//
// 委託簽發（AGENT_MANDATE_PLAN_2026-12 第 5.2 節）：LockAuthorization 的簽名者不是 auth.user 時，只有「登記給 auth.user 的委派金鑰」才算數
// （SpendingMandate.delegateAddress = 簽名者，registered，owner = auth.user）；查不到就維持原本的 INVALID_LOCK_AUTH。依序：
//   1. 開 PG 交易之前，以 latest 區塊（statusReadTimeoutMs）讀撤銷狀態；讀取失敗或已撤銷就拒絕。這是只會拒絕的讀取，不是帳本來源，
//      屬於 D20（Indexer 使用 safe）之外的例外，見 mandateChain.js；交易期間撤銷才落地的情況由合約的 REVOKE_GRACE 涵蓋。
//   2. 既有檢查全部重用（assertAccountOperable、assertNoActiveExit、assertProviderExposure）；另外委託列的 pausedReason 不為空、
//      或有未解除的 MANDATE_LEDGER_BEHIND hold 就拒絕。
//   3. 鎖順序（全域一致，R4-L-6）：憑證列 → 帳戶列 → SpendingMandate 列（FOR UPDATE）→ 供應商 advisory lock。不可反向。
//   4. 時間與上限：auth.expiresAt ∈ (validAfter, 委託 expiresAt + MAX_MACAROON_TTL]（與合約相同）、現在不早於 validAfter 且委託未到期、maxCap ≤ maxPerLock。
//   5. 額度：used + open + maxCap ≤ totalCap（mandateQuota.js）。
//   6. 政策：有現行政策、供應商在允許清單內（空 = 不允許）、最近 60 分鐘的簽發張數未超過兩個上限（policyService.js）。
// 委託憑證的 TTL 上限為 MACAROON_DELEGATED_MAX_TTL（預設 900 秒，預設值 600 秒）。/x402/settle 不簽發委託憑證（未經 prepare 的授權一律拒絕）。

"use strict";

const crypto = require("crypto");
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
const guards = require("./guards");
const { rateLimiter } = require("../../redis");
const alerts = require("../../core/alerts");
const quota = require("./mandateQuota");
const mandateChain = require("./mandateChain");
const policyService = require("./policyService");
const { mandateError } = require("./mandateErrors");

const TX_OPTS = { timeout: 15000, maxWait: 5000 };
const MAX_INT8 = 9223372036854775807n; // 金額與 nonce 存於 PostgreSQL BIGINT

function _parseAmount(v) {
  if (typeof v !== "string" || !/^[0-9]+$/.test(v)) throw new ApiError("INVALID_AMOUNT");
  const n = BigInt(v);
  if (n <= 0n || n > MAX_INT8) throw new ApiError("INVALID_AMOUNT");
  return n;
}

function _address(v, key = "INVALID_ADDRESS") {
  if (typeof v !== "string" || !ethers.isAddress(v)) throw new ApiError(key);
  return ethers.getAddress(v);
}

async function _assertProviderActive(client, provider) {
  const row = await client.provider.findUnique({ where: { address: provider } });
  // 必須是本部署所在鏈上、由 Indexer 鏡像的有效註冊（舊部署遺留的供應商紀錄不算）
  if (!row || !row.isActive || row.cooldownEnd || row.chainId !== config.chain.chainId) throw new ApiError("PROVIDER_INACTIVE");
  return row;
}

function _authFromTicket(t) {
  return {
    user: t.userAddress,
    provider: t.providerAddress,
    macaroonId: t.macaroonIdHash,
    maxCap: t.maxCapAmount.toString(),
    chainId: String(t.chainId),
    expiresAt: String(Math.floor(t.expiresAt.getTime() / 1000)),
    nonce: (t.lockNonce ?? 0n).toString(),
  };
}

/** 簽名者是不是登記給 owner 的委派金鑰：回傳 { signer, mandate }（SpendingMandate 列）；不是則為 null */
async function _findDelegation(client, signer, owner) {
  const m = await client.spendingMandate.findUnique({ where: { delegateAddress: signer } });
  if (!m || !m.registered || m.chainId !== config.chain.chainId || m.ownerAddress !== owner) return null;
  return { signer, mandate: m };
}

/** 這個 macaroonIdHash 已有 LOCKED 的憑證，且簽名與使用者都相同：同一份簽名的重送，交易內會原樣回傳既有的憑證 */
async function _isReplay(client, macaroonIdHash, userSig, user) {
  const prior = await client.macaroonTicket.findUnique({ where: { macaroonIdHash }, select: { status: true, userLockSignature: true, userAddress: true } });
  return !!prior && prior.status === "LOCKED" && prior.userLockSignature === userSig && prior.userAddress === user;
}

/**
 * 開 PG 交易之前的撤銷檢查：鏡像已標示撤銷就直接拒絕；否則讀鏈上 latest 的撤銷時間，讀取失敗（含逾時）也拒絕。
 * 這是只會拒絕的讀取（D20 的例外，見 mandateChain.js）。
 */
async function _assertNotRevoked(mandate) {
  if (mandate.revokedAt !== null) throw mandateError("MANDATE_REVOKED", undefined, { revokedAt: Number(mandate.revokedAt) });
  const at = await mandateChain.getRevokedAtLatest(mandate.mandateHash, { timeoutMs: config.chain.statusReadTimeoutMs });
  if (at === null) throw mandateError("MANDATE_STATUS_UNAVAILABLE");
  if (at !== 0n) throw mandateError("MANDATE_REVOKED", undefined, { revokedAt: Number(at) });
}

/**
 * 委託路徑在交易內的檢查（呼叫端已鎖住憑證列與帳戶列；這裡鎖委託列，之後才會取供應商的 advisory lock）。
 * @returns {Promise<{mandate: object, zeroReport: object|null}>} zeroReport：回報 0 占用額度的比例超過告警門檻時的資料（交易提交後發告警）
 */
async function _checkDelegatedIssuance(tx, { delegation, auth, nowSec, expiresAtSec }) {
  const hash = delegation.mandate.mandateHash;
  await tx.$queryRawUnsafe(`SELECT "mandateHash" FROM "SpendingMandate" WHERE "mandateHash" = $1 FOR UPDATE`, hash);
  const m = await tx.spendingMandate.findUnique({ where: { mandateHash: hash } });
  // 取鎖之前讀到的列在這裡重新核對（鏡像可能在這之間被回溯）
  if (!m || !m.registered || m.ownerAddress !== auth.user || m.delegateAddress !== delegation.signer) {
    throw new ApiError("INVALID_LOCK_AUTH", "Signature does not match authorization.user");
  }
  if (m.revokedAt !== null) throw mandateError("MANDATE_REVOKED", undefined, { revokedAt: Number(m.revokedAt) });
  await guards.assertMandateOperable(tx, m);

  const validAfter = Number(m.validAfter);
  const mandateExpiresAt = Number(m.expiresAt);
  if (nowSec < validAfter) throw mandateError("MANDATE_NOT_YET_VALID", undefined, { validAfter });
  // 委託自然到期後不再簽發（合約仍允許 expiresAt ≤ 委託 expiresAt + MAX_MACAROON_TTL 的既有憑證結算；那是對入侵者的保證界線，不是簽發許可）
  if (nowSec >= mandateExpiresAt) throw mandateError("MANDATE_INVALID", "The mandate has expired", { reason: "mandate_expired", expiresAt: mandateExpiresAt });
  // 與合約相同的時間界線（原因碼 16）：auth.expiresAt ∈ (validAfter, 委託 expiresAt + MAX_MACAROON_TTL]
  const maxTtl = chain.getParams().maxMacaroonTtl;
  if (!(expiresAtSec > validAfter && expiresAtSec <= mandateExpiresAt + maxTtl)) {
    throw mandateError("MANDATE_INVALID", "The credential's expiry is outside the mandate's validity window", { reason: "time_bound", validAfter, expiresAt: mandateExpiresAt });
  }
  const maxPerLock = quota.toBig(m.maxPerLock);
  if (auth.maxCap > maxPerLock) {
    throw mandateError("MANDATE_INVALID", "maxCap exceeds the mandate's per-lock cap", { reason: "cap_per_lock", maxPerLock: maxPerLock.toString() });
  }

  // 額度：used + open + 這張的 maxCap ≤ totalCap。open 不含正在簽發的這一張（它還是 PREPARED）
  const { open, openZeroReport } = await quota.loadOpen(tx, hash);
  const q = quota.computeQuota({ totalCap: m.totalCap, used: m.used, open, openZeroReport });
  if (!quota.canIssue({ totalCap: m.totalCap, used: m.used, open, maxCap: auth.maxCap })) {
    // remaining 可以是負值（不截斷）
    throw mandateError("MANDATE_QUOTA_EXCEEDED", undefined, { remaining: q.remaining.toString(), maxCap: auth.maxCap.toString() });
  }

  await policyService.enforceAtIssuance(tx, { mandateHash: hash, provider: auth.provider });

  const zeroReport = quota.zeroReportExceeds({ totalCap: m.totalCap, openZeroReport, ratio: config.mandate.zeroReportAlertRatio })
    ? { mandateHash: hash, owner: m.ownerAddress, totalCap: q.totalCap.toString(), openZeroReport: openZeroReport.toString(), open: open.toString(), ratio: config.mandate.zeroReportAlertRatio }
    : null;
  return { mandate: m, zeroReport };
}

// 回報 0 的憑證占用額度的比例過高的告警（第 5.3 節）：每份委託在 ALERT_THROTTLE_SECONDS 內最多一次（行程內節流；webhook 另有同類節流）
const _zeroAlertAt = new Map();
function _alertZeroReport(info) {
  const now = Date.now();
  const last = _zeroAlertAt.get(info.mandateHash);
  if (last !== undefined && now - last < config.alerts.throttleSeconds * 1000) return;
  _zeroAlertAt.set(info.mandateHash, now);
  const event = { level: "alert", component: "issuance", msg: "mandate quota is mostly held by credentials that reported 0", ...info };
  console.error(JSON.stringify(event));
  alerts.notify(`issuance:mandate_zero_report:${info.mandateHash}`, event); // 不等待：告警不延誤簽發
}

/**
 * 第一段：產生待簽授權
 */
async function prepare({ userAddress, providerAddress, maxCapAmount, chainId, ttlSeconds }) {
  const user = _address(userAddress);
  const provider = _address(providerAddress);
  const maxCap = _parseAmount(String(maxCapAmount));
  if (chainId !== undefined && Number(chainId) !== config.chain.chainId) throw new ApiError("UNSUPPORTED_CHAIN");

  const ttl = ttlSeconds === undefined ? config.macaroon.defaultTtlSeconds : Number(ttlSeconds);
  if (!Number.isInteger(ttl) || ttl < config.macaroon.minTtlSeconds || ttl > config.macaroon.maxTtlSeconds) {
    throw new ApiError(
      "BAD_REQUEST",
      `ttlSeconds must be an integer between ${config.macaroon.minTtlSeconds} and ${config.macaroon.maxTtlSeconds}`
    );
  }

  const prisma = getPrisma();
  await _assertProviderActive(prisma, provider);

  const uuid = crypto.randomUUID();
  const macaroonIdHash = eip712.macaroonIdToBytes32(uuid);
  const nowSec = clock.nowSec();
  const expiresAt = nowSec + ttl;
  // nonce 為保留欄位（鏈上以 macaroonId 防重放，D13）；取 ID 的低 62 位元（PG BIGINT 可容納）以維持既有格式
  const nonce = BigInt(macaroonIdHash) % 2n ** 62n;
  const span = chain.getParams().settleSpan;

  await prisma.$transaction(async (tx) => {
    await tx.user.upsert({
      where: { address: user },
      create: { address: user, primaryChainId: config.chain.chainId },
      update: { lastActiveAt: clock.now() },
    });
    await tx.macaroonTicket.create({
      data: {
        macaroonId: uuid,
        macaroonIdHash,
        identifier: `x402:${uuid}`,
        userAddress: user,
        providerAddress: provider,
        maxCapAmount: maxCap,
        status: "PREPARED",
        expiresAt: new Date(expiresAt * 1000),
        settleDeadline: new Date((expiresAt + span) * 1000),
        chainId: config.chain.chainId,
        lockNonce: nonce,
      },
    });
  });

  const auth = {
    user,
    provider,
    macaroonId: macaroonIdHash,
    maxCap: maxCap.toString(),
    chainId: String(config.chain.chainId),
    expiresAt: String(expiresAt),
    nonce: nonce.toString(),
  };

  return {
    macaroonUuid: uuid,
    lockAuthorization: auth,
    typedData: eip712.buildLockAuthTypedData({
      ...auth,
      maxCap,
      chainId: BigInt(config.chain.chainId),
      expiresAt: BigInt(expiresAt),
      nonce,
    }),
    prepareExpiresAt: nowSec + config.macaroon.prepareTtlSeconds,
  };
}

/**
 * 第二段：驗證簽名並圈存
 *
 * @param {object} p
 * @param {object} p.lockAuthorization
 * @param {string} p.userSignature      65-byte 或 64-byte（EIP-2098）；一律正規化後保存
 * @param {boolean} [p.allowUnprepared] x402 `/settle` 路徑：macaroonId 由用戶端自選且未經 prepare。
 *                                       仍受唯一鍵保護 —— 已存在的 ID 一律拒絕，不會覆寫。
 */
async function issue({ lockAuthorization, userSignature, allowUnprepared = false, requestId }) {
  let auth;
  let userSig;
  try {
    auth = eip712.normalizeLockAuth(lockAuthorization);
    userSig = eip712.normalizeSignature(userSignature);
  } catch (e) {
    throw new ApiError("INVALID_LOCK_AUTH", e.message);
  }
  if (Number(auth.chainId) !== config.chain.chainId) throw new ApiError("UNSUPPORTED_CHAIN");
  if (auth.maxCap <= 0n || auth.maxCap > MAX_INT8) throw new ApiError("INVALID_AMOUNT");
  if (auth.nonce < 0n || auth.nonce > MAX_INT8) throw new ApiError("INVALID_LOCK_AUTH", "nonce out of range");
  if (auth.expiresAt > MAX_INT8) throw new ApiError("INVALID_LOCK_AUTH", "expiresAt out of range");

  let recovered;
  try {
    recovered = eip712.recoverLockAuthSigner(auth, userSig);
  } catch {
    throw new ApiError("INVALID_LOCK_AUTH");
  }
  // 簽名者不是 auth.user：只有登記給 auth.user 的委派金鑰才算（委託簽發）；查不到就維持原本的錯誤
  let delegation = null;
  if (recovered !== auth.user) {
    delegation = await _findDelegation(getPrisma(), recovered, auth.user);
    if (!delegation) throw new ApiError("INVALID_LOCK_AUTH", "Signature does not match authorization.user");
    // /x402/settle 不簽發委託憑證：委託的所有檢查放在這個函式內，路由再擋一層。未經 prepare 的授權（macaroonId 由用戶端自選）一律拒絕；
    // 例外只有「已簽發憑證的同一份簽名重送」（settle 對已附署的憑證是冪等的，交易內原樣回傳既有憑證，不做任何新的簽發）
    if (allowUnprepared && !(await _isReplay(getPrisma(), auth.macaroonId, userSig, auth.user))) {
      throw new ApiError("INVALID_LOCK_AUTH", "Delegated credentials are issued only through POST /auth/macaroon");
    }
  }
  // 以簽名者本人限流（BP-5）；委託簽發的簽名者是委派金鑰：每份委託一個桶
  await rateLimiter.assertVerified(allowUnprepared ? "x402_settle" : "auth_macaroon", recovered);

  const nowSec = clock.nowSec();
  const expiresAtSec = Number(auth.expiresAt);
  if (expiresAtSec <= nowSec) throw new ApiError("BAD_REQUEST", "authorization already expired");
  if (expiresAtSec - nowSec > config.macaroon.maxTtlSeconds) {
    throw new ApiError("BAD_REQUEST", `TTL exceeds MAX_MACAROON_TTL (${config.macaroon.maxTtlSeconds})`);
  }
  if (delegation && expiresAtSec - nowSec > config.macaroon.delegatedMaxTtlSeconds) {
    throw new ApiError("BAD_REQUEST", `TTL of a delegated credential exceeds MACAROON_DELEGATED_MAX_TTL (${config.macaroon.delegatedMaxTtlSeconds})`);
  }

  const prisma = getPrisma();
  const provider = await _assertProviderActive(prisma, auth.provider);
  const span = chain.getParams().settleSpan;

  if (delegation) {
    // 開 PG 交易之前的撤銷檢查。同一份簽名的重送（已是 LOCKED）會在交易內原樣回傳既有的憑證，不重新簽發，所以不因期間才落地的撤銷而拒絕
    if (!(await _isReplay(prisma, auth.macaroonId, userSig, auth.user))) await _assertNotRevoked(delegation.mandate);
  }

  const out = await prisma.$transaction(async (tx) => {
    // 1. 找出並鎖定對應的憑證列（以 bytes32 ID 為唯一鍵）
    let rows = await tx.$queryRawUnsafe(
      `SELECT "macaroonId" FROM "MacaroonTicket" WHERE "macaroonIdHash" = $1 FOR UPDATE`,
      auth.macaroonId
    );

    if (rows.length === 0) {
      if (!allowUnprepared) throw new ApiError("PREPARE_NOT_FOUND");
      const uuid = crypto.randomUUID();
      await tx.user.upsert({
        where: { address: auth.user },
        create: { address: auth.user, primaryChainId: config.chain.chainId },
        update: { lastActiveAt: clock.now() },
      });
      // 唯一鍵衝突（並行的相同 ID）會讓整個交易失敗，不影響既有憑證
      await tx.macaroonTicket.create({
        data: {
          macaroonId: uuid,
          macaroonIdHash: auth.macaroonId,
          identifier: `x402:${uuid}`,
          userAddress: auth.user,
          providerAddress: auth.provider,
          maxCapAmount: auth.maxCap,
          status: "PREPARED",
          expiresAt: new Date(expiresAtSec * 1000),
          settleDeadline: new Date((expiresAtSec + span) * 1000),
          chainId: config.chain.chainId,
          lockNonce: auth.nonce,
        },
      });
      rows = [{ macaroonId: uuid }];
    }

    const ticket = await tx.macaroonTicket.findUnique({ where: { macaroonId: rows[0].macaroonId } });

    // 2. 已簽發：同一簽名的重試回傳相同結果，不重複扣款；其餘一律拒絕
    if (ticket.status !== "PREPARED") {
      if (ticket.status === "LOCKED" && ticket.userLockSignature === userSig && ticket.userAddress === auth.user) {
        return { ticket, replay: true };
      }
      if (ticket.status === "CANCELLED") throw new ApiError("PREPARE_NOT_FOUND");
      throw new ApiError("DUPLICATE_MACAROON");
    }

    // 3. PREPARED 紀錄必須與簽名內容逐欄相符（ID 綁定使用者、供應商、金額與期限）
    const same =
      ticket.userAddress === auth.user &&
      ticket.providerAddress === auth.provider &&
      ticket.maxCapAmount === auth.maxCap &&
      Math.floor(ticket.expiresAt.getTime() / 1000) === expiresAtSec &&
      (ticket.lockNonce ?? 0n) === auth.nonce;
    if (!same) throw new ApiError("PREPARE_NOT_FOUND");

    // 4. 資金檢查：鎖定帳戶列後以 PG 帳本判斷
    const account = await ledger.lockAccount(tx, auth.user);
    await guards.assertAccountOperable(tx, auth.user, account);
    await guards.assertNoActiveExit(tx, auth.user);
    // 委託：鎖委託列（帳戶列之後、供應商 advisory lock 之前）並檢查時間、上限、額度與政策
    let mandateCheck = null;
    if (delegation) mandateCheck = await _checkDelegatedIssuance(tx, { delegation, auth, nowSec, expiresAtSec });
    if (ledger.spendable(account) < auth.maxCap) throw new ApiError("INSUFFICIENT_BALANCE");
    await guards.assertProviderExposure(tx, provider, auth.maxCap);

    // 5. Gateway 圈存附署（對同一 digest 簽名；純計算）
    const attestation = await signer.signLockAttestation(auth);

    const updated = await tx.macaroonTicket.updateMany({
      where: { macaroonId: ticket.macaroonId, status: "PREPARED" },
      data: {
        status: "LOCKED",
        userLockSignature: userSig,
        gatewayAttestation: attestation.signature,
        ...(delegation ? { mandateHash: delegation.mandate.mandateHash, signerAddress: delegation.signer } : {}),
      },
    });
    if (updated.count !== 1) throw new ApiError("DUPLICATE_MACAROON");

    await ledger.applyOp(tx, {
      opKey: `lock:${ticket.macaroonId}`,
      kind: "lock",
      refType: "MacaroonTicket",
      refId: ticket.macaroonId,
      entries: [
        { address: auth.user, bucket: ledger.BUCKET.AVAILABLE, delta: -auth.maxCap },
        { address: auth.user, bucket: ledger.BUCKET.LOCKED, delta: auth.maxCap },
      ],
    });

    await audit(tx, {
      action: "LOCK_AUTH_ISSUED",
      actorAddress: auth.user,
      actorRole: "user",
      targetId: ticket.macaroonId,
      targetType: "MacaroonTicket",
      details: {
        macaroonIdHash: auth.macaroonId,
        provider: auth.provider,
        maxCap: auth.maxCap,
        expiresAt: expiresAtSec,
        attestationSigner: attestation.signer,
        // 委託簽發的標記：簽名者是委派金鑰，額度記在這份委託上
        ...(delegation ? { delegated: true, signer: delegation.signer, mandateHash: delegation.mandate.mandateHash } : {}),
      },
      requestId,
    });

    return {
      ticket: {
        ...ticket,
        status: "LOCKED",
        userLockSignature: userSig,
        gatewayAttestation: attestation.signature,
        ...(delegation ? { mandateHash: delegation.mandate.mandateHash, signerAddress: delegation.signer } : {}),
      },
      replay: false,
      zeroReport: mandateCheck ? mandateCheck.zeroReport : null,
    };
  }, TX_OPTS).catch((e) => guards.rethrowUnique(e, "DUPLICATE_MACAROON"));

  if (out.zeroReport) _alertZeroReport(out.zeroReport);
  const t = out.ticket;
  const authOut = _authFromTicket(t);
  return {
    macaroonId: t.macaroonId,
    macaroonIdHash: t.macaroonIdHash,
    lockedAmount: t.maxCapAmount.toString(),
    expiresAt: Math.floor(t.expiresAt.getTime() / 1000),
    lockAuthorization: authOut,
    userSignature: t.userLockSignature,
    gatewayAttestation: t.gatewayAttestation,
    // 交給供應商的憑證（PAYMENT-SIGNATURE header 的內容）
    paymentPayload: credential.buildPaymentPayload({
      authorization: authOut,
      userSignature: t.userLockSignature,
      gatewayAttestation: t.gatewayAttestation,
      chainId: config.chain.chainId,
      vault: config.chain.contracts.vault,
      usdc: config.chain.contracts.usdc,
    }),
    replay: out.replay,
    // 委託憑證：付款人（auth.user）與實際簽名的委派金鑰不同
    ...(t.mandateHash ? { delegated: true, signer: t.signerAddress, mandateHash: t.mandateHash } : {}),
  };
}

module.exports = { prepare, issue, findDelegation: _findDelegation, assertMandateNotRevoked: _assertNotRevoked };
