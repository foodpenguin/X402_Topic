// sdk/common/credential.js
// 付款憑證的離線驗證、用量回報的簽名與結算證據包（規格 v3 §3、§4）。
//
// 憑證 = 使用者簽名的 LockAuthorization ＋ Gateway 對同一 digest 的圈存附署。
// 供應商不需要 Gateway 在線即可驗證：簽名在本機還原，附署者是否有效直接讀鏈上的 Vault。
//
// 憑證本身是持有者憑證（bearer）：被截取者可在 maxCap 與有效期內出示。搭配會話協議（session.js）時，
// 每次呼叫另需會話金鑰的簽名，截取憑證本身不足以使用。

"use strict";

const { ethers } = require("ethers");
const t = require("./types");

const VAULT_ABI = [
  "function isValidAttestationSigner(address) view returns (bool)",
  "function isSettled(bytes32) view returns (bool)",
  "function SETTLEMENT_GRACE() view returns (uint256)",
  "function SELF_SETTLE_WINDOW() view returns (uint256)",
];

/**
 * 驗證 PaymentPayload（純函式，沒有網路存取）。
 *
 * @param {object} payment
 * @param {object} expect
 * @param {string}   expect.provider   供應商自己的地址（收款人必須是它）
 * @param {number}   expect.chainId
 * @param {string}   expect.vault      Vault 位址（EIP-712 domain）；payload 自述的 vault 必須與它相同
 * @param {string}   [expect.asset]    USDC 位址；提供時會比對
 * @param {bigint|string|number} [expect.minCap]  maxCap 不足即拒絕
 * @param {number}   [expect.now]      Unix 秒；預設現在
 * @param {string[]} [expect.attestationSigners]  已知有效的附署者；省略時不在此檢查（由 checkOnChain 讀鏈確認）
 * @returns {{ok:true, payer:string, macaroonId:string, maxCap:bigint, expiresAt:number, attester:string, authorization:object}
 *          | {ok:false, reason:string}}
 */
function verifyPaymentPayload(payment, expect) {
  const fail = (reason) => ({ ok: false, reason });
  try {
    if (!payment || payment.x402Version !== t.X402_VERSION) return fail("unsupported_version");
    const accepted = payment.accepted;
    if (!accepted || !t.isSettleScheme(accepted.scheme)) return fail("unsupported_scheme");
    if (accepted.network !== `eip155:${expect.chainId}`) return fail("unsupported_network");
    const p = payment.payload;
    if (!p || !p.authorization || !p.signature || !p.gatewayAttestation) return fail("malformed_payload");

    const auth = t.normalizeLockAuth(p.authorization);
    if (auth.chainId !== BigInt(expect.chainId)) return fail("wrong_chain");
    if (auth.provider !== ethers.getAddress(expect.provider)) return fail("wrong_recipient");

    // 外層 accepted 不得與已簽名的授權內容矛盾（防止以外層欄位誤導驗證者）
    if (ethers.getAddress(accepted.payTo) !== auth.provider) return fail("accepted_mismatch");
    // accepted.amount 是客戶端選中的條件的金額（單次價格，或 Gateway 填的圈存上限）：圈存必須涵蓋它
    const amount = BigInt(accepted.amount);
    if (amount <= 0n || amount > auth.maxCap) return fail("accepted_mismatch");
    if (expect.asset && ethers.getAddress(accepted.asset) !== ethers.getAddress(expect.asset)) return fail("unsupported_asset");
    if (accepted.extra?.vault && ethers.getAddress(accepted.extra.vault) !== ethers.getAddress(expect.vault)) return fail("wrong_vault");

    const now = expect.now ?? Math.floor(Date.now() / 1000);
    if (auth.expiresAt <= BigInt(now)) return fail("expired");
    if (expect.minCap !== undefined && auth.maxCap < BigInt(expect.minCap)) return fail("insufficient_cap");

    const digest = ethers.TypedDataEncoder.hash(t.domain(expect.chainId, expect.vault), t.LOCK_AUTHORIZATION_TYPES, auth);
    const payer = ethers.recoverAddress(digest, t.normalizeSignature(p.signature));
    if (payer !== auth.user) return fail("invalid_user_signature");
    const attester = ethers.recoverAddress(digest, t.normalizeSignature(p.gatewayAttestation));
    if (expect.attestationSigners) {
      const valid = new Set(expect.attestationSigners.map((s) => ethers.getAddress(s)));
      if (!valid.has(attester)) return fail("invalid_attestation");
    }
    return { ok: true, payer, macaroonId: auth.macaroonId, maxCap: auth.maxCap, expiresAt: Number(auth.expiresAt), attester, authorization: auth };
  } catch (e) {
    return fail(`malformed_payload: ${e.message}`);
  }
}

