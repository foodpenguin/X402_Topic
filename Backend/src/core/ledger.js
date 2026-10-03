// src/core/ledger.js
// PostgreSQL 權威帳本（D8，規格 v3 §7）
//
// 規則：
//   1. 每個資金效果是一筆 LedgerOp（唯一 opKey）加上若干 LedgerEntry。
//      同一 opKey 第二次套用是無動作 —— 重試、重放、並行 worker、重掃事件都不會重複記帳。
//   2. 分錄、Account 餘額、業務狀態與 Outbox 必須在**同一個 PG 交易**提交。
//      本模組的函式都接收交易 client，不自行開交易。
//   3. Account 是唯一的餘額來源。資金判斷（簽發、出金）必須先 lockAccount 再讀取。
//   4. available 允許為負（鏈上事實與鏈下帳不符時，例如雙簽或 Exit），不截斷；其餘各桶由 DB CHECK 保證非負。
//   5. Redis 只是投影：每次變動寫一筆 ACCOUNT_PROJECTION Outbox，由 outboxWorker 以版本號覆寫快照。

"use strict";

const { ethers } = require("ethers");
const { enqueueOutbox } = require("./db");

const BUCKET = Object.freeze({
  AVAILABLE: "AVAILABLE",
  LOCKED: "LOCKED",
  SPENT_UNPOSTED: "SPENT_UNPOSTED",
  WITHDRAW_PENDING: "WITHDRAW_PENDING",
  EARNED_UNPOSTED: "EARNED_UNPOSTED",
  BOND_HELD: "BOND_HELD",
});

const COLUMN = Object.freeze({
  AVAILABLE: "available",
  LOCKED: "locked",
  SPENT_UNPOSTED: "spentUnposted",
  WITHDRAW_PENDING: "withdrawPending",
  EARNED_UNPOSTED: "earnedUnposted",
  BOND_HELD: "bondHeld",
});

function addr(a) {
  return ethers.getAddress(a);
}

/** 確保帳戶列存在並以 FOR UPDATE 鎖定；回傳目前餘額（BigInt） */
async function lockAccount(tx, address) {
  const a = addr(address);
  await tx.$executeRawUnsafe(`INSERT INTO "Account" ("address", "updatedAt") VALUES ($1, now()) ON CONFLICT ("address") DO NOTHING`, a);
  const rows = await tx.$queryRawUnsafe(`SELECT * FROM "Account" WHERE "address" = $1 FOR UPDATE`, a);
  return rows[0];
}

/** 依地址排序後逐一鎖定，避免不同交易以相反順序取鎖造成死鎖 */
async function lockAccounts(tx, addresses) {
  const sorted = [...new Set(addresses.map(addr))].sort();
  const out = {};
  for (const a of sorted) out[a] = await lockAccount(tx, a);
  return out;
}

async function getAccount(client, address) {
  const row = await client.account.findUnique({ where: { address: addr(address) } });
  return (
    row || {
      address: addr(address),
      available: 0n,
      locked: 0n,
      spentUnposted: 0n,
      withdrawPending: 0n,
      earnedUnposted: 0n,
      bondHeld: 0n,
      disputeReserved: 0n,
      totalEarned: 0n,
      withdrawNonce: 0,
      version: 0n,
      updatedAt: null,
    }
  );
}

/** 可動用額 = AVAILABLE − 爭議保留（可為負） */
function spendable(account) {
  return BigInt(account.available) - BigInt(account.disputeReserved);
}

/**
 * 套用一個資金效果。
 *
 * @param tx Prisma 交易 client
 * @param {object} op
 * @param {string} op.opKey   唯一鍵（例如 `deposit:31337:0xabc…:0`）
 * @param {string} op.kind    deposit / lock / settle / expire / posted / void / withdraw / reclaim / …
 * @param {{address:string,bucket:string,delta:bigint}[]} op.entries  delta 為 0 的分錄會被略過
 * @param {{address:string,delta:bigint}[]} [op.earned]  供應商累計收益的變動（統計欄位，非分桶）
 * @returns {Promise<boolean>} true = 本次套用；false = 此 opKey 先前已套用（無動作）
 */
