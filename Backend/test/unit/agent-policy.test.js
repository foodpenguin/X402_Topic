// test/unit/agent-policy.test.js
// 代理政策（sdk/common/agentPolicy.js；AGENT_MANDATE_PLAN_2026-12 第 5.3 節）：
// 驗證與正規化、policyHash（RFC 8785）、AgentPolicy 的 EIP-712 digest 與簽名、版本與 issuedAt 規則。
// 共用向量在 test/fixtures/agent-policy-vectors.json（由 gen-agent-policy-vectors.js 產生）；前端以同一份檔案驗證自己的實作。
// 單元測試：不需要資料庫、Redis 或鏈。

"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { ethers } = require("ethers");
const policy = require("../../sdk/common/agentPolicy");
const { jcs, jcsHash } = require("../../sdk/common/jcs");
const { buildVectors, manualDigest } = require("../fixtures/gen-agent-policy-vectors");

const FIXTURE = require("../fixtures/agent-policy-vectors.json");
const { domainParams } = FIXTURE;
const wallet = new ethers.Wallet(FIXTURE.testKey.privateKey);
const byName = Object.fromEntries(FIXTURE.cases.map((c) => [c.name, c]));

const MANDATE_HASH = "0x6815f1eb2ebd49dbdf457a0868dedddb1feb3e946d3ba551ddb395930c8beac1";
const OWNER = ethers.getAddress("0x" + "0".repeat(38) + "b2");
const base = () => ({ owner: OWNER, mandateHash: MANDATE_HASH, version: 1, issuedAt: 1700000000 });

/** 與 sdk/common/jcs.js 無關的另一份最小實作（只處理本文件會出現的型別：物件、陣列、字串、整數），用來確認 JCS 字串 */
function independentCanonical(v) {
  if (Array.isArray(v)) return "[" + v.map(independentCanonical).join(",") + "]";
  if (v !== null && typeof v === "object") {
    return "{" + Object.keys(v).sort().map((k) => JSON.stringify(k) + ":" + independentCanonical(v[k])).join(",") + "}";
  }
  return JSON.stringify(v);
}

test("向量檔沒有過期：與產生器的輸出完全相同（金鑰是公開測試值）", async () => {
  assert.deepEqual(JSON.parse(JSON.stringify(await buildVectors())), FIXTURE);
  assert.equal(FIXTURE.testKey.privateKey, "0x" + "01".repeat(32));
  assert.equal(wallet.address, FIXTURE.testKey.address);
  assert.equal(FIXTURE.domain.name, "Settle402 Agent");
  assert.equal(FIXTURE.domain.version, "1");
});

test("每個案例：正規化、JCS、policyHash、typed data、digest 與簽名都與向量相同", () => {
  assert.equal(ethers.id(FIXTURE.typeString), FIXTURE.typeHash);
  assert.equal(ethers.TypedDataEncoder.from(FIXTURE.types).encodeType("AgentPolicy"), FIXTURE.typeString);
  for (const c of FIXTURE.cases) {
    const normalized = policy.normalizePolicy(c.input);
    assert.deepEqual(normalized, c.normalized, c.name);
    // 正規化是冪等的
    assert.deepEqual(policy.normalizePolicy(normalized), normalized, c.name);
    // JCS 字串與獨立實作相同；policyHash = keccak256(UTF-8(JCS))
    assert.equal(jcs(normalized), c.jcs, c.name);
    assert.equal(independentCanonical(normalized), c.jcs, c.name);
    assert.equal(ethers.keccak256(ethers.toUtf8Bytes(c.jcs)), c.policyHash, c.name);
    assert.equal(policy.policyHash(c.input), c.policyHash, c.name);
    assert.equal(jcsHash(normalized), c.policyHash, c.name);
    // typed data
    const td = policy.buildPolicyTypedData(domainParams, c.input);
    assert.deepEqual(JSON.parse(JSON.stringify(td)), JSON.parse(JSON.stringify(c.typedData)), c.name);
    assert.equal(td.primaryType, "AgentPolicy");
    assert.equal(td.message.policyHash, c.policyHash, c.name);
    assert.equal(policy.policyDigest(domainParams, c.input), c.digest, c.name);
    assert.equal(ethers.TypedDataEncoder.hash(td.domain, td.types, td.message), c.digest, c.name);
    assert.equal(manualDigest(td.message).digest, c.digest, c.name); // 不經 TypedDataEncoder 的手算
    // 簽名可還原出測試金鑰；也能由 digest 直接還原
    assert.equal(policy.verifyPolicySignature(domainParams, c.input, c.signature), wallet.address, c.name);
    assert.equal(ethers.recoverAddress(c.digest, c.signature), wallet.address, c.name);
  }
});

