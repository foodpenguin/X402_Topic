// sdk/common/txpool.js
// 已簽名交易的重送、加價、放棄與「被取代」的判定（規格 v3 §17；第三輪審查 T-1～T-10）。
//
// 純函式的狀態機：輸入在途紀錄與這一輪的觀察，輸出一個動作。不呼叫 RPC、不讀時鐘、不寫入任何東西；
// 收集觀察、執行動作與寫回紀錄由 sdk/common/txrunner.js 負責。
// 供應商的自行結算（sdk/provider/settle.js）、Gateway 的結算代送（src/workers/settlementPoster.js）與 Gasless 代送
//（src/workers/gaslessRelayer.js）都只用這一份規則。只依賴 Node 內建模組；sdk 不引用 Backend/src（AGENTS.md）。
//
// 在途紀錄（同一個付 gas 的帳戶、同一個 nonce）：
//   { nonce, versions: [{hash, raw, type, maxFeePerGas, maxPriorityFeePerGas, gasPrice, signedAt, broadcasts: [...]}],
//     rejections, belowMinimum, capAlerted, absentSince, nonceUsedSince, settleBy }
//   手續費以十進位字串保存；時間是毫秒（settleBy 是 Unix 秒）。versions 只增不刪。
//   broadcasts：每一種分類結果一筆 {result, count, first, last, error}，最近一次的結果排在最後（大小有上限；第四輪審查 U-8）。
//
// 規則（§17.2）：
//   1. 加價的基準是簽過的手續費最高的版本；新版本的 maxFee 與 tip 都 ≥ 基準 ×（1 + bump%）且 ≥ 行情，再截到上限。
//      截到上限後不足基準的 +10% 時不建立，對這筆紀錄發一次 fee_cap_reached。
//      只在有版本被節點接受過（在交易池卻沒上鏈），或出現過低於最低價格、替換交易出價過低時加價；
//      只得到餘額不足、可重試或其他拒絕時不加價（U-5、V-5）。
//   2. 每一輪重送手續費最高的版本（間隔至少 rebroadcastMs）。replacement transaction underpriced 是正常結果，不排除任何版本。
//   3. 節點回應的分類只在這裡（classifyBroadcastError）。替換價格不足與低於節點最低價格是不同的規則。
//   4. 放棄：nonce 未用、相隔 absentRecheckMs 的兩次檢查所有版本都不在交易池、連續明確拒絕達上限或期限已近，三者同時成立。
//      拒絕次數與「期限已近」只對從未被接受的紀錄成立；曾被接受的紀錄要等期限過了才可以放棄（U-2）。
//      收據查不到（RPC 錯誤）的一輪、以及同一輪有了新的廣播結果之後，都不判定（U-6、U-4）。
//   5. 被取代（nonce 已用、沒有收據）：第一次觀察只記時間；寬限期後的一輪仍查不到任何收據才判定。
//   6. 多個行程共用的紀錄以比較後寫入；寫入失敗就重新讀取、重新判定（txrunner）。
//   7. 每一輪最多一個新版本；加價的計時從最後一個版本的建立時間（若較晚，則從第一次被接受的時間）起算。
//      低於最低價格可以立即加價，但最後一個版本本身是被拒的加價版本時仍要等滿。

"use strict";

/** 節點替換同一個 nonce 的交易時，要求 maxFee 與 tip 都至少提高的百分比（geth／reth 的 price bump） */
const MIN_REPLACEMENT_PCT = 10n;

/** 廣播結果的分類（§17.3） */
const CLASS = Object.freeze({
  ACCEPTED: "accepted", // 節點接受
  KNOWN: "known", // 已在交易池：視為接受
  NONCE_USED: "nonce-used", // nonce 太低：以收據判定（規則 5）
  REPLACEMENT_UNDERPRICED: "replacement-underpriced", // 池中已有同 nonce、手續費不低於它的交易：正常（規則 2）
  BELOW_MINIMUM: "below-minimum", // 低於節點的最低價格：立即加價（規則 1、7）
  INSUFFICIENT_FUNDS: "insufficient-funds", // 付 gas 的帳戶餘額不足：告警、繼續重試、不計入放棄
  RETRYABLE: "retryable", // 沒有得到節點的判斷（連線、逾時、限流、節點暫時無法處理）
  REJECTED: "rejected", // 其他明確拒絕：計入放棄
});

