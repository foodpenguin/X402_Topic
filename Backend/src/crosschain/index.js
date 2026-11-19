// src/crosschain/index.js
// 跨鏈入金的鏈上存取、啟動核對與資料寫入（規格 v3 §12）。
//
// 帳本原則不變：這裡的資料表只追蹤流程。使用者餘額只由 Indexer 套用 Vault 的 Deposit 事件而增加，
// 本模組的任何程式都不寫 Account／LedgerOp。
//
// 與 src/chain 相同的約定：鏈上讀取在錯誤時回傳 null（未知），呼叫端遇到 null 只重查、不改狀態。

"use strict";

const { ethers } = require("ethers");
const { config } = require("../core/config");
const chain = require("../chain");
const abis = require("../chain/abis");
const cctp = require("./cctp");
const { makeReadiness, SourceMismatch } = require("./readiness");
const { shortMessage } = require("../../sdk/common/redact");

// 與目標鏈相同的分工（見 src/chain/index.js 檔頭）：
//   getSourceProvider()      主要端點的單一 JsonRpcProvider：代送燒毀、Solver 讀取、部署核對
//   pickSourceScanEndpoint() 只給跨鏈監看（cctpWatcher）的區塊掃描：每一輪固定用同一個端點，
//                            出 RPC 錯誤就以 markSourceScanFailure() 冷卻、下一輪換下一個（src/chain/scanEndpoints.js）
const { ScanEndpoints } = require("../chain/scanEndpoints");
const _sourceProviders = new Map(); // chainId → 主要端點的 provider
const _sourceScans = new Map(); // chainId → ScanEndpoints
// chainId → [{ url, provider }]：各端點自己的 JsonRpcProvider，核對 chainId 時逐一問節點
const _sourceEndpoints = new Map();
let _solverWallet = null;

function enabled() {
  return config.crosschain.enabled;
}

/** 設定的來源鏈清單（規格 v3 §12.10）；順序即設定順序 */
function sources() {
  return config.crosschain.sources;
}

/** 依 chainId 取來源鏈設定；不是已設定的來源鏈時為 null */
function getSource(chainId) {
  if (chainId === undefined || chainId === null || chainId === "") return null;
  const id = Number(chainId);
  return config.crosschain.sources.find((s) => s.chainId === id) || null;
}

/** 依 domain 取來源鏈設定 */
function sourceByDomain(domain) {
  return config.crosschain.sources.find((s) => s.domain === Number(domain)) || null;
}

/** chainId 省略時用第一條來源鏈（只有一條時的預設；舊呼叫端的相容） */
function _src(chainId) {
  if (chainId === undefined || chainId === null) return config.crosschain.sources[0] || null;
  return getSource(chainId);
}

/** 一條來源鏈的每個端點：[{ url, provider }]（第一個是主要端點） */
function getSourceEndpoints(chainId) {
  const s = _src(chainId);
  if (!s || !s.rpcUrl) return [];
  if (!_sourceEndpoints.has(s.chainId)) {
    // 單一請求設逾時：一條來源鏈的節點沒有回應時，不讓它把同一輪其他來源鏈的處理拖住太久
    const one = (url) => {
      const req = new ethers.FetchRequest(url);
      req.timeout = config.crosschain.sourceRpcTimeoutMs;
      return new ethers.JsonRpcProvider(req, s.chainId, {
        staticNetwork: true,
        cacheTimeout: config.chain.rpcCacheMs,
        batchMaxCount: config.chain.rpcBatchMax,
      });
    };
    const urls = s.rpcUrls && s.rpcUrls.length ? s.rpcUrls : [s.rpcUrl];
    _sourceEndpoints.set(
      s.chainId,
      urls.map((url) => ({ url, provider: one(url) }))
    );
  }
  return _sourceEndpoints.get(s.chainId);
}

/** 主要端點的單一 JsonRpcProvider（代送燒毀、Solver、部署核對） */
function getSourceProvider(chainId) {
  const s = _src(chainId);
  if (!s || !s.rpcUrl) return null;
  if (!_sourceProviders.has(s.chainId)) _sourceProviders.set(s.chainId, getSourceEndpoints(s.chainId)[0].provider);
  return _sourceProviders.get(s.chainId);
}

function _sourceScan(chainId) {
  const s = _src(chainId);
  if (!s || !s.rpcUrl) return null;
  if (!_sourceScans.has(s.chainId)) {
    _sourceScans.set(s.chainId, new ScanEndpoints(() => getSourceEndpoints(s.chainId), { cooldownMs: config.chain.rpcScanCooldownMs }));
  }
  return _sourceScans.get(s.chainId);
}

