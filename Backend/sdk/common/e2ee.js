// sdk/common/e2ee.js
// 端對端加密的最小實作（規格 v3 §16）：使用者與供應商之間的請求與回應內容，對中間的轉送者（API 聚合器、代理）不可見。
//
//   金鑰協商  X25519：使用者每次請求產生臨時金鑰對，與供應商登記在鏈上 Registry 的公鑰做 ECDH。
//   金鑰衍生  HKDF-SHA256：salt 為兩把公鑰，info 區分請求與回應，各得一把 256-bit 金鑰。
//   加密      AES-256-GCM：隨機 96-bit IV；附加驗證資料（AAD）綁定憑證、序號、方法與路徑。
//
// 只使用 Node 內建的 crypto。支付協議本身不依賴這一層（E2EE 不屬於核心支付協議，見規格 v3 §16）；
// 這是計畫書承諾的隱私示範，不是完整的傳輸安全方案。
//
// 保護範圍與限制：
//   - 保護內容的機密性與完整性；AAD 使密文不能被搬到另一張憑證、另一個序號或另一個端點重放。
//   - 請求方向有前向保密（臨時金鑰用完即棄）；但供應商的長期私鑰外洩時，攻擊者可解開錄下的請求，
//     也能解開對應的回應（回應金鑰由同一個共享密鑰衍生）。供應商應定期更換公鑰
//     （目前的 Registry 只在註冊時設定公鑰，更換需要重新註冊）。
//   - 不隱藏後設資料：請求大小、時間、端點、付款人與收款人、金額都仍然可見。
//   - 不取代 TLS，也不驗證供應商的身分：使用者必須從**鏈上的 Registry** 取得公鑰，
//     不能採信轉送者或 402 回應中自述的公鑰（否則中間人可換成自己的）。

"use strict";

const crypto = require("crypto");

const VERSION = 1;
const INFO_REQUEST = Buffer.from("x402-e2ee-v1 request");
const INFO_RESPONSE = Buffer.from("x402-e2ee-v1 response");
// X25519 金鑰的 DER 前綴（RFC 8410）；Node 的 KeyObject 只接受 DER/PEM/JWK，這裡以 32 bytes 的原始金鑰進出
const SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");
const PKCS8_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");

const _raw = (hex) => {
  const b = Buffer.isBuffer(hex) ? hex : Buffer.from(String(hex).replace(/^0x/, ""), "hex");
  if (b.length !== 32) throw new Error("X25519 key must be 32 bytes");
  return b;
};
const _pub = (raw) => crypto.createPublicKey({ key: Buffer.concat([SPKI_PREFIX, _raw(raw)]), format: "der", type: "spki" });
const _priv = (raw) => crypto.createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, _raw(raw)]), format: "der", type: "pkcs8" });

/** @returns {{publicKey:string, privateKey:string}} 0x 開頭的 32 bytes hex；publicKey 就是登記到 Registry 的 pubKey */
function generateKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("x25519");
  return {
    publicKey: "0x" + publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("hex"),
    privateKey: "0x" + privateKey.export({ type: "pkcs8", format: "der" }).subarray(-32).toString("hex"),
  };
}

function publicKeyOf(privateKey) {
  return "0x" + crypto.createPublicKey(_priv(privateKey)).export({ type: "spki", format: "der" }).subarray(-32).toString("hex");
}

/** 附加驗證資料：雙方各自由請求的脈絡算出，不在線上傳送 */
function aad({ macaroonId, seq, method, path }) {
  return Buffer.from(JSON.stringify([VERSION, String(macaroonId).toLowerCase(), String(seq), String(method).toUpperCase(), String(path)]), "utf8");
}

function _keys(shared, ephemeralPub, recipientPub) {
  const salt = Buffer.concat([ephemeralPub, recipientPub]);
  return {
    requestKey: Buffer.from(crypto.hkdfSync("sha256", shared, salt, INFO_REQUEST, 32)),
    responseKey: Buffer.from(crypto.hkdfSync("sha256", shared, salt, INFO_RESPONSE, 32)),
  };
}

function _encrypt(key, plaintext, aadBytes) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aadBytes);
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return { iv: iv.toString("base64"), ct: ct.toString("base64"), tag: cipher.getAuthTag().toString("base64") };
}

function _decrypt(key, env, aadBytes) {
  const iv = Buffer.from(String(env.iv), "base64");
  const tag = Buffer.from(String(env.tag), "base64");
  if (iv.length !== 12 || tag.length !== 16) throw new Error("malformed envelope");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(aadBytes);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(Buffer.from(String(env.ct), "base64")), decipher.final()]);
}

/**
 * 使用者端：加密請求。
 * @param {string} recipientPublicKey  供應商在 Registry 登記的 X25519 公鑰
 * @param {Buffer|string} plaintext
 * @param {object} context             { macaroonId, seq, method, path }
 * @returns {{envelope:object, responseKey:Buffer}} envelope 為線上傳送的 JSON；responseKey 用來解開這次請求的回應
 */
function sealRequest(recipientPublicKey, plaintext, context) {
  const recipientPub = _raw(recipientPublicKey);
  const eph = crypto.generateKeyPairSync("x25519");
  const ephPub = eph.publicKey.export({ type: "spki", format: "der" }).subarray(-32);
  const shared = crypto.diffieHellman({ privateKey: eph.privateKey, publicKey: _pub(recipientPub) });
  const { requestKey, responseKey } = _keys(shared, ephPub, recipientPub);
  const body = _encrypt(requestKey, Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(String(plaintext), "utf8"), aad(context));
  return { envelope: { v: VERSION, epk: ephPub.toString("base64"), ...body }, responseKey };
}

/**
 * 供應商端：解開請求。密文、AAD 或金鑰任一不符時拋錯（GCM 驗證失敗）。
 * @returns {{plaintext:Buffer, responseKey:Buffer}}
 */
function openRequest(recipientPrivateKey, envelope, context) {
  if (!envelope || envelope.v !== VERSION) throw new Error("unsupported envelope version");
  const ephPub = Buffer.from(String(envelope.epk), "base64");
  if (ephPub.length !== 32) throw new Error("malformed envelope");
  const priv = _priv(recipientPrivateKey);
  const recipientPub = crypto.createPublicKey(priv).export({ type: "spki", format: "der" }).subarray(-32);
  const shared = crypto.diffieHellman({ privateKey: priv, publicKey: _pub(ephPub) });
  const { requestKey, responseKey } = _keys(shared, ephPub, recipientPub);
  return { plaintext: _decrypt(requestKey, envelope, aad(context)), responseKey };
}

/** 供應商端：以這次請求的回應金鑰加密回應（AAD 與請求相同，另加上狀態碼） */
function sealResponse(responseKey, plaintext, context, status) {
  const a = Buffer.concat([aad(context), Buffer.from(`\n${Number(status)}`)]);
  return { v: VERSION, ..._encrypt(responseKey, Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(String(plaintext), "utf8"), a) };
}

/** 使用者端：解開回應 */
function openResponse(responseKey, envelope, context, status) {
  if (!envelope || envelope.v !== VERSION) throw new Error("unsupported envelope version");
  const a = Buffer.concat([aad(context), Buffer.from(`\n${Number(status)}`)]);
  return _decrypt(responseKey, envelope, a);
}

module.exports = { VERSION, generateKeyPair, publicKeyOf, sealRequest, openRequest, sealResponse, openResponse };
