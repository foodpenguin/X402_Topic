#!/usr/bin/env node
// 產生 agent-evidence-v2-vectors.json：委託模式的證據包 v2（Protocol_Spec_v3 §15.2；規劃 AGENT_MANDATE_PLAN_2026-12 §5.4、R4-M-4、AC-9）
// 的 RFC 8785（JCS）序列化與雜湊的固定向量。給前端的 frontend/libs/agent-evidence-hash.ts 驗證自己的實作：
//
//   bundleHash = keccak256( UTF-8( JCS( 證據包 v2 ) ) )
//   證據包 v2 = v1 的十六個欄位（version 的值是 "settle402-agent-evidence-v2"）加 mandate 與 signer，共十八個欄位。
//
// 欄位表、型別與字母大小寫（雜湊對輸入的位元組完全敏感，不做任何正規化）：
//   - version                    "settle402-agent-evidence-v2"
//   - chainId                    JSON 數字（整數）
//   - macaroonId、macaroonIdHash  同 v1
//   - owner、provider            小寫位址（同 v1）
//   - signer                     委派金鑰的位址，**小寫**（同 owner、provider 的寫法）
//   - maxCap、price              十進位字串；expiresAt 是 ISO 8601 字串
//   - mandate                    { owner, delegate: EIP-55 位址；maxPerLock、totalCap: 十進位字串；validAfter、expiresAt、registerBy: Unix 秒（JSON 數字）；
//                                  salt: 小寫 0x 十六進位；ownerSignature、delegateSignature: 0x 十六進位簽名；
//                                  registerTxHash: 0x 十六進位或 null；registerBlock: JSON 數字或 null }
//   - credential、sessionKey、sessionKeyGrant、vouchers、receipts、invalidReceipts、events  同 v1（credential 是委派金鑰簽的 PaymentPayload）
//   不參與雜湊的欄位（回應裡有、證據包沒有）：generatedAt、note、state、calls、cumulative、keyDestroyedAt、requestId、strict、bundleHash。
//
// 向量的期望值不靠「用同一個實作自己算自己」：canonical 以另一條獨立路徑（遞迴排鍵再 JSON.stringify）計算，必須與實作一致；
// 雜湊一律直接以 ethers.keccak256(UTF-8 位元組) 計算；簽名由固定的測試金鑰簽出，簽名者可由向量內容獨立還原（測試會驗證）。
// 向量檔只含位址、簽名與雜湊，沒有任何金鑰。
//
// 用法：node test/fixtures/gen-agent-evidence-v2-vectors.js   （寫出 JSON）
//       node test/fixtures/gen-agent-evidence-v2-vectors.js --check   （確認檔案與目前實作的輸出一致）
"use strict";

const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const t = require("../../../sdk/common/types");
const session = require("../../../sdk/common/session");
const { jcs, evidenceBundleHash, pickBundle, BUNDLE_FIELDS_V2, BUNDLE_VERSION_V2 } = require("../../src/payments/evidenceBundle");

const OUT = path.join(__dirname, "agent-evidence-v2-vectors.json");
const CHAIN_ID = 84532;
const VAULT = ethers.getAddress("0x" + "0".repeat(38) + "a1");
const ctx = { chainId: CHAIN_ID, vault: VAULT };
const DOMAIN_A = t.domain(CHAIN_ID, VAULT);

// 固定的測試金鑰（只用於這份向量；由字串推導，不屬於任何真實帳戶）
const wallet = (name) => new ethers.Wallet(ethers.id(`settle402/agent-evidence-v2-vector/${name}`));
const owner = wallet("owner");
const delegate = wallet("delegate");
const provider = wallet("provider");
const gateway = wallet("gateway");
const sessionKey = wallet("session");

const hashOf = (text) => ethers.keccak256(ethers.toUtf8Bytes(text));
/** 獨立於 jcs() 的算法：遞迴排鍵後交給 JSON.stringify */
function independentCanonical(value) {
  const sort = (v) => {
    if (Array.isArray(v)) return v.map(sort);
    if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sort(v[k])]));
    return v;
  };
  return JSON.stringify(sort(value));
}

