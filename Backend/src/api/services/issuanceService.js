// src/api/services/issuanceService.js
// 憑證簽發 — 設計文件 §13.2 流程 [A]
//
// 寫入順序: **Redis-first**（延遲敏感）
//   簽發在使用者互動路徑上，圈存必須即時。
//   PG 隨後記錄；若 PG 失敗則同步反向補償 Redis（§13.3-A）。

"use strict";

const crypto = require("crypto");
const { ethers } = require("ethers");
const { config } = require("../../core/config");
const { ApiError } = require("../../core/errors");
const eip712 = require("../../core/eip712");
const macaroon = require("../../core/macaroon");
const { getPrisma, enqueueOutbox, audit } = require("../../core/db");
const signer = require("../../signer");
const redis = require("../../redis");

/**
 * 步驟 1: 產生待簽的 LockAuthorization
 *
 * 為何需要兩段式: LockAuthorization 必須包含 Gateway 才能決定的
 * macaroonId 與 nonce，前端無法自行產生後再簽。
 * 本步驟**不圈存資金、不保證後續簽發成功**。
 */
async function prepare({ userAddress, providerAddress, maxCapAmount, chainId, serviceId, ttlSeconds }) {
  const user = ethers.getAddress(userAddress);
  const provider = ethers.getAddress(providerAddress);
  const maxCap = _parseAmount(maxCapAmount);

  if (chainId !== config.chain.chainId) {
    throw new ApiError("UNSUPPORTED_CHAIN", `Unsupported chainId: ${chainId}`);
  }

  const ttl = ttlSeconds ?? config.macaroon.defaultTtlSeconds;
  if (ttl < config.macaroon.minTtlSeconds || ttl > config.macaroon.maxTtlSeconds) {
    throw new ApiError(
      "BAD_REQUEST",
      `ttlSeconds must be between ${config.macaroon.minTtlSeconds} and ${config.macaroon.maxTtlSeconds}`
    );
  }

  await _assertProviderActive(provider);

  // 餘額預檢（非保證 — 兩段式之間可能被其他請求消耗）
  const balance = await redis.balance.getBalance(user);
  if (balance.available < maxCap) {
    throw new ApiError("INSUFFICIENT_BALANCE");
  }

  const macaroonUuid = crypto.randomUUID();
  const expiresAt = Math.floor(Date.now() / 1000) + ttl;
  // nonce 以 macaroonId 派生：macaroonId 本身即天然冪等鍵，
  // 不佔用出金 nonce 空間（設計文件 §2.0）
  const nonce = BigInt(eip712.macaroonIdToBytes32(macaroonUuid)) % (2n ** 64n);

  const auth = {
    user,
    provider,
    macaroonId: eip712.macaroonIdToBytes32(macaroonUuid),
    maxCap,
    chainId,
    expiresAt,
    nonce,
  };

  return {
    lockAuthorization: {
      user: auth.user,
      provider: auth.provider,
      macaroonId: auth.macaroonId,
      maxCap: auth.maxCap.toString(),
      chainId: auth.chainId,
      expiresAt: auth.expiresAt,
      nonce: auth.nonce.toString(),
    },
    typedData: eip712.buildLockAuthTypedData(auth),
    macaroonUuid,
    serviceId: serviceId || null,
    ttlSeconds: ttl,
    expiresIn: config.macaroon.prepareTtlSeconds,
  };
}

/**
 * 步驟 2: 驗簽 → 圈存 → 附署 → 簽發
 *
 * 失敗補償（§13.3-A）: 步驟 3 之後任一步失敗，立即反向釋放圈存。
 * 最終防線是 Macaroon 的 TTL —— 即使補償也失敗，圈存仍會自動到期釋放。
 */
