// src/indexer/index.js
// Indexer 進程（規格 v3 §10；TASK-IX-01～IX-05）
//
// 每輪：
//   1. 取得 head 與 finality 區塊（預設 safe；RPC 不支援時記錄錯誤並停在原地，不降級為 latest，D20）。
//   2. 重組偵測：比對已保存的區塊 hash；不符時回溯到共同祖先，撤銷其後已套用的事件。
//   3. 取回 (scannedBlock, final] 的 log，逐筆在 PG 交易內套用（事件紀錄與業務效果同交易）。
//   4. 無法處理的事件：永久性錯誤立即記為死信；暫時性錯誤重試，超過次數後記為死信。
//      死信不阻擋後續事件（不會因一筆毒事件停擺），但 appliedBlock 停在最低死信之前，
//      且涉及的帳戶停止簽發與出金，直到死信被重試成功（scripts/dead-letters.js）。
//
// 進度語意：scannedBlock = 已取回 log 的最高區塊；appliedBlock = 其下沒有死信的最高區塊（見 status.js）。

"use strict";

const { config, validate } = require("../core/config");
const { getPrisma, disconnect, serializeBigInt } = require("../core/db");
const chain = require("../chain");
const handlers = require("./handlers");
const { assertLedgerMatchesDeployment } = require("../core/deployment");
const alerts = require("../core/alerts");
const { redactUrls } = require("../../sdk/common/redact");

const TX_OPTS = { timeout: 30000, maxWait: 10000 };

function stateId() {
  return `${config.chain.chainId}:${config.chain.contracts.vault.toLowerCase()}`;
}

function log(level, msg, extra = {}) {
  // 整行遮蔽網址：ethers 的錯誤訊息內嵌 requestUrl，而 RPC 網址帶有 API key。
  // 在這裡做一次就覆蓋這個元件的所有日誌，不必在每個 catch 各自處理。
  const line = redactUrls(JSON.stringify(serializeBigInt({ level, component: "indexer", msg, ...extra })));
  if (level === "error" || level === "alert") console.error(line);
  else console.log(line);
  if (level === "alert") alerts.notify(`indexer:${msg}`, { level, component: "indexer", msg, ...extra }); // BP-6；不等待
}

async function ensureState(prisma) {
  const id = stateId();
  let state = await prisma.indexerState.findUnique({ where: { id } });
  if (state) return state;
  // 起點必須明確：部署 manifest 的 deployBlock 或 INDEXER_START_BLOCK。不會自動從最新區塊開始（TASK-IX-05）。
  const start = config.indexer.startBlock ?? config.chain.deployBlock;
  if (start === null || start === undefined) throw new Error("Indexer 起始區塊未設定");
  state = await prisma.indexerState.create({
    data: {
      id,
      chainId: config.chain.chainId,
      startBlock: BigInt(start),
      scannedBlock: BigInt(start) - 1n,
      finality: config.indexer.finality,
    },
  });
  log("info", "indexer state initialised", { startBlock: start });
  return state;
}

// 暫時性失敗的重試計數（行程內；重啟後重新計數，只會多試幾次）
const _attempts = new Map();

/**
 * 處理單一 log
 * @returns {Promise<'applied'|'skipped'|'dead'|'retry'>}
 */