async function build() {
  // ── 委託：擁有者簽 SpendingMandate、委派金鑰簽 DelegateAcceptance ──
  const mandateFields = {
    owner: owner.address,
    delegate: delegate.address,
    maxPerLock: "1000000",
    totalCap: "5000000",
    validAfter: 1_767_225_600, // 2026-01-01T00:00:00Z
    expiresAt: 1_767_830_400, // 2026-01-08T00:00:00Z
    registerBy: 1_767_229_200, // 2026-01-01T01:00:00Z
    salt: ethers.id("settle402/agent-evidence-v2-vector/salt"),
  };
  const mandateHash = t.mandateHash(DOMAIN_A, mandateFields);
  const sm = t.buildSpendingMandateTypedData(DOMAIN_A, mandateFields);
  const ownerSignature = t.normalizeSignature(await owner.signTypedData(sm.domain, sm.types, sm.message));
  const da = t.buildDelegateAcceptanceTypedData(DOMAIN_A, mandateHash);
  const delegateSignature = t.normalizeSignature(await delegate.signTypedData(da.domain, da.types, da.message));
  const mandate = { ...mandateFields, ownerSignature, delegateSignature, registerTxHash: ethers.id("settle402/agent-evidence-v2-vector/register-tx"), registerBlock: 1234 };

  // ── 憑證（委派金鑰簽 LockAuthorization，user = 擁有者；Gateway 附署）、會話授權（同一把委派金鑰簽）、Voucher、Receipt ──
  const uuid = "5d1b8f3e-6a24-4f0d-9d4a-3b0f6c7a9e21";
  const macaroonIdHash = t.macaroonIdToBytes32(uuid);
  const expiresAtSec = 1_767_226_800; // 2026-01-01T00:20:00Z
  const auth = { user: owner.address, provider: provider.address, macaroonId: macaroonIdHash, maxCap: "500000", chainId: String(CHAIN_ID), expiresAt: String(expiresAtSec), nonce: "7" };
  const norm = t.normalizeLockAuth(auth);
  const credential = {
    x402Version: 2,
    accepted: { scheme: t.SCHEME, network: `eip155:${CHAIN_ID}`, asset: ethers.getAddress("0x" + "0".repeat(38) + "d4"), payTo: provider.address, amount: "50000", extra: { vault: VAULT, pricePerCall: "50000", delegatedSigners: true } },
    payload: {
      authorization: auth,
      signature: t.normalizeSignature(await delegate.signTypedData(DOMAIN_A, t.LOCK_AUTHORIZATION_TYPES, norm)),
      gatewayAttestation: t.normalizeSignature(await gateway.signTypedData(DOMAIN_A, t.LOCK_AUTHORIZATION_TYPES, norm)),
    },
  };
  const grant = await session.signSessionKey(delegate, ctx, { macaroonId: macaroonIdHash, sessionKey: sessionKey.address, expiresAt: expiresAtSec });
  const reqHash1 = session.requestHash("POST", "/v1/work", Buffer.from('{"n":1}'));
  const reqHash2 = session.requestHash("POST", "/v1/work", Buffer.from('{"n":2}'));
  const v1 = await session.signVoucher(sessionKey, ctx, { macaroonId: macaroonIdHash, seq: 1, cumulativeAmount: 50000, requestHash: reqHash1 });
  const v2 = await session.signVoucher(sessionKey, ctx, { macaroonId: macaroonIdHash, seq: 2, cumulativeAmount: 100000, requestHash: reqHash2 });
  const r1 = await session.signReceipt(provider, ctx, { macaroonId: macaroonIdHash, seq: 1, cumulativeAmount: 50000, responseHash: session.responseHash(200, Buffer.from('{"ok":true}')) });
  const r2 = await session.signReceipt(provider, ctx, { macaroonId: macaroonIdHash, seq: 2, cumulativeAmount: 100000, responseHash: session.responseHash(200, Buffer.from('{"ok":true,"n":2}')) });

  const response = {
    version: BUNDLE_VERSION_V2,
    generatedAt: "2026-01-01T00:10:00.000Z",
    note: "不參與雜湊",
    chainId: CHAIN_ID,
    macaroonId: uuid,
    macaroonIdHash,
    owner: owner.address.toLowerCase(),
    provider: provider.address.toLowerCase(),
    requestId: null,
    strict: false,
    state: "active",
    maxCap: "500000",
    price: "50000",
    expiresAt: new Date(expiresAtSec * 1000).toISOString(),
    calls: 2,
    cumulative: "100000",
    keyDestroyedAt: null,
    credential,
    sessionKey: sessionKey.address,
    sessionKeyGrant: grant,
    vouchers: [
      { seq: "1", method: "POST", path: "/v1/work", at: 1_767_225_900_000, voucher: v1 },
      { seq: "2", method: "POST", path: "/v1/work", at: 1_767_226_000_000, voucher: v2 },
    ],
    receipts: [r1, r2],
    invalidReceipts: [],
    events: [],
    mandate,
    signer: delegate.address.toLowerCase(),
  };
  response.bundleHash = evidenceBundleHash(response);
  const withoutHash = (o) => {
    const c = JSON.parse(JSON.stringify(o));
    delete c.bundleHash;
    return c;
  };

  /** 一個向量案例：response 是完整回應；canonical 是只含十八個欄位的 JCS 字串 */
  const make = (name, doc) => {
    const picked = pickBundle(doc);
    const canonical = jcs(picked);
    if (canonical !== independentCanonical(picked)) throw new Error(`${name}: 實作的 JCS 與獨立算法不同`);
    const hash = hashOf(canonical);
    const resp = JSON.parse(JSON.stringify(doc));
    if (resp.bundleHash !== undefined) resp.bundleHash = hash; // 只有帶著 bundleHash 的案例（完整回應）寫入它自己的雜湊
    return { name, response: resp, canonical, bundleHash: hash };
  };
  const clone = (o) => JSON.parse(JSON.stringify(o));
  const without = (o, k) => {
    const c = clone(o);
    delete c[k];
    return c;
  };

  const bundles = [
    make("完整的 v2 證據包（含不參與雜湊的欄位）", response),
    make("欄位順序顛倒、不參與雜湊的欄位全部拿掉：雜湊相同", (() => {
      const r = clone(response);
      const keys = Object.keys(r).reverse().filter((k) => BUNDLE_FIELDS_V2.includes(k));
      return Object.fromEntries(keys.map((k) => [k, r[k]]));
    })()),
    make("mandate 的 registerTxHash 與 registerBlock 是 null（與有值不同）", { ...withoutHash(response), mandate: { ...mandate, registerTxHash: null, registerBlock: null } }),
    make("缺少 signer 欄位（與 null 不同，也與有值不同）", without(withoutHash(response), "signer")),
    make("signer 是 null", { ...withoutHash(response), signer: null }),
    make("缺少 mandate 欄位（與 null 不同）", without(withoutHash(response), "mandate")),
    make("改動 mandate.totalCap：雜湊不同", { ...withoutHash(response), mandate: { ...mandate, totalCap: "5000001" } }),
    make("version 是 v1 的文件：mandate 與 signer 不參與雜湊（v1 的十六個欄位）", { ...withoutHash(response), version: "settle402-agent-evidence-v1" }),
  ];
  return { mandateHash, bundles, signers: { owner: owner.address, delegate: delegate.address, provider: provider.address, gateway: gateway.address, sessionKey: sessionKey.address } };
}

