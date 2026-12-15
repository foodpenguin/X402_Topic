// src/workers/index.js
// 背景工作進程入口
//
// 可整批啟動，也可依 WORKERS 環境變數選擇性啟動：
//   WORKERS=outbox,expiry node src/workers
//
// outbox、expiry、reclaim、reconciliation、mandateReconciler 可多行程並行（PG 列鎖與唯一 opKey 保護）。
// providerProbe 也可以多行程並行：它只讀供應商的公開端點、寫 Redis 快取，多跑只是重複讀取。
// settlement、exitChallenger 與 cctpRelayer 共用送出者金鑰：同一把金鑰只應由一個行程使用
// （多行程不會造成重複扣款，但會互搶 nonce 而降低效率）。
// solverBot 使用 SOLVER_KEY（參考 Solver 自己的流動性）；未設定時不墊付，入金走標準路徑。
// gaslessRelayer（規格 v3 §13）在目標鏈同樣使用送出者金鑰；來源鏈的代送可另設 GASLESS_SOURCE_RELAYER_KEY。
// 多條來源鏈（規格 v3 §12.10）：cctpWatcher 每條來源鏈各一個迴圈；solverBot、gaslessRelayer 在同一個迴圈內依來源鏈分批，
// 一條來源鏈的 RPC 出錯只略過那一條。cctpRelayer 主要讀目標鏈與 Circle，來源鏈只用於少數的重組檢查（讀不到時不改狀態）。

"use strict";

const { config, validate } = require("../core/config");
const { getPrisma, disconnect } = require("../core/db");
const redis = require("../redis");
const signer = require("../signer");
const chain = require("../chain");
const { assertLedgerMatchesDeployment } = require("../core/deployment");

const outboxWorker = require("./outboxWorker");
const settlementPoster = require("./settlementPoster");
const expiryCron = require("./expiryCron");
const reconciliation = require("./reconciliation");
const mandateReconciler = require("./mandateReconciler");
const providerProbe = require("./providerProbe");
const reclaimCron = require("./reclaimCron");
const exitChallenger = require("./exitChallenger");
const cctpWatcher = require("./cctpWatcher");
const solverBot = require("./solverBot");
const cctpRelayer = require("./cctpRelayer");
const gaslessRelayer = require("./gaslessRelayer");
const crosschain = require("../crosschain");
const gasless = require("../gasless");

const ALL = {
  outbox: outboxWorker,
  settlement: settlementPoster,
  expiry: expiryCron,
  reconciliation,
  // 支出委託的已用額度對帳（規格 v3 §5.1）：只讀鏈、只動委託列，可多行程並行
  mandateReconciler,
  // 讀取供應商公開的付款設定（是否接受支出委託），只給供應商目錄顯示；不碰資金與鏈
  providerProbe,
  reclaim: reclaimCron,
  exitChallenger,
  // 跨鏈入金（規格 v3 §12）；未設定 CROSSCHAIN_MANIFEST 時不啟動
  cctpWatcher,
  solverBot,
  cctpRelayer,
  // Gasless 代送（規格 v3 §13）與 x402 exact 的代送；GASLESS_ENABLED、X402_EXACT_ENABLED 都沒開時不啟動
  gaslessRelayer,
};
const CROSSCHAIN_WORKERS = ["cctpWatcher", "solverBot", "cctpRelayer"];

async function start() {
  validate("worker");
  signer.init();
  await redis.initialize();
  await chain.verifyDeployment({ attestationSigner: signer.getAddresses().attestationSigner });
  await chain.loadParams();
  await assertLedgerMatchesDeployment(getPrisma());
  await crosschain.verifyDeployment();
  await gasless.verifyDeployment();

  const defaults = Object.keys(ALL).filter(
    (n) => (config.crosschain.enabled || !CROSSCHAIN_WORKERS.includes(n)) && (config.gasless.enabled || config.x402.exact.enabled || config.mandate.relay.enabled || n !== "gaslessRelayer")
  );
  const selected = (process.env.WORKERS || defaults.join(","))
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  const unknown = selected.filter((n) => !ALL[n]);
  if (unknown.length > 0) throw new Error(`未知的 worker: ${unknown.join(", ")}`);
  const disabled = selected.filter((n) => CROSSCHAIN_WORKERS.includes(n) && !config.crosschain.enabled);
  if (disabled.length > 0) throw new Error(`跨鏈未啟用（CROSSCHAIN_MANIFEST），無法啟動: ${disabled.join(", ")}`);
  // gaslessRelayer 也處理 exact 的代送與委託的登記／撤銷代送（規格 v3 §5.1）：三者都沒開才拒絕啟動
  if (selected.includes("gaslessRelayer") && !config.gasless.enabled && !config.x402.exact.enabled && !config.mandate.relay.enabled) {
    throw new Error("Gasless、exact 與委託代送都未啟用（GASLESS_ENABLED、X402_EXACT_ENABLED、MANDATE_RELAY_ENABLED），無法啟動 gaslessRelayer");
  }

  for (const name of selected) {
    // 不等待第一輪完成：某個 worker 的第一輪較久不應延後其他 worker 啟動。
    // 第一輪在啟動後不久就跑，不等滿一個間隔：停機期間累積的待結算憑證可能已接近結算期限
    ALL[name].start({ immediate: false, firstDelayMs: config.workers.firstRunDelayMs });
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
