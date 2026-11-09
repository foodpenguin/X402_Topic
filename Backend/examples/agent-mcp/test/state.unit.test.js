// 狀態目錄：花費紀錄的計算（當日、跨日、重啟後重算、預留）、票根與會話的保存、鎖、檔案權限

"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const { StateDir, defaultStateDir, redactPath, utcDay } = require("../state");
const { tmpDir, VAULT, PROVIDER } = require("./helpers");

const T0 = Date.parse("2026-11-08T12:00:00Z");
const mk = (dir, clock) => new StateDir(dir, { now: () => clock.ms }).init();
const call = (s, amount, extra = {}) => s.finish(s.begin({ kind: "paid_call", provider: PROVIDER, path: "/v1/x", amount: String(amount) }), { amount: String(amount), ok: true, ...extra });

test("當日合計：已付金額、次數、補充金額；同一個 id 以最後一行為準", () => {
  const clock = { ms: T0 };
  const s = mk(tmpDir(), clock);
  call(s, 50000);
  call(s, 50000);
  const id = s.begin({ kind: "top_up", amount: "10000000", method: "gasless-deposit" });
  s.finish(id, { amount: "2000000", ok: true });
  const t = s.totals();
  assert.deepEqual([t.day, t.spent, t.paidCalls, t.topUp], ["2026-11-08", 100000n, 2, 2000000n]);
  assert.equal(s.entries().length, 3, "one entry per id");
  // 預留時以預留的金額計；完成後改為實際金額（可以比預留的少，例如失敗的呼叫沒有被收費）
  const pending = s.begin({ kind: "paid_call", provider: PROVIDER, path: "/v1/x", amount: "50000" });
  assert.equal(s.totals().spent, 150000n);
  s.finish(pending, { amount: "0", ok: false });
  assert.equal(s.totals().spent, 100000n);
  assert.equal(s.totals().paidCalls, 3, "an attempt counts as a call even when it was not charged");
});

test("預留的那一行在行程被強制結束時仍計入額度（寧可多算）", () => {
  const clock = { ms: T0 };
  const dir = tmpDir();
  const s = mk(dir, clock);
  s.begin({ kind: "paid_call", provider: PROVIDER, path: "/v1/x", amount: "50000" });
  s.begin({ kind: "top_up", amount: "10000000" });
  // 重啟：新的實例讀同一個目錄
  const after = mk(dir, clock);
  const t = after.totals();
  assert.deepEqual([t.spent, t.paidCalls, t.topUp], [50000n, 1, 10000000n]);
  assert.ok(after.history().every((e) => e.state === "pending"));
});

test("跨日：UTC 換日後當日額度歸零；23:59 與 00:00 分屬兩天；舊紀錄仍在", () => {
  const clock = { ms: Date.parse("2026-11-08T23:59:59Z") };
  const s = mk(tmpDir(), clock);
  call(s, 70000);
  assert.equal(s.totals().spent, 70000n);
  clock.ms = Date.parse("2026-11-09T00:00:00Z");
  assert.deepEqual([s.totals().day, s.totals().spent, s.totals().paidCalls], ["2026-11-09", 0n, 0]);
  call(s, 10000);
  assert.equal(s.totals().spent, 10000n);
  clock.ms = Date.parse("2026-11-08T23:59:59Z");
  assert.equal(s.totals().spent, 70000n, "the earlier day is unchanged");
  assert.equal(s.history().length, 2);
  // 以開始時間歸日：23:59:59 開始的呼叫算在前一天
  assert.equal(utcDay(Date.parse("2026-11-08T23:59:59.999Z")), "2026-11-08");
});

test("最近一分鐘的次數：滑動視窗，不含一分鐘以前與未來的", () => {
  const clock = { ms: T0 };
  const s = mk(tmpDir(), clock);
  call(s, 1);
  clock.ms += 30_000;
  call(s, 1);
  clock.ms += 29_000;
  assert.equal(s.totals().lastMinuteCalls, 2);
  clock.ms += 2_000; // 第一筆已超過 60 秒
  assert.equal(s.totals().lastMinuteCalls, 1);
  clock.ms += 60_000;
  assert.equal(s.totals().lastMinuteCalls, 0);
});

test("重啟後當日額度由 spend.jsonl 重算，不歸零；壞掉的行略過", () => {
  const clock = { ms: T0 };
  const dir = tmpDir();
  const logs = [];
  const s = new StateDir(dir, { now: () => clock.ms, log: (...a) => logs.push(a) }).init();
  call(s, 50000);
  call(s, 50000);
  fs.appendFileSync(path.join(dir, "spend.jsonl"), '{"id":"torn","ts":"2026-11-08T12:00:00.000Z","kind":"paid_call","amo\nnot json\n{"id":"x"}\n');
  const again = new StateDir(dir, { now: () => clock.ms, log: (...a) => logs.push(a) }).init();
  assert.deepEqual([again.totals().spent, again.totals().paidCalls], [100000n, 2]);
  assert.ok(logs.some(([level, msg, extra]) => level === "warn" && /skipped/.test(msg) && extra.corrupt === 3));
});

