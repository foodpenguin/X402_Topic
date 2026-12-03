// prisma.config.ts
// Prisma v7 配置檔：schema、migration 目錄與 CLI 使用的資料庫連線。
//
// 應用程式執行期的連線由 src/db/pool.js 以 @prisma/adapter-pg 建立（每條連線強制 session 時區為 UTC）；
// 此處的 datasource.url 只供 Prisma CLI（migrate deploy 等）使用。
// 代理服務使用獨立的 database（不是 Gateway 的 x402_* database），見 README。
// 沒有設定 DATABASE_URL 時留空字串：prisma generate 與 migrate diff 不需要連線。

import { defineConfig } from "prisma/config";

export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: {
    path: "prisma/migrations",
  },
  datasource: {
    url: process.env.DATABASE_URL ?? "",
  },
});
