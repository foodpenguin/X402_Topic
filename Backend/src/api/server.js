// src/api/server.js
// API Server 進程 — 設計文件 §13.1 ①
//
// 啟動順序（含災難恢復）: Indexer → Outbox Worker → API Server

"use strict";

const express = require("express");
const { config, validate } = require("../core/config");
const { getPrisma, disconnect } = require("../core/db");
const redis = require("../redis");
const signer = require("../signer");
const chain = require("../chain");
const mw = require("./middlewares");
const routes = require("./routes");

function createApp() {
  const app = express();

  app.disable("x-powered-by");
  app.use(express.json({ limit: "512kb" }));
  app.use(mw.requestId);

  // BigInt 無法直接 JSON 序列化 —— 統一在此攔截，避免各路由重複處理
  app.set("json replacer", (_key, value) => (typeof value === "bigint" ? value.toString() : value));

  app.use("/v1", routes);

  app.use((req, res) => {
    res.status(404).json({ code: 40400, message: "Not found", requestId: req.id });
  });
  app.use(mw.errorHandler);

  return app;
}

async function start() {
  validate("api");
  signer.init();
  await redis.initialize();

  // 啟動時核對鏈上安全常數（MAX_MACAROON_TTL）
  // 設定值大於鏈上常數會使簽發的憑證超出 Exit 挑戰窗口涵蓋範圍
  await chain.verifyOnChainConstants();

  const app = createApp();
  const server = app.listen(config.server.port, () => {
    console.log(
      JSON.stringify({
        level: "info",
        msg: "x402 Gateway API started",
        port: config.server.port,
        env: config.env,
        chainId: config.chain.chainId,
        signers: signer.getAddresses(),
      })
    );
  });

  const shutdown = async (sig) => {
    console.log(JSON.stringify({ level: "info", msg: `received ${sig}, shutting down` }));
    server.close(async () => {
      await disconnect();
      await redis.close?.();
      process.exit(0);
    });
    // 逾時強制退出，避免卡在未關閉的連線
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

module.exports = { createApp, start };
