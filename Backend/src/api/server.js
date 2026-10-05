// src/api/server.js
// API Server 進程
//
// 啟動時核對部署（chainId、合約間參照、簽署者、協議常數）；任何不一致即不啟動，
// 避免對錯誤的鏈或舊部署簽發憑證（TASK-OPS-02）。

"use strict";

const express = require("express");
const { config, validate } = require("../core/config");
const { getPrisma, disconnect } = require("../core/db");
const { assertLedgerMatchesDeployment } = require("../core/deployment");
const redis = require("../redis");
const signer = require("../signer");
const chain = require("../chain");
const mw = require("./middlewares");

function createApp() {
  const routes = require("./routes");
  const app = express();

  app.disable("x-powered-by");
  // 只有明確設定 TRUST_PROXY 才採信 X-Forwarded-For；否則限流以直接連線的來源 IP 為準（無法偽造）
  if (config.server.trustProxy) {
    const tp = config.server.trustProxy;
    app.set("trust proxy", /^[0-9]+$/.test(tp) ? Number(tp) : tp);
  }
  app.use(mw.requestId);
  app.use(mw.cors);
  app.use(express.json({ limit: "512kb" }));

  // BigInt 無法直接 JSON 序列化：統一轉為十進位字串
  app.set("json replacer", (_key, value) => (typeof value === "bigint" ? value.toString() : value));

  app.use("/v1", routes);

  app.use((req, res) => {
    res.status(404).json({ code: 40400, message: "Not found", requestId: req.id });
  });
  app.use(mw.errorHandler);

  return app;
}

/** 初始化共用元件（簽名、Redis、部署核對、協議參數）。測試與腳本也使用。 */
async function init() {
  signer.init();
  await redis.initialize();
  const addrs = signer.getAddresses();
  const verified = await chain.verifyDeployment({
    attestationSigner: addrs.attestationSigner,
    withdrawSigner: addrs.withdrawSigner,
  });
  await chain.loadParams();
  await assertLedgerMatchesDeployment(getPrisma());
  verified.crosschain = await require("../crosschain").verifyDeployment();
  verified.routers = await require("../gasless").verifyDeployment();
  return verified;
}

async function start() {
  validate("api");
  const verified = await init();

  const app = createApp();
  const server = app.listen(config.server.port, () => {
    const addrs = signer.getAddresses();
    console.log(
      JSON.stringify({
        level: "info",
        msg: "x402 Gateway API started",
        port: config.server.port,
        env: config.env,
        deployment: verified,
        contracts: config.chain.contracts,
        signers: { attestation: addrs.attestationSigner, withdraw: addrs.withdrawSigner },
        corsOrigins: config.server.corsOrigins,
      })
    );
  });

  const shutdown = async (sig) => {
    console.log(JSON.stringify({ level: "info", msg: `received ${sig}, shutting down` }));
    server.close(async () => {
      await disconnect();
      await redis.close();
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10000).unref();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  return server;
}

if (require.main === module) {
  start().catch((e) => {
    console.error(JSON.stringify({ level: "fatal", msg: e.message, stack: e.stack }));
    process.exit(1);
  });
}

module.exports = { createApp, init, start };
