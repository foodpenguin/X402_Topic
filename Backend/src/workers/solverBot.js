// src/workers/solverBot.js
// 參考 Solver（規格 v3 §12）：對已達確認數的來源鏈燒毀，以自己的流動性呼叫 Solver.fulfillIntent 墊付。
//
// 這是一個「白名單上的普通參與者」，沒有任何協議特權：它墊錯只損失自己的流動性。
// 因此它在墊付前自行確認（資料全部取自來源鏈 RPC 與鏈上合約，不採信 API 請求的內容）：
//   - 燒毀指向本部署的 Solver 合約，且 destinationCaller 也是 Solver 合約（否則報銷可被繞過）
//   - 來源鏈已達設定的確認數，且記錄的區塊仍在主鏈
//   - 金額在單筆上下限內；已墊付未報銷的總額不超過上限；流動性足夠
//   - 不是快速轉帳、Circle 的證明也還沒出來（否則直接入帳對使用者較有利）
//   - 鏈上該 intent 尚未被處理
//
// 重送安全：每一輪都先讀鏈上的 intent 狀態再決定動作。交易結果未知（逾時、回應遺失）時不改狀態，
// 下一輪讀到 FRONTED 就補記，讀到 NONE 才會再送；合約以 intentId 去重，同一筆不會墊付兩次。
// 未設定 SOLVER_KEY 時不啟動；入金仍會在 Circle 證明後由 cctpRelayer 直接入帳。
//
// 多條來源鏈（規格 v3 §12.10）：每條來源鏈各取一批、各自讀 head；一條來源鏈的 RPC 出錯只略過那一條的入金。
// 墊付交易都在目標鏈、由同一把 SOLVER_KEY 送出，因此仍在同一個迴圈內依序送出（不會互搶 nonce）。

"use strict";

const { ethers } = require("ethers");
const { config } = require("../core/config");
const { getPrisma } = require("../core/db");
const { makeLoop, log } = require("./loop");
const chain = require("../chain");
const crosschain = require("../crosschain");
const cctp = require("../crosschain/cctp");
const abis = require("../chain/abis");

const BATCH = 20;
const solverIface = new ethers.Interface(abis.SOLVER_ABI);

function intentOf(d) {
  return {
    sourceDomain: d.sourceDomain,
    messageSender: cctp.toBytes32(d.depositor),
    beneficiary: d.beneficiary,
    amount: d.amount,
    maxFee: d.maxFee,
    salt: d.salt,
  };
}

async function skip(prisma, d, reason) {
  await prisma.crossChainDeposit.update({ where: { id: d.id }, data: { frontSkipReason: reason, lastCheckedAt: new Date() } });
  log("info", "solver-bot", "not fronting", { id: d.id, sourceTxHash: d.sourceTxHash, reason });
  return "skipped";
}

async function note(prisma, d, error) {
  await prisma.crossChainDeposit.update({
    where: { id: d.id },
    data: { lastError: String(error).slice(0, 500), lastCheckedAt: new Date() },
  });
  return "waiting";
}

/** 由交易收據取出 IntentFulfilled 的金額 */
function fulfilledFrom(receipt, intentId) {
  for (const l of receipt.logs) {
    if (l.address.toLowerCase() !== config.crosschain.solver.toLowerCase()) continue;
    try {
      const ev = solverIface.parseLog({ topics: [...l.topics], data: l.data });
      if (ev && ev.name === "IntentFulfilled" && ev.args.intentId.toLowerCase() === intentId) {
        return { userAmount: BigInt(ev.args.userAmount), platformFee: BigInt(ev.args.platformFee), solverSpread: BigInt(ev.args.solverSpread) };
      }
    } catch {
      /* 其他事件 */
    }
  }
  return null;
}

async function markFronted(prisma, d, data) {
  await prisma.crossChainDeposit.updateMany({
    where: { id: d.id, status: "DETECTED" },
    data: { status: "FRONTED", lastError: null, lastCheckedAt: new Date(), ...data },
  });
}

