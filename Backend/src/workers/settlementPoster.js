// src/workers/settlementPoster.js
// 結算代送（規格 v3 §9；D19；TASK-BE-08／BE-09／BE-17）
//
// 把已鏈下結算（SETTLED、onChainStatus = QUEUED）的憑證以 Vault.postSettlement 送上鏈。
// 送出者金鑰沒有任何鏈上特權：合約逐筆驗證使用者簽名、圈存附署、供應商簽名與結算附署。
//
// 交易狀態機（SettlementTx）：
//   PENDING  已在 PG 保存簽名交易、hash、nonce 與項目（尚未廣播，或廣播結果未寫回）
//   SENDING  已廣播；結果未知
//   MINED    已取得收據
//   DROPPED  被取代（同一 nonce 已被其他交易使用、本交易沒有收據，寬限期後再確認），或放棄（nonce 未用、所有版本兩次都不在交易池、一直被拒；§17 規則 4）
//
// 不可違反的規則：
//   - 廣播前先保存簽名交易。廣播後的任何錯誤（逾時、連線中斷、節點回錯）都保持 SENDING，
//     不解除項目、不改帳本；只以收據與 nonce 判定結果。**結果未知不等於未執行。**
//   - 有未判明的交易時不送新批次。
//   - 項目是否入帳只由鏈上事件（Indexer）決定；本 worker 不寫帳本。
//   - 重新排入的項目即使先前其實已上鏈也安全：合約以 macaroonId 去重（ALREADY_SETTLED）。
//   - 在途交易的重送、加價、放棄與「被取代」的判定只依共用的規則（規格 v3 §17；sdk/common/txpool.js 的狀態機，
//     由 sdk/common/txrunner.js 執行），與供應商 SDK、Gasless 代送相同（第三輪審查 T-1～T-10）：
//       每一輪重送手續費最高的版本；加價以簽過的最高版本為基準、計時從最後一個版本的建立時間起算；
//       nonce 被用掉而沒有收據時，寬限期後再查一次收據才判為 DROPPED；
//       放棄（DROPPED、註明原因）只在 nonce 未用、兩次相隔的檢查所有版本都不在交易池、而且拒絕次數或期限的條件成立時。
//   - 在途紀錄（txState）以 txRev 比較後寫入；另一個 worker 已更新時重新讀取、重新判定，新版本保存失敗就不廣播。
//
// 每次觸發處理多個有界批次直到沒有積壓或達到上限（D19）；Exit 進行中帳戶的項目優先。

"use strict";

const { ethers } = require("ethers");
const { config } = require("../core/config");
const { getPrisma } = require("../core/db");
const eip712 = require("../core/eip712");
const credential = require("../core/credential");
const signer = require("../signer");
const chain = require("../chain");
const abis = require("../chain/abis");
const { makeLoop, withSender, log } = require("./loop");

const R = { ALREADY_SETTLED: 1, DEADLINE_PASSED: 8, INVALID_SETTLEMENT_ATTESTATION: 9, INSUFFICIENT_BALANCE: 10 };

// 交易的重送、加價、放棄與「被取代」的判定：與供應商 SDK、Gasless 代送共用（規格 v3 §17）
const txpool = require("../../sdk/common/txpool");
const txrunner = require("../../sdk/common/txrunner");
const { versionFromRaw } = require("../chain/txversion");
const clock = require("../core/clock");

const OPEN = ["PENDING", "SENDING"];
const conflictError = () => Object.assign(new Error("settlement tx was updated by another worker"), { code: "STORE_CONFLICT" });
const ACCEPTED_LIKE = new Set([txpool.CLASS.ACCEPTED, txpool.CLASS.KNOWN]);

/** 共用規則的參數（§17.5） */
function policy() {
  const s = config.settlement;
  return {
    bumpAfterMs: s.feeBumpAfterMs,
    bumpPercent: s.feeBumpPercent,
    maxFeeMultiplier: s.maxFeeMultiplier,
    maxRejections: s.maxRejections,
    abandonMarginSec: s.abandonMarginSeconds,
    absentRecheckMs: s.absentRecheckMs,
    replacedGraceMs: s.replacedGraceMs,
    rebroadcastMs: s.rebroadcastMs,
  };
}

