// src/workers/cctpRelayer.js
// CCTP 轉送（規格 v3 §12）：向 Circle 的證明服務查詢證明，並送出 Solver.settle(message, attestation)。
//
// settle 是無須許可的函式：送出者沒有任何特權，也不能決定款項去向（受益人與金額只來自已證明的訊息）。
// 因此這裡使用與結算相同的送出者金鑰（只付 gas）。Gateway 停機時，使用者可自行取得證明並送出 settle。
//
// 每一輪：
//   A. 最終性核對（verifyFinality）：墊付與 settle 的結果在交易收據時先記下（1 個確認），等 Indexer 依 finality
//      掃過該區塊後以鏡像的事件核對。目標鏈重組掉那筆交易時鏡像不會出現：把該列退回前一個狀態，重新墊付或重新 settle。
//   B. 對每筆未完成的入金（DETECTED／FRONTED）：
//      1. 還沒有證明 → 向 Circle 查詢。查不到或尚未完成：只記下查詢時間。服務不可用：結果未知，不改狀態。
//      2. 有證明 → 讀鏈上 usedNonces。
//           已使用：這筆訊息已被接收（本服務上一輪結果未知的交易，或使用者／其他人自行送出）→ 依 Indexer 的鏡像結案。
//           未使用：送出 settle；確認後由收據的事件得知是報銷（IntentSettled）或直接入帳（DirectDeposited）。
//           未知：不動作。
//      settle 連續無法送出（例如快速轉帳的證明已過期）時，丟棄保存的證明、請 Circle 重新出具並重查；
//      失敗過的列逐次拉長重試間隔，達一定次數後告警。
//
// 交易結果未知時不改狀態；下一輪由 usedNonces 判斷。CCTP 以 nonce 防重放，同一筆訊息不會入帳兩次。

"use strict";

const { ethers } = require("ethers");
const { config } = require("../core/config");
const { getPrisma } = require("../core/db");
const { makeLoop, withSender, log } = require("./loop");
const { redactUrls, shortMessage } = require("../../sdk/common/redact");
const chain = require("../chain");
const signer = require("../signer");
const crosschain = require("../crosschain");
const cctp = require("../crosschain/cctp");
const abis = require("../chain/abis");
const { stateId } = require("../indexer/status");

const BATCH = 25;
const solverIface = new ethers.Interface(abis.SOLVER_ABI);
const S = crosschain.INTENT_STATE;

// settle 無法送出時：每 REFRESH_EVERY 次丟棄保存的證明重查；重試間隔逐次拉長；到 ALERT_AT 次告警
const REFRESH_EVERY = 3;
const ALERT_AT = 10;
// 來源鏈始終沒有證明的列：超過這段時間後檢查該燒毀是否仍在主鏈
const CANONICAL_CHECK_AFTER_MS = 20 * 60 * 1000;

const touch = (prisma, d, data = {}) =>
  prisma.crossChainDeposit.update({ where: { id: d.id }, data: { lastCheckedAt: new Date(), ...data } });

/** 訊息是否就是這一筆入金（同一交易可能含多筆燒毀） */
function matches(d, m) {
  const solver32 = cctp.toBytes32(config.crosschain.solver);
  if (!m || m.mintRecipient !== solver32) return false;
  if (m.sourceDomain !== d.sourceDomain || m.destinationDomain !== config.crosschain.localDomain) return false;
  if (m.amount !== d.amount || m.maxFee !== d.maxFee) return false;
  if (m.messageSender !== cctp.toBytes32(d.depositor)) return false;
  const hook = cctp.parseHook(m.hookData, m.messageSender);
  return hook.beneficiary === d.beneficiary && hook.salt === d.salt;
}