test("預設值：省略欄位與明寫預設值得到相同的正規化文件與雜湊", () => {
  const explicit = {
    ...base(),
    allowedProviders: [],
    maxIssuedPerHour: 20,
    maxIssuedPerProviderPerHour: 5,
    agent: { maxPricePerCall: "1000000", exactHosts: [], maxCallsPerDay: 100, threshold: { maxCapPerCredential: "5000000" } },
  };
  assert.deepEqual(policy.normalizePolicy(base()), policy.normalizePolicy(explicit));
  assert.equal(policy.policyHash(base()), policy.policyHash(explicit));
  assert.equal(policy.policyHash({ ...base(), agent: {} }), policy.policyHash(base()));
  assert.equal(policy.policyHash({ ...base(), agent: { threshold: {} } }), policy.policyHash(base()));
  // 預設值本身
  assert.deepEqual(JSON.parse(JSON.stringify(policy.POLICY_DEFAULTS)), FIXTURE.defaults);
  assert.deepEqual(policy.normalizePolicy(base()).allowedProviders, []);
});

test("正規化：供應商去重並依小寫位址升冪排序、位址轉 EIP-55、mandateHash 轉小寫", () => {
  const n = byName["full-unsorted-deduped"].normalized;
  assert.deepEqual(
    n.allowedProviders.map((a) => a.toLowerCase()),
    [...new Set(n.allowedProviders.map((a) => a.toLowerCase()))].sort()
  );
  assert.equal(n.allowedProviders.length, 4); // 六個輸入含重複與大小寫不同的同一位址
  for (const a of n.allowedProviders) assert.equal(a, ethers.getAddress(a));
  assert.deepEqual(n.agent.exactHosts, ["alpha.example.org:8443", "api.example.com"]);
  // 輸入的順序與大小寫不影響結果
  const a = policy.policyHash({ ...base(), allowedProviders: [FIXTURE.cases[1].normalized.allowedProviders[2], FIXTURE.cases[1].normalized.allowedProviders[0]] });
  const b = policy.policyHash({
    ...base(),
    allowedProviders: [FIXTURE.cases[1].normalized.allowedProviders[0].toLowerCase(), FIXTURE.cases[1].normalized.allowedProviders[2], FIXTURE.cases[1].normalized.allowedProviders[0]],
  });
  assert.equal(a, b);
  assert.equal(policy.normalizePolicy({ ...base(), mandateHash: MANDATE_HASH.toUpperCase().replace("0X", "0x") }).mandateHash, MANDATE_HASH);
  // 不改動輸入
  const input = { ...base(), allowedProviders: [FIXTURE.cases[1].normalized.allowedProviders[1], FIXTURE.cases[1].normalized.allowedProviders[0]] };
  const before = JSON.stringify(input);
  policy.normalizePolicy(input);
  assert.equal(JSON.stringify(input), before);
});

test("每個拒絕案例都被拒絕，欄位路徑與原因碼相同", () => {
  assert.ok(FIXTURE.invalid.length >= 20);
  for (const c of FIXTURE.invalid) {
    assert.throws(
      () => policy.normalizePolicy(c.input),
      (e) => e instanceof policy.PolicyError && e.path === c.path && e.code === c.code,
      c.name
    );
  }
});

