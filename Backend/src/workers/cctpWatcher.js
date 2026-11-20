// src/workers/cctpWatcher.js
// 來源鏈監看（規格 v3 §12、§12.10）：掃描每條來源鏈 TokenMessengerV2 的 DepositForBurn，
// 把指向本部署 Solver 合約的燒毀寫入 CrossChainDeposit。
//
// 每條來源鏈各自一個迴圈、各自一個游標（CrossChainCursor 的 id 為 "<來源 chainId>:<solver>"）：
// 一條來源鏈的 RPC 出錯或沒有回應時，只有那一條停在原地，其他來源鏈照常掃描。
// 只掃到 head − 該鏈的確認數：未達確認數的燒毀由 POST /crosschain/deposits 以交易雜湊登記（同一個唯一鍵，不會重複）。
// 這裡不動帳本，也不送任何交易。來源鏈 RPC 失敗時進度停在原地，下一輪重試。
// 啟動時沒有通過核對的來源鏈（RPC 讀不到；見 crosschain/readiness.js）在核對通過前不掃描。

"use strict";

const { config } = require("../core/config");
const { getPrisma } = require("../core/db");
const { makeLoop, log } = require("./loop");
const { shortMessage } = require("../../sdk/common/redact");
const crosschain = require("../crosschain");
const cctp = require("../crosschain/cctp");

const MAX_RANGES_PER_RUN = 20;

async function ensureCursor(prisma, src) {
  const id = crosschain.cursorId(src.chainId);
  const existing = await prisma.crossChainCursor.findUnique({ where: { id } });
  if (existing) return existing;
  const start = src.startBlock;
  if (start === null || start === undefined) throw new Error(`${src.envPrefix}START_BLOCK 未設定`);
  return prisma.crossChainCursor.create({
    data: { id, sourceChainId: src.chainId, startBlock: BigInt(start), scannedBlock: BigInt(start) - 1n },
  });
}