/**
 * @returns {Promise<'fronted'|'skipped'|'waiting'|'recovered'>}
 */
async function processDeposit(prisma, d, ctx) {
  const x = config.crosschain;
  const me = ctx.wallet.address;

  // 1. 不墊付的情況（之後由標準路徑入帳）
  if (d.amount < x.bot.minAmount) return skip(prisma, d, "BELOW_MIN_AMOUNT");
  if (d.amount > x.bot.maxAmount) return skip(prisma, d, "ABOVE_MAX_AMOUNT");
  // 快速轉帳（finality threshold <= 1000）的 Circle 證明數十秒內就會出來，墊付沒有意義，卻會讓使用者多付價差
  if (!x.bot.frontFastTransfers && d.minFinalityThreshold <= x.fastFinalityThreshold) return skip(prisma, d, "FAST_TRANSFER");
  // Circle 的證明已經出來：直接入帳對使用者較有利
  if (d.attestation) return skip(prisma, d, "ATTESTATION_ALREADY_AVAILABLE");
  // 內容相同的另一筆入金：合約以 intentId 去重，只接受一次墊付
  const older = await prisma.crossChainDeposit.findFirst({
    where: {
      intentId: d.intentId,
      OR: [{ createdAt: { lt: d.createdAt } }, { createdAt: d.createdAt, id: { lt: d.id } }],
    },
    select: { id: true },
  });
  if (older) return skip(prisma, d, "DUPLICATE_INTENT");

  // 2. 來源鏈確認數與是否仍在主鏈（確認數依該筆的來源鏈）
  if (ctx.sourceHead - Number(d.sourceBlockNumber) < ctx.src.confirmations) return "waiting";
  const canonical = await crosschain.isSourceCanonical(d);
  if (canonical === null) return note(prisma, d, "source chain state unknown");
  if (canonical === false) {
    // 重新向來源鏈取收據：交易仍在（被納入另一個區塊）則更新區塊欄位，下一輪重新計算確認數；
    // 否則標為 REORGED。之後若交易再次被納入，來源鏈監看或重新登記會把它恢復為 DETECTED。
    let r;
    try {
      r = await crosschain.ingestTransaction(prisma, d.sourceTxHash, d.sourceChainId);
    } catch (e) {
      return note(prisma, d, `source chain state unknown: ${e.shortMessage || e.message}`);
    }
    if (!r.deposits.some((y) => y.id === d.id)) {
      await prisma.crossChainDeposit.updateMany({
        where: { id: d.id, status: "DETECTED" },
        data: { status: "REORGED", lastCheckedAt: new Date() },
      });
      log("alert", "solver-bot", "source burn is no longer on the canonical chain; not fronting", { id: d.id, sourceTxHash: d.sourceTxHash });
    }
    return "waiting";
  }

  // 3. 鏈上狀態
  const intent = await crosschain.getIntent(d.intentId);
  if (intent === null) return note(prisma, d, "intent state unknown");
  if (intent.state === crosschain.INTENT_STATE.FRONTED || intent.state === crosschain.INTENT_STATE.SETTLED) {
    // 已被墊付（上一輪結果未知的交易，或其他 Solver）。交易雜湊由 Indexer 的鏡像補上。
    await markFronted(prisma, d, { frontSolver: ethers.getAddress(intent.solver) });
    return "recovered";
  }
  if (intent.state === crosschain.INTENT_STATE.DIRECT) return skip(prisma, d, "ALREADY_DEPOSITED");

  // 4. 金額、流動性與曝險上限
  const fees = await crosschain.getFees();
  if (!fees) return note(prisma, d, "fee rates unknown");
  const q = cctp.quote(d.amount, d.maxFee, fees.platformFeeBps, fees.solverSpreadBps);
  if (!q) return skip(prisma, d, "AMOUNT_TOO_SMALL_FOR_FEES");
  const outlay = q.userAmount + q.platformFee;
  const info = await crosschain.getSolverInfo(me);
  if (!info) return note(prisma, d, "solver state unknown");
  if (!info.isAuthorized) return skip(prisma, d, "SOLVER_NOT_AUTHORIZED");
  const ageSec = (Date.now() - d.createdAt.getTime()) / 1000;
  if (info.liquidity < outlay || info.pending + outlay > x.bot.maxPending) {
    const reason = info.liquidity < outlay ? "INSUFFICIENT_LIQUIDITY" : "PENDING_LIMIT_REACHED";
    if (ageSec > x.bot.giveUpSeconds) return skip(prisma, d, reason);
    return note(prisma, d, reason);
  }

  // 5. 送出
  const solver = crosschain.getSolver(ctx.wallet);
  let tx;
  try {
    tx = await solver.fulfillIntent(intentOf(d));
  } catch (e) {
    // estimateGas revert（尚未送出）或廣播結果未知：都留給下一輪以鏈上狀態判斷
    return note(prisma, d, `fulfillIntent not confirmed: ${e.shortMessage || e.message}`);
  }
  let receipt;
  try {
    receipt = await tx.wait(1, x.txTimeoutMs);
  } catch (e) {
    return note(prisma, d, `fulfillIntent outcome unknown (${tx.hash}): ${e.shortMessage || e.message}`);
  }
  if (!receipt || receipt.status !== 1) return note(prisma, d, `fulfillIntent reverted: ${tx.hash}`);

  const amounts = fulfilledFrom(receipt, d.intentId) || q;
  const block = await chain.getProvider().getBlock(receipt.blockNumber).catch(() => null);
  await markFronted(prisma, d, {
    frontSolver: me,
    frontTxHash: tx.hash.toLowerCase(),
    frontBlockNumber: BigInt(receipt.blockNumber),
    frontedAt: block ? new Date(block.timestamp * 1000) : new Date(),
    userAmount: amounts.userAmount,
    platformFee: amounts.platformFee,
    solverSpread: amounts.solverSpread,
  });
  log("info", "solver-bot", "intent fronted", {
    id: d.id,
    intentId: d.intentId,
    beneficiary: d.beneficiary,
    amount: d.amount,
    userAmount: amounts.userAmount,
    txHash: tx.hash,
  });
  return "fronted";
}

