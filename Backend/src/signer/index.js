// src/signer/index.js
// 簽名服務（v3，TASK-BE-13）
//
// 三把金鑰，權限與洩漏後果各不相同，必須分開（config.validate 於所有環境強制檢查）：
//
//   withdrawSigner     簽 WithdrawProof。洩漏：可為任何帳戶簽出金，但金額受該帳戶鏈上可用餘額限制，
//                      且只會轉給該帳戶本人；無法把 A 的錢轉給 B。
//   attestationSigner  圈存附署與結算附署。洩漏：可為「使用者已簽名」的圈存附署，
//                      仍需使用者與供應商簽名才能扣款；上界是使用者簽過的 maxCap。
//                      應變：Vault.setAttestationSigner 換新、待舊憑證過結算期限後 revoke。
//   sender             付 gas 送出結算與 Exit 挑戰交易。**沒有任何鏈上特權**（v3 起結算無須許可）；
//                      洩漏只損失其 gas 餘額。
//
// 本模組只做簽名，不做業務判斷、不寫資料庫。稽核紀錄由呼叫端在同一個 PG 交易內寫入，
// 避免「已簽名但稽核寫入失敗」造成補償與回收各退一次（CR-WD-04）。
// 不 export 私鑰；日誌不得輸出金鑰或完整簽名以外的秘密。

"use strict";

const { ethers } = require("ethers");
const { config } = require("../core/config");
const eip712 = require("../core/eip712");
const alerts = require("../core/alerts");

let _withdrawWallet = null;
let _attestationWallet = null;
let _senderWallet = null;

// 滑動窗告警用的出金簽名累計：放在 Redis（多個 API 行程共享、重啟不歸零；FIX_PLAN BP-6）。
// Redis 不可用時退回行程內的視窗（只影響告警的準確度，不影響出金）
const _localWindow = [];

function init() {
  _withdrawWallet = config.signer.withdrawKey ? new ethers.Wallet(config.signer.withdrawKey) : null;
  _attestationWallet = config.signer.attestationKey ? new ethers.Wallet(config.signer.attestationKey) : null;
  _senderWallet = config.signer.senderKey ? new ethers.Wallet(config.signer.senderKey) : null;
}

function getAddresses() {
  return {
    withdrawSigner: _withdrawWallet?.address || null,
    attestationSigner: _attestationWallet?.address || null,
    sender: _senderWallet?.address || null,
  };
}

function _require(wallet, name) {
  if (!wallet) throw new Error(`簽名服務未設定金鑰: ${name}`);
  return wallet;
}

/**
 * 圈存附署：對使用者簽過的同一個 LockAuthorization digest 簽名。
 * 呼叫端必須已驗證使用者簽名並在帳本保留資金。
 */
async function signLockAttestation(auth) {
  const w = _require(_attestationWallet, "ATTESTATION_SIGNER_KEY");
  const sig = await w.signTypedData(eip712.domain(), eip712.LOCK_AUTHORIZATION_TYPES, eip712.normalizeLockAuth(auth));
  return { signature: eip712.normalizeSignature(sig), signer: w.address };
}

/**
 * 結算附署：對 (macaroonId, actualAmount) 簽名（規格 v3 §4）。
 * 呼叫端必須已驗證供應商的 UsageReport 並確認這是該憑證唯一被接受的金額。
 */
async function signSettlementAttestation(macaroonIdHash, actualAmount) {
  const w = _require(_attestationWallet, "ATTESTATION_SIGNER_KEY");
  const sig = await w.signTypedData(eip712.domain(), eip712.SETTLEMENT_ATTESTATION_TYPES, {
    macaroonId: macaroonIdHash,
    actualAmount: BigInt(actualAmount),
  });
  return { signature: eip712.normalizeSignature(sig), signer: w.address };
}

/**
 * 簽發 WithdrawProof（Vault domain）。純計算，不寫資料庫。
 * @returns {{signature:string, signer:string, alert:{singleExceeded:boolean, windowExceeded:boolean, windowTotal:bigint}}}
 */
async function signWithdrawProof({ account, amount, deadline, nonce }) {
  const w = _require(_withdrawWallet, "WITHDRAW_SIGNER_KEY");
  const amt = BigInt(amount);
  const sig = await w.signTypedData(eip712.vaultDomain(), eip712.WITHDRAW_TYPES, {
    account: ethers.getAddress(account),
    amount: amt,
    token: ethers.getAddress(config.chain.contracts.usdc),
    deadline: BigInt(deadline),
    nonce: BigInt(nonce),
  });
  return { signature: eip712.normalizeSignature(sig), signer: w.address, alert: await _checkWithdrawAlert(amt) };
}

/** 視窗內的出金總額（含這一筆）：Redis 共享；不可用時退回行程內 */
async function _windowTotal(amount, now, windowMs) {
  try {
    const redis = require("../redis");
    const member = `${now}:${Math.random().toString(36).slice(2, 10)}:${amount}`;
    const members = await redis.getClient().withdrawWindow(redis.keys.withdrawAlertWindow(), now, windowMs, member);
    return { total: members.reduce((sum, m) => sum + BigInt(m.split(":")[2]), 0n), shared: true };
  } catch {
    while (_localWindow.length > 0 && now - _localWindow[0].at > windowMs) _localWindow.shift();
    _localWindow.push({ at: now, amount });
    return { total: _localWindow.reduce((sum, r) => sum + r.amount, 0n), shared: false };
  }
}

async function _checkWithdrawAlert(amount) {
  const now = Date.now();
  const windowMs = config.withdraw.alertWindowSeconds * 1000;
  const { total: windowTotal, shared } = await _windowTotal(amount, now, windowMs);
  const alert = {
    singleExceeded: amount >= config.withdraw.alertSingleAmount,
    windowExceeded: windowTotal >= config.withdraw.alertWindowAmount,
    windowTotal,
  };
  if (alert.singleExceeded || alert.windowExceeded) {
    const event = {
      level: "alert",
      type: "withdraw_threshold_exceeded",
      amount: amount.toString(),
      windowTotal: windowTotal.toString(),
      windowShared: shared,
      hint: "超過閾值時應人工複核；必要時執行 Vault.pause() 停止 Gateway 簽名出金（Exit 不受影響）",
    };
    console.error(JSON.stringify(event));
    alerts.notify("signer:withdraw_threshold_exceeded", event); // 不等待：告警不延誤出金
  }
  return alert;
}

/** 取得交易送出者（連上指定 provider）。只用於付 gas，沒有鏈上特權。 */
function getSender(provider) {
  return _require(_senderWallet, "SETTLEMENT_POSTER_KEY").connect(provider);
}

module.exports = {
  init,
  getAddresses,
  signLockAttestation,
  signSettlementAttestation,
  signWithdrawProof,
  getSender,
};
