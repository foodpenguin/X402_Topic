// src/workers/settlementTx.js
// SettlementTx 資料列與共用的在途紀錄（規格 v3 §17.1）之間的轉換，以及結算代送比較後寫入的條件與內容（第四輪審查 U-10）。
// 純函式：不讀寫資料庫、不呼叫 RPC、不讀時鐘。src/workers/settlementPoster.js 以它們組出 Prisma 的 where／data；
// 單元測試（test/unit/settlement-tx.test.js）直接驗證，不需要資料庫。

"use strict";

const txpool = require("../../sdk/common/txpool");
const { versionFromRaw, legacyBroadcasts, stateOf } = require("../chain/txversion");

/** 未結案的狀態 */
const OPEN = ["PENDING", "SENDING"];

const stateObject = (stx) => (stx.txState && typeof stx.txState === "object" && !Array.isArray(stx.txState) ? stx.txState : {});

/**
 * 需要由項目補上結算期限的列：txState 沒有 settleBy。新列建立時一定帶 settleBy（sendBatch），所以只會是舊列：
 * 第三輪審查之前寫入、還沒有 txState 的，或被第四輪的程式存回過、有 versions 但沒有 settleBy 的。
 * 只看有沒有 versions 會漏掉後者，它們永遠不會被放棄，Gateway 在它結案前不送新批次（審查第五輪後的第 1 項）。
 */
function isLegacy(stx) {
  const st = stateObject(stx);
  return st.settleBy == null && !st.legacyChecked;
}

/**
 * 資料列 → 在途紀錄。_rev 是比較後寫入用的 txRev。
 * 第三輪審查之前寫入的列沒有 txState：由 txHash／rawTx（第一版）與 replacements（重簽的版本）組出，
 * 舊版本上的 status 標記（underpriced）不再使用（規則 2）。這些列沒有逐次的廣播結果，也沒有 settleBy：
 *   - legacySettleBy（項目中最早的結算期限，由呼叫端從 ticket 的 settleDeadline 算出）可知時，第一版視為「可能已被接受」
 *    （見 legacyBroadcasts）：期限之前不放棄（第四輪審查 U-2），期限過後依規則放棄；
 *   - 算不出來（null）時視為從未被接受，讓「連續被拒 N 次」的規則可以生效（第五輪審查 V-4：否則永遠不放棄，
 *     這筆在途期間 Gateway 不送新批次，所有供應商的結算都停住）。呼叫端另外發出告警。
 * 第一次保存後 txState 帶有 versions、settleBy（補不上時為 null）與 legacyChecked，之後不再需要 legacySettleBy。
 */
function recordOf(stx, { legacySettleBy = null } = {}) {
  const st = stateObject(stx);
  const created = stx.createdAt.getTime();
  let versions = Array.isArray(st.versions) && st.versions.length ? st.versions : null;
  let settleBy = st.settleBy ?? null;
  // 舊列只處理一次（legacyChecked 隨第一次寫回保存）：補不上期限時移除「被接受」的紀錄，若每次讀取都再移除一次，
  // 之後真的被節點接受的紀錄也會被移除，這筆就永遠不加價、在池中也不會被放棄，結算又會停住
  const legacy = isLegacy(stx);
  if (!versions) {
    const replacements = Array.isArray(stx.replacements) ? stx.replacements : [];
    const first = versionFromRaw(stx.rawTx, created);
    settleBy = legacySettleBy;
    versions = [
      { ...first, broadcasts: settleBy == null ? [] : legacyBroadcasts(stx.sentAt ? stx.sentAt.getTime() : created) },
      ...replacements.map((r) => versionFromRaw(r.rawTx, Date.parse(r.signedAt) || created)),
    ];
  } else if (legacy) {
    // 被第四輪存回過的舊列：versions 已在，期限沒有。補得上就用；補不上時與上面相同，視為從未被接受
    //（第四輪寫入的「被接受」紀錄可能沒有 legacy 標記，所以移除所有被接受的紀錄，而不是只移除有標記的）
    settleBy = legacySettleBy;
    if (settleBy == null) versions = versions.map((v) => ({ ...v, broadcasts: (v.broadcasts || []).filter((b) => !txpool.ACCEPTED_LIKE.has(b.result)) }));
  }
  return { ...txpool.normalizeRecord({ ...st, nonce: stx.txNonce, versions, settleBy, legacyChecked: st.legacyChecked || legacy }), _rev: stx.txRev };
}

