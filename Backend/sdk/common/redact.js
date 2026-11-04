// sdk/common/redact.js
// 錯誤訊息寫進日誌、紀錄或 API 回應之前，遮掉其中的網址：RPC 與 webhook 的網址可能帶有金鑰。
// 只依賴 Node 內建模組；Gateway（Backend/src）與 SDK、腳本共用這一份規則。

"use strict";

/** 文字中的 http(s) 網址換成 <url> */
function redactUrls(text) {
  return String(text).replace(/https?:\/\/\S+/g, "<url>");
}

/** 錯誤的簡短訊息（ethers v6 的 shortMessage，沒有時用 message），網址已遮掉 */
function shortMessage(e) {
  return redactUrls(e.shortMessage || e.message);
}

module.exports = { redactUrls, shortMessage };
