// src/payments/locks.js
// 同一張憑證的呼叫互斥（規劃 §6.4「並行與當機」）。序號與累計金額只能一個一個往前：同一張憑證同一時間只能有一個呼叫在送 Voucher、等回應。
// 這把鎖要涵蓋整個對供應商的請求（最長 handlerTimeoutMs，預設 60 秒），遠超過一般資料庫交易的長度。
//
// 為什麼是「專用連線上的 session 級 advisory lock」，而不是 Prisma 的互動式交易加 pg_advisory_xact_lock：
//   1. Prisma 的互動式交易有逾時（預設 5 秒，可調但有上限語意）；逾時會 ROLLBACK 並釋放交易級的鎖。
//      供應商的請求還在進行時鎖就沒了，下一個呼叫會用同一個序號簽出第二張 Voucher：這正是這把鎖要防的事。
//   2. 交易也會整段佔住 Prisma 的連線池（預設連線數很少），一個 60 秒的呼叫就占掉一條連線，並行幾個就把整個服務的資料庫存取卡死。
//   3. 在 Prisma 的連線池上用 session 級的鎖（pg_advisory_lock）更不行：加鎖與解鎖可能落在不同的連線，鎖永遠解不掉。
// 所以另外開一個 pg.Pool 專門放鎖：每把鎖固定使用一條連線，從加鎖到解鎖都在同一條連線上。
//   - 行程當機或連線中斷時，PostgreSQL 在伺服器端自動釋放這個連線持有的所有 session 級鎖，不需要清理程序。
//   - 等鎖的人不佔連線：先在行程內排隊（記憶體互斥，與 sdk 的 MemorySessionStore.withLock 同語意），輪到才取連線；
//     取不到資料庫鎖（別的行程持有）時以 pg_try_advisory_lock 輪詢，每次失敗就把連線還回去。
//   - 鎖的鍵是文字，以 hashtextextended 轉成 64 位元整數（碰撞機率可忽略）。
//   - 同一把鎖不可重入：fn 裡不要再要同一把鎖（與 SDK 的 store 介面相同）。
//   - 巢狀的「不同把鎖」共用外層那條連線：SDK 的 adoptSession 會在 open:<client>:<provider> 之內再拿 adopt:<macaroon>、session:<prev>，
//     promoteSession 在 open: 之內再拿 session:。若每把鎖都另取一條連線，連線池被在途呼叫（各占一條 session: 鎖）占滿時，
//     持有 open: 的人在等內層的連線，沒有人前進，直到 120 秒逾時。所以以 AsyncLocalStorage 帶著外層持有的連線：
//     在外層 fn 的非同步脈絡裡再呼叫 withLock，就在同一條連線上對內層的 key 做 pg_try_advisory_lock，內層結束時在同一條連線上解鎖。
//     連線池上限因此只約束「最外層」的同時持鎖數，與巢狀深度無關。
//     這樣做的安全性：（1）行程內互斥仍由記憶體佇列提供，內層同樣先排隊再拿資料庫鎖；（2）PostgreSQL 的 session 級 advisory lock 在同一個
//     session 內可重入，但這只影響「同一個 session 對同一個 key 重複加鎖」，而同一個行程裡同一個 key 已由記憶體佇列保證只有一個持有者；
//     （3）別的行程（不同 session）仍然拿不到內層的 key；（4）服務以 singleton 鎖強制一個資料庫只有一個行程。
//     外層結束時不會在內層還持有連線時放掉連線：先標記 closing（之後才開始的內層一律改走自己的連線），等所有已開始的內層結束，
//     再解外層的鎖並歸還連線（正常巢狀下內層一定先於外層 fn 結束，這只是防止「逃出外層 fn 的 promise」）。
//
// 殘餘風險（寫明）：鎖綁在一條 TCP 連線上。連線在 fn 執行中途被中斷（網路、資料庫重啟）時，伺服器端的鎖會消失，
// 而 fn 仍在繼續。withLock 會在 fn 結束時偵測到連線已失去並記錄錯誤，但無法中止 fn。目前資料庫在同一台主機的 loopback 上，
// 這個機率很低；同時服務是單一行程（啟動時以 singleton 鎖強制），行程內的互斥不受影響。

"use strict";

const { AsyncLocalStorage } = require("node:async_hooks");
const { pgAdapterConfig } = require("../db/pool");

class LockTimeoutError extends Error {
  constructor(key, ms) {
    super(`等待鎖逾時（${ms} ms）：${key}`);
    this.name = "LockTimeoutError";
    this.code = "lock_timeout";
  }
}

