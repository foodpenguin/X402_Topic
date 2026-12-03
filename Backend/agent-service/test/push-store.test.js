// test/push-store.test.js
// PushStore 契約：記憶體實作一定執行；Prisma 實作需要真的 PostgreSQL（已套用含 PushSubscription 的 migration），
// 設定 AGENT_TEST_DATABASE_URL 才會執行，沒有設定就跳過。Prisma 版會對該資料庫寫入隨機 id 的測試資料，請指向專用的測試資料庫。

"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const { createMemoryPushStore } = require("../src/push/store");
const { createPrismaPushStore } = require("../src/push/prismaStore");

const rnd = () => crypto.randomBytes(8).toString("hex");
const mkSub = (owner, tag = rnd()) => ({ ownerAddress: owner, endpoint: `https://fcm.googleapis.com/fcm/send/${tag}`, p256dh: `p-${tag}`, auth: `a-${tag}` });

function defineStoreContract(name, makeStore) {
  test(`[${name}] add／listByOwner：新增、依擁有者隔離、擁有者位址不分大小寫、依建立時間排序`, async () => {
    const store = await makeStore();
    const A = `0xAAA${rnd()}`;
    const B = `0xBBB${rnd()}`;
    const t0 = new Date("2026-12-02T00:00:00Z");
    const run = rnd(); // endpoint 全域唯一：每次執行用不同的後綴，重跑同一個資料庫也是「新增」
    const r1 = await store.add(mkSub(A, `one-${run}`), { maxPerOwner: 10, now: t0 });
    const r2 = await store.add(mkSub(A, `two-${run}`), { maxPerOwner: 10, now: new Date(t0.getTime() + 1000) });
    await store.add(mkSub(B, `other-${run}`), { maxPerOwner: 10, now: t0 });
    assert.equal(r1.status, "created");
    assert.equal(r2.status, "created");
    const list = await store.listByOwner(A.toLowerCase());
    assert.deepEqual(list.map((s) => s.endpoint.split("/").pop()), [`one-${run}`, `two-${run}`]);
    assert.equal(list[0].ownerAddress, A.toLowerCase());
    assert.equal(list[0].failureCount, 0);
    assert.equal(list[0].lastSuccessAt, null);
    assert.equal((await store.listByOwner(A)).length, 2, "查詢不分大小寫");
    assert.equal(await store.countByOwner(A), 2);
    assert.equal(await store.countByOwner(B), 1);
    assert.deepEqual(await store.listByOwner(`0xnobody${rnd()}`), []);
  });

  test(`[${name}] add：endpoint 唯一；重複登記是更新（金鑰更新、失敗計數歸零），可轉給新的擁有者`, async () => {
    const store = await makeStore();
    const A = `0xaaa${rnd()}`;
    const B = `0xbbb${rnd()}`;
    const s = mkSub(A);
    const first = await store.add(s, { maxPerOwner: 10 });
    await store.markFailure(first.subscription.id);
    await store.markFailure(first.subscription.id);
    const again = await store.add({ ...s, p256dh: "new-p", auth: "new-a" }, { maxPerOwner: 10 });
    assert.equal(again.status, "updated");
    assert.equal(again.subscription.id, first.subscription.id, "同一筆");
    const [row] = await store.listByOwner(A);
    assert.equal(row.p256dh, "new-p");
    assert.equal(row.failureCount, 0);
    // 同一台裝置換帳號：轉給 B
    const moved = await store.add({ ...s, ownerAddress: B }, { maxPerOwner: 10 });
    assert.equal(moved.status, "updated");
    assert.equal(await store.countByOwner(A), 0);
    assert.equal(await store.countByOwner(B), 1);
  });

  test(`[${name}] add：每個擁有者的上限只擋「新的」endpoint，不擋更新，也不影響其他擁有者`, async () => {
    const store = await makeStore();
    const A = `0xaaa${rnd()}`;
    const B = `0xbbb${rnd()}`;
    const s1 = mkSub(A);
    assert.equal((await store.add(s1, { maxPerOwner: 2 })).status, "created");
    assert.equal((await store.add(mkSub(A), { maxPerOwner: 2 })).status, "created");
    const over = mkSub(A);
    assert.deepEqual(await store.add(over, { maxPerOwner: 2 }), { status: "limit" });
    assert.equal(await store.countByOwner(A), 2, "達上限時沒有寫入");
    assert.equal((await store.add(s1, { maxPerOwner: 2 })).status, "updated", "已存在的不受上限影響");
    assert.equal((await store.add(mkSub(B), { maxPerOwner: 2 })).status, "created");
  });

  test(`[${name}] removeByEndpoint 只刪自己的；remove 依 id；刪不存在的回 false`, async () => {
    const store = await makeStore();
    const A = `0xaaa${rnd()}`;
    const B = `0xbbb${rnd()}`;
    const s = mkSub(A);
    const { subscription } = await store.add(s, { maxPerOwner: 10 });
    assert.equal(await store.removeByEndpoint(B, s.endpoint), false, "別人不能刪");
    assert.equal(await store.countByOwner(A), 1);
    assert.equal(await store.removeByEndpoint(A, s.endpoint), true);
    assert.equal(await store.removeByEndpoint(A, s.endpoint), false);
    const s2 = mkSub(A);
    const r2 = await store.add(s2, { maxPerOwner: 10 });
    assert.equal(await store.remove(r2.subscription.id), true);
    assert.equal(await store.remove(r2.subscription.id), false);
    assert.equal(await store.remove(subscription.id), false);
  });

  test(`[${name}] markSuccess／markFailure：失敗累加、成功歸零並記錄時間、不存在的 id 回 null`, async () => {
    const store = await makeStore();
    const A = `0xaaa${rnd()}`;
    const { subscription } = await store.add(mkSub(A), { maxPerOwner: 10 });
    assert.equal(await store.markFailure(subscription.id), 1);
    assert.equal(await store.markFailure(subscription.id), 2);
    const t = new Date("2026-12-02T10:00:00Z");
    await store.markSuccess(subscription.id, t);
    const [row] = await store.listByOwner(A);
    assert.equal(row.failureCount, 0);
    assert.equal(new Date(row.lastSuccessAt).getTime(), t.getTime());
    assert.equal(await store.markFailure(`missing-${rnd()}`), null);
    await store.markSuccess(`missing-${rnd()}`, t); // 不拋錯
  });
}

