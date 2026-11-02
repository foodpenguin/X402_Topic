// sdk/common/txrunner.js
// 執行一輪（規格 v3 §17.1）：收集觀察 → sdk/common/txpool.js 的狀態機決定 → 執行動作 → 比較後寫回紀錄。
// RPC 與保存都經由呼叫端提供的 io；這裡不知道紀錄存在哪裡（SDK 的 store、Gateway 的資料表）。
// 只依賴 sdk/common/txpool.js；sdk 不引用 Backend/src，Gateway 引用這裡。
//
// 觀察的順序固定：先 nonce、再（同時）查各版本的收據。若 nonce 是被我們自己的某個版本用掉的，查收據時它一定已經上鏈；
// 被取代的判定另外要等寬限期、在之後的一輪再查一次收據（規則 5）。交易池、行情與鏈上時間只在狀態機要求時才讀（第四輪審查 U-9）。
//
// 比較後寫入（規則 6）：io.save 在紀錄已被別的行程改動時拋出 code === "STORE_CONFLICT"。這時丟棄這一輪的結論，
// 重新讀取、重新觀察、重新判定；新版本保存失敗時不廣播它。
// 簽名或保存的其他錯誤（逾時、磁碟 I/O）不拋出：計入 ioErrors，這一輪以 pending 結束，下一輪重試（第四輪審查 U-7）。
// 已保存的版本（含已廣播的）不因此遺失；沒保存成功的新版本不廣播。

"use strict";

const txpool = require("./txpool");
const { redactUrls } = require("./redact");

const isConflict = (e) => e && e.code === "STORE_CONFLICT";

function shortError(e) {
  return redactUrls(txpool.errText(e)).replace(/\s+/g, " ").trim().slice(0, 300);
}

