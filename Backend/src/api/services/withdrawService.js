// src/api/services/withdrawService.js
// 出金 — 設計文件 §13.2 流程 [D]
//
// 這是資金決策路徑，防護最密：
//   1. 分散式鎖（防併發雙重出金）
//   2. 身份簽名驗證
//   3. 供應商加驗爭議凍結（**含權威層 fallback**，修 12.3）
//   4. 出金上限 = min(熱帳本, 鏈上已入帳)  ← 鏈上有最多 1 小時入帳延遲
//   5. nonce 遞增（鏈上 isNonceUsed 為最終權威）
//   6. 扣款 → 簽發 proof
//   7. 任一步失敗即同步反向補償

"use strict";

const { ethers } = require("ethers");
const { config } = require("../../core/config");
const { ApiError } = require("../../core/errors");
const { getPrisma, enqueueOutbox } = require("../../core/db");
const signer = require("../../signer");
const redis = require("../../redis");
const { keys } = require("../../redis/keyBuilder");
const chain = require("../../chain");

const ACTIVE_DISPUTE_STATUSES = ["OPENED", "EVIDENCE_PERIOD", "ARBITRATION"];

/**
 * 使用者出金
 * @param {'user'|'provider'} role
 */
async function requestWithdraw({ address, amount, chainId, signature, timestamp, role, requestId }) {
  const account = ethers.getAddress(address);
  const amt = _parseAmount(amount);

  if (chainId !== undefined && Number(chainId) !== config.chain.chainId) {
    throw new ApiError("UNSUPPORTED_CHAIN");
  }
  if (amt < config.withdraw.minAmount) {
    throw new ApiError("BELOW_MIN_WITHDRAW");
  }

  const lockKey = role === "provider" ? keys.lockProviderWithdraw(account) : keys.lockUserWithdraw(account);

  return redis.lock.withLock(lockKey, async () => {
    // 2. 身份簽名（證明請求由帳戶持有人發起）
    _verifyIdentitySignature({ account, amount: amt, timestamp, signature });

    // 3. 供應商: 爭議凍結檢查（含權威層 fallback）
    if (role === "provider") {
      await _assertNotFrozen(account);
    }

    // 4. 出金上限 = min(熱帳本餘額, 鏈上已入帳餘額)
    const hot = role === "provider"
      ? await redis.provider.getPendingBalance(account)
      : (await redis.balance.getBalance(account)).available;

    if (hot < amt) throw new ApiError("INSUFFICIENT_BALANCE");

    // F14 修復: 資金決策路徑 **fail-closed**。
    //
    // 舊版在 RPC 失效（onChain === null）時直接跳過上限檢查，屬 fail-open ——
    // 與 chain/index.js 明文政策「資金決策若查不到，上層必須拒絕放行」矛盾。
    //
    // 後果雖非盜領（鏈上 Vault 仍會擋下超額出金），但會簽出無法使用的 proof、
    // 白白消耗 nonce，且使用者餘額遭扣後需等 reclaimCron 才退回。
    // 簽發一份自己無法對權威層驗證的出金證明，本身就不該發生。
    const onChain = await chain.getVaultBalance(account);
    if (onChain === null) {
      throw new ApiError(
        "SIGNER_UNAVAILABLE",
        "Cannot verify on-chain balance (RPC unavailable). Withdrawals are halted until the authoritative layer is reachable."
      );
    }
    if (onChain < amt) {
      throw new ApiError("EXCEEDS_ONCHAIN_BALANCE", undefined, {
        onChainBalance: onChain.toString(),
        awaitingSettlement: (hot > onChain ? hot - onChain : 0n).toString(),
      });
    }

    // 5. nonce（鏈上為最終權威，此處僅取得候選值）
    const nonce = await redis.nonce.getAndIncrement(account);
    const used = await chain.isNonceUsed(account, nonce);
    if (used) {
      // Redis 計數器落後於鏈上（可能來自災難重建）→ 拒絕並要求重試
      throw new ApiError("NONCE_USED", "Nonce already used on-chain; please retry");
    }

    // 6. 扣款
    const debited = role === "provider"
      ? await redis.provider.decreasePending(account, amt)
      : await redis.balance.decreaseAvailable(account, amt);

    if (!debited.success) throw new ApiError("INSUFFICIENT_BALANCE");

    const deadline = Math.floor(Date.now() / 1000) + config.withdraw.proofTtlSeconds;

    try {
      // 7. PG 記錄 + 簽發
      const prisma = getPrisma();
      await prisma.$transaction(async (tx) => {
        await tx.onChainTransaction.create({
          data: {
            chainId: config.chain.chainId,
            type: role === "provider" ? "PROVIDER_WITHDRAW" : "USER_WITHDRAW",
            status: "PENDING",
            userAddress: role === "user" ? account : null,
            providerAddress: role === "provider" ? account : null,
            grossAmount: amt,
            netAmount: amt,
          },
        });

        if (role === "provider") {
          await tx.provider.update({
            where: { address: account },
            data: { withdrawNonce: Number(nonce), pendingBalance: { decrement: amt } },
          });
        } else {
          await tx.user.update({
            where: { address: account },
            data: { nonce: Number(nonce), availableBalance: { decrement: amt } },
          });
        }

        await enqueueOutbox(tx, {
          aggregateType: role === "provider" ? "Provider" : "User",
          aggregateId: account,
          eventType: "WITHDRAW_SIGNED",
          payload: { amount: amt, nonce, deadline },
        });
      });

      const proof = await signer.signWithdrawProof({
        account,
        amount: amt,
        deadline,
        nonce,
        requestId,
        actorRole: role,
      });

      return {
        withdrawProof: {
          account,
          amount: amt.toString(),
          token: config.chain.contracts.usdc,
          deadline,
          nonce: nonce.toString(),
        },
        gatewaySignature: proof.signature,
        contractAddress: config.chain.contracts.vault,
        chainId: config.chain.chainId,
      };
    } catch (err) {
      // §13.3-D 同步補償: 已扣款但無 proof → 立即退回
      await _compensateWithdraw(account, amt, role, nonce, requestId, err);
      throw err instanceof ApiError ? err : new ApiError("SIGNER_UNAVAILABLE");
    }
  }, 30000);
}

