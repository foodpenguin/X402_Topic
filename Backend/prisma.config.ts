// prisma.config.ts
// Prisma v7 配置檔案 — 集中管理資料庫連線與 migration 設定
//
// 參考: https://www.prisma.io/docs/orm/reference/prisma-config-reference

import "dotenv/config";
import { defineConfig, env } from "prisma/config";

export default defineConfig({
  // Schema 檔案位置
  schema: "prisma/schema.prisma",

  // Migration 設定
  migrate: {
    adapter: async () => {
      const pg = await import("pg");
      return new (await import("@prisma/adapter-pg")).PrismaPg(
        new pg.Pool({
          connectionString: env("DATABASE_URL"),
        })
      );
    },
  },
});
