// sdk/common/session.js
// 點對點會話協議（規格 v3 §15）。全部在鏈下、只在使用者與供應商之間進行；合約與 Gateway 都不驗證這些簽名。
//
//   SessionKey  使用者（付款人）簽一次：授權一把臨時金鑰代表這張憑證發出請求。
//   Voucher     每次呼叫由會話金鑰簽：序號遞增、累計金額恰好增加這次的價格、綁定這次請求的內容。
//   Receipt     供應商回簽：確認到這個序號為止的累計金額，並綁定回應的內容。
//
// 解決的問題：
//   - 憑證不再是單純的持有者憑證：截取 PaymentPayload 的人沒有會話金鑰，無法發出請求。
//   - 供應商回報的金額有使用者（經會話金鑰）簽過的累計金額為憑；使用者有供應商簽過的票根為憑。
//   - 主錢包只在開始時簽兩次（圈存授權、會話金鑰），之後的每次呼叫不需要動用主金鑰。
// 不解決的問題（殘餘風險）：
//   - 鏈上結算不驗證這些簽名。供應商仍可回報高於最後一張 Voucher 的金額（上限是 maxCap）；
//     這時 Voucher 與 Receipt 是使用者在爭議中可出示的證據，不是鏈上的強制約束。
//   - 公平交換無法完全保證：供應商收到第 N 張 Voucher 後可以不提供服務。損失上限是一次呼叫的價格。

"use strict";

const { ethers } = require("ethers");
const t = require("./types");

const _bytes = (b) => (b === undefined || b === null ? new Uint8Array(0) : typeof b === "string" ? ethers.toUtf8Bytes(b) : new Uint8Array(b));

/** 請求的摘要：方法、路徑（含查詢字串）與線上傳送的內容（已加密時為密文） */
function requestHash(method, path, body) {
  return ethers.keccak256(ethers.concat([ethers.toUtf8Bytes(`${String(method).toUpperCase()}\n${path}\n`), _bytes(body)]));
}

/** 回應的摘要：狀態碼與線上傳送的內容 */
function responseHash(status, body) {
  return ethers.keccak256(ethers.concat([ethers.toUtf8Bytes(`${Number(status)}\n`), _bytes(body)]));
}

// ── SessionKey ──────────────────────────────

async function signSessionKey(userWallet, ctx, { macaroonId, sessionKey, expiresAt }) {
  const grant = { macaroonId, sessionKey: ethers.getAddress(sessionKey), expiresAt: BigInt(expiresAt) };
  const signature = await userWallet.signTypedData(t.domain(ctx.chainId, ctx.vault), t.SESSION_KEY_TYPES, grant);
  return { grant: { macaroonId, sessionKey: grant.sessionKey, expiresAt: grant.expiresAt.toString() }, signature };
}

/**
 * 驗證使用者對會話金鑰的授權。簽名者必須等於「這張憑證 LockAuthorization 的簽名者」（規格 v3 §15；支出委託：
 * 委派金鑰簽的憑證，會話授權也要由同一把委派金鑰簽，不能由擁有者以外的任何人替擁有者本人簽的憑證綁定會話）。
 * @param {{grant:object, signature:string}} envelope
 * @param {{signer?:string, payer?:string, macaroonId:string, now?:number}} expect
 *        signer：憑證的簽名者（verifyPaymentPayload 回傳的 signer）。省略時退回 payer（擁有者本人簽的憑證，兩者相同），
 *        兩者都沒有時拒絕；不會因為缺少而放行
 * @returns {{ok:true, sessionKey:string, expiresAt:number, signer:string}|{ok:false, reason:string}}
 */
function verifySessionKey(ctx, envelope, expect) {
  const fail = (reason) => ({ ok: false, reason });
  try {
    const g = envelope?.grant;
    if (!g || !envelope.signature || !t.isBytes32(g.macaroonId) || !ethers.isAddress(g.sessionKey)) return fail("malformed_session");
    if (g.macaroonId.toLowerCase() !== expect.macaroonId.toLowerCase()) return fail("session_wrong_credential");
    const grant = { macaroonId: g.macaroonId, sessionKey: ethers.getAddress(g.sessionKey), expiresAt: BigInt(g.expiresAt) };
    const want = expect.signer ?? expect.payer;
    if (!want) return fail("signer_required");
    const signer = ethers.verifyTypedData(t.domain(ctx.chainId, ctx.vault), t.SESSION_KEY_TYPES, grant, t.normalizeSignature(envelope.signature));
    if (signer !== ethers.getAddress(want)) return fail("session_not_signed_by_payer");
    const now = expect.now ?? Math.floor(Date.now() / 1000);
    if (grant.expiresAt <= BigInt(now)) return fail("session_expired");
    return { ok: true, sessionKey: grant.sessionKey, expiresAt: Number(grant.expiresAt), signer };
  } catch (e) {
    return fail(`malformed_session: ${e.message}`);
  }
}

// ── Voucher ─────────────────────────────────

async function signVoucher(sessionWallet, ctx, { macaroonId, seq, cumulativeAmount, requestHash: rh }) {
  const voucher = { macaroonId, seq: BigInt(seq), cumulativeAmount: BigInt(cumulativeAmount), requestHash: rh };
  const signature = await sessionWallet.signTypedData(t.domain(ctx.chainId, ctx.vault), t.VOUCHER_TYPES, voucher);
  return { voucher: { macaroonId, seq: voucher.seq.toString(), cumulativeAmount: voucher.cumulativeAmount.toString(), requestHash: rh }, signature };
}