/** 來源鏈的燒毀是否已被重組掉；是的話標為 REORGED（之後重新被納入會恢復） */
async function checkSourceCanonical(prisma, d) {
  const canonical = await crosschain.isSourceCanonical(d);
  if (canonical !== false) return false;
  let r;
  try {
    r = await crosschain.ingestTransaction(prisma, d.sourceTxHash, d.sourceChainId);
  } catch {
    return false; // 來源鏈狀態未知：不改狀態
  }
  if (r.deposits.some((y) => y.id === d.id)) return false; // 交易仍在，只是換了區塊
  await prisma.crossChainDeposit.updateMany({
    where: { id: d.id, status: "DETECTED" },
    data: { status: "REORGED", lastCheckedAt: new Date() },
  });
  log("alert", "cctp-relayer", "source burn is no longer on the canonical chain", { id: d.id, sourceTxHash: d.sourceTxHash });
  return true;
}

/** 向 Circle 查證明；回傳更新後的列，尚未取得時為 null */
async function fetchAttestation(prisma, d) {
  let messages;
  try {
    messages = await cctp.fetchMessages(d.sourceDomain, d.sourceTxHash);
  } catch (e) {
    await touch(prisma, d, { lastError: redactUrls(`attestation service: ${e.message}`).slice(0, 500) });
    return null;
  }
  // 同一交易內容相同的多筆燒毀：依 nonce 分配，避免兩列取到同一則訊息
  const taken = new Set(
    (
      await prisma.crossChainDeposit.findMany({
        where: { sourceChainId: d.sourceChainId, sourceTxHash: d.sourceTxHash, id: { not: d.id }, cctpNonce: { not: null } },
        select: { cctpNonce: true },
      })
    ).map((r) => r.cctpNonce)
  );
  for (const item of messages) {
    if (!item.complete) continue;
    const m = cctp.parseMessage(item.message);
    if (!matches(d, m) || taken.has(m.nonce)) continue;
    return touch(prisma, d, {
      message: item.message,
      attestation: item.attestation,
      cctpNonce: m.nonce,
      feeExecuted: m.feeExecuted,
      attestedAt: new Date(),
      ...(d.attempts > 0 ? {} : { lastError: null }),
    });
  }
  // Circle 完全沒有這筆交易的紀錄，而且已經等了一段時間：確認燒毀是否還在主鏈
  if (messages.length === 0 && d.status === "DETECTED" && Date.now() - d.createdAt.getTime() > CANONICAL_CHECK_AFTER_MS) {
    if (await checkSourceCanonical(prisma, d)) return null;
  }
  await touch(prisma, d, d.attempts > 0 ? {} : { lastError: null });
  return null;
}

function outcomeFrom(receipt, intentId) {
  for (const l of receipt.logs) {
    if (l.address.toLowerCase() !== config.crosschain.solver.toLowerCase()) continue;
    try {
      const ev = solverIface.parseLog({ topics: [...l.topics], data: l.data });
      if (!ev || ev.args.intentId?.toLowerCase() !== intentId) continue;
      if (ev.name === "IntentSettled") return { outcome: "REIMBURSED" };
      if (ev.name === "DirectDeposited") {
        return { outcome: "DIRECT", userAmount: BigInt(ev.args.userAmount), platformFee: BigInt(ev.args.platformFee), solverSpread: 0n };
      }
    } catch {
      /* 其他事件 */
    }
  }
  return null;
}

async function complete(prisma, d, data) {
  await prisma.crossChainDeposit.updateMany({
    where: { id: d.id, status: { in: ["DETECTED", "FRONTED"] } },
    data: { status: "COMPLETED", lastError: null, attempts: 0, lastCheckedAt: new Date(), settledAt: new Date(), ...data },
  });
}

/**
 * 訊息已被接收，但不是本輪送出的交易（上一輪結果未知的交易、使用者自行送出、或其他人）。
 * 結果以 Indexer 鏡像的 Solver 事件為準（依 CCTP nonce 對應），不以單次鏈上讀取推斷：
 * 內容相同的多筆入金共用 intentId，且公開 RPC 的節點可能回傳稍舊的狀態。
 * 鏡像尚未到達時先等待；超過 EXTERNAL_WAIT_MS 仍沒有鏡像才改以鏈上 intent 狀態判斷。
 */
