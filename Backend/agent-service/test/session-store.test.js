// test/session-store.test.js
// SDK 會話 store 介面的資料庫版本（src/payments/sessionStore.js）：記憶體 repo 一定執行，Prisma repo 需要 AGENT_TEST_DATABASE_URL。
//   - 會話物件（含會話私鑰、BigInt）加密往返；密文裡沒有明文
//   - 家族綁定：別的家族讀不到、寫不進；沒有綁定的 store 不能建立會話
//   - 刪除會話＝銷毀金鑰、證據保留；銷毀後 putSession 不會把金鑰寫回
//   - 外部停用（撤銷、嚴格模式用完）以資料列為準，不會被仍在執行的呼叫的 putSession 洗掉
//   - 進行中紀錄、證據（含以憑證 UUID 查）、目前憑證索引

"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { ethers } = require("ethers");
const { createKeyRing } = require("../src/crypto/envelope");
const { createMemoryPayRepo } = require("../src/repo/payMemory");
const { createMemoryLocks } = require("../src/payments/locks");
const { createSessionStore } = require("../src/payments/sessionStore");
const { foldEvidence } = require("../../sdk/agent/store");

const addr = () => ethers.Wallet.createRandom().address;
const hash32 = () => "0x" + crypto.randomBytes(32).toString("hex");

function fabricate(o = {}) {
  const sessionWallet = o.sessionWallet || ethers.Wallet.createRandom();
  const macaroonId = o.macaroonId || hash32();
  return {
    provider: { address: o.provider || addr(), endpointUrl: "https://p.example/api", pubKey: null, stakeAmount: 5000000n, isActive: true },
    payment: { x402Version: 2, accepted: { scheme: "settle402-batch", amount: "50000" }, payload: { authorization: { maxCap: "500000" } } },
    macaroonId,
    uuid: o.uuid || crypto.randomUUID(),
    maxCap: 500000n,
    expiresAt: Math.floor(Date.now() / 1000) + 600,
    price: 50000n,
    sessionWallet,
    grant: { grant: { macaroonId, sessionKey: sessionWallet.address, expiresAt: "1" }, signature: "0xabc" },
    seq: 0n,
    cumulative: 0n,
    receipts: [],
    broken: null,
    adopted: true,
    ...o.extra,
  };
}

