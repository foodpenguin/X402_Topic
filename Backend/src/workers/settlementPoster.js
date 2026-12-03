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
//   DROPPED  被取代（同一 nonce 已被其他交易使用、本交易沒有收據，寬限期後再確認），或放棄（nonce 未用、所有版本兩次都不在交易池，
//            而且從未被接受時一直被拒或期限已近、曾被接受時期限已過；§17 規則 4）
//
// 不可違反的規則：
//   - 廣播前先保存簽名交易。廣播後的任何錯誤（逾時、連線中斷、節點回錯）都保持 SENDING，
//     不解除項目、不改帳本；只以收據與 nonce 判定結果。**結果未知不等於未執行。**
//   - 有未判明的交易時不送新批次。
//   - 項目是否入帳只由鏈上事件（Indexer）決定；本 worker 不寫帳本。
//   - 重新排入的項目即使先前其實已上鏈也安全：合約以 macaroonId 去重（ALREADY_SETTLED）。
//   - 在途交易的重送、加價、放棄與「被取代」的判定只依共用的規則（規格 v3 §17；sdk/common/txpool.js 的狀態機，
//     由 sdk/common/txrunner.js 執行），與供應商 SDK、Gasless 代送相同（第三輪審查 T-1～T-10）：
//       每一輪重送手續費最高的版本；有版本被接受過（或出現低於最低價格）才加價，以簽過的最高版本為基準；
//       nonce 被用掉而沒有收據時，寬限期後再查一次收據才判為 DROPPED；
//       放棄（DROPPED、註明原因）只在 nonce 未用、兩次相隔的檢查所有版本都不在交易池，而且從未被接受時拒絕次數或期限已近、
//       曾被接受時期限已過（第四輪審查 U-2）。被放棄的那一輪不再送新的批次（U-3）。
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

// 11～16 是委派金鑰簽的憑證（支出委託）的原因碼：11、12、14、15、16 永久，13 暫時（sdk/common/mandate.js）
const mandate = require("../../sdk/common/mandate");
const mandates = require("../indexer/mandates");
const R = { ALREADY_SETTLED: 1, DEADLINE_PASSED: 8, INVALID_SETTLEMENT_ATTESTATION: 9, INSUFFICIENT_BALANCE: 10, ...mandate.MANDATE_REASONS };
/** 永久的委託原因：重送也不會成功，排除出批次、不重試，由 expiryCron 到期時依 D22 沖銷（plan 5.6） */
const PERMANENT_MANDATE_REASONS = [11, 12, 14, 15, 16];

// 交易的重送、加價、放棄與「被取代」的判定：與供應商 SDK、Gasless 代送共用（規格 v3 §17）
const txpool = require("../../sdk/common/txpool");
const txrunner = require("../../sdk/common/txrunner");
const { OPEN, isLegacy, recordOf, earliestDeadline, saveUpdate, droppedUpdate, minedUpdate } = require("./settlementTx");
const { RevertTracker } = require("./revertTracker");
const clock = require("../core/clock");

const conflictError = () => Object.assign(new Error("settlement tx was updated by another worker"), { code: "STORE_CONFLICT" });

/** 送出後等待收據時，每一輪之間的間隔（Base 約 2 秒一個區塊；第四輪審查 U-9） */
const POLL_MS = 1_000;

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

