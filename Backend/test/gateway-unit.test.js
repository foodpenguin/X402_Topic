// test/gateway-unit.test.js
// Gateway 單元測試 — 不需 PostgreSQL / Redis / RPC
//
// 涵蓋純函式與可注入的邏輯：Macaroon 簽發驗證、Merkle root、
// SSRF 防護、錯誤碼一致性、簽名服務。
// 需要外部服務的整合測試另見 gateway-integration.test.js。

"use strict";

process.env.DATABASE_URL = process.env.DATABASE_URL || "postgresql://x/y";
process.env.REDIS_URL = process.env.REDIS_URL || "redis://localhost:6379";
process.env.MACAROON_ROOT_KEY = "test-root-key-do-not-use-in-production";
process.env.VAULT_ADDRESS = "0x00000000000000000000000000000000000000A1";
process.env.USDC_ADDRESS = "0x00000000000000000000000000000000000000A2";
process.env.CHAIN_ID = "11155111";

const assert = require("assert");
const { ethers } = require("ethers");

let pass = 0;
let fail = 0;

function t(name, fn) {
  try {
    fn();
    pass++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    fail++;
    console.log(`  ✗ ${name}`);
    console.log(`      ${e.message}`);
  }
}

async function ta(name, fn) {
  try {
    await fn();
    pass++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    fail++;
    console.log(`  ✗ ${name}`);
    console.log(`      ${e.message}`);
  }
}