const ACCEPTED_LIKE = new Set([CLASS.ACCEPTED, CLASS.KNOWN]);
const REFUSED = new Set([CLASS.REPLACEMENT_UNDERPRICED, CLASS.BELOW_MINIMUM, CLASS.INSUFFICIENT_FUNDS, CLASS.REJECTED]);

/** 預設參數；呼叫端以自己的設定覆寫（§17.5） */
const DEFAULT_POLICY = Object.freeze({
  bump: true, // 是否加價（Gasless 代送不加價）
  rebroadcast: true, // 是否重送（出金 proof 已回收時不重送）
  abandon: true, // 是否可以放棄
  bumpAfterMs: 180_000,
  bumpPercent: 20,
  maxFeeMultiplier: 5, // 手續費上限：第一版的倍數
  maxRejections: 5,
  abandonMarginSec: 900,
  replacedGraceMs: 30_000,
  absentRecheckMs: 30_000,
  rebroadcastMs: 15_000,
});

// ── 分類 ────────────────────────────────────

/** 錯誤的文字：ethers v6 的 shortMessage、節點的 JSON-RPC 訊息與錯誤碼 */
function errText(e) {
  return `${(e && (e.shortMessage || e.message)) || e} ${e?.info?.error?.message || e?.error?.message || ""} ${e?.code || ""}`;
}

// 每一條都對應到真實節點的字串（出處見 test/fixtures/node-errors.js）。比對有順序：
// "replacement transaction underpriced" 含有 "transaction underpriced"，必須先比對。
// ethers v6 會把部分錯誤改包成自己的代碼（REPLACEMENT_UNDERPRICED、NONCE_EXPIRED、INSUFFICIENT_FUNDS），一併比對。
const RULES = [
  [CLASS.REPLACEMENT_UNDERPRICED, /replacement transaction underpriced|\bREPLACEMENT_UNDERPRICED\b/i],
  [CLASS.KNOWN, /already known|transaction already imported/i],
  [CLASS.NONCE_USED, /nonce too low|\bNONCE_EXPIRED\b/i],
  [CLASS.BELOW_MINIMUM, /transaction underpriced|transaction gas price below minimum|priority fee below minimum|max fee per gas less than block base fee|txpool is full/i],
  [CLASS.INSUFFICIENT_FUNDS, /insufficient funds|\bINSUFFICIENT_FUNDS\b/i],
  [
    CLASS.RETRYABLE,
    // 傳輸層（ethers 的代碼：HTTP 429／5xx 是 SERVER_ERROR；Node 的連線錯誤）與節點的暫時性錯誤（geth out of capacity、account limit exceeded；nitro 沒有 sequencer）。
    // 不比對訊息中單獨的數字：真實的拒絕訊息也可能含有 500 之類的數字（例如手續費上限）
    /\b(NETWORK_ERROR|TIMEOUT|SERVER_ERROR)\b|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EPIPE|socket hang up|fetch failed|connection (reset|refused|closed)|timed? ?out|rate limit|too many requests|\b(status|code)[ :=]*(429|50[0234])\b|out of capacity|account limit exceeded|sequencer temporarily not available/i,
  ],
];

/**
 * 廣播失敗的分類（成功不經過這裡）。無法辨認的錯誤歸為 rejected：它只讓放棄的三個條件之一成立。
 * @returns {string} CLASS 之一（不會是 accepted）
 */
function classifyBroadcastError(e) {
  const t = errText(e);
  for (const [cls, re] of RULES) if (re.test(t)) return cls;
  return CLASS.REJECTED;
}

// ── 手續費 ──────────────────────────────────

const big = (v) => BigInt(v ?? 0);
const ceilPct = (v, pct) => (BigInt(v) * (100n + BigInt(pct)) + 99n) / 100n;