async function processLog(prisma, rawLog, header) {
  const chainId = config.chain.chainId;
  const key = { chainId_blockHash_logIndex: { chainId, blockHash: rawLog.blockHash, logIndex: rawLog.index } };
  const decoded = handlers.decode(rawLog);
  const base = {
    chainId,
    txHash: rawLog.transactionHash,
    logIndex: rawLog.index,
    blockNumber: BigInt(rawLog.blockNumber),
    blockHash: rawLog.blockHash,
    contract: rawLog.address,
  };

  // 重試時必須沿用本次嘗試的世代（gen）：重組後再次出現的事件，其舊世代的 opKey 已被使用
  let genUsed = 0;
  const markDead = async (error) => {
    // 無法解碼的事件不知道涉及誰："*" 使所有帳戶的資金操作停止（guards.assertAccountOperable）。
    // 不只 Vault：ExitManager、Registry、Dispute 的事件雖然不改變帳本，Gateway 卻依它們的鏡像判斷能否簽發
    // （例如 ExitRequested 解碼失敗時，Gateway 看不到這筆 Exit 而繼續簽發；FIX_PLAN BP-8）。
    // 可解碼的事件以其中出現的地址為受影響帳戶（例如 Exit 的鏡像缺漏時，該帳戶不得繼續簽發）。
    // Solver 合約例外：它的事件只是跨鏈流程的鏡像，入帳與否完全由 Vault 的事件決定；
    // 而且事件中的受益人由送出交易的人任意指定，不能讓它成為阻擋他人資金操作的手段。
    const contractName = handlers.contractNameOf(rawLog.address);
    const unknownAccounts = contractName === "solver" ? [] : ["*"];
    const deadAccounts = (d) => (contractName === "solver" ? [] : d.accounts);
    const data = {
      ...base,
      eventName: decoded ? decoded.name : "UNKNOWN",
      status: "DEAD",
      args: decoded ? { decoded: decoded.args, gen: genUsed } : {},
      topics: [...rawLog.topics],
      data: rawLog.data,
      accounts: decoded ? deadAccounts(decoded) : unknownAccounts,
      error: String(error).split(String.fromCharCode(0)).join("").slice(0, 2000),
    };
    await prisma.processedEvent.upsert({
      where: key,
      create: data,
      update: { status: "DEAD", error: data.error, args: data.args, accounts: data.accounts, attempts: { increment: 1 } },
    });
    log("alert", "event dead-lettered", { ...base, eventName: data.eventName, error: data.error });
    return "dead";
  };

  if (!decoded) return markDead("undecodable log from a watched contract");

  try {
    return await prisma.$transaction(async (tx) => {
      const existing = await tx.processedEvent.findUnique({ where: key });
      if (existing && (existing.status === "APPLIED" || existing.status === "DEAD")) return "skipped";

      // REVERTED 的事件再次出現（鏈重組回原區塊）：以新的世代重新套用
      const gen = existing ? Number(existing.args?.gen ?? 0) + 1 : 0;
      genUsed = gen;
      const result = await handlers.apply(tx, {
        chainId,
        contract: decoded.contract,
        name: decoded.name,
        args: decoded.args,
        address: rawLog.address,
        txHash: rawLog.transactionHash,
        logIndex: rawLog.index,
        blockNumber: rawLog.blockNumber,
        blockHash: rawLog.blockHash,
        timestamp: header.timestamp,
        gen,
      });
      const data = {
        ...base,
        eventName: decoded.name,
        status: "APPLIED",
        args: { decoded: decoded.args, opKeys: result.opKeys, undo: result.undo, gen, timestamp: header.timestamp },
        accounts: decoded.accounts,
        error: null,
      };
      if (existing) await tx.processedEvent.update({ where: { id: existing.id }, data });
      else await tx.processedEvent.create({ data });
      return "applied";
    }, TX_OPTS);
  } catch (e) {
    if (e.permanent) return markDead(e.message);
    const k = `${rawLog.blockHash}:${rawLog.index}`;
    const n = (_attempts.get(k) || 0) + 1;
    _attempts.set(k, n);
    log("error", "event handler failed", { ...base, eventName: decoded.name, attempt: n, error: e.message });
    if (n >= config.indexer.maxAttempts) {
      _attempts.delete(k);
      return markDead(`transient failure x${n}: ${e.message}`);
    }
    return "retry";
  }
}

/**
 * 重組偵測與撤銷
 * @returns {Promise<number|null>} 撤銷後的共同祖先區塊；沒有重組時為 null
 */