/**
 * 爭議凍結檢查 —— 12.3 修復的落地點
 *
 * Redis flag 僅為加速快取。Indexer 若在裁決後、清除 flag 前崩潰，
 * 供應商會被永久凍結。因此資金決策路徑必須回查 PostgreSQL 權威狀態。
 */
async function _assertNotFrozen(providerAddress) {
  const result = await redis.dispute.isProviderFrozen(providerAddress, {
    verifyActive: async (disputeId) => {
      const row = await getPrisma().dispute.findUnique({
        where: { id: disputeId },
        select: { status: true },
      });
      // 查無資料 → 視為已結案（flag 為殘留）
      if (!row) return false;
      return ACTIVE_DISPUTE_STATUSES.includes(row.status);
    },
  });

  if (result.staleCleared.length > 0) {
    console.warn(
      JSON.stringify({
        level: "warn",
        type: "stale_freeze_flags_cleared",
        provider: providerAddress,
        cleared: result.staleCleared,
        hint: "Indexer 可能曾在裁決後崩潰；已由權威層自動修正",
      })
    );
  }

  if (result.frozen) {
    throw new ApiError("PROVIDER_FROZEN", undefined, { activeDisputes: result.disputeIds });
  }
}

/** 出金失敗的反向補償 */
async function _compensateWithdraw(account, amt, role, nonce, requestId, cause) {
  try {
    if (role === "provider") {
      await redis.provider.increasePending(account, amt);
    } else {
      await redis.balance.increaseAvailable(account, amt);
    }
  } catch (compErr) {
    console.error(
      JSON.stringify({
        level: "alert",
        type: "withdraw_compensation_failed",
        requestId,
        account,
        role,
        amount: amt.toString(),
        nonce: nonce.toString(),
        cause: cause?.message,
        compensationError: compErr.message,
        hint: "使用者餘額已扣但未取得 proof；需人工退回。nonce 已耗損（安全，不可重放）",
      })
    );
  }
}

/**
 * 驗證出金請求的身份簽名
 * 結構: WithdrawRequest(address account,uint256 amount,uint256 timestamp)
 */
function _verifyIdentitySignature({ account, amount, timestamp, signature }) {
  const ts = Number(timestamp);
  const now = Math.floor(Date.now() / 1000);
  if (!Number.isFinite(ts) || Math.abs(now - ts) > config.auth.signatureWindowSeconds) {
    throw new ApiError("INVALID_SIGNATURE", "timestamp outside allowed window");
  }

  let recovered;
  try {
    recovered = ethers.verifyTypedData(
      require("../../core/eip712").domain(),
      {
        WithdrawRequest: [
          { name: "account", type: "address" },
          { name: "amount", type: "uint256" },
          { name: "timestamp", type: "uint256" },
        ],
      },
      { account, amount, timestamp: BigInt(ts) },
      signature
    );
  } catch {
    throw new ApiError("INVALID_SIGNATURE");
  }

  if (!require("../../core/eip712").addressEquals(recovered, account)) {
    throw new ApiError("INVALID_SIGNATURE", "Signature does not match account");
  }
}

function _parseAmount(v) {
  if (typeof v !== "string" || !/^[0-9]+$/.test(v)) throw new ApiError("INVALID_AMOUNT");
  const n = BigInt(v);
  if (n <= 0n) throw new ApiError("INVALID_AMOUNT");
  return n;
}

module.exports = { requestWithdraw };
