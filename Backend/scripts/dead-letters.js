#!/usr/bin/env node
// scripts/dead-letters.js
// Indexer 死信（無法套用的鏈上事件）檢視與重試（TASK-IX-02）
//
//   node scripts/dead-letters.js list              列出全部死信
//   node scripts/dead-letters.js retry <id>        重試一筆（原因已排除後）
//   node scripts/dead-letters.js retry-all         依區塊順序逐筆重試
//
// 死信存在時：/meta 的 indexer.status 為 degraded，涉及的帳戶停止簽發與出金。
// 重試在單一 PG 交易內套用事件並把紀錄改為 APPLIED；失敗時不留下任何部分效果。
// 沒有「略過」指令：鏈上事件代表真實的資金變動，略過會讓帳本與鏈上永久不一致。
// 無法解碼的事件代表合約與 ABI 不符（例如合約已升級）：更新 ABI（npm run abis:gen）後再重試。

"use strict";

const { config, validate } = require("../src/core/config");
const { getPrisma, disconnect } = require("../src/core/db");

async function list(prisma) {
  const rows = await prisma.processedEvent.findMany({
    where: { chainId: config.chain.chainId, status: "DEAD" },
    orderBy: [{ blockNumber: "asc" }, { logIndex: "asc" }],
  });
  return rows.map((r) => ({
    id: r.id.toString(),
    blockNumber: Number(r.blockNumber),
    txHash: r.txHash,
    logIndex: r.logIndex,
    contract: r.contract,
    eventName: r.eventName,
    accounts: r.accounts,
    attempts: r.attempts,
    error: r.error,
    args: r.args?.decoded ?? null,
  }));
}

async function main() {
  validate("indexer");
  const [cmd, id] = process.argv.slice(2);
  const prisma = getPrisma();
  const indexer = require("../src/indexer");
  let exit = 0;

  if (cmd === "list") {
    console.log(JSON.stringify(await list(prisma), null, 2));
  } else if (cmd === "retry" && /^[0-9]+$/.test(id || "")) {
    const r = await indexer.retryDead(id);
    console.log(JSON.stringify({ id, ...r }));
    exit = r.ok ? 0 : 1;
  } else if (cmd === "retry-all") {
    const results = [];
    for (const row of await list(prisma)) {
      const r = await indexer.retryDead(row.id);
      results.push({ id: row.id, eventName: row.eventName, ...r });
      if (!r.ok) exit = 1;
    }
    console.log(JSON.stringify(results, null, 2));
  } else {
    console.error("usage: dead-letters.js list | retry <id> | retry-all");
    exit = 2;
  }

  await disconnect();
  process.exit(exit);
}

main().catch((e) => {
  console.error(JSON.stringify({ level: "fatal", msg: e.message }));
  process.exit(1);
});
