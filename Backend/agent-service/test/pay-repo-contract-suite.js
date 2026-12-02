// test/pay-repo-contract-suite.js
// 付款層 repository 的契約測試：記憶體實作與 Prisma 實作必須通過同一組。
// 重點：compare-and-set 在並行下只有一個贏家、限額與去重的原子性、金鑰銷毀後不得被寫回、BigInt／Buffer／毫秒時間的往返、證據只增。
// 每個案例都用隨機的 id／位址，不假設資料表是空的，也不清空資料表。Prisma 版需要已套用 0001 與 0002 migration 的資料庫。

"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { UniqueViolation } = require("../src/repo/payErrors");

const uid = () => crypto.randomBytes(8).toString("hex");
const addr = () => "0x" + crypto.randomBytes(20).toString("hex");
const hash32 = () => "0x" + crypto.randomBytes(32).toString("hex");
const T0 = new Date("2026-12-02T12:00:00.123Z");
const at = (ms) => new Date(T0.getTime() + ms);
const LIMITS = { now: T0, maxActivePerFamily: 3, maxActivePerOwner: 5, maxCreatedPerFamilyPerHour: 100, maxCreatedPerOwnerPerHour: 100 };

function defineRepoContract(label, makeRepo) {
  const t = (name, fn) =>
    test(`[${label}] ${name}`, async () => {
      const repo = await makeRepo();
      try {
        await fn(repo);
      } finally {
        await repo.close();
      }
    });

  const reqRec = (o = {}) => ({
    id: uid(),
    ownerAddress: addr(),
    familyId: "fam-" + uid(),
    clientId: "client-" + uid(),
    kind: "settle402",
    status: "PENDING",
    providerAddress: addr(),
    endpointUrl: "https://provider.example/api",
    endpointHost: "provider.example",
    method: "POST",
    path: "/v1/work",
    pricePerCall: 50000n,
    suggestedCap: 50000n,
    strict: true,
    requestHash: uid(),
    createdAt: T0,
    expiresAt: at(900_000),
    requestCipher: Buffer.from("cipher-" + uid()),
    ...o,
  });

  const sessRow = (o = {}) => ({
    macaroonId: hash32(),
    uuid: crypto.randomUUID(),
    ownerAddress: addr(),
    familyId: "fam-" + uid(),
    providerAddress: addr(),
    maxCap: 500000n,
    price: 50000n,
    expiresAt: at(1_200_000),
    calls: 0,
    cumulative: 0n,
    broken: null,
    blobCipher: Buffer.from("blob-" + uid()),
    now: T0,
    ...o,
  });

  t("資料金鑰：先寫入的贏，之後的 insertIfAbsent 回傳已存在的那一筆；Buffer 往返", async (repo) => {
    const owner = addr();
    assert.equal(await repo.getOwnerDataKey(owner), null);
    const w1 = crypto.randomBytes(65);
    const w2 = crypto.randomBytes(65);
    const [a, b] = await Promise.all([repo.insertOwnerDataKeyIfAbsent(owner, w1, T0), repo.insertOwnerDataKeyIfAbsent(owner, w2, T0)]);
    assert.ok(Buffer.isBuffer(a.wrapped));
    assert.ok(a.wrapped.equals(b.wrapped), "並行建立，兩邊拿到同一把");
    assert.ok(a.wrapped.equals(w1) || a.wrapped.equals(w2));
    assert.ok((await repo.getOwnerDataKey(owner.toUpperCase().replace("0X", "0x"))).wrapped.equals(a.wrapped), "位址大小寫不影響");
  });

  t("待簽請求：建立、BigInt／Buffer／毫秒時間往返；預設欄位", async (repo) => {
    const rec = reqRec();
    const r = await repo.insertPendingRequest(rec, LIMITS);
    assert.equal(r.ok, true);
    assert.equal(r.deduped, false);
    const g = await repo.getPendingRequest(rec.id);
    assert.equal(g.version, 0);
    assert.equal(g.status, "PENDING");
    assert.equal(typeof g.pricePerCall, "bigint");
    assert.equal(g.pricePerCall, 50000n);
    assert.ok(Buffer.isBuffer(g.requestCipher) && g.requestCipher.equals(rec.requestCipher));
    assert.equal(g.createdAt.getTime(), T0.getTime(), "毫秒不因時區而偏移");
    assert.equal(g.expiresAt.getTime(), at(900_000).getTime());
    assert.deepEqual([g.macaroonId, g.lockedBy, g.resultCipher, g.reason, g.completedAt], [null, null, null, null, null]);
    assert.deepEqual(g.previousMacaroonIds, []);
    assert.equal(await repo.getPendingRequest(uid()), null);
  });

  t("限額與去重：同家族進行中上限、同擁有者上限、相同 requestHash 去重、已結束的不佔名額", async (repo) => {
    const owner = addr();
    const fam = "fam-" + uid();
    const mk = (o) => reqRec({ ownerAddress: owner, familyId: fam, ...o });
    const first = mk();
    assert.equal((await repo.insertPendingRequest(first, LIMITS)).ok, true);
    // 去重：同家族同 hash → 回傳已存在的那個
    const dup = await repo.insertPendingRequest(mk({ requestHash: first.requestHash }), LIMITS);
    assert.deepEqual([dup.ok, dup.deduped, dup.request.id], [true, true, first.id]);
    // 不同家族相同 hash 不算重複
    const otherFam = await repo.insertPendingRequest(reqRec({ ownerAddress: owner, requestHash: first.requestHash }), LIMITS);
    assert.deepEqual([otherFam.ok, otherFam.deduped], [true, false]);
    assert.equal((await repo.insertPendingRequest(mk(), LIMITS)).ok, true);
    assert.equal((await repo.insertPendingRequest(mk(), LIMITS)).ok, true);
    const full = await repo.insertPendingRequest(mk(), LIMITS);
    assert.deepEqual([full.ok, full.reason], [false, "family_limit"]);
    // 擁有者上限 5：目前 4 個進行中（第一個家族 3 個 + 另一個家族 1 個）
    assert.equal((await repo.insertPendingRequest(reqRec({ ownerAddress: owner }), LIMITS)).ok, true);
    const own = await repo.insertPendingRequest(reqRec({ ownerAddress: owner }), LIMITS);
    assert.deepEqual([own.ok, own.reason], [false, "owner_limit"]);
    // 已結束的請求不佔名額
    const g = await repo.getPendingRequest(first.id);
    await repo.casPendingRequest(first.id, g.version, { status: "DONE", updatedAt: at(10) });
    assert.equal((await repo.insertPendingRequest(mk(), LIMITS)).ok, true);
    // 已逾期（但還沒被掃到）的 PENDING 也不佔名額
    const late = { ...LIMITS, now: at(901_000) };
    const lateOk = await repo.insertPendingRequest(mk(), late);
    assert.equal(lateOk.ok, true, "逾期的請求不再佔名額");
  });

  t("限額：每小時建立數（家族與擁有者）", async (repo) => {
    const owner = addr();
    const fam = "fam-" + uid();
    const lim = { ...LIMITS, maxActivePerFamily: 100, maxActivePerOwner: 100, maxCreatedPerFamilyPerHour: 2, maxCreatedPerOwnerPerHour: 3 };
    for (let i = 0; i < 2; i++) assert.equal((await repo.insertPendingRequest(reqRec({ ownerAddress: owner, familyId: fam }), lim)).ok, true);
    assert.equal((await repo.insertPendingRequest(reqRec({ ownerAddress: owner, familyId: fam }), lim)).reason, "family_rate");
    assert.equal((await repo.insertPendingRequest(reqRec({ ownerAddress: owner }), lim)).ok, true);
    assert.equal((await repo.insertPendingRequest(reqRec({ ownerAddress: owner }), lim)).reason, "owner_rate");
    // 一小時後恢復
    assert.equal((await repo.insertPendingRequest(reqRec({ ownerAddress: owner, familyId: fam }), { ...lim, now: at(3600_000 + 1) })).ok, true);
  });

  t("限額在並行下不會超賣：同時送 8 個，只有上限內的成功", async (repo) => {
    const owner = addr();
    const fam = "fam-" + uid();
    const rs = await Promise.all(Array.from({ length: 8 }, () => repo.insertPendingRequest(reqRec({ ownerAddress: owner, familyId: fam }), LIMITS)));
    assert.equal(rs.filter((r) => r.ok).length, 3);
    assert.equal(rs.filter((r) => !r.ok && r.reason === "family_limit").length, 5);
  });

  t("compare-and-set：version 相符才寫入並加一；過期的 version 回 null；並行只有一個贏家", async (repo) => {
    const rec = reqRec();
    await repo.insertPendingRequest(rec, LIMITS);
    const a = await repo.casPendingRequest(rec.id, 0, { status: "DEVICE_LOCKED", lockedBy: "dev-1", lockExpiresAt: at(300_000), updatedAt: at(5) });
    assert.deepEqual([a.version, a.status, a.lockedBy], [1, "DEVICE_LOCKED", "dev-1"]);
    assert.equal(a.lockExpiresAt.getTime(), at(300_000).getTime());
    assert.equal(await repo.casPendingRequest(rec.id, 0, { status: "REJECTED", updatedAt: at(6) }), null, "過期的 version");
    assert.equal(await repo.casPendingRequest(uid(), 0, { status: "REJECTED", updatedAt: at(6) }), null, "不存在");
    assert.equal((await repo.getPendingRequest(rec.id)).status, "DEVICE_LOCKED");
    // 並行：同一個 version 的 6 個 CAS，只有一個成功
    const rs = await Promise.all(Array.from({ length: 6 }, (_, i) => repo.casPendingRequest(rec.id, 1, { lockedBy: `dev-${i}`, updatedAt: at(10 + i) })));
    assert.equal(rs.filter(Boolean).length, 1);
    assert.equal((await repo.getPendingRequest(rec.id)).version, 2);
    // 設成 null、陣列、Json
    const b = await repo.casPendingRequest(rec.id, 2, { requestCipher: null, previousMacaroonIds: ["a", "b"], exactJson: { x: [1, { y: "z" }] }, resultMeta: { http_status: 200 }, updatedAt: at(20) });
    assert.equal(b.requestCipher, null);
    assert.deepEqual(b.previousMacaroonIds, ["a", "b"]);
    assert.deepEqual(b.exactJson, { x: [1, { y: "z" }] });
    assert.deepEqual(b.resultMeta, { http_status: 200 });
    // Json 欄位設回 null（finish() 的失敗結局、requirements 改變時清掉 exactJson 都這樣寫）：讀回 null
    const c = await repo.casPendingRequest(rec.id, b.version, { exactJson: null, resultMeta: null, updatedAt: at(21) });
    assert.equal(c.exactJson, null);
    assert.equal(c.resultMeta, null);
    const g = await repo.getPendingRequest(rec.id);
    assert.equal(g.exactJson, null);
    assert.equal(g.resultMeta, null);
  });

  t("macaroonId 唯一：同一張憑證只綁一個請求（回 UniqueViolation）；多個請求的 null 不衝突", async (repo) => {
    const a = reqRec();
    const b = reqRec();
    await repo.insertPendingRequest(a, LIMITS);
    await repo.insertPendingRequest(b, LIMITS);
    const uuid = crypto.randomUUID();
    await repo.casPendingRequest(a.id, 0, { macaroonId: uuid, macaroonIdHash: hash32(), updatedAt: at(1) });
    await assert.rejects(repo.casPendingRequest(b.id, 0, { macaroonId: uuid, updatedAt: at(2) }), (e) => e instanceof UniqueViolation && /macaroonId/.test(e.field));
    assert.equal((await repo.getPendingRequest(b.id)).macaroonId, null);
  });

  t("列表與維護查詢：依擁有者、家族、狀態、種類篩選，新的在前；逾期、結果過期、已結束的清理", async (repo) => {
    const owner = addr();
    const fam = "fam-" + uid();
    const ids = [];
    for (let i = 0; i < 4; i++) {
      const rec = reqRec({ ownerAddress: owner, familyId: fam, createdAt: at(i * 1000), expiresAt: at(900_000 + i * 1000), kind: i === 3 ? "exact" : "settle402" });
      ids.push(rec.id);
      await repo.insertPendingRequest(rec, { ...LIMITS, maxActivePerFamily: 100, maxActivePerOwner: 100, now: at(i * 1000) });
    }
    assert.deepEqual((await repo.listPendingRequests({ ownerAddress: owner })).map((r) => r.id), [...ids].reverse());
    assert.deepEqual((await repo.listPendingRequests({ ownerAddress: owner, kinds: ["exact"] })).map((r) => r.id), [ids[3]]);
    assert.equal((await repo.listPendingRequests({ ownerAddress: owner, limit: 2 })).length, 2);
    assert.equal((await repo.listPendingRequests({ ownerAddress: owner, createdSince: at(2000) })).length, 2);
    assert.equal((await repo.listPendingRequests({ familyId: "nope-" + uid() })).length, 0);
    const g = await repo.getPendingRequest(ids[0]);
    await repo.casPendingRequest(ids[0], g.version, { status: "DONE", resultCipher: Buffer.from("r"), resultExpiresAt: at(100_000), updatedAt: at(50_000) });
    assert.deepEqual((await repo.listPendingRequests({ ownerAddress: owner, statuses: ["DONE"] })).map((r) => r.id), [ids[0]]);

    // 逾期：只含指定狀態、expiresAt <= before
    const exp = (await repo.listRequestsExpiringBefore(["PENDING"], at(901_500))).filter((r) => r.ownerAddress === owner);
    assert.deepEqual(exp.map((r) => r.id).sort(), [ids[1]].sort());
    assert.equal((await repo.listRequestsExpiringBefore(["EXPIRED"], at(901_500))).filter((r) => r.ownerAddress === owner).length, 0);
    // 結果過期
    assert.equal((await repo.listRequestsWithStaleResult(at(99_000))).filter((r) => r.ownerAddress === owner).length, 0);
    assert.equal((await repo.listRequestsWithStaleResult(at(100_000))).filter((r) => r.ownerAddress === owner).length, 1);
    // 清理：已結束且 updatedAt 早於 before
    assert.equal(await repo.deleteTerminalRequests(at(10_000)) >= 0, true);
    assert.ok(await repo.getPendingRequest(ids[0]), "updatedAt 在 before 之後的還在");
    await repo.deleteTerminalRequests(at(60_000));
    assert.equal(await repo.getPendingRequest(ids[0]), null);
    assert.ok(await repo.getPendingRequest(ids[1]), "進行中的不會被清掉");
  });

  t("會話：建立、以 macaroonId 或 UUID 讀取、更新中繼資料與密文；BigInt 與時間往返", async (repo) => {
    const s = sessRow();
    assert.deepEqual(await repo.upsertSession(s), { created: true, keyDestroyed: false });
    const g = await repo.getSession(s.macaroonId.toUpperCase().replace("0X", "0x"));
    assert.equal(g.macaroonId, s.macaroonId);
    assert.equal(g.providerAddress, s.providerAddress.toLowerCase());
    assert.deepEqual([g.maxCap, g.price, g.cumulative], [500000n, 50000n, 0n]);
    assert.equal(g.expiresAt.getTime(), s.expiresAt.getTime());
    assert.ok(g.blobCipher.equals(s.blobCipher));
    assert.equal((await repo.findSession(s.uuid)).macaroonId, s.macaroonId);
    assert.equal((await repo.findSession(s.macaroonId)).uuid, s.uuid);
    assert.equal(await repo.findSession(hash32()), null);

    const blob2 = Buffer.from("blob2");
    assert.deepEqual(await repo.upsertSession({ ...s, calls: 2, cumulative: 100000n, broken: "unknown_in_flight", blobCipher: blob2, now: at(9) }), { created: false, keyDestroyed: false });
    const u = await repo.getSession(s.macaroonId);
    assert.deepEqual([u.calls, u.cumulative, u.broken], [2, 100000n, "unknown_in_flight"]);
    assert.ok(u.blobCipher.equals(blob2));
    assert.equal(u.ownerAddress, s.ownerAddress, "owner 與 family 不會被更新改掉");
    assert.equal(u.updatedAt.getTime(), at(9).getTime());

    assert.equal(await repo.updateSessionMeta(s.macaroonId, { requestId: "req-1", strict: true }), true);
    const m = await repo.getSession(s.macaroonId);
    assert.deepEqual([m.requestId, m.strict], ["req-1", true]);
    assert.equal(await repo.updateSessionMeta(hash32(), { strict: true }), false);
  });

  t("會話：停用只記第一次、金鑰銷毀後 upsert 不會把密文寫回（並行的呼叫之後才存檔也不行）", async (repo) => {
    const s = sessRow();
    await repo.upsertSession(s);
    assert.equal(await repo.deactivateSession(s.macaroonId, "family_revoked", at(1)), true);
    assert.equal(await repo.deactivateSession(s.macaroonId, "other", at(2)), false);
    const d = await repo.getSession(s.macaroonId);
    assert.deepEqual([d.deactivatedReason, d.deactivatedAt.getTime()], ["family_revoked", at(1).getTime()], "保留第一次的原因與時間");
    assert.ok(d.blobCipher, "停用不等於銷毀");

    assert.equal(await repo.destroySessionKey(s.macaroonId, at(3)), true);
    assert.equal(await repo.destroySessionKey(s.macaroonId, at(4)), false);
    const x = await repo.getSession(s.macaroonId);
    assert.equal(x.blobCipher, null);
    assert.equal(x.keyDestroyedAt.getTime(), at(3).getTime());
    // 仍在執行的呼叫之後的存檔：中繼資料更新，密文不寫回
    assert.deepEqual(await repo.upsertSession({ ...s, calls: 5, cumulative: 250000n, blobCipher: Buffer.from("resurrect"), now: at(9) }), { created: false, keyDestroyed: true });
    const y = await repo.getSession(s.macaroonId);
    assert.equal(y.blobCipher, null, "金鑰沒有被寫回");
    assert.deepEqual([y.calls, y.cumulative], [5, 250000n]);
  });

  t("會話：依家族停用、列表篩選、金鑰銷毀的候選、還握有金鑰的家族", async (repo) => {
    const owner = addr();
    const fam = "fam-" + uid();
    const other = "fam-" + uid();
    const a = sessRow({ ownerAddress: owner, familyId: fam, createdAt: T0, now: at(1), expiresAt: at(100_000) });
    const b = sessRow({ ownerAddress: owner, familyId: fam, now: at(2), expiresAt: at(900_000) });
    const c = sessRow({ ownerAddress: owner, familyId: other, now: at(3), expiresAt: at(900_000) });
    for (const s of [a, b, c]) await repo.upsertSession(s);
    assert.deepEqual((await repo.listSessions({ ownerAddress: owner, familyId: fam })).map((s) => s.macaroonId), [b.macaroonId, a.macaroonId], "新的在前");
    assert.equal((await repo.listSessions({ ownerAddress: owner, providerAddress: a.providerAddress.toUpperCase().replace("0X", "0x") })).length, 1);
    assert.ok((await repo.listFamiliesWithLiveKeys()).some((f) => f.familyId === fam && f.ownerAddress === owner));

    // 銷毀候選：過期、已停用、已壞掉
    const due = async (before) => (await repo.listSessionsDueForKeyDestroy({ expiredBefore: before })).filter((s) => s.ownerAddress === owner).map((s) => s.macaroonId);
    assert.deepEqual(await due(at(50_000)), []);
    assert.deepEqual(await due(at(100_000)), [a.macaroonId]);
    await repo.upsertSession({ ...c, broken: "unknown_in_flight", now: at(10) });
    assert.deepEqual((await due(at(50_000))).sort(), [c.macaroonId]);

    const ids = await repo.deactivateFamilySessions(fam, "family_revoked", at(20));
    assert.deepEqual(ids.sort(), [a.macaroonId, b.macaroonId].sort());
    assert.deepEqual(await repo.deactivateFamilySessions(fam, "family_revoked", at(21)), [], "已停用的不再回傳");
    assert.equal((await repo.getSession(c.macaroonId)).deactivatedAt, null, "別的家族不受影響");
    for (const id of [a.macaroonId, b.macaroonId, c.macaroonId]) await repo.destroySessionKey(id, at(30));
    assert.ok(!(await repo.listFamiliesWithLiveKeys()).some((f) => f.ownerAddress === owner));
  });

  t("憑證 UUID 唯一", async (repo) => {
    const uuid = crypto.randomUUID();
    await repo.upsertSession(sessRow({ uuid }));
    await assert.rejects(repo.upsertSession(sessRow({ uuid })), (e) => e instanceof UniqueViolation && /uuid/.test(e.field));
  });

  t("憑證 UUID 唯一（更新路徑）：替既有會話補上別張會話已使用的 uuid → UniqueViolation，原本的對應不被改指向", async (repo) => {
    const uuid = crypto.randomUUID();
    const a = sessRow({ uuid });
    const b = sessRow({ uuid: null });
    await repo.upsertSession(a);
    await repo.upsertSession(b);
    await assert.rejects(repo.upsertSession({ ...b, uuid, now: at(5) }), (e) => e instanceof UniqueViolation && /uuid/.test(e.field));
    assert.equal((await repo.findSession(uuid)).macaroonId, a.macaroonId, "uuid 仍指向原本那張");
    assert.equal((await repo.getSession(b.macaroonId)).uuid, null);
  });

  t("目前憑證索引：set 回傳先前的、clear 只在 id 相符時清、依 id 清除、列出", async (repo) => {
    const fam = "fam-" + uid();
    const p1 = addr();
    const p2 = addr();
    const [m1, m2, m3] = [hash32(), hash32(), hash32()];
    assert.equal(await repo.getCurrent(fam, p1), null);
    assert.equal(await repo.setCurrent(fam, p1, m1, at(1)), null);
    assert.equal(await repo.getCurrent(fam, p1.toUpperCase().replace("0X", "0x")), m1);
    assert.equal(await repo.setCurrent(fam, p1, m2, at(2)), m1, "回傳被取代的");
    await repo.setCurrent(fam, p2, m3, at(3));
    assert.deepEqual((await repo.listCurrent(fam)).map((c) => c.macaroonId).sort(), [m2, m3].sort());
    await repo.clearCurrent(fam, p1, m1); // 不是目前的那張：不動
    assert.equal(await repo.getCurrent(fam, p1), m2);
    await repo.clearCurrent(fam, p1, m2);
    assert.equal(await repo.getCurrent(fam, p1), null);
    await repo.clearCurrentById(m3);
    assert.deepEqual(await repo.listCurrent(fam), []);
    assert.deepEqual(await repo.listCurrent("fam-" + uid()), []);
  });

  t("進行中紀錄：標記、讀取、清除、列出；同一張再標記覆蓋", async (repo) => {
    const id = hash32();
    assert.equal(await repo.getInFlight(id), null);
    await repo.markInFlight(id, 3, at(5));
    await repo.markInFlight(id, "4", at(6));
    const f = await repo.getInFlight(id);
    assert.deepEqual([f.seq, f.at.getTime()], ["4", at(6).getTime()]);
    assert.ok((await repo.listInFlight()).some((x) => x.macaroonId === id && x.seq === "4"));
    await repo.clearInFlight(id);
    assert.equal(await repo.getInFlight(id), null);
    assert.ok(!(await repo.listInFlight()).some((x) => x.macaroonId === id));
  });

  t("證據：只增、依寫入順序、內容原樣（含巢狀 JSON）、不同憑證互不混", async (repo) => {
    const a = hash32();
    const b = hash32();
    await repo.appendEvidence(a, { kind: "voucher", seq: "1", at: 1000, voucher: { v: { cumulativeAmount: "50000" }, signature: "0xabc" } }, at(1));
    await repo.appendEvidence(b, { kind: "event", event: "retired", reason: "x" }, at(2));
    await repo.appendEvidence(a, { kind: "receipt", seq: "1", receipt: { receipt: { seq: "1" }, signature: "0xdef" } }, at(3));
    await repo.appendEvidence(a.toUpperCase().replace("0X", "0x"), { kind: "event", event: "unknown_in_flight", reason: "r", seq: "2" }, at(4));
    const ev = await repo.getEvidence(a);
    assert.deepEqual(ev.map((e) => e.kind), ["voucher", "receipt", "event"]);
    assert.deepEqual(ev[0].voucher, { v: { cumulativeAmount: "50000" }, signature: "0xabc" });
    assert.equal(ev[0].at, 1000);
    assert.equal((await repo.getEvidence(b)).length, 1);
    assert.deepEqual(await repo.getEvidence(hash32()), []);
  });
}

module.exports = { defineRepoContract };