async function issue({ lockAuthorization, userSignature, macaroonUuid, serviceId, callbackUrl, requestId }) {
  const auth = _validateAuthShape(lockAuthorization);

  // 1. 驗證使用者 EIP-712 簽名
  let recovered;
  try {
    recovered = eip712.recoverLockAuthSigner(auth, userSignature);
  } catch {
    throw new ApiError("INVALID_LOCK_AUTH");
  }
  if (!eip712.addressEquals(recovered, auth.user)) {
    throw new ApiError("INVALID_LOCK_AUTH", "Signature does not match lockAuthorization.user");
  }

  // 2. macaroonId 必須與 UUID 一致（防止對不上帳的憑證）
  if (eip712.macaroonIdToBytes32(macaroonUuid) !== auth.macaroonId) {
    throw new ApiError("BAD_REQUEST", "macaroonId does not match macaroonUuid");
  }

  // 3. 業務約束
  if (auth.chainId !== config.chain.chainId) throw new ApiError("UNSUPPORTED_CHAIN");
  const now = Math.floor(Date.now() / 1000);
  const ttl = auth.expiresAt - now;
  if (ttl <= 0) throw new ApiError("BAD_REQUEST", "lockAuthorization already expired");
  if (ttl > config.macaroon.maxTtlSeconds) {
    // 對應鏈上 Vault.MAX_MACAROON_TTL —— 這是 v2 Exit 挑戰窗口的下界，安全參數
    throw new ApiError("BAD_REQUEST", `TTL exceeds MAX_MACAROON_TTL (${config.macaroon.maxTtlSeconds})`);
  }

  await _assertProviderActive(auth.provider);

  // 4. Redis 原子圈存（Lua）
  const locked = await redis.balance.transferToLocked(auth.user, auth.maxCap);
  if (!locked.success) {
    throw new ApiError("INSUFFICIENT_BALANCE");
  }

  // 從此處起，任何失敗都必須反向補償
  try {
    await redis.macaroon.createLock(
      macaroonUuid,
      {
        userAddress: auth.user,
        providerAddress: auth.provider,
        amount: auth.maxCap,
        chainId: auth.chainId,
        serviceId,
      },
      ttl
    );

    // 5. Gateway 附署 —— 爭議與 Exit 挑戰的憑據，必須在簽發當下產生
    const attestation = await signer.signLockAttestation(auth, { requestId });

    // 6. PG 交易: MacaroonTicket + OutboxEvent（同生共死）
    const prisma = getPrisma();
    await prisma.$transaction(async (tx) => {
      await tx.user.upsert({
        where: { address: auth.user },
        create: { address: auth.user, primaryChainId: auth.chainId },
        update: { lastActiveAt: new Date() },
      });

      await tx.macaroonTicket.create({
        data: {
          macaroonId: macaroonUuid,
          identifier: `x402:${macaroonUuid}`,
          userAddress: auth.user,
          providerAddress: auth.provider,
          maxCapAmount: auth.maxCap,
          status: "LOCKED",
          expiresAt: new Date(auth.expiresAt * 1000),
          chainId: auth.chainId,
          serviceId: serviceId || null,
          callbackUrl: callbackUrl || null,
          // 免信任證據鏈 —— 事後不可補
          userLockSignature: userSignature,
          gatewayAttestation: attestation.signature,
          lockNonce: auth.nonce,
        },
      });

      await enqueueOutbox(tx, {
        aggregateType: "MacaroonTicket",
        aggregateId: macaroonUuid,
        eventType: "MACAROON_ISSUED",
        payload: {
          userAddress: auth.user,
          providerAddress: auth.provider,
          maxCapAmount: auth.maxCap,
          expiresAt: auth.expiresAt,
        },
      });

      await audit(tx, {
        action: "LOCK_AUTH_ISSUED",
        actorAddress: auth.user,
        actorRole: "user",
        targetId: macaroonUuid,
        targetType: "MacaroonTicket",
        details: { maxCap: auth.maxCap, provider: auth.provider, attestationSigner: attestation.signer },
        requestId,
      });
    });

    // 7. 組 L402 憑證
    const providerMeta = await redis.provider.getMetadata(auth.provider);
    const issued = macaroon.issue({
      macaroonId: macaroonUuid,
      userAddress: auth.user,
      providerAddress: auth.provider,
      maxCapAmount: auth.maxCap,
      chainId: auth.chainId,
      expiresAt: auth.expiresAt,
      serviceId,
    });

    return {
      macaroon: issued.macaroon,
      macaroonId: macaroonUuid,
      expiresAt: auth.expiresAt,
      lockedAmount: auth.maxCap.toString(),
      providerEndpoint: providerMeta?.endpointUrl || null,
      // 純支付定位: pubKey 為選填 metadata，加密與否由雙方自行決定
      providerPubKey: providerMeta?.pubKey || null,
      lockAuthorization: lockAuthorization,
      userSignature,
      gatewayAttestation: attestation.signature,
    };
  } catch (err) {
    // §13.3-A 同步補償: 立即反向釋放圈存
    await _compensateIssuance(auth, macaroonUuid, requestId, err);
    throw err;
  }
}

