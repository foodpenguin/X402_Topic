// test/allowlist-store.test.js
// AllowlistStore 契約：記憶體實作一定執行；Prisma 實作需要真的 PostgreSQL（已套用含 AllowlistEntry 的 migration 0004），
// 設定 AGENT_TEST_DATABASE_URL 才會執行，沒有設定就跳過。Prisma 版會對該資料庫寫入隨機擁有者的測試資料，請指向專用的測試資料庫。

"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const { createMemoryAllowlistStore } = require("../src/allowlist/store");
const { createPrismaAllowlistStore } = require("../src/allowlist/prismaStore");

const rnd = () => crypto.randomBytes(8).toString("hex");
const item = (owner, value = `h-${rnd()}.example.com`, extra = {}) => ({ ownerAddress: owner, kind: "url", value, label: "", ...extra });

function defineStoreContract(name, makeStore) {
  test(`[${name}] upsert／list：新增、擁有者位址不分大小寫、依建立時間排序、擁有者隔離`, async () => {
    const store = await makeStore();
    const A = `0xAAA${rnd()}`;
    const B = `0xBBB${rnd()}`;
    const t0 = new Date("2026-12-03T00:00:00Z");
    const r1 = await store.upsert(item(A, "one.example.com", { label: "第一" }), { maxPerOwner: 200, now: t0 });
    const r2 = await store.upsert({ ownerAddress: A, kind: "address", value: "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed", label: "" }, { maxPerOwner: 200, now: new Date(t0.getTime() + 1000) });
    await store.upsert(item(B, "other.example.com"), { maxPerOwner: 200, now: t0 });
    assert.equal(r1.status, "created");
    assert.equal(r2.status, "created");
    assert.equal(typeof r1.entry.id, "string");
    assert.ok(r1.entry.id.length >= 20);
    const list = await store.list(A.toLowerCase());
    assert.deepEqual(list.map((e) => e.value), ["one.example.com", "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed"]);
    assert.deepEqual(list.map((e) => e.kind), ["url", "address"]);
    assert.equal(list[0].ownerAddress, A.toLowerCase());
    assert.equal(list[0].label, "第一");
    assert.equal(new Date(list[0].createdAt).getTime(), t0.getTime());
    assert.equal((await store.list(A)).length, 2, "查詢不分大小寫");
    assert.equal((await store.list(B)).length, 1);
    assert.deepEqual(await store.list(`0xnobody${rnd()}`), []);
  });

  test(`[${name}] upsert：以 (owner, kind, value) 為鍵，重複是更新暱稱（id 與建立時間不變）；同值不同 kind 是不同的鍵`, async () => {
    const store = await makeStore();
    const A = `0xaaa${rnd()}`;
    const B = `0xbbb${rnd()}`;
    const v = `dup-${rnd()}.example.com`;
    const first = await store.upsert(item(A, v, { label: "舊" }), { maxPerOwner: 10 });
    const again = await store.upsert(item(A, v, { label: "新" }), { maxPerOwner: 10 });
    assert.equal(again.status, "updated");
    assert.equal(again.entry.id, first.entry.id);
    assert.equal(again.entry.label, "新");
    assert.equal(new Date(again.entry.createdAt).getTime(), new Date(first.entry.createdAt).getTime());
    const cleared = await store.upsert(item(A, v, { label: "" }), { maxPerOwner: 10 });
    assert.equal(cleared.entry.label, "");
    assert.equal((await store.list(A)).length, 1);
    // 同值但 kind 不同
    assert.equal((await store.upsert(item(A, v, { kind: "address" }), { maxPerOwner: 10 })).status, "created");
    // 另一個擁有者可以有同樣的值
    assert.equal((await store.upsert(item(B, v), { maxPerOwner: 10 })).status, "created");
    assert.equal((await store.list(A)).length, 2);
    assert.equal((await store.list(B)).length, 1);
  });

  test(`[${name}] upsert：上限只擋「新的」鍵，不擋更新，也不影響其他擁有者`, async () => {
    const store = await makeStore();
    const A = `0xaaa${rnd()}`;
    const B = `0xbbb${rnd()}`;
    const x = item(A);
    assert.equal((await store.upsert(x, { maxPerOwner: 2 })).status, "created");
    assert.equal((await store.upsert(item(A), { maxPerOwner: 2 })).status, "created");
    assert.deepEqual(await store.upsert(item(A), { maxPerOwner: 2 }), { status: "limit" });
    assert.equal((await store.list(A)).length, 2, "達上限時沒有寫入");
    assert.equal((await store.upsert({ ...x, label: "改" }, { maxPerOwner: 2 })).status, "updated", "已存在的不受上限影響");
    assert.equal((await store.upsert(item(B), { maxPerOwner: 2 })).status, "created");
    // 沒有指定上限就不檢查
    assert.equal((await store.upsert(item(A))).status, "created");
  });

  test(`[${name}] remove：只刪自己的；別人的 id 與不存在的 id 回 false；刪掉後可以再新增`, async () => {
    const store = await makeStore();
    const A = `0xaaa${rnd()}`;
    const B = `0xbbb${rnd()}`;
    const { entry } = await store.upsert(item(A), { maxPerOwner: 10 });
    assert.equal(await store.remove(B, entry.id), false, "別人不能刪");
    assert.equal((await store.list(A)).length, 1);
    assert.equal(await store.remove(`missing-${rnd()}`, entry.id), false);
    assert.equal(await store.remove(A, `missing-${rnd()}`), false);
    assert.equal(await store.remove(A.toUpperCase().replace("0X", "0x"), entry.id), true, "擁有者位址不分大小寫");
    assert.equal(await store.remove(A, entry.id), false);
    assert.equal((await store.list(A)).length, 0);
    const re = await store.upsert({ ownerAddress: A, kind: entry.kind, value: entry.value, label: "" }, { maxPerOwner: 10 });
    assert.equal(re.status, "created");
    assert.notEqual(re.entry.id, entry.id);
  });
}