const EXTERNAL_WAIT_MS = 30 * 60 * 1000;
async function resolveExternal(prisma, d) {
  const mirror = await prisma.solverEvent.findFirst({
    where: { chainId: config.chain.chainId, cctpNonce: d.cctpNonce, kind: { in: ["SETTLED", "DIRECT"] } },
  });
  if (mirror) {
    await complete(prisma, d, {
      outcome: mirror.kind === "SETTLED" ? "REIMBURSED" : "DIRECT",
      settleTxHash: mirror.txHash,
      settleBlockNumber: mirror.blockNumber,
      settledAt: mirror.blockTimestamp,
      settleFinal: true, // 依據就是 finality 後的鏡像
      ...(mirror.kind === "DIRECT" ? { userAmount: mirror.userAmount, platformFee: mirror.platformFee, solverSpread: 0n } : {}),
    });
    return "external";
  }
  if (!d.settledAt) {
    await touch(prisma, d, { settledAt: new Date(), lastError: null }); // 首次發現已被接收的時間
    return "pending";
  }
  if (Date.now() - d.settledAt.getTime() < EXTERNAL_WAIT_MS) {
    await touch(prisma, d);
    return "pending";
  }
  const intent = await crosschain.getIntent(d.intentId);
  if (intent === null) return "unknown";
  if (intent.state === S.SETTLED || intent.state === S.DIRECT) {
    await complete(prisma, d, { outcome: d.status === "FRONTED" ? "REIMBURSED" : "DIRECT", settledAt: d.settledAt, settleFinal: true });
  } else {
    // 有人不經 Solver 合約直接完成了 CCTP 接收：USDC 在合約內但未入帳，需 owner 以 sweepUnaccounted 取回後人工處理
    await complete(prisma, d, { outcome: "EXTERNAL", settledAt: d.settledAt, settleFinal: true });
    log("alert", "cctp-relayer", "message received outside the Solver contract; funds are unaccounted", {
      id: d.id,
      sourceTxHash: d.sourceTxHash,
      beneficiary: d.beneficiary,
      amount: d.amount,
    });
  }
  return "external";
}

/** settle 無法送出（交易沒有上鏈生效）：累計次數；每 REFRESH_EVERY 次丟棄保存的證明並請 Circle 重新出具 */
async function settleRejected(prisma, d, reason) {
  const attempts = d.attempts + 1;
  const data = { attempts, lastError: `settle not accepted: ${reason}`.slice(0, 500) };
  if (attempts % REFRESH_EVERY === 0) {
    // 快速轉帳的證明有期限（expirationBlock）；過期後要由 Circle 重新簽署。舊證明留著只會一直失敗。
    await cctp.requestReattest(d.cctpNonce).catch(() => {});
    Object.assign(data, { message: null, attestation: null, cctpNonce: null, attestedAt: null, feeExecuted: null });
  }
  await touch(prisma, d, data);
  if (attempts === ALERT_AT) {
    log("alert", "cctp-relayer", "settle keeps failing; manual attention may be needed", {
      id: d.id,
      sourceTxHash: d.sourceTxHash,
      attempts,
      error: data.lastError,
    });
  }
  return "unknown";
}

/**
 * @returns {Promise<'settled'|'external'|'pending'|'unknown'|'skipped'>}
 */