/**
 * SettlementTx 資料列 → 共用的在途紀錄。第三輪審查之前寫入的列沒有 txState：由 txHash／rawTx（第一版）與 replacements（重簽的版本）組出，
 * 舊版本上的 status 標記（underpriced）不再使用（規則 2）。_rev 是比較後寫入用的 txRev。
 */
function recordOf(stx) {
  const st = stx.txState && typeof stx.txState === "object" && !Array.isArray(stx.txState) ? stx.txState : {};
  const created = stx.createdAt.getTime();
  const versions =
    Array.isArray(st.versions) && st.versions.length
      ? st.versions
      : [versionFromRaw(stx.rawTx, created), ...(Array.isArray(stx.replacements) ? stx.replacements : []).map((r) => versionFromRaw(r.rawTx, Date.parse(r.signedAt) || created))];
  return {
    nonce: stx.txNonce,
    versions,
    rejections: st.rejections || 0,
    belowMinimum: st.belowMinimum || 0,
    capAlerted: !!st.capAlerted,
    absentSince: st.absentSince ?? null,
    nonceUsedSince: st.nonceUsedSince ?? null,
    settleBy: st.settleBy ?? null,
    _rev: stx.txRev,
  };
}

function stateOf(rec) {
  const { _rev, ...state } = rec;
  return state;
}

/** replacements 欄位與 txState 同步（第一版以外的版本），供舊版程式讀取 */
const mirror = (versions) =>
  versions.map((v) => ({ txHash: v.hash, rawTx: v.raw, signedAt: new Date(v.signedAt).toISOString(), maxFeePerGas: v.maxFeePerGas, maxPriorityFeePerGas: v.maxPriorityFeePerGas }));

/** txrunner 的 io：紀錄存在 SettlementTx（txState、txRev），RPC 經 Gateway 的 provider，新版本以送出者金鑰簽名 */
function ioFor(prisma, stx, provider, sender) {
  return {
    async load() {
      const fresh = await prisma.settlementTx.findUnique({ where: { id: stx.id } });
      return fresh && OPEN.includes(fresh.status) ? recordOf(fresh) : null;
    },
    async save(rec) {
      const all = rec.versions.flatMap((v) => v.broadcasts || []);
      const firstAt = all.reduce((m, b) => (m === null || b.first < m ? b.first : m), null);
      const top = txpool.highestVersion(rec.versions);
      const lastB = (top.broadcasts || [])[(top.broadcasts || []).length - 1];
      const data = { txState: stateOf(rec), txRev: { increment: 1 }, replacements: mirror(rec.versions.slice(1)) };
      // 廣播過（不論結果）＝結果未知：之後只以收據與 nonce 判定
      if (firstAt !== null) Object.assign(data, { status: "SENDING", sentAt: new Date(firstAt) });
      if (lastB) data.error = ACCEPTED_LIKE.has(lastB.result) ? null : `broadcast: ${lastB.error}`.slice(0, 500);
      const w = await prisma.settlementTx.updateMany({ where: { id: stx.id, txRev: rec._rev, status: { in: OPEN } }, data });
      if (w.count !== 1) throw conflictError();
      return { ...rec, _rev: rec._rev + 1 };
    },
    nonce: () => provider.getTransactionCount(stx.fromAddress, "latest"),
    receipt: (hash) => provider.getTransactionReceipt(hash),
    inPool: async (hash) => (await provider.getTransaction(hash)) !== null,
    market: async () => {
      const f = await provider.getFeeData();
      return { maxFeePerGas: f.maxFeePerGas, maxPriorityFeePerGas: f.maxPriorityFeePerGas, gasPrice: f.gasPrice };
    },
    send: (raw) => provider.broadcastTransaction(raw),
    async sign(fees, rec) {
      const base = ethers.Transaction.from(rec.versions[0].raw);
      const raw = await sender.signTransaction({
        type: 2,
        chainId: config.chain.chainId,
        nonce: base.nonce,
        to: base.to,
        data: base.data,
        gasLimit: base.gasLimit,
        maxFeePerGas: fees.maxFeePerGas,
        maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
      });
      return { raw, hash: ethers.keccak256(raw) };
    },
    now: () => clock.nowMs(),
    chainNow: async () => (await provider.getBlock("latest")).timestamp,
  };
}

