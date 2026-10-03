// src/core/credential.js
// 支付憑證（F17）— ECDSA 附署的 x402 v2 PaymentPayload
//
// 憑證 = 使用者簽名的 LockAuthorization + Gateway 附署（對同一 digest 的簽名）。
// 供應商**不需要任何 Gateway 秘密**即可本地驗證：只需知道有效附署者的公開地址
// （來自 GET /v1/x402/supported 的 signers，或直接讀鏈上 Vault.isValidAttestationSigner）。
//
// verifyPaymentPayload 是純函式，沒有網路與資料庫依賴，可原樣複製到供應商端作為參考實作
// （scripts/provider-verify.js 示範用法）。
//
// 這是持有者憑證（bearer）：被截取者可在 maxCap 與有效期內使用。以短 TTL 與上限控制損失。
// 本階段只支援 EOA 簽名（D12）。

"use strict";

const { ethers } = require("ethers");
const eip712 = require("./eip712");

const SCHEME = "batch-settlement";

/**
 * 組出 x402 v2 PaymentPayload（經 PAYMENT-SIGNATURE header 傳給供應商）
 * @param {object} p
 * @param {object} p.authorization     LockAuthorization（欄位為字串或數字）
 * @param {string} p.userSignature
 * @param {string} p.gatewayAttestation
 * @param {number} p.chainId
 * @param {string} p.vault
 * @param {string} p.usdc
 */
function buildPaymentPayload({ authorization, userSignature, gatewayAttestation, chainId, vault, usdc }) {
  const a = eip712.normalizeLockAuth(authorization);
  return {
    x402Version: 2,
    accepted: {
      scheme: SCHEME,
      network: `eip155:${chainId}`,
      asset: ethers.getAddress(usdc),
      payTo: a.provider,
      amount: a.maxCap.toString(),
      extra: { vault: ethers.getAddress(vault), commitmentModel: "capital-backed" },
    },
    payload: {
      authorization: {
        user: a.user,
        provider: a.provider,
        macaroonId: a.macaroonId,
        maxCap: a.maxCap.toString(),
        chainId: a.chainId.toString(),
        expiresAt: a.expiresAt.toString(),
        nonce: a.nonce.toString(),
      },
      signature: eip712.normalizeSignature(userSignature),
      gatewayAttestation: eip712.normalizeSignature(gatewayAttestation),
    },
  };
}

/**
 * 供應商端驗證憑證（純函式）
 *
 * @param {object} paymentPayload
 * @param {object} expect
 * @param {string}   expect.provider         供應商自己的地址（payTo 必須是它）
 * @param {number}   expect.chainId
 * @param {string}   expect.vault            Vault 地址（EIP-712 domain）
 * @param {string[]} expect.attestationSigners 有效附署者地址集合
 * @param {bigint|string|number} [expect.minCap]  本次服務預估費用上限；maxCap 不足即拒絕
 * @param {string}   [expect.asset]          USDC 地址；提供時會比對
 * @param {number}   [expect.now]            Unix 秒；預設現在
 * @returns {{ok:true, payer:string, macaroonId:string, maxCap:bigint, expiresAt:number, attester:string}
 *          | {ok:false, reason:string}}
 */
function verifyPaymentPayload(paymentPayload, expect) {
  const fail = (reason) => ({ ok: false, reason });
  try {
    if (!paymentPayload || paymentPayload.x402Version !== 2) return fail("unsupported_version");
    const accepted = paymentPayload.accepted;
    if (!accepted || accepted.scheme !== SCHEME) return fail("unsupported_scheme");
    if (accepted.network !== `eip155:${expect.chainId}`) return fail("unsupported_network");

    const p = paymentPayload.payload;
    if (!p || !p.authorization || !p.signature || !p.gatewayAttestation) return fail("malformed_payload");

    const auth = eip712.normalizeLockAuth(p.authorization);
    if (auth.chainId !== BigInt(expect.chainId)) return fail("wrong_chain");
    if (auth.provider !== ethers.getAddress(expect.provider)) return fail("wrong_recipient");

    // 外層 accepted 不得與已簽名的授權內容矛盾（防止以外層欄位誤導驗證者）
    if (ethers.getAddress(accepted.payTo) !== auth.provider) return fail("accepted_mismatch");
    if (BigInt(accepted.amount) !== auth.maxCap) return fail("accepted_mismatch");
    if (expect.asset && ethers.getAddress(accepted.asset) !== ethers.getAddress(expect.asset)) {
      return fail("unsupported_asset");
    }
    if (accepted.extra?.vault && ethers.getAddress(accepted.extra.vault) !== ethers.getAddress(expect.vault)) {
      return fail("wrong_vault");
    }

    const now = expect.now ?? Math.floor(Date.now() / 1000);
    if (auth.expiresAt <= BigInt(now)) return fail("expired");
    if (expect.minCap !== undefined && auth.maxCap < BigInt(expect.minCap)) return fail("insufficient_cap");

    const opts = { chainId: expect.chainId, vault: expect.vault };
    const payer = eip712.recoverLockAuthSigner(auth, p.signature, opts);
    if (payer !== auth.user) return fail("invalid_user_signature");

    const attester = eip712.recoverLockAuthSigner(auth, p.gatewayAttestation, opts);
    const valid = new Set((expect.attestationSigners || []).map((s) => ethers.getAddress(s)));
    if (!valid.has(attester)) return fail("invalid_attestation");

    return {
      ok: true,
      payer,
      macaroonId: auth.macaroonId,
      maxCap: auth.maxCap,
      expiresAt: Number(auth.expiresAt),
      attester,
    };
  } catch (e) {
    return fail(`malformed_payload: ${e.message}`);
  }
}

/**
 * 結算證據包 — 供應商保存後，可在 Gateway 失聯時自行送鏈（規格 v3 §3 階段二；scripts/provider-settle.js）。
 * 內容全部是當事人簽名的公開資料，不含任何秘密。
 */
function buildEvidence({ chainId, vault, ticket }) {
  return {
    version: "x402-evidence-v3",
    chainId,
    vault: ethers.getAddress(vault),
    macaroonId: ticket.macaroonIdHash,
    authorization: {
      user: ticket.userAddress,
      provider: ticket.providerAddress,
      macaroonId: ticket.macaroonIdHash,
      maxCap: ticket.maxCapAmount.toString(),
      chainId: String(ticket.chainId),
      expiresAt: String(Math.floor(new Date(ticket.expiresAt).getTime() / 1000)),
      nonce: (ticket.lockNonce ?? 0n).toString(),
    },
    userSignature: ticket.userLockSignature,
    lockAttestation: ticket.gatewayAttestation,
    report:
      ticket.reportedAt !== null && ticket.reportedAt !== undefined && ticket.actualAmount !== null
        ? {
            macaroonId: ticket.macaroonIdHash,
            actualAmount: ticket.actualAmount.toString(),
            reportedAt: ticket.reportedAt.toString(),
          }
        : null,
    providerSignature: ticket.usageReportSignature || null,
    settlementAttestation: ticket.settlementAttestation || null,
  };
}

module.exports = { SCHEME, buildPaymentPayload, verifyPaymentPayload, buildEvidence };