/** 廣播一次並分類（不拋錯） */
async function sendOnce(io, raw) {
  try {
    await io.send(raw);
    return { result: txpool.CLASS.ACCEPTED, error: null };
  } catch (e) {
    return { result: txpool.classifyBroadcastError(e), error: shortError(e) };
  }
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * @param {object} io
 *   load():Promise<record|null>      重新讀取（寫入衝突後）；紀錄已結案或不存在時回傳 null
 *   save(record):Promise<record>     比較後寫入，回傳寫入後的紀錄；衝突時拋出 code === "STORE_CONFLICT"
 *   nonce():Promise<number>          付 gas 帳戶的 getTransactionCount(latest)
 *   receipt(hash):Promise<object|null>
 *   inPool(hash):Promise<boolean>    eth_getTransactionByHash 不是 null
 *   market():Promise<object>         手續費行情 {maxFeePerGas, maxPriorityFeePerGas} 或 {gasPrice}
 *   send(raw):Promise<void>          廣播；錯誤原樣拋出
 *   sign(fees, record):Promise<{hash, raw}>  以紀錄的 nonce 與內容簽新的版本
 *   now():number                     毫秒
 *   chainNow?():Promise<number|null> 鏈上時間（秒）；期限的放棄條件用（狀態機要求時才讀）
 * @param {object|null} record  呼叫端剛讀到的紀錄；null 時先以 io.load() 讀取
 * @param {object} policy       txpool.step 的參數
 * @returns {Promise<{outcome:"mined"|"replaced"|"abandoned"|"pending"|"gone", record:object|null, receipt?:object, hash?:string,
 *   reason?:string, nonce:number|null, alerts:object[], broadcasts:object[], rpcErrors:number, ioErrors:number, ioError:string|null}>}
 *   pending 的 reason 是狀態機等待的原因（replaced-grace、receipt-unknown、in-flight、fee-cap…）；衝突重試用完時為 conflict；
 *   簽名、保存或重新讀取失敗時為 sign-failed、save-failed、load-failed（ioErrors 加一；record 是記憶體中的紀錄，不含沒保存成功的新版本；
 *   load-failed 時為 null）
 */
async function runRound(io, record, policy, { maxAttempts = 3 } = {}) {
  const alerts = [];
  const broadcasts = [];
  let rpcErrors = 0;
  let ioErrors = 0;
  let ioError = null; // 最後一次簽名、保存或讀取錯誤的訊息（呼叫端告警用；第五輪審查 V-9）
  let rec = record;
  let nonce = null;
  const ioFailed = (e) => {
    ioErrors++;
    ioError = shortError(e);
  };
  const result = (outcome, extra = {}) => ({ outcome, record: rec, nonce, alerts, broadcasts, rpcErrors, ioErrors, ioError, ...extra });

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (!rec) {
      try {
        rec = await io.load();
      } catch (e) {
        ioFailed(e);
        return result("pending", { reason: "load-failed" });
      }
    }
    if (!rec) return result("gone");
    let saved = rec;

    // ── 觀察 ──
    const obs = { now: io.now(), nonce: null, receipt: null, receiptsKnown: true, broadcast: null, created: false };
    try {
      obs.nonce = Number(await io.nonce());
    } catch {
      rpcErrors++;
    }
    nonce = obs.nonce;
    const receipts = await Promise.all(
      rec.versions.map((v) =>
        io.receipt(v.hash).then(
          (r) => r || null,
          () => {
            rpcErrors++;
            obs.receiptsKnown = false;
            return null;
          }
        )
      )
    );
    const found = receipts.findIndex((r) => r !== null);
    if (found >= 0) obs.receipt = { hash: rec.versions[found].hash, receipt: receipts[found] };

    // 寫回這一輪的紀錄（有變動時）。保存的其他錯誤：這一輪停在 pending（U-7）
    const flush = async () => {
      if (same(rec, saved)) return "ok";
      try {
        rec = await io.save(rec);
        saved = rec;
        return "ok";
      } catch (e) {
        if (isConflict(e)) return "conflict";
        ioFailed(e);
        return "failed";
      }
    };

    // ── 決定與執行 ──
    let conflict = false;
    for (let i = 0; i < 10 && !conflict; i++) {
      const out = txpool.step(rec, obs, policy);
      alerts.push(...out.alerts);
      rec = out.record;
      const a = out.action;
      if (a.type === "need") {
        if (a.need === "pool") {
          obs.pool = {};
          for (const v of rec.versions) {
            try {
              obs.pool[v.hash] = !!(await io.inPool(v.hash));
            } catch {
              rpcErrors++;
              obs.pool[v.hash] = null;
            }
          }
        } else if (a.need === "chainNow") {
          obs.chainNow = null;
          if (io.chainNow) {
            try {
              obs.chainNow = await io.chainNow();
            } catch {
              rpcErrors++;
            }
          }
        } else {
          try {
            obs.market = await io.market();
          } catch {
            rpcErrors++;
            obs.market = null;
          }
        }
        continue;
      }
      if (a.type === "close") return result("mined", { receipt: a.receipt, hash: a.hash });
      if (a.type === "replaced") return result("replaced");
      if (a.type === "abandon") return result("abandoned", { reason: a.reason });
      if (a.type === "rebroadcast" || a.type === "bump") {
        let v;
        if (a.type === "bump") {
          // 新版本先保存再廣播：保存失敗（別的行程已改動紀錄，或寫入錯誤）就不廣播它
          let signed;
          try {
            signed = await io.sign(a.fees, rec);
          } catch (e) {
            ioFailed(e);
            if ((await flush()) === "conflict") {
              conflict = true;
              break;
            }
            return result("pending", { reason: "sign-failed" });
          }
          const before = rec;
          rec = txpool.addVersion(rec, { hash: signed.hash, raw: signed.raw, fees: a.fees, signedAt: io.now() });
          try {
            rec = await io.save(rec);
            saved = rec;
          } catch (e) {
            rec = before;
            if (isConflict(e)) {
              conflict = true;
              break;
            }
            ioFailed(e);
            return result("pending", { reason: "save-failed" });
          }
          v = rec.versions[rec.versions.length - 1];
          obs.created = true;
        } else {
          v = rec.versions.find((x) => x.hash === a.hash);
        }
        const sent = await sendOnce(io, v.raw);
        if (sent.result === txpool.CLASS.RETRYABLE) rpcErrors++;
        rec = txpool.recordBroadcast(rec, v.hash, sent.result, io.now(), sent.error);
        const alert = txpool.alertFor(rec, v.hash, sent.result, sent.error);
        if (alert) alerts.push(alert);
        broadcasts.push({ hash: v.hash, ...sent, created: a.type === "bump" });
        obs.broadcast = { hash: v.hash, ...sent };
        continue;
      }
      // wait：寫回這一輪的紀錄（有變動時）
      const w = await flush();
      if (w === "conflict") {
        conflict = true;
        break;
      }
      return result("pending", { reason: w === "failed" ? "save-failed" : a.reason });
    }
    if (!conflict) return result("pending", { reason: "in-flight" });
    rec = null; // 別的行程已更新紀錄：重新讀取、重新判定
  }
  return result("pending", { reason: "conflict" });
}

module.exports = { runRound, isConflict };
