// src/crypto/envelope.js
// 信封加密（規劃 §6.1「金鑰」、§6.6「請求原文必須加密暫存」）：
//
//   主金鑰（32 位元組，從 MASTER_KEY_FILE 讀入，只在記憶體）
//     └─ 包裝每個擁有者的資料金鑰（AES-256-GCM，存在資料庫的 OwnerDataKey）
//          └─ 加密這個擁有者的各筆資料：會話金鑰（含會話私鑰）、請求原文、結果內容
//
// 設計重點：
//   - 只用 node:crypto。AES-256-GCM，每次加密都用新的隨機 12 位元組 IV。
//   - 每筆密文都綁定 AAD：`x402-agent/<用途>/v1|<擁有者>|<記錄識別>`。資料庫被改寫的人無法把 A 的密文搬到 B 的記錄、
//     或把請求原文換成結果，解密會直接失敗。
//   - 包裝後的資料金鑰帶主金鑰的指紋（keyId）；用錯主金鑰時得到明確的錯誤，而不是「解密失敗」。
//   - 資料金鑰在記憶體中快取（行程存活期間）；主金鑰輪替（用新主金鑰重新包裝全部資料金鑰）尚未實作，見 README。
//   - 沒有主金鑰就不啟動：loadMasterKey 找不到檔案或內容不是 32 位元組就拋錯。
//
// 這裡的資料金鑰與擁有者的錢包金鑰毫無關係：服務沒有任何擁有者的私鑰。

"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");

const VERSION = 1;
const IV_LEN = 12;
const TAG_LEN = 16;
const KEY_LEN = 32;
const KEY_ID_LEN = 4;

class CryptoError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "CryptoError";
    this.code = code;
  }
}

/** 主金鑰檔的內容：32 位元組，十六進位（64 字元）或 base64／base64url。拒絕長度不對、全部相同的位元組 */
function parseMasterKey(text) {
  const t = String(text).trim();
  let buf;
  if (/^[0-9a-fA-F]{64}$/.test(t)) buf = Buffer.from(t, "hex");
  else if (/^[A-Za-z0-9+/_-]+={0,2}$/.test(t)) buf = Buffer.from(t.replace(/-/g, "+").replace(/_/g, "/"), "base64");
  else throw new CryptoError("bad_master_key", "主金鑰必須是十六進位或 base64 的 32 位元組");
  if (buf.length !== KEY_LEN) throw new CryptoError("bad_master_key", `主金鑰必須是 ${KEY_LEN} 位元組（目前 ${buf.length}）`);
  if (buf.every((b) => b === buf[0])) throw new CryptoError("bad_master_key", "主金鑰不可全部是同一個位元組");
  return buf;
}

/** 從檔案讀主金鑰。檔案不存在或內容不合格就拋錯（啟動時沒有主金鑰就拒絕啟動） */
function loadMasterKey(file, { readFileSync = fs.readFileSync } = {}) {
  if (!file) throw new CryptoError("no_master_key", "MASTER_KEY_FILE 未設定：沒有主金鑰，服務不啟動");
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    throw new CryptoError("no_master_key", `讀不到主金鑰檔（${file}）：${e && e.code ? e.code : e.message}`);
  }
  return parseMasterKey(text);
}

/** 用於辨識主金鑰的指紋：HMAC(主金鑰, 固定字串) 的前 4 位元組。不可由指紋回推主金鑰 */
function keyIdOf(masterKey) {
  return crypto.createHmac("sha256", masterKey).update("x402-agent/master-key-id/v1").digest().subarray(0, KEY_ID_LEN);
}

function aesGcmEncrypt(key, plaintext, aad) {
  const iv = crypto.randomBytes(IV_LEN);
  const c = crypto.createCipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_LEN });
  c.setAAD(Buffer.from(aad, "utf8"));
  const ct = Buffer.concat([c.update(plaintext), c.final()]);
  return { iv, tag: c.getAuthTag(), ct };
}

function aesGcmDecrypt(key, iv, tag, ct, aad) {
  const d = crypto.createDecipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_LEN });
  d.setAAD(Buffer.from(aad, "utf8"));
  d.setAuthTag(tag);
  return Buffer.concat([d.update(ct), d.final()]);
}

const aad = (purpose, owner, id) => `x402-agent/${purpose}/v${VERSION}|${String(owner).toLowerCase()}|${id}`;

/**
 * @param {{ masterKey: Buffer, payRepo: { getOwnerDataKey: Function, insertOwnerDataKeyIfAbsent: Function }, now?: () => Date }} deps
 */
