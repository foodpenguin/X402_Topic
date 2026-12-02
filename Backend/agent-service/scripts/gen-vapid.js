#!/usr/bin/env node
// scripts/gen-vapid.js
// 產生 Web Push 的 VAPID 金鑰（P-256），寫到指定的檔案。**不會把私鑰印到終端機或日誌**，只印公鑰與檔案路徑。
//
//   node scripts/gen-vapid.js <輸出檔> [--format pem|jwk] [--force]
//
//   - 預設輸出 PEM（PKCS#8）；--format jwk 輸出 JWK（JSON）。服務啟動時兩種都能讀（VAPID_KEY_FILE）。
//   - 輸出檔已存在時拒絕覆寫（金鑰換掉，所有既有的推播訂閱都會失效，必須讓使用者重新訂閱），除非加 --force。
//   - 檔案權限設為 0600（Windows 不支援 POSIX 權限位元，請改以資料夾的 ACL 限制只有服務帳號可讀）。
//   - 請把這個檔案放在版本控制之外，並與資料庫備份分開保存；弄丟私鑰＝所有訂閱失效。

"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { generateVapidKeyPair } = require("../src/push/vapid");

function usage(code) {
  process.stderr.write("用法：node scripts/gen-vapid.js <輸出檔> [--format pem|jwk] [--force]\n");
  process.exit(code);
}

function main(argv) {
  const args = argv.slice(2);
  let file = null;
  let format = "pem";
  let force = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--force") force = true;
    else if (a === "--format") format = args[++i];
    else if (a === "-h" || a === "--help") usage(0);
    else if (a.startsWith("--")) usage(2);
    else if (file === null) file = a;
    else usage(2);
  }
  if (!file || (format !== "pem" && format !== "jwk")) usage(2);

  const { privateKey, publicKey } = generateVapidKeyPair();
  const body = format === "pem" ? privateKey.export({ type: "pkcs8", format: "pem" }) : `${JSON.stringify(privateKey.export({ format: "jwk" }), null, 2)}\n`;

  const target = path.resolve(file);
  try {
    // flag "wx"：檔案存在就失敗；--force 才用 "w"
    fs.writeFileSync(target, body, { flag: force ? "w" : "wx", mode: 0o600 });
  } catch (e) {
    if (e.code === "EEXIST") {
      process.stderr.write(`拒絕覆寫既有的檔案：${target}\n換掉金鑰會讓所有推播訂閱失效；確定要換請加 --force。\n`);
      process.exit(1);
    }
    process.stderr.write(`無法寫入 ${target}：${e.code || "error"}\n`);
    process.exit(1);
  }

  process.stdout.write(`已寫入 VAPID 私鑰：${target}（格式 ${format}，不顯示內容）\n`);
  process.stdout.write(`公鑰（applicationServerKey，base64url）：${publicKey}\n`);
  process.stdout.write("下一步：設定 VAPID_KEY_FILE 指向這個檔案，並設定 VAPID_SUBJECT（mailto:<email> 或 https:// 網址）。\n");
}

main(process.argv);