test("路徑只保留查詢字串的欄位名稱，不保留值", () => {
  assert.equal(redactPath("/v1/x"), "/v1/x");
  assert.equal(redactPath("/v1/x?prompt=secret%20text&n=3"), "/v1/x?prompt=&n=");
  assert.equal(redactPath("/v1/x?"), "/v1/x");
  const s = mk(tmpDir(), { ms: T0 });
  call(s, 1, {});
  s.finish(s.begin({ kind: "paid_call", provider: PROVIDER, path: "/v1/x?token=abc123", amount: "1" }), { amount: "1" });
  const text = fs.readFileSync(s.spendFile, "utf8");
  assert.ok(!text.includes("abc123") && text.includes("token="));
});

test("history：新的在前，since 與 limit 生效", () => {
  const clock = { ms: T0 };
  const s = mk(tmpDir(), clock);
  for (let i = 0; i < 5; i++) {
    call(s, i + 1);
    clock.ms += 1000;
  }
  const all = s.history({ limit: 50 });
  assert.deepEqual(all.map((e) => e.amount), ["5", "4", "3", "2", "1"]);
  assert.equal(s.history({ limit: 2 }).length, 2);
  assert.deepEqual(s.history({ since: T0 + 3000 }).map((e) => e.amount), ["5", "4"]);
});

test("票根與會話：原子寫入、以雜湊為檔名、拒絕不合法的雜湊；會話歷史合併並以雜湊為鍵", () => {
  const s = mk(tmpDir(), { ms: T0 });
  const hash = `0x${"ab".repeat(32)}`;
  assert.equal(s.loadReceipts(hash), null);
  s.saveReceipts(hash, { receipts: [1, 2] });
  s.saveReceipts(hash, { receipts: [1, 2, 3] });
  assert.deepEqual(s.loadReceipts(hash), { receipts: [1, 2, 3] });
  assert.deepEqual(fs.readdirSync(s.receiptsDir), [`${hash}.json`], "no temporary file is left");
  for (const bad of ["../x", "0x12", `${hash}/..`, hash.toUpperCase().replace("0X", "0x")]) assert.throws(() => s.loadReceipts(bad), /invalid macaroon hash/);

  assert.deepEqual(s.loadSessions(), []);
  s.mergeSessions([{ macaroonIdHash: hash, calls: 1, expiresAt: 10 }]);
  s.mergeSessions([{ macaroonIdHash: hash, calls: 3, expiresAt: 10 }, { macaroonIdHash: `0x${"cd".repeat(32)}`, calls: 1, expiresAt: 20 }]);
  const all = s.loadSessions();
  assert.deepEqual(all.map((x) => [x.macaroonIdHash.slice(0, 4), x.calls]), [["0xcd", 1], ["0xab", 3]]);
});

test("預設的狀態目錄：~/.settle402-agent/<chainId>-<vault 前 10 碼>-<地址前 10 碼>", () => {
  const dir = defaultStateDir({ chainId: 84532, vault: VAULT, address: PROVIDER, home: "/home/x" });
  assert.equal(dir, path.join("/home/x", ".settle402-agent", "84532-0x5fbdb231-0x70997970"));
});

test("目錄與檔案的權限只有擁有者可讀寫（支援的平台）", { skip: process.platform === "win32" }, () => {
  const s = mk(path.join(tmpDir(), "state"), { ms: T0 });
  call(s, 1);
  s.saveReceipts(`0x${"ab".repeat(32)}`, { receipts: [] });
  s.mergeSessions([{ macaroonIdHash: `0x${"ab".repeat(32)}`, expiresAt: 1 }]);
  const mode = (p) => fs.statSync(p).mode & 0o777;
  assert.equal(mode(s.dir), 0o700);
  assert.equal(mode(s.receiptsDir), 0o700);
  for (const f of [s.spendFile, s.sessionsFile, path.join(s.receiptsDir, `0x${"ab".repeat(32)}.json`)]) assert.equal(mode(f), 0o600, f);
});

test("鎖：同一個狀態目錄同時只有一個 server；持有者已不在時接手；釋放後可再取得", async () => {
  const dir = tmpDir();
  const a = mk(dir, { ms: T0 });
  a.acquireLock();
  // 另一個還活著的行程持有鎖
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
  try {
    fs.writeFileSync(a.lockFile, String(child.pid));
    const b = mk(dir, { ms: T0 });
    assert.throws(() => b.acquireLock(), new RegExp(`in use by another server \\(pid ${child.pid}\\)`));
  } finally {
    child.kill();
    await new Promise((r) => child.once("exit", r));
  }
  // 行程已結束、鎖檔還在：接手
  const c = mk(dir, { ms: T0 });
  c.acquireLock();
  assert.equal(fs.readFileSync(c.lockFile, "utf8"), String(process.pid));
  c.releaseLock();
  assert.equal(fs.existsSync(c.lockFile), false);
  c.acquireLock();
  c.releaseLock();
});
