// src/db/pool.js
// Prisma Client 的建立：每條連線一開始就把 session 時區設成 UTC。
//
// 這裡是 Backend/src/core/db.js 的 pgAdapterConfig 的獨立實作（代理服務不能引用 Backend/src，AGENT_APPROVAL_PLAN §6.1）。
// 原因與作法與原版相同：
//   - @prisma/adapter-pg 在 timestamptz 與 JS Date 之間轉換時不帶時區：寫入時送出不帶時區的 UTC 字串，讀取時也把
//     伺服器回傳的時間當成 UTC 解讀，而伺服器是依 session 時區解讀與輸出的。session 不是 UTC 時，經 Prisma 寫入的時刻
//     會偏移，讀出的時刻也會反向偏移（2026-12-01 切到 Asia/Taipei 的服務 Postgres 時發生）。
//   - 以 pg 自己的解析器（pg-connection-string）把網址拆成設定物件，合併 options 後交給 PrismaPg，物件裡不留
//     connectionString：pg 會讓連線字串裡的參數覆蓋設定物件的同名欄位，只在物件加 options 會被網址自帶的 options 蓋掉。
//   - 不重新組合網址（pg 接受的寫法如 Unix socket 的空主機、密碼裡沒跳脫的 %，用 WHATWG URL 改寫會拋錯或被二次編碼）。
//   - 網址原本的 options 保留，TimeZone 放在最後（同一個 -c 參數以後面的為準）。
// 注意：經 pgbouncer 等 transaction 模式的連線池時，啟動參數可能不會傳到伺服器；目前沒有使用。

"use strict";

const { parse: parsePgUrl } = require("pg-connection-string");

const UTC_SESSION_OPTION = "-c TimeZone=UTC";

function pgAdapterConfig(connectionString) {
  if (!connectionString) throw new Error("DATABASE_URL 未設定");
  const config = parsePgUrl(connectionString);
  config.options = config.options ? `${config.options} ${UTC_SESSION_OPTION}` : UTC_SESSION_OPTION;
  return config;
}

/** 建立 PrismaClient（呼叫時才載入 Prisma，使只用記憶體實作的測試不需要產生過的 client） */
function createPrisma(connectionString) {
  const { PrismaClient } = require("@prisma/client");
  const { PrismaPg } = require("@prisma/adapter-pg");
  return new PrismaClient({ adapter: new PrismaPg(pgAdapterConfig(connectionString)) });
}

module.exports = { pgAdapterConfig, createPrisma, UTC_SESSION_OPTION };