const ALERT_TEXT = {
  fee_cap_reached: "tx still pending at the fee cap; a replacement would not be 10% above the highest signed version, not bumping further",
  insufficient_funds: "settlement sender cannot pay for gas; keep it funded (the transaction is retried every round)",
  below_minimum_price: "node rejected the settlement tx as below its minimum price; bumping the fee",
};

function toItem(ticket) {
  return eip712.toSettlementItem(
    credential.buildEvidence({ chainId: config.chain.chainId, vault: config.chain.contracts.vault, ticket })
  );
}

// ── 判定既有交易 ────────────────────────────

/** 依收據結案；回傳各項目的拒絕原因（macaroonIdHash → reason） */
function parseReceipt(receipt) {
  const iface = new ethers.Interface(abis.VAULT_ABI);
  const vault = config.chain.contracts.vault.toLowerCase();
  const applied = new Set();
  const rejected = new Map();
  for (const l of receipt.logs) {
    if (l.address.toLowerCase() !== vault) continue;
    let p;
    try {
      p = iface.parseLog({ topics: [...l.topics], data: l.data });
    } catch {
      continue;
    }
    if (p?.name === "SettlementItemApplied") applied.add(p.args.macaroonId.toLowerCase());
    if (p?.name === "SettlementItemRejected") rejected.set(p.args.macaroonId.toLowerCase(), Number(p.args.reason));
  }
  return { applied, rejected };
}

/**
 * 判定一筆未結案的交易：一輪「觀察 → 共用規則 → 執行」（規格 v3 §17）。任何一個版本有收據即結案。
 * @returns {Promise<'mined'|'dropped'|'pending'|'gone'>}  gone：已由另一個 worker 結案
 */
async function reconcileTx(prisma, stx) {
  const provider = chain.getProvider();
  const sender = signer.getSender(provider);
  let r;
  try {
    r = await txrunner.runRound(ioFor(prisma, stx, provider, sender), recordOf(stx), policy());
  } catch (e) {
    log("error", "settlement", "cannot determine tx outcome; keeping it in flight", { txHash: stx.txHash, error: e.message });
    return "pending";
  }
  for (const a of r.alerts) log("alert", "settlement", ALERT_TEXT[a.type] || a.type, { ...a, from: stx.fromAddress, settlementTxId: stx.id });
  if (r.outcome === "mined") return finishMined(prisma, stx, r);
  if (r.outcome === "replaced") return finishDropped(prisma, stx, r.record, "nonce consumed by another transaction", "tx dropped (nonce consumed elsewhere); items requeued");
  if (r.outcome === "abandoned") {
    return finishDropped(prisma, stx, r.record, `abandoned: ${r.reason}`, "in-flight settlement tx abandoned (nonce unused, not in the pool); items requeued");
  }
  if (r.outcome === "gone") return "gone";
  return "pending";
}

/** 依收據結案：交易標為 MINED；未入帳的項目放回佇列（是否入帳由 Indexer 依事件決定） */
async function finishMined(prisma, stx, r) {
  const { receipt, hash } = r;
  const rec = r.record;
  const mined = rec.versions.find((v) => v.hash === hash);
  const { applied, rejected } = parseReceipt(receipt);
  const done = await prisma.$transaction(async (tx) => {
    const w = await tx.settlementTx.updateMany({
      where: { id: stx.id, status: { in: OPEN } },
      data: {
        status: "MINED",
        appliedCount: applied.size,
        skippedCount: rejected.size,
        blockNumber: BigInt(receipt.blockNumber),
        minedAt: new Date(),
        error: receipt.status === 1 ? null : "transaction reverted",
        txState: stateOf(rec),
        txRev: { increment: 1 },
        // 上鏈的是重簽的版本時，以它為這筆交易的雜湊；所有版本仍保存在 txState
        ...(hash !== stx.txHash ? { txHash: hash, rawTx: mined.raw, replacements: mirror(rec.versions.filter((v) => v.hash !== hash)) } : {}),
      },
    });
    if (w.count !== 1) return false; // 另一個 worker 已結案
    const items = await tx.settlementTxItem.findMany({ where: { settlementTxId: stx.id }, include: { ticket: true } });
    for (const it of items) {
      const t = it.ticket;
      if (t.onChainStatus !== "SENDING") continue; // 已由 Indexer 或到期流程處理
      if (applied.has(t.macaroonIdHash)) continue; // 已入帳：等 Indexer 依事件標為 POSTED
      const reason = rejected.get(t.macaroonIdHash) ?? null;
      if (reason === R.ALREADY_SETTLED) continue; // 他人已代送：同樣等 Indexer
      // 未入帳（整筆 revert 或逐筆被拒）：回到佇列，下一輪重新檢查
      await tx.macaroonTicket.updateMany({
        where: { macaroonId: t.macaroonId, onChainStatus: "SENDING" },
        data: { onChainStatus: "QUEUED", lastRejectReason: reason },
      });
    }
    return true;
  });
  if (done) {
    log("info", "settlement", "tx mined", { txHash: hash, status: receipt.status, applied: applied.size, rejected: rejected.size, gasUsed: receipt.gasUsed, versions: rec.versions.length });
  }
  return "mined";
}