test("其他拒絕：非物件、陣列、bigint 與非整數的數字、過多供應商、過多主機", () => {
  for (const bad of [null, undefined, [], "x", 1]) assert.throws(() => policy.normalizePolicy(bad), policy.PolicyError);
  assert.throws(() => policy.normalizePolicy({ ...base(), version: 1n }), policy.PolicyError);
  assert.throws(() => policy.normalizePolicy({ ...base(), issuedAt: Number.MAX_SAFE_INTEGER + 1 }), policy.PolicyError);
  assert.throws(() => policy.normalizePolicy({ ...base(), issuedAt: NaN }), policy.PolicyError);
  assert.throws(() => policy.normalizePolicy({ ...base(), agent: [] }), policy.PolicyError);
  assert.throws(() => policy.normalizePolicy({ ...base(), agent: { threshold: null } }), policy.PolicyError);
  const many = Array.from({ length: 101 }, (_, i) => ethers.getAddress("0x" + (i + 1).toString(16).padStart(40, "0")));
  assert.throws(() => policy.normalizePolicy({ ...base(), allowedProviders: many }), (e) => e.code === "too_many");
  assert.equal(policy.normalizePolicy({ ...base(), allowedProviders: many.slice(0, 100) }).allowedProviders.length, 100);
  const hosts = Array.from({ length: 65 }, (_, i) => `h${i}.example.com`);
  assert.throws(() => policy.normalizePolicy({ ...base(), agent: { exactHosts: hosts } }), (e) => e.code === "too_many");
  // uint96 邊界
  assert.equal(policy.normalizePolicy({ ...base(), agent: { maxPricePerCall: String((1n << 96n) - 1n) } }).agent.maxPricePerCall, String((1n << 96n) - 1n));
  assert.equal(policy.normalizePolicy({ ...base(), maxIssuedPerHour: 4294967295 }).maxIssuedPerHour, 4294967295);
});

test("policyHash 涵蓋文件的每個欄位：任何一個改動都得到不同的雜湊", () => {
  const full = byName["full-unsorted-deduped"].input;
  const h0 = policy.policyHash(full);
  const P = byName["full-unsorted-deduped"].normalized.allowedProviders;
  const variants = {
    owner: { ...full, owner: P[0] },
    mandateHash: { ...full, mandateHash: "0x" + "22".repeat(32) },
    version: { ...full, version: 3 },
    issuedAt: { ...full, issuedAt: full.issuedAt + 1 },
    allowedProviders: { ...full, allowedProviders: P.slice(1) },
    maxIssuedPerHour: { ...full, maxIssuedPerHour: 41 },
    maxIssuedPerProviderPerHour: { ...full, maxIssuedPerProviderPerHour: 9 },
    "agent.maxPricePerCall": { ...full, agent: { ...full.agent, maxPricePerCall: "250001" } },
    "agent.exactHosts": { ...full, agent: { ...full.agent, exactHosts: ["api.example.com"] } },
    "agent.maxCallsPerDay": { ...full, agent: { ...full.agent, maxCallsPerDay: 501 } },
    "agent.threshold": { ...full, agent: { ...full.agent, threshold: { maxCapPerCredential: "2000001" } } },
  };
  const seen = new Set([h0]);
  for (const [k, v] of Object.entries(variants)) {
    const h = policy.policyHash(v);
    assert.notEqual(h, h0, k);
    seen.add(h);
  }
  assert.equal(seen.size, Object.keys(variants).length + 1);
});

test("簽名：綁定 domain 與內容；竄改後還原出別人；允許清單空白也可簽", async () => {
  const c = byName["emergency-stop"];
  const td = policy.buildPolicyTypedData(domainParams, c.input);
  assert.deepEqual(td.message.allowedProviders, []);
  const sig = await wallet.signTypedData(td.domain, td.types, td.message);
  assert.equal(policy.verifyPolicySignature(domainParams, c.input, sig), wallet.address);
  // 改一個欄位、換 chainId、換 Vault：還原出別人
  assert.notEqual(policy.verifyPolicySignature(domainParams, { ...c.input, version: 4 }, sig), wallet.address);
  assert.notEqual(policy.verifyPolicySignature({ ...domainParams, chainId: 1 }, c.input, sig), wallet.address);
  assert.notEqual(policy.verifyPolicySignature({ ...domainParams, vault: "0x" + "0".repeat(38) + "ff" }, c.input, sig), wallet.address);
  // domain 與 domain A（X402）不同：同樣內容在 domain A 簽的名不能冒用
  const wrongDomain = { ...td.domain, name: "X402" };
  const wrongSig = await wallet.signTypedData(wrongDomain, td.types, td.message);
  assert.notEqual(policy.verifyPolicySignature(domainParams, c.input, wrongSig), wallet.address);
  // 簽名格式：64-byte 緊湊簽名被正規化；亂碼拋錯
  assert.equal(policy.verifyPolicySignature(domainParams, c.input, ethers.Signature.from(sig).compactSerialized), wallet.address);
  assert.throws(() => policy.verifyPolicySignature(domainParams, c.input, "0x1234"));
  // verifyingContract 別名
  assert.equal(policy.verifyPolicySignature({ chainId: domainParams.chainId, verifyingContract: domainParams.vault }, c.input, sig), wallet.address);
  // 不合法的文件不能組 typed data
  assert.throws(() => policy.buildPolicyTypedData(domainParams, { ...c.input, version: 0 }), policy.PolicyError);
});

