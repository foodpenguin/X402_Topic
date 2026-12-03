// test/unit/mandate-issuance.test.js
// 委託簽發的判斷順序與每一個拒絕原因（AGENT_MANDATE_PLAN 第 5.2 節；AC-4、AC-5、AC-10 的 Gateway 部分）。
// 資料庫、鏈與簽章服務以替身代替，只驗證 issuanceService.issue 的邏輯與「呼叫順序」（撤銷讀取在 PG 交易之前、
// 鎖順序：憑證列 → 帳戶列 → 委託列 → 供應商 advisory lock）；真實 PostgreSQL 的並行與 anvil 的撤銷由
// test/integration/mandate-gateway.test.js 驗證。

"use strict";

process.env.X402_ENV_FILE = "none";
process.env.DATABASE_URL = process.env.DATABASE_URL || "postgresql://unused/unit";
process.env.REDIS_URL = process.env.REDIS_URL || "redis://unused";
for (const [k, v] of Object.entries({
  VAULT_ADDRESS: "0x0000000000000000000000000000000000000a01",
  REGISTRY_ADDRESS: "0x0000000000000000000000000000000000000a02",
  DISPUTE_ADDRESS: "0x0000000000000000000000000000000000000a03",
  EXIT_MANAGER_ADDRESS: "0x0000000000000000000000000000000000000a04",
  USDC_ADDRESS: "0x0000000000000000000000000000000000000a05",
})) {
  if (!process.env.DEPLOYMENT_MANIFEST && !process.env[k]) process.env[k] = v;
}

