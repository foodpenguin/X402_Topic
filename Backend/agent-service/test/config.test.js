// test/config.test.js
// 設定：預設值、必填項目、不合理的值直接拋錯。

"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { loadConfig, DEFAULT_PORT } = require("../src/config");
const { baseEnv } = require("./helpers");

test("預設值：監聽 127.0.0.1、埠在臨時埠範圍之下、chainId 84532、resource 預設為 PUBLIC_BASE_URL/mcp", () => {
  const c = loadConfig(baseEnv());
  assert.equal(c.host, "127.0.0.1");
  assert.equal(c.port, DEFAULT_PORT);
  assert.ok(c.port < 49152, "埠必須在作業系統臨時埠範圍（49152–65535）之外");
  const { chainId, publicBaseUrl, mcpResourceUrl, mcpPath, consoleOrigin, consoleHost } = c;
  assert.deepEqual(
    { chainId, publicBaseUrl, mcpResourceUrl, mcpPath, consoleOrigin, consoleHost },
    {
      chainId: 84532,
      publicBaseUrl: "https://agent.example.com",
      mcpResourceUrl: "https://agent.example.com/mcp",
      mcpPath: "/mcp",
      consoleOrigin: "https://console.example.com",
      consoleHost: "console.example.com",
    },
  );
});

test("PUBLIC_BASE_URL 結尾斜線會被正規化；MCP_RESOURCE_URL 原樣保存", () => {
  const c = loadConfig(baseEnv({ PUBLIC_BASE_URL: "https://agent.example.com/", MCP_RESOURCE_URL: "https://agent.example.com/api/mcp" }));
  assert.equal(c.publicBaseUrl, "https://agent.example.com");
  assert.equal(c.mcpResourceUrl, "https://agent.example.com/api/mcp");
  assert.equal(c.mcpPath, "/api/mcp");
});

test("host 不能被環境變數改掉（一律 127.0.0.1）", () => {
  const c = loadConfig(baseEnv({ HOST: "0.0.0.0", LISTEN_HOST: "0.0.0.0" }));
  assert.equal(c.host, "127.0.0.1");
});

test("缺少或不合理的值直接拋錯", () => {
  assert.throws(() => loadConfig({}), /PUBLIC_BASE_URL/);
  assert.throws(() => loadConfig(baseEnv({ PUBLIC_BASE_URL: "http://agent.example.com" })), /https/);
  assert.throws(() => loadConfig(baseEnv({ PUBLIC_BASE_URL: "https://agent.example.com/x" })), /origin/);
  assert.throws(() => loadConfig(baseEnv({ MCP_RESOURCE_URL: "https://other.example.com/mcp" })), /同一個 origin/);
  assert.throws(() => loadConfig(baseEnv({ MCP_RESOURCE_URL: "https://agent.example.com/" })), /路徑/);
  assert.throws(() => loadConfig(baseEnv({ CONSOLE_ORIGIN: undefined })), /CONSOLE_ORIGIN/);
  assert.throws(() => loadConfig(baseEnv({ CONSOLE_AUTHORIZE_URL: "https://evil.example.com/authorize" })), /同一個 origin/);
  assert.throws(() => loadConfig(baseEnv({ CONSOLE_AUTHORIZE_URL: "https://console.example.com/a?x=1" })), /查詢/);
  assert.throws(() => loadConfig(baseEnv({ PORT: "50000" })), /PORT/);
  assert.throws(() => loadConfig(baseEnv({ PORT: "abc" })), /整數/);
  assert.throws(() => loadConfig(baseEnv({ CHAIN_ID: "-1" })), /整數/);
});

test("localhost／127.0.0.1 可以用 http（開發與測試）", () => {
  const c = loadConfig(baseEnv({ PUBLIC_BASE_URL: "http://127.0.0.1:4040", CONSOLE_ORIGIN: "http://localhost:3000", CONSOLE_AUTHORIZE_URL: "http://localhost:3000/agents/authorize" }));
  assert.equal(c.publicBaseUrl, "http://127.0.0.1:4040");
  assert.equal(c.consoleHost, "localhost:3000");
});

test("requireDatabase：main() 要求 DATABASE_URL", () => {
  assert.throws(() => loadConfig(baseEnv(), { requireDatabase: true }), /DATABASE_URL/);
  assert.equal(loadConfig(baseEnv({ DATABASE_URL: "postgresql://u:p@127.0.0.1:25432/agent" }), { requireDatabase: true }).databaseUrl, "postgresql://u:p@127.0.0.1:25432/agent");
});

test("設定物件是凍結的", () => {
  const c = loadConfig(baseEnv());
  assert.throws(() => {
    c.port = 1;
  }, TypeError);
});

// ---------------------------------------------------------------------------
// 付款層設定
// ---------------------------------------------------------------------------

const payEnv = (o = {}) =>
  baseEnv({
    GATEWAY_URL: "http://127.0.0.1:3001/v1/",
    RPC_URL: "https://rpc.example.com/key",
    VAULT_ADDRESS: "0x" + "a".repeat(40),
    REGISTRY_ADDRESS: "0x" + "b".repeat(40),
    MASTER_KEY_FILE: "C:/x402/master.key",
    ...o,
  });

