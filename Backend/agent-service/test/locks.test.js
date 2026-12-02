// test/locks.test.js
// 同一張憑證的呼叫互斥（規劃 §6.4）。記憶體版本一定執行；PostgreSQL advisory lock 版本需要 AGENT_TEST_DATABASE_URL。
//
// 要驗證的性質：
//   - 互斥：同一個 key 同時只有一個 fn 在執行，依序；不同 key 互不影響；fn 拋錯鎖照樣釋放。
//   - 等待逾時：LockTimeoutError，fn 不會執行；逾時的等待者不會卡住後面的人。
//   - （PostgreSQL）兩個獨立的「行程」（兩個 createPgLocks）之間也互斥；持鎖行程的連線中斷時伺服器端自動釋放；
//     等鎖的人不占連線（連線池上限 1 時，同一個 key 的多個等待者不會死結）；singleton 鎖。
//   - （PostgreSQL）巢狀的鎖共用外層的連線：SDK 的 open: -> adopt: -> session: 巢狀在連線池很小時不會逾時；
//     內層持有期間別的行程拿不到、內層結束後確實解鎖；逃出外層 fn 的 promise 不會讓外層提早放掉連線；連線中斷後連線池仍可用。

"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createMemoryLocks, createPgLocks, LockTimeoutError } = require("../src/payments/locks");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function defineMutualExclusion(label, make) {
  test(`[${label}] 同一個 key 依序執行（不重疊），不同 key 並行`, async () => {
    const locks = await make();
    try {
      let running = 0;
      let maxRunning = 0;
      const order = [];
      const job = (name, key, ms) => locks.withLock(key, async () => {
        running++;
        maxRunning = Math.max(maxRunning, running);
        order.push(`start:${name}`);
        await sleep(ms);
        order.push(`end:${name}`);
        running--;
        return name;
      });
      const same = await Promise.all([job("a", "k1", 40), job("b", "k1", 10), job("c", "k1", 10)]);
      assert.deepEqual(same, ["a", "b", "c"]);
      assert.equal(maxRunning, 1);
      assert.deepEqual(order, ["start:a", "end:a", "start:b", "end:b", "start:c", "end:c"], "先到先得");

      maxRunning = 0;
      await Promise.all([job("x", "k2", 60), job("y", "k3", 60)]);
      assert.equal(maxRunning, 2, "不同的 key 不互相等待");
    } finally {
      await locks.close();
    }
  });

  test(`[${label}] fn 拋錯鎖照樣釋放；回傳值原樣傳回`, async () => {
    const locks = await make();
    try {
      await assert.rejects(locks.withLock("e", async () => { throw new Error("boom"); }), /boom/);
      assert.equal(await locks.withLock("e", async () => 42), 42);
    } finally {
      await locks.close();
    }
  });

  test(`[${label}] 等待逾時拋 LockTimeoutError、fn 不執行；逾時的等待者不會卡住後面的人`, async () => {
    const locks = await make();
    try {
      let release;
      const gate = new Promise((r) => (release = r));
      const holder = locks.withLock("busy", () => gate);
      await sleep(50);
      let ran = false;
      await assert.rejects(locks.withLock("busy", async () => { ran = true; }, { timeoutMs: 150 }), (e) => e instanceof LockTimeoutError && e.code === "lock_timeout");
      assert.equal(ran, false);
      // 後面又來一個願意等的：持有者放手後它拿得到（前面那個逾時的沒有卡住佇列）
      const after = locks.withLock("busy", async () => "got it");
      release();
      await holder;
      assert.equal(await after, "got it");
    } finally {
      await locks.close();
    }
  });

  test(`[${label}] 等待者逾時之後，持有者仍在執行時新來的人不會與它並行（互斥不因逾時失效）`, async () => {
    const locks = await make();
    try {
      let release;
      const gate = new Promise((r) => (release = r));
      let running = 0;
      let maxRunning = 0;
      const enter = async () => {
        running++;
        maxRunning = Math.max(maxRunning, running);
      };
      const holder = locks.withLock("held", async () => {
        await enter();
        await gate;
        running--;
      });
      await sleep(50);
      // 一個等不到而逾時的等待者（舊程式在這裡把佇列尾巴刪掉）
      await assert.rejects(locks.withLock("held", async () => {}, { timeoutMs: 100 }), (e) => e instanceof LockTimeoutError);
      // 持有者還沒放手：新來的人必須排隊，不能直接進去
      let newcomerStarted = false;
      const newcomer = locks.withLock("held", async () => {
        newcomerStarted = true;
        await enter();
        running--;
      });
      await sleep(150);
      assert.equal(newcomerStarted, false, "持有者還在執行，新來的不能進入");
      release();
      await holder;
      await newcomer;
      assert.equal(newcomerStarted, true);
      assert.equal(maxRunning, 1);
    } finally {
      await locks.close();
    }
  });
}

