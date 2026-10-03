// prisma.config.ts
// Prisma v7 配置檔 — schema、migration 目錄與 CLI 使用的資料庫連線
//
// 應用程式執行期的連線由 src/core/db.js 以 @prisma/adapter-pg 建立；
// 此處的 datasource.url 只供 Prisma CLI（migrate／db execute）使用。
// 參考: https://www.prisma.io/docs/orm/reference/prisma-config-reference

import "dotenv/config";
import { defineConfig, env } from "prisma/config";

export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: {
    path: "prisma/migrations",
  },
  datasource: {
    url: env("DATABASE_URL"),
  },
});