/** txrunner 的 io：紀錄存在 SettlementTx（txState、txRev；轉換與寫入條件見 ./settlementTx），RPC 經 Gateway 的 provider，新版本以送出者金鑰簽名 */
function ioFor(prisma, stx, provider, sender, legacySettleBy = null) {
  return {
    async load() {
      const fresh = await prisma.settlementTx.findUnique({ where: { id: stx.id } });
      return fresh && OPEN.includes(fresh.status) ? recordOf(fresh, { legacySettleBy }) : null;
    },
    async save(rec) {
      const w = await prisma.settlementTx.updateMany(saveUpdate(stx, rec));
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
/**
 * 第三輪審查之前寫入的列沒有 settleBy：由所含項目的 ticket 的 settleDeadline 取最早的（第五輪審查 V-4）。
 * 算不出來時回傳 null（recordOf 視為從未被接受）並告警。
 */
async function legacySettleByOf(prisma, stx) {
  const items = await prisma.settlementTxItem.findMany({ where: { settlementTxId: stx.id }, include: { ticket: { select: { settleDeadline: true } } } });
  const settleBy = earliestDeadline(items.map((i) => i.ticket && i.ticket.settleDeadline));
  if (settleBy == null) {
    log("alert", "settlement", "legacy in-flight tx has no settlement deadline; treated as never accepted so repeated rejections can abandon it", {
      settlementTxId: stx.id,
      txHash: stx.txHash,
      items: items.length,
    });
  }
  return settleBy;
}

async function reconcileTx(prisma, stx) {
  const provider = chain.getProvider();
  const sender = signer.getSender(provider);
  let r;
  try {
    const legacySettleBy = isLegacy(stx) ? await legacySettleByOf(prisma, stx) : null;
    r = await txrunner.runRound(ioFor(prisma, stx, provider, sender, legacySettleBy), recordOf(stx, { legacySettleBy }), policy());
  } catch (e) {
    log("error", "settlement", "cannot determine tx outcome; keeping it in flight", { txHash: stx.txHash, error: e.message });
    return "pending";
  }
  for (const a of r.alerts) log("alert", "settlement", ALERT_TEXT[a.type] || a.type, { ...a, from: stx.fromAddress, settlementTxId: stx.id });
  // 簽名或寫回 SettlementTx 失敗：txrunner 不拋出，交易留在途；告警（alerts 依類別節流；第五輪審查 V-9）
  if (r.ioErrors > 0) log("alert", "settlement", "could not sign or save the in-flight tx; keeping it in flight", { txHash: stx.txHash, reason: r.reason, error: r.ioError, ioErrors: r.ioErrors });
  if (r.outcome === "mined") return finishMined(prisma, stx, r);
  if (r.outcome === "replaced") return finishDropped(prisma, stx, r.record, "nonce consumed by another transaction", "tx dropped (nonce consumed elsewhere); items requeued");
  if (r.outcome === "abandoned") {
    const done = await finishDropped(prisma, stx, r.record, `abandoned: ${r.reason}`, "in-flight settlement tx abandoned (nonce unused, not in the pool); items requeued");
    // 因節點連續明確拒絕而放棄：原因可能是這個送出者或節點層面的，同一輪再組新批次多半也會被拒（呼叫端據此停止這一輪）
    return done === "dropped" && /rejected \d+ times/.test(r.reason || "") ? "dropped-rejected" : done;
  }
  if (r.outcome === "gone") return "gone";
  return "pending";
}

/**
 * 依收據結案：交易標為 MINED；未入帳的項目放回佇列（是否入帳由 Indexer 依事件決定）。
 * @returns {Promise<"mined"|"reverted">} reverted：上鏈但整筆執行失敗（第五輪審查 V-7：呼叫端這一輪不再送這些項目）
 */
async function finishMined(prisma, stx, r) {
  const { receipt, hash } = r;
  const rec = r.record;
  const { applied, rejected } = parseReceipt(receipt);
  const done = await prisma.$transaction(async (tx) => {
    const w = await tx.settlementTx.updateMany(minedUpdate(stx, rec, { hash, receipt, applied: applied.size, skipped: rejected.size, minedAt: new Date() }));
    if (w.count !== 1) return false; // 另一個 worker 已結案
    const items = await tx.settlementTxItem.findMany({ where: { settlementTxId: stx.id }, include: { ticket: true } });
    for (const it of items) {
      const t = it.ticket;
      if (t.onChainStatus !== "SENDING") continue; // 已由 Indexer 或到期流程處理
      if (applied.has(t.macaroonIdHash)) continue; // 已入帳：等 Indexer 依事件標為 POSTED
      const reason = rejected.get(t.macaroonIdHash) ?? null;
      if (reason === R.ALREADY_SETTLED) continue; // 他人已代送：同樣等 Indexer
      // 委託憑證被合約以永久原因拒絕：之後的選批會排除它（selectCandidates），這裡是唯一一次告警
      if (t.mandateHash && mandate.isPermanentMandateReason(reason)) {
        log("alert", "settlement", "delegated settlement rejected on-chain for a permanent mandate reason; it will not be retried", {
          macaroonId: t.macaroonId,
          mandateHash: t.mandateHash,
          reason: abis.SETTLEMENT_REJECT_REASON[reason],
        });
      }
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
  return receipt.status === 1 ? "mined" : "reverted";
}

/**
 * 被取代（nonce 已被其他交易使用且沒有收據，寬限期後再確認）或放棄：標為 DROPPED、項目放回佇列。
 * 以 txRev 比較後寫入：另一個 worker 在判定之後更新了這筆交易（例如剛建立新版本）時不結案，下一輪重新判定。
 */
async function finishDropped(prisma, stx, rec, error, message) {
  const done = await prisma.$transaction(async (tx) => {
    const w = await tx.settlementTx.updateMany(droppedUpdate(stx, rec, error));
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

/**
 * 判定上一輪留下的在途交易。
 * @returns {Promise<{pending:number, dropped:string[][], rejected:number, reverted:string[][]}>}
 *   pending：仍在途的筆數；dropped：這一輪被判為被取代或放棄的交易，各自所含的項目；
 *   rejected：其中因節點連續明確拒絕而放棄的筆數；
 *   reverted：上鏈但執行失敗的交易，各自所含的項目（每筆分開，批次大小才不會被加總）
 */
async function reconcileOutstanding(prisma) {
  const outstanding = await prisma.settlementTx.findMany({
    where: { chainId: config.chain.chainId, status: { in: ["PENDING", "SENDING"] } },
    orderBy: { txNonce: "asc" },
  });
  const out = { pending: 0, dropped: [], rejected: 0, reverted: [] };
  for (const stx of outstanding) {
    const outcome = await reconcileTx(prisma, stx);
    if (outcome === "pending") out.pending++;
    else if (outcome === "dropped" || outcome === "dropped-rejected") {
      out.dropped.push(await itemsOf(prisma, stx.id));
      if (outcome === "dropped-rejected") out.rejected++;
    }
    else if (outcome === "reverted") out.reverted.push(await itemsOf(prisma, stx.id));
  }
  return out;
}

const itemsOf = async (prisma, settlementTxId) => (await prisma.settlementTxItem.findMany({ where: { settlementTxId }, select: { macaroonId: true } })).map((i) => i.macaroonId);

// ── 上鏈後執行失敗的批次（第五輪審查 V-7；規則見 ./revertTracker）────────
// 預檢逐筆模擬通過，整批上鏈卻執行失敗（例如 gas 估計不足）。狀態只存在這個行程（重啟後重新累計）。
const reverts = new RevertTracker({ windowMs: () => config.settlement.revertWindowMs, holdMs: () => config.settlement.revertHoldMs });

/** 一筆交易執行失敗：記錄並告警；單獨送出仍失敗的憑證開始暫停自動重送 */
function noteReverted(ids, txHash = null) {
  const held = reverts.reverted(ids, clock.nowMs());
  if (held.length) {
    log("alert", "settlement", "a settlement item reverted even when sent alone; automatic resends are paused for it, check it manually", {
      items: held,
      txHash,
      heldUntil: new Date(reverts.get(held[0]).heldUntil).toISOString(),
    });
  }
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

async function selectCandidates(prisma, { limit, exclude, urgentOnly, only = null }) {
  return prisma.$queryRawUnsafe(
    `SELECT t."macaroonId",
            EXISTS (SELECT 1 FROM "ExitRequest" e
                    WHERE e."account" = t."userAddress" AND e."chainId" = t."chainId" AND e."status" = 'ACTIVE') AS urgent
     FROM "MacaroonTicket" t
     WHERE t."status" = 'SETTLED' AND t."onChainStatus" = 'QUEUED' AND t."chainId" = $1
       AND COALESCE(t."actualAmount", 0) > 0
       -- COALESCE：lastRejectReason 為 NULL 時 NULL = ANY(...) 是 NULL，NOT NULL 仍是 NULL，整列會被誤排除
       AND NOT (t."mandateHash" IS NOT NULL AND COALESCE(t."lastRejectReason", 0) = ANY($6::int[]))
       AND NOT (t."macaroonId" = ANY($2::text[]))
       AND ($3::boolean = false OR EXISTS (
             SELECT 1 FROM "ExitRequest" e
             WHERE e."account" = t."userAddress" AND e."chainId" = t."chainId" AND e."status" = 'ACTIVE'))
       AND ($5::text[] IS NULL OR t."macaroonId" = ANY($5::text[]))
     ORDER BY urgent DESC, t."settledAt" ASC
     LIMIT $4`,
    config.chain.chainId,
    exclude,
    urgentOnly,
    limit,
    only,
    PERMANENT_MANDATE_REASONS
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
        const item = toItem(t);
        const [applied] = await vault.postSettlement.staticCall([item]);
        if (applied !== 1n) {
          // 委託憑證：先以鏈上委託狀態歸類（與合約相同的順序）。歸類不出（委託這一層沒有問題、或鏈上讀不到）才走下面的一般判斷
          let classified = 0;
          if (t.mandateHash) classified = (await mandates.classifyRejection(vault, t, item, t.actualAmount, nowSec)) || 0;
          if (classified !== 0) reason = classified;
          else {
            const avail = await chain.getVaultBalance(t.userAddress);
            reason = avail !== null && BigInt(avail) < t.actualAmount ? R.INSUFFICIENT_BALANCE : 0; // 0 = 模擬被拒、原因未能判定
          }
          // 競態：staticCall 只回傳筆數。上面 getSettlement 之後、模擬之前若有人代送了這張憑證，模擬的拒絕其實是 ALREADY_SETTLED，
          // 而它的結算已拉高委託的 spent，歸類會誤寫成永久的 15（之後被排除出批次，也不挑戰）。歸類「之後」再讀一次：
          // 已結算是單向的，此時仍未結算代表歸類讀到的狀態不含這張憑證。讀不到就不寫任何原因，留待下一輪
          const again = await chain.getSettlement(t.macaroonIdHash);
          if (again === null) {
            skipped.push({ t, reason: "CHAIN_UNKNOWN" });
            continue;
          }
          if (again.settled) reason = R.ALREADY_SETTLED;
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
        // 暫時的原因（餘額不足、13 尚未生效）每輪重試到 settleDeadline，info 等級；其餘告警。
        // 永久的委託原因寫入 lastRejectReason 後就被排除出批次，所以同一張憑證只會在這裡告警一次
        const transient = reason === R.INSUFFICIENT_BALANCE || reason === R.MANDATE_NOT_YET_VALID;
        log(transient ? "info" : "alert", "settlement", "item would be rejected; held back", {
          macaroonId: t.macaroonId,
          reason: abis.SETTLEMENT_REJECT_REASON[reason] || "UNKNOWN",
          ...(t.mandateHash ? { mandateHash: t.mandateHash, permanent: mandate.isPermanentMandateReason(reason) } : {}),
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
async function sendBatch(prisma, { exclude, urgentOnly, waitMs, only = null, limit = config.settlement.batchSize }) {
  const provider = chain.getProvider();
  const sender = signer.getSender(provider);
  const vault = chain.getVault(sender);

  const rows = await selectCandidates(prisma, { limit, exclude, urgentOnly, only });
  if (rows.length === 0) return { sent: 0, skipped: [] };
  const tickets = await prisma.macaroonTicket.findMany({ where: { macaroonId: { in: rows.map((r) => r.macaroonId) } } });
  const order = new Map(rows.map((r, i) => [r.macaroonId, i]));
  tickets.sort((a, b) => order.get(a.macaroonId) - order.get(b.macaroonId));

  const head = await provider.getBlock("latest");
  const pre = await precheck(prisma, tickets, vault, head.timestamp);
  const skippedIds = pre.skipped.map((s) => s.t.macaroonId);
  if (pre.ok.length === 0) return { sent: 0, skipped: skippedIds };
  const ok = pre.ok;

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
    await new Promise((r) => setTimeout(r, POLL_MS));
    const fresh = await prisma.settlementTx.findUnique({ where: { id: stx.id } });
    outcome = await reconcileTx(prisma, fresh);
  }
  const ids = ok.map((t) => t.macaroonId);
  if (outcome === "reverted") noteReverted(ids, txHash);
  else if (outcome === "mined") reverts.mined(ids);
  return { sent: ok.length, txHash, outcome, skipped: skippedIds, items: ids };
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

  const prev = await reconcileOutstanding(prisma);
  out.inFlight = prev.pending;
  out.requeued = await sweepStuck(prisma);
  // 上一輪留下的交易上鏈但執行失敗：先記錄（每筆分開，批次大小各自的，第 6 項）。即使另有交易仍在途、這一輪提早結束也要記錄，否則這次失敗不計入
  for (const ids of prev.reverted) {
    noteReverted(ids);
    out.reverted = (out.reverted || 0) + ids.length;
    log("alert", "settlement", "settlement batch reverted on-chain; its items are held back for the rest of this run", { items: ids.length });
  }
  if (out.inFlight > 0) {
    log("info", "settlement", "previous tx still in flight; not sending new batches", { inFlight: out.inFlight });
    return out;
  }
  // 因節點連續明確拒絕而放棄：原因可能是系統性的（送出者或節點），這一輪不再送任何批次，下一輪重新預檢（V-6）
  if (prev.rejected > 0) {
    out.dropped = prev.dropped.length;
    log("info", "settlement", "an in-flight tx was abandoned after repeated node rejections; not sending new batches until the next run", { dropped: prev.dropped.length });
    return out;
  }

  const now = clock.nowMs();
  reverts.prune(now);
  const exclude = reverts.held(now); // 單獨送出仍失敗、暫停中的憑證
  // 上一輪留下的交易在這一輪被判為被取代或放棄：這些項目這一輪不送、下一輪重新預檢（第五輪審查 V-6；否則會立刻以同樣的原因重組）。
  // 其他項目照常送出：期限近的項目不必因此多等一輪（審查第五輪後的第 7 項）
  if (prev.dropped.length) {
    out.dropped = prev.dropped.length;
    for (const ids of prev.dropped) exclude.push(...ids);
    log("info", "settlement", "an in-flight tx was replaced or abandoned; its items are held back for the rest of this run", { dropped: prev.dropped.length });
  }
  // 上一輪留下、上鏈但執行失敗的交易的項目：這一輪不送（已在上面記錄）
  for (const ids of prev.reverted) exclude.push(...ids);
  // 可疑的憑證不和其他憑證一起送：正常批次送完後再分開處理
  const suspects = reverts.suspects(now).filter((id) => !exclude.includes(id));
  exclude.push(...suspects);

  // 回傳 true：這一輪不再送任何批次
  const handle = (r) => {
    exclude.push(...r.skipped);
    out.heldBack += r.skipped.length;
    if (r.outcome === "contended") return "stop"; // 另一個 worker 同時用同一個 nonce 建立了交易
    if (r.sent === 0) return r.skipped.length === 0 ? "empty" : "continue";
    out.batches++;
    out.sent += r.sent;
    if (r.outcome === "pending") {
      out.inFlight = 1;
      return "stop"; // 結果未判明前不送下一批
    }
    if (r.outcome === "reverted") {
      // 上鏈但執行失敗：這一輪不再送任何批次（審查第五輪後的第 5 項：原因可能是系統性的，例如 gas 估計不足，
      // 繼續送只會讓每一批都失敗、都付 gas）；這些項目之後依 revertTracker 的規則分開處理
      exclude.push(...r.items);
      out.reverted = (out.reverted || 0) + r.items.length;
      log("alert", "settlement", "settlement batch reverted on-chain; no more batches this run", { txHash: r.txHash, items: r.items.length, count: reverts.get(r.items[0])?.count || 1 });
      return "stop";
    }
    // 被取代、放棄（DROPPED）或已由另一個 worker 結案：這一輪不再送（第四輪審查 U-3：否則同一批會在一輪內重建多次）
    if (r.outcome !== "mined") return "stop";
    return "continue";
  };

  let stopped = false;
  for (let i = 0; i < config.settlement.maxBatchesPerRun && !stopped; i++) {
    const h = handle(await sendBatch(prisma, { exclude, urgentOnly, waitMs }));
    if (h === "empty") break;
    stopped = h === "stop";
  }
  // 可疑的憑證：一批一批以一半的大小送出，任何一批失敗就停（審查第五輪後的第 3、4 項）
  let left = suspects;
  for (let i = 0; i < config.settlement.maxBatchesPerRun && !stopped && left.length; i++) {
    const batch = left.slice(0, reverts.nextSize(left));
    const r = await sendBatch(prisma, { exclude: [], urgentOnly, waitMs, only: batch, limit: batch.length });
    left = left.filter((id) => !batch.includes(id));
    const h = handle(r);
    if (h === "empty") {
      // 已不在佇列（由供應商自行結算、逾期或到期釋放）：不再追蹤（urgentOnly 的執行只選得到 Exit 帳戶的項目，不能據此判斷）
      if (!urgentOnly) reverts.forget(batch);
      continue;
    }
    stopped = h === "stop";
  }

  if (out.batches > 0 || out.requeued > 0) log("info", "settlement", "run complete", out);
  return out;
}

const loop = makeLoop("settlement", () => config.settlement.intervalMs, () => runOnce());

module.exports = { ...loop, runOnce, reconcileOutstanding, reconcileTx, sweepStuck, toItem, precheck, selectCandidates, PERMANENT_MANDATE_REASONS };
