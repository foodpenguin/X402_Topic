// test/unit/db-session-timezone.test.js
// pgAdapterConfig：每條連線的 session 時區固定為 UTC（src/core/db.js 的說明；2026-12-01 的時區事故）。
// 以 pg 的公開介面（Client 的 connectionParameters）確認實際送出的設定。
// 對 PostgreSQL 的實際行為由 test/integration/db01-session-timezone.test.js 驗證。

"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { Client } = require("pg");
const { pgAdapterConfig, UTC_SESSION_OPTION } = require("../../src/core/db");

/** pg 實際會用的連線參數（與 PrismaPg 交給 pg.Pool 的設定相同） */
const effective = (connectionString) => new Client(pgAdapterConfig(connectionString)).connectionParameters;

test("加上 -c TimeZone=UTC，帳號、密碼、主機、埠、資料庫名稱不變", () => {
  const p = effective("postgresql://svc:p%40ss%2Fw0rd@127.0.0.1:25432/x402_db");
  assert.equal(p.options, UTC_SESSION_OPTION);
  assert.equal(p.user, "svc");
  assert.equal(p.password, "p@ss/w0rd", "密碼裡跳脫過的字元要原樣保留");
  assert.equal(p.host, "127.0.0.1");
  assert.equal(p.port, 25432);
  assert.equal(p.database, "x402_db");
});

test("網址原本的 options 保留；TimeZone 放在最後（同一個 -c 以後面的為準），不會被網址自帶的 options 蓋掉", () => {
  const src = "postgresql://u:p@h:5432/d?options=" + encodeURIComponent("-c search_path=app -c TimeZone=Asia/Taipei");
  const p = effective(src);
  assert.equal(p.options, "-c search_path=app -c TimeZone=Asia/Taipei -c TimeZone=UTC");
  assert.ok(!("connectionString" in pgAdapterConfig(src)), "設定物件裡不能留 connectionString，否則 pg 會以網址的參數覆蓋 options");
});

test("Unix socket（主機名稱留空、以 host 參數指定）與 socket: 寫法照常解析", () => {
  const a = effective("postgresql://u:pw@/x402?host=/var/run/postgresql");
  assert.equal(a.host, "/var/run/postgresql");
  assert.equal(a.database, "x402");
  assert.equal(a.options, UTC_SESSION_OPTION);
  const b = effective("socket:/var/run/postgresql?db=x402");
  assert.equal(b.host, "/var/run/postgresql");
  assert.equal(b.options, UTC_SESSION_OPTION);
});

test("密碼裡有沒跳脫的 % 時，options 不會被二次編碼成 TimeZone%3DUTC", () => {
  const p = effective("postgresql://u:p%w@127.0.0.1:5432/d");
  assert.equal(p.options, UTC_SESSION_OPTION);
  assert.equal(p.host, "127.0.0.1");
});

test("其他查詢參數（sslmode）照 pg 原本的方式處理", () => {
  const p = effective("postgresql://u:p@h:5432/d?sslmode=disable");
  assert.equal(p.ssl, false);
  assert.equal(p.options, UTC_SESSION_OPTION);
});

test("沒有設定 DATABASE_URL 時明確報錯，不靜默連到預設資料庫", () => {
  assert.throws(() => pgAdapterConfig(undefined), /DATABASE_URL/);
  assert.throws(() => pgAdapterConfig(""), /DATABASE_URL/);
});