async function runOnce() {
  if (!crosschain.enabled()) return { disabled: true };
  const wallet = crosschain.getSolverWallet();
  if (!wallet) return { disabled: true, reason: "SOLVER_KEY not set" };
  const prisma = getPrisma();
  const out = { fronted: 0, skipped: 0, waiting: 0, recovered: 0, errors: 0 };
  const sourceErrors = [];

  for (const src of crosschain.sources()) {
    const rows = await prisma.crossChainDeposit.findMany({
      where: { sourceChainId: src.chainId, status: "DETECTED", eligible: true, frontSkipReason: null },
      orderBy: { createdAt: "asc" },
      take: BATCH,
    });
    if (rows.length === 0) continue;
    if (!(await crosschain.ensureSource(src.chainId))) {
      sourceErrors.push(`${src.chainId}: source chain ${crosschain.sourceState(src.chainId).status}`);
      continue;
    }
    let sourceHead;
    try {
      sourceHead = await crosschain.getSourceProvider(src.chainId).getBlockNumber();
    } catch (e) {
      sourceErrors.push(`${src.chainId}: source head unknown: ${e.shortMessage || e.message}`);
      continue; // 只略過這條來源鏈
    }
    for (const d of rows) {
      try {
        out[await processDeposit(prisma, d, { wallet, sourceHead, src })]++;
      } catch (e) {
        out.errors++;
        log("error", "solver-bot", "deposit processing failed", { id: d.id, error: e.message });
      }
    }
  }
  if (sourceErrors.length > 0) out.error = sourceErrors.join("; ");
  return out;
}

const loop = makeLoop("solverBot", () => config.crosschain.botPollMs, runOnce);

module.exports = { ...loop, runOnce };
