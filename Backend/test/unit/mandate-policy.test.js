// test/unit/mandate-policy.test.js
// 代理政策的上傳與簽發時的執行（AGENT_MANDATE_PLAN 第 5.3 節；AC-5、AC-10、AC-15）。
// 資料庫以記憶體內的替身代替（交易語意：單執行緒、鎖住委託列的 SELECT … FOR UPDATE 只記錄）；真實 PostgreSQL 的並行與唯一索引由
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

// ── 替身：資料庫與限流（在載入服務之前換掉）──
const db = require("../../src/core/db");
const state = { mandates: new Map(), policies: [], locks: [], audits: [], raceOnce: false };
const fakeTx = {
  async $queryRawUnsafe(sql, ...args) {
    if (/FOR UPDATE/.test(sql)) state.locks.push(args[0]);
    return [];
  },
  async $executeRawUnsafe() {},
  spendingMandate: { findUnique: async ({ where }) => state.mandates.get(where.mandateHash) || null },
  agentPolicy: {
    async findFirst({ where }) {
      const rows = state.policies.filter((p) => p.mandateHash === where.mandateHash).sort((a, b) => (a.version < b.version ? 1 : -1));
      return rows[0] || null;
    },
    async findUnique({ where }) {
      const k = where.mandateHash_version;
      return state.policies.find((p) => p.mandateHash === k.mandateHash && p.version === k.version) || null;
    },
    async create({ data }) {
      if (state.raceOnce) {
        // 鎖之外的寫入者：另一個請求在我們檢查版本之後、寫入之前已經寫了同一個版本（唯一索引擋下）
        state.raceOnce = false;
        state.policies.push({ ...data, version: data.version });
        throw Object.assign(new Error("unique"), { code: "P2002" });
      }
      if (state.policies.some((p) => p.mandateHash === data.mandateHash && p.version === data.version)) throw Object.assign(new Error("unique"), { code: "P2002" });
      state.policies.push({ ...data });
      return data;
    },
  },
  auditLog: { create: async ({ data }) => state.audits.push(data) },
};
const fakePrisma = { ...fakeTx, $transaction: async (fn) => fn(fakeTx) };
db.getPrisma = () => fakePrisma;
const redis = require("../../src/redis");
redis.rateLimiter.assertVerified = async () => {};

const { config } = require("../../src/core/config");
const clock = require("../../src/core/clock");
const agentPolicy = require("../../sdk/common/agentPolicy");
const policyService = require("../../src/api/services/policyService");

const owner = ethers.Wallet.createRandom();
const stranger = ethers.Wallet.createRandom();
const HASH = "0x" + "ab".repeat(32);
const PROVIDER_A = ethers.getAddress("0x" + "0".repeat(38) + "c1");
const PROVIDER_B = ethers.getAddress("0x" + "0".repeat(38) + "c2");
const domainParams = () => ({ chainId: config.chain.chainId, vault: config.chain.contracts.vault });

const doc = (o = {}) => ({ owner: owner.address, mandateHash: HASH, version: 1, issuedAt: clock.nowSec(), allowedProviders: [PROVIDER_A], ...o });
async function sign(d, wallet = owner) {
  const td = agentPolicy.buildPolicyTypedData(domainParams(), d);
  return wallet.signTypedData(td.domain, td.types, td.message);
}
async function upload(d, wallet = owner) {
  return policyService.upload({ policy: d, signature: await sign(d, wallet), requestId: "t" });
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
  state.mandates = new Map([[HASH, { mandateHash: HASH, registered: true, ownerAddress: owner.address, chainId: config.chain.chainId }]]);
  state.policies = [];
  state.locks = [];
  state.audits = [];
  state.raceOnce = false;
  clock.setOffsetSeconds(0);
});

test("第一份政策（version 1）：保存正規化的文件與簽名；回傳 policyHash；鎖住委託列；寫稽核", async () => {
  const r = await upload(doc());
  assert.equal(r.mandateHash, HASH);
  assert.equal(r.version, 1);
  assert.equal(r.policyHash, agentPolicy.policyHash(doc({ issuedAt: Number(state.policies[0].issuedAt) })));
  assert.equal(state.policies.length, 1);
  assert.deepEqual(state.policies[0].allowedProviders, [PROVIDER_A]);
  assert.equal(state.policies[0].document.agent.maxPricePerCall, "1000000", "文件已展開預設值");
  assert.deepEqual(state.locks, [HASH]);
  assert.equal(state.audits[0].action, "AGENT_POLICY_UPLOADED");
});

