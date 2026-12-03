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
const mandateRules = require("./mandate");

const VAULT_ABI = [
  "function isValidAttestationSigner(address) view returns (bool)",
  "function isSettled(bytes32) view returns (bool)",
  "function SETTLEMENT_GRACE() view returns (uint256)",
  "function SELF_SETTLE_WINDOW() view returns (uint256)",
  // 支出委託（AGENT_MANDATE_PLAN_2026-12 第 4 節）：委派簽名的憑證要讀這些
  "function MAX_MACAROON_TTL() view returns (uint256)",
  "function REVOKE_GRACE() view returns (uint256)",
  "function getDelegateMandate(address delegate) view returns (bytes32)",
  "function getMandate(bytes32 mandateHash) view returns (tuple(address owner, uint64 validAfter, uint64 expiresAt, uint96 maxPerLock, uint96 totalCap))",
  "function getMandateSpent(bytes32 mandateHash) view returns (uint256)",
  "function getMandateRevokedAt(bytes32 mandateHash) view returns (uint64)",
];

// ExitManager.getExit(account) 的最小片段（foundry/src/interface/IExitManager.sol：ExitRequest 與 ExitStatus）
const EXIT_MANAGER_ABI = [
  "function getExit(address account) view returns (tuple(uint256 exitId, uint256 amount, uint256 claimable, uint256 requestedAt, uint256 claimableAt, uint8 status))",
];
const EXIT_STATUS_ACTIVE = 1; // ExitStatus: NONE 0、ACTIVE 1、FINALIZED 2、CANCELLED 3

// Vault.MAX_MACAROON_TTL：Gateway 簽發的憑證，期限不會超過簽發時間 + 這個值（秒）
const MAX_MACAROON_TTL = 3600;
// 離線檢查憑證期限時容許的時鐘誤差（秒）；與 common/agentPolicy.js 的 checkIssuedAt 預設相同
const DEFAULT_CLOCK_SKEW = 300;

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
 * @param {number|null} [expect.maxTtlSeconds]  給定時，憑證的 expiresAt 不得晚於 now + maxTtlSeconds + clockSkewSeconds，否則 `ttl_too_long`。
 *        誠實的 Gateway 簽發的期限不超過 Vault.MAX_MACAROON_TTL（3600 秒）；更長的期限會讓憑證的結算期限晚於 Exit 的 claimableAt，
 *        使 Exit 挑戰保護不到它（規格 v3 §3）。省略時不檢查（代理端採用憑證的路徑不受影響）；供應商中介層預設啟用
 * @param {number} [expect.clockSkewSeconds=300]  上一項的時鐘誤差容許
 * @param {string[]} [expect.attestationSigners]  已知有效的附署者；省略時不在此檢查（由 checkOnChain 讀鏈確認）
 * @param {"reject"|"allow"} [expect.delegation="reject"]  簽名者不是 auth.user 時怎麼處理（支出委託，AGENT_MANDATE_PLAN §5.4）。
 *        "reject"（預設）：一律判為 invalid_user_signature，行為與沒有委託功能時相同。
 *        "allow"：接受，回傳 delegated: true 與還原出的 signer。這裡只做離線的簽名還原，**不證明 signer 是已登記的委派金鑰**
 *        （隨便一把金鑰簽的憑證也會還原出某個地址）；必須再用 checkOnChain 讀 Vault 的委託（或問 Gateway 的 /x402/verify）確認
 * @returns {{ok:true, payer:string, signer:string, delegated:boolean, macaroonId:string, maxCap:bigint, expiresAt:number, attester:string, authorization:object}
 *          | {ok:false, reason:string}}
 *          payer 永遠是 auth.user（擁有者、被扣款的帳戶）；signer 是還原出的簽名者（擁有者本人簽時與 payer 相同）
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
    if (expect.maxTtlSeconds !== undefined && expect.maxTtlSeconds !== null) {
      const skew = expect.clockSkewSeconds ?? DEFAULT_CLOCK_SKEW;
      if (auth.expiresAt > BigInt(now) + BigInt(expect.maxTtlSeconds) + BigInt(skew)) return fail("ttl_too_long");
    }
    if (expect.minCap !== undefined && auth.maxCap < BigInt(expect.minCap)) return fail("insufficient_cap");

    const digest = ethers.TypedDataEncoder.hash(t.domain(expect.chainId, expect.vault), t.LOCK_AUTHORIZATION_TYPES, auth);
    const signer = ethers.recoverAddress(digest, t.normalizeSignature(p.signature));
    const delegated = signer !== auth.user;
    if (delegated && expect.delegation !== "allow") return fail("invalid_user_signature");
    const attester = ethers.recoverAddress(digest, t.normalizeSignature(p.gatewayAttestation));
    if (expect.attestationSigners) {
      const valid = new Set(expect.attestationSigners.map((s) => ethers.getAddress(s)));
      if (!valid.has(attester)) return fail("invalid_attestation");
    }
    return { ok: true, payer: auth.user, signer, delegated, macaroonId: auth.macaroonId, maxCap: auth.maxCap, expiresAt: Number(auth.expiresAt), attester, authorization: auth };
  } catch (e) {
    return fail(`malformed_payload: ${e.message}`);
  }
}