test("付款層：預設值（等待 90 秒、保活 20 秒、請求 15 分鐘、結果至少 1 小時、鎖定 5 分鐘）與位址正規化", () => {
  const c = loadConfig(payEnv(), { requirePayments: true });
  assert.equal(c.gatewayUrl, "http://127.0.0.1:3001/v1", "結尾斜線去掉");
  assert.equal(c.vaultAddress, "0xaAaAaAaaAaAaAaaAaAAAAAAAAaaaAaAaAaaAaaAa", "checksum 位址");
  assert.equal(c.consoleApprovalUrl, "https://console.example.com/approvals");
  const p = c.payments;
  assert.equal(p.approvalWaitSeconds, 90);
  assert.ok(p.keepAliveSeconds >= 1 && p.keepAliveSeconds <= 30 && p.approvalWaitSeconds < 125, "等待時間與保活間隔都低於 Cloudflare 的 125 秒");
  assert.equal(p.requestTtlSeconds, 900);
  assert.ok(p.resultRetentionSeconds >= 3600);
  assert.equal(p.callTimeoutMs, 60_000);
  assert.equal(p.allowHttpProviders, false);
  assert.equal(p.maxPricePerCall, 1_000_000n);
  assert.equal(typeof p.maxCapPerSession, "bigint");
  assert.ok(Object.isFrozen(p));
});

test("付款層：沒有付款設定時照樣可以載入（只測身分層）；main() 要求的設定缺一不可", () => {
  const c = loadConfig(baseEnv());
  assert.equal(c.gatewayUrl, "");
  for (const k of ["GATEWAY_URL", "RPC_URL", "VAULT_ADDRESS", "REGISTRY_ADDRESS", "MASTER_KEY_FILE"]) {
    assert.throws(() => loadConfig(payEnv({ [k]: "" }), { requirePayments: true }), new RegExp(k), k);
  }
});

test("付款層：不合理的值直接拋錯", () => {
  assert.throws(() => loadConfig(payEnv({ GATEWAY_URL: "http://gateway.example.com/v1" })), /https/);
  assert.throws(() => loadConfig(payEnv({ RPC_URL: "ftp://x" })), /http/);
  assert.throws(() => loadConfig(payEnv({ VAULT_ADDRESS: "0x123" })), /VAULT_ADDRESS/);
  assert.throws(() => loadConfig(payEnv({ CONSOLE_APPROVAL_URL: "https://evil.example.com/approvals" })), /同一個 origin/);
  assert.throws(() => loadConfig(payEnv({ CONSOLE_APPROVAL_URL: "https://console.example.com/approvals?x=1" })), /查詢/);
  assert.throws(() => loadConfig(payEnv({ APPROVAL_WAIT_SECONDS: "300" })), /APPROVAL_WAIT_SECONDS/);
  assert.throws(() => loadConfig(payEnv({ SSE_KEEPALIVE_SECONDS: "0" })), /SSE_KEEPALIVE_SECONDS/);
  assert.throws(() => loadConfig(payEnv({ RESULT_RETENTION_SECONDS: "60" })), /RESULT_RETENTION_SECONDS/, "結果至少保存 1 小時");
  assert.throws(() => loadConfig(payEnv({ ALLOW_HTTP_PROVIDERS: "yes" })), /true 或 false/);
  assert.throws(() => loadConfig(payEnv({ MAX_RESULT_CHARS: "200000" })), /MAX_RESULT_CHARS/, "claude.ai 的結果上限約 150,000 字元");
  const c = loadConfig(payEnv({ CONSOLE_APPROVAL_URL: "https://console.example.com/agents/approvals", ALLOW_HTTP_PROVIDERS: "true", APPROVAL_WAIT_SECONDS: "60" }));
  assert.equal(c.consoleApprovalUrl, "https://console.example.com/agents/approvals");
  assert.equal(c.payments.allowHttpProviders, true);
  assert.equal(c.payments.approvalWaitSeconds, 60);
});

test("付款層：供應商資料與錢包 USDC 的快取時間（預設 60 秒與 15 秒；上限 5 分鐘與 2 分鐘；0 表示不快取；不合理的值拋錯）", () => {
  const p = loadConfig(payEnv()).payments;
  assert.equal(p.providerCacheTtlMs, 60_000);
  assert.equal(p.walletUsdcTtlMs, 15_000);
  const z = loadConfig(payEnv({ PROVIDER_CACHE_TTL_MS: "0", WALLET_USDC_TTL_MS: "0" })).payments;
  assert.deepEqual([z.providerCacheTtlMs, z.walletUsdcTtlMs], [0, 0]);
  assert.throws(() => loadConfig(payEnv({ PROVIDER_CACHE_TTL_MS: "300001" })), /PROVIDER_CACHE_TTL_MS/);
  assert.throws(() => loadConfig(payEnv({ WALLET_USDC_TTL_MS: "120001" })), /WALLET_USDC_TTL_MS/);
  assert.throws(() => loadConfig(payEnv({ WALLET_USDC_TTL_MS: "-1" })), /WALLET_USDC_TTL_MS/);
});

test("付款層：供應商讀取的全服務上限（PROVIDER_GATEWAY_RATE_PER_MINUTE，預設 20，低於 Gateway 的 30；1–600，不合理的值拋錯）", () => {
  assert.equal(loadConfig(payEnv()).payments.providerGatewayRatePerMinute, 20);
  assert.equal(loadConfig(payEnv({ PROVIDER_GATEWAY_RATE_PER_MINUTE: "5" })).payments.providerGatewayRatePerMinute, 5);
  for (const bad of ["0", "601", "-1", "abc"]) assert.throws(() => loadConfig(payEnv({ PROVIDER_GATEWAY_RATE_PER_MINUTE: bad })), /PROVIDER_GATEWAY_RATE_PER_MINUTE/);
});
