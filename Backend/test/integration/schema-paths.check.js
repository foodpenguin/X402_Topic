#!/usr/bin/env node
// test/integration/schema-paths.check.js
// TASK-OPS-01 驗收：空庫建置與既有 v2 資料庫升級兩條路徑得到相同的 schema。
//   路徑 A：空資料庫 → prisma migrate deploy（0000＋0001＋0002）
//   路徑 B：既有 v2 資料庫（只有 0000＋0001 的結構，沒有 migration 歷史）→ migrate resolve ×2 → migrate deploy
// 以 pg_dump --schema-only 比對（排除 _prisma_migrations 的內容）。需要測試用 PostgreSQL 容器。
//   node test/integration/schema-paths.check.js

"use strict";

const { execFileSync } = require("child_process");
const path = require("path");
const { createDatabase, createDatabaseFromSql, dropDatabase, BACKEND } = require("./harness");

const CONTAINER = process.env.TEST_PG_CONTAINER || "x402-mvp-test-postgres-1";
const MIG = path.join(BACKEND, "prisma", "migrations");

function prisma(url, args) {
  return execFileSync("npx", ["prisma", ...args], {
    cwd: BACKEND,
    env: { ...process.env, DATABASE_URL: url },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    shell: process.platform === "win32",
  });
}

function dumpSchema(name) {
  const out = execFileSync("docker", ["exec", CONTAINER, "pg_dump", "-U", "x402_test", "-d", name, "--schema-only", "--no-owner", "--no-privileges"], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return out
    .split(/\r?\n/)
    .filter((l) => l.trim() !== "" && !l.startsWith("--") && !/^\\(un)?restrict /.test(l))
    .join("\n");
}

(async () => {
  const a = await createDatabase(); // 由範本複製：空庫 migrate deploy 的結果
  const b = await createDatabaseFromSql([path.join(MIG, "0000_baseline", "migration.sql"), path.join(MIG, "0001_check_constraints", "migration.sql")]);
  try {
    prisma(b.url, ["migrate", "resolve", "--applied", "0000_baseline"]);
    prisma(b.url, ["migrate", "resolve", "--applied", "0001_check_constraints"]);
    prisma(b.url, ["migrate", "deploy"]);
    const sa = dumpSchema(a.name);
    const sb = dumpSchema(b.name);
    if (sa === sb) {
      console.log(`[schema] 兩條路徑的 schema 相同（${sa.split("\n").length} 行）`);
    } else {
      const la = sa.split("\n");
      const lb = new Set(sb.split("\n"));
      const lasSet = new Set(la);
      console.error("[schema] 兩條路徑的 schema 不同");
      console.error("只在空庫路徑:\n  " + la.filter((l) => !lb.has(l)).slice(0, 30).join("\n  "));
      console.error("只在升級路徑:\n  " + sb.split("\n").filter((l) => !lasSet.has(l)).slice(0, 30).join("\n  "));
      process.exitCode = 1;
    }
  } finally {
    await dropDatabase(a.name);
    await dropDatabase(b.name);
  }
})().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