/** 簽發失敗的反向補償 */
async function _compensateIssuance(auth, macaroonUuid, requestId, cause) {
  try {
    await redis.balance.releaseFromLocked(auth.user, auth.maxCap);
    await redis.getClient().del(require("../../redis/keyBuilder").keys.macaroonLocked(macaroonUuid));
  } catch (compErr) {
    // 補償也失敗 —— 記錄後由 Macaroon TTL 收斂（最終防線）
    console.error(
      JSON.stringify({
        level: "alert",
        type: "issuance_compensation_failed",
        requestId,
        macaroonId: macaroonUuid,
        user: auth.user,
        amount: auth.maxCap.toString(),
        cause: cause?.message,
        compensationError: compErr.message,
        hint: "圈存將於 Macaroon TTL 到期後由 expiryCron 釋放，無資損但需確認",
      })
    );
  }
}

// ── Helpers ─────────────────────────────────

async function _assertProviderActive(provider) {
  const meta = await redis.provider.getMetadata(provider);
  if (meta) {
    if (String(meta.isActive) !== "true") throw new ApiError("PROVIDER_INACTIVE");
    return meta;
  }

  // Redis miss → 回查 PG（權威層）
  const row = await getPrisma().provider.findUnique({ where: { address: provider } });
  if (!row) throw new ApiError("PROVIDER_NOT_FOUND");
  if (!row.isActive) throw new ApiError("PROVIDER_INACTIVE");

  // 回填快取
  await redis.provider.setMetadata(provider, {
    endpointUrl: row.endpointUrl,
    pubKey: row.pubKey || "",
    openapiURI: row.openapiURI || "",
    stakeAmount: row.stakeAmount.toString(),
    isActive: String(row.isActive),
    tags: row.tags,
    supportedChains: row.supportedChains,
  });
  return row;
}

function _parseAmount(v) {
  if (typeof v !== "string" || !/^[0-9]+$/.test(v)) {
    throw new ApiError("INVALID_AMOUNT");
  }
  const n = BigInt(v);
  if (n <= 0n) throw new ApiError("INVALID_AMOUNT");
  return n;
}

function _validateAuthShape(a) {
  if (!a || typeof a !== "object") throw new ApiError("BAD_REQUEST", "lockAuthorization is required");
  for (const f of ["user", "provider", "macaroonId", "maxCap", "chainId", "expiresAt", "nonce"]) {
    if (a[f] === undefined || a[f] === null) {
      throw new ApiError("BAD_REQUEST", `lockAuthorization.${f} is required`);
    }
  }
  if (!ethers.isAddress(a.user) || !ethers.isAddress(a.provider)) throw new ApiError("INVALID_ADDRESS");
  if (!/^0x[0-9a-fA-F]{64}$/.test(a.macaroonId)) throw new ApiError("BAD_REQUEST", "invalid macaroonId");

  return {
    user: ethers.getAddress(a.user),
    provider: ethers.getAddress(a.provider),
    macaroonId: a.macaroonId.toLowerCase(),
    maxCap: _parseAmount(String(a.maxCap)),
    chainId: Number(a.chainId),
    expiresAt: Number(a.expiresAt),
    nonce: BigInt(a.nonce),
  };
}

module.exports = { prepare, issue };