test("checkPolicyVersion：只接受「現行版本 + 1」，第一份為 1", () => {
  assert.deepEqual(policy.checkPolicyVersion(null, 1), { ok: true, expected: 1 });
  assert.deepEqual(policy.checkPolicyVersion(undefined, 1), { ok: true, expected: 1 });
  assert.deepEqual(policy.checkPolicyVersion(0, 1), { ok: true, expected: 1 });
  assert.deepEqual(policy.checkPolicyVersion(2, 3), { ok: true, expected: 3 });
  assert.deepEqual(policy.checkPolicyVersion("2", 3n), { ok: true, expected: 3 });
  // 跳號、重送、倒退、第一份不是 1：全部拒絕
  assert.deepEqual(policy.checkPolicyVersion(null, 2), { ok: false, expected: 1, code: "version_mismatch" });
  assert.deepEqual(policy.checkPolicyVersion(2, 4), { ok: false, expected: 3, code: "version_mismatch" });
  assert.deepEqual(policy.checkPolicyVersion(2, 2), { ok: false, expected: 3, code: "version_mismatch" });
  assert.deepEqual(policy.checkPolicyVersion(2, 1), { ok: false, expected: 3, code: "version_mismatch" });
  // 被入侵的主控台簽了很大的版本號：被拒絕，之後的「現行 + 1」仍可用
  assert.equal(policy.checkPolicyVersion(2, 2 ** 53 - 1).ok, false);
  assert.equal(policy.checkPolicyVersion(2, 3).ok, true);
  // 輸入不合法
  for (const bad of [-1, 1.5, "x", "01", NaN]) assert.equal(policy.checkPolicyVersion(1, bad).code, "malformed", String(bad));
  assert.equal(policy.checkPolicyVersion(-1, 1).code, "malformed");
});

test("checkIssuedAt：超過伺服器時間加 skew 的一律拒絕，過去的不限", () => {
  const now = 1700000000;
  assert.deepEqual(policy.checkIssuedAt(now, now), { ok: true });
  assert.deepEqual(policy.checkIssuedAt(now + 300, now), { ok: true }); // 預設 skew 300 秒，含邊界
  assert.deepEqual(policy.checkIssuedAt(now + 301, now), { ok: false, code: "issued_in_future" });
  assert.deepEqual(policy.checkIssuedAt(1, now), { ok: true }); // 過去不限制：issuedAt 不參與排序
  assert.deepEqual(policy.checkIssuedAt(now + 11, now, 10), { ok: false, code: "issued_in_future" });
  assert.deepEqual(policy.checkIssuedAt(now + 10, now, 10), { ok: true });
  assert.deepEqual(policy.checkIssuedAt(String(now), BigInt(now)), { ok: true });
  for (const bad of [0, -1, 1.5, "x", null, undefined]) assert.equal(policy.checkIssuedAt(bad, now).code, "malformed", String(bad));
});

test("sdk/common 不引用 Backend/src 或 agent-service（SDK 只依賴 ethers 與 Node 內建模組）", () => {
  const fs = require("fs");
  const path = require("path");
  for (const f of ["agentPolicy.js", "jcs.js", "mandate.js", "types.js"]) {
    const src = fs.readFileSync(path.join(__dirname, "../../sdk/common", f), "utf8");
    for (const m of src.matchAll(/require\(\s*["']([^"']+)["']\s*\)/g)) {
      const spec = m[1];
      assert.ok(spec === "ethers" || spec.startsWith("./") || spec.startsWith("node:"), `${f} 不應引用 ${spec}`);
    }
  }
});

test("sdk 的 jcs 與 agent-service 證據包的 jcs 對同一批輸入輸出相同（兩份實作不能分歧）", () => {
  const { jcs: serviceJcs } = require("../../agent-service/src/payments/evidenceBundle");
  const samples = [
    { b: 1, a: [3, "x", null, true, { z: "é 😀", y: -0 }], c: {} },
    FIXTURE.cases[1].normalized,
    ["\ud800", "a\"b\c\n", 10, 1e21, 0.5],
  ];
  for (const s of samples) assert.equal(jcs(s), serviceJcs(s));
});
