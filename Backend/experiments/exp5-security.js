#!/usr/bin/env node
// experiments/exp5-security.js
// EXP-5：威脅與測試的對照表。每個威脅列出防護機制與驗證它的測試；本腳本確認每個引用的測試確實存在於測試檔中
// （測試是否通過以 `forge test`、`npm test`、`npm run test:int` 的結果為準，報告另行記錄執行結果）。
//
//   node experiments/exp5-security.js
// 輸出 experiments/data/exp5-security-matrix.md 與 .csv；有引用不存在的測試時 exit 1。

"use strict";

const fs = require("fs");
const path = require("path");
const { DATA } = require("./lib");

const ROOT = path.resolve(__dirname, "..", "..");
const F = (name) => `foundry/test/${name}`;
const I = (name) => `Backend/test/integration/${name}`;
const U = (name) => `Backend/test/unit/${name}`;

// [類別, 威脅, 防護機制, [[測試檔, 測試名稱（子字串）], ...]]
const MATRIX = [
  ["憑證", "沒有使用者授權就扣款（偽造或竄改圈存授權）", "Vault 逐筆驗證使用者的 LockAuthorization 簽名", [[F("Settlement.t.sol"), "test_F16_tamperedAmount_rejected"], [F("Settlement.t.sol"), "test_F16_crossChainReplay_rejected"]]],
  ["憑證", "偽造 Gateway 的圈存附署", "附署者必須在 Vault 的有效集合內；供應商離線驗證時直接讀鏈", [[I("x05-agent-loop.test.js"), "截取到的憑證不足以使用"], [U("sdk.test.js"), "憑證驗證：與 Gateway 的實作對同一張憑證給出相同的結果"]]],
  ["憑證", "截取憑證後冒用（持有者憑證）", "會話協議：每次呼叫需會話金鑰簽的 Voucher，會話金鑰須由付款人授權", [[I("x05-agent-loop.test.js"), "截取到的憑證不足以使用"], [U("sdk.test.js"), "會話協議：不是付款人簽的授權、過期、指向別張憑證都被拒絕"]]],
  ["會話", "Voucher 重放、亂序、竄改內容或金額", "序號必須恰為下一個；綁定請求摘要；累計金額不減且不超過上限", [[I("x05-agent-loop.test.js"), "會話協議：重放、亂序、內容不符、金額不符、他人簽名、沒有 Voucher 都被拒絕且不計費"], [U("sdk.test.js"), "會話協議：Voucher 的重放、亂序、內容不符、金額不符、超過上限、他人簽名都被拒絕"]]],
  ["會話", "轉送者竄改回應內容", "票根綁定回應摘要；代理核對不符即停用會話", [[I("x05-agent-loop.test.js"), "回應被改動時代理發現票根不符"], [U("sdk.test.js"), "會話協議：票根綁定回應內容、序號與累計金額"]]],
  ["結算", "同一張憑證重複結算（重放）", "鏈上以 macaroonId 記錄已結算；Gateway 以唯一鍵與冪等操作保護", [[F("Settlement.t.sol"), "test_CR_SET_02_replaySameItem_noDoubleDebit"], [F("Settlement.t.sol"), "test_CR_SET_02_duplicateWithinBatch"]]],
  ["結算", "供應商對同一張憑證簽兩個金額（雙簽）", "衝突的簽名可作為罰沒證據；Gateway 拒絕第二個金額並保存兩份簽名", [[F("Dispute.t.sol"), "test_D14_equivocation_slashAndCompensate"], [I("e09-disputes-equivocation.test.js"), "E9 雙簽"]]],
  ["結算", "交易廣播結果未知時重複送出或重複記帳", "結果未知時不改狀態，以鏈上狀態判斷；原樣重送同一筆已簽交易", [[I("e04-unknown-broadcast.test.js"), "E4 交易已被節點接受但回應遺失"], [I("e04-unknown-broadcast.test.js"), "E4 廣播請求未送達節點"]]],
  ["帳本", "鏈重組造成重複入帳或漏記", "Indexer 以 safe 區塊套用並保留重組偵測；撤銷後依新鏈重放", [[I("e08-reorg-finality.test.js"), "E8 入金、結算、爭議退款所在的區塊被重組"], [I("e08-reorg-finality.test.js"), "E8 連續重組"]]],
  ["帳本", "Redis 或資料庫遺失後餘額錯誤", "PostgreSQL 為權威帳本，Redis 可重建；鏈上事件可自斷點重放", [[I("e07-redis-loss-pg-restore.test.js"), "E7 Redis 資料全部遺失"], [I("e07-redis-loss-pg-restore.test.js"), "E7 PG 由較舊的備份還原"]]],
  ["出金", "重用出金 proof；逾期 proof 被回收後又在鏈上使用", "鏈上 nonce 防重放；回收前在 finality 區塊確認 nonce 未使用", [[I("e05-withdraw-reclaim.test.js"), "E5 同一份簽名請求重送"], [F("Vault.t.sol"), "test_userWithdraw_revert_invalidSignature"]]],
  ["跨鏈", "CCTP 訊息重放、偽造證明、竄改受益人", "Circle 的 nonce 與證明簽名；受益人只取自已證明的訊息", [[F("Solver.t.sol"), "test_settle_revert_replay"], [F("SolverSecurity.t.sol"), "test_settle_revert_forgedAttestation"], [F("SolverSecurity.t.sol"), "test_settle_revert_tamperedBeneficiary"]]],
  ["跨鏈", "Solver 重複墊付同一筆入金", "合約以 intentId 記錄已墊付；重複即 revert", [[F("Solver.t.sol"), "test_fulfillIntent_revert_duplicate"]]],
  ["跨鏈", "來源鏈或目標鏈重組（Solver 墊付風險）", "達確認數後才墊付；重組掉的燒毀不墊付；墊付與 settle 以 finality 後的鏡像核對", [[I("x01-crosschain.test.js"), "來源鏈重組掉的燒毀不會被墊付"], [I("x01-crosschain.test.js"), "目標鏈重組掉墊付交易"], [I("x01-crosschain.test.js"), "目標鏈重組掉 settle 交易"]]],
  ["Gasless", "代送者更改手續費、受益人或跨鏈參數", "EIP-3009 的 nonce 由 Router 依這些條件重算；任一被改簽名即失效", [[F("DepositRouter.t.sol"), "test_gaslessDeposit_revert_replay"], [I("x03-gasless.test.js"), "竄改：手續費、受益人或金額與簽名不符時"], [I("x03-gasless.test.js"), "跨鏈燒毀：使用者在來源鏈只簽名"]]],
  ["Gasless", "同一份簽名重複生效（重送、回應遺失、他人搶先送出）", "EIP-3009 的 nonce 只能使用一次；代送者以鏈上狀態結案", [[F("SourceRouter.t.sol"), "test_gaslessBurn_revert_replay"], [I("x03-gasless.test.js"), "冪等：同一份簽名重送只有一列"], [I("x03-gasless.test.js"), "無須許可：別人以同一份簽名搶先送出時"]]],
  ["Gasless", "代送出金把款項導向他人", "*WithdrawFor 的款項只付給 proof 中的帳戶", [[I("x03-gasless.test.js"), "出金代送：帳戶只簽出金請求"]]],
  ["Zap", "滑價或路徑被操弄，Vault 收到非 USDC 資產", "minUsdcOut 與期限；Router 檢查路徑首尾；以餘額差計算實收", [[I("x04-zap.test.js"), "滑價保護"], [I("x04-zap.test.js"), "路徑檢查"]]],
  ["E2EE", "中間的轉送者讀取或竄改請求內容", "X25519 + HKDF + AES-256-GCM；AAD 綁定憑證、序號、方法與路徑", [[I("x05-agent-loop.test.js"), "E2EE：經過轉送代理時，代理記到的只有密文"], [I("x05-agent-loop.test.js"), "E2EE：密文被改動、或被搬到另一個序號時"], [U("sdk.test.js"), "E2EE：竄改、換脈絡（憑證、序號、路徑、方法）、錯誤的金鑰都無法解開"]]],
  ["可用性", "Gateway 停機時供應商收不到款", "供應商保存結算證據，寬限期後自行送鏈", [[I("e11-provider-offline-settle.test.js"), "E11 寬限期後（階段二）"], [I("x05-agent-loop.test.js"), "Gateway 停機：供應商照常服務並把證據留在本地"]]],
  ["權限", "周邊合約或跨鏈模組取得改動 Vault 餘額的權限", "Solver 與 Router 不持有任何 Vault 角色；啟動時核對兩個角色未授予", [[I("x03-gasless.test.js"), "設定：兩條鏈的 Router、USDC 的簽名 domain 與費用下限；Vault 沒有授予代付或跨鏈角色"], [F("Vault.t.sol"), "test_creditUser_revert_unauthorized"]]],
];

