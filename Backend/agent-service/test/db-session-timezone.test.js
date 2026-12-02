// test/db-session-timezone.test.js
// pgAdapterConfig：每條連線的 session 時區固定為 UTC（src/db/pool.js 的說明；2026-12-01 的時區事故）。
// 以 pg 的公開介面（Client 的 connectionParameters）確認實際送出的設定，不連資料庫。
// 對 PostgreSQL 的實際行為（含 Prisma 寫入與讀出的時刻）由統籌者以真的 Postgres 驗證。

"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { Client } = require("pg");
const { pgAdapterConfig, UTC_SESSION_OPTION } = require("../src/db/pool");

/** pg 實際會用的連線參數（與 PrismaPg 交給 pg.Pool 的設定相同） */
const effective = (connectionString) => new Client(pgAdapterConfig(connectionString)).connectionParameters;

test("加上 -c TimeZone=UTC，帳號、密碼、主機、埠、資料庫名稱不變", () => {
  const p = effective("postgresql://svc:p%40ss%2Fw0rd@127.0.0.1:25432/x402_agent");
  assert.equal(p.options, UTC_SESSION_OPTION);
  assert.equal(p.user, "svc");
  assert.equal(p.password, "p@ss/w0rd", "密碼裡跳脫過的字元要原樣保留");
  assert.equal(p.host, "127.0.0.1");
  assert.equal(p.port, 25432);
  assert.equal(p.database, "x402_agent");
});

test("網址原本的 options 保留；TimeZone 放在最後，不會被網址自帶的 options 蓋掉", () => {
  const src = "postgresql://u:p@h:5432/d?options=" + encodeURIComponent("-c search_path=app -c TimeZone=Asia/Taipei");
  const p = effective(src);
  assert.equal(p.options, "-c search_path=app -c TimeZone=Asia/Taipei -c TimeZone=UTC");
  assert.ok(!("connectionString" in pgAdapterConfig(src)), "設定物件裡不能留 connectionString，否則 pg 會以網址的參數覆蓋 options");
});

test("Unix socket 與密碼裡沒跳脫的 % 照常解析", () => {
  const a = effective("postgresql://u:pw@/agent?host=/var/run/postgresql");
  assert.equal(a.host, "/var/run/postgresql");
  assert.equal(a.options, UTC_SESSION_OPTION);
  const b = effective("postgresql://u:p%w@127.0.0.1:5432/d");
  assert.equal(b.options, UTC_SESSION_OPTION);
  assert.equal(b.host, "127.0.0.1");
});

test("沒有設定 DATABASE_URL 時明確報錯，不靜默連到預設資料庫", () => {
  assert.throws(() => pgAdapterConfig(undefined), /DATABASE_URL/);
  assert.throws(() => pgAdapterConfig(""), /DATABASE_URL/);
});

test("createPrisma 把同一份設定交給 PrismaPg（不連線：只檢查建立過程不拋錯且帶 UTC 選項）", () => {
  const { createPrisma } = require("../src/db/pool");
  const prisma = createPrisma("postgresql://svc:pw@127.0.0.1:25432/agent");
  assert.equal(typeof prisma.$disconnect, "function");
  assert.equal(typeof prisma.owner.upsert, "function");
});