/**
 * 供應商檢查一張 Voucher 是否可以接受。
 * @param {{voucher:object, signature:string}} envelope
 * @param {object} expect
 * @param {string} expect.macaroonId
 * @param {string} expect.sessionKey     已由付款人授權的會話金鑰
 * @param {bigint} expect.lastSeq        已接受的最後一個序號（還沒有時為 0）
 * @param {bigint} expect.lastCumulative 已接受的累計金額
 * @param {bigint} expect.price          這次呼叫的價格
 * @param {bigint} expect.maxCap         憑證的圈存上限
 * @param {string} expect.requestHash    供應商自己由收到的請求算出的摘要
 * @returns {{ok:true, seq:bigint, cumulativeAmount:bigint}|{ok:false, reason:string}}
 */
function verifyVoucher(ctx, envelope, expect) {
  const fail = (reason) => ({ ok: false, reason });
  try {
    const v = envelope?.voucher;
    if (!v || !envelope.signature || !t.isBytes32(v.macaroonId) || !t.isBytes32(v.requestHash)) return fail("malformed_voucher");
    if (v.macaroonId.toLowerCase() !== expect.macaroonId.toLowerCase()) return fail("voucher_wrong_credential");
    const voucher = { macaroonId: v.macaroonId, seq: BigInt(v.seq), cumulativeAmount: BigInt(v.cumulativeAmount), requestHash: v.requestHash };
    const signer = ethers.verifyTypedData(t.domain(ctx.chainId, ctx.vault), t.VOUCHER_TYPES, voucher, t.normalizeSignature(envelope.signature));
    if (signer !== ethers.getAddress(expect.sessionKey)) return fail("voucher_not_signed_by_session_key");
    // 序號必須恰好是下一個：重放（序號已用過）與亂序（跳號）都拒絕
    if (voucher.seq !== expect.lastSeq + 1n) return fail(voucher.seq <= expect.lastSeq ? "voucher_replayed" : "voucher_out_of_order");
    if (voucher.requestHash.toLowerCase() !== expect.requestHash.toLowerCase()) return fail("voucher_request_mismatch");
    // 累計金額必須恰好增加這次呼叫的價格。多簽也不接受：402 的價格沒有簽名，轉送者可以把它改高，
    // 使用者依改過的價格簽了較高的 Voucher 時，供應商拒絕而不是照收
    if (voucher.cumulativeAmount !== expect.lastCumulative + expect.price) return fail("voucher_amount_mismatch");
    if (voucher.cumulativeAmount > expect.maxCap) return fail("voucher_exceeds_cap");
    return { ok: true, seq: voucher.seq, cumulativeAmount: voucher.cumulativeAmount };
  } catch (e) {
    return fail(`malformed_voucher: ${e.message}`);
  }
}

// ── Receipt ─────────────────────────────────

async function signReceipt(providerWallet, ctx, { macaroonId, seq, cumulativeAmount, responseHash: rh }) {
  const receipt = { macaroonId, seq: BigInt(seq), cumulativeAmount: BigInt(cumulativeAmount), responseHash: rh };
  const signature = await providerWallet.signTypedData(t.domain(ctx.chainId, ctx.vault), t.RECEIPT_TYPES, receipt);
  return { receipt: { macaroonId, seq: receipt.seq.toString(), cumulativeAmount: receipt.cumulativeAmount.toString(), responseHash: rh }, signature };
}

/**
 * 使用者檢查票根：供應商的簽名、序號與累計金額和自己送出的 Voucher 相同、回應內容未被改動。
 * @returns {{ok:true}|{ok:false, reason:string}}
 */
function verifyReceipt(ctx, envelope, expect) {
  const fail = (reason) => ({ ok: false, reason });
  try {
    const r = envelope?.receipt;
    if (!r || !envelope.signature || !t.isBytes32(r.macaroonId) || !t.isBytes32(r.responseHash)) return fail("malformed_receipt");
    const receipt = { macaroonId: r.macaroonId, seq: BigInt(r.seq), cumulativeAmount: BigInt(r.cumulativeAmount), responseHash: r.responseHash };
    const signer = ethers.verifyTypedData(t.domain(ctx.chainId, ctx.vault), t.RECEIPT_TYPES, receipt, t.normalizeSignature(envelope.signature));
    if (signer !== ethers.getAddress(expect.provider)) return fail("receipt_not_signed_by_provider");
    if (receipt.macaroonId.toLowerCase() !== expect.macaroonId.toLowerCase()) return fail("receipt_wrong_credential");
    if (receipt.seq !== BigInt(expect.seq) || receipt.cumulativeAmount !== BigInt(expect.cumulativeAmount)) return fail("receipt_mismatch");
    if (receipt.responseHash.toLowerCase() !== expect.responseHash.toLowerCase()) return fail("receipt_response_mismatch");
    return { ok: true };
  } catch (e) {
    return fail(`malformed_receipt: ${e.message}`);
  }
}

module.exports = { requestHash, responseHash, signSessionKey, verifySessionKey, signVoucher, verifyVoucher, signReceipt, verifyReceipt };
