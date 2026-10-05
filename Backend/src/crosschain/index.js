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

let _sourceProvider = null;
let _solverWallet = null;

function enabled() {
  return config.crosschain.enabled;
}

function getSourceProvider() {
  const s = config.crosschain.source;
  if (!s.rpcUrl) return null;
  if (!_sourceProvider) {
    _sourceProvider = new ethers.JsonRpcProvider(s.rpcUrl, s.chainId, {
      staticNetwork: true,
      cacheTimeout: config.chain.rpcCacheMs,
      batchMaxCount: config.chain.rpcBatchMax,
    });
  }
  return _sourceProvider;
}

/** 測試用：更換 RPC 或設定後重建連線 */
function reset() {
  if (_sourceProvider) _sourceProvider.destroy();
  _sourceProvider = null;
  _solverWallet = null;
  _fees = null;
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
    console.error(JSON.stringify({ level: "error", type: "crosschain_read_failed", fn, error: e.shortMessage || e.message }));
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
 * 啟動時核對跨鏈部署：Solver 合約的 Vault／USDC／Circle 合約參照、domain、來源鏈 RPC 與 TokenMessenger。
 * 任何不一致即拋錯。必須在 chain.verifyDeployment 之後呼叫。
 */
async function verifyDeployment() {
  if (!enabled()) return null;
  const x = config.crosschain;
  const provider = chain.getProvider();
  const eq = (a, b) => ethers.getAddress(a) === ethers.getAddress(b);
  const problems = [];

  if ((await provider.getCode(x.solver)) === "0x") throw new Error(`Solver 地址 ${x.solver} 在 chainId ${config.chain.chainId} 上沒有合約`);
  const solver = getSolver();
  const [vault, usdc, mt, tm, localDomain, remote] = await Promise.all([
    solver.getVault(),
    solver.getUSDC(),
    solver.getMessageTransmitter(),
    solver.getTokenMessenger(),
    solver.localDomain(),
    solver.getRemoteTokenMessenger(x.source.domain),
  ]);
  if (!eq(vault, config.chain.contracts.vault)) problems.push(`Solver 的 Vault (${vault}) 不是設定的 Vault`);
  if (!eq(usdc, config.chain.contracts.usdc)) problems.push(`Solver 的 USDC (${usdc}) 不是設定的 USDC`);
  if (!eq(mt, x.messageTransmitter)) problems.push(`Solver 的 MessageTransmitter (${mt}) 與 manifest 不同`);
  if (!eq(tm, x.tokenMessenger)) problems.push(`Solver 的 TokenMessenger (${tm}) 與 manifest 不同`);
  if (Number(localDomain) !== x.localDomain) problems.push(`Solver 的 localDomain (${localDomain}) 與 manifest (${x.localDomain}) 不同`);
  if (remote.toLowerCase() !== cctp.toBytes32(x.source.tokenMessenger)) {
    problems.push(`來源 domain ${x.source.domain} 在 Solver 合約上未啟用，或其 TokenMessenger 與 manifest 不同`);
  }
  const mtDomain = await getMessageTransmitter().localDomain();
  if (Number(mtDomain) !== x.localDomain) problems.push(`MessageTransmitter 的 localDomain (${mtDomain}) 與 manifest 不同`);

  const source = getSourceProvider();
  const sourceChainId = Number(await source.send("eth_chainId", []));
  if (sourceChainId !== x.source.chainId) {
    problems.push(`來源鏈 RPC 的 chainId (${sourceChainId}) 與 CROSSCHAIN_SOURCE_CHAIN_ID (${x.source.chainId}) 不一致`);
  } else {
    if ((await source.getCode(x.source.usdc)) === "0x") problems.push(`來源鏈的 USDC ${x.source.usdc} 沒有合約`);
    if ((await source.getCode(x.source.tokenMessenger)) === "0x") {
      problems.push(`來源鏈的 TokenMessenger ${x.source.tokenMessenger} 沒有合約`);
    } else {
      // Circle 的合約在各 EVM 鏈位址相同：只核對位址不足以確認「這條 RPC 就是 manifest 所說的來源 domain」。
      // 讀來源鏈自己回報的 domain；不符時 Solver 會以錯誤的 domain 墊付而拿不到報銷。
      const tm = new ethers.Contract(x.source.tokenMessenger, ["function localMessageTransmitter() view returns (address)"], source);
      const sourceMt = await tm.localMessageTransmitter();
      const sourceDomain = Number(await new ethers.Contract(sourceMt, cctp.MESSAGE_TRANSMITTER_ABI, source).localDomain());
      if (sourceDomain !== x.source.domain) {
        problems.push(`來源鏈 RPC 回報的 CCTP domain 是 ${sourceDomain}，跨鏈 manifest 的來源 domain 是 ${x.source.domain}`);
      }
    }
  }

  const solverAddress = getSolverAddress();
  if (solverAddress && !(await solver.isAuthorizedSolver(solverAddress))) {
    problems.push(`SOLVER_KEY 對應的地址 ${solverAddress} 不在 Solver 合約的白名單`);
  }

  if (problems.length > 0) throw new Error(`跨鏈部署核對失敗:\n  - ${problems.join("\n  - ")}`);
  return { solver: x.solver, sourceChainId, localDomain: x.localDomain, referenceSolver: solverAddress };
}

// ── 資料寫入 ────────────────────────────────

function cursorId() {
  return `${config.crosschain.source.chainId}:${config.crosschain.solver.toLowerCase()}`;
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
async function ingestTransaction(prisma, txHash) {
  const source = getSourceProvider();
  const receipt = await source.getTransactionReceipt(txHash);
  if (!receipt) return { found: false, deposits: [] };
  if (receipt.status !== 1) return { found: true, deposits: [] };
  const parsed = receipt.logs.map((l) => cctp.parseDepositLog(l)).filter(Boolean);
  if (parsed.length === 0) return { found: true, deposits: [] };
  cctp.attachPayers(parsed, receipt.logs);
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
  const source = getSourceProvider();
  return _read("isSourceCanonical", async () => {
    const block = await source.getBlock(Number(deposit.sourceBlockNumber));
    if (!block) return null;
    return block.hash.toLowerCase() === deposit.sourceBlockHash;
  });
}

module.exports = {
  enabled,
  reset,
  getSourceProvider,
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