/** 節點接受的替換交易最低手續費（無條件進位） */
function minReplacement(prev) {
  return ceilPct(prev, MIN_REPLACEMENT_PCT);
}

/** 比較用：[maxFee, tip]（legacy 為 [gasPrice, 0]） */
function rank(v) {
  return v.type === 2 || v.type === "2" ? [big(v.maxFeePerGas), big(v.maxPriorityFeePerGas)] : [big(v.gasPrice), 0n];
}

/** 簽過的手續費最高的版本（相同時取較晚簽的）：重送與下一次加價的基準（規則 1、2） */
function highestVersion(versions) {
  let best = versions[0];
  for (const v of versions.slice(1)) {
    const [a, b] = rank(v);
    const [x, y] = rank(best);
    if (a > x || (a === x && b >= y)) best = v;
  }
  return best;
}

/** 手續費上限：第一版的 maxFee（legacy 為 gasPrice）乘以 maxFeeMultiplier */
function feeCap(rec, policy) {
  const first = rec.versions[0];
  return rank(first)[0] * BigInt(policy.maxFeeMultiplier);
}

/**
 * 以 base 為底、在上限內已建立不了新版本（不論行情多少，nextFees 都會回傳 null）：base 的 +10% 已超過上限。
 * 這時不必再讀行情（第四輪審查 U-9）。
 */
function capReached(base, cap) {
  const [maxFee, tip] = rank(base);
  return minReplacement(maxFee) > cap || minReplacement(tip) > cap;
}

/**
 * 下一個版本的手續費（規則 1）：以 base 為底至少 +bumpPercent%、不低於行情、截到上限；達不到 base 的 +10% 時回傳 null。
 * @param {{type:number, maxFeePerGas?, maxPriorityFeePerGas?, gasPrice?}} base
 * @param {{maxFeePerGas?, maxPriorityFeePerGas?, gasPrice?}|null} market
 * @returns {{type:2, maxFeePerGas:bigint, maxPriorityFeePerGas:bigint}|{type:0, gasPrice:bigint}|null}
 */
function nextFees(base, market, { bumpPercent, cap }) {
  const pct = BigInt(bumpPercent) < MIN_REPLACEMENT_PCT ? MIN_REPLACEMENT_PCT : BigInt(bumpPercent);
  const m = market || {};
  if (base.type === 2 || base.type === "2") {
    const prevMax = big(base.maxFeePerGas);
    const prevTip = big(base.maxPriorityFeePerGas);
    let maxFee = ceilPct(prevMax, pct);
    let tip = ceilPct(prevTip, pct);
    if (m.maxFeePerGas != null && big(m.maxFeePerGas) > maxFee) maxFee = big(m.maxFeePerGas);
    if (m.maxPriorityFeePerGas != null && big(m.maxPriorityFeePerGas) > tip) tip = big(m.maxPriorityFeePerGas);
    if (maxFee > cap) maxFee = cap;
    if (tip > maxFee) tip = maxFee;
    if (maxFee < minReplacement(prevMax) || tip < minReplacement(prevTip)) return null;
    return { type: 2, maxFeePerGas: maxFee, maxPriorityFeePerGas: tip };
  }
  const prev = big(base.gasPrice);
  let price = ceilPct(prev, pct);
  if (m.gasPrice != null && big(m.gasPrice) > price) price = big(m.gasPrice);
  if (price > cap) price = cap;
  if (price < minReplacement(prev)) return null;
  return { type: 0, gasPrice: price };
}

// ── 紀錄的更新（純函式；回傳新的物件）──────────

/** 新的在途紀錄（第一個版本，尚未廣播） */
function newRecord({ nonce, hash, raw, fees, signedAt, settleBy = null }) {
  return {
    nonce: Number(nonce),
    versions: [version({ hash, raw, fees, signedAt })],
    rejections: 0,
    belowMinimum: 0,
    capAlerted: false,
    absentSince: null,
    nonceUsedSince: null,
    settleBy: settleBy == null ? null : Number(settleBy),
    legacyChecked: false,
  };
}