async function applyOp(tx, { opKey, kind, refType = null, refId = null, revertOf = null, entries, earned = [] }) {
  if (!opKey || !kind) throw new Error("applyOp: opKey 與 kind 必填");
  const earnedRows = earned
    .map((e) => ({ address: addr(e.address), delta: BigInt(e.delta).toString() }))
    .filter((e) => e.delta !== "0");
  const earnedJson = earnedRows.length > 0 ? JSON.stringify(earnedRows) : null;

  const inserted = await tx.$queryRawUnsafe(
    `INSERT INTO "LedgerOp" ("opKey", "kind", "refType", "refId", "revertOf", "earned")
     VALUES ($1, $2, $3, $4, $5, $6::jsonb)
     ON CONFLICT ("opKey") DO NOTHING
     RETURNING "opKey"`,
    opKey,
    kind,
    refType,
    refId === null ? null : String(refId),
    revertOf,
    earnedJson
  );
  if (inserted.length === 0) return false;

  // 依帳戶彙總各桶變動
  const perAccount = new Map();
  const touch = (a) => {
    if (!perAccount.has(a)) perAccount.set(a, { deltas: {}, earned: 0n });
    return perAccount.get(a);
  };
  const rows = [];
  for (const e of entries) {
    const delta = BigInt(e.delta);
    if (delta === 0n) continue;
    if (!COLUMN[e.bucket]) throw new Error(`applyOp: 未知的分桶 ${e.bucket}`);
    const a = addr(e.address);
    const acc = touch(a);
    acc.deltas[e.bucket] = (acc.deltas[e.bucket] || 0n) + delta;
    rows.push({ opKey, address: a, bucket: e.bucket, delta });
  }
  for (const e of earned) {
    const delta = BigInt(e.delta);
    if (delta !== 0n) touch(addr(e.address)).earned += delta;
  }

  // 依地址排序更新，避免死鎖
  for (const a of [...perAccount.keys()].sort()) {
    const { deltas, earned: earnedDelta } = perAccount.get(a);
    const sets = [`"version" = "Account"."version" + 1`, `"updatedAt" = now()`];
    const params = [a];
    for (const [bucket, delta] of Object.entries(deltas)) {
      params.push(delta.toString());
      sets.push(`"${COLUMN[bucket]}" = "Account"."${COLUMN[bucket]}" + $${params.length}::bigint`);
    }
    if (earnedDelta !== 0n) {
      params.push(earnedDelta.toString());
      sets.push(`"totalEarned" = "Account"."totalEarned" + $${params.length}::bigint`);
    }
    await tx.$executeRawUnsafe(
      `INSERT INTO "Account" ("address", "updatedAt") VALUES ($1, now()) ON CONFLICT ("address") DO NOTHING`,
      a
    );
    await tx.$executeRawUnsafe(`UPDATE "Account" SET ${sets.join(", ")} WHERE "address" = $1`, ...params);
    await enqueueProjection(tx, a);
  }

  if (rows.length > 0) await tx.ledgerEntry.createMany({ data: rows });
  return true;
}

/**
 * 撤銷一個已套用的資金效果（重組時使用）。產生反向分錄，opKey 為 `revert:{原 opKey}`。
 * @returns {Promise<boolean>} 是否實際撤銷（原 op 不存在或已撤銷過則為 false）
 */
async function revertOp(tx, opKey) {
  const op = await tx.ledgerOp.findUnique({ where: { opKey }, include: { entries: true } });
  if (!op) return false;
  return applyOp(tx, {
    opKey: `revert:${opKey}`,
    kind: `revert-${op.kind}`,
    refType: op.refType,
    refId: op.refId,
    revertOf: opKey,
    entries: op.entries.map((e) => ({ address: e.address, bucket: e.bucket, delta: -BigInt(e.delta) })),
    earned: (op.earned || []).map((e) => ({ address: e.address, delta: -BigInt(e.delta) })),
  });
}

/** 鏡像鏈上爭議保留額（非分桶；以鏈上事件的絕對值覆寫） */
async function setDisputeReserved(tx, address, reserved) {
  const a = addr(address);
  await lockAccount(tx, a);
  await tx.$executeRawUnsafe(
    `UPDATE "Account" SET "disputeReserved" = $2::bigint, "version" = "version" + 1, "updatedAt" = now() WHERE "address" = $1`,
    a,
    BigInt(reserved).toString()
  );
  await enqueueProjection(tx, a);
}

/** 寫入 Redis 投影事件；outboxWorker 讀取 PG 當下的帳戶快照並以版本號覆寫 */
async function enqueueProjection(tx, address) {
  await enqueueOutbox(tx, {
    aggregateType: "Account",
    aggregateId: addr(address),
    eventType: "ACCOUNT_PROJECTION",
    payload: { address: addr(address) },
  });
}

module.exports = {
  BUCKET,
  COLUMN,
  lockAccount,
  lockAccounts,
  getAccount,
  spendable,
  applyOp,
  revertOp,
  setDisputeReserved,
  enqueueProjection,
};
