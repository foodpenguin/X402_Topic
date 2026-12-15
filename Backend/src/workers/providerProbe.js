// src/workers/providerProbe.js
// 定期讀取各供應商公開的付款設定（/.well-known/settle402，見 providerPaymentInfo.probeUrls），記下是否接受委託憑證，
// 並一併算出最近一次以委託憑證收款的時間（一輪一次查詢，供應商目錄不必在每個公開請求裡掃憑證表）。
// 結果只給供應商目錄顯示（見 src/api/services/providerPaymentInfo.js），不參與任何資金判斷；
// 讀取失敗的供應商記為「沒有宣告資料」，目錄改依實際紀錄標示。多個行程同時執行只會重複讀取，沒有副作用。

"use strict";

const { config } = require("../core/config");
const { getPrisma } = require("../core/db");
const paymentInfo = require("../api/services/providerPaymentInfo");
const { makeLoop, log } = require("./loop");

/** 一輪最多讀幾個供應商（依質押由大到小）；同時進行的連線數 */
const MAX_PER_ROUND = 500;
const CONCURRENCY = 4;

async function runOnce(deps = {}) {
  const prisma = deps.prisma || getPrisma();
  const fetchInfo = deps.fetchPaymentInfo || paymentInfo.fetchPaymentInfo;
  const save = deps.save || paymentInfo.save;
  const history = deps.delegatedHistory || paymentInfo.delegatedHistory;
  const providers = await prisma.provider.findMany({
    where: { chainId: config.chain.chainId, isActive: true },
    select: { address: true, endpointUrl: true },
    orderBy: [{ stakeAmount: "desc" }, { address: "asc" }],
    take: MAX_PER_ROUND,
  });

  // 實際紀錄讀不到時這一輪照樣保存付款設定（紀錄記為沒有），不讓整輪失敗
  let paidAt = new Map();
  try {
    paidAt = await history(prisma, providers.map((p) => p.address));
  } catch (e) {
    log("error", "providerProbe", "history query failed", { error: e.message });
  }

  const counts = { supported: 0, unsupported: 0, failed: 0 };
  let next = 0;
  async function lane() {
    while (next < providers.length) {
      const p = providers[next++];
      const last = paidAt.get(p.address.toLowerCase()) ?? null;
      let result;
      try {
        const r = await fetchInfo(p);
        result = { declared: r.declared, error: null, lastDelegatedPaymentAt: last };
        counts[r.declared ? "supported" : "unsupported"]++;
      } catch (e) {
        result = { declared: null, error: e instanceof paymentInfo.ProbeError ? e.reason : "error", lastDelegatedPaymentAt: last };
        counts.failed++;
      }
      try {
        await save(p.address, result);
      } catch (e) {
        log("error", "providerProbe", "save failed", { provider: p.address, error: e.message });
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, providers.length) }, lane));
  log("info", "providerProbe", "round done", { providers: providers.length, ...counts });
  return { providers: providers.length, ...counts };
}

const loop = makeLoop("providerProbe", () => config.workers.providerProbe.intervalMs, () => runOnce());

module.exports = { ...loop, runOnce, MAX_PER_ROUND };