function defineStoreTests(label, makeBackend) {
  const t = (name, fn) =>
    test(`[${label}] ${name}`, async () => {
      const be = await makeBackend();
      try {
        const keyring = createKeyRing({ masterKey: crypto.randomBytes(32), payRepo: be.payRepo });
        const locks = createMemoryLocks();
        const owner = addr().toLowerCase();
        const family = "fam-" + crypto.randomBytes(6).toString("hex");
        const mk = (ctx = { ownerAddress: owner, familyId: family }) => createSessionStore({ payRepo: be.payRepo, keyring, locks, ctx });
        await fn({ ...be, keyring, locks, owner, family, mk, store: mk() });
      } finally {
        await be.close();
      }
    });

  t("會話物件加密往返：BigInt、Wallet、票根都還原；資料列只有中繼資料明文，密文裡沒有私鑰與欄位名稱", async ({ store, payRepo, owner, family }) => {
    const s = fabricate({ extra: { seq: 3n, cumulative: 150000n, receipts: [{ receipt: { seq: "3" }, signature: "0x1" }] } });
    await store.putSession(s);
    const row = await payRepo.getSession(s.macaroonId);
    assert.deepEqual([row.ownerAddress, row.familyId, row.calls, row.cumulative, row.maxCap], [owner, family, 3, 150000n, 500000n]);
    assert.ok(!row.blobCipher.includes("sessionKey") && !row.blobCipher.includes(Buffer.from(s.sessionWallet.privateKey.slice(2), "hex")));

    const back = await store.getSession(s.macaroonId.toUpperCase().replace("0X", "0x"));
    assert.equal(typeof back.maxCap, "bigint");
    assert.deepEqual([back.maxCap, back.price, back.seq, back.cumulative], [500000n, 50000n, 3n, 150000n]);
    assert.equal(back.provider.stakeAmount, 5000000n);
    assert.equal(back.sessionWallet.privateKey, s.sessionWallet.privateKey);
    assert.equal(back.sessionWallet.address, s.sessionWallet.address);
    assert.equal(typeof back.sessionWallet.signTypedData, "function");
    assert.deepEqual(back.receipts, s.receipts);
    assert.equal((await store.findSession(s.uuid)).macaroonId, s.macaroonId, "以憑證 UUID 找");
    // 回傳的是複本：改它不影響保存的內容，直到 putSession
    back.seq = 99n;
    assert.equal((await store.getSession(s.macaroonId)).seq, 3n);
    back.seq = 4n;
    await store.putSession(back);
    assert.equal((await store.getSession(s.macaroonId)).seq, 4n);
    assert.equal((await payRepo.getSession(s.macaroonId)).calls, 4);
  });

  t("家族綁定：別的家族讀不到、找不到、寫不進；同一個擁有者的另一個家族也一樣；沒有綁定的 store 不能建立會話", async ({ store, mk, owner, payRepo }) => {
    const s = fabricate();
    await store.putSession(s);
    await store.setCurrent(store.ctx.familyId, s.provider.address, s.macaroonId);

    const sibling = mk({ ownerAddress: owner, familyId: "fam-other" }); // 同一個擁有者，另一個家族
    const stranger = mk({ ownerAddress: addr().toLowerCase(), familyId: store.ctx.familyId });
    for (const other of [sibling, stranger]) {
      assert.equal(await other.getSession(s.macaroonId), null);
      assert.equal(await other.findSession(s.uuid), null);
      assert.equal(await other.getCurrent(store.ctx.familyId, s.provider.address), null);
      assert.deepEqual(await other.listSessions({ clientId: store.ctx.familyId }), []);
      await assert.rejects(other.putSession(s), /另一個授權家族/);
      assert.equal(await other.deleteSession(s.macaroonId), false);
    }
    await assert.rejects(sibling.setCurrent(store.ctx.familyId, s.provider.address, s.macaroonId), /槽位）不同/);
    assert.ok(await store.getSession(s.macaroonId), "原本的家族不受影響");
    assert.equal((await payRepo.getSession(s.macaroonId)).blobCipher !== null, true);

    const unbound = mk(null);
    await assert.rejects(unbound.putSession(fabricate()), /沒有綁定/);
    assert.ok(await unbound.getSession(s.macaroonId), "沒有綁定的 store（維運用）可以讀");
    await unbound.putSession({ ...(await unbound.getSession(s.macaroonId)), seq: 1n }); // 更新既有的可以
    assert.equal((await store.getSession(s.macaroonId)).seq, 1n);
  });

  t("密文綁定記錄：把一張會話的密文搬到另一張，解不開", async ({ store, payRepo, keyring, owner }) => {
    const a = fabricate();
    const b = fabricate();
    await store.putSession(a);
    await store.putSession(b);
    const rowA = await payRepo.getSession(a.macaroonId);
    // 直接用金鑰環以另一張的 id 解 A 的密文
    await assert.rejects(keyring.open(owner, "session", b.macaroonId, rowA.blobCipher), (e) => e.code === "decrypt_failed");
  });

  t("deleteSession：金鑰銷毀、目前索引與進行中紀錄清掉、證據保留；之後的 putSession 不會把金鑰寫回", async ({ store, payRepo }) => {
    const s = fabricate();
    await store.putSession(s);
    await store.appendEvidence(s.macaroonId, { kind: "voucher", seq: "1", voucher: { signature: "0x1" } });
    await store.setCurrent(store.ctx.familyId, s.provider.address, s.macaroonId);
    await store.markInFlight(s.macaroonId, 1);

    assert.equal(await store.deleteSession(s.macaroonId), true);
    assert.equal(await store.getSession(s.macaroonId), null);
    assert.equal(await store.getCurrent(store.ctx.familyId, s.provider.address), null);
    assert.equal(await store.getInFlight(s.macaroonId), null);
    const row = await payRepo.getSession(s.macaroonId);
    assert.equal(row.blobCipher, null);
    assert.ok(row.keyDestroyedAt && row.deactivatedAt);
    assert.equal((await store.getEvidence(s.macaroonId)).length, 1, "證據保留");
    assert.equal(await store.deleteSession(s.macaroonId), true, "重複刪除沒有副作用");

    // 仍在執行的呼叫之後才存檔：中繼資料更新，金鑰沒有復活
    await store.putSession({ ...s, seq: 2n, cumulative: 100000n });
    assert.equal(await store.getSession(s.macaroonId), null);
    const after = await payRepo.getSession(s.macaroonId);
    assert.equal(after.blobCipher, null);
    assert.equal(after.calls, 2);
  });

  t("外部停用以資料列為準：getSession 帶出停用原因；仍在執行的呼叫存檔（broken: null）洗不掉它", async ({ store, payRepo }) => {
    const s = fabricate();
    await store.putSession(s);
    assert.equal((await store.getSession(s.macaroonId)).broken, null);
    await payRepo.deactivateSession(s.macaroonId, "family_revoked", new Date());
    const g = await store.getSession(s.macaroonId);
    assert.equal(g.broken, "family_revoked", "SDK 的 _usable() 看 broken：停用的會話不會被使用");
    await store.putSession({ ...s, broken: null, seq: 1n }); // 正在執行的呼叫存檔
    assert.equal((await store.getSession(s.macaroonId)).broken, "family_revoked");
    assert.equal((await payRepo.getSession(s.macaroonId)).deactivatedReason, "family_revoked");
  });

  t("目前憑證索引：set 回傳先前的 id；listSessions 只列這個家族目前使用的；clear 只在 id 相符時清", async ({ store }) => {
    const p = addr();
    const a = fabricate({ provider: p });
    const b = fabricate({ provider: p });
    await store.putSession(a);
    await store.putSession(b);
    const fam = store.ctx.familyId;
    assert.equal(await store.setCurrent(fam, p, a.macaroonId), null);
    assert.equal((await store.getCurrent(fam, p)).macaroonId, a.macaroonId);
    assert.equal(await store.setCurrent(fam, p, b.macaroonId), a.macaroonId);
    assert.deepEqual((await store.listSessions({ clientId: fam })).map((x) => x.macaroonId), [b.macaroonId]);
    assert.deepEqual((await store.listSessions()).map((x) => x.macaroonId), [b.macaroonId]);
    await store.clearCurrent(fam, p, a.macaroonId);
    assert.equal((await store.getCurrent(fam, p)).macaroonId, b.macaroonId);
    await store.clearCurrent(fam, p);
    assert.equal(await store.getCurrent(fam, p), null);
  });

  t("進行中紀錄與證據：標記／清除／列出（綁定的 store 只列自己的）；證據只增、可用憑證 UUID 查、摺成一份", async ({ store, mk, owner }) => {
    const s = fabricate();
    const other = fabricate();
    await store.putSession(s);
    const sibling = mk({ ownerAddress: owner, familyId: "fam-other" });
    await sibling.putSession(other);
    await store.markInFlight(s.macaroonId, 5);
    await sibling.markInFlight(other.macaroonId, 9);
    const fl = await store.getInFlight(s.macaroonId);
    assert.equal(fl.seq, "5");
    assert.ok(typeof fl.at === "number" && fl.at > 0);
    assert.deepEqual((await store.listInFlight()).map((x) => x.macaroonId), [s.macaroonId], "綁定的 store 只列自己家族的");
    assert.equal((await mk(null).listInFlight()).filter((x) => [s.macaroonId, other.macaroonId].includes(x.macaroonId)).length, 2, "沒有綁定的 store（恢復用）列全部");
    await store.clearInFlight(s.macaroonId);
    assert.equal(await store.getInFlight(s.macaroonId), null);

    await store.appendEvidence(s.macaroonId, { kind: "session", meta: { macaroonId: s.macaroonId, clientId: store.ctx.familyId, sessionKey: s.sessionWallet.address }, grant: s.grant });
    await store.appendEvidence(s.macaroonId, { kind: "voucher", seq: "1", method: "POST", path: "/x", voucher: { v: 1 } });
    await store.appendEvidence(s.macaroonId, { kind: "receipt", seq: "1", receipt: { receipt: { seq: "1" } } });
    await store.appendEvidence(s.macaroonId, { kind: "event", event: "unknown_in_flight", reason: "r", seq: "2" });
    const byUuid = await store.getEvidence(s.uuid);
    assert.equal(byUuid.length, 4);
    const f = foldEvidence(byUuid);
    assert.deepEqual([f.vouchers.length, f.receipts.length, f.events.length], [1, 1, 1]);
    assert.equal(f.meta.clientId, store.ctx.familyId);
    assert.ok(byUuid.every((e) => typeof e.at === "number"));
    // 證據不含私鑰
    assert.ok(!JSON.stringify(byUuid).includes(s.sessionWallet.privateKey));
  });
}

