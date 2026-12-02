// test/integration/db01-session-timezone.test.js
// 真實 PostgreSQL：資料庫的預設時區不是 UTC 時，經 Prisma 寫入的時刻仍然正確（src/core/db.js 的 pgAdapterConfig）。
//
// 2026-12-01 事故：服務的 Postgres 以 Windows 的時區（Asia/Taipei）初始化，@prisma/adapter-pg 以不帶時區的 UTC 字串寫入
// timestamptz，伺服器當成台北時間解讀 → 寫入的時刻早 8 小時，到期 worker 依錯誤的期限釋放了一張憑證。
// adapter 讀寫 timestamptz 都不帶時區，所以寫入與讀取兩個方向都會偏移。這裡把測試資料庫的預設時區設成 Asia/Taipei 重現：
//   1. 對照組（不加 session 選項的 PrismaPg）：寫入早 8 小時、讀出快 8 小時 —— 證明這個測試抓得到兩個方向的問題
//   2. getPrisma()（加了 options=-c TimeZone=UTC）：session 時區是 UTC，寫入與讀取的時刻都正確

"use strict";

const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { Client } = require("pg");
const h = require("./harness");

const created = [];
after(async () => {
  for (const name of created) await h.dropDatabase(name).catch(() => {});
});

/** 以另一條（伺服器預設時區的）連線讀出某筆 AuditLog 的實際時刻（epoch 毫秒），與 session 時區無關 */
async function epochMsOf(url, id) {
  const c = new Client({ connectionString: url });
  await c.connect();
  try {
    const { rows } = await c.query('SELECT extract(epoch from "createdAt") * 1000 AS ms FROM "AuditLog" WHERE id = $1', [id]);
    return Number(rows[0].ms);
  } finally {
    await c.end();
  }
}

test("資料庫預設時區是 Asia/Taipei 時，經 Prisma 寫入與讀出的時刻都不偏移（session 固定 UTC）", async () => {
  const { name, url } = await h.createDatabase();
  created.push(name);
  await h.withAdmin((c) => c.query(`ALTER DATABASE "${name}" SET timezone TO 'Asia/Taipei'`));

  // 先確認環境真的重現了事故的條件：新連線的預設時區是 Asia/Taipei
  const probe = new Client({ connectionString: url });
  await probe.connect();
  const tz = (await probe.query("SHOW timezone")).rows[0].TimeZone;
  await probe.end();
  assert.equal(tz, "Asia/Taipei");

  const { PrismaClient } = require("@prisma/client");
  const { PrismaPg } = require("@prisma/adapter-pg");

  // 由資料庫端的 now() 寫入一筆（時刻一定正確），回傳它的 id：用來檢查「讀取」方向
  const insertNow = async (client, action) => {
    const rows = await client.$queryRawUnsafe(`INSERT INTO "AuditLog" ("id", "action", "createdAt") VALUES (gen_random_uuid(), $1, now()) RETURNING "id"`, action);
    return rows[0].id;
  };
  const HOUR8 = 8 * 3600_000;
  const near = (drift, expected) => Math.abs(drift - expected) < 120_000;

  // 1. 對照組：沒有 session 選項 → 寫入的時刻早 8 小時、讀出的時刻快 8 小時（證明這個測試抓得到兩個方向的問題）
  const bare = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
  try {
    const t0 = Date.now();
    const row = await bare.auditLog.create({ data: { action: "tz-control-write" } });
    const writeDrift = (await epochMsOf(url, row.id)) - t0;
    assert.ok(near(writeDrift, -HOUR8), `對照組寫入應偏移約 -8 小時，實際 ${Math.round(writeDrift / 60000)} 分鐘`);
    const id = await insertNow(bare, "tz-control-read");
    const back = await bare.auditLog.findUnique({ where: { id } });
    const readDrift = back.createdAt.getTime() - Date.now();
    assert.ok(near(readDrift, HOUR8), `對照組讀取應偏移約 +8 小時，實際 ${Math.round(readDrift / 60000)} 分鐘`);
  } finally {
    await bare.$disconnect();
  }

  // 2. Gateway 的 getPrisma()：每條連線一開始就是 UTC → 寫入的時刻正確
  const saved = process.env.DATABASE_URL;
  process.env.DATABASE_URL = url;
  const dbPath = path.resolve(__dirname, "../../src/core/db.js");
  delete require.cache[dbPath];
  const db = require(dbPath);
  try {
    const prisma = db.getPrisma();
    const session = await prisma.$queryRaw`SELECT current_setting('TimeZone') AS tz`;
    assert.equal(session[0].tz, "UTC", "session 時區應被強制為 UTC");
    // 寫入方向：經 Prisma 寫入的時刻正確
    const t0 = Date.now();
    const row = await db.audit(prisma, { action: "tz-forced-utc-write" });
    const writeDrift = (await epochMsOf(url, row.id)) - t0;
    assert.ok(near(writeDrift, 0), `寫入的時刻應與實際時間相差不到 2 分鐘，實際 ${Math.round(writeDrift / 60000)} 分鐘`);
    // 讀取方向：資料庫端 now() 寫入的值，經 Prisma 讀出的時刻也正確
    const id = await insertNow(prisma, "tz-forced-utc-read");
    const back = await prisma.auditLog.findUnique({ where: { id } });
    const readDrift = back.createdAt.getTime() - Date.now();
    assert.ok(near(readDrift, 0), `讀出的時刻應與實際時間相差不到 2 分鐘，實際 ${Math.round(readDrift / 60000)} 分鐘`);
  } finally {
    await db.disconnect();
    delete require.cache[dbPath];
    if (saved === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = saved;
  }
});
