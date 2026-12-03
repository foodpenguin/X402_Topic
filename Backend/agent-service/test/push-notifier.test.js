// test/push-notifier.test.js
// notifyPending：404／410 刪除訂閱、其他失敗累加 failureCount、日誌不含請求內容、永不拋錯；
// 另有一條經由真正的 sender 打到本機假推播伺服器的端對端。全部離線。

"use strict";

const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

const { createNotifier, createNoopNotifier } = require("../src/push/notifier");
const { createMemoryPushStore } = require("../src/push/store");
const { createPushSender } = require("../src/push/sender");
const { createVapid, generateVapidKeyPair } = require("../src/push/vapid");

const OWNER = "0xabc0000000000000000000000000000000000001";
const sub = (tag) => ({ ownerAddress: OWNER, endpoint: `https://fcm.googleapis.com/fcm/send/${tag}`, p256dh: "p", auth: "a" });

function capture() {
  const lines = [];
  return { lines, info: (...a) => lines.push(a.join(" ")), warn: (...a) => lines.push(a.join(" ")) };
}

/** 依端點結尾決定結果的假 sender */
function scriptedSender(map) {
  const calls = [];
  return {
    calls,
    send: async (s) => {
      const tag = s.endpoint.split("/").pop();
      calls.push(tag);
      const r = map[tag] ?? { outcome: "delivered", status: 201 };
      if (r instanceof Error) throw r;
      return r;
    },
  };
}

test("成功：記錄 lastSuccessAt、failureCount 歸零；只送給該擁有者的訂閱", async () => {
  const store = createMemoryPushStore();
  const a = (await store.add(sub("a"), { maxPerOwner: 10 })).subscription;
  await store.add({ ...sub("b"), ownerAddress: "0xdef0000000000000000000000000000000000002" }, { maxPerOwner: 10 });
  await store.markFailure(a.id);
  const sender = scriptedSender({});
  const t = new Date("2026-12-02T12:00:00Z");
  const n = createNotifier({ store, sender, logger: capture(), now: () => t });
  const out = await n.notifyPending(OWNER.toUpperCase().replace("0X", "0x"), { requestId: "req_1" });
  assert.deepEqual(out, { attempted: 1, delivered: 1, removed: 0, failed: 0 });
  assert.deepEqual(sender.calls, ["a"]);
  const [row] = await store.listByOwner(OWNER);
  assert.equal(row.failureCount, 0);
  assert.equal(row.lastSuccessAt.getTime(), t.getTime());
});

test("404／410 刪除訂閱；其他失敗累加 failureCount（暫時性失敗不會刪除）", async () => {
  const store = createMemoryPushStore();
  for (const tag of ["ok", "gone404", "gone410", "retry", "reject"]) await store.add(sub(tag), { maxPerOwner: 10 });
  const sender = scriptedSender({
    gone404: { outcome: "gone", status: 404 },
    gone410: { outcome: "gone", status: 410 },
    retry: { outcome: "retryable", status: 503 },
    reject: { outcome: "rejected", status: 403 },
  });
  const n = createNotifier({ store, sender, logger: capture() });
  const out = await n.notifyPending(OWNER, { requestId: "req_2" });
  assert.deepEqual(out, { attempted: 5, delivered: 1, removed: 2, failed: 2 });
  const left = Object.fromEntries((await store.listByOwner(OWNER)).map((s) => [s.endpoint.split("/").pop(), s.failureCount]));
  assert.deepEqual(left, { ok: 0, retry: 1, reject: 1 });
  // 暫時性失敗再多次也不刪
  for (let i = 0; i < 20; i++) await n.notifyPending(OWNER);
  assert.equal((await store.listByOwner(OWNER)).find((s) => s.endpoint.endsWith("/retry")).failureCount, 21);
});

test("被明確拒絕（4xx）連續達 maxRejectedFailures 次才刪除；中間成功會歸零", async () => {
  const store = createMemoryPushStore();
  await store.add(sub("reject"), { maxPerOwner: 10 });
  let outcome = { outcome: "rejected", status: 403 };
  const sender = { send: async () => outcome };
  const n = createNotifier({ store, sender, logger: capture(), maxRejectedFailures: 3 });
  await n.notifyPending(OWNER);
  await n.notifyPending(OWNER);
  assert.equal((await store.listByOwner(OWNER)).length, 1);
  outcome = { outcome: "delivered", status: 201 };
  await n.notifyPending(OWNER); // 歸零
  outcome = { outcome: "rejected", status: 403 };
  await n.notifyPending(OWNER);
  await n.notifyPending(OWNER);
  assert.equal((await store.listByOwner(OWNER)).length, 1, "歸零後重新累計");
  const out = await n.notifyPending(OWNER);
  assert.equal(out.removed, 1);
  assert.equal((await store.listByOwner(OWNER)).length, 0);
});