/**
 * 讀鏈確認：附署者在 Vault 的有效集合內，且這張憑證尚未在鏈上結算。
 * @param {import('ethers').Provider} provider
 * @returns {Promise<{ok:true}|{ok:false, reason:string}>}
 */
async function checkOnChain(provider, vaultAddress, { attester, macaroonId }) {
  const vault = new ethers.Contract(vaultAddress, VAULT_ABI, provider);
  const [valid, settled] = await Promise.all([vault.isValidAttestationSigner(attester), vault.isSettled(macaroonId)]);
  if (!valid) return { ok: false, reason: "invalid_attestation" };
  if (settled) return { ok: false, reason: "already_settled" };
  return { ok: true };
}

/** 供應商簽 UsageReport。同一張憑證只能簽一個金額：簽出不同金額是可被罰沒的雙簽（D14）。 */
async function signUsageReport(wallet, { chainId, vault }, { macaroonId, actualAmount, reportedAt }) {
  const report = { macaroonId, actualAmount: BigInt(actualAmount), reportedAt: BigInt(reportedAt) };
  const providerSignature = await wallet.signTypedData(t.domain(chainId, vault), t.USAGE_REPORT_TYPES, report);
  return {
    report: { macaroonId, actualAmount: report.actualAmount.toString(), reportedAt: report.reportedAt.toString() },
    providerSignature,
  };
}

/**
 * 由收到的 PaymentPayload 與已簽的用量回報組出結算證據包。
 * 沒有 Gateway 的結算附署時（settlementAttestation = null），要等寬限期過後才能自行送鏈（規格 v3 §3 階段二）。
 */
function buildEvidence(payment, { chainId, vault }, signedReport, settlementAttestation = null) {
  const p = payment.payload;
  return {
    version: t.EVIDENCE_VERSION,
    chainId: Number(chainId),
    vault: ethers.getAddress(vault),
    macaroonId: p.authorization.macaroonId,
    authorization: p.authorization,
    userSignature: p.signature,
    lockAttestation: p.gatewayAttestation,
    report: signedReport.report,
    providerSignature: signedReport.providerSignature,
    settlementAttestation,
  };
}

/** 證據包 → Vault.postSettlement 的一筆 SettlementItem */
function toSettlementItem(e) {
  if (!e.report || !e.providerSignature) throw new Error(`evidence for ${e.macaroonId} has no signed usage report`);
  const sig65 = (s) => ethers.Signature.from(s).serialized;
  const a = e.authorization;
  return {
    auth: {
      user: a.user,
      provider: a.provider,
      macaroonId: a.macaroonId,
      maxCap: BigInt(a.maxCap),
      chainId: BigInt(a.chainId),
      expiresAt: BigInt(a.expiresAt),
      nonce: BigInt(a.nonce),
    },
    userSig: sig65(e.userSignature),
    lockAttestation: sig65(e.lockAttestation),
    report: { macaroonId: e.report.macaroonId, actualAmount: BigInt(e.report.actualAmount), reportedAt: BigInt(e.report.reportedAt) },
    providerSig: sig65(e.providerSignature),
    settlementAttestation: e.settlementAttestation ? sig65(e.settlementAttestation) : "0x",
  };
}

module.exports = { VAULT_ABI, verifyPaymentPayload, checkOnChain, signUsageReport, buildEvidence, toSettlementItem };
