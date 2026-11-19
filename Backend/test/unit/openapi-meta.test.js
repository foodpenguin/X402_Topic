// test/unit/openapi-meta.test.js
// GET /meta 的回應鍵名與 docs/Gateway_interface.yaml 的 Meta schema 一致（頂層、params、signers、gasless、zap）。
//
// 做法：不啟動 PostgreSQL、Redis 與 RPC。直接載入 Express router，取出 /meta 路由最後一個 handler
// （略過依賴 Redis 的限流中介層）並以假的 req／res 呼叫。只把需要外部服務的三個呼叫換成固定值：
//   chain.getParams（啟動時由鏈上載入）、chain.getSettlementFeeBps（讀鏈）、indexerStatus.getStatus（讀 PostgreSQL）。
// gasless、zap、crosschain 的 metaSection 用的是真正的程式，在未設定這些功能的環境下執行（crosschain 未啟用時只有 enabled）。
//
// 限制：只比對鍵名，不比對型別與值；crosschain 與 indexer 子物件不在比對範圍（indexer 是 stub 的輸出）。
// 欄位依設定而增減的分支（例如 crosschain 啟用時的 sources）不在這裡涵蓋。

"use strict";

process.env.X402_ENV_FILE = "none"; // 不讀本機 .env
process.env.DATABASE_URL = process.env.DATABASE_URL || "postgresql://unused/openapi-meta";
process.env.REDIS_URL = process.env.REDIS_URL || "redis://unused";
// /meta 以 ethers.getAddress 正規化合約地址：給固定的假地址（不連鏈）
for (const [k, v] of Object.entries({
  VAULT_ADDRESS: "0x0000000000000000000000000000000000000a01",
  REGISTRY_ADDRESS: "0x0000000000000000000000000000000000000a02",
  DISPUTE_ADDRESS: "0x0000000000000000000000000000000000000a03",
  EXIT_MANAGER_ADDRESS: "0x0000000000000000000000000000000000000a04",
  USDC_ADDRESS: "0x0000000000000000000000000000000000000a05",
})) {
  if (!process.env.DEPLOYMENT_MANIFEST && !process.env[k]) process.env[k] = v;
}

const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const YAML = require("yaml");

const SPEC_FILE = path.join(__dirname, "..", "..", "docs", "Gateway_interface.yaml");

const chain = require("../../src/chain");
const indexerStatus = require("../../src/indexer/status");
const router = require("../../src/api/routes");

const originals = {
  getParams: chain.getParams,
  getSettlementFeeBps: chain.getSettlementFeeBps,
  getStatus: indexerStatus.getStatus,
};
after(() => {
  chain.getParams = originals.getParams;
  chain.getSettlementFeeBps = originals.getSettlementFeeBps;
  indexerStatus.getStatus = originals.getStatus;
});

function metaSchema() {
  const doc = YAML.parseDocument(fs.readFileSync(SPEC_FILE, "utf8"));
  assert.equal(doc.errors.length, 0, doc.errors[0] && doc.errors[0].message);
  const meta = doc.toJS().components.schemas.Meta;
  assert.ok(meta && meta.properties, "OpenAPI 缺少 components.schemas.Meta.properties");
  return meta.properties;
}

async function callMeta() {
  chain.getParams = () => ({
    settlementGrace: 7200,
    selfSettleWindow: 7200,
    settleSpan: 14400,
    maxMacaroonTtl: 3600,
    disputeWindow: 259200,
    challengePeriod: 43200,
  });
  chain.getSettlementFeeBps = async () => 0n;
  indexerStatus.getStatus = async () => ({ status: "unknown", reason: "stub" });

  const layer = router.stack.find((l) => l.route && l.route.path === "/meta" && l.route.methods.get);
  assert.ok(layer, "router 沒有 GET /meta");
  const handler = layer.route.stack[layer.route.stack.length - 1].handle;

  return new Promise((resolve, reject) => {
    const res = {
      statusCode: 200,
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(body) {
        resolve(body);
        return this;
      },
    };
    handler({ method: "GET", path: "/meta", query: {}, params: {}, headers: {} }, res, (err) => reject(err || new Error("next() called without error")));
  });
}

const keysOf = (obj) => Object.keys(obj).sort();

test("GET /meta 的鍵名與 OpenAPI Meta schema 一致", async () => {
  const spec = metaSchema();
  const body = await callMeta();

  assert.deepEqual(keysOf(body), keysOf(spec), "頂層鍵");
  for (const section of ["params", "signers", "gasless", "zap"]) {
    assert.ok(spec[section].properties, `OpenAPI 的 Meta.${section} 沒有列出 properties`);
    assert.equal(typeof body[section], "object", `/meta 回應缺少 ${section}`);
    assert.deepEqual(keysOf(body[section]), keysOf(spec[section].properties), `${section} 的鍵`);
  }
});