function createKeyRing({ masterKey, payRepo, now = () => new Date() }) {
  if (!Buffer.isBuffer(masterKey) || masterKey.length !== KEY_LEN) throw new CryptoError("bad_master_key", "masterKey 必須是 32 位元組的 Buffer");
  const keyId = keyIdOf(masterKey);
  /** @type {Map<string, Buffer>} */
  const cache = new Map();

  const wrap = (dataKey, owner) => {
    const { iv, tag, ct } = aesGcmEncrypt(masterKey, dataKey, aad("datakey", owner, "-"));
    return Buffer.concat([Buffer.from([VERSION]), keyId, iv, tag, ct]);
  };

  const unwrap = (wrapped, owner) => {
    const b = Buffer.from(wrapped);
    if (b.length < 1 + KEY_ID_LEN + IV_LEN + TAG_LEN + KEY_LEN || b[0] !== VERSION) throw new CryptoError("bad_data_key", "資料金鑰的格式不符");
    if (!b.subarray(1, 1 + KEY_ID_LEN).equals(keyId)) throw new CryptoError("wrong_master_key", "資料金鑰是用另一把主金鑰包裝的（MASTER_KEY_FILE 不是當初的那一把）");
    const o = 1 + KEY_ID_LEN;
    try {
      return aesGcmDecrypt(masterKey, b.subarray(o, o + IV_LEN), b.subarray(o + IV_LEN, o + IV_LEN + TAG_LEN), b.subarray(o + IV_LEN + TAG_LEN), aad("datakey", owner, "-"));
    } catch {
      throw new CryptoError("bad_data_key", "資料金鑰無法解開（被竄改或不屬於這個擁有者）");
    }
  };

  /** 這個擁有者的資料金鑰；沒有就產生並存入（並行時以資料庫裡先寫入的那一把為準） */
  async function dataKeyFor(owner) {
    const o = String(owner).toLowerCase();
    const hit = cache.get(o);
    if (hit) return hit;
    let row = await payRepo.getOwnerDataKey(o);
    if (!row) {
      const fresh = crypto.randomBytes(KEY_LEN);
      row = await payRepo.insertOwnerDataKeyIfAbsent(o, wrap(fresh, o), now());
    }
    const key = unwrap(row.wrapped, o);
    cache.set(o, key);
    return key;
  }

  return {
    keyId: keyId.toString("hex"),

    /**
     * 加密。purpose 與 recordId 進入 AAD：解密時必須給相同的值。
     * @param {string} owner     擁有者位址
     * @param {string} purpose   例如 "request"、"result"、"session"、"stagedkey"
     * @param {string} recordId  記錄識別（請求 id、macaroonId…）
     * @param {Buffer|string} plaintext
     * @returns {Promise<Buffer>} 0x01 | iv(12) | tag(16) | 密文
     */
    async seal(owner, purpose, recordId, plaintext) {
      const key = await dataKeyFor(owner);
      const pt = Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(String(plaintext), "utf8");
      const { iv, tag, ct } = aesGcmEncrypt(key, pt, aad(purpose, owner, recordId));
      return Buffer.concat([Buffer.from([VERSION]), iv, tag, ct]);
    },

    /** 解密；密文被竄改、AAD 不符（搬到別的記錄）、金鑰不對都拋 CryptoError(decrypt_failed) */
    async open(owner, purpose, recordId, sealed) {
      const b = Buffer.from(sealed);
      if (b.length < 1 + IV_LEN + TAG_LEN || b[0] !== VERSION) throw new CryptoError("decrypt_failed", "密文的格式不符");
      const key = await dataKeyFor(owner);
      try {
        return aesGcmDecrypt(key, b.subarray(1, 1 + IV_LEN), b.subarray(1 + IV_LEN, 1 + IV_LEN + TAG_LEN), b.subarray(1 + IV_LEN + TAG_LEN), aad(purpose, owner, recordId));
      } catch {
        throw new CryptoError("decrypt_failed", "解密失敗（密文被竄改，或不屬於這筆記錄）");
      }
    },

    async sealJson(owner, purpose, recordId, value) {
      return this.seal(owner, purpose, recordId, JSON.stringify(value));
    },
    async openJson(owner, purpose, recordId, sealed) {
      return JSON.parse((await this.open(owner, purpose, recordId, sealed)).toString("utf8"));
    },

    /** 測試與關機用：忘掉記憶體中的資料金鑰 */
    forgetAll() {
      for (const k of cache.values()) k.fill(0);
      cache.clear();
    },
  };
}

module.exports = { CryptoError, parseMasterKey, loadMasterKey, createKeyRing, keyIdOf };
