// src/siwe/service.js
// 主控台的 SIWE 登入：發 nonce、驗證簽名過的 EIP-4361 訊息、發主控台的 Bearer 工作階段權杖。
//
// 只支援 EOA（D12）：以 ethers.verifyMessage 回復簽名者並比對訊息裡的位址，不做 ERC-1271。
// 驗證順序：解析 → 欄位（domain、uri、chainId、版本、時間）→ 簽名 → 原子地消耗 nonce → 發權杖。
// nonce 放在簽名之後才消耗：亂送的簽名燒不掉別人的 nonce；同一份簽名並行送兩次，只有一次搶得到 nonce。

"use strict";

const { ethers } = require("ethers");
const { parseSiweMessage, parseTime, SiweError, NONCE_RE } = require("./message");
const { sha256Hex, randomToken, randomNonce, randomId } = require("../util/crypto");

const CLOCK_SKEW_MS = 60_000; // 容許的時鐘誤差
const MAX_EXPIRATION_WINDOW_MS = 60 * 60_000; // expiration-time 距 issued-at 最長 1 小時

const SESSION_TOKEN_PREFIX = "x402c_";

/**
 * @param {{ config: object, repo: object, now?: () => Date }} deps
 */
function createSiweService({ config, repo, now = () => new Date() }) {
  const consoleOrigin = config.consoleOrigin;
  const consoleHost = config.consoleHost;

  /** 發一個單次使用的 nonce；serverTime 是發出的時刻（主控台的時鐘不準時，以它組 Issued At 與 Expiration Time） */
  async function issueNonce() {
    const t = now();
    const nonce = randomNonce();
    const expiresAt = new Date(t.getTime() + config.siweNonceTtlSeconds * 1000);
    await repo.createNonce({ nonce, createdAt: t, expiresAt });
    return { nonce, expiresAt, serverTime: t };
  }

  /** 檢查訊息的欄位（不含簽名與 nonce 狀態）。失敗拋 SiweError */
  function checkFields(msg, t) {
    if (msg.version !== "1") throw new SiweError("invalid_version", "Version 必須是 1");
    if (msg.domain !== consoleHost) throw new SiweError("domain_mismatch", `domain 必須是 ${consoleHost}`);
    // scheme 若有寫，必須和主控台的 scheme 一致（沒寫就不限制）
    if (msg.scheme && `${msg.scheme}:` !== new URL(consoleOrigin).protocol) throw new SiweError("domain_mismatch", "scheme 不符");
    let uri;
    try {
      uri = new URL(msg.uri);
    } catch {
      throw new SiweError("uri_mismatch", "URI 不是合法網址");
    }
    if (uri.origin !== consoleOrigin) throw new SiweError("uri_mismatch", `URI 的 origin 必須是 ${consoleOrigin}`);
    if (msg.chainId !== config.chainId) throw new SiweError("chain_mismatch", `Chain ID 必須是 ${config.chainId}`);
    if (!NONCE_RE.test(msg.nonce)) throw new SiweError("invalid_message", "nonce 格式錯誤");

    const nowMs = t.getTime();
    const issuedMs = parseTime("Issued At", msg.issuedAt);
    if (issuedMs > nowMs + CLOCK_SKEW_MS) throw new SiweError("not_yet_valid", "Issued At 在未來");
    if (nowMs - issuedMs > config.siweMaxMessageAgeSeconds * 1000) throw new SiweError("message_too_old", "訊息簽發太久了");
    // 主控台自己產生的訊息一定帶 expiration-time；要求它存在，才能限制簽名的有效時間
    if (!msg.expirationTime) throw new SiweError("invalid_message", "缺少 Expiration Time");
    const expMs = parseTime("Expiration Time", msg.expirationTime);
    if (expMs <= nowMs) throw new SiweError("expired", "訊息已過期");
    if (expMs - issuedMs > MAX_EXPIRATION_WINDOW_MS) throw new SiweError("invalid_message", "Expiration Time 距 Issued At 太遠");
    if (msg.notBefore) {
      const nbMs = parseTime("Not Before", msg.notBefore);
      if (nbMs > nowMs + CLOCK_SKEW_MS) throw new SiweError("not_yet_valid", "尚未生效（Not Before）");
    }
  }

  /**
   * 驗證並登入。成功回 { token, expiresAt, address }；失敗拋 SiweError（code 見各檢查）。
   * @param {{ message: string, signature: string }} input
   */
  async function verify({ message, signature }) {
    const msg = parseSiweMessage(message);
    if (typeof signature !== "string" || !/^0x[0-9a-fA-F]{130}$/.test(signature)) {
      throw new SiweError("invalid_signature", "簽名格式錯誤（只支援 EOA 的 65 位元組簽名）");
    }
    const t = now();
    checkFields(msg, t);

    let recovered;
    try {
      recovered = ethers.verifyMessage(message, signature);
    } catch {
      throw new SiweError("invalid_signature", "簽名無法驗證");
    }
    if (recovered.toLowerCase() !== msg.address.toLowerCase()) throw new SiweError("signer_mismatch", "簽名者與訊息的位址不符");

    if (!(await repo.consumeNonce(msg.nonce, t))) throw new SiweError("invalid_nonce", "nonce 不存在、已使用或已過期");

    const address = msg.address.toLowerCase();
    await repo.upsertOwner(address, t);
    const token = randomToken(SESSION_TOKEN_PREFIX);
    const expiresAt = new Date(t.getTime() + config.consoleSessionTtlSeconds * 1000);
    await repo.createConsoleSession({ id: randomId(), tokenHash: sha256Hex(token), ownerAddress: address, createdAt: t, expiresAt });
    return { token, expiresAt, address: msg.address };
  }

  /** 以 Bearer 權杖找出有效的主控台工作階段；無效回 null */
  async function authenticate(token) {
    if (typeof token !== "string" || !token.startsWith(SESSION_TOKEN_PREFIX) || token.length > 200) return null;
    const s = await repo.getConsoleSessionByHash(sha256Hex(token));
    if (!s || s.revokedAt || s.expiresAt <= now()) return null;
    return { sessionId: s.id, ownerAddress: s.ownerAddress, expiresAt: s.expiresAt };
  }

  async function logout(sessionId) {
    await repo.revokeConsoleSession(sessionId, now());
  }

  return { issueNonce, verify, authenticate, logout, SESSION_TOKEN_PREFIX };
}

module.exports = { createSiweService, SESSION_TOKEN_PREFIX };