/**
 * 被取代（nonce 已被其他交易使用且沒有收據，寬限期後再確認）或放棄：標為 DROPPED、項目放回佇列。
 * 以 txRev 比較後寫入：另一個 worker 在判定之後更新了這筆交易（例如剛建立新版本）時不結案，下一輪重新判定。
 */
async function finishDropped(prisma, stx, rec, error, message) {
  const done = await prisma.$transaction(async (tx) => {
    const w = await tx.settlementTx.updateMany({
      where: { id: stx.id, txRev: rec._rev, status: { in: OPEN } },
      data: { status: "DROPPED", error, txState: stateOf(rec), txRev: { increment: 1 } },
    });
    if (w.count !== 1) return false;
    const items = await tx.settlementTxItem.findMany({ where: { settlementTxId: stx.id } });
    await tx.macaroonTicket.updateMany({
      where: { macaroonId: { in: items.map((i) => i.macaroonId) }, onChainStatus: "SENDING" },
      data: { onChainStatus: "QUEUED" },
    });
    return true;
  });
  if (!done) return "pending";
  log("alert", "settlement", message, { txHash: stx.txHash, nonce: stx.txNonce, reason: error, versions: rec.versions.length });
  return "dropped";
}

async function reconcileOutstanding(prisma) {
  const outstanding = await prisma.settlementTx.findMany({
    where: { chainId: config.chain.chainId, status: { in: ["PENDING", "SENDING"] } },
    orderBy: { txNonce: "asc" },
  });
  let pending = 0;
  for (const stx of outstanding) {
    if ((await reconcileTx(prisma, stx)) === "pending") pending++;
  }
  return pending;
}

/**
 * 交易已結案（MINED／DROPPED）但項目仍停在 SENDING：通常是等待 Indexer 套用事件。
 * 若鏈上確認沒有結算紀錄（例如該區塊被重組），放回佇列。
 */
async function sweepStuck(prisma) {
  const cutoff = new Date(Date.now() - config.settlement.stuckSweepMs);
  const stuck = await prisma.$queryRawUnsafe(
    `SELECT t."macaroonId", t."macaroonIdHash" FROM "MacaroonTicket" t
     WHERE t."onChainStatus" = 'SENDING' AND t."chainId" = $1 AND t."updatedAt" < $2
       AND NOT EXISTS (
         SELECT 1 FROM "SettlementTxItem" i JOIN "SettlementTx" s ON s."id" = i."settlementTxId"
         WHERE i."macaroonId" = t."macaroonId" AND s."status" IN ('PENDING', 'SENDING')
       )
     LIMIT 200`,
    config.chain.chainId,
    cutoff
  );
  let requeued = 0;
  for (const t of stuck) {
    const rec = await chain.getSettlement(t.macaroonIdHash);
    if (rec === null || rec.settled) continue; // 未知或已結算：不動
    const r = await prisma.macaroonTicket.updateMany({
      where: { macaroonId: t.macaroonId, onChainStatus: "SENDING" },
      data: { onChainStatus: "QUEUED" },
    });
    requeued += r.count;
  }
  return requeued;
}

// ── 組批與送出 ──────────────────────────────