/**
 * 跨鏈監看的區塊掃描用：這一輪要用的端點 { index, provider, url }。一輪內的 head、getLogs、
 * 區塊時間都必須用同一個 provider（理由見 src/chain/scanEndpoints.js）。沒有設定 RPC 時為 null。
 */
function pickSourceScanEndpoint(chainId) {
  const scan = _sourceScan(chainId);
  return scan ? scan.pick() : null;
}

/** 這一輪用的端點出了 RPC 錯誤：冷卻，下一輪改用下一個端點 */
function markSourceScanFailure(chainId, picked) {
  const scan = _sourceScan(chainId);
  if (scan) scan.fail(picked);
}

/** 測試用：更換 RPC 或設定後重建連線 */
function reset() {
  for (const eps of _sourceEndpoints.values()) for (const e of eps) e.provider.destroy();
  _sourceProviders.clear();
  _sourceScans.clear();
  _sourceEndpoints.clear();
  _solverWallet = null;
  _fees = null;
  readiness.reset();
  cctp.resetCaches();
}

function getSolver(runner) {
  const p = runner || chain.getProvider();
  if (!p || !config.crosschain.solver) return null;
  return new ethers.Contract(config.crosschain.solver, abis.SOLVER_ABI, p);
}

function getMessageTransmitter() {
  const p = chain.getProvider();
  if (!p) return null;
  return new ethers.Contract(config.crosschain.messageTransmitter, cctp.MESSAGE_TRANSMITTER_ABI, p);
}

/** 參考 Solver 的錢包（目標鏈）；未設定 SOLVER_KEY 時為 null */
function getSolverWallet() {
  if (!config.crosschain.solverKey) return null;
  if (!_solverWallet) _solverWallet = new ethers.Wallet(config.crosschain.solverKey, chain.getProvider());
  return _solverWallet;
}

function getSolverAddress() {
  return config.crosschain.solverKey ? new ethers.Wallet(config.crosschain.solverKey).address : null;
}

async function _read(fn, call) {
  try {
    return await call();
  } catch (e) {
    console.error(JSON.stringify({ level: "error", type: "crosschain_read_failed", fn, error: shortMessage(e) }));
    return null;
  }
}

/** CCTP nonce 是否已被使用：true／false／null（未知） */
function isNonceUsed(nonce) {
  return _read("usedNonces", async () => (await getMessageTransmitter().usedNonces(nonce)) !== 0n);
}

/** 鏈上的 intent 紀錄：{solver, outlay, state}（state：0 NONE、1 FRONTED、2 SETTLED、3 DIRECT）；未知為 null */
function getIntent(intentId) {
  return _read("getIntent", async () => {
    const r = await getSolver().getIntent(intentId);
    return { solver: r.solver, outlay: BigInt(r.outlay), state: Number(r.state) };
  });
}

const INTENT_STATE = { NONE: 0, FRONTED: 1, SETTLED: 2, DIRECT: 3 };

let _fees = null;
/** 合約上的費率（短暫快取）；未知為 null */
async function getFees() {
  if (_fees && Date.now() - _fees.at < 30000) return _fees.value;
  const v = await _read("getFees", async () => {
    const [platformFeeBps, solverSpreadBps] = await getSolver().getFees();
    return { platformFeeBps: Number(platformFeeBps), solverSpreadBps: Number(solverSpreadBps) };
  });
  if (v) _fees = { at: Date.now(), value: v };
  return v;
}

/** 參考 Solver 的鏈上狀態；未設定或未知時為 null */
function getSolverInfo(address) {
  return _read("getSolverInfo", async () => {
    const r = await getSolver().getSolverInfo(address);
    return { isAuthorized: r.isAuthorized, liquidity: BigInt(r.liquidity), pending: BigInt(r.pending) };
  });
}

/**
 * 一條來源鏈的鏈上核對（只讀該來源鏈的 RPC）：chainId、USDC 與 TokenMessenger 有合約、該鏈回報的 CCTP domain。
 * 不一致時拋 SourceMismatch；RPC 錯誤直接拋出（由 readiness 記為 unverified 並稍後重試）。
 */