async function processDeposit(prisma, d) {
  // 失敗過的列逐次拉長重試間隔
  if (d.attempts > 0 && d.lastCheckedAt) {
    const wait = Math.min(config.crosschain.relayRetryBaseMs * d.attempts, config.crosschain.relayRetryMaxMs);
    if (Date.now() - d.lastCheckedAt.getTime() < wait) return "skipped";
  }

  if (!d.attestation) {
    d = await fetchAttestation(prisma, d);
    if (!d) return "pending";
  }

  const used = await crosschain.isNonceUsed(d.cctpNonce);
  if (used === null) return "unknown";

  if (used) return resolveExternal(prisma, d);

  // Gateway 只代送達到最低金額的入金（送出者金鑰與結算、Exit 挑戰共用，不替灰塵金額付 gas）。
  // 未達者不會卡住：使用者可自行送出 settle；已墊付的項目不受此限（Solver 的報銷）。
  if (d.status === "DETECTED" && d.amount < config.crosschain.relayMinAmount) {
    await touch(prisma, d, { lastError: "BELOW_RELAY_MINIMUM" });
    return "skipped";
  }

  // 與結算、Exit 挑戰共用送出者金鑰：經 withSender 依序送出。該金鑰的 nonce 被其他交易使用時，
  // settlementPoster 會把自己未被納入的交易判定為 DROPPED 並重新排入（見 settlementPoster.js）。
  const solver = crosschain.getSolver(signer.getSender(chain.getProvider()));

  return withSender(async () => {
    // 排隊期間可能已被別人完成
    if ((await crosschain.isNonceUsed(d.cctpNonce)) !== false) return "unknown";
    let tx;
    try {
      tx = await solver.settle(d.message, d.attestation);
    } catch (e) {
      // 估算時即 revert：交易沒有送出。其他錯誤（廣播回應遺失等）：結果未知，留給下一輪以 usedNonces 判斷
      if (e.code === "CALL_EXCEPTION") return settleRejected(prisma, d, shortMessage(e));
      await touch(prisma, d, { lastError: `settle outcome unknown: ${shortMessage(e)}`.slice(0, 500) });
      return "unknown";
    }
    let receipt;
    try {
      receipt = await tx.wait(1, config.crosschain.txTimeoutMs);
    } catch (e) {
      if (e.code === "CALL_EXCEPTION") return settleRejected(prisma, d, `reverted on-chain: ${tx.hash}`);
      await touch(prisma, d, { lastError: `settle outcome unknown (${tx.hash}): ${e.shortMessage || e.message}`.slice(0, 500) });
      return "unknown";
    }
    if (!receipt || receipt.status !== 1) return settleRejected(prisma, d, `reverted on-chain: ${tx.hash}`);

    const result = outcomeFrom(receipt, d.intentId) || { outcome: d.status === "FRONTED" ? "REIMBURSED" : "DIRECT" };
    const block = await chain.getProvider().getBlock(receipt.blockNumber).catch(() => null);
    await complete(prisma, d, {
      ...result,
      settleTxHash: tx.hash.toLowerCase(),
      settleBlockNumber: BigInt(receipt.blockNumber),
      settledAt: block ? new Date(block.timestamp * 1000) : new Date(),
    });
    log("info", "cctp-relayer", "message settled", { id: d.id, intentId: d.intentId, outcome: result.outcome, txHash: tx.hash });
    return "settled";
  });
}

/**
 * 最終性核對：以收據記下的墊付與 settle，等 Indexer（依 finality）掃過該區塊後以鏡像的事件核對。
 * 鏡像存在 → 定案。鏡像不存在且鏈上也查不到 → 那筆交易被重組掉了：退回前一個狀態，讓 bot／relayer 重做。
 * 鏈上讀取未知時不動作。
 * @returns {Promise<{finalized:number, reopened:number}>}
 */