test("版本必須等於現行版本加 1：跳號、重複、倒退都回 version_mismatch 並帶 expected（AC-15）", async () => {
  await upload(doc({ version: 1 }));
  for (const [v, expected] of [[1, 2], [3, 2], [99, 2]]) {
    const e = await reject(upload(doc({ version: v })));
    assert.equal(e.key, "VERSION_MISMATCH", `version ${v}`);
    assert.equal(e.status, 409);
    assert.equal(e.meta.expected, expected);
    assert.equal(e.meta.error, "version_mismatch");
  }
  await upload(doc({ version: 2, allowedProviders: [] })); // 緊急停用永遠只需要現行版本 + 1
  assert.equal(state.policies.length, 2);
  // 第一份就不是 1
  state.policies = [];
  assert.equal((await reject(upload(doc({ version: 2 })))).meta.expected, 1);
});

test("很大的 version 不能卡住之後的政策（AC-10）：超出安全整數被拒，安全整數內的大值是 version_mismatch，現行版本不變", async () => {
  await upload(doc({ version: 1 }));
  const huge = await reject(policyService.upload({ policy: { ...doc({ version: 2 }), version: 1e30 }, signature: "0x", requestId: "t" }));
  assert.equal(huge.key, "INVALID_POLICY");
  assert.equal(huge.meta.path, "version");
  const big = await reject(upload(doc({ version: Number.MAX_SAFE_INTEGER })));
  assert.equal(big.key, "VERSION_MISMATCH");
  assert.equal(state.policies.length, 1);
  await upload(doc({ version: 2, allowedProviders: [] })); // 之後仍能以現行版本 + 1 緊急停用
});

test("issuedAt 超過伺服器時間 + 300 秒被拒（AC-10）；邊界內可以；issuedAt 不參與排序", async () => {
  const now = clock.nowSec();
  const e = await reject(upload(doc({ issuedAt: now + 301 })));
  assert.equal(e.key, "ISSUED_IN_FUTURE");
  assert.equal(e.meta.error, "issued_in_future");
  assert.equal(state.policies.length, 0);
  await upload(doc({ version: 1, issuedAt: now + 290 }));
  await upload(doc({ version: 2, issuedAt: 1 })); // 較舊的 issuedAt 只作顯示，版本連號就接受
  assert.equal(state.policies.length, 2);
});

test("簽名者必須是擁有者：別人簽的、簽名損壞、簽的內容與上傳的不同，都回 401 bad_signature", async () => {
  const d = doc();
  let e = await reject(policyService.upload({ policy: d, signature: await sign(d, stranger) }));
  assert.equal(e.key, "UNAUTHORIZED");
  assert.equal(e.status, 401);
  assert.equal(e.meta.error, "bad_signature");
  e = await reject(policyService.upload({ policy: d, signature: "0x1234" }));
  assert.equal(e.meta.error, "bad_signature");
  // 簽了版本 1 的內容，卻上傳不同的允許清單：還原出的簽署者不是擁有者
  e = await reject(policyService.upload({ policy: { ...d, allowedProviders: [PROVIDER_B] }, signature: await sign(d) }));
  assert.equal(e.meta.error, "bad_signature");
  assert.equal(state.policies.length, 0);
});

test("簽名 domain 與委託的 domain A 不同：用 domain A 的 typed data 簽出的簽名不被接受", async () => {
  const d = doc();
  const td = agentPolicy.buildPolicyTypedData(domainParams(), d);
  const wrongDomain = { ...td.domain, name: "X402" };
  const sig = await owner.signTypedData(wrongDomain, td.types, td.message);
  const e = await reject(policyService.upload({ policy: d, signature: sig }));
  assert.equal(e.meta.error, "bad_signature");
});

test("委託必須存在且已登記，政策的擁有者必須等於委託的擁有者", async () => {
  state.mandates.clear();
  let e = await reject(upload(doc()));
  assert.equal(e.key, "MANDATE_NOT_FOUND");
  assert.equal(e.meta.error, "mandate_not_found");
  state.mandates.set(HASH, { mandateHash: HASH, registered: false, ownerAddress: owner.address });
  e = await reject(upload(doc()));
  assert.equal(e.key, "MANDATE_NOT_FOUND", "尚未登記（只有雜湊）");
  state.mandates.set(HASH, { mandateHash: HASH, registered: true, ownerAddress: stranger.address });
  e = await reject(upload(doc()));
  assert.equal(e.key, "INVALID_POLICY");
  assert.equal(e.meta.path, "owner");
  assert.equal(e.meta.reason, "owner_mismatch");
});