async function verifySourceChain(chainId) {
  const s = getSource(chainId);
  if (!s) throw new SourceMismatch([`來源鏈 ${chainId} 不在設定中`]);
  const source = getSourceProvider(s.chainId);
  const problems = [];
  // 每個端點各自核對 chainId（規則同 chain.verifyDeployment）：
  //   - 任何端點讀得到但是錯的鏈 → SourceMismatch（這條來源鏈不使用）
  //   - 主要端點讀不到 → 拋出 RPC 錯誤，由 readiness 記為 unverified 並稍後重試（與單一端點時相同）：
  //     代送燒毀與 Solver 只用主要端點
  //   - 備援端點讀不到 → 只記警告，不擋
  const ids = await chain.checkEndpointChainIds(getSourceEndpoints(s.chainId), s.chainId);
  const primary = ids.results[0];
  if (ids.wrong.length === 0 && primary.status === "unreachable") {
    throw new Error(`來源鏈 ${s.chainId} 的主要 RPC 端點（${s.envPrefix}RPC_URL：${primary.label}）無法使用：${primary.error}`);
  }
  for (const r of ids.unreachable) {
    console.error(JSON.stringify({ level: "warn", type: "source_rpc_fallback_unreachable", chainId: s.chainId, endpoint: r.label, error: r.error }));
  }
  if (ids.wrong.length > 0) {
    problems.push(
      `來源鏈 RPC（${s.envPrefix}RPC_URL／${s.envPrefix}RPC_URL_FALLBACKS）回報的 chainId 與設定 (${s.chainId}) 不一致：` +
        ids.wrong.map((r) => `${r.label}=${r.chainId}`).join("、")
    );
  } else {
    if ((await source.getCode(s.usdc)) === "0x") problems.push(`來源鏈 ${s.chainId} 的 USDC ${s.usdc} 沒有合約`);
    if ((await source.getCode(s.tokenMessenger)) === "0x") {
      problems.push(`來源鏈 ${s.chainId} 的 TokenMessenger ${s.tokenMessenger} 沒有合約`);
    } else {
      // Circle 的合約在各 EVM 鏈位址相同：只核對位址不足以確認「這條 RPC 就是設定所說的來源 domain」。
      // 讀來源鏈自己回報的 domain；不符時 Solver 會以錯誤的 domain 墊付而拿不到報銷。
      const tm = new ethers.Contract(s.tokenMessenger, ["function localMessageTransmitter() view returns (address)"], source);
      const sourceMt = await tm.localMessageTransmitter();
      const sourceDomain = Number(await new ethers.Contract(sourceMt, cctp.MESSAGE_TRANSMITTER_ABI, source).localDomain());
      if (sourceDomain !== s.domain) problems.push(`來源鏈 RPC 回報的 CCTP domain 是 ${sourceDomain}（來源鏈 ${s.chainId}），設定的是 ${s.domain}`);
    }
  }
  if (problems.length > 0) throw new SourceMismatch(problems);
}

const readiness = makeReadiness("crosschain", verifySourceChain, () => config.crosschain.sourceVerifyRetryMs);

/** 該來源鏈目前可否使用（未核對過或 RPC 讀不到時先嘗試核對；見 readiness.js） */
function ensureSource(chainId) {
  if (!getSource(chainId)) return Promise.resolve(false);
  return readiness.ensure(Number(chainId));
}

/** { status: 'ok'|'unverified'|'disabled', reason } */
function sourceState(chainId) {
  const s = readiness.state(Number(chainId));
  return { status: s.status, reason: s.reason };
}

/**
 * 啟動時核對跨鏈部署（規格 v3 §12.10）：
 *   - 目標鏈：Solver 合約的 Vault／USDC／Circle 合約參照與 domain；**每一條**來源鏈的 domain 都必須已在 Solver 上登記、
 *     且登記的 TokenMessenger 與設定相同（getRemoteTokenMessenger）。不符即拒絕啟動。
 *   - 來源鏈：各自的 chainId、合約與 domain。不一致即拒絕啟動；RPC 讀不到時不擋啟動，
 *     該來源鏈標為 unverified、暫不使用，之後由 ensureSource 重試核對。
 * 必須在 chain.verifyDeployment 之後呼叫。
 */