const cache = new Map();
const read = (rel) => {
  if (!cache.has(rel)) cache.set(rel, fs.existsSync(path.join(ROOT, rel)) ? fs.readFileSync(path.join(ROOT, rel), "utf8") : null);
  return cache.get(rel);
};

const missing = [];
const md = ["| 類別 | 威脅 | 防護機制 | 驗證的測試 |", "|---|---|---|---|"];
const csv = ["category,threat,mitigation,test_file,test_name,found"];
for (const [category, threat, mitigation, tests] of MATRIX) {
  const cells = [];
  for (const [file, name] of tests) {
    const src = read(file);
    const found = src !== null && src.includes(name);
    if (!found) missing.push(`${file}: ${name}`);
    cells.push(`\`${path.basename(file)}\`：${name}${found ? "" : "（找不到）"}`);
    csv.push([category, threat, mitigation, file, name, found].map((v) => `"${String(v).replace(/"/g, '""')}"`).join(","));
  }
  md.push(`| ${category} | ${threat} | ${mitigation} | ${cells.join("<br>")} |`);
}

fs.mkdirSync(DATA, { recursive: true });
fs.writeFileSync(path.join(DATA, "exp5-security-matrix.md"), md.join("\n") + "\n");
fs.writeFileSync(path.join(DATA, "exp5-security-matrix.csv"), csv.join("\n") + "\n");
console.log(`[exp5] ${MATRIX.length} threats, ${csv.length - 1} test references, ${missing.length} missing`);
if (missing.length > 0) {
  console.error(missing.map((m) => "  missing: " + m).join("\n"));
  process.exit(1);
}
