// 政策檔的驗證（讀 fixtures/policy/）。前端 frontend/libs/__tests__/agents.test.mjs 讀同一組範例：
// 合法的都接受、不合法的都拒絕，而且錯誤的 path 與順序相同。

"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { DEFAULT_POLICY } = require("../../../sdk/agent");
const { validatePolicy, parsePolicyText, toSdkPolicy, describeErrors } = require("../policy");

const DIR = path.join(__dirname, "..", "fixtures", "policy");
const manifest = JSON.parse(fs.readFileSync(path.join(DIR, "manifest.json"), "utf8"));
const read = (f) => fs.readFileSync(path.join(DIR, f), "utf8");

test("範例清單與資料夾一致：每個範例都在 manifest 裡，反之亦然", () => {
  const files = fs.readdirSync(DIR).filter((f) => f.endsWith(".json") && f !== "manifest.json").sort();
  assert.deepEqual([...manifest.valid, ...Object.keys(manifest.invalid)].sort(), files);
  assert.ok(manifest.valid.length >= 5 && Object.keys(manifest.invalid).length >= 30);
});

test("合法的範例都接受", () => {
  for (const f of manifest.valid) {
    const r = parsePolicyText(read(f));
    assert.equal(r.ok, true, `${f}: ${r.ok ? "" : describeErrors(r.errors)}`);
  }
});

test("不合法的範例都拒絕，錯誤的 path、代碼與順序都符合 manifest", () => {
  for (const [f, expected] of Object.entries(manifest.invalid)) {
    const r = parsePolicyText(read(f));
    assert.equal(r.ok, false, `${f} must be rejected`);
    assert.deepEqual(r.errors, expected, f);
  }
});

test("缺少的區與欄位補上預設值；位址一律是 checksum、重複的位址只留一個", () => {
  for (const [f, expected] of Object.entries(manifest.normalized)) {
    const r = parsePolicyText(read(f));
    assert.deepEqual(r.policy, expected, f);
  }
  const allow = manifest.normalized["valid-allowlist.json"].providers.allow;
  assert.deepEqual(allow, ["0x70997970C51812dc3A010C7d01b50e0d17dc79C8", "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC"]);
  // 完整的範例與只有 version 與 deployment 的範例，結果相同
  assert.deepEqual(parsePolicyText(read("valid-full.json")).policy, parsePolicyText(read("valid-minimal.json")).policy);
});

test("預設值與 sdk/agent 的 DEFAULT_POLICY 相同", () => {
  const sdk = toSdkPolicy(parsePolicyText(read("valid-minimal.json")).policy);
  assert.equal(sdk.maxPricePerCall, DEFAULT_POLICY.maxPricePerCall);
  assert.equal(sdk.callsPerSession, DEFAULT_POLICY.callsPerSession);
  assert.equal(sdk.maxCapPerSession, DEFAULT_POLICY.maxCapPerSession);
  assert.equal(sdk.ttlSeconds, DEFAULT_POLICY.ttlSeconds);
  assert.equal(sdk.minProviderStake, DEFAULT_POLICY.minProviderStake);
  assert.deepEqual(sdk.topUp, DEFAULT_POLICY.topUp);
});

test("對應到 SDK 政策：perCall.maxPrice → maxPricePerCall、session.* → …、providers.minStake → minProviderStake、topUp.* → topUp.*", () => {
  const p = parsePolicyText(read("valid-zap.json")).policy;
  p.perCall.maxPrice = "123";
  p.session = { callsPerSession: 3, maxCap: "999", ttlSeconds: 120 };
  p.providers.minStake = "77";
  const sdk = toSdkPolicy(p);
  assert.deepEqual(
    [sdk.maxPricePerCall, sdk.callsPerSession, sdk.maxCapPerSession, sdk.ttlSeconds, sdk.minProviderStake],
    [123n, 3, 999n, 120, 77n]
  );
  assert.deepEqual(sdk.topUp, { mode: "zap-deposit", amount: 0n, maxAmount: 10_000000n, maxFee: 100000n, ethAmount: 1_000000000000000n, minUsdcOut: 1_900000n, slippageBps: 50 });
  assert.equal("daily" in sdk || "rate" in sdk || "response" in sdk, false, "the MCP server's own limits are not passed to the SDK");
});

test("JSON 本身不合法、不是物件、帶有 __proto__ 的檔案都拒絕", () => {
  assert.deepEqual(parsePolicyText("{not json").errors, [{ path: "", code: "invalid_json" }]);
  assert.deepEqual(parsePolicyText("").errors, [{ path: "", code: "invalid_json" }]);
  assert.deepEqual(parsePolicyText("null").errors, [{ path: "", code: "wrong_type" }]);
  assert.deepEqual(parsePolicyText('"x"').errors, [{ path: "", code: "wrong_type" }]);
  const r = parsePolicyText('{"version":1,"deployment":{"chainId":1,"vault":"0x5FbDB2315678afecb367f032d93F642f64180aa3"},"__proto__":{"polluted":true}}');
  assert.deepEqual(r.errors, [{ path: "__proto__", code: "unknown_field" }]);
  assert.equal({}.polluted, undefined);
});

test("驗證不修改輸入", () => {
  const input = JSON.parse(read("valid-allowlist.json"));
  const copy = JSON.parse(JSON.stringify(input));
  validatePolicy(input);
  assert.deepEqual(input, copy);
});
