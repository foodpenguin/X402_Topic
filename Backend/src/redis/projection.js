// src/redis/projection.js
// 帳戶餘額投影 — PG Account 的唯讀快取
//
// 寫入：只由 outboxWorker（ACCOUNT_PROJECTION 事件）與重建腳本呼叫，以版本號保證只會前進。
// 讀取：讀取端點使用；快取未命中時回傳 null，由呼叫端改讀 PG（並可回填）。

"use strict";

const { getClient } = require("./client");
const { keys } = require("./keyBuilder");

const FIELDS = [
  "available",
  "locked",
  "spentUnposted",
  "withdrawPending",
  "earnedUnposted",
  "bondHeld",
  "disputeReserved",
  "totalEarned",
];

/**
 * 以 PG Account 列覆寫快照（僅在版本較新時）
 * @returns {Promise<boolean>} 是否實際寫入
 */
async function writeSnapshot(account) {
  const args = [];
  for (const f of FIELDS) args.push(f, BigInt(account[f] ?? 0n).toString());
  args.push("updatedAt", account.updatedAt ? new Date(account.updatedAt).toISOString() : new Date().toISOString());
  const r = await getClient().setSnapshotIfNewer(keys.account(account.address), BigInt(account.version).toString(), ...args);
  return r === 1;
}

/**
 * 修復用：先刪除既有快照再寫入。用於「版本相同但內容不符」的損壞快照 ——
 * 一般寫入只接受較新的版本，無法覆寫同版本的錯誤資料。
 * 刪除與寫入之間若有較新的投影寫入，本次寫入會因版本較舊而被拒絕（結果仍正確）。
 */
async function repairSnapshot(account) {
  await getClient().del(keys.account(account.address));
  return writeSnapshot(account);
}

/** @returns {Promise<object|null>} BigInt 欄位的快照；不存在時為 null */
async function readSnapshot(address) {
  const raw = await getClient().hgetall(keys.account(address));
  if (!raw || raw.version === undefined) return null;
  const out = { address, version: BigInt(raw.version), updatedAt: raw.updatedAt || null };
  for (const f of FIELDS) out[f] = BigInt(raw[f] ?? "0");
  return out;
}

/** 刪除本部署命名空間下的全部帳戶快照（重建前使用；不影響其他部署或其他應用的 key） */
async function clearAll() {
  const client = getClient();
  const pattern = keys.account("0x0000000000000000000000000000000000000000").replace(/0x0{40}$/, "*");
  let cursor = "0";
  let deleted = 0;
  do {
    const [next, found] = await client.scan(cursor, "MATCH", pattern, "COUNT", 500);
    cursor = next;
    if (found.length > 0) deleted += await client.del(...found);
  } while (cursor !== "0");
  return deleted;
}

module.exports = { FIELDS, writeSnapshot, repairSnapshot, readSnapshot, clearAll };