async function selectCandidates(prisma, { limit, exclude, urgentOnly }) {
  return prisma.$queryRawUnsafe(
    `SELECT t."macaroonId",
            EXISTS (SELECT 1 FROM "ExitRequest" e
                    WHERE e."account" = t."userAddress" AND e."chainId" = t."chainId" AND e."status" = 'ACTIVE') AS urgent
     FROM "MacaroonTicket" t
     WHERE t."status" = 'SETTLED' AND t."onChainStatus" = 'QUEUED' AND t."chainId" = $1
       AND COALESCE(t."actualAmount", 0) > 0
       AND NOT (t."macaroonId" = ANY($2::text[]))
       AND ($3::boolean = false OR EXISTS (
             SELECT 1 FROM "ExitRequest" e
             WHERE e."account" = t."userAddress" AND e."chainId" = t."chainId" AND e."status" = 'ACTIVE'))
     ORDER BY urgent DESC, t."settledAt" ASC
     LIMIT $4`,
    config.chain.chainId,
    exclude,
    urgentOnly,
    limit
  );
}

/** 逐筆預檢：回傳可送出的項目；會被拒的記錄原因並排除 */
async function precheck(prisma, tickets, vault, nowSec) {
  const ok = [];
  const skipped = [];
  for (const t of tickets) {
    let reason = null;
    const rec = await chain.getSettlement(t.macaroonIdHash);
    if (rec === null) {
      skipped.push({ t, reason: "CHAIN_UNKNOWN" });
      continue;
    }
    if (rec.settled) reason = R.ALREADY_SETTLED;
    else if (nowSec > Math.floor(t.settleDeadline.getTime() / 1000)) reason = R.DEADLINE_PASSED;
    else {
      try {
        const [applied] = await vault.postSettlement.staticCall([toItem(t)]);
        if (applied !== 1n) {
          const avail = await chain.getVaultBalance(t.userAddress);
          reason = avail !== null && BigInt(avail) < t.actualAmount ? R.INSUFFICIENT_BALANCE : 0; // 0 = 模擬被拒、原因未能判定
        }
      } catch (e) {
        skipped.push({ t, reason: "CHAIN_UNKNOWN", error: e.shortMessage || e.message });
        continue;
      }
    }
    if (reason === null) ok.push(t);
    else {
      skipped.push({ t, reason });
      if (reason !== R.ALREADY_SETTLED) {
        await prisma.macaroonTicket.updateMany({
          where: { macaroonId: t.macaroonId, onChainStatus: "QUEUED" },
          data: { lastRejectReason: reason },
        });
        log(reason === R.INSUFFICIENT_BALANCE ? "info" : "alert", "settlement", "item would be rejected; held back", {
          macaroonId: t.macaroonId,
          reason: abis.SETTLEMENT_REJECT_REASON[reason] || "UNKNOWN",
        });
      }
    }
  }
  return { ok, skipped };
}

/**
 * 送出一個批次
 * @returns {Promise<{sent:number, outcome?:string, txHash?:string, skipped:string[]}>}
 */
