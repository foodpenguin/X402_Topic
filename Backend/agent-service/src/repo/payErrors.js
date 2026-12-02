// src/repo/payErrors.js
// 付款層 repository 共用的錯誤與常數。記憶體與 Prisma 兩種實作拋出相同的錯誤，上層不必分辨底層。

"use strict";

/** 唯一鍵衝突（例如同一個 macaroonId 已綁定到另一個待簽請求） */
class UniqueViolation extends Error {
  constructor(field) {
    super(`unique violation: ${field}`);
    this.name = "UniqueViolation";
    this.code = "unique_violation";
    this.field = field;
  }
}

/** 待簽請求的狀態（規劃 §3.1） */
const STATUS = Object.freeze({
  PENDING: "PENDING",
  DEVICE_LOCKED: "DEVICE_LOCKED",
  PREPARED: "PREPARED",
  CREDENTIAL_ISSUED: "CREDENTIAL_ISSUED",
  EXECUTING: "EXECUTING",
  DONE: "DONE",
  FAILED: "FAILED",
  UNKNOWN: "UNKNOWN",
  EXPIRED: "EXPIRED",
  REJECTED: "REJECTED",
});

/** 還在進行中（佔用待簽請求的名額） */
const ACTIVE_STATUSES = Object.freeze(["PENDING", "DEVICE_LOCKED", "PREPARED", "CREDENTIAL_ISSUED", "EXECUTING"]);
/** 已結束，不會再變 */
const TERMINAL_STATUSES = Object.freeze(["DONE", "FAILED", "UNKNOWN", "EXPIRED", "REJECTED"]);

module.exports = { UniqueViolation, STATUS, ACTIVE_STATUSES, TERMINAL_STATUSES };
