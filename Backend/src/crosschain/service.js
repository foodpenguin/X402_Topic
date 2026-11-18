// src/crosschain/service.js
// 跨鏈入金的 API 服務（規格 v3 §12）：設定、報價、登記與查詢。
//
// 這些端點都不經手資金，也不要求簽名：
//   - 登記只接受來源鏈的交易雜湊；入金的內容一律由 Gateway 自己向來源鏈 RPC 取得，不採信請求中的任何欄位。
//   - 查詢回傳的都是鏈上公開資料（含 Circle 的訊息與證明，供使用者在 Gateway 停機時自行送出 settle）。
// 回應中的 phase 把「來源鏈確認」「Vault 鏈上入帳」「Gateway 帳本同步」「CCTP 款項到達」分開呈現，
// 前端不得把前一階段當成後一階段。

"use strict";

const { ethers } = require("ethers");
const { config } = require("../core/config");
const { ApiError } = require("../core/errors");
const { getPrisma } = require("../core/db");
const crosschain = require("./index");
const cctp = require("./cctp");
const { redactUrls } = require("../../sdk/common/redact");

const TX_HASH_RE = /^0x[0-9a-fA-F]{64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const _str = (v) => (v === null || v === undefined ? null : v.toString());
const _unix = (d) => (d ? Math.floor(new Date(d).getTime() / 1000) : null);

function assertEnabled() {
  if (!crosschain.enabled()) throw new ApiError("FEATURE_DISABLED", "Cross-chain deposits are not enabled on this deployment");
}

/**
 * 請求指定的來源鏈（規格 v3 §12.10）。只有一條來源鏈時可省略；多條時必填。
 * @returns {object} config.crosschain.sources 的一項
 */
function resolveSource(sourceChainId) {
  const list = crosschain.sources();
  if (sourceChainId === undefined || sourceChainId === null || sourceChainId === "") {
    if (list.length === 1) return list[0];
    throw new ApiError("SOURCE_CHAIN_REQUIRED", undefined, { sourceChainIds: list.map((s) => s.chainId) });
  }
  const src = /^[0-9]{1,15}$/.test(String(sourceChainId)) ? crosschain.getSource(Number(sourceChainId)) : null;
  if (!src) throw new ApiError("UNKNOWN_SOURCE_CHAIN", undefined, { sourceChainIds: list.map((s) => s.chainId) });
  return src;
}

/** 需要讀該來源鏈 RPC 的請求：來源鏈未通過核對時回 503（不改任何狀態） */
async function assertSourceReady(src) {
  if (await crosschain.ensureSource(src.chainId)) return;
  const st = crosschain.sourceState(src.chainId);
  throw new ApiError("SOURCE_CHAIN_UNAVAILABLE", undefined, { sourceChainId: src.chainId, status: st.status, reason: st.reason });
}

/** 參考 Solver 目前能否墊付（鏈上狀態；未知時 available=false 並標示原因） */
async function solverStatus() {
  const x = config.crosschain;
  const address = crosschain.getSolverAddress();
  const base = {
    address,
    minAmount: x.bot.minAmount.toString(),
    maxAmount: x.bot.maxAmount.toString(),
    frontsFastTransfers: x.bot.frontFastTransfers,
  };
  if (!address) return { ...base, available: false, reason: "NO_REFERENCE_SOLVER", liquidity: null, pending: null };
  const info = await crosschain.getSolverInfo(address);
  if (!info) return { ...base, available: false, reason: "SOLVER_STATE_UNKNOWN", liquidity: null, pending: null };
  const headroom = x.bot.maxPending > info.pending ? x.bot.maxPending - info.pending : 0n;
  return {
    ...base,
    available: info.isAuthorized && info.liquidity > 0n && headroom > 0n,
    reason: !info.isAuthorized ? "SOLVER_NOT_AUTHORIZED" : info.liquidity === 0n ? "INSUFFICIENT_LIQUIDITY" : headroom === 0n ? "PENDING_LIMIT_REACHED" : null,
    liquidity: info.liquidity.toString(),
    pending: info.pending.toString(),
    // 單筆墊付額（使用者實收＋平台費）的上限：流動性與剩餘曝險額度取小
    maxOutlay: (info.liquidity < headroom ? info.liquidity : headroom).toString(),
  };
}

async function getConfig() {
  const x = config.crosschain;
  if (!x.enabled) return { enabled: false };
  const [fees, solver, ...rates] = await Promise.all([crosschain.getFees(), solverStatus(), ...x.sources.map((s) => cctp.getFeeRates(s.domain))]);
  const first = rates[0];
  return {
    enabled: true,
    destination: {
      chainId: config.chain.chainId,
      domain: x.localDomain,
      solver: ethers.getAddress(x.solver),
      vault: ethers.getAddress(config.chain.contracts.vault),
      usdc: ethers.getAddress(config.chain.contracts.usdc),
      messageTransmitter: ethers.getAddress(x.messageTransmitter),
      tokenMessenger: ethers.getAddress(x.tokenMessenger),
    },
    // 每條來源鏈一筆（規格 v3 §12.10），順序即設定順序；只有一條時請求可省略 sourceChainId。
    // status 不是 ok 的來源鏈暫不可用（RPC 未通過核對或已停用），reason 說明原因
    sources: x.sources.map((s, i) => {
      const st = crosschain.sourceState(s.chainId);
      return {
        chainId: s.chainId,
        name: s.name,
        domain: s.domain,
        usdc: ethers.getAddress(s.usdc),
        tokenMessenger: ethers.getAddress(s.tokenMessenger),
        confirmations: s.confirmations,
        explorerUrl: s.explorerUrl,
        available: st.status === "ok",
        status: st.status,
        reason: st.status === "ok" ? null : st.reason,
        sourceRouter: s.router ? ethers.getAddress(s.router.address) : null,
        cctpFees: { fastFeeBps: rates[i].fastFeeBps, standardFeeBps: rates[i].standardFeeBps, source: rates[i].source },
      };
    }),
    fees: {
      platformFeeBps: fees ? fees.platformFeeBps : null,
      solverSpreadBps: fees ? fees.solverSpreadBps : null,
      // deprecated：第一條來源鏈的 Circle 費率；多條來源鏈時請用 sources[].cctpFees
      cctpFastFeeBps: first.fastFeeBps,
      cctpStandardFeeBps: first.standardFeeBps,
      cctpFeeSource: first.source,
    },
    finality: { fast: x.fastFinalityThreshold, standard: x.standardFinalityThreshold },
    solver,
    attestationApi: x.attestationApi,
    mockCctp: x.mockCctp,
  };
}

/**
 * 報價。mode：
 *   solver  標準 finality 的燒毀（Circle 不收快速費用），由 Solver 墊付；沒有 Solver 可墊付時在 Circle 證明後直接入帳
 *   fast    Circle 快速轉帳（finality threshold 1000），不經 Solver 墊付
 * 回傳的金額是依目前費率計算的結果；實際入帳以鏈上為準（Circle 實收費用不超過 maxFee）。
 */
async function getQuote({ amount, mode = "solver", sourceChainId }) {
  assertEnabled();
  const x = config.crosschain;
  const src = resolveSource(sourceChainId);
  if (!/^[0-9]+$/.test(String(amount || "")) || BigInt(amount) <= 0n) throw new ApiError("INVALID_AMOUNT");
  if (!["solver", "fast"].includes(mode)) throw new ApiError("BAD_REQUEST", "mode must be 'solver' or 'fast'");
  const a = BigInt(amount);
  if (a > 10n ** 15n) throw new ApiError("INVALID_AMOUNT");

  const [fees, rates, solver] = await Promise.all([crosschain.getFees(), cctp.getFeeRates(src.domain), solverStatus()]);
  if (!fees) throw new ApiError("CHAIN_UNAVAILABLE");

  const fast = mode === "fast";
  const minFinalityThreshold = fast ? x.fastFinalityThreshold : x.standardFinalityThreshold;
  const maxFee = cctp.feeFor(a, fast ? rates.fastFeeBps : rates.standardFeeBps);
  const platformFee = (a * BigInt(fees.platformFeeBps)) / 10000n;
  if (a <= maxFee + platformFee) throw new ApiError("INVALID_AMOUNT", "Amount is too small to cover the fees");

  // 墊付
  const q = cctp.quote(a, maxFee, fees.platformFeeBps, fees.solverSpreadBps);
  let reason = null;
  if (fast && !x.bot.frontFastTransfers) reason = "FAST_TRANSFER";
  else if (!q) reason = "AMOUNT_TOO_SMALL_FOR_FEES";
  else if (!solver.available) reason = solver.reason;
  else if (a < x.bot.minAmount) reason = "BELOW_MIN_AMOUNT";
  else if (a > x.bot.maxAmount) reason = "ABOVE_MAX_AMOUNT";
  else if (q.userAmount + q.platformFee > BigInt(solver.maxOutlay)) reason = "INSUFFICIENT_LIQUIDITY";

  const frontSeconds = Math.ceil(src.confirmations * src.blockSeconds) + 20;
  const attestationSeconds = fast ? Number(process.env.CCTP_FAST_SECONDS || 30) : Number(process.env.CCTP_STANDARD_SECONDS || 1140);

  return {
    amount: a.toString(),
    mode,
    sourceChainId: src.chainId,
    minFinalityThreshold,
    maxFee: maxFee.toString(),
    fees: {
      platformFeeBps: fees.platformFeeBps,
      solverSpreadBps: fees.solverSpreadBps,
      cctpFeeBps: fast ? rates.fastFeeBps : rates.standardFeeBps,
      cctpFeeSource: rates.source,
    },
    // Solver 墊付時的入帳（合約依費率計算；Solver 不能自填）
    fronted: {
      available: reason === null,
      reason,
      userAmount: q ? q.userAmount.toString() : null,
      platformFee: platformFee.toString(),
      solverSpread: q ? q.solverSpread.toString() : null,
      estimatedSeconds: frontSeconds,
    },
    // 未經墊付：Circle 證明後直接入帳。這是最低保證以外的另一個可能結果，不收 Solver 價差。
    direct: {
      userAmount: (a - maxFee - platformFee).toString(),
      platformFee: platformFee.toString(),
      cctpMaxFee: maxFee.toString(),
      estimatedSeconds: attestationSeconds + 30,
    },
    estimatesAreIndicative: true,
  };
}

// ── 查詢 ────────────────────────────────────

async function _context(prisma, rows) {
  if (rows.length === 0) return { heads: new Map(), mirrors: new Map(), applied: new Set() };
  // 每條來源鏈各自的游標（head 用來算確認數）
  const chainIds = [...new Set(rows.map((r) => r.sourceChainId))];
  const cursors = await prisma.crossChainCursor.findMany({ where: { id: { in: chainIds.map((c) => crosschain.cursorId(c)) } } });
  const intentIds = [...new Set(rows.map((r) => r.intentId))];
  const events = await prisma.solverEvent.findMany({
    where: { chainId: config.chain.chainId, intentId: { in: intentIds } },
    orderBy: [{ blockNumber: "asc" }, { logIndex: "asc" }],
  });
  const mirrors = new Map();
  for (const e of events) {
    if (!mirrors.has(e.intentId)) mirrors.set(e.intentId, []);
    mirrors.get(e.intentId).push(e);
  }
  // Vault 入帳的交易是否已由 Indexer 套用到帳本
  const creditTxs = [];
  for (const r of rows) {
    const tx = _creditTx(r, mirrors.get(r.intentId) || []);
    if (tx) creditTxs.push(tx);
  }
  const applied = new Set();
  if (creditTxs.length > 0) {
    const txs = await prisma.onChainTransaction.findMany({
      where: { chainId: config.chain.chainId, type: "DEPOSIT", status: "SUCCESS", txHash: { in: creditTxs } },
      select: { txHash: true, userAddress: true },
    });
    for (const t of txs) applied.add(`${t.txHash.toLowerCase()}:${t.userAddress}`);
  }
  const heads = new Map(cursors.filter((c) => c.headBlock !== null).map((c) => [c.sourceChainId, Number(c.headBlock)]));
  return { heads, mirrors, applied };
}

/** 讓 Vault 入帳的那筆交易：墊付交易，或未經墊付時的 settle 交易 */
function _creditTx(r, mirror) {
  if (r.outcome === "DIRECT") {
    if (r.settleTxHash) return r.settleTxHash;
    const m = mirror.find((e) => e.kind === "DIRECT" && (!r.cctpNonce || e.cctpNonce === r.cctpNonce));
    return m ? m.txHash : null;
  }
  if (r.status === "FRONTED" || r.outcome === "REIMBURSED") {
    if (r.frontTxHash) return r.frontTxHash;
    const m = mirror.find((e) => e.kind === "FULFILLED");
    return m ? m.txHash : null;
  }
  return null;
}

function _serialize(r, ctx, { includeProof = false } = {}) {
  const src = crosschain.getSource(r.sourceChainId); // 已從設定移除的來源鏈：確認數未知
  const required = src ? src.confirmations : null;
  const mirror = ctx.mirrors.get(r.intentId) || [];
  const fulfilled = mirror.find((e) => e.kind === "FULFILLED");
  const creditTx = _creditTx(r, mirror);
  const ledgerApplied = creditTx ? ctx.applied.has(`${creditTx.toLowerCase()}:${r.beneficiary}`) : false;
  const head = ctx.heads.has(r.sourceChainId) ? ctx.heads.get(r.sourceChainId) : null;
  const confirmations = head === null ? null : Math.max(0, head - Number(r.sourceBlockNumber));
  const fronted = r.status === "FRONTED" || r.outcome === "REIMBURSED";

  let phase;
  if (r.status === "REORGED" || r.status === "UNSUPPORTED") phase = r.status;
  else if (r.outcome === "EXTERNAL") phase = "NEEDS_ATTENTION";
  else if (r.status === "COMPLETED") phase = ledgerApplied ? "COMPLETED" : "CREDITED_ON_CHAIN";
  else if (r.status === "FRONTED") phase = ledgerApplied ? "CREDITED" : "CREDITED_ON_CHAIN";
  else phase = confirmations !== null && required !== null && confirmations >= required ? "SOURCE_CONFIRMED" : "SOURCE_PENDING";

  const userAmount = r.userAmount ?? (fronted && fulfilled ? fulfilled.userAmount : null);
  const out = {
    id: r.id,
    phase,
    path: fronted ? "SOLVER" : r.outcome === "DIRECT" ? "DIRECT" : null,
    depositor: r.depositor,
    payer: r.payer ?? null, // 經 SourceRouter（Zap 或 Gasless）的燒毀：實際付款人；直接燒毀時為 null
    beneficiary: r.beneficiary,
    amount: r.amount.toString(),
    maxFee: r.maxFee.toString(),
    minFinalityThreshold: r.minFinalityThreshold,
    intentId: r.intentId,
    source: {
      chainId: r.sourceChainId,
      domain: r.sourceDomain,
      txHash: r.sourceTxHash,
      logIndex: r.sourceLogIndex,
      blockNumber: Number(r.sourceBlockNumber),
      timestamp: _unix(r.sourceTimestamp),
      confirmations,
      requiredConfirmations: required,
    },
    fronting: {
      eligible: r.eligible,
      ineligibleReason: r.ineligibleReason,
      skipReason: r.frontSkipReason,
      fronted,
      solver: r.frontSolver ?? (fulfilled ? fulfilled.solver : null),
      txHash: r.frontTxHash ?? (fulfilled ? fulfilled.txHash : null),
      at: _unix(r.frontedAt ?? (fulfilled ? fulfilled.blockTimestamp : null)),
    },
    attestation: { ready: !!r.attestation, at: _unix(r.attestedAt), cctpNonce: r.cctpNonce },
    settlement: {
      received: r.status === "COMPLETED" || !!r.settledAt, // CCTP 訊息已在目標鏈被接收
      outcome: r.outcome,
      txHash: r.settleTxHash,
      at: r.status === "COMPLETED" ? _unix(r.settledAt) : null,
    },
    credit: {
      userAmount: _str(userAmount),
      platformFee: _str(r.platformFee ?? (fronted && fulfilled ? fulfilled.platformFee : null)),
      solverSpread: _str(r.solverSpread ?? (fronted && fulfilled ? fulfilled.solverSpread : null)),
      cctpFee: _str(r.feeExecuted),
      txHash: creditTx,
      onChain: !!creditTx || fronted || r.outcome === "DIRECT",
      ledgerApplied, // Gateway 帳本已反映（Indexer 依 finality 套用）；為 true 後才能用這筆餘額簽發憑證
    },
    createdAt: _unix(r.createdAt),
    updatedAt: _unix(r.updatedAt),
  };
  if (includeProof) {
    // Circle 的訊息與證明是公開資料；Gateway 停機時使用者可自行呼叫 Solver.settle(message, attestation)
    out.attestation.message = r.message;
    out.attestation.attestation = r.attestation;
  }
  return out;
}

async function serializeMany(prisma, rows, opts) {
  const ctx = await _context(prisma, rows);
  return rows.map((r) => _serialize(r, ctx, opts));
}

/**
 * 以來源鏈交易雜湊登記入金。可重複呼叫（同一筆 log 只有一列）。
 * @returns {Promise<{found:boolean, data:object[]}>} found=false：來源鏈 RPC 尚未看到這筆交易，稍後重試
 */
async function registerDeposit({ sourceChainId, txHash }) {
  assertEnabled();
  const src = resolveSource(sourceChainId);
  if (!TX_HASH_RE.test(String(txHash || ""))) throw new ApiError("BAD_REQUEST", "txHash must be a 32-byte hex string");
  await assertSourceReady(src);
  const prisma = getPrisma();
  let r;
  try {
    r = await crosschain.ingestTransaction(prisma, txHash.toLowerCase(), src.chainId);
  } catch (e) {
    throw new ApiError("CHAIN_UNAVAILABLE", "Source chain is temporarily unavailable");
  }
  return { found: r.found, data: await serializeMany(prisma, r.deposits, { includeProof: true }) };
}

async function getDeposit(id) {
  assertEnabled();
  if (!UUID_RE.test(String(id))) throw new ApiError("BAD_REQUEST");
  const prisma = getPrisma();
  const row = await prisma.crossChainDeposit.findUnique({ where: { id } });
  if (!row) throw new ApiError("DEPOSIT_NOT_FOUND");
  return (await serializeMany(prisma, [row], { includeProof: true }))[0];
}

async function listDeposits(address, { skip, take }) {
  assertEnabled();
  const prisma = getPrisma();
  const where = { OR: [{ beneficiary: address }, { depositor: address }, { payer: address }] };
  const [rows, total] = await Promise.all([
    prisma.crossChainDeposit.findMany({ where, orderBy: { createdAt: "desc" }, skip, take }),
    prisma.crossChainDeposit.count({ where }),
  ]);
  return { data: await serializeMany(prisma, rows), total };
}

/** /meta 的跨鏈區塊（精簡；完整設定見 GET /crosschain/config） */
async function metaSection() {
  const x = config.crosschain;
  if (!x.enabled) return { enabled: false };
  const cursors = await getPrisma().crossChainCursor.findMany({ where: { id: { in: x.sources.map((s) => crosschain.cursorId(s.chainId)) } } });
  const watcherOf = (s) => {
    const c = cursors.find((k) => k.id === crosschain.cursorId(s.chainId));
    return c
      ? // redactUrls：寫入端已經遮蔽（workers/cctpWatcher.js），這裡再遮一次是為了修正前就寫下的舊資料列
        {
          scannedBlock: Number(c.scannedBlock),
          headBlock: c.headBlock === null ? null : Number(c.headBlock),
          lastError: c.lastError ? redactUrls(c.lastError) : null,
          updatedAt: _unix(c.updatedAt),
        }
      : null;
  };
  const first = x.sources[0];
  return {
    enabled: true,
    solver: ethers.getAddress(x.solver),
    localDomain: x.localDomain,
    // 每條來源鏈各自的狀態與監看進度（規格 v3 §12.10）
    sources: x.sources.map((s) => {
      const st = crosschain.sourceState(s.chainId);
      return { chainId: s.chainId, name: s.name, domain: s.domain, status: st.status, reason: st.status === "ok" ? null : st.reason, watcher: watcherOf(s) };
    }),
    // deprecated：第一條來源鏈（請改用 sources）
    source: { chainId: first.chainId, name: first.name, domain: first.domain },
    referenceSolver: crosschain.getSolverAddress(),
    // deprecated：第一條來源鏈的監看進度（請改用 sources[].watcher）
    watcher: watcherOf(first),
  };
}

module.exports = { getConfig, getQuote, registerDeposit, getDeposit, listDeposits, metaSection, solverStatus, serializeMany, resolveSource, assertSourceReady };
