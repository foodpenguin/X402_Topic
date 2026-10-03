#!/usr/bin/env node
// scripts/rebuild-redis.js
// 由 PostgreSQL 重建 Redis 餘額投影（D8：Redis 是可重建的投影）
//
// 用途：Redis 資料遺失、換機、或懷疑投影不一致時。
//   node scripts/rebuild-redis.js            重建（先清除本部署命名空間下的帳戶快照，再由 PG 寫回）
//   node scripts/rebuild-redis.js --verify   只比對，不寫入；有差異時 exit 1
//
// 只讀取 PG 的 Account 表（權威帳本）並覆寫 Redis；不會修改 PG，也不會動到其他部署或其他應用的 key。
// 重建期間服務可以繼續運作：資金判斷只讀 PG；讀取端點在快取未命中時會改讀 PG。

"use strict";

const { getPrisma, disconnect } = require("../src/core/db");
const redis = require("../src/redis");

const PAGE = 500;

async function forEachAccount(prisma, fn) {
  let cursor = null;
  for (;;) {
    const rows = await prisma.account.findMany({
      orderBy: { address: "asc" },
      take: PAGE,
      ...(cursor ? { cursor: { address: cursor }, skip: 1 } : {}),
    });
    if (rows.length === 0) return;
    for (const r of rows) await fn(r);
    cursor = rows[rows.length - 1].address;
    if (rows.length < PAGE) return;
  }
}

/** @returns {Promise<{accounts:number, cleared:number, written:number}>} */
async function rebuild() {
  const prisma = getPrisma();
  const cleared = await redis.projection.clearAll();
  let accounts = 0;
  let written = 0;
  await forEachAccount(prisma, async (a) => {
    accounts++;
    if (await redis.projection.writeSnapshot(a)) written++;
  });
  return { accounts, cleared, written };
}

/** @returns {Promise<{accounts:number, mismatches:string[]}>} */
async function verify() {
  const prisma = getPrisma();
  const mismatches = [];
  let accounts = 0;
  await forEachAccount(prisma, async (a) => {
    accounts++;
    const snap = await redis.projection.readSnapshot(a.address);
    // 快照版本較新代表讀取 PG 之後帳戶又有變動，不算不一致
    if (snap && snap.version > a.version) return;
    const same = snap && snap.version === a.version && redis.projection.FIELDS.every((f) => snap[f] === BigInt(a[f]));
    if (!same) mismatches.push(a.address);
  });
  return { accounts, mismatches };
}

async function main() {
  const { validate } = require("../src/core/config");
  validate("script");
  await redis.initialize();
  const verifyOnly = process.argv.includes("--verify");
  if (!verifyOnly) {
    const r = await rebuild();
    console.log(JSON.stringify({ level: "info", msg: "redis projection rebuilt", ...r }));
  }
  const v = await verify();
  console.log(JSON.stringify({ level: v.mismatches.length ? "error" : "info", msg: "redis projection verified", ...v }));
  await disconnect();
  await redis.close();
  process.exit(v.mismatches.length ? 1 : 0);
}

if (require.main === module) {
  main().catch((e) => {
    console.error(JSON.stringify({ level: "fatal", msg: e.message, stack: e.stack }));
    process.exit(1);
  });
}

module.exports = { rebuild, verify };