/**
 * 讀回的在途紀錄（store、資料表的 JSON 欄位）補上 §17.1 的欄位預設值。紀錄的欄位只在這裡與 newRecord 定義；
 * 呼叫端自己的欄位（SDK 的 items、Gateway 的 _rev 等）由呼叫端另外加上。nonce 未知（null）時保持 null。
 * 各版本的廣播紀錄在這裡整理一次（每種結果一筆；第四輪之前的紀錄合併），之後的讀取都用這個結果（第五輪審查 V-10）。
 */
function normalizeRecord(st) {
  return {
    nonce: st.nonce == null ? null : Number(st.nonce),
    versions: Array.isArray(st.versions) ? st.versions.map((v) => ({ ...v, broadcasts: summarize(v.broadcasts) })) : st.versions,
    rejections: st.rejections || 0,
    belowMinimum: st.belowMinimum || 0,
    capAlerted: !!st.capAlerted,
    absentSince: st.absentSince ?? null,
    nonceUsedSince: st.nonceUsedSince ?? null,
    settleBy: st.settleBy == null ? null : Number(st.settleBy),
    // 舊格式紀錄（沒有 settleBy）已經處理過：補不上期限時移除「被接受」的紀錄只做一次，之後記錄的廣播結果照常採用（§17.1）
    legacyChecked: !!st.legacyChecked,
  };
}

function version({ hash, raw, fees, signedAt }) {
  const type = Number(fees.type ?? (fees.maxFeePerGas != null ? 2 : 0));
  return {
    hash,
    raw,
    type,
    maxFeePerGas: fees.maxFeePerGas != null ? String(fees.maxFeePerGas) : null,
    maxPriorityFeePerGas: fees.maxPriorityFeePerGas != null ? String(fees.maxPriorityFeePerGas) : null,
    gasPrice: type === 2 ? null : fees.gasPrice != null ? String(fees.gasPrice) : null,
    signedAt: Number(signedAt),
    broadcasts: [],
  };
}

/** 加入以同一個 nonce 重簽的版本（先保存再廣播：由執行端負責） */
function addVersion(rec, { hash, raw, fees, signedAt }) {
  return { ...rec, versions: [...rec.versions, version({ hash, raw, fees, signedAt })] };
}

/**
 * 一個版本的廣播紀錄：每一種結果一筆 {result, count, first, last, error}，依最後一次出現的先後排列（最近的在最後）。
 * 第四輪審查之前的紀錄同一種結果可能有多筆（連續相同的才合併），在這裡合併。
 * 由舊資料推得的那一筆（legacy: true，見 src/chain/txversion.js）合併後仍保留標記。
 */
function summarize(list) {
  const byResult = new Map();
  for (const b of Array.isArray(list) ? list : []) {
    const first = b.first ?? b.at ?? b.last ?? null;
    const last = b.last ?? b.at ?? b.first ?? null;
    const prev = byResult.get(b.result);
    byResult.delete(b.result); // 重新插入：順序跟著最後一次出現
    const entry = {
      result: b.result,
      count: (prev ? prev.count : 0) + (b.count || 1),
      first: prev ? prev.first : first,
      last,
      error: b.error ?? null,
    };
    if ((prev && prev.legacy) || b.legacy) entry.legacy = true;
    byResult.set(b.result, entry);
  }
  return [...byResult.values()];
}

// 以下的讀取都直接讀 v.broadcasts：紀錄由 normalizeRecord（或 newRecord、recordBroadcast）產生，已經整理過。
// 對第四輪之前、還沒整理的清單，這些讀取的結果也相同（最早的接受時間、最後一筆的結果與訊息不因合併而改變）。

/** 這個版本最近一次的廣播結果；沒有廣播過為 null */
function latestBroadcast(v) {
  const list = (v && v.broadcasts) || [];
  return list.length ? list[list.length - 1] : null;
}

/** 某個版本出現過這個廣播結果 */
function everResult(rec, result) {
  return rec.versions.some((v) => (v.broadcasts || []).some((b) => b.result === result));
}

