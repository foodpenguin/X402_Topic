// sdk/common/txpool.js
// 廣播已簽交易與「同一個 nonce 的替換交易」的共用規則。
// Gateway 的結算代送（src/workers/settlementPoster.js）與供應商的自行結算（sdk/provider/settle.js）共用這一份（第二輪審查 S-9）。
// 只依賴 Node 內建模組；sdk 不引用 Backend/src（AGENTS.md），由 Gateway 引用這裡。
//
// 規則：
//   - 替換交易的 maxFee 與 tip（legacy 為 gasPrice）都必須至少比被替換的版本高 MIN_REPLACEMENT_PCT（geth／op-geth 的 txpool price bump）。
//   - 節點的回應分成：accepted（接受，或交易已在池中）、nonce-used（nonce 已被用掉，結果由收據判定）、
//     underpriced（池中已有同一個 nonce、手續費不低於它的交易）、以及錯誤：retryable（連線、逾時、限流、節點暫時錯誤）、
//     insufficient-funds（付 gas 的帳戶餘額不足）、rejected（節點明確拒絕這筆交易，重送同一筆不會改變結果）。
//   - underpriced 只代表「池中已有更高（或相同）手續費的同 nonce 交易」：較低手續費的版本收到它時，不代表那個版本無效（S-4）。
//     只有替換交易在建立後第一次廣播就被這樣拒絕時，才把它標為被拒（它從沒進過交易池，節點保留的是先前的版本）。

"use strict";

const MIN_REPLACEMENT_PCT = 10n;

/** 節點接受的替換交易最低手續費（無條件進位） */
function minReplacement(prev) {
  return (BigInt(prev) * (100n + MIN_REPLACEMENT_PCT) + 99n) / 100n;
}

/** 錯誤的文字（ethers v6 的 shortMessage、節點的 JSON-RPC 訊息與錯誤碼） */
function errText(e) {
  return `${(e && (e.shortMessage || e.message)) || e} ${e?.info?.error?.message || e?.error?.message || ""} ${e?.code || ""}`;
}

const RE_UNDERPRICED = /replacement transaction underpriced|replacement fee too low|REPLACEMENT_UNDERPRICED|transaction underpriced/i;
const RE_KNOWN = /already known|known transaction|already imported|already in (the )?(mem)?pool|ALREADY_EXISTS/i;
const RE_NONCE_USED = /nonce too low|nonce has already been used|NONCE_EXPIRED/i;
const RE_FUNDS = /insufficient funds|INSUFFICIENT_FUNDS/i;
// 沒有得到節點的判斷（請求沒送達、回應遺失、節點忙碌或限流）：之後重送可能成功
const RE_RETRYABLE =
  /NETWORK_ERROR|TIMEOUT|SERVER_ERROR|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EPIPE|socket hang up|fetch failed|connection (reset|refused|closed)|network|timeout|timed out|rate limit|too many requests|limit exceeded|\b429\b|\b50[234]\b|temporarily|try again|busy|capacity/i;

/**
 * 廣播失敗的分類（成功與「已在池中」不經過這裡）。
 * @returns {"underpriced"|"known"|"nonce-used"|"insufficient-funds"|"retryable"|"rejected"}
 */
function classifyBroadcastError(e) {
  const t = errText(e);
  if (RE_UNDERPRICED.test(t)) return "underpriced";
  if (RE_KNOWN.test(t)) return "known";
  if (RE_NONCE_USED.test(t)) return "nonce-used";
  if (RE_FUNDS.test(t)) return "insufficient-funds";
  if (RE_RETRYABLE.test(t)) return "retryable";
  return "rejected";
}

/**
 * 廣播已簽交易。回傳 accepted／nonce-used／underpriced；其他結果拋出原本的錯誤，並附上 e.txpool（retryable／insufficient-funds／rejected）。
 * @param {{broadcastTransaction:(raw:string)=>Promise<any>}} provider
 */
async function broadcast(provider, raw) {
  try {
    await provider.broadcastTransaction(raw);
    return "accepted";
  } catch (e) {
    const kind = classifyBroadcastError(e);
    if (kind === "known") return "accepted";
    if (kind === "nonce-used" || kind === "underpriced") return kind;
    try {
      e.txpool = kind;
    } catch {
      /* 不可寫的錯誤物件：呼叫端以 classifyBroadcastError 判斷 */
    }
    throw e;
  }
}

/**
 * 替換交易的手續費：以基準版本為底，至少 +bumpPct%，不低於目前的行情，不超過上限；
 * maxFee 與 tip 都達不到基準的 +MIN_REPLACEMENT_PCT 時回傳 null（節點只會以 underpriced 拒絕它，不應建立）。
 * @param {{type:number, maxFeePerGas?:bigint, maxPriorityFeePerGas?:bigint, gasPrice?:bigint}} base
 * @param {{maxFeePerGas?:bigint|null, maxPriorityFeePerGas?:bigint|null, gasPrice?:bigint|null}} market
 * @param {{bumpPct:number|bigint, cap:bigint}} o  cap：maxFee（legacy 為 gasPrice）的上限
 * @returns {{type:2, maxFeePerGas:bigint, maxPriorityFeePerGas:bigint}|{type:0, gasPrice:bigint}|null}
 */
function replacementFees(base, market, { bumpPct, cap }) {
  const pct = 100n + BigInt(bumpPct);
  const up = (v) => (BigInt(v) * pct + 99n) / 100n;
  if (base.type === 2) {
    const prevTip = BigInt(base.maxPriorityFeePerGas ?? 0n);
    let maxFee = up(base.maxFeePerGas);
    let tip = up(prevTip);
    if (market.maxFeePerGas != null && BigInt(market.maxFeePerGas) > maxFee) maxFee = BigInt(market.maxFeePerGas);
    if (market.maxPriorityFeePerGas != null && BigInt(market.maxPriorityFeePerGas) > tip) tip = BigInt(market.maxPriorityFeePerGas);
    if (maxFee > cap) maxFee = cap;
    if (tip > maxFee) tip = maxFee;
    if (maxFee < minReplacement(base.maxFeePerGas) || tip < minReplacement(prevTip)) return null;
    return { type: 2, maxFeePerGas: maxFee, maxPriorityFeePerGas: tip };
  }
  let price = up(base.gasPrice);
  if (market.gasPrice != null && BigInt(market.gasPrice) > price) price = BigInt(market.gasPrice);
  if (price > cap) price = cap;
  if (price < minReplacement(base.gasPrice)) return null;
  return { type: 0, gasPrice: price };
}

/**
 * 重送與下一次提高手續費的基準：最後一個沒有被節點明確拒絕的版本（版本依簽名順序排列，手續費遞增）。
 * 被拒的版本從沒進過交易池：不作為重送的對象，也不作為計算下一次替換的基準與計時起點（S-4、S-5）。
 * @template T
 * @param {T[]} versions
 * @param {(v:T)=>boolean} isRejected
 * @returns {T}
 */
function liveVersion(versions, isRejected) {
  for (let i = versions.length - 1; i >= 0; i--) if (!isRejected(versions[i])) return versions[i];
  return versions[0]; // 原始版本不會在替換時被拒；保底
}

module.exports = { MIN_REPLACEMENT_PCT, minReplacement, errText, classifyBroadcastError, broadcast, replacementFees, liveVersion };
