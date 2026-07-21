// src/workers/index.js
// 背景工作進程入口 — 設計文件 §13.1 ③
//
// 可整批啟動，也可依 WORKERS 環境變數選擇性啟動（便於獨立擴縮）。
//   WORKERS=outbox,expiry node src/workers

"use strict";

const { validate } = require("../core/config");
const { disconnect } = require("../core/db");
const redis = require("../redis");
const signer = require("../signer");

const outboxWorker = require("./outboxWorker");
const settlementPoster = require("./settlementPoster");
const expiryCron = require("./expiryCron");
const reconciliation = require("./reconciliation");
const reclaimCron = require("./reclaimCron");
const exitChallenger = require("./exitChallenger");

const ALL = {
  outbox: outboxWorker,
  settlement: settlementPoster,
  expiry: expiryCron,
  reconciliation,
  reclaim: reclaimCron,
  exitChallenger,
};

async function start() {
  validate("worker");
  signer.init();
  await redis.initialize();

  const selected = (process.env.WORKERS || Object.keys(ALL).join(","))
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  const started = [];
  for (const name of selected) {
    const w = ALL[name];
    if (!w) {
      console.warn(JSON.stringify({ level: "warn", msg: `unknown worker: ${name}` }));
      continue;
    }
    await w.start();
    started.push(name);
  }

  console.log(JSON.stringify({ level: "info", msg: "workers started", workers: started }));

  const shutdown = async (sig) => {
    console.log(JSON.stringify({ level: "info", msg: `received ${sig}, stopping workers` }));
    for (const name of started) ALL[name].stop();
    await disconnect();
    process.exit(0);
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

if (require.main === module) {
  start().catch((e) => {
    console.error(JSON.stringify({ level: "fatal", msg: e.message, stack: e.stack }));
    process.exit(1);
  });
}

module.exports = { start, ...ALL };