/** 第一次有版本被節點接受（accepted、known）的時間；從未被接受為 null */
function firstAcceptedAt(rec) {
  let at = null;
  for (const v of rec.versions) {
    for (const b of v.broadcasts || []) {
      if (ACCEPTED_LIKE.has(b.result) && b.first != null && (at === null || Number(b.first) < at)) at = Number(b.first);
    }
  }
  return at;
}

/**
 * 記下一次廣播的結果。每一種結果只保存一筆（次數、第一次與最後一次的時間、最後一次的節點訊息），
 * 所以紀錄的大小有上限（分類的種數），不隨重送的次數增長（第四輪審查 U-8）。
 *   accepted／known：連續拒絕次數歸零；版本進入交易池，放棄的第一次檢查重新計算
 *   rejected：連續拒絕次數加一
 *   below-minimum：累計次數加一
 */
function recordBroadcast(rec, hash, result, at, error = null) {
  const err = error == null ? null : String(error).slice(0, 300);
  const versions = rec.versions.map((v) => {
    if (v.hash !== hash) return v;
    const list = summarize(v.broadcasts);
    const prev = list.find((b) => b.result === result);
    const entry = prev ? { ...prev, count: prev.count + 1, last: at, error: err } : { result, count: 1, first: at, last: at, error: err };
    return { ...v, broadcasts: [...list.filter((b) => b.result !== result), entry] };
  });
  const next = { ...rec, versions };
  if (ACCEPTED_LIKE.has(result)) Object.assign(next, { rejections: 0, absentSince: null });
  else if (result === CLASS.REJECTED) next.rejections = (rec.rejections || 0) + 1;
  else if (result === CLASS.BELOW_MINIMUM) next.belowMinimum = (rec.belowMinimum || 0) + 1;
  return next;
}

/** 廣播結果需要告警時回傳告警（insufficient_funds、below_minimum_price）；其餘為 null */
function alertFor(rec, hash, result, error) {
  if (result === CLASS.INSUFFICIENT_FUNDS) {
    return { type: "insufficient_funds", hash, nonce: rec.nonce, reason: `the gas account cannot pay for this transaction (${error || "insufficient funds"}); keep it funded, the transaction is retried every round` };
  }
  if (result === CLASS.BELOW_MINIMUM) {
    return { type: "below_minimum_price", hash, nonce: rec.nonce, count: rec.belowMinimum || 0, reason: `the node requires a higher fee (${error || "underpriced"}); bumping` };
  }
  return null;
}

function lastBroadcastAt(v) {
  const list = Array.isArray(v.broadcasts) ? v.broadcasts : [];
  let at = null;
  for (const b of list) {
    const t = b.last ?? b.first ?? b.at;
    if (t != null && (at === null || t > at)) at = t;
  }
  return at;
}

/** 這個版本廣播過、從沒被接受、而且被節點拒絕過（替換價格不足、低於最低價格、餘額不足、其他拒絕） */
function wasRefused(v) {
  const list = Array.isArray(v.broadcasts) ? v.broadcasts : [];
  return list.length > 0 && !list.some((b) => ACCEPTED_LIKE.has(b.result)) && list.some((b) => REFUSED.has(b.result));
}

const NEED_CHAIN_NOW = Symbol("need chainNow");

/**
 * 放棄的第三個條件（規則 4）。從未被接受（所有廣播都被拒或沒有送達）：連續拒絕達上限，或期限只剩安全邊際以內。
 * 曾被接受：那個版本可能仍在某個節點的交易池、之後上鏈，所以期限之前不放棄（照常重送、加價）；
 * 期限過了，最早的項目已不可能上鏈，才放棄，由項目的重新預檢依 D22 判定（第四輪審查 U-2）。
 * 只有需要時才要鏈上時間：回傳 NEED_CHAIN_NOW（第四輪審查 U-9）。
 */