defineStoreContract("memory", async () => createMemoryAllowlistStore());

const dbUrl = process.env.AGENT_TEST_DATABASE_URL;
if (dbUrl) {
  defineStoreContract("prisma", async () => createPrismaAllowlistStore({ databaseUrl: dbUrl }));
} else {
  test("[prisma] AllowlistStore 契約測試需要 AGENT_TEST_DATABASE_URL（未設定，跳過）", { skip: "AGENT_TEST_DATABASE_URL 未設定" }, () => {});
}

test("兩個實作的方法集合相同（介面不漂移）", () => {
  const mem = createMemoryAllowlistStore();
  const pr = createPrismaAllowlistStore({ databaseUrl: "postgresql://u:p@127.0.0.1:1/none" });
  const names = (o) => Object.keys(o).filter((k) => !["kind", "close"].includes(k)).sort();
  assert.deepEqual(names(pr), names(mem));
  for (const k of names(mem)) assert.equal(typeof pr[k], typeof mem[k], k);
});

// Prisma client 要在 schema 有 AllowlistEntry model 並 prisma generate 之後才有 allowlistEntry；沒有就跳過
const { createPrisma } = require("../src/db/pool");
const probe = createPrisma("postgresql://u:p@127.0.0.1:1/none");
const hasModel = !!probe.allowlistEntry;
probe.$disconnect().catch(() => {});

test(
  "Prisma 實作的每個查詢都通過 Prisma client 的參數驗證（連到不可達的埠：只會得到連線錯誤，不會是 ValidationError）",
  { skip: hasModel ? false : "Prisma client 尚無 AllowlistEntry model（請先 prisma generate）" },
  async () => {
    const store = createPrismaAllowlistStore({ databaseUrl: "postgresql://u:p@127.0.0.1:1/none" });
    const calls = {
      list: ["0xabc"],
      upsert: [{ ownerAddress: "0xabc", kind: "url", value: "api.example.com", label: "x" }, { maxPerOwner: 3, now: new Date() }],
      remove: ["0xabc", "id"],
    };
    const memoryKeys = Object.keys(createMemoryAllowlistStore()).filter((k) => k !== "kind");
    assert.deepEqual(Object.keys(calls).sort(), memoryKeys.sort(), "這張表要涵蓋 AllowlistStore 的每個方法");
    for (const [name, args] of Object.entries(calls)) {
      await assert.rejects(store[name](...args), (e) => e.name !== "PrismaClientValidationError" && /PrismaClient/.test(e.name), `${name} 應該只因連不上資料庫而失敗`);
    }
    await store.close();
  }
);

test("Prisma client 沒有 AllowlistEntry model 時，Prisma 實作回報明確的錯誤", { skip: hasModel ? "已有 model" : false }, async () => {
  const store = createPrismaAllowlistStore({ prisma: {} });
  await assert.rejects(store.list("0xabc"), /AllowlistEntry model/);
});
