// src/api/services/withdrawService.js
// 出金 proof 簽發（規格 v3 §4、§7；TASK-BE-05／BE-13）
//
// 流程（全部在單一 PG 交易內，提交成功才回傳 proof）：
//   驗證 WithdrawRequest 簽名（一次性：digest 唯一）→ 鎖定帳戶列 → 檢查可動用額與帳戶狀態 →
//   配發 nonce → 簽 WithdrawProof → 寫入 Withdrawal 與帳本分錄（AVAILABLE → WITHDRAW_PENDING）。
//
// 帳本先扣款再交出 proof：proof 逾期未用時，由 reclaimCron 在**鏈上確認 nonce 未使用**後才回收。
// 鏈上狀態未知（RPC 錯誤）時一律停止，不簽、不回收（CR-WD-01）。

"use strict";

const { ethers } = require("ethers");
const { config } = require("../../core/config");
const { ApiError } = require("../../core/errors");
const clock = require("../../core/clock");
const { getPrisma, audit } = require("../../core/db");
const ledger = require("../../core/ledger");
const eip712 = require("../../core/eip712");
const signer = require("../../signer");
const chain = require("../../chain");
const guards = require("./guards");
const { rateLimiter } = require("../../redis");
const gaslessService = require("../../gasless/service");

const TX_OPTS = { timeout: 15000, maxWait: 5000 };

function _proofResponse(w, replay, relayRow) {
  return {
    withdrawalId: w.id,
    account: w.account,
    role: w.role,
    amount: w.amount.toString(),
    token: ethers.getAddress(config.chain.contracts.usdc),
    nonce: w.nonce,
    deadline: Math.floor(w.deadline.getTime() / 1000),
    signature: w.signature,
    vault: ethers.getAddress(config.chain.contracts.vault),
    chainId: config.chain.chainId,
    // 使用者呼叫的 Vault 函式；兩者驗證同一種 WithdrawProof
    method: w.role === "provider" ? "providerWithdraw" : "userWithdraw",
    replay,
    // 代送（規格 v3 §13）：Gateway 以 *WithdrawFor 替帳戶送出這張 proof；null 表示未要求代送。
    // 代送失敗或逾時不影響 proof 本身：帳戶仍可在期限內自行執行。進度見 GET /gasless/requests/{requestId}
    relay: gaslessService.relayView(relayRow),
  };
}

/**
 * @param {object} p
 * @param {'user'|'provider'} p.role
 * @param {string} p.account
 * @param {string} p.amount       USDC 最小單位字串
 * @param {string|number} p.timestamp  WithdrawRequest.timestamp（Unix 秒）
 * @param {string} p.signature    帳戶持有人對 WithdrawRequest 的簽名
 * @param {boolean} [p.relay]     由 Gateway 免費代送（需部署啟用；每帳戶每日有次數上限）
 */