async function handleReorg(prisma, provider) {
  const chainId = config.chain.chainId;
  const last = await prisma.indexedBlock.findFirst({ where: { chainId }, orderBy: { number: "desc" } });
  if (!last) return null;
  // RPC 回傳 null（節點落後、負載平衡到另一個節點）是「不知道」，不是雜湊不符：這一輪不撤銷任何事件，下一輪再試（FIX_PLAN B-3）
  const tip = await provider.getBlock(Number(last.number));
  if (!tip) throw new Error(`rpc: block ${last.number} unavailable (the node returned null); not treating it as a reorg`);
  if (tip.hash === last.hash) return null;

  const stored = await prisma.indexedBlock.findMany({
    where: { chainId },
    orderBy: { number: "desc" },
    take: config.indexer.reorgWindow,
  });
  let ancestor = null;
  for (const b of stored) {
    const onChain = await provider.getBlock(Number(b.number));
    // 祖先搜尋途中拿不到區塊同樣中止：略過它可能把共同祖先找得太早，撤銷不該撤銷的事件
    if (!onChain) throw new Error(`rpc: block ${b.number} unavailable while searching for the common ancestor; retrying next round`);
    if (onChain.hash === b.hash) {
      ancestor = b.number;
      break;
    }
  }
  if (ancestor === null) {
    const state = await prisma.indexerState.findUnique({ where: { id: stateId() } });
    const oldest = stored[stored.length - 1].number;
    if (oldest > state.startBlock) {
      // 超出保存範圍的深度重組：不猜測，停止並要求人工處理
      throw new Error(`重組深度超過已保存的區塊範圍（最舊 ${oldest}）；需人工確認後重建`);
    }
    ancestor = state.startBlock - 1n;
  }

  const reverted = await prisma.$transaction(async (tx) => {
    const events = await tx.processedEvent.findMany({
      where: { chainId, blockNumber: { gt: ancestor }, status: { in: ["APPLIED", "DEAD"] } },
      orderBy: [{ blockNumber: "desc" }, { logIndex: "desc" }],
    });
    for (const ev of events) {
      if (ev.status === "APPLIED") await handlers.revert(tx, ev.args || {});
      await tx.processedEvent.update({ where: { id: ev.id }, data: { status: "REVERTED" } });
    }
    await tx.indexedBlock.deleteMany({ where: { chainId, number: { gt: ancestor } } });
    await tx.indexerState.update({
      where: { id: stateId() },
      data: { scannedBlock: ancestor, reorgCount: { increment: 1 } },
    });
    return events.length;
  }, { timeout: 120000, maxWait: 10000 });

  log("alert", "chain reorg handled", { ancestor, revertedEvents: reverted, staleTip: last.number });
  return Number(ancestor);
}

/**
 * 執行一輪掃描
 * @returns {Promise<{from?:number,to?:number,applied?:number,dead?:number,idle?:boolean,retry?:boolean,error?:string}>}
 */