/** 掃描一條來源鏈 */
async function runSource(src) {
  const prisma = getPrisma();
  if (!(await crosschain.ensureSource(src.chainId))) {
    const st = crosschain.sourceState(src.chainId);
    return { chainId: src.chainId, skipped: true, status: st.status, error: st.reason, found: 0 };
  }
  // 純掃描（區塊高度、getLogs、區塊時間）：這一輪固定問同一個節點，所以 target 不會超過該節點自己的 head，
  // 節點不會被要求回答它還沒有的區塊（src/chain/scanEndpoints.js）。出 RPC 錯誤就冷卻這個端點，下一輪換下一個。
  const scan = crosschain.pickSourceScanEndpoint(src.chainId);
  const provider = scan.provider;
  // 只把 RPC 呼叫的錯誤算在端點頭上；寫 DB 的錯誤不換端點
  const rpc = (p) => p.catch((e) => { throw Object.assign(e, { scanRpc: true }); });
  const cursor = await ensureCursor(prisma, src);
  const out = { chainId: src.chainId, scannedTo: Number(cursor.scannedBlock), found: 0, head: null };

  let head;
  try {
    head = await provider.getBlockNumber();
  } catch (e) {
    crosschain.markSourceScanFailure(src.chainId, scan);
    // lastError 會由 GET /v1/meta 的 crosschain.sources[].watcher 原樣回傳：寫入前先遮蔽網址
    await prisma.crossChainCursor.update({ where: { id: cursor.id }, data: { lastError: shortMessage(e).slice(0, 500) } });
    return { ...out, error: shortMessage(e) };
  }
  out.head = head;
  const target = head - src.confirmations;
  let scanned = Number(cursor.scannedBlock);

  try {
    for (let i = 0; i < MAX_RANGES_PER_RUN && scanned < target; i++) {
      const from = scanned + 1;
      const to = Math.min(target, from + src.maxRange - 1);
      const logs = await rpc(provider.getLogs({
        address: src.tokenMessenger,
        topics: [cctp.DEPOSIT_FOR_BURN_TOPIC],
        fromBlock: from,
        toBlock: to,
      }));
      const parsed = logs.map((l) => cctp.parseDepositLog(l, src));
      // 經 SourceRouter 的燒毀：同一段區塊內 Router 的 Burned 事件帶有實際付款人
      if (src.router && parsed.some(Boolean)) {
        const routerLogs = await rpc(provider.getLogs({
          address: src.router.address,
          topics: [cctp.ROUTER_BURNED_TOPIC],
          fromBlock: from,
          toBlock: to,
        }));
        cctp.attachPayers(parsed.filter(Boolean), routerLogs, src);
      }
      const timestamps = new Map();
      for (let k = 0; k < logs.length; k++) {
        const l = logs[k];
        const d = parsed[k];
        if (!d) continue;
        if (!timestamps.has(l.blockNumber)) {
          const b = await rpc(provider.getBlock(l.blockNumber));
          timestamps.set(l.blockNumber, b ? b.timestamp : null);
        }
        await crosschain.upsertDeposit(prisma, d, timestamps.get(l.blockNumber));
        out.found++;
      }
      scanned = to;
      await prisma.crossChainCursor.update({
        where: { id: cursor.id },
        data: { scannedBlock: BigInt(scanned), headBlock: BigInt(head), lastError: null },
      });
    }
    if (scanned >= target) {
      // 沒有新區塊可掃時仍更新 head，讓 API 能算出確認數
      await prisma.crossChainCursor.update({ where: { id: cursor.id }, data: { headBlock: BigInt(head), lastError: null } });
    }
  } catch (e) {
    if (e.scanRpc) crosschain.markSourceScanFailure(src.chainId, scan);
    await prisma.crossChainCursor.update({
      where: { id: cursor.id },
      data: { scannedBlock: BigInt(scanned), headBlock: BigInt(head), lastError: shortMessage(e).slice(0, 500) },
    });
    log("error", "cctp-watcher", "source scan failed; will retry", { chainId: src.chainId, from: scanned + 1, endpoint: scan.index, error: shortMessage(e) });
    return { ...out, scannedTo: scanned, error: shortMessage(e) };
  }
  out.scannedTo = scanned;
  if (out.found > 0) log("info", "cctp-watcher", "burns detected", { chainId: src.chainId, count: out.found, scannedTo: scanned });
  return out;
}

/**
 * 掃描全部來源鏈一輪（各自獨立；一條拋錯不影響其他條）。
 * 回傳：只有一條來源鏈時為該條的結果（與單一來源時的格式相同）；多條時 found 為合計、
 * error 為各條錯誤的摘要（沒有錯誤時不出現），各條的結果在 bySource。
 */
async function runOnce() {
  if (!crosschain.enabled()) return { disabled: true };
  const list = crosschain.sources();
  const results = await Promise.all(
    list.map((src) =>
      runSource(src).catch((e) => {
        log("error", "cctp-watcher", "run failed", { chainId: src.chainId, error: e.message });
        return { chainId: src.chainId, found: 0, error: e.message };
      })
    )
  );
  const bySource = Object.fromEntries(results.map((r) => [r.chainId, r]));
  if (results.length === 1) return { ...results[0], bySource };
  const errors = results.filter((r) => r.error).map((r) => `${r.chainId}: ${r.error}`);
  return { found: results.reduce((n, r) => n + (r.found || 0), 0), ...(errors.length ? { error: errors.join("; ") } : {}), bySource };
}

// 每條來源鏈一個迴圈：一條的 RPC 沒有回應時，不會延後其他條的下一輪
function _loops() {
  if (!_loops.cache) {
    _loops.cache = crosschain.enabled()
      ? crosschain.sources().map((src) => makeLoop(`cctpWatcher:${src.chainId}`, () => config.crosschain.watcherPollMs, () => runSource(src)))
      : [];
  }
  return _loops.cache;
}

module.exports = {
  name: "cctpWatcher",
  runOnce,
  runSource,
  async start(opts) {
    await Promise.all(_loops().map((l) => l.start(opts)));
  },
  async stop() {
    await Promise.all(_loops().map((l) => l.stop()));
  },
};
