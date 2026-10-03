// src/core/clock.js
// 服務層的時間來源。
//
// 正式環境就是系統時鐘。測試在 anvil 上以 evm_increaseTime 推進鏈上時間時，
// 以 setOffsetSeconds 讓 Gateway 的時間同步前進，才能在不等待數小時的情況下驗證期限行為。
// 偏移只能由程式呼叫設定，沒有對應的環境變數或 API。

"use strict";

let _offsetMs = 0;

function nowMs() {
  return Date.now() + _offsetMs;
}

function nowSec() {
  return Math.floor(nowMs() / 1000);
}

function now() {
  return new Date(nowMs());
}

function setOffsetSeconds(seconds) {
  _offsetMs = Number(seconds) * 1000;
}

function getOffsetSeconds() {
  return _offsetMs / 1000;
}

module.exports = { nowMs, nowSec, now, setOffsetSeconds, getOffsetSeconds };
