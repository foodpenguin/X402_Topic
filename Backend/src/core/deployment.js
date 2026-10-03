// src/core/deployment.js
// 帳本與部署的對應檢查（TASK-OPS-02；D21）
//
// Account／LedgerOp 沒有部署欄位：一個資料庫的帳本只對應一個 Vault 部署。
// 重新部署合約後若沿用同一個資料庫，舊 Vault 的餘額會被當成新 Vault 的餘額拿來簽發 ——
// Gateway 會對新 Vault 上不存在的資金附署。因此啟動時核對，不符即拒絕啟動。
//
// 重新部署的做法：使用新的資料庫（舊資料庫保留為舊部署的紀錄），見 docs/Runbook_v3_Cutover.md。

"use strict";

const { stateId } = require("../indexer/status");

async function assertLedgerMatchesDeployment(prisma) {
  const id = stateId();
  const states = await prisma.indexerState.findMany({ select: { id: true } });
  const foreign = states.filter((s) => s.id !== id);
  if (foreign.length > 0) {
    throw new Error(
      `此資料庫的帳本屬於另一個部署（${foreign.map((s) => s.id).join(", ")}），目前設定的部署是 ${id}。` +
        "重新部署後必須使用新的資料庫；不可沿用舊帳本。"
    );
  }
  if (states.length === 0) {
    const accounts = await prisma.account.count();
    if (accounts > 0) {
      throw new Error(`此資料庫已有 ${accounts} 個帳戶餘額，但沒有目前部署（${id}）的 Indexer 進度；無法確認帳本屬於此部署。`);
    }
  }
}

module.exports = { assertLedgerMatchesDeployment };