async function verifyDeployment() {
  if (!enabled()) return null;
  const x = config.crosschain;
  const provider = chain.getProvider();
  const eq = (a, b) => ethers.getAddress(a) === ethers.getAddress(b);
  const problems = [];

  if ((await provider.getCode(x.solver)) === "0x") throw new Error(`Solver 地址 ${x.solver} 在 chainId ${config.chain.chainId} 上沒有合約`);
  const solver = getSolver();
  const [vault, usdc, mt, tm, localDomain] = await Promise.all([
    solver.getVault(),
    solver.getUSDC(),
    solver.getMessageTransmitter(),
    solver.getTokenMessenger(),
    solver.localDomain(),
  ]);
  if (!eq(vault, config.chain.contracts.vault)) problems.push(`Solver 的 Vault (${vault}) 不是設定的 Vault`);
  if (!eq(usdc, config.chain.contracts.usdc)) problems.push(`Solver 的 USDC (${usdc}) 不是設定的 USDC`);
  if (!eq(mt, x.messageTransmitter)) problems.push(`Solver 的 MessageTransmitter (${mt}) 與 manifest 不同`);
  if (!eq(tm, x.tokenMessenger)) problems.push(`Solver 的 TokenMessenger (${tm}) 與 manifest 不同`);
  if (Number(localDomain) !== x.localDomain) problems.push(`Solver 的 localDomain (${localDomain}) 與 manifest (${x.localDomain}) 不同`);
  for (const s of x.sources) {
    const remote = await solver.getRemoteTokenMessenger(s.domain);
    if (remote.toLowerCase() !== cctp.toBytes32(s.tokenMessenger)) {
      problems.push(
        BigInt(remote) === 0n
          ? `來源鏈 ${s.chainId} 的 domain ${s.domain} 沒有在 Solver 合約上登記（owner 須先呼叫 setSourceDomain；見 scripts/testnet/deploy-solver.js --add-source）`
          : `來源鏈 ${s.chainId} 的 domain ${s.domain} 在 Solver 合約上登記的 TokenMessenger (${remote}) 與設定 (${s.tokenMessenger}) 不同`
      );
    }
  }
  const mtDomain = await getMessageTransmitter().localDomain();
  if (Number(mtDomain) !== x.localDomain) problems.push(`MessageTransmitter 的 localDomain (${mtDomain}) 與 manifest 不同`);

  const solverAddress = getSolverAddress();
  if (solverAddress && !(await solver.isAuthorizedSolver(solverAddress))) {
    problems.push(`SOLVER_KEY 對應的地址 ${solverAddress} 不在 Solver 合約的白名單`);
  }
  if (problems.length > 0) throw new Error(`跨鏈部署核對失敗:\n  - ${problems.join("\n  - ")}`);

  // 來源鏈：各自核對；一條讀不到不影響其他條
  const results = [];
  const mismatches = [];
  for (const s of x.sources) {
    try {
      const st = await readiness.check(s.chainId, { startup: true });
      results.push({ chainId: s.chainId, domain: s.domain, status: st.status, reason: st.reason });
    } catch (e) {
      mismatches.push(...(e.problems || [e.message]));
    }
  }
  if (mismatches.length > 0) throw new Error(`跨鏈部署核對失敗:\n  - ${mismatches.join("\n  - ")}`);
  return { solver: x.solver, sourceChainId: x.sources[0].chainId, sources: results, localDomain: x.localDomain, referenceSolver: solverAddress };
}

// ── 資料寫入 ────────────────────────────────

/** 來源鏈監看的游標：每條來源鏈各自一列（chainId 省略時為第一條） */
function cursorId(chainId) {
  const s = _src(chainId);
  return `${s ? s.chainId : chainId}:${config.crosschain.solver.toLowerCase()}`;
}

/**
 * 寫入（或更新）一筆由來源鏈 log 解出的入金。
 * 同一筆 log 再次出現在不同區塊（來源鏈重組後重新納入）時更新區塊欄位，並把 REORGED 恢復為 DETECTED。
 */
async function upsertDeposit(prisma, d, timestamp) {
  const row = await _upsertDeposit(prisma, d, timestamp);
  // 付款人（經 SourceRouter 的燒毀）：既有列還沒有時補上
  if (d.payer && row && !row.payer) return prisma.crossChainDeposit.update({ where: { id: row.id }, data: { payer: d.payer } });
  return row;
}