async function main() {
  const { mandateHash, bundles, signers } = await build();
  const doc = {
    description:
      "Settle402 代理證據包 v2（委託模式）的 RFC 8785（JCS）序列化與雜湊向量。bundleHash = keccak256(UTF-8(JCS(證據包 v2)))；證據包 v2 = v1 的十六個欄位加 mandate 與 signer。規格見 Backend/docs/Protocol_Spec_v3.md §15.2。由 Backend/agent-service/test/fixtures/gen-agent-evidence-v2-vectors.js 產生；沒有任何金鑰（簽名由固定的測試金鑰簽出，簽名者列在 signers）。",
    version: BUNDLE_VERSION_V2,
    hashedFields: [...BUNDLE_FIELDS_V2],
    domain: { name: "X402", version: "1", chainId: CHAIN_ID, verifyingContract: VAULT },
    mandateHash,
    signers,
    bundles,
  };
  const text = `${JSON.stringify(doc, null, 2)}\n`;
  if (process.argv.includes("--check")) {
    const cur = fs.existsSync(OUT) ? fs.readFileSync(OUT, "utf8").replace(/\r\n/g, "\n") : "";
    if (cur !== text) {
      console.error("agent-evidence-v2-vectors.json 與目前實作的輸出不一致；請重跑 node test/fixtures/gen-agent-evidence-v2-vectors.js");
      process.exit(1);
    }
    return;
  }
  fs.writeFileSync(OUT, text);
  console.log(`寫出 ${OUT}（${bundles.length} 個案例，第一個的 bundleHash ${bundles[0].bundleHash}）`);
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}

module.exports = { build };