test("文件格式：未知欄位、非法位址、錯誤型別回 400 invalid_policy 並指出 path 與 reason", async () => {
  const cases = [
    [{ ...doc(), agentId: "x" }, "agentId", "unknown_field"],
    [doc({ allowedProviders: ["0x123"] }), "allowedProviders[0]", "invalid_address"],
    [doc({ maxIssuedPerHour: -1 }), "maxIssuedPerHour", "out_of_range"],
    [doc({ version: 0 }), "version", "out_of_range"],
  ];
  for (const [d, path, reason] of cases) {
    const e = await reject(policyService.upload({ policy: d, signature: "0x" }));
    assert.equal(e.key, "INVALID_POLICY");
    assert.equal(e.status, 400);
    assert.equal(e.meta.path, path);
    assert.equal(e.meta.reason, reason);
  }
  assert.equal((await reject(policyService.upload({ policy: "not an object", signature: "0x" }))).key, "INVALID_POLICY");
});

test("唯一索引擋下的競態（鎖之外的寫入者）回 409 version_mismatch，expected 是現行版本加 1", async () => {
  state.raceOnce = true;
  const e = await reject(upload(doc({ version: 1 })));
  assert.equal(e.key, "VERSION_MISMATCH");
  assert.equal(e.meta.expected, 2);
});

test("讀回：現行版本、指定版本、typedData 可驗簽、不存在回 404", async () => {
  await upload(doc({ version: 1 }));
  await upload(doc({ version: 2, allowedProviders: [PROVIDER_A, PROVIDER_B] }));
  const cur = await policyService.get(HASH.toUpperCase().replace("0X", "0x"));
  assert.equal(cur.version, 2);
  assert.deepEqual(cur.policy.allowedProviders, [PROVIDER_A, PROVIDER_B].sort((a, b) => (a.toLowerCase() < b.toLowerCase() ? -1 : 1)));
  assert.equal(ethers.verifyTypedData(cur.typedData.domain, cur.typedData.types, cur.typedData.message, cur.signature), owner.address);
  assert.equal(cur.typedData.message.policyHash, cur.policyHash);
  assert.equal((await policyService.get(HASH, "1")).version, 1);
  assert.equal((await reject(policyService.get(HASH, "7"))).key, "POLICY_NOT_FOUND");
  assert.equal((await reject(policyService.get("0x" + "cd".repeat(32)))).meta.error, "not_found");
  assert.equal((await reject(policyService.get("0x12"))).key, "BAD_REQUEST");
});

// ── 簽發時的執行 ──

/** enforceAtIssuance 用的交易替身：現行政策來自 state.policies，簽發張數由 counts 指定 */
function enforceTx(counts) {
  return { ...fakeTx, $queryRawUnsafe: async () => [{ total: counts.total, provider: counts.provider }] };
}

test("執行：沒有政策拒絕（policy_missing）；供應商不在允許清單拒絕；空清單 = 全部不允許（緊急停用，AC-5）", async () => {
  const run = (provider, counts = { total: 0, provider: 0 }) => policyService.enforceAtIssuance(enforceTx(counts), { mandateHash: HASH, provider });
  assert.equal((await reject(run(PROVIDER_A))).key, "POLICY_MISSING");
  await upload(doc({ version: 1, allowedProviders: [PROVIDER_A] }));
  assert.ok(await run(PROVIDER_A));
  assert.equal((await reject(run(PROVIDER_B))).key, "PROVIDER_NOT_ALLOWED");
  await upload(doc({ version: 2, allowedProviders: [] })); // 緊急停用：版本 + 1，立即生效
  const e = await reject(run(PROVIDER_A));
  assert.equal(e.key, "PROVIDER_NOT_ALLOWED");
  assert.match(e.message, /emergency stop/);
});

test("執行：整份委託與每個供應商每小時的簽發張數上限（達到上限就拒絕，0 = 不允許）", async () => {
  await upload(doc({ version: 1, allowedProviders: [PROVIDER_A], maxIssuedPerHour: 3, maxIssuedPerProviderPerHour: 2 }));
  const run = (counts) => policyService.enforceAtIssuance(enforceTx(counts), { mandateHash: HASH, provider: PROVIDER_A });
  assert.ok(await run({ total: 2, provider: 1 }));
  let e = await reject(run({ total: 3, provider: 1 }));
  assert.equal(e.key, "POLICY_RATE_LIMITED");
  assert.equal(e.meta.scope, "mandate");
  e = await reject(run({ total: 2, provider: 2 }));
  assert.equal(e.meta.scope, "provider");
  await upload(doc({ version: 2, allowedProviders: [PROVIDER_A], maxIssuedPerHour: 0 }));
  assert.equal((await reject(run({ total: 0, provider: 0 }))).key, "POLICY_RATE_LIMITED");
});