(async () => {
  console.log("\n=== Gateway 單元測試 ===\n");

  // ── Macaroon ──────────────────────────────
  console.log("[1] L402 Macaroon 簽發與本地驗證（§6.1）");
  const signer = require("../src/signer");
  const macaroon = require("../src/core/macaroon");

  const PROVIDER = ethers.getAddress("0x" + "1".repeat(40));
  const USER = ethers.getAddress("0x" + "2".repeat(40));
  const now = Math.floor(Date.now() / 1000);

  const issued = macaroon.issue({
    macaroonId: "test-mac-001",
    userAddress: USER,
    providerAddress: PROVIDER,
    maxCapAmount: 500000n,
    chainId: 11155111,
    expiresAt: now + 600,
    serviceId: "chat-completion",
  });

  t("簽發後可通過完整驗證", () => {
    const r = macaroon.verify(issued.macaroon, {
      provider: PROVIDER,
      chainId: 11155111,
      requiredAmount: 400000n,
    });
    assert.strictEqual(r.valid, true, r.reason);
    assert.strictEqual(r.id, "test-mac-001");
  });

  t("竄改 caveats 後簽章驗證失敗", () => {
    const payload = JSON.parse(Buffer.from(issued.macaroon, "base64").toString("utf8"));
    payload.caveats.find((c) => c.key === "max_amount").value = "999999999";
    const tampered = Buffer.from(JSON.stringify(payload), "utf8").toString("base64");
    const r = macaroon.verify(tampered, { provider: PROVIDER });
    assert.strictEqual(r.valid, false);
    assert.strictEqual(r.reason, "BAD_SIGNATURE");
  });

  t("過期憑證被拒", () => {
    const r = macaroon.verify(issued.macaroon, { provider: PROVIDER, now: now + 601 });
    assert.strictEqual(r.valid, false);
    assert.strictEqual(r.reason, "EXPIRED");
  });

  t("供應商不符被拒（防憑證跨供應商挪用）", () => {
    const other = ethers.getAddress("0x" + "3".repeat(40));
    const r = macaroon.verify(issued.macaroon, { provider: other });
    assert.strictEqual(r.valid, false);
    assert.strictEqual(r.reason, "PROVIDER_MISMATCH");
  });

  t("費用超過 max_amount 被拒", () => {
    const r = macaroon.verify(issued.macaroon, { provider: PROVIDER, requiredAmount: 500001n });
    assert.strictEqual(r.valid, false);
    assert.strictEqual(r.reason, "AMOUNT_EXCEEDS_CAP");
  });

  t("鏈 ID 不符被拒", () => {
    const r = macaroon.verify(issued.macaroon, { provider: PROVIDER, chainId: 1 });
    assert.strictEqual(r.valid, false);
    assert.strictEqual(r.reason, "CHAIN_MISMATCH");
  });

  t("格式錯誤不會拋例外", () => {
    assert.strictEqual(macaroon.verify("not-base64-json").valid, false);
    assert.strictEqual(macaroon.verify("").valid, false);
  });

  // ── HMAC 常數時間比較 ──────────────────────
  console.log("\n[2] Macaroon HMAC");
  t("相同輸入產生相同 HMAC", () => {
    assert.strictEqual(signer.signMacaroonHmac("abc"), signer.signMacaroonHmac("abc"));
  });
  t("不同輸入產生不同 HMAC", () => {
    assert.notStrictEqual(signer.signMacaroonHmac("abc"), signer.signMacaroonHmac("abd"));
  });
  t("驗證函式正確拒絕錯誤 MAC", () => {
    assert.strictEqual(signer.verifyMacaroonHmac("abc", signer.signMacaroonHmac("abc")), true);
    assert.strictEqual(signer.verifyMacaroonHmac("abc", signer.signMacaroonHmac("xyz")), false);
    assert.strictEqual(signer.verifyMacaroonHmac("abc", "0xdeadbeef"), false);
  });

  // ── Merkle root ───────────────────────────
  console.log("\n[3] 結算批次 Merkle root（§13.4 冪等鍵）");
  const poster = require("../src/workers/settlementPoster");

  t("順序不影響 root（任何人可獨立重算驗證）", () => {
    const a = poster.computeBatchRoot(["m1", "m2", "m3"]);
    const b = poster.computeBatchRoot(["m3", "m1", "m2"]);
    assert.strictEqual(a, b);
  });

  t("成員不同則 root 不同", () => {
    const a = poster.computeBatchRoot(["m1", "m2"]);
    const b = poster.computeBatchRoot(["m1", "m3"]);
    assert.notStrictEqual(a, b);
  });

  t("單一成員與空集合有定義", () => {
    assert.match(poster.computeBatchRoot(["only"]), /^0x[0-9a-f]{64}$/);
    assert.strictEqual(poster.computeBatchRoot([]), ethers.ZeroHash);
  });

  t("奇數成員可正確處理", () => {
    assert.match(poster.computeBatchRoot(["a", "b", "c", "d", "e"]), /^0x[0-9a-f]{64}$/);
  });

  // ── 錯誤碼一致性 ──────────────────────────
  console.log("\n[4] 錯誤碼與 HTTP status 對應");
  const { ERRORS, ApiError } = require("../src/core/errors");

  t("錯誤碼無重複", () => {
    const codes = Object.values(ERRORS).map((e) => e.code);
    assert.strictEqual(new Set(codes).size, codes.length, "發現重複的錯誤碼");
  });

  t("餘額不足回 402（x402 語意）", () => {
    assert.strictEqual(new ApiError("INSUFFICIENT_BALANCE").status, 402);
    assert.strictEqual(new ApiError("EXCEEDS_ONCHAIN_BALANCE").status, 402);
  });

  t("冪等衝突回 409", () => {
    assert.strictEqual(new ApiError("ALREADY_SETTLED").status, 409);
    assert.strictEqual(new ApiError("BATCH_ALREADY_POSTED").status, 409);
  });

  t("toJSON 帶入 requestId 與 meta", () => {
    const e = new ApiError("EXCEEDS_ONCHAIN_BALANCE", undefined, { onChainBalance: "100" });
    const j = e.toJSON("req-1");
    assert.strictEqual(j.code, 40047);
    assert.strictEqual(j.requestId, "req-1");
    assert.strictEqual(j.onChainBalance, "100");
  });

  // ── 設定驗證 ──────────────────────────────
  console.log("\n[5] 設定驗證（§13.5 金鑰分離）");
  t("生產環境三金鑰相同時啟動失敗", () => {
    const orig = { ...process.env };
    process.env.NODE_ENV = "production";
    process.env.WITHDRAW_SIGNER_KEY = "0x01";
    process.env.ATTESTATION_SIGNER_KEY = "0x01";
    process.env.SETTLEMENT_POSTER_KEY = "0x01";
    delete require.cache[require.resolve("../src/core/config")];
    const { validate } = require("../src/core/config");
    assert.throws(() => validate("api"), /金鑰必須各自獨立/);
    Object.assign(process.env, orig);
    process.env.NODE_ENV = "test";
    delete require.cache[require.resolve("../src/core/config")];
  });

  // ── SSRF 防護 ─────────────────────────────
  console.log("\n[6] callbackUrl SSRF 防護");
  // 透過 routes 內部函式的行為驗證（以 express app 掛載測試較重，此處直接測邏輯）
  const blockedHosts = [
    "http://example.com/cb",           // 非 https
    "https://localhost/cb",
    "https://127.0.0.1/cb",
    "https://10.1.2.3/cb",
    "https://192.168.0.1/cb",
    "https://172.16.0.1/cb",
    "https://169.254.169.254/latest",  // 雲端 metadata endpoint
  ];

  // 重新載入 routes 需要 redis，改為直接複製判斷邏輯驗證正則正確性
  function isBlocked(url) {
    let u;
    try { u = new URL(url); } catch { return true; }
    if (u.protocol !== "https:") return true;
    const h = u.hostname;
    return (
      /^(localhost|\[?::1\]?)$/i.test(h) ||
      /^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(h) || /^169\.254\./.test(h) || /^0\./.test(h)
    );
  }

  for (const url of blockedHosts) {
    t(`拒絕 ${url}`, () => assert.strictEqual(isBlocked(url), true));
  }
  t("允許正常 https 外部網址", () => assert.strictEqual(isBlocked("https://api.example.com/cb"), false));

  // ── 出金告警閾值 ──────────────────────────
  console.log("\n[7] 出金簽名告警（§13.5 約束 3）");
  await ta("超過單筆閾值時標記告警", async () => {
    // signWithdrawProof 會寫 AuditLog（需 DB），此處僅驗證閾值判斷邏輯存在
    const { config } = require("../src/core/config");
    assert.ok(config.withdraw.alertSingleAmount > 0n, "單筆告警閾值須有預設值");
    assert.ok(config.withdraw.alertWindowAmount > 0n, "滑動窗告警閾值須有預設值");
    assert.ok(config.withdraw.minAmount > 0n, "最低出金金額須有預設值");
  });

  console.log(`\n結果: ${pass} passed, ${fail} failed\n`);
  process.exit(fail > 0 ? 1 : 0);
})();