defineMutualExclusion("memory", async () => createMemoryLocks());

const dbUrl = process.env.AGENT_TEST_DATABASE_URL;
if (!dbUrl) {
  test("[pg] advisory lock 測試需要 AGENT_TEST_DATABASE_URL（未設定，跳過）", { skip: "AGENT_TEST_DATABASE_URL 未設定" }, () => {});
} else {
  const uniq = () => `t-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  defineMutualExclusion("pg", async () => createPgLocks({ connectionString: dbUrl, max: 5, pollMs: 20, log: () => {} }));

  test("[pg] 兩個獨立的行程（各自的連線池）之間也互斥：共用計數器沒有遺失更新", async () => {
    const a = createPgLocks({ connectionString: dbUrl, max: 5, pollMs: 15, log: () => {} });
    const b = createPgLocks({ connectionString: dbUrl, max: 5, pollMs: 15, log: () => {} });
    try {
      const key = uniq();
      let counter = 0;
      let running = 0;
      let overlap = false;
      const incr = (locks) => locks.withLock(key, async () => {
        if (++running > 1) overlap = true;
        const v = counter;
        await sleep(15);
        counter = v + 1;
        running--;
      });
      await Promise.all([...Array(6)].map((_, i) => incr(i % 2 ? a : b)));
      assert.equal(overlap, false, "兩個行程的 fn 從未重疊");
      assert.equal(counter, 6);
    } finally {
      await a.close();
      await b.close();
    }
  });

  test("[pg] 持鎖行程的連線被中斷（當機）時，伺服器端自動釋放，等鎖的另一個行程接手", async () => {
    const { Pool } = require("pg");
    const { pgAdapterConfig } = require("../src/db/pool");
    const lost = [];
    const holderLocks = createPgLocks({ connectionString: dbUrl, max: 3, pollMs: 15, log: (m) => lost.push(m) });
    const waiterLocks = createPgLocks({ connectionString: dbUrl, max: 3, pollMs: 15, log: () => {} });
    const admin = new Pool({ ...pgAdapterConfig(dbUrl), max: 1 });
    const key = uniq();
    try {
      let release;
      const gate = new Promise((r) => (release = r));
      const holding = holderLocks.withLock(key, () => gate).catch(() => {});
      await sleep(150);
      let got = false;
      const waiting = waiterLocks.withLock(key, async () => { got = true; });
      await sleep(150);
      assert.equal(got, false, "持鎖期間，另一個行程拿不到");
      // 找出持有這把鎖的後端並終止它的連線（模擬行程當機）
      const r = await admin.query("SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND granted AND ((classid::bigint << 32) | (objid::bigint & 4294967295)) = hashtextextended($1, 0)", [`x402agent:${key}`]);
      assert.equal(r.rows.length, 1, "資料庫裡有一把對應的 advisory lock");
      await admin.query("SELECT pg_terminate_backend($1)", [r.rows[0].pid]);
      await waiting;
      assert.equal(got, true, "連線中斷後，鎖由伺服器自動釋放，另一個行程接手");
      release();
      await holding;
      assert.ok(lost.some((m) => /互斥可能已失效/.test(m)), "持鎖者在結束時偵測到連線已中斷並記錄");
    } finally {
      await admin.end();
      await holderLocks.close();
      await waiterLocks.close();
    }
  });

  test("[pg] 等鎖的人不占連線：連線池只有 1 條時，同一個 key 的多個等待者不會死結", async () => {
    const locks = createPgLocks({ connectionString: dbUrl, max: 1, pollMs: 15, log: () => {} });
    try {
      const key = uniq();
      const done = [];
      await Promise.all([...Array(5)].map((_, i) => locks.withLock(key, async () => { await sleep(20); done.push(i); })));
      assert.deepEqual(done, [0, 1, 2, 3, 4]);
    } finally {
      await locks.close();
    }
  });

  test("[pg] 逾時的等待者不會洩漏連線；持鎖逾時時 fn 不執行", async () => {
    const a = createPgLocks({ connectionString: dbUrl, max: 2, pollMs: 15, log: () => {} });
    const b = createPgLocks({ connectionString: dbUrl, max: 2, pollMs: 15, log: () => {} });
    try {
      const key = uniq();
      let release;
      const gate = new Promise((r) => (release = r));
      const holding = a.withLock(key, () => gate);
      await sleep(100);
      for (let i = 0; i < 6; i++) {
        let ran = false;
        await assert.rejects(b.withLock(key, async () => { ran = true; }, { timeoutMs: 80 }), (e) => e instanceof LockTimeoutError);
        assert.equal(ran, false);
      }
      release();
      await holding;
      assert.equal(await b.withLock(key, async () => "ok"), "ok", "連線池沒有被逾時的等待者耗盡");
    } finally {
      await a.close();
      await b.close();
    }
  });

  // ---- 巢狀的鎖共用外層連線 ----
  const { Pool: PgPool } = require("pg");
  const { pgAdapterConfig: adapterCfg } = require("../src/db/pool");
  const advisoryPid = (admin, lockKey) =>
    admin.query("SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND granted AND ((classid::bigint << 32) | (objid::bigint & 4294967295)) = hashtextextended($1, 0)", [`x402agent:${lockKey}`]);
  /** 目前被持有的 advisory lock 數（以 key 計；0 或 1） */
  const heldCount = async (admin, lockKey) => (await advisoryPid(admin, lockKey)).rows.length;

  test("[pg] 巢狀 open -> adopt -> session：連線池 max=2、另有一把外層鎖被持有時不會逾時（舊行為每層各占一條連線，會卡到逾時）", async () => {
    const locks = createPgLocks({ connectionString: dbUrl, max: 2, pollMs: 15, defaultTimeoutMs: 1500, log: () => {} });
    let release;
    const gate = new Promise((r) => (release = r));
    const id = uniq();
    const other = locks.withLock(`session:other-${id}`, () => gate); // 另一個在途呼叫：占 1 條
    try {
      await sleep(80);
      const t0 = Date.now();
      const order = [];
      const out = await locks.withLock(`open:${id}`, async () => {
        order.push("open");
        return locks.withLock(`adopt:${id}`, async () => {
          order.push("adopt");
          return locks.withLock(`session:${id}`, async () => {
            order.push("session");
            return "done";
          });
        });
      });
      assert.equal(out, "done");
      assert.deepEqual(order, ["open", "adopt", "session"]);
      assert.ok(Date.now() - t0 < 1000, `巢狀不該等連線（耗時 ${Date.now() - t0} ms）`);
    } finally {
      release(); // 失敗時也要放手，否則 close() 會一直等這條連線
      await other.catch(() => {});
      await locks.close();
    }
  });

  test("[pg] 巢狀：連線池 max=2，兩條不同的 open -> adopt -> session 並行都能完成（舊行為互相等對方的連線而死結到逾時）", async () => {
    const locks = createPgLocks({ connectionString: dbUrl, max: 2, pollMs: 15, defaultTimeoutMs: 1500, log: () => {} });
    try {
      const chain = (id) => locks.withLock(`open:${id}`, () => locks.withLock(`adopt:${id}`, async () => {
        await sleep(30);
        return locks.withLock(`session:${id}`, async () => {
          await sleep(30);
          return id;
        });
      }));
      const a = uniq();
      const b = uniq();
      const t0 = Date.now();
      assert.deepEqual(await Promise.all([chain(a), chain(b)]), [a, b]);
      assert.ok(Date.now() - t0 < 1000, `耗時 ${Date.now() - t0} ms`);
    } finally {
      await locks.close();
    }
  });

  test("[pg] 巢狀：內層持有期間別的行程拿不到；內層結束後確實解鎖（外層仍持有）", async () => {
    const a = createPgLocks({ connectionString: dbUrl, max: 2, pollMs: 15, log: () => {} });
    const b = createPgLocks({ connectionString: dbUrl, max: 2, pollMs: 15, log: () => {} });
    const admin = new PgPool({ ...adapterCfg(dbUrl), max: 1 });
    try {
      const outerKey = `outer-${uniq()}`;
      const innerKey = `inner-${uniq()}`;
      await a.withLock(outerKey, async () => {
        await a.withLock(innerKey, async () => {
          assert.equal(await heldCount(admin, innerKey), 1, "內層持有期間資料庫裡有這把鎖");
          let ran = false;
          await assert.rejects(b.withLock(innerKey, async () => { ran = true; }, { timeoutMs: 120 }), (e) => e instanceof LockTimeoutError);
          assert.equal(ran, false, "別的行程拿不到內層的 key");
        });
        assert.equal(await heldCount(admin, innerKey), 0, "內層結束就在同一條連線上解鎖");
        assert.equal(await heldCount(admin, outerKey), 1, "外層仍持有");
        assert.equal(await b.withLock(innerKey, async () => "ok", { timeoutMs: 500 }), "ok", "內層解鎖後別的行程拿得到");
        await assert.rejects(b.withLock(outerKey, async () => {}, { timeoutMs: 120 }), (e) => e instanceof LockTimeoutError);
      });
      assert.equal(await heldCount(admin, outerKey), 0);
      assert.equal(await b.withLock(outerKey, async () => "ok"), "ok");
    } finally {
      await admin.end();
      await a.close();
      await b.close();
    }
  });

  test("[pg] 巢狀：內層拋錯也會解鎖；內層等別的行程持有的鎖逾時時拋 LockTimeoutError 而外層不受影響", async () => {
    const a = createPgLocks({ connectionString: dbUrl, max: 2, pollMs: 15, log: () => {} });
    const b = createPgLocks({ connectionString: dbUrl, max: 2, pollMs: 15, log: () => {} });
    const admin = new PgPool({ ...adapterCfg(dbUrl), max: 1 });
    try {
      const outerKey = `outer-${uniq()}`;
      const innerKey = `inner-${uniq()}`;
      let release;
      const gate = new Promise((r) => (release = r));
      const foreign = b.withLock(innerKey, () => gate); // 別的行程持有內層要的 key
      await sleep(80);
      const out = await a.withLock(outerKey, async () => {
        await assert.rejects(a.withLock(innerKey, async () => "nope", { timeoutMs: 100 }), (e) => e instanceof LockTimeoutError && e.code === "lock_timeout");
        await assert.rejects(a.withLock(`x-${innerKey}`, async () => { throw new Error("boom"); }), /boom/);
        assert.equal(await heldCount(admin, `x-${innerKey}`), 0, "內層 fn 拋錯照樣解鎖");
        return "outer ok";
      });
      assert.equal(out, "outer ok");
      release();
      await foreign;
      assert.equal(await heldCount(admin, innerKey), 0);
    } finally {
      await admin.end();
      await a.close();
      await b.close();
    }
  });

  test("[pg] 巢狀：外層 fn 內 Promise.all 平行取多把內層鎖（同 key 依序、不同 key 並行），全部在同一條連線上、結束後都解鎖", async () => {
    const locks = createPgLocks({ connectionString: dbUrl, max: 1, pollMs: 15, defaultTimeoutMs: 1500, log: () => {} });
    const admin = new PgPool({ ...adapterCfg(dbUrl), max: 1 });
    try {
      const outerKey = `outer-${uniq()}`;
      const k1 = `i1-${uniq()}`;
      const k2 = `i2-${uniq()}`;
      let running = 0;
      let maxSame = 0;
      let concurrent = 0;
      let maxConcurrent = 0;
      const job = (key, ms, sameGroup) => locks.withLock(key, async () => {
        concurrent++;
        maxConcurrent = Math.max(maxConcurrent, concurrent);
        if (sameGroup) {
          running++;
          maxSame = Math.max(maxSame, running);
        }
        await sleep(ms);
        if (sameGroup) running--;
        concurrent--;
      });
      await locks.withLock(outerKey, async () => {
        await Promise.all([job(k1, 40, true), job(k1, 40, true), job(k1, 40, true), job(k2, 80, false)]);
        assert.equal(await heldCount(admin, k1), 0);
        assert.equal(await heldCount(admin, k2), 0);
      });
      assert.equal(maxSame, 1, "同一個 key 的內層依序執行");
      assert.ok(maxConcurrent >= 2, "不同 key 的內層並行");
      assert.equal(await heldCount(admin, outerKey), 0);
    } finally {
      await admin.end();
      await locks.close();
    }
  });

  test("[pg] 巢狀：逃出外層 fn 的內層 promise 不會讓外層提早放掉連線（外層等它結束才解鎖並歸還）", async () => {
    const locks = createPgLocks({ connectionString: dbUrl, max: 2, pollMs: 15, log: () => {} });
    const admin = new PgPool({ ...adapterCfg(dbUrl), max: 1 });
    try {
      const outerKey = `outer-${uniq()}`;
      const innerKey = `inner-${uniq()}`;
      let started;
      const innerStarted = new Promise((r) => (started = r));
      let escaped;
      await locks.withLock(outerKey, async () => {
        escaped = locks.withLock(innerKey, async () => {
          started();
          await sleep(200);
          return heldCount(admin, innerKey); // 內層 fn 仍在執行時，它的鎖還在
        });
        await innerStarted; // 內層已拿到鎖，外層的 fn 不等它就回傳
      });
      // 外層的 withLock 回傳時，內層必須已經結束（外層等它）
      assert.equal(await escaped, 1, "內層 fn 執行到結束都持有鎖、連線沒被提早歸還");
      assert.equal(await heldCount(admin, innerKey), 0);
      assert.equal(await heldCount(admin, outerKey), 0);
      assert.equal(await locks.withLock(outerKey, async () => "reuse"), "reuse");
    } finally {
      await admin.end();
      await locks.close();
    }
  });

  test("[pg] 巢狀：外層 fn 結束後才開始的內層（逃出的 promise）改走自己的連線，不使用已歸還的連線", async () => {
    const locks = createPgLocks({ connectionString: dbUrl, max: 2, pollMs: 15, log: () => {} });
    try {
      const outerKey = `outer-${uniq()}`;
      const innerKey = `inner-${uniq()}`;
      let late;
      await locks.withLock(outerKey, async () => {
        late = (async () => {
          await sleep(100); // 外層早已結束
          return locks.withLock(innerKey, async () => "late ok");
        })();
      });
      assert.equal(await late, "late ok");
    } finally {
      await locks.close();
    }
  });

  test("[pg] 巢狀：共用連線在持鎖期間被中斷時，記錄並銷毀該連線；連線池之後仍可用", async () => {
    const logs = [];
    const locks = createPgLocks({ connectionString: dbUrl, max: 1, pollMs: 15, log: (m) => logs.push(m) });
    const admin = new PgPool({ ...adapterCfg(dbUrl), max: 1 });
    try {
      const outerKey = `outer-${uniq()}`;
      const innerKey = `inner-${uniq()}`;
      let inner;
      await locks.withLock(outerKey, async () => {
        inner = await locks.withLock(innerKey, async () => {
          const r = await advisoryPid(admin, innerKey);
          await admin.query("SELECT pg_terminate_backend($1)", [r.rows[0].pid]);
          await sleep(100);
          return "fn finished";
        });
      });
      assert.equal(inner, "fn finished");
      assert.ok(logs.some((m) => /互斥可能已失效/.test(m)));
      // max=1：壞掉的連線已被銷毀而不是放回去；之後可以重新取得連線
      assert.equal(await locks.withLock(`after-${uniq()}`, () => locks.withLock(`after2-${uniq()}`, async () => "pool ok")), "pool ok");
    } finally {
      await admin.end();
      await locks.close();
    }
  });

  test("[pg] singleton 鎖：同一個資料庫只允許一個服務行程", async () => {
    const a = createPgLocks({ connectionString: dbUrl, max: 2, log: () => {} });
    const b = createPgLocks({ connectionString: dbUrl, max: 2, log: () => {} });
    try {
      const name = uniq();
      const first = await a.acquireSingleton(name);
      await assert.rejects(b.acquireSingleton(name), /另一個 agent-service 行程/);
      await first.release();
      const second = await b.acquireSingleton(name);
      await second.release();
    } finally {
      await a.close();
      await b.close();
    }
  });
}
