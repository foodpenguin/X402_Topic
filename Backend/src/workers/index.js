// src/workers/index.js
// 背景工作進程入口
//
// 可整批啟動，也可依 WORKERS 環境變數選擇性啟動：
//   WORKERS=outbox,expiry node src/workers
//
// outbox、expiry、reclaim、reconciliation 可多行程並行（PG 列鎖與唯一 opKey 保護）。
// settlement 與 exitChallenger 共用送出者金鑰：同一把金鑰只應由一個行程使用
// （多行程不會造成重複扣款，但會互搶 nonce 而降低效率）。

"use strict";

const { validate } = require("../core/config");
const { disconnect } = require("../core/db");
const redis = require("../redis");
const signer = require("../signer");
const chain = require("../chain");
const { getPrisma } = require("../core/db");
const { assertLedgerMatchesDeployment } = require("../core/deployment");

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
  await chain.verifyDeployment({ attestationSigner: signer.getAddresses().attestationSigner });
  await chain.loadParams();
  await assertLedgerMatchesDeployment(getPrisma());

  const selected = (process.env.WORKERS || Object.keys(ALL).join(","))
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  const unknown = selected.filter((n) => !ALL[n]);
  if (unknown.length > 0) throw new Error(`未知的 worker: ${unknown.join(", ")}`);

  for (const name of selected) {
    // 不等待第一輪完成：某個 worker 的第一輪較久不應延後其他 worker 啟動
    ALL[name].start({ immediate: false });
  }
  console.log(JSON.stringify({ level: "info", msg: "workers started", workers: selected, sender: signer.getAddresses().sender }));

  const shutdown = async (sig) => {
    console.log(JSON.stringify({ level: "info", msg: `received ${sig}, stopping workers` }));
    await Promise.all(selected.map((name) => ALL[name].stop()));
    await disconnect();
    await redis.close();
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
