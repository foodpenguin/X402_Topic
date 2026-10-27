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
  if (recovered !== auth.user) throw new ApiError("INVALID_LOCK_AUTH", "Signature does not match authorization.user");
  await rateLimiter.assertVerified(allowUnprepared ? "x402_settle" : "auth_macaroon", recovered); // 以簽名者本人限流（BP-5）

  const nowSec = clock.nowSec();
  const expiresAtSec = Number(auth.expiresAt);
  if (expiresAtSec <= nowSec) throw new ApiError("BAD_REQUEST", "authorization already expired");
  if (expiresAtSec - nowSec > config.macaroon.maxTtlSeconds) {
    throw new ApiError("BAD_REQUEST", `TTL exceeds MAX_MACAROON_TTL (${config.macaroon.maxTtlSeconds})`);
  }

  const prisma = getPrisma();
  const provider = await _assertProviderActive(prisma, auth.provider);
  const span = chain.getParams().settleSpan;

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
    if (ledger.spendable(account) < auth.maxCap) throw new ApiError("INSUFFICIENT_BALANCE");
    await guards.assertProviderExposure(tx, provider, auth.maxCap);

    // 5. Gateway 圈存附署（對同一 digest 簽名；純計算）
    const attestation = await signer.signLockAttestation(auth);

    const updated = await tx.macaroonTicket.updateMany({
      where: { macaroonId: ticket.macaroonId, status: "PREPARED" },
      data: { status: "LOCKED", userLockSignature: userSig, gatewayAttestation: attestation.signature },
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
      },
      requestId,
    });

    return {
      ticket: { ...ticket, status: "LOCKED", userLockSignature: userSig, gatewayAttestation: attestation.signature },
      replay: false,
    };
  }, TX_OPTS).catch((e) => guards.rethrowUnique(e, "DUPLICATE_MACAROON"));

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
  };
}

module.exports = { prepare, issue };
