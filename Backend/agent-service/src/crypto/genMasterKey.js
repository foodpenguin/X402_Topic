// src/crypto/genMasterKey.js
// 產生主金鑰檔：node src/crypto/genMasterKey.js <路徑>
// 寫入 32 個隨機位元組（base64），權限 0600，已存在就拒絕（絕不覆蓋：覆蓋就等於弄丟所有資料金鑰）。
// 金鑰不會印到畫面上。備份要與資料庫備份分開存放（規劃 §6.1）。

"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");

function generate(file) {
  if (!file) throw new Error("用法：node src/crypto/genMasterKey.js <路徑>");
  fs.writeFileSync(file, `${crypto.randomBytes(32).toString("base64")}\n`, { flag: "wx", mode: 0o600 });
}

module.exports = { generate };

if (require.main === module) {
  try {
    generate(process.argv[2]);
    console.log(`已寫入主金鑰：${process.argv[2]}（請另外備份，並與資料庫備份分開存放）`);
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}
