// src/api/services/mandateQuota.js
// 支出委託的額度（AGENT_MANDATE_PLAN_2026-12 第 5.1 節）。
//
//   used          鏈上已用額度的鏡像（SpendingMandate.used；只由 DelegatedSettlementApplied.spentAfter 更新）
//   open          尚未反映在 used 的委託憑證的 maxCap 加總（額度占用）。一張憑證在下列狀態時計入，直到結案：
//                   - LOCKED；
//                   - SETTLED 而且 onChainStatus 不是 POSTED 而且 mandateReleasedAt 為空（包括回報 0 的憑證：onChainStatus = NONE，
//                     以及尚未上鏈、自行結算尚未入帳者）。
//                 結案：EXPIRED、VOID、POSTED，或零回報釋放（mandateReleasedAt 有值）。
//                 正在簽發的那一張還是 PREPARED，所以自然不計入（呼叫端也可用 excludeMacaroonId 明確排除）。
//   openZeroReport  open 之中，來自 SETTLED 且 actualAmount = 0 的部分（對「回報 0 吃額度」告警，第 5.3 節）。
//   remaining     totalCap − used − open；**可以是負值**（鏈上讀值大於鏡像、鏡像尚未追上時），不截斷成 0：
//                 負值代表帳務不一致或尚未同步，截成 0 會掩蓋它（AGENTS.md）。
//
// 簽發條件：used + open + 這張的 maxCap ≤ totalCap。
//
// 並行：呼叫端必須先以 SpendingMandate 列的 FOR UPDATE 鎖序列化同一份委託的簽發（鎖順序：憑證列 → 帳戶列 → 委託列 → 供應商 advisory lock），
// 才能在同一個交易內讀 open 並寫入新的 LOCKED 憑證而不被並行的簽發超過總額。

"use strict";

/** Prisma Decimal／字串／number／bigint → BigInt（Decimal 以 toFixed(0) 轉換，避免大數的指數表示） */
function toBig(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === "bigint") return v;
  if (typeof v === "number") return BigInt(v);
  if (typeof v === "string") return BigInt(v);
  if (typeof v.toFixed === "function") return BigInt(v.toFixed(0));
  return BigInt(String(v));
}

/**
 * 額度快照（全部 BigInt；remaining 可以是負值）。
 * @param {{totalCap: any, used: any, open: any, openZeroReport?: any}} p
 */
function computeQuota({ totalCap, used, open, openZeroReport = 0n }) {
  const cap = toBig(totalCap);
  const u = toBig(used) ?? 0n;
  const o = toBig(open) ?? 0n;
  return {
    totalCap: cap,
    used: u,
    open: o,
    openZeroReport: toBig(openZeroReport) ?? 0n,
    remaining: cap === null ? null : cap - u - o,
  };
}

/** 簽發條件：used + open + maxCap ≤ totalCap（全部 BigInt，沒有溢位或截斷） */
function canIssue({ totalCap, used, open, maxCap }) {
  return toBig(used) + toBig(open) + toBig(maxCap) <= toBig(totalCap);
}

/** 零回報占用比例的告警：openZeroReport / totalCap > ratio（以整數比較，避免浮點誤差）。ratio 為 0..1 的數字 */
function zeroReportExceeds({ totalCap, openZeroReport, ratio }) {
  const cap = toBig(totalCap);
  const zero = toBig(openZeroReport);
  if (cap === null || cap <= 0n || !(ratio >= 0)) return false;
  // ratio 以 1e-6 的精度換成整數（0.5 → 500000）：zero × 1e6 > cap × ratioPpm
  const ppm = BigInt(Math.round(ratio * 1_000_000));
  return zero * 1_000_000n > cap * ppm;
}

// 計入 open 的條件（SQL；與檔頭的定義一致）
const OPEN_WHERE = `("status" = 'LOCKED' OR ("status" = 'SETTLED' AND "onChainStatus" <> 'POSTED' AND "mandateReleasedAt" IS NULL))`;

/**
 * 讀一批委託的 open 與 openZeroReport。回傳 Map<mandateHash, {open, openZeroReport}>（BigInt）；沒有占用的委託不在 Map 內（視為 0）。
 * @param {object} client Prisma client 或交易
 * @param {string[]} hashes 委託編號（小寫 bytes32）
 * @param {{excludeMacaroonId?: string}} [opts]
 */
async function loadOpenMany(client, hashes, opts = {}) {
  const out = new Map();
  if (hashes.length === 0) return out;
  const rows = await client.$queryRawUnsafe(
    `SELECT "mandateHash",
            COALESCE(SUM("maxCapAmount"), 0)::text AS open,
            COALESCE(SUM(CASE WHEN "status" = 'SETTLED' AND COALESCE("actualAmount", 0) = 0 THEN "maxCapAmount" ELSE 0 END), 0)::text AS zero
       FROM "MacaroonTicket"
      WHERE "mandateHash" = ANY($1::text[]) AND ${OPEN_WHERE}
        AND ($2::text IS NULL OR "macaroonId"::text <> $2::text)
      GROUP BY "mandateHash"`,
    hashes,
    opts.excludeMacaroonId ?? null
  );
  for (const r of rows) out.set(r.mandateHash, { open: BigInt(r.open), openZeroReport: BigInt(r.zero) });
  return out;
}

/** 單一委託的 open 與 openZeroReport（BigInt） */
async function loadOpen(client, mandateHash, opts = {}) {
  const m = await loadOpenMany(client, [mandateHash], opts);
  return m.get(mandateHash) || { open: 0n, openZeroReport: 0n };
}

module.exports = { toBig, computeQuota, canIssue, zeroReportExceeds, loadOpen, loadOpenMany, OPEN_WHERE };