defineStoreTests("memory", async () => ({ payRepo: createMemoryPayRepo(), close: async () => {} }));

const dbUrl = process.env.AGENT_TEST_DATABASE_URL;
if (dbUrl) {
  const { createPrismaPayRepo } = require("../src/repo/payPrisma");
  defineStoreTests("prisma", async () => {
    const payRepo = createPrismaPayRepo({ databaseUrl: dbUrl });
    return { payRepo, close: () => payRepo.close() };
  });
} else {
  test("[prisma] 會話 store 測試需要 AGENT_TEST_DATABASE_URL（未設定，跳過）", { skip: "AGENT_TEST_DATABASE_URL 未設定" }, () => {});
}

test("嚴格請求的 store：建立時就帶 requestId 與 strict；索引用獨立槽位，不碰家族的目前憑證；家族 store 看不到槽位", async () => {
  const { slotClientId } = require("../src/payments/sessionStore");
  const payRepo = createMemoryPayRepo();
  const keyring = createKeyRing({ masterKey: crypto.randomBytes(32), payRepo });
  const locks = createMemoryLocks();
  const owner = addr().toLowerCase();
  const family = "fam-x";
  const familyStore = createSessionStore({ payRepo, keyring, locks, ctx: { ownerAddress: owner, familyId: family } });
  const strictStore = createSessionStore({ payRepo, keyring, locks, ctx: { ownerAddress: owner, familyId: family, requestId: "req1", strict: true } });
  const slot = slotClientId(family, "req1");
  assert.equal(strictStore.clientId, slot);
  assert.equal(familyStore.clientId, family);

  const p = addr();
  const multi = fabricate({ provider: p });
  await familyStore.putSession(multi);
  await familyStore.setCurrent(family, p, multi.macaroonId);
  const s = fabricate({ provider: p });
  await strictStore.putSession(s);
  const row = await payRepo.getSession(s.macaroonId);
  assert.deepEqual([row.strict, row.requestId, row.familyId], [true, "req1", family]);
  assert.equal(await strictStore.setCurrent(slot, p, s.macaroonId), null, "槽位是空的：沒有退役任何前一張");
  await assert.rejects(strictStore.setCurrent(family, p, s.macaroonId), /不同/);
  assert.equal((await familyStore.getCurrent(family, p)).macaroonId, multi.macaroonId, "家族的目前憑證沒被動到");
  assert.equal(await familyStore.getCurrent(slot, p), null, "家族 store 看不到槽位");
  assert.equal((await strictStore.getCurrent(slot, p)).macaroonId, s.macaroonId);
  assert.equal(await strictStore.getCurrent(family, p), null);
  assert.deepEqual((await payRepo.listCurrent(family)).map((c) => c.macaroonId), [multi.macaroonId]);
});

test("非嚴格請求的 store 也用請求專屬的槽位（strict 旗標為 false），不碰家族的目前憑證", async () => {
  const { slotClientId } = require("../src/payments/sessionStore");
  const payRepo = createMemoryPayRepo();
  const keyring = createKeyRing({ masterKey: crypto.randomBytes(32), payRepo });
  const locks = createMemoryLocks();
  const owner = addr().toLowerCase();
  const family = "fam-y";
  const reqStore = createSessionStore({ payRepo, keyring, locks, ctx: { ownerAddress: owner, familyId: family, requestId: "req2", strict: false } });
  const slot = slotClientId(family, "req2");
  assert.equal(reqStore.clientId, slot);
  const p = addr();
  const s = fabricate({ provider: p });
  await reqStore.putSession(s);
  const row = await payRepo.getSession(s.macaroonId);
  assert.deepEqual([row.strict, row.requestId, row.familyId], [false, "req2", family]);
  await reqStore.setCurrent(slot, p, s.macaroonId);
  assert.deepEqual(await payRepo.listCurrent(family), [], "家族的索引是空的");
  assert.equal((await reqStore.getCurrent(slot, p)).macaroonId, s.macaroonId);
});
