// src/signer/index.js
// 簽名服務 — 設計文件 §13.5
//
// ⚠️ 這是整個系統攻擊面最集中的模組。三把金鑰的爆炸半徑各不相同:
//
//   withdrawSigner     → 洩漏 = 整個 Vault 可被榨乾（受 dailyLimit + pause 緩衝）
//   attestationSigner  → 洩漏 = 可偽造爭議/挑戰證據（損害上界 = 單 Macaroon cap × 數量）
//   settlementPoster   → 洩漏 = 無法偽造金額（鏈上不變式擋），最多 DoS 入帳
//
// 因此三把金鑰**必須分開**（config.validate 於生產環境強制檢查）。
//
// 部署形態:
//   測試網  — 作為模組被 API/Worker 直接載入，金鑰來自環境變數
//   主網    — 應獨立部署為最小化進程，金鑰置於 KMS/HSM，僅暴露內部 RPC
//   本模組刻意不 export 私鑰或 Wallet 物件，只 export 簽名結果，
//   使「抽離為獨立進程」時介面不需改變。

"use strict";

const { ethers } = require("ethers");
const { config } = require("../core/config");
const eip712 = require("../core/eip712");
const { getPrisma, audit } = require("../core/db");

// ── 內部狀態（不對外暴露）────────────────────
let _withdrawWallet = null;
let _attestationWallet = null;
let _settlementWallet = null;

// 滑動窗告警用的出金簽名累計
const _withdrawWindow = [];

function _wallet(key, name) {
  if (!key) throw new Error(`簽名服務未設定金鑰: ${name}`);
  return new ethers.Wallet(key);
}

function init() {
  if (config.signer.withdrawKey) _withdrawWallet = _wallet(config.signer.withdrawKey, "WITHDRAW_SIGNER_KEY");
  if (config.signer.attestationKey) _attestationWallet = _wallet(config.signer.attestationKey, "ATTESTATION_SIGNER_KEY");
  if (config.signer.settlementKey) _settlementWallet = _wallet(config.signer.settlementKey, "SETTLEMENT_POSTER_KEY");
}

function getAddresses() {
  return {
    withdrawSigner: _withdrawWallet?.address || null,
    attestationSigner: _attestationWallet?.address || null,
    settlementPoster: _settlementWallet?.address || null,
  };
}

// ── 出金簽名告警（§13.5 約束 3）──────────────

/**
 * 檢查出金簽名是否觸發告警閾值
 * @returns {{singleExceeded:boolean, windowExceeded:boolean, windowTotal:bigint}}
 */
function _checkWithdrawAlert(amount) {
  const now = Date.now();
  const windowMs = config.withdraw.alertWindowSeconds * 1000;

  // 清除滑動窗外的紀錄
  while (_withdrawWindow.length > 0 && now - _withdrawWindow[0].at > windowMs) {
    _withdrawWindow.shift();
  }
  _withdrawWindow.push({ at: now, amount });

  let windowTotal = 0n;
  for (const r of _withdrawWindow) windowTotal += r.amount;

  return {
    singleExceeded: amount >= config.withdraw.alertSingleAmount,
    windowExceeded: windowTotal >= config.withdraw.alertWindowAmount,
    windowTotal,
  };
}

// ── 簽名 API ────────────────────────────────

/**
 * 簽發 WithdrawProof（Vault 出金）
 *
 * ⚠️ 呼叫端責任: 必須已完成餘額檢查、nonce 取得、分散式鎖。
 *    本模組只負責簽名與稽核，不做業務判斷 —— 職責單一才能獨立部署。
 *
 * @returns {Promise<{signature:string, signer:string, alert:object}>}
 */
async function signWithdrawProof({ account, amount, deadline, nonce, requestId, actorRole }) {
  if (!_withdrawWallet) throw new Error("withdrawSigner 未初始化");

  const amt = BigInt(amount);
  const alert = _checkWithdrawAlert(amt);

  const signature = await _withdrawWallet.signTypedData(
    eip712.vaultDomain(),
    eip712.WITHDRAW_TYPES,
    {
      account: ethers.getAddress(account),
      amount: amt,
      token: ethers.getAddress(config.chain.contracts.usdc),
      deadline: BigInt(deadline),
      nonce: BigInt(nonce),
    }
  );

  // §13.5 約束 3: 每次出金簽名必寫 AuditLog
  await audit(getPrisma(), {
    action: actorRole === "provider" ? "PROVIDER_WITHDRAW_SIGNED" : "USER_WITHDRAW_SIGNED",
    actorAddress: account,
    actorRole: actorRole || "user",
    targetId: `${account}:${nonce}`,
    targetType: "WithdrawProof",
    details: {
      amount: amt.toString(),
      deadline,
      nonce,
      signer: _withdrawWallet.address,
      alertSingle: alert.singleExceeded,
      alertWindow: alert.windowExceeded,
      windowTotal: alert.windowTotal.toString(),
    },
    requestId,
  });

  if (alert.singleExceeded || alert.windowExceeded) {
    // 告警輸出至 stderr，供監控系統擷取（§13.6 紅線）
    console.error(
      JSON.stringify({
        level: "alert",
        type: "withdraw_threshold_exceeded",
        account,
        amount: amt.toString(),
        singleExceeded: alert.singleExceeded,
        windowExceeded: alert.windowExceeded,
        windowTotal: alert.windowTotal.toString(),
        hint: "超過閾值時應人工複核；必要時執行 Vault.pause() 止血",
      })
    );
  }

  return { signature, signer: _withdrawWallet.address, alert };
}

/**
 * 簽發 LockAuthorization 附署（Gateway attestation）
 *
 * 這份附署是使用者日後開啟爭議與 Gateway 挑戰 exit 的憑據，
 * **必須在簽發當下產生並持久化**，事後無從補救。
 */
async function signLockAttestation(auth, { requestId } = {}) {
  if (!_attestationWallet) throw new Error("attestationSigner 未初始化");

  const signature = await _attestationWallet.signTypedData(
    eip712.domain(),
    eip712.LOCK_AUTHORIZATION_TYPES,
    eip712.normalizeLockAuth(auth)
  );

  return { signature, signer: _attestationWallet.address };
}

/**
 * 取得結算入帳用的簽名者（連上 provider 後可直接送交易）
 * @param {ethers.Provider} provider
 */
function getSettlementSigner(provider) {
  if (!_settlementWallet) throw new Error("settlementPoster 未初始化");
  return _settlementWallet.connect(provider);
}

/** 簽發 Macaroon HMAC（L402 憑證本體，非 ECDSA）*/
function signMacaroonHmac(payload) {
  if (!config.signer.macaroonRootKey) throw new Error("MACAROON_ROOT_KEY 未設定");
  return ethers.hexlify(
    ethers.computeHmac("sha256", ethers.toUtf8Bytes(config.signer.macaroonRootKey), ethers.toUtf8Bytes(payload))
  );
}

function verifyMacaroonHmac(payload, mac) {
  const expected = signMacaroonHmac(payload);
  // 長度相同才比較，避免長度洩漏；ethers 輸出固定長度故可直接比
  if (expected.length !== String(mac).length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) {
    diff |= expected.charCodeAt(i) ^ String(mac).charCodeAt(i);
  }
  return diff === 0;
}

module.exports = {
  init,
  getAddresses,
  signWithdrawProof,
  signLockAttestation,
  getSettlementSigner,
  signMacaroonHmac,
  verifyMacaroonHmac,
};