test("日誌只含請求編號，不含 summary 的其他內容；編號格式不合就不記", async () => {
  const store = createMemoryPushStore();
  await store.add(sub("a"), { maxPerOwner: 10 });
  const log = capture();
  const n = createNotifier({ store, sender: scriptedSender({}), logger: log });
  await n.notifyPending(OWNER, { requestId: "req_42", amount: "987654", provider: "0xSECRETPROVIDER", reason: "hello <script>" });
  await n.notifyPending(OWNER, { id: "bad id with spaces\n", amount: "111222" });
  const text = log.lines.join("\n");
  assert.match(text, /request=req_42/);
  assert.doesNotMatch(text, /987654|SECRETPROVIDER|hello|script|111222|bad id/);
  assert.match(text, /request=-/);
});

test("永不拋錯：store 或 sender 出錯只寫日誌；沒有訂閱時回傳全 0", async () => {
  const log = capture();
  const broken = { listByOwner: async () => { throw new Error("db down"); } };
  const n1 = createNotifier({ store: broken, sender: scriptedSender({}), logger: log });
  assert.deepEqual(await n1.notifyPending(OWNER), { attempted: 0, delivered: 0, removed: 0, failed: 0 });
  assert.ok(log.lines.some((l) => l.includes("db down")));

  const store = createMemoryPushStore();
  await store.add(sub("boom"), { maxPerOwner: 10 });
  const n2 = createNotifier({ store, sender: scriptedSender({ boom: new Error("sender exploded") }), logger: capture() });
  assert.deepEqual(await n2.notifyPending(OWNER), { attempted: 1, delivered: 0, removed: 0, failed: 1 });

  assert.deepEqual(await createNoopNotifier().notifyPending(OWNER, {}), { attempted: 0, delivered: 0, removed: 0, failed: 0 });
  assert.deepEqual(await createNotifier({ store: createMemoryPushStore(), sender: scriptedSender({}), logger: capture() }).notifyPending(OWNER), { attempted: 0, delivered: 0, removed: 0, failed: 0 });
});

// ── 端對端：真正的 sender 打到本機假推播伺服器 ─────────────────

const hits = [];
const server = http.createServer((req, res) => {
  hits.push(req.url);
  const m = /\/status\/(\d+)/.exec(req.url);
  res.writeHead(m ? Number(m[1]) : 201);
  res.end();
});
let port = 0;
const ready = new Promise((r) => server.listen(0, "127.0.0.1", () => ((port = server.address().port), r())));
after(() => new Promise((r) => server.close(r)));

test("端對端：假推播服務回 410 → 刪除訂閱；回 201 → 記成功；回 500 → 累加失敗", async () => {
  await ready;
  const { privateKey } = generateVapidKeyPair();
  const sender = createPushSender({
    vapid: createVapid({ privateKey, subject: "mailto:ops@example.com" }),
    testOnly: { allowHttp: true, allowedPorts: [port], lookup: async () => [{ address: "127.0.0.1", family: 4 }], allowAddresses: ["127.0.0.1"] },
  });
  const store = createMemoryPushStore();
  const url = (p) => `http://updates.push.services.mozilla.com:${port}${p}`;
  for (const p of ["/status/201", "/status/410", "/status/500"]) await store.add({ ownerAddress: OWNER, endpoint: url(p), p256dh: "p", auth: "a" }, { maxPerOwner: 10 });
  const n = createNotifier({ store, sender, logger: capture() });
  const out = await n.notifyPending(OWNER, { requestId: "req_e2e" });
  assert.deepEqual(out, { attempted: 3, delivered: 1, removed: 1, failed: 1 });
  assert.equal(hits.length, 3);
  const left = await store.listByOwner(OWNER);
  assert.deepEqual(left.map((s) => [s.endpoint.split("/").pop(), s.failureCount, s.lastSuccessAt !== null]).sort(), [["201", 0, true], ["500", 1, false]]);
});