async function tick() {
  const prisma = getPrisma();
  // 這一輪的掃描端點：finality、重組檢查、getLogs、區塊標頭全部問同一個節點，
  // 所以範圍上限 `to` 不會超過這個節點自己的 safe，節點不會被要求回答它還沒有的區塊（src/chain/scanEndpoints.js）。
  // 這個端點在本輪出 RPC 錯誤就冷卻，下一輪改用下一個端點。事件處理（processLog）若需要讀鏈，仍走 chain.* 的主要端點。
  const scan = chain.pickScanEndpoint();
  const provider = scan ? scan.provider : null;
  let state = await ensureState(prisma);

  let fin;
  try {
    fin = await chain.getFinalityBlocks(provider);
  } catch (e) {
    chain.markScanFailure(scan);
    // lastError 會由 GET /v1/health 與 GET /v1/meta 原樣回傳，所以寫入前就遮蔽網址，不是只在輸出端補
    await prisma.indexerState.update({ where: { id: state.id }, data: { lastError: redactUrls(`finality: ${e.message}`).slice(0, 500) } });
    log("error", "finality block unavailable", { endpoint: scan ? scan.index : null, error: e.message });
    return { idle: true, error: e.message };
  }

  try {
    const ancestor = await handleReorg(prisma, provider);
    if (ancestor !== null) state = await prisma.indexerState.findUnique({ where: { id: state.id } });
  } catch (e) {
    // 拿不到區塊是 RPC 的問題（下一輪再試）；其餘是重組處理本身失敗（例如深度超過保存範圍），需要人工處理
    const rpc = /^rpc: /.test(e.message);
    if (rpc) chain.markScanFailure(scan);
    await prisma.indexerState.update({ where: { id: state.id }, data: { lastError: redactUrls(rpc ? e.message : `reorg: ${e.message}`).slice(0, 500) } });
    log(rpc ? "error" : "alert", rpc ? "block unavailable during reorg check; retrying next round" : "reorg handling failed", { error: e.message });
    return { idle: true, error: e.message };
  }

  const from = Number(state.scannedBlock) + 1;
  const to = Math.min(fin.final, from + config.indexer.maxRange - 1);
  const progress = { headBlock: BigInt(fin.head), safeBlock: BigInt(fin.final), finality: config.indexer.finality };
  if (to < from) {
    await prisma.indexerState.update({ where: { id: state.id }, data: { ...progress, lastError: null } });
    return { idle: true };
  }

  let logs;
  const headers = new Map();
  try {
    logs = await provider.getLogs({ address: handlers.watchedAddresses(), fromBlock: from, toBlock: to });
    logs.sort((a, b) => a.blockNumber - b.blockNumber || a.index - b.index);
    for (const n of new Set([...logs.map((l) => l.blockNumber), to])) {
      const h = await provider.getBlock(n);
      if (!h) throw new Error(`block ${n} not available`);
      headers.set(n, h);
    }
    // log 與區塊標頭必須屬於同一條鏈（兩次 RPC 之間發生重組時放棄本輪）
    for (const l of logs) {
      if (headers.get(l.blockNumber).hash !== l.blockHash) {
        throw Object.assign(new Error(`block ${l.blockNumber} changed during scan`), { changedDuringScan: true });
      }
    }
  } catch (e) {
    // 兩次讀取之間的重組（blockHash 不一致）不是端點的問題，不冷卻；其餘都是這個端點的 RPC 錯誤
    if (!e.changedDuringScan) chain.markScanFailure(scan);
    await prisma.indexerState.update({ where: { id: state.id }, data: { ...progress, lastError: redactUrls(`rpc: ${e.message}`).slice(0, 500) } });
    log("error", "log fetch failed", { from, to, endpoint: scan ? scan.index : null, error: e.message });
    return { idle: true, error: e.message };
  }

  let applied = 0;
  let dead = 0;
  for (const l of logs) {
    let r;
    try {
      r = await processLog(prisma, l, headers.get(l.blockNumber));
    } catch (e) {
      log("alert", "event could not be processed or recorded", { txHash: l.transactionHash, logIndex: l.index, error: e.message });
      r = "retry";
    }
    if (r === "retry") {
      // 不推進 scannedBlock；下一輪重掃同一範圍（已套用的事件會被略過）
      await prisma.indexerState.update({ where: { id: state.id }, data: { ...progress, lastError: "handler retry pending" } });
      return { from, to, applied, dead, retry: true };
    }
    if (r === "applied") applied++;
    if (r === "dead") dead++;
  }

  await prisma.$transaction(async (tx) => {
    for (const h of headers.values()) {
      const row = { hash: h.hash, parentHash: h.parentHash, timestamp: BigInt(h.timestamp) };
      await tx.indexedBlock.upsert({
        where: { chainId_number: { chainId: config.chain.chainId, number: BigInt(h.number) } },
        create: { chainId: config.chain.chainId, number: BigInt(h.number), ...row },
        update: row,
      });
    }
    // 只保留重組偵測需要的範圍
    await tx.indexedBlock.deleteMany({
      where: { chainId: config.chain.chainId, number: { lt: BigInt(to - config.indexer.reorgWindow) } },
    });
    await tx.indexerState.update({ where: { id: state.id }, data: { ...progress, scannedBlock: BigInt(to), lastError: null } });
  });

  if (logs.length > 0) log("info", "range scanned", { from, to, events: logs.length, applied, dead });
  return { from, to, applied, dead };
}