async function verifyFinality(prisma) {
  const out = { finalized: 0, reopened: 0 };
  const state = await prisma.indexerState.findUnique({ where: { id: stateId() } });
  if (!state) return out;
  const scanned = state.scannedBlock;
  const chainId = config.chain.chainId;

  // 墊付
  const fronted = await prisma.crossChainDeposit.findMany({
    where: { frontFinal: false, status: { in: ["FRONTED", "COMPLETED"] }, frontBlockNumber: { not: null, lte: scanned } },
    take: BATCH,
  });
  for (const d of fronted) {
    const mirror = await prisma.solverEvent.findFirst({ where: { chainId, kind: "FULFILLED", intentId: d.intentId } });
    if (mirror) {
      await prisma.crossChainDeposit.update({
        where: { id: d.id },
        data: { frontFinal: true, frontTxHash: mirror.txHash, frontBlockNumber: mirror.blockNumber },
      });
      out.finalized++;
      continue;
    }
    const intent = await crosschain.getIntent(d.intentId);
    if (intent === null || intent.state !== S.NONE) continue; // 未知，或鏈上仍有紀錄（鏡像稍後會到）
    const r = await prisma.crossChainDeposit.updateMany({
      where: { id: d.id, status: "FRONTED", frontFinal: false },
      data: {
        status: "DETECTED",
        frontSolver: null,
        frontTxHash: null,
        frontBlockNumber: null,
        frontedAt: null,
        userAmount: null,
        platformFee: null,
        solverSpread: null,
        lastCheckedAt: new Date(),
      },
    });
    if (r.count > 0) {
      out.reopened++;
      log("alert", "cctp-relayer", "fronting transaction was reorged out; deposit reopened", { id: d.id, intentId: d.intentId, txHash: d.frontTxHash });
    }
  }

  // settle
  const settled = await prisma.crossChainDeposit.findMany({
    where: { settleFinal: false, status: "COMPLETED", settleBlockNumber: { not: null, lte: scanned } },
    take: BATCH,
  });
  for (const d of settled) {
    const mirror = await prisma.solverEvent.findFirst({ where: { chainId, cctpNonce: d.cctpNonce, kind: { in: ["SETTLED", "DIRECT"] } } });
    if (mirror) {
      await prisma.crossChainDeposit.update({
        where: { id: d.id },
        data: {
          settleFinal: true,
          settleTxHash: mirror.txHash,
          settleBlockNumber: mirror.blockNumber,
          outcome: mirror.kind === "SETTLED" ? "REIMBURSED" : "DIRECT",
        },
      });
      out.finalized++;
      continue;
    }
    const used = await crosschain.isNonceUsed(d.cctpNonce);
    if (used !== false) continue; // 未知，或訊息確實已被接收（鏡像稍後會到）
    // 是否仍處於已墊付狀態，以鏈上的 intent 為準
    const intent = await crosschain.getIntent(d.intentId);
    if (intent === null) continue;
    const stillFronted = intent.state === S.FRONTED;
    const r = await prisma.crossChainDeposit.updateMany({
      where: { id: d.id, status: "COMPLETED", settleFinal: false },
      data: {
        status: stillFronted ? "FRONTED" : "DETECTED",
        outcome: null,
        settleTxHash: null,
        settleBlockNumber: null,
        settledAt: null,
        lastCheckedAt: new Date(),
        ...(stillFronted ? {} : { userAmount: null, platformFee: null, solverSpread: null }),
      },
    });
    if (r.count > 0) {
      out.reopened++;
      log("alert", "cctp-relayer", "settle transaction was reorged out; deposit reopened", { id: d.id, cctpNonce: d.cctpNonce, txHash: d.settleTxHash });
    }
  }
  return out;
}

async function runOnce() {
  if (!crosschain.enabled()) return { disabled: true };
  const prisma = getPrisma();
  const out = { settled: 0, external: 0, pending: 0, unknown: 0, skipped: 0, errors: 0, finalized: 0, reopened: 0 };
  try {
    Object.assign(out, await verifyFinality(prisma));
  } catch (e) {
    out.errors++;
    log("error", "cctp-relayer", "finality verification failed", { error: e.message });
  }
  const rows = await prisma.crossChainDeposit.findMany({
    where: { status: { in: ["DETECTED", "FRONTED"] } },
    orderBy: [{ lastCheckedAt: { sort: "asc", nulls: "first" } }, { createdAt: "asc" }],
    take: BATCH,
  });
  for (const d of rows) {
    try {
      out[await processDeposit(prisma, d)]++;
    } catch (e) {
      out.errors++;
      log("error", "cctp-relayer", "deposit processing failed", { id: d.id, error: e.message });
    }
  }
  return out;
}

const loop = makeLoop("cctpRelayer", () => config.crosschain.relayerPollMs, runOnce);

module.exports = { ...loop, runOnce, matches, verifyFinality };