async function _upsertDeposit(prisma, d, timestamp) {
  const where = {
    sourceChainId_sourceTxHash_sourceLogIndex: {
      sourceChainId: d.sourceChainId,
      sourceTxHash: d.sourceTxHash,
      sourceLogIndex: d.sourceLogIndex,
    },
  };
  const sourceTimestamp = timestamp ? new Date(timestamp * 1000) : null;
  let existing = await prisma.crossChainDeposit.findUnique({ where });
  if (!existing) {
    // 來源鏈重組後交易被重新納入時，區塊內的 log 序號通常不同。沿用原本那一列（同一筆交易、同一個 intentId、
    // 已標為 REORGED），否則會多出一列而被判定為重複的 intent，前端追蹤的舊列也不會恢復。
    const moved = await prisma.crossChainDeposit.findFirst({
      where: { sourceChainId: d.sourceChainId, sourceTxHash: d.sourceTxHash, intentId: d.intentId, status: "REORGED" },
      orderBy: { createdAt: "asc" },
    });
    if (moved) {
      try {
        return await prisma.crossChainDeposit.update({
          where: { id: moved.id },
          data: {
            sourceLogIndex: d.sourceLogIndex,
            sourceBlockNumber: d.sourceBlockNumber,
            sourceBlockHash: d.sourceBlockHash,
            sourceTimestamp: sourceTimestamp ?? moved.sourceTimestamp,
            status: d.status,
          },
        });
      } catch (e) {
        if (e.code !== "P2002") throw e;
        existing = await prisma.crossChainDeposit.findUnique({ where });
      }
    }
  }
  if (!existing) {
    try {
      return await prisma.crossChainDeposit.create({ data: { ...d, sourceTimestamp } });
    } catch (e) {
      if (e.code !== "P2002") throw e; // 並行寫入：另一個行程已建立
      return prisma.crossChainDeposit.findUnique({ where });
    }
  }
  const moved = existing.sourceBlockHash !== d.sourceBlockHash;
  if (!moved && existing.status !== "REORGED") return existing;
  return prisma.crossChainDeposit.update({
    where: { id: existing.id },
    data: {
      sourceBlockNumber: d.sourceBlockNumber,
      sourceBlockHash: d.sourceBlockHash,
      sourceTimestamp: sourceTimestamp ?? existing.sourceTimestamp,
      status: existing.status === "REORGED" ? d.status : existing.status,
    },
  });
}

/**
 * 以來源鏈交易雜湊登記入金：向來源鏈 RPC 取收據，解析其中指向本部署的燒毀。
 * @returns {Promise<{found:boolean, deposits:object[]}>} found=false 表示 RPC 尚未看到這筆交易（可稍後重試）
 */
async function ingestTransaction(prisma, txHash, chainId) {
  const s = _src(chainId);
  if (!s) throw new Error(`來源鏈 ${chainId} 不在設定中`);
  const source = getSourceProvider(s.chainId);
  const receipt = await source.getTransactionReceipt(txHash);
  if (!receipt) return { found: false, deposits: [] };
  if (receipt.status !== 1) return { found: true, deposits: [] };
  const parsed = receipt.logs.map((l) => cctp.parseDepositLog(l, s)).filter(Boolean);
  if (parsed.length === 0) return { found: true, deposits: [] };
  cctp.attachPayers(parsed, receipt.logs, s);
  const block = await source.getBlock(receipt.blockNumber);
  const deposits = [];
  for (const d of parsed) deposits.push(await upsertDeposit(prisma, d, block ? block.timestamp : null));
  return { found: true, deposits };
}

/**
 * 來源鏈上的燒毀是否仍在主鏈：true／false／null（未知）。
 * false 表示記錄的區塊已被重組掉。
 */
async function isSourceCanonical(deposit) {
  const source = getSource(deposit.sourceChainId) ? getSourceProvider(deposit.sourceChainId) : null;
  if (!source) return null; // 該來源鏈已不在設定中：未知
  return _read("isSourceCanonical", async () => {
    const block = await source.getBlock(Number(deposit.sourceBlockNumber));
    if (!block) return null;
    return block.hash.toLowerCase() === deposit.sourceBlockHash;
  });
}

module.exports = {
  enabled,
  reset,
  sources,
  getSource,
  sourceByDomain,
  ensureSource,
  sourceState,
  verifySourceChain,
  getSourceProvider,
  pickSourceScanEndpoint,
  markSourceScanFailure,
  getSourceEndpoints,
  getSolver,
  getMessageTransmitter,
  getSolverWallet,
  getSolverAddress,
  isNonceUsed,
  getIntent,
  INTENT_STATE,
  getFees,
  getSolverInfo,
  verifyDeployment,
  cursorId,
  upsertDeposit,
  ingestTransaction,
  isSourceCanonical,
};