defineStoreContract("memory", async () => createMemoryPushStore());

const dbUrl = process.env.AGENT_TEST_DATABASE_URL;
if (dbUrl) {
  defineStoreContract("prisma", async () => createPrismaPushStore({ databaseUrl: dbUrl }));
} else {
  test("[prisma] PushStore 契約測試需要 AGENT_TEST_DATABASE_URL（未設定，跳過）", { skip: "AGENT_TEST_DATABASE_URL 未設定" }, () => {});
}

test("兩個實作的方法集合相同（介面不漂移）", () => {
  const mem = createMemoryPushStore();
  const pr = createPrismaPushStore({ databaseUrl: "postgresql://u:p@127.0.0.1:1/none" });
  const names = (o) => Object.keys(o).filter((k) => !["kind", "close"].includes(k)).sort();
  assert.deepEqual(names(pr), names(mem));
  for (const k of names(mem)) assert.equal(typeof pr[k], typeof mem[k], k);
});

// Prisma client 要在 schema 有 PushSubscription model 並 prisma generate 之後才有 pushSubscription；沒有就跳過
const { createPrisma } = require("../src/db/pool");
const probe = createPrisma("postgresql://u:p@127.0.0.1:1/none");
const hasModel = !!probe.pushSubscription;
probe.$disconnect().catch(() => {});

test(
  "Prisma 實作的每個查詢都通過 Prisma client 的參數驗證（連到不可達的埠：只會得到連線錯誤，不會是 ValidationError）",
  { skip: hasModel ? false : "Prisma client 尚無 PushSubscription model（schema 與 migration 0002 由另一位同事建立，prisma generate 之後才會執行）" },
  async () => {
    const store = createPrismaPushStore({ databaseUrl: "postgresql://u:p@127.0.0.1:1/none" });
    const d = new Date();
    const calls = {
      add: [{ ownerAddress: "0xabc", endpoint: "https://fcm.googleapis.com/x", p256dh: "p", auth: "a" }, { maxPerOwner: 3, now: d }],
      listByOwner: ["0xabc"],
      countByOwner: ["0xabc"],
      removeByEndpoint: ["0xabc", "https://fcm.googleapis.com/x"],
      remove: ["id"],
      markSuccess: ["id", d],
      markFailure: ["id"],
    };
    const memoryKeys = Object.keys(createMemoryPushStore()).filter((k) => k !== "kind");
    assert.deepEqual(Object.keys(calls).sort(), memoryKeys.sort(), "這張表要涵蓋 PushStore 的每個方法");
    for (const [name, args] of Object.entries(calls)) {
      await assert.rejects(store[name](...args), (e) => e.name !== "PrismaClientValidationError" && /PrismaClient/.test(e.name), `${name} 應該只因連不上資料庫而失敗`);
    }
    await store.close();
  }
);

test("Prisma client 沒有 PushSubscription model 時，Prisma 實作回報明確的錯誤", { skip: hasModel ? "已有 model" : false }, async () => {
  const store = createPrismaPushStore({ prisma: {} });
  await assert.rejects(store.listByOwner("0xabc"), /PushSubscription model/);
});
