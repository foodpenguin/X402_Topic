// prisma/seed.js
// v3 沒有資料庫種子資料。
//
// 餘額、供應商、爭議與 Exit 都只能來自鏈上事件（Indexer）與已簽名的請求；
// 直接寫入資料庫的「測試餘額」或「測試供應商」沒有鏈上資金或質押支撐，
// 會讓帳本與鏈上不一致，也違反供應商無須許可、只由鏈上註冊產生的原則。
//
// 需要一個有資料的本機環境時，使用：
//   npm run test:env:up            啟動測試用 PostgreSQL 與 Redis（Docker，只綁 127.0.0.1）
//   node test/integration/dev-stack.js
// 它會啟動 anvil、部署合約、啟動 Gateway／Indexer／workers，並以真實交易產生示範資料。

"use strict";

console.log("v3 沒有資料庫種子資料：帳本只由鏈上事件產生。請改用 node test/integration/dev-stack.js（見檔頭說明）。");