async function requestWithdraw({ role, account, amount, timestamp, signature, requestId, relay = false }) {
  if (role !== "user" && role !== "provider") throw new ApiError("BAD_REQUEST", "role must be user or provider");
  if (typeof relay !== "boolean") throw new ApiError("BAD_REQUEST", "relay must be a boolean");
  if (relay && !config.gasless.withdraw) throw new ApiError("FEATURE_DISABLED", "Relayed withdrawals are not enabled on this deployment");
  if (typeof account !== "string" || !ethers.isAddress(account)) throw new ApiError("INVALID_ADDRESS");
  const addr = ethers.getAddress(account);
  if (typeof amount !== "string" || !/^[0-9]+$/.test(amount)) throw new ApiError("INVALID_AMOUNT");
  const amt = BigInt(amount);
  if (amt <= 0n || amt > 9223372036854775807n) throw new ApiError("INVALID_AMOUNT");
  if (amt < config.withdraw.minAmount) throw new ApiError("BELOW_MIN_WITHDRAW");

  const ts = Number(timestamp);
  const nowSec = clock.nowSec();
  if (!Number.isInteger(ts) || Math.abs(nowSec - ts) > config.auth.signatureWindowSeconds) {
    throw new ApiError("INVALID_SIGNATURE", "Request timestamp is outside the accepted window");
  }
  // 代送時這份簽名就是帳戶在鏈上的同意：Vault 拒絕晚於區塊時間 RELAY_CONSENT_MAX_SKEW 以上的時間戳（FIX_PLAN C-7）。
  // 區塊時間可能落後伺服器時鐘，再留安全邊際；否則 proof 簽出後代送必定 revert（審查 R-5）
  const maxFuture = config.gasless.relayConsentMaxSkewSeconds - config.gasless.relayConsentSafetySeconds;
  if (relay && ts > nowSec + maxFuture) {
    throw new ApiError("AUTHORIZATION_WINDOW", `Request timestamp is too far in the future to be relayed: at most ${maxFuture}s ahead of server time`, {
      maxFutureSeconds: maxFuture,
      serverTime: nowSec,
    });
  }

  const req = { account: addr, amount: amt, timestamp: BigInt(ts) };
  let recovered;
  try {
    recovered = eip712.recoverWithdrawRequestSigner(req, signature);
  } catch {
    throw new ApiError("INVALID_SIGNATURE");
  }
  if (recovered !== addr) throw new ApiError("INVALID_SIGNATURE");
  await rateLimiter.assertVerified(`${role}_withdraw`, recovered); // 以簽名者本人限流（BP-5）
  const digest = eip712.withdrawRequestDigest(req);
  // 代送出金時 Vault 會驗證這份簽名（帳戶本人的同意）；保存為鏈上可驗證的標準形式
  const consent = { timestamp: ts, signature: eip712.normalizeSignature(signature) };

  const prisma = getPrisma();

  // 同一份簽名請求的重試：回傳同一張仍有效的 proof；其餘情況拒絕（不會簽出第二張）
  const existing = await prisma.withdrawal.findUnique({ where: { requestDigest: digest } });
  if (existing) {
    if (existing.status === "PENDING" && existing.deadline.getTime() > clock.nowMs()) {
      // 重試時才要求代送：為同一張 proof 補建代送請求（次數上限在帳戶列鎖下檢查）
      const relayRow = relay
        ? await prisma.$transaction(async (tx) => {
            await ledger.lockAccount(tx, addr);
            return gaslessService.enqueueWithdraw(tx, existing, consent, requestId);
          }, TX_OPTS)
        : await prisma.relayRequest.findUnique({ where: { withdrawalId: existing.id } });
      return _proofResponse(existing, true, relayRow);
    }
    throw new ApiError("REPLAYED_REQUEST");
  }

  // 鏈上可動用額：proof 金額不得超過鏈上此刻可提領的數字。未知即停止。
  const onChainAvailable = await chain.getAvailableBalance(addr);
  if (onChainAvailable === null) throw new ApiError("CHAIN_UNAVAILABLE");

  const out = await prisma
    .$transaction(async (tx) => {
      const acct = await ledger.lockAccount(tx, addr);
      await guards.assertAccountOperable(tx, addr, acct);
      await guards.assertNoActiveExit(tx, addr);

      if (ledger.spendable(acct) < amt) throw new ApiError("INSUFFICIENT_BALANCE");
      // 鏈下帳本認為可動用、但鏈上尚未入帳（例如供應商收入尚未上鏈）→ 請稍後再試
      // 鏈上可動用額扣除全部鏈下保留（圈存、已消費未上鏈、已簽未用的出金）後仍須足夠：
      // 鏈上餘額若因尚未鏡像的事件而低於帳本，不會簽出動用到圈存擔保的 proof
      const committed = BigInt(acct.locked) + BigInt(acct.spentUnposted) + BigInt(acct.withdrawPending);
      if (BigInt(onChainAvailable) - committed < amt) throw new ApiError("EXCEEDS_ONCHAIN_BALANCE");

      // nonce：PG 帳戶列鎖下遞增，與扣款同一交易提交
      const nonce = Number(acct.withdrawNonce) + 1;
      const used = await chain.isNonceUsed(addr, nonce);
      if (used === null) throw new ApiError("CHAIN_UNAVAILABLE");
      if (used) {
        // 鏈上已使用此 nonce 但鏈下沒有紀錄：不同部署或資料遺失。停止並交由人工處理。
        throw new ApiError("NONCE_USED", "On-chain nonce is ahead of the ledger; manual review required");
      }

      const deadline = nowSec + config.withdraw.proofTtlSeconds;
      const proof = await signer.signWithdrawProof({ account: addr, amount: amt, deadline, nonce });

      await tx.$executeRawUnsafe(`UPDATE "Account" SET "withdrawNonce" = $2 WHERE "address" = $1`, addr, nonce);
      const w = await tx.withdrawal.create({
        data: {
          chainId: config.chain.chainId,
          account: addr,
          role,
          amount: amt,
          nonce,
          deadline: new Date(deadline * 1000),
          signature: proof.signature,
          requestDigest: digest,
          status: "PENDING",
        },
      });

      await ledger.applyOp(tx, {
        opKey: `withdraw:${w.id}`,
        kind: "withdraw",
        refType: "Withdrawal",
        refId: w.id,
        entries: [
          { address: addr, bucket: ledger.BUCKET.AVAILABLE, delta: -amt },
          { address: addr, bucket: ledger.BUCKET.WITHDRAW_PENDING, delta: amt },
        ],
      });

      await audit(tx, {
        action: "WITHDRAW_PROOF_ISSUED",
        actorAddress: addr,
        actorRole: role,
        targetId: w.id,
        targetType: "Withdrawal",
        details: { amount: amt, nonce, deadline, signer: proof.signer, alert: proof.alert },
        requestId,
      });

      // 代送請求與 proof 在同一個交易內建立：超過每日次數時整筆回滾，不會留下沒人送的 proof
      const relayRow = relay ? await gaslessService.enqueueWithdraw(tx, w, consent, requestId) : null;
      return { w, relayRow };
    }, TX_OPTS)
    .catch((e) => guards.rethrowUnique(e, "REPLAYED_REQUEST"));

  return _proofResponse(out.w, false, out.relayRow);
}

module.exports = { requestWithdraw };