function abandonReason(rec, obs, P) {
  const accepted = firstAcceptedAt(rec) !== null;
  const n = rec.rejections || 0;
  if (!accepted && n >= Number(P.maxRejections)) return `rejected ${n} times in a row by the node`;
  if (rec.settleBy == null) return null;
  if (obs.chainNow === undefined) return NEED_CHAIN_NOW;
  if (obs.chainNow === null) return null;
  const left = Number(rec.settleBy) - Number(obs.chainNow);
  if (accepted) return left < 0 ? "the earliest deadline has passed (a version was accepted earlier, so it was kept until then)" : null;
  return left <= Number(P.abandonMarginSec) ? `the earliest deadline is within ${P.abandonMarginSec}s` : null;
}

/**
 * 加價計時的起點（規則 1、7；第四輪審查 U-5；第五輪審查 V-5）。
 *   有版本被接受過：最後一個版本的建立時間與第一次被接受的時間中較晚者；
 *   從未被接受，但出現過低於最低價格或替換交易出價過低：最後一個版本的建立時間。後者代表池中有另一筆同 nonce、
 *     手續費不低於我們的交易佔住（例如節點回了落後的 pending nonce，或共用金鑰的另一筆交易），要加價才能取代它；
 *   只得到餘額不足、可重試或其他拒絕：手續費不是原因，不加價（null）。
 */
function bumpTimerStart(rec, last) {
  const acceptedAt = firstAcceptedAt(rec);
  if (acceptedAt !== null) return Math.max(Number(last.signedAt), acceptedAt);
  if ((rec.belowMinimum || 0) > 0 || everResult(rec, CLASS.REPLACEMENT_UNDERPRICED)) return Number(last.signedAt);
  return null;
}

// ── 狀態機 ──────────────────────────────────

/**
 * 依這一輪的觀察決定下一個動作（§17.4）。
 * @param {object} rec  在途紀錄
 * @param {object} obs
 *   now              毫秒
 *   chainNow         鏈上時間（秒）；狀態機要求時才有（undefined＝還沒觀察，null＝讀不到）
 *   nonce            getTransactionCount(from, "latest")，未知為 null
 *   receipt          找到的收據 {hash, receipt}，沒有為 null
 *   receiptsKnown    所有版本的收據都查得到（有 RPC 錯誤時為 false）
 *   pool             {hash: true|false|null}：是否在交易池；狀態機要求時才有（undefined＝還沒觀察）
 *   market           手續費行情；狀態機要求時才有（undefined＝還沒觀察，null＝讀不到）
 *   broadcast        本輪廣播的結果 {hash, result, error}，還沒廣播為 null
 *   created          本輪是否已建立新版本
 * @param {object} [policy]  覆寫 DEFAULT_POLICY
 * @returns {{action: object, record: object, alerts: object[]}}
 *   action.type：close {hash, receipt}｜replaced｜abandon {reason}｜rebroadcast {hash}｜bump {fees, base}｜need {need: "pool"|"market"|"chainNow"}｜wait {reason}
 */