/** 項目的結算期限（Date 或 null）→ 最早的期限（Unix 秒）；沒有任何期限時為 null */
function earliestDeadline(deadlines) {
  const secs = deadlines.filter((d) => d instanceof Date).map((d) => Math.floor(d.getTime() / 1000));
  return secs.length ? Math.min(...secs) : null;
}

/** replacements 欄位與 txState 同步（給定的版本），供舊版程式讀取 */
function mirror(versions) {
  return versions.map((v) => ({ txHash: v.hash, rawTx: v.raw, signedAt: new Date(v.signedAt).toISOString(), maxFeePerGas: v.maxFeePerGas, maxPriorityFeePerGas: v.maxPriorityFeePerGas }));
}

/**
 * 保存一輪的紀錄：同一筆、未結案、txRev 等於讀到的版本號才寫入（規則 6）。
 * 廣播過（不論結果）＝結果未知：轉為 SENDING，之後只以收據與 nonce 判定。error 是最高版本最近一次的廣播結果（被接受時清除）。
 */
function saveUpdate(stx, rec) {
  let firstAt = null;
  for (const v of rec.versions) for (const b of v.broadcasts || []) if (firstAt === null || b.first < firstAt) firstAt = b.first;
  const latest = txpool.latestBroadcast(txpool.highestVersion(rec.versions));
  const data = { txState: stateOf(rec), txRev: { increment: 1 }, replacements: mirror(rec.versions.slice(1)) };
  if (firstAt !== null) Object.assign(data, { status: "SENDING", sentAt: new Date(firstAt) });
  if (latest) data.error = txpool.ACCEPTED_LIKE.has(latest.result) ? null : `broadcast: ${latest.error}`.slice(0, 500);
  return { where: { id: stx.id, txRev: rec._rev, status: { in: OPEN } }, data };
}

/** 被取代或放棄：同一筆、未結案、txRev 等於判定時讀到的版本號才標為 DROPPED（另一個 worker 剛建立新版本時不結案） */
function droppedUpdate(stx, rec, error) {
  return { where: { id: stx.id, txRev: rec._rev, status: { in: OPEN } }, data: { status: "DROPPED", error, txState: stateOf(rec), txRev: { increment: 1 } } };
}

/**
 * 依收據結案（上鏈是事實，不比較 txRev）。上鏈的是重簽的版本時，以它為這筆交易的 txHash／rawTx，
 * replacements 改為其餘的版本；所有版本仍保存在 txState。
 * @param {{hash:string, receipt:object, applied:number, skipped:number, minedAt:Date}} m
 */
function minedUpdate(stx, rec, { hash, receipt, applied, skipped, minedAt }) {
  const mined = rec.versions.find((v) => v.hash === hash);
  return {
    where: { id: stx.id, status: { in: OPEN } },
    data: {
      status: "MINED",
      appliedCount: applied,
      skippedCount: skipped,
      blockNumber: BigInt(receipt.blockNumber),
      minedAt,
      error: receipt.status === 1 ? null : "transaction reverted",
      txState: stateOf(rec),
      txRev: { increment: 1 },
      ...(hash !== stx.txHash ? { txHash: hash, rawTx: mined.raw, replacements: mirror(rec.versions.filter((v) => v.hash !== hash)) } : {}),
    },
  };
}

module.exports = { OPEN, isLegacy, recordOf, earliestDeadline, stateOf, saveUpdate, droppedUpdate, minedUpdate };
