// test/pay-repo-contract-suite.js
// 付款層 repository 的契約測試：記憶體實作與 Prisma 實作必須通過同一組。
// 重點：compare-and-set 在並行下只有一個贏家、限額與去重的原子性、金鑰銷毀後不得被寫回、BigInt／Buffer／毫秒時間的往返、證據只增。
// 每個案例都用隨機的 id／位址，不假設資料表是空的，也不清空資料表。Prisma 版需要已套用全部 migration（含 0005_mandates）的資料庫。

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

  t("列表的分頁游標與憑證篩選：before（createdAt、id 由新到舊）不重不漏，macaroonId 找得到目前與先前綁定的請求（UUID 或雜湊），別的擁有者的不會出現", async (repo) => {
    const owner = addr();
    const fam = "fam-" + uid();
    const rows = [];
    // 5 筆：其中三筆建立時間相同（用 id 當第二排序鍵），確認游標不會在同時間的列上漏掉或重複
    for (const ms of [0, 1000, 1000, 1000, 2000]) {
      const rec = reqRec({ ownerAddress: owner, familyId: fam, createdAt: at(ms), expiresAt: at(900_000 + ms) });
      rows.push(rec);
      await repo.insertPendingRequest(rec, { ...LIMITS, maxActivePerFamily: 100, maxActivePerOwner: 100, now: at(ms) });
    }
    const all = (await repo.listPendingRequests({ ownerAddress: owner })).map((r) => r.id);
    assert.equal(all.length, 5);
    const seen = [];
    let before;
    for (;;) {
      const page = await repo.listPendingRequests({ ownerAddress: owner, limit: 2, before });
      if (!page.length) break;
      seen.push(...page.map((r) => r.id));
      const last = page[page.length - 1];
      before = { createdAt: last.createdAt, id: last.id };
    }
    assert.deepEqual(seen, all, "分頁串起來等於完整列表，不重不漏");

    const other = reqRec({ createdAt: at(500) });
    await repo.insertPendingRequest(other, { ...LIMITS, now: at(500) });
    const uuid = crypto.randomUUID();
    const old = crypto.randomUUID();
    const h = hash32();
    const target = rows[2];
    const g = await repo.getPendingRequest(target.id);
    await repo.casPendingRequest(target.id, g.version, { macaroonId: uuid, macaroonIdHash: h, previousMacaroonIds: [old], updatedAt: at(9) });
    for (const key of [uuid, h, old, uuid.toUpperCase()]) {
      assert.deepEqual((await repo.listPendingRequests({ ownerAddress: owner, macaroonId: key })).map((r) => r.id), [target.id], key);
    }
    assert.deepEqual(await repo.listPendingRequests({ ownerAddress: owner, macaroonId: crypto.randomUUID() }), []);
    assert.deepEqual(await repo.listPendingRequests({ ownerAddress: addr(), macaroonId: uuid }), [], "別的擁有者查不到");
    assert.equal((await repo.listPendingRequests({ ownerAddress: owner, macaroonId: uuid, before: { createdAt: at(1000), id: target.id } })).length, 0, "游標與憑證篩選可以並用");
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

  t("會話：依請求 id 批次查詢（只含該擁有者、不受 listSessions 筆數上限影響、新的在前）", async (repo) => {
    const owner = addr();
    const fam = "fam-" + uid();
    const r1 = uid();
    const r2 = uid();
    const r3 = uid();
    const a = sessRow({ ownerAddress: owner, familyId: fam, requestId: r1, createdAt: T0, now: at(1) });
    const b = sessRow({ ownerAddress: owner, familyId: fam, requestId: r2, now: at(2) });
    const noReq = sessRow({ ownerAddress: owner, familyId: fam, now: at(3) });
    const foreign = sessRow({ ownerAddress: addr(), familyId: "fam-" + uid(), requestId: r1, now: at(4) });
    for (const s of [a, b, noReq, foreign]) await repo.upsertSession(s);
    // 之後再塞滿比較新的會話：listSessions 的預設上限 200 看不到 a、b，批次查詢仍要找得到
    for (let i = 0; i < 205; i++) await repo.upsertSession(sessRow({ ownerAddress: owner, familyId: fam, createdAt: at(1000 + i), now: at(1000 + i) }));
    assert.ok(!(await repo.listSessions({ ownerAddress: owner })).some((s) => s.macaroonId === a.macaroonId), "a 已被擠出最新 200 張");

    const rows = await repo.listSessionsByRequestIds({ ownerAddress: owner, requestIds: [r1, r2, r3] });
    assert.deepEqual(rows.map((s) => s.macaroonId), [b.macaroonId, a.macaroonId], "只含這個擁有者、有對應請求的憑證，新的在前（別人的同 id 不算）");
    assert.equal(rows[1].requestId, r1);
    assert.deepEqual(await repo.listSessionsByRequestIds({ ownerAddress: owner, requestIds: [] }), []);
    assert.deepEqual(await repo.listSessionsByRequestIds({ ownerAddress: owner, requestIds: [r3] }), []);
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
  // ── 支出委託（migration 0005_mandates）──

  const keyRec = (o = {}) => ({
    mandateHash: hash32(),
    ownerAddress: addr(),
    delegateAddress: addr(),
    mandate: { owner: "0xOwner", delegate: "0xDelegate", maxPerLock: "1000000", totalCap: "5000000", validAfter: 0, expiresAt: 2_000_000_000, registerBy: 1_900_000_000, salt: hash32() },
    delegateSignature: "0x" + "ab".repeat(65),
    registerBy: at(3600_000),
    expiresAt: at(86_400_000),
    keyCipher: Buffer.from("key-" + uid()),
    createdAt: T0,
    ...o,
  });

  t("委派金鑰：建立（PREPARED）、Json／Buffer／時間往返、重複的 mandateHash 或 delegateAddress 是 UniqueViolation", async (repo) => {
    const rec = keyRec();
    const r = await repo.insertDelegateKey(rec, { now: T0, maxPrepared: 3 });
    assert.equal(r.ok, true);
    const g = await repo.getDelegateKey(rec.mandateHash);
    assert.deepEqual([g.status, g.retiredReason, g.activatedAt, g.retiredAt], ["PREPARED", null, null, null]);
    assert.deepEqual(g.mandate, rec.mandate);
    assert.ok(Buffer.isBuffer(g.keyCipher) && g.keyCipher.equals(rec.keyCipher));
    assert.equal(g.registerBy.getTime(), at(3600_000).getTime());
    assert.equal(g.createdAt.getTime(), T0.getTime());
    assert.equal(await repo.getDelegateKey(hash32()), null);
    await assert.rejects(repo.insertDelegateKey({ ...keyRec({ ownerAddress: rec.ownerAddress }), mandateHash: rec.mandateHash }, { now: T0, maxPrepared: 3 }), UniqueViolation);
    await assert.rejects(repo.insertDelegateKey(keyRec({ delegateAddress: rec.delegateAddress }), { now: T0, maxPrepared: 3 }), UniqueViolation);
  });

  t("委派金鑰：每個擁有者最多 maxPrepared 份「尚未登記且還沒過 registerBy」的 PREPARED；啟用、退役、過了 registerBy 的不佔名額；並行也不超過", async (repo) => {
    const owner = addr();
    const mk = (o) => keyRec({ ownerAddress: owner, ...o });
    const a = mk();
    const b = mk();
    const c = mk();
    for (const k of [a, b, c]) assert.equal((await repo.insertDelegateKey(k, { now: T0, maxPrepared: 3 })).ok, true);
    const over = await repo.insertDelegateKey(mk(), { now: T0, maxPrepared: 3 });
    assert.deepEqual([over.ok, over.reason], [false, "too_many_prepared"]);
    assert.equal(await repo.activateDelegateKey(a.mandateHash, at(1)), true, "PREPARED → ACTIVE");
    assert.equal(await repo.activateDelegateKey(a.mandateHash, at(2)), false, "只轉換一次");
    assert.equal((await repo.insertDelegateKey(mk(), { now: T0, maxPrepared: 3 })).ok, true, "已啟用的不佔 PREPARED 名額");
    // 過了 registerBy 的 PREPARED 不佔名額
    assert.equal((await repo.insertDelegateKey(mk(), { now: at(3600_001), maxPrepared: 3 })).ok, true);
    // 並行：同一個擁有者同時 prepare，PREPARED 總數不超過上限
    const owner2 = addr();
    const rs = await Promise.all(Array.from({ length: 6 }, () => repo.insertDelegateKey(keyRec({ ownerAddress: owner2 }), { now: T0, maxPrepared: 3 })));
    assert.equal(rs.filter((x) => x.ok).length, 3);
    assert.equal((await repo.listDelegateKeys({ ownerAddress: owner2, statuses: ["PREPARED"] })).length, 3);
  });

  t("委派金鑰：退役同一個更新清掉密文、保留第一次的原因、冪等；列表新的在前、可依擁有者與狀態過濾", async (repo) => {
    const owner = addr();
    const k1 = keyRec({ ownerAddress: owner, createdAt: at(1) });
    const k2 = keyRec({ ownerAddress: owner, createdAt: at(2) });
    await repo.insertDelegateKey(k1, { now: T0, maxPrepared: 9 });
    await repo.insertDelegateKey(k2, { now: T0, maxPrepared: 9 });
    await repo.activateDelegateKey(k1.mandateHash, at(3));
    assert.deepEqual((await repo.listDelegateKeys({ ownerAddress: owner })).map((r) => r.mandateHash), [k2.mandateHash, k1.mandateHash], "新的在前");
    assert.deepEqual((await repo.listDelegateKeys({ ownerAddress: owner, statuses: ["ACTIVE"] })).map((r) => r.mandateHash), [k1.mandateHash]);
    assert.equal(await repo.retireDelegateKey(k1.mandateHash, "revoked", at(4)), true);
    const g = await repo.getDelegateKey(k1.mandateHash);
    assert.deepEqual([g.status, g.retiredReason, g.keyCipher, g.retiredAt.getTime()], ["RETIRED", "revoked", null, at(4).getTime()]);
    assert.equal(await repo.retireDelegateKey(k1.mandateHash, "expired", at(5)), false, "已退役的不動");
    assert.equal((await repo.getDelegateKey(k1.mandateHash)).retiredReason, "revoked", "保留第一次的原因");
    assert.equal(await repo.activateDelegateKey(k1.mandateHash, at(6)), false, "退役後不能再啟用");
    assert.equal(await repo.retireDelegateKey(hash32(), "x", at(7)), false);
    // PREPARED 也能直接退役（丟棄草稿）
    assert.equal(await repo.retireDelegateKey(k2.mandateHash, "owner_retired", at(8)), true);
    assert.equal((await repo.getDelegateKey(k2.mandateHash)).keyCipher, null);
  });

  t("客戶端的自主旗標：預設 false、設定、覆蓋、清除；只列這個擁有者開啟的", async (repo) => {
    const owner = addr();
    const c1 = "client-" + uid();
    const c2 = "client-" + uid();
    assert.equal(await repo.getClientAutonomous(owner, c1), false);
    await repo.setClientAutonomous(owner, c1, true, T0);
    await repo.setClientAutonomous(owner, c2, false, T0);
    assert.equal(await repo.getClientAutonomous(owner, c1), true);
    assert.equal(await repo.getClientAutonomous(owner.toUpperCase().replace("0X", "0x"), c1), true, "位址大小寫不影響");
    assert.equal(await repo.getClientAutonomous(addr(), c1), false, "別的擁有者不受影響");
    assert.deepEqual(await repo.listAutonomousClients(owner), [c1]);
    await repo.setClientAutonomous(owner, c1, false, at(1));
    assert.deepEqual(await repo.listAutonomousClients(owner), []);
    await repo.setClientAutonomous(owner, c1, true, at(2));
    await repo.clearClientAutonomous(owner, c1);
    assert.equal(await repo.getClientAutonomous(owner, c1), false);
  });

  t("每日呼叫計數：小於上限才加一（原子）、各日各委託分開；並行不超過上限", async (repo) => {
    const h = hash32();
    assert.equal(await repo.getMandateCalls(h, "2026-12-03"), 0);
    assert.deepEqual(await repo.bumpMandateCalls(h, "2026-12-03", 2), { ok: true, calls: 1 });
    assert.deepEqual(await repo.bumpMandateCalls(h, "2026-12-03", 2), { ok: true, calls: 2 });
    assert.deepEqual(await repo.bumpMandateCalls(h, "2026-12-03", 2), { ok: false, calls: 2 }, "已達上限：不增加");
    assert.equal(await repo.getMandateCalls(h, "2026-12-03"), 2);
    assert.deepEqual(await repo.bumpMandateCalls(h, "2026-12-04", 2), { ok: true, calls: 1 }, "隔天重新計");
    assert.equal(await repo.getMandateCalls(hash32(), "2026-12-03"), 0, "別的委託不受影響");
    const h2 = hash32();
    const rs = await Promise.all(Array.from({ length: 10 }, () => repo.bumpMandateCalls(h2, "2026-12-03", 4)));
    assert.equal(rs.filter((r) => r.ok).length, 4, "並行也不超過上限");
    assert.equal(await repo.getMandateCalls(h2, "2026-12-03"), 4);
  });

  t("每日呼叫計數退還：只在計數大於 0 時減一（不成負數、不掩蓋差異）、各日各委託分開；退還後名額可再被用；並行的加減不越過上限", async (repo) => {
    const h = hash32();
    assert.deepEqual(await repo.releaseMandateCalls(h, "2026-12-03"), { ok: false, calls: 0 }, "沒有計數可退：不建立列、不變負");
    assert.equal(await repo.getMandateCalls(h, "2026-12-03"), 0);
    await repo.bumpMandateCalls(h, "2026-12-03", 2);
    await repo.bumpMandateCalls(h, "2026-12-03", 2);
    assert.deepEqual(await repo.bumpMandateCalls(h, "2026-12-03", 2), { ok: false, calls: 2 });
    assert.deepEqual(await repo.releaseMandateCalls(h, "2026-12-04"), { ok: false, calls: 0 }, "別的日子沒有計數");
    assert.deepEqual(await repo.releaseMandateCalls(h, "2026-12-03"), { ok: true, calls: 1 });
    assert.deepEqual(await repo.bumpMandateCalls(h, "2026-12-03", 2), { ok: true, calls: 2 }, "退還的名額可再用");
    assert.deepEqual(await repo.releaseMandateCalls(h, "2026-12-03"), { ok: true, calls: 1 });
    assert.deepEqual(await repo.releaseMandateCalls(h, "2026-12-03"), { ok: true, calls: 0 });
    assert.deepEqual(await repo.releaseMandateCalls(h, "2026-12-03"), { ok: false, calls: 0 }, "已是 0：不再減");
    assert.equal(await repo.getMandateCalls(h, "2026-12-03"), 0);
    assert.equal(await repo.getMandateCalls(hash32(), "2026-12-03"), 0);
    // 並行：先加滿 4，再同時加 6 次與退 2 次：結果一定在 [2, 4]，而且 ok 的加次數 − ok 的退次數 + 4 = 最終計數
    const h2 = hash32();
    for (let i = 0; i < 4; i++) await repo.bumpMandateCalls(h2, "2026-12-03", 4);
    const ops = [...Array.from({ length: 6 }, () => repo.bumpMandateCalls(h2, "2026-12-03", 4).then((r) => ["b", r])), ...Array.from({ length: 2 }, () => repo.releaseMandateCalls(h2, "2026-12-03").then((r) => ["r", r]))];
    const res = await Promise.all(ops);
    const net = res.filter(([k, r]) => k === "b" && r.ok).length - res.filter(([k, r]) => k === "r" && r.ok).length;
    const final = await repo.getMandateCalls(h2, "2026-12-03");
    assert.equal(final, 4 + net);
    assert.ok(final >= 2 && final <= 4, `並行後的計數 ${final}`);
  });

  t("委託會話：建立時寫入 delegated／signerAddress／mandateHash（更新既有列時忽略）；deactivateMandateSessions 只動這份委託的、只回傳新停用的", async (repo) => {
    const mh = hash32();
    const del = addr();
    const a = sessRow({ delegated: true, signerAddress: del.toUpperCase().replace("0X", "0x"), mandateHash: mh });
    const b = sessRow({ delegated: true, signerAddress: del, mandateHash: mh });
    const other = sessRow({ delegated: true, signerAddress: addr(), mandateHash: hash32() });
    const plain = sessRow();
    for (const r of [a, b, other, plain]) await repo.upsertSession(r);
    const ga = await repo.getSession(a.macaroonId);
    assert.deepEqual([ga.delegated, ga.signerAddress, ga.mandateHash], [true, del, mh]);
    const gp = await repo.getSession(plain.macaroonId);
    assert.deepEqual([gp.delegated, gp.signerAddress, gp.mandateHash], [false, null, null], "擁有者本人簽的憑證不是委託會話");
    await repo.upsertSession({ ...a, delegated: false, mandateHash: null, signerAddress: null, now: at(1) });
    assert.equal((await repo.getSession(a.macaroonId)).delegated, true, "更新既有列不改委託標記");
    await repo.deactivateSession(b.macaroonId, "earlier", at(2));
    const ids = await repo.deactivateMandateSessions(mh, "mandate_revoked", at(3));
    assert.deepEqual(ids, [a.macaroonId], "已停用的不重複回傳");
    assert.equal((await repo.getSession(a.macaroonId)).deactivatedReason, "mandate_revoked");
    assert.equal((await repo.getSession(b.macaroonId)).deactivatedReason, "earlier", "保留第一次的原因");
    assert.equal((await repo.getSession(other.macaroonId)).deactivatedAt, null);
    assert.equal((await repo.getSession(plain.macaroonId)).deactivatedAt, null);
    assert.deepEqual(await repo.deactivateMandateSessions(mh, "again", at(4)), []);
  });
}

module.exports = { defineRepoContract };