/**
 * 讀鏈確認：附署者在 Vault 的有效集合內，且這張憑證尚未在鏈上結算。
 * 委派簽名的憑證（delegated）另外讀 Vault 的委託，依合約相同的規則歸類（見 mandate.js 的 classifyDelegated）：
 * 簽名者必須是已登記的委派金鑰，而且靜態檢查（擁有者 11、單張上限 12、期限 16）、撤銷界線（14）、剩餘額度（15）都通過。
 * 區塊時間早於 validAfter（13）是暫時性的，驗證時視為可接受（結算時才會成立），以 mandate.notYetValid 標示。
 *
 * **這只是輔助判斷，不是保證**：額度在驗證之後可能被其他憑證用掉，委託也可能在驗證之後才被撤銷。
 * 真正的保證是 Gateway 的附署（Gateway 簽發前檢查委託、額度占用與撤銷）；結算失敗時損失依 D22 由供應商承擔（規格 v3 §5）。
 *
 * @param {import('ethers').Provider} provider
 * @param {string} vaultAddress
 * @param {object} c
 * @param {string} c.attester
 * @param {string} c.macaroonId
 * @param {boolean} [c.delegated]        verifyPaymentPayload 的結果；為 true 時必須同時給 signer 與 authorization
 * @param {string}  [c.signer]
 * @param {object}  [c.authorization]    正規化後的 LockAuthorization（verifyPaymentPayload 的 authorization）
 * @param {bigint|string|number} [c.amount=1]  驗證時要求的剩餘額度下限（預設 1：剩餘額度大於 0）
 * @returns {Promise<{ok:true, mandate?:{hash:string, owner:string, remaining:bigint, revokedAt:bigint, notYetValid:boolean}}|{ok:false, reason:string}>}
 */
async function checkOnChain(provider, vaultAddress, { attester, macaroonId, delegated = false, signer, authorization, amount = 1n }) {
  // 呼叫端的錯誤（委派的憑證缺少簽名者或授權內容）先於讀鏈檢查：缺資料時不能當成通過
  if (delegated && (!signer || !authorization)) throw new Error("checkOnChain: a delegated credential needs signer and authorization");
  const vault = new ethers.Contract(vaultAddress, VAULT_ABI, provider);
  const [valid, settled] = await Promise.all([vault.isValidAttestationSigner(attester), vault.isSettled(macaroonId)]);
  if (!valid) return { ok: false, reason: "invalid_attestation" };
  if (settled) return { ok: false, reason: "already_settled" };
  if (!delegated) return { ok: true };
  return checkDelegation(vault, provider, { signer, authorization, amount });
}

/**
 * 付款帳戶（auth.user）在 ExitManager 上是否有進行中的 Exit（status == ACTIVE）。
 * 誠實的 Gateway 不會對有進行中 Exit 的帳戶簽發憑證（assertNoActiveExit）；供應商不需要信任這一點時，可以自己讀鏈確認。
 * 只擋「現在有進行中的 Exit」：之後才發起的 Exit 由挑戰機制處理（憑證必須在 Exit 的 claimableAt 之前結算或被挑戰）。
 * 讀不到鏈時拋錯，不當成通過。
 *
 * @param {import('ethers').Provider} provider
 * @param {string} exitManagerAddress
 * @param {string} account  auth.user（payer）
 * @returns {Promise<{ok:true}|{ok:false, reason:"payer_exit_active"}>}
 */
async function checkExit(provider, exitManagerAddress, account) {
  const em = new ethers.Contract(exitManagerAddress, EXIT_MANAGER_ABI, provider);
  const exit = await em.getExit(account);
  if (Number(exit.status) === EXIT_STATUS_ACTIVE) return { ok: false, reason: "payer_exit_active" };
  return { ok: true };
}

/** 委派簽名者的委託是否可用（checkOnChain 的後半；也可單獨使用）。讀不到鏈時拋錯，不當成通過 */
async function checkDelegation(vault, provider, { signer, authorization, amount = 1n }) {
  const h = await vault.getDelegateMandate(signer);
  if (h === ethers.ZeroHash) return { ok: false, reason: "invalid_user_signature" }; // 沒有登記過的委派金鑰：與沒有委託功能時相同
  const [m, spent, revokedAt, ttl, grace, head] = await Promise.all([
    vault.getMandate(h),
    vault.getMandateSpent(h),
    vault.getMandateRevokedAt(h),
    vault.MAX_MACAROON_TTL(),
    vault.REVOKE_GRACE(),
    provider.getBlock("latest"),
  ]);
  const mandate = { owner: m.owner, validAfter: m.validAfter, expiresAt: m.expiresAt, maxPerLock: m.maxPerLock, totalCap: m.totalCap };
  const { reason } = mandateRules.classifyDelegated({
    auth: authorization,
    amount,
    mandate,
    spent,
    revokedAt,
    blockTimestamp: BigInt(head.timestamp),
    maxMacaroonTtl: ttl,
    revokeGrace: grace,
  });
  // 13：時間還沒到，之後會成立；0：沒有問題。其餘（5、11、12、14、15、16）都拒絕
  if (reason !== 0 && reason !== mandateRules.MANDATE_NOT_YET_VALID) {
    return { ok: false, reason: reason === mandateRules.R_INVALID_USER_SIG ? "invalid_user_signature" : mandateRules.MANDATE_REASON_NAMES[reason].toLowerCase() };
  }
  const remaining = BigInt(mandate.totalCap) - BigInt(spent);
  return {
    ok: true,
    mandate: { hash: h, owner: ethers.getAddress(mandate.owner), remaining, revokedAt: BigInt(revokedAt), notYetValid: reason === mandateRules.MANDATE_NOT_YET_VALID },
  };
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

module.exports = { VAULT_ABI, EXIT_MANAGER_ABI, MAX_MACAROON_TTL, DEFAULT_CLOCK_SKEW, verifyPaymentPayload, checkOnChain, checkExit, checkDelegation, signUsageReport, buildEvidence, toSettlementItem };