async function sendBatch(prisma, { exclude, urgentOnly, waitMs }) {
  const provider = chain.getProvider();
  const sender = signer.getSender(provider);
  const vault = chain.getVault(sender);

  const rows = await selectCandidates(prisma, { limit: config.settlement.batchSize, exclude, urgentOnly });
  if (rows.length === 0) return { sent: 0, skipped: [] };
  const tickets = await prisma.macaroonTicket.findMany({ where: { macaroonId: { in: rows.map((r) => r.macaroonId) } } });
  const order = new Map(rows.map((r, i) => [r.macaroonId, i]));
  tickets.sort((a, b) => order.get(a.macaroonId) - order.get(b.macaroonId));

  const head = await provider.getBlock("latest");
  const { ok, skipped } = await precheck(prisma, tickets, vault, head.timestamp);
  const skippedIds = skipped.map((s) => s.t.macaroonId);
  if (ok.length === 0) return { sent: 0, skipped: skippedIds };

  // 簽名交易（純計算與唯讀 RPC）
  const items = ok.map(toItem);
  const nonce = await provider.getTransactionCount(sender.address, "pending");
  const populated = await vault.postSettlement.populateTransaction(items);
  const gas = await provider.estimateGas({ ...populated, from: sender.address });
  const fee = await provider.getFeeData();
  const txReq = {
    ...populated,
    chainId: config.chain.chainId,
    nonce,
    gasLimit: (gas * 130n) / 100n,
    type: 2,
    maxFeePerGas: fee.maxFeePerGas ?? fee.gasPrice,
    maxPriorityFeePerGas: fee.maxPriorityFeePerGas ?? 0n,
  };
  const rawTx = await sender.signTransaction(txReq);
  const txHash = ethers.keccak256(rawTx);
  // 在途紀錄（§17.1）：第一版尚未廣播；settleBy 是項目中最早的結算期限（放棄的條件之一）
  const settleBy = Math.min(...ok.map((t) => Math.floor(t.settleDeadline.getTime() / 1000)));
  const txState = txpool.newRecord({ nonce, hash: txHash, raw: rawTx, fees: txReq, signedAt: clock.nowMs(), settleBy });

  // 先保存、再廣播：項目與交易在同一個 PG 交易內由 QUEUED 轉為 SENDING
  const stx = await prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRawUnsafe(
      `SELECT "macaroonId" FROM "MacaroonTicket"
       WHERE "macaroonId" = ANY($1::text[]) AND "status" = 'SETTLED' AND "onChainStatus" = 'QUEUED'
       FOR UPDATE`,
      ok.map((t) => t.macaroonId)
    );
    if (locked.length !== ok.length) return null; // 期間有項目狀態改變（其他行程或到期流程）：放棄本批，下一輪重組
    const created = await tx.settlementTx.create({
      data: {
        chainId: config.chain.chainId,
        status: "PENDING",
        fromAddress: sender.address,
        txNonce: nonce,
        txHash,
        rawTx,
        txState,
        itemCount: ok.length,
        items: { create: ok.map((t) => ({ macaroonId: t.macaroonId })) },
      },
    });
    await tx.macaroonTicket.updateMany({
      where: { macaroonId: { in: ok.map((t) => t.macaroonId) } },
      data: { onChainStatus: "SENDING" },
    });
    return created;
  }).catch((e) => {
    if (e.code === "P2002") return null; // 另一個行程已用同一 nonce 建立交易
    throw e;
  });
  if (!stx) return { sent: 0, skipped: skippedIds, outcome: "contended" };

  // 第一次廣播也依共用的規則（§17 規則 2：還沒廣播過的最高版本立即送出）。之後等待收據（有上限）；逾時則保持在途
  let outcome = await reconcileTx(prisma, stx);
  const deadline = Date.now() + waitMs;
  while (outcome === "pending" && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 500));
    const fresh = await prisma.settlementTx.findUnique({ where: { id: stx.id } });
    outcome = await reconcileTx(prisma, fresh);
  }
  return { sent: ok.length, txHash, outcome, skipped: skippedIds };
}

/**
 * 執行一輪
 * @param {object} [opts]
 * @param {boolean} [opts.urgentOnly] 只處理 Exit 進行中帳戶的項目（由 exitChallenger 觸發）
 * @param {number} [opts.waitMs] 每批等待收據的上限
 */
function runOnce(opts = {}) {
  return withSender(() => _runOnce(opts));
}

async function _runOnce({ urgentOnly = false, waitMs = config.settlement.txTimeoutMs } = {}) {
  const prisma = getPrisma();
  const out = { batches: 0, sent: 0, inFlight: 0, requeued: 0, heldBack: 0 };

  out.inFlight = await reconcileOutstanding(prisma);
  out.requeued = await sweepStuck(prisma);
  if (out.inFlight > 0) {
    log("info", "settlement", "previous tx still in flight; not sending new batches", { inFlight: out.inFlight });
    return out;
  }

  const exclude = [];
  for (let i = 0; i < config.settlement.maxBatchesPerRun; i++) {
    const r = await sendBatch(prisma, { exclude, urgentOnly, waitMs });
    exclude.push(...r.skipped);
    out.heldBack += r.skipped.length;
    if (r.sent === 0 && r.skipped.length === 0) break;
    if (r.sent > 0) {
      out.batches++;
      out.sent += r.sent;
      if (r.outcome === "pending") {
        out.inFlight = 1;
        break; // 結果未判明前不送下一批
      }
    }
    if (r.outcome === "contended") break;
  }

  if (out.batches > 0 || out.requeued > 0) log("info", "settlement", "run complete", out);
  return out;
}

const loop = makeLoop("settlement", () => config.settlement.intervalMs, () => runOnce());

module.exports = { ...loop, runOnce, reconcileOutstanding, reconcileTx, sweepStuck, toItem };
