// src/workers/settlementTx.js
// SettlementTx 資料列與共用的在途紀錄（規格 v3 §17.1）之間的轉換，以及結算代送比較後寫入的條件與內容（第四輪審查 U-10）。
// 純函式：不讀寫資料庫、不呼叫 RPC、不讀時鐘。src/workers/settlementPoster.js 以它們組出 Prisma 的 where／data；
// 單元測試（test/unit/settlement-tx.test.js）直接驗證，不需要資料庫。

"use strict";

const txpool = require("../../sdk/common/txpool");
const { versionFromRaw, legacyBroadcasts } = require("../chain/txversion");

/** 未結案的狀態 */
const OPEN = ["PENDING", "SENDING"];

/**
 * 資料列 → 在途紀錄。_rev 是比較後寫入用的 txRev。
 * 第三輪審查之前寫入的列沒有 txState：由 txHash／rawTx（第一版）與 replacements（重簽的版本）組出，
 * 舊版本上的 status 標記（underpriced）不再使用（規則 2）。這些列沒有逐次的廣播結果，第一版視為「可能已被接受」
 * （見 legacyBroadcasts）：期限之前不放棄（第四輪審查 U-2）。
 */
function recordOf(stx) {
  const st = stx.txState && typeof stx.txState === "object" && !Array.isArray(stx.txState) ? stx.txState : {};
  const created = stx.createdAt.getTime();
  let versions = Array.isArray(st.versions) && st.versions.length ? st.versions : null;
  if (!versions) {
    const replacements = Array.isArray(stx.replacements) ? stx.replacements : [];
    const first = versionFromRaw(stx.rawTx, created);
    versions = [
      { ...first, broadcasts: legacyBroadcasts(stx.sentAt ? stx.sentAt.getTime() : created) },
      ...replacements.map((r) => versionFromRaw(r.rawTx, Date.parse(r.signedAt) || created)),
    ];
  }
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

/** 在途紀錄 → txState 欄位（不含 _rev） */
function stateOf(rec) {
  const { _rev, ...state } = rec;
  return state;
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

module.exports = { OPEN, recordOf, stateOf, saveUpdate, droppedUpdate, minedUpdate };