function step(rec, obs, policy = {}) {
  const P = { ...DEFAULT_POLICY, ...policy };
  if (!rec || !Array.isArray(rec.versions) || rec.versions.length === 0) throw new Error("in-flight record has no versions");
  const alerts = [];
  let r = rec;
  const set = (patch) => {
    r = { ...r, ...patch };
  };
  const done = (action) => ({ action, record: r, alerts });
  const now = Number(obs.now);

  // 1. 任何版本有收據：結案
  if (obs.receipt) return done({ type: "close", hash: obs.receipt.hash, receipt: obs.receipt.receipt });

  const nonceKnown = obs.nonce !== null && obs.nonce !== undefined;
  const nonceUsed = nonceKnown && Number(obs.nonce) > Number(r.nonce);

  // 2. nonce 已用、沒有收據：寬限期後的一輪仍沒有收據才判定被取代（規則 5）
  if (nonceUsed) {
    if (obs.receiptsKnown === false) return done({ type: "wait", reason: "receipt-unknown" });
    if (r.nonceUsedSince == null) {
      set({ nonceUsedSince: now });
      return done({ type: "wait", reason: "replaced-grace" });
    }
    if (now - Number(r.nonceUsedSince) < Number(P.replacedGraceMs)) return done({ type: "wait", reason: "replaced-grace" });
    return done({ type: "replaced" });
  }
  if (nonceKnown && r.nonceUsedSince != null) set({ nonceUsedSince: null }); // 例如重組後 nonce 又回到未用

  // 3. 放棄（規則 4）：nonce 確定未用、拒絕次數或期限的條件成立時，才需要觀察交易池。
  //    收據查不到的一輪不判定：nonce 可能讀自落後的節點，交易其實已上鏈（U-6）。
  //    這一輪已有新的廣播結果時也不判定：交易池是在廣播之前觀察的，不能沿用（U-4）；放棄的判斷在每一輪廣播之前做
  if (P.abandon && nonceKnown && obs.receiptsKnown !== false && !obs.broadcast) {
    const reason = abandonReason(r, obs, P);
    if (reason === NEED_CHAIN_NOW) return done({ type: "need", need: "chainNow" });
    if (!reason) {
      if (r.absentSince != null) set({ absentSince: null });
    } else {
      if (obs.pool === undefined) return done({ type: "need", need: "pool" });
      const states = r.versions.map((v) => (obs.pool ? obs.pool[v.hash] : null));
      if (states.some((s) => s === true)) {
        if (r.absentSince != null) set({ absentSince: null }); // 還在交易池：不放棄，照常加價
      } else if (states.every((s) => s === false)) {
        if (r.absentSince == null) set({ absentSince: now });
        else if (now - Number(r.absentSince) >= Number(P.absentRecheckMs)) return done({ type: "abandon", reason });
      }
      // 有版本查不到（RPC 錯誤）：維持原本的第一次檢查時間，不判定
    }
  }

  const top = highestVersion(r.versions);

  // 4. 每一輪重送手續費最高的版本（規則 2）
  if (P.rebroadcast && top.raw && !obs.broadcast && !obs.created) {
    const last = lastBroadcastAt(top);
    if (last === null || now - last >= Number(P.rebroadcastMs)) return done({ type: "rebroadcast", hash: top.hash });
  }

  // 5. 加價（規則 1、7）：每一輪最多一個新版本；計時見 bumpTimerStart
  if (P.bump && !obs.created) {
    const last = r.versions[r.versions.length - 1];
    const since = bumpTimerStart(r, last);
    const timerDue = since !== null && now - since >= Number(P.bumpAfterMs);
    const belowMinimum = !!obs.broadcast && obs.broadcast.result === CLASS.BELOW_MINIMUM;
    const lastWasRefusedBump = r.versions.length > 1 && wasRefused(last);
    if (timerDue || (belowMinimum && !lastWasRefusedBump)) {
      const cap = feeCap(r, P);
      // 已到上限時不論行情都建立不了新版本：不讀行情
      if (!capReached(top, cap)) {
        if (obs.market === undefined) return done({ type: "need", need: "market" });
        if (obs.market === null) return done({ type: "wait", reason: "market-unknown" });
        const fees = nextFees(top, obs.market, { bumpPercent: P.bumpPercent, cap });
        if (fees) return done({ type: "bump", fees, base: top.hash });
      }
      if (!r.capAlerted) {
        set({ capAlerted: true });
        alerts.push({
          type: "fee_cap_reached",
          hash: top.hash,
          nonce: r.nonce,
          maxFeePerGas: top.maxFeePerGas,
          maxPriorityFeePerGas: top.maxPriorityFeePerGas,
          gasPrice: top.gasPrice,
          reason: "a replacement within the fee cap would not be 10% above the highest signed version; not bumping further",
        });
      }
      return done({ type: "wait", reason: "fee-cap" });
    }
  }

  return done({ type: "wait", reason: "in-flight" });
}

module.exports = {
  MIN_REPLACEMENT_PCT,
  CLASS,
  ACCEPTED_LIKE,
  DEFAULT_POLICY,
  errText,
  classifyBroadcastError,
  minReplacement,
  highestVersion,
  nextFees,
  feeCap,
  newRecord,
  normalizeRecord,
  addVersion,
  recordBroadcast,
  latestBroadcast,
  firstAcceptedAt,
  alertFor,
  lastBroadcastAt,
  step,
};