const { test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { ethers } = require("ethers");

const owner = ethers.Wallet.createRandom();
const delegate = ethers.Wallet.createRandom();
const PROVIDER = ethers.getAddress("0x" + "0".repeat(38) + "c1");
const MID = "0x" + "11".repeat(32);
const MANDATE = "0x" + "aa".repeat(32);
const USDC = (n) => BigInt(Math.round(n * 1e6));

// ── 替身（在載入服務之前換掉）──
const order = [];
const st = {};
const db = require("../../src/core/db");
const tx = {
  async $queryRawUnsafe(sql) {
    if (/FROM "MacaroonTicket"/.test(sql)) {
      order.push("lockTicket");
      return [{ macaroonId: st.ticket.macaroonId }];
    }
    if (/FROM "SpendingMandate"/.test(sql)) {
      order.push("lockMandate");
      return [];
    }
    return [];
  },
  user: { upsert: async () => ({}) },
  macaroonTicket: {
    findUnique: async ({ where }) => (where.macaroonId ? st.ticket : st.priorTicket || null),
    updateMany: async ({ data }) => ((st.updated = data), { count: 1 }),
  },
  spendingMandate: {
    findUnique: async ({ where }) => (where.delegateAddress ? (where.delegateAddress === st.mandate?.delegateAddress ? st.mandate : null) : st.mandate),
  },
  reconciliationHold: { findFirst: async () => st.hold || null },
  auditLog: { create: async ({ data }) => (st.audit = data) },
  provider: { findUnique: async () => ({ address: PROVIDER, isActive: true, cooldownEnd: null, chainId: require("../../src/core/config").config.chain.chainId, stakeAmount: 1n << 60n }) },
};
const prisma = {
  ...tx,
  async $transaction(fn) {
    order.push("tx");
    return fn(tx);
  },
};
db.getPrisma = () => prisma;

const redis = require("../../src/redis");
redis.rateLimiter.assertVerified = async (route, who) => {
  order.push(`verified:${route}:${who}`);
};
const chain = require("../../src/chain");
chain.getParams = () => ({ settleSpan: 4 * 3600, maxMacaroonTtl: 3600 });
const signer = require("../../src/signer");
const ATT = "0x" + "11".repeat(32) + "22".repeat(32) + "1b"; // 形式合法的 65-byte 簽名（low-s）
signer.signLockAttestation = async () => ({ signature: ATT, signer: "0x0" });
const ledger = require("../../src/core/ledger");
ledger.lockAccount = async () => (order.push("lockAccount"), { available: USDC(1000), locked: 0n });
ledger.spendable = () => USDC(1000);
ledger.applyOp = async () => order.push("applyOp");
const guards = require("../../src/api/services/guards");
guards.assertAccountOperable = async () => order.push("assertAccountOperable");
guards.assertNoActiveExit = async () => order.push("assertNoActiveExit");
guards.assertProviderExposure = async () => order.push("assertProviderExposure");
const mandateChain = require("../../src/api/services/mandateChain");
mandateChain.getRevokedAtLatest = async (hash, opts) => {
  order.push("revokeRead");
  st.revokeReadOpts = opts;
  return st.revokedAt;
};
const quota = require("../../src/api/services/mandateQuota");
quota.loadOpen = async () => (order.push("loadOpen"), st.open);
const policyService = require("../../src/api/services/policyService");
policyService.enforceAtIssuance = async (_tx, a) => {
  order.push("enforcePolicy");
  if (st.policyError) throw st.policyError;
  st.policyArgs = a;
  return {};
};

const { config } = require("../../src/core/config");
const clock = require("../../src/core/clock");
const eip712 = require("../../src/core/eip712");
const issuance = require("../../src/api/services/issuanceService");

const NOW = () => clock.nowSec();

function mandateRow(o = {}) {
  return {
    mandateHash: MANDATE,
    chainId: config.chain.chainId,
    ownerAddress: owner.address,
    delegateAddress: delegate.address,
    registered: true,
    maxPerLock: USDC(5),
    totalCap: USDC(100),
    validAfter: BigInt(NOW() - 3600),
    expiresAt: BigInt(NOW() + 7 * 86400),
    used: USDC(10),
    revokedAt: null,
    pausedReason: null,
    ...o,
  };
}

async function request({ maxCap = USDC(2), ttl = 600, signWith = delegate, user = owner.address, allowUnprepared = false } = {}) {
  const expiresAt = NOW() + ttl;
  const auth = { user, provider: PROVIDER, macaroonId: MID, maxCap: maxCap.toString(), chainId: String(config.chain.chainId), expiresAt: String(expiresAt), nonce: "7" };
  st.ticket = {
    macaroonId: "00000000-0000-4000-8000-000000000001",
    macaroonIdHash: MID,
    userAddress: user,
    providerAddress: PROVIDER,
    maxCapAmount: maxCap,
    status: "PREPARED",
    expiresAt: new Date(expiresAt * 1000),
    settleDeadline: new Date((expiresAt + 4 * 3600) * 1000),
    lockNonce: 7n,
    chainId: config.chain.chainId,
    userLockSignature: null,
    gatewayAttestation: null,
    mandateHash: null,
    signerAddress: null,
  };
  const td = eip712.buildLockAuthTypedData({ ...auth, maxCap, chainId: BigInt(auth.chainId), expiresAt: BigInt(expiresAt), nonce: 7n });
  const sig = await signWith.signTypedData(td.domain, td.types, td.message);
  return { lockAuthorization: auth, userSignature: sig, allowUnprepared, requestId: "t" };
}

const reject = async (p) => {
  try {
    await p;
  } catch (e) {
    return e;
  }
  return assert.fail("應被拒絕");
};

beforeEach(() => {
  order.length = 0;
  Object.assign(st, { mandate: mandateRow(), revokedAt: 0n, open: { open: USDC(20), openZeroReport: 0n }, hold: null, policyError: null, updated: null, priorTicket: null, audit: null, policyArgs: null });
  clock.setOffsetSeconds(0);
});

test("成功：撤銷讀取在 PG 交易之前；鎖順序 = 憑證列 → 帳戶列 → 委託列 → 供應商 advisory lock；憑證記錄委託與簽名者", async () => {
  const r = await issuance.issue(await request());
  assert.equal(r.delegated, true);
  assert.equal(r.signer, delegate.address);
  assert.equal(r.mandateHash, MANDATE);
  assert.equal(r.lockAuthorization.user, owner.address, "付款人仍是擁有者");
  assert.deepEqual(order, [
    `verified:auth_macaroon:${delegate.address}`, // 以委派金鑰（簽名者）限流
    "revokeRead",
    "tx",
    "lockTicket",
    "lockAccount",
    "assertAccountOperable",
    "assertNoActiveExit",
    "lockMandate",
    "loadOpen",
    "enforcePolicy",
    "assertProviderExposure",
    "applyOp",
  ]);
  assert.equal(st.revokeReadOpts.timeoutMs, config.chain.statusReadTimeoutMs);
  assert.equal(st.updated.mandateHash, MANDATE);
  assert.equal(st.updated.signerAddress, delegate.address);
  assert.equal(st.updated.status, "LOCKED");
  assert.deepEqual(st.policyArgs, { mandateHash: MANDATE, provider: PROVIDER });
  assert.equal(st.audit.action, "LOCK_AUTH_ISSUED");
  assert.equal(st.audit.details.delegated, true);
  assert.equal(st.audit.details.signer, delegate.address);
});

test("擁有者自己簽的憑證完全不經過委託路徑（沒有撤銷讀取、沒有委託列鎖）", async () => {
  const r = await issuance.issue(await request({ signWith: owner }));
  assert.equal(r.delegated, undefined);
  assert.ok(!order.includes("revokeRead") && !order.includes("lockMandate") && !order.includes("enforcePolicy"));
  assert.equal(st.updated.mandateHash, undefined);
});

test("簽名者不是登記給 auth.user 的委派金鑰：維持原本的 INVALID_LOCK_AUTH，不讀鏈、不開交易", async () => {
  const other = ethers.Wallet.createRandom();
  let e = await reject(issuance.issue(await request({ signWith: other })));
  assert.equal(e.key, "INVALID_LOCK_AUTH");
  assert.match(e.message, /does not match authorization\.user/);
  // 委派金鑰登記給別的擁有者：不能替 auth.user 簽
  st.mandate = mandateRow({ ownerAddress: ethers.Wallet.createRandom().address });
  e = await reject(issuance.issue(await request()));
  assert.equal(e.key, "INVALID_LOCK_AUTH");
  // 尚未登記（只有撤銷的雜湊列）
  st.mandate = mandateRow({ registered: false });
  e = await reject(issuance.issue(await request()));
  assert.equal(e.key, "INVALID_LOCK_AUTH");
  assert.ok(!order.includes("revokeRead") && !order.includes("tx"));
});

test("/x402/settle 路徑（未經 prepare）不簽發委託憑證：在限流與任何讀取之前拒絕", async () => {
  const e = await reject(issuance.issue(await request({ allowUnprepared: true })));
  assert.equal(e.key, "INVALID_LOCK_AUTH");
  assert.match(e.message, /only through POST \/auth\/macaroon/);
  assert.deepEqual(order, []);
});

test("/x402/settle 路徑對「已簽發憑證的同一份簽名」仍冪等（原樣回傳既有憑證），其餘未經 prepare 的委派簽名一律拒絕", async () => {
  const req = await request({ allowUnprepared: true });
  const sig = eip712.normalizeSignature(req.userSignature);
  st.priorTicket = { status: "LOCKED", userLockSignature: sig, userAddress: owner.address };
  st.ticket = { ...st.ticket, status: "LOCKED", userLockSignature: sig, gatewayAttestation: ATT, mandateHash: MANDATE, signerAddress: delegate.address };
  const r = await issuance.issue(req);
  assert.equal(r.replay, true);
  assert.equal(r.delegated, true);
  assert.ok(!order.includes("revokeRead") && !order.includes("applyOp"), "沒有任何新的簽發");
  // 簽名不同（同一個 ID、另一份簽名）或憑證不是 LOCKED：拒絕
  st.priorTicket = { status: "LOCKED", userLockSignature: "0x" + "99".repeat(65), userAddress: owner.address };
  assert.equal((await reject(issuance.issue(await request({ allowUnprepared: true })))).key, "INVALID_LOCK_AUTH");
  st.priorTicket = { status: "PREPARED", userLockSignature: null, userAddress: owner.address };
  assert.equal((await reject(issuance.issue(await request({ allowUnprepared: true })))).key, "INVALID_LOCK_AUTH");
});

test("撤銷：鏡像已撤銷直接拒絕；鏈上 latest 已撤銷拒絕；讀取失敗（含逾時）回 503 mandate_status_unavailable；三者都沒有開 PG 交易", async () => {
  st.mandate = mandateRow({ revokedAt: BigInt(NOW() - 5) });
  let e = await reject(issuance.issue(await request()));
  assert.equal(e.key, "MANDATE_REVOKED");
  assert.equal(e.status, 409);
  assert.equal(e.meta.error, "mandate_revoked");
  assert.ok(!order.includes("revokeRead"), "鏡像已知撤銷時不必讀鏈");

  st.mandate = mandateRow();
  order.length = 0;
  st.revokedAt = BigInt(NOW());
  e = await reject(issuance.issue(await request()));
  assert.equal(e.key, "MANDATE_REVOKED");
  assert.ok(!order.includes("tx"));

  order.length = 0;
  st.revokedAt = null; // 讀取失敗
  e = await reject(issuance.issue(await request()));
  assert.equal(e.key, "MANDATE_STATUS_UNAVAILABLE");
  assert.equal(e.status, 503);
  assert.equal(e.meta.error, "mandate_status_unavailable");
  assert.ok(!order.includes("tx"));
});

test("TTL：委託憑證上限 MACAROON_DELEGATED_MAX_TTL（900 秒）；超過回 400，邊界可以", async () => {
  assert.equal(config.macaroon.delegatedMaxTtlSeconds, 900);
  const e = await reject(issuance.issue(await request({ ttl: 901 })));
  assert.equal(e.key, "BAD_REQUEST");
  assert.match(e.message, /MACAROON_DELEGATED_MAX_TTL/);
  assert.ok((await issuance.issue(await request({ ttl: 900 }))).delegated);
});

test("暫停：委託列的 pausedReason 或未解除的 MANDATE_LEDGER_BEHIND hold 都拒絕（mandate_paused）", async () => {
  st.mandate = mandateRow({ pausedReason: "ledger_below_chain" });
  let e = await reject(issuance.issue(await request()));
  assert.equal(e.key, "MANDATE_PAUSED");
  assert.equal(e.meta.reason, "ledger_below_chain");
  assert.ok(order.includes("lockMandate"), "在鎖住委託列之後才讀 pausedReason");
  assert.ok(!order.includes("assertProviderExposure"));

  st.mandate = mandateRow();
  st.hold = { kind: "MANDATE_LEDGER_BEHIND", account: "*" };
  e = await reject(issuance.issue(await request()));
  assert.equal(e.key, "MANDATE_PAUSED");
  assert.equal(e.meta.scope, "all");
});

test("時間：現在早於 validAfter → mandate_not_yet_valid；委託已到期 → mandate_invalid（mandate_expired）；委託即將到期時界線內的憑證可簽發", async () => {
  st.mandate = mandateRow({ validAfter: BigInt(NOW() + 600) });
  let e = await reject(issuance.issue(await request()));
  assert.equal(e.key, "MANDATE_NOT_YET_VALID");
  assert.equal(e.status, 409);

  st.mandate = mandateRow({ expiresAt: BigInt(NOW() - 1) });
  e = await reject(issuance.issue(await request()));
  assert.equal(e.key, "MANDATE_INVALID");
  assert.equal(e.meta.reason, "mandate_expired");

  // 委託 5 分鐘後到期：憑證 expiresAt ≤ 委託 expiresAt + MAX_MACAROON_TTL(3600) 的才可以；本測試的憑證 600 秒，落在界線內
  st.mandate = mandateRow({ expiresAt: BigInt(NOW() + 300) });
  assert.ok((await issuance.issue(await request({ ttl: 600 }))).delegated, "界線內（委託到期後最多 + MAX_MACAROON_TTL）");

  // time_bound 是對時鐘誤差的防線：現在 ≥ validAfter 且 < 委託 expiresAt 時，TTL 上限 900 秒保證憑證期限一定落在 (validAfter, expiresAt + 3600] 內
});

test("單張上限：maxCap > maxPerLock → mandate_invalid（cap_per_lock）；等於可以", async () => {
  const e = await reject(issuance.issue(await request({ maxCap: USDC(5) + 1n })));
  assert.equal(e.key, "MANDATE_INVALID");
  assert.equal(e.meta.reason, "cap_per_lock");
  assert.ok(!order.includes("loadOpen"));
  assert.ok((await issuance.issue(await request({ maxCap: USDC(5) }))).delegated);
});

test("額度：used + open + maxCap ≤ totalCap；超過回 403 mandate_quota_exceeded，remaining 可為負值（不截斷）", async () => {
  // used 10 + open 20 = 30；剩 70：5 可以
  assert.ok((await issuance.issue(await request({ maxCap: USDC(5) }))).delegated);
  // 剩 3：2 可以、5 不行
  st.mandate = mandateRow({ used: USDC(77) });
  assert.ok((await issuance.issue(await request({ maxCap: USDC(2) }))).delegated);
  let e = await reject(issuance.issue(await request({ maxCap: USDC(5) })));
  assert.equal(e.key, "MANDATE_QUOTA_EXCEEDED");
  assert.equal(e.status, 403);
  assert.equal(e.meta.remaining, USDC(3).toString());
  assert.ok(!order.slice(order.lastIndexOf("tx")).includes("enforcePolicy"), "額度不足不必看政策");
  // 鏡像尚未追上：used + open 已超過 totalCap
  st.mandate = mandateRow({ used: USDC(90) });
  st.open = { open: USDC(25), openZeroReport: 0n };
  e = await reject(issuance.issue(await request({ maxCap: 1n })));
  assert.equal(e.meta.remaining, (-USDC(15)).toString());
});

test("政策的拒絕原樣傳出（policy_missing、provider_not_allowed、policy_rate_limited）；供應商 advisory lock 在政策之後才取", async () => {
  const { mandateError } = require("../../src/api/services/mandateErrors");
  for (const key of ["POLICY_MISSING", "PROVIDER_NOT_ALLOWED", "POLICY_RATE_LIMITED"]) {
    order.length = 0;
    st.policyError = mandateError(key);
    const e = await reject(issuance.issue(await request()));
    assert.equal(e.key, key);
    assert.equal(e.meta.error, key.toLowerCase());
    assert.ok(!order.includes("assertProviderExposure"), "政策先於供應商 advisory lock，失敗時不取鎖");
    assert.ok(!order.includes("applyOp"));
  }
});

test("同一份簽名重送（已是 LOCKED）：原樣回傳既有憑證，不再做撤銷讀取與任何委託檢查", async () => {
  const req = await request();
  st.priorTicket = { status: "LOCKED", userLockSignature: eip712.normalizeSignature(req.userSignature), userAddress: owner.address };
  st.ticket = { ...st.ticket, status: "LOCKED", userLockSignature: eip712.normalizeSignature(req.userSignature), gatewayAttestation: ATT, mandateHash: MANDATE, signerAddress: delegate.address };
  st.revokedAt = BigInt(NOW()); // 期間才撤銷：重送仍回傳已簽發的憑證
  const r = await issuance.issue(req);
  assert.equal(r.replay, true);
  assert.equal(r.delegated, true);
  assert.ok(!order.includes("revokeRead") && !order.includes("lockMandate") && !order.includes("applyOp"));
});

test("回報 0 占用額度的比例超過門檻：簽發成功後發告警（同一份委託節流）", async () => {
  const lines = [];
  const orig = console.error;
  console.error = (l) => lines.push(l);
  try {
    st.open = { open: USDC(60), openZeroReport: USDC(55) }; // 55 / 100 > 0.5
    await issuance.issue(await request({ maxCap: USDC(1) }));
    await issuance.issue(await request({ maxCap: USDC(1) })).catch(() => {});
    const alerts = lines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((e) => e && e.level === "alert");
    assert.equal(alerts.length, 1, "同一份委託在節流時間內只告警一次");
    assert.equal(alerts[0].mandateHash, MANDATE);
    assert.equal(alerts[0].openZeroReport, USDC(55).toString());
  } finally {
    console.error = orig;
  }
});