/** 行程內的互斥：同一個 key 的 fn 依序執行。等待超過 timeoutMs 拋 LockTimeoutError（fn 不會被執行） */
function createMemoryLocks({ defaultTimeoutMs = 120_000 } = {}) {
  const tails = new Map();

  async function withLock(key, fn, { timeoutMs = defaultTimeoutMs } = {}) {
    const prev = tails.get(key) || Promise.resolve();
    let release;
    const mine = new Promise((r) => (release = r));
    const tail = prev.then(() => mine);
    tails.set(key, tail);
    let timer;
    try {
      await Promise.race([
        prev,
        new Promise((_, rej) => {
          timer = setTimeout(() => rej(new LockTimeoutError(key, timeoutMs)), timeoutMs);
        }),
      ]);
    } catch (e) {
      // 沒等到：把自己的位置讓出去（後面的人接著等 prev，而不是等一個永遠不會釋放的 mine）。
      // prev 的持有者可能還在 fn 裡：這時不能把 tails[key] 刪掉（後來的人會看到沒有人持鎖而與持有者並行），
      // 而是讓尾巴退回 prev（它在持有者放手之後才完成）；沒有人再排隊時，prev 完成後順手清掉這個條目
      release();
      if (tails.get(key) === tail) {
        tails.set(key, prev);
        prev.then(() => {
          if (tails.get(key) === prev) tails.delete(key);
        });
      }
      throw e;
    } finally {
      clearTimeout(timer);
    }
    try {
      return await fn();
    } finally {
      release();
      if (tails.get(key) === tail) tails.delete(key);
    }
  }

  return { kind: "memory", withLock, async close() {} };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * PostgreSQL advisory lock 版本（行程內互斥 + 專用連線上的 session 級鎖；巢狀的鎖共用外層的連線）。
 * @param {{ connectionString?: string, pool?: any, max?: number, pollMs?: number, defaultTimeoutMs?: number, log?: Function }} opts
 */
function createPgLocks({ connectionString, pool, max = 10, pollMs = 100, defaultTimeoutMs = 120_000, log = console.error } = {}) {
  const { Pool } = require("pg");
  const own = !pool;
  // 連線池上限 = 全服務同時在途的「最外層持鎖呼叫」數（每把最外層的鎖固定占一條連線，最長 callTimeoutMs；巢狀的鎖共用外層連線，不另占）。
  // 排隊等連線的最長時間與等鎖的逾時相同
  const p = pool || new Pool({ ...pgAdapterConfig(connectionString), max, keepAlive: true, idleTimeoutMillis: 30_000, connectionTimeoutMillis: defaultTimeoutMs });
  // 閒置連線出錯（資料庫重啟）：記下來，不要讓未處理的 'error' 事件把行程帶走；下次取連線時 pool 會重建
  p.on("error", (e) => log("[locks] 連線池錯誤：", e && e.message));
  const mem = createMemoryLocks({ defaultTimeoutMs });
  // 每個 createPgLocks 各自一個：不同實例（不同連線池）之間不共用連線
  const heldConn = new AsyncLocalStorage();

  const dbKeyOf = (lockKey) => `x402agent:${lockKey}`;

  /** 取得資料庫鎖（輪詢 try-lock，等待期間不佔連線）。回傳外層握把 { client, dbKey, onError, lost(), closing, inners, broken } */
  async function acquire(lockKey, deadline) {
    const dbKey = dbKeyOf(lockKey);
    for (;;) {
      const client = await p.connect();
      let lostFlag = false;
      const onError = () => {
        lostFlag = true;
      };
      client.on("error", onError);
      try {
        const r = await client.query("SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS ok", [dbKey]);
        if (r.rows[0].ok) return { client, dbKey, onError, lost: () => lostFlag, closing: false, inners: new Set(), broken: null };
      } catch (e) {
        client.off("error", onError);
        client.release(e); // 連線有問題：銷毀，不放回連線池
        throw e;
      }
      client.off("error", onError);
      client.release();
      if (Date.now() >= deadline) throw new LockTimeoutError(lockKey, 0);
      await sleep(pollMs);
    }
  }

  /** 解外層的鎖並歸還連線。連線已壞（內層解鎖失敗等）或解鎖失敗就銷毀連線：伺服器端會釋放這條連線持有的所有鎖 */
  async function release(h) {
    if (h.broken) {
      h.client.off("error", h.onError);
      h.client.release(h.broken);
      return;
    }
    try {
      const r = await h.client.query("SELECT pg_advisory_unlock(hashtextextended($1, 0)) AS ok", [h.dbKey]);
      h.client.off("error", h.onError);
      h.client.release(r.rows[0].ok ? undefined : new Error("unlock returned false"));
    } catch (e) {
      // 解鎖失敗：關掉連線，伺服器端會釋放這條連線持有的所有鎖
      h.client.off("error", h.onError);
      h.client.release(e);
    }
  }

  /** 最外層：取一條連線，持鎖到 fn 結束；fn 的非同步脈絡帶著這條連線，內層的鎖共用它 */
  async function runOuter(key, fn, deadline, timeoutMs) {
    let h;
    try {
      h = await acquire(key, deadline);
    } catch (e) {
      if (e instanceof LockTimeoutError) throw new LockTimeoutError(key, timeoutMs);
      throw e;
    }
    try {
      return await heldConn.run(h, fn);
    } finally {
      if (h.lost()) log(`[locks] 持鎖期間連線中斷，互斥可能已失效：${key}`);
      // 先擋住新的內層（之後才開始的內層改走自己的連線），再等已開始的內層結束，才能放掉連線
      h.closing = true;
      if (h.inners.size) {
        log(`[locks] 外層鎖 ${key} 的 fn 已結束，但仍有 ${h.inners.size} 個內層的鎖未結束（逃出外層 fn 的 promise）：等它們結束才歸還連線`);
        await Promise.allSettled([...h.inners]);
      }
      await release(h);
    }
  }

  /** 巢狀：在外層已持有的連線上對內層的 key 做 try-lock；內層結束時在同一條連線上解鎖 */
  async function runNested(h, key, fn, deadline, timeoutMs) {
    let finish;
    const mine = new Promise((r) => (finish = r));
    h.inners.add(mine); // 與呼叫端檢查 h.closing 之間沒有 await：外層一旦 closing，就一定看得到所有已開始的內層
    const dbKey = dbKeyOf(key);
    try {
      for (;;) {
        if (h.closing) throw new Error(`外層的鎖已結束，內層的鎖不能再使用它的連線：${key}`);
        let ok;
        try {
          ok = (await h.client.query("SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS ok", [dbKey])).rows[0].ok;
        } catch (e) {
          h.broken = e; // 連線有問題：外層歸還時銷毀它
          throw e;
        }
        if (ok) break;
        if (Date.now() >= deadline) throw new LockTimeoutError(key, timeoutMs);
        await sleep(pollMs);
      }
      try {
        return await fn();
      } finally {
        if (h.lost()) log(`[locks] 持鎖期間連線中斷，互斥可能已失效：${key}`);
        try {
          const r = await h.client.query("SELECT pg_advisory_unlock(hashtextextended($1, 0)) AS ok", [dbKey]);
          if (!r.rows[0].ok) h.broken = new Error("unlock returned false");
        } catch (e) {
          h.broken = e;
        }
      }
    } finally {
      h.inners.delete(mine);
      finish();
    }
  }

  async function withLock(key, fn, { timeoutMs = defaultTimeoutMs } = {}) {
    const deadline = Date.now() + timeoutMs;
    return mem.withLock(
      key,
      async () => {
        // 在另一把鎖的 fn 之內（同一個非同步脈絡）：共用外層的連線，不另占連線池。mem 排隊完成之後才檢查，檢查到登記之間沒有 await
        const parent = heldConn.getStore();
        if (parent && !parent.closing) return runNested(parent, key, fn, deadline, timeoutMs);
        return runOuter(key, fn, deadline, timeoutMs);
      },
      { timeoutMs },
    );
  }

  /**
   * 整個行程的單例鎖：同一個資料庫只允許一個服務行程（recoverInFlight 不能在有呼叫進行中時執行，
   * 也不能兩個行程同時處理同一張憑證）。已被別的行程持有就拋錯。連線保持到 release()。
   */
  async function acquireSingleton(name = "singleton") {
    const client = await p.connect();
    const dbKey = `x402agent:${name}`;
    try {
      const r = await client.query("SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS ok", [dbKey]);
      if (!r.rows[0].ok) throw new Error("另一個 agent-service 行程正在使用這個資料庫（singleton 鎖已被持有）");
    } catch (e) {
      client.release(e);
      throw e;
    }
    return {
      async release() {
        try {
          await client.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [dbKey]);
          client.release();
        } catch (e) {
          client.release(e);
        }
      },
    };
  }

  return {
    kind: "pg",
    withLock,
    acquireSingleton,
    async close() {
      if (own) await p.end();
    },
  };
}

module.exports = { createMemoryLocks, createPgLocks, LockTimeoutError };