/**
 * 重試一筆死信（營運工具與 admin 端點使用）
 * @returns {Promise<{ok:boolean, error?:string}>}
 */
async function retryDead(id) {
  const prisma = getPrisma();
  const row = await prisma.processedEvent.findUnique({ where: { id: BigInt(id) } });
  if (!row || row.status !== "DEAD") return { ok: false, error: "not a dead-lettered event" };
  const rawLog = {
    address: row.contract,
    topics: row.topics || [],
    data: row.data || "0x",
    blockNumber: Number(row.blockNumber),
    blockHash: row.blockHash,
    transactionHash: row.txHash,
    index: row.logIndex,
  };
  const decoded = handlers.decode(rawLog);
  if (!decoded) return { ok: false, error: "still undecodable" };
  // 核對這個區塊仍是正規鏈的一部分（比對 blockHash）。營運工具、低頻：直接問主要端點
  const header = await chain.getProvider().getBlock(Number(row.blockNumber));
  if (!header || header.hash !== row.blockHash) return { ok: false, error: "block no longer canonical" };

  try {
    await prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRawUnsafe(`SELECT "status"::text AS status FROM "ProcessedEvent" WHERE "id" = $1 FOR UPDATE`, row.id);
      if (locked[0].status !== "DEAD") throw new handlers.PermanentEventError("already handled");
      const gen = Number(row.args?.gen ?? 0);
      const result = await handlers.apply(tx, {
        chainId: row.chainId,
        contract: decoded.contract,
        name: decoded.name,
        args: decoded.args,
        address: row.contract,
        txHash: row.txHash,
        logIndex: row.logIndex,
        blockNumber: Number(row.blockNumber),
        blockHash: row.blockHash,
        timestamp: header.timestamp,
        gen,
      });
      await tx.processedEvent.update({
        where: { id: row.id },
        data: {
          status: "APPLIED",
          eventName: decoded.name,
          args: { decoded: decoded.args, opKeys: result.opKeys, undo: result.undo, gen, timestamp: header.timestamp },
          accounts: decoded.accounts,
          error: null,
          attempts: { increment: 1 },
        },
      });
    }, TX_OPTS);
    log("info", "dead letter applied", { id: String(id) });
    return { ok: true };
  } catch (e) {
    await prisma.processedEvent.update({
      where: { id: row.id },
      data: { error: redactUrls(e.message).slice(0, 2000), attempts: { increment: 1 } },
    });
    return { ok: false, error: redactUrls(e.message) };
  }
}

let _running = false;
let _stop = false;

async function start() {
  validate("indexer");
  await chain.verifyDeployment();
  await chain.loadParams();
  await assertLedgerMatchesDeployment(getPrisma());
  _running = true;
  log("info", "indexer started", { chainId: config.chain.chainId, finality: config.indexer.finality });
  while (!_stop) {
    let r = {};
    try {
      r = await tick();
    } catch (e) {
      log("error", "tick failed", { error: e.message, stack: e.stack });
    }
    // 還有積壓時立即續掃；否則等待下一輪
    const busy = r.to !== undefined && !r.retry && r.to - r.from + 1 >= config.indexer.maxRange;
    if (!busy) await new Promise((res) => setTimeout(res, config.indexer.pollMs));
  }
  _running = false;
}

async function stop() {
  _stop = true;
  while (_running) await new Promise((res) => setTimeout(res, 50));
}

if (require.main === module) {
  const shutdown = async () => {
    await stop();
    await disconnect();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  start().catch((e) => {
    console.error(JSON.stringify({ level: "fatal", component: "indexer", msg: e.message, stack: e.stack }));
    process.exit(1);
  });
}

module.exports = { tick, start, stop, retryDead, processLog, handleReorg, stateId };
