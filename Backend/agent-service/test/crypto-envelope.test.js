// test/crypto-envelope.test.js
// 信封加密：主金鑰的載入、資料金鑰的包裝與並行建立、AAD 綁定記錄（密文不能搬到別的記錄／擁有者）、竄改偵測。

"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { parseMasterKey, loadMasterKey, createKeyRing, CryptoError } = require("../src/crypto/envelope");
const { createMemoryPayRepo } = require("../src/repo/payMemory");

const mk = () => crypto.randomBytes(32);
const owner1 = "0x" + "11".repeat(20);
const owner2 = "0x" + "22".repeat(20);

test("主金鑰：十六進位、base64、base64url、前後空白都可以；長度不對、全相同、亂碼都拒絕", () => {
  const k = mk();
  assert.ok(parseMasterKey(k.toString("hex")).equals(k));
  assert.ok(parseMasterKey(`  ${k.toString("base64")}\n`).equals(k));
  assert.ok(parseMasterKey(k.toString("base64url")).equals(k));
  assert.throws(() => parseMasterKey(crypto.randomBytes(16).toString("hex")), /32 位元組/);
  assert.throws(() => parseMasterKey(crypto.randomBytes(33).toString("base64")), /32 位元組/);
  assert.throws(() => parseMasterKey("00".repeat(32)), /同一個位元組/);
  assert.throws(() => parseMasterKey("ff".repeat(32)), /同一個位元組/);
  assert.throws(() => parseMasterKey("not a key!!"), /十六進位或 base64/);
  assert.throws(() => parseMasterKey(""), CryptoError);
});

test("loadMasterKey：沒有設定路徑、讀不到檔案都拒絕（啟動時沒有主金鑰就拒絕啟動）；可以注入讀檔函式", () => {
  assert.throws(() => loadMasterKey(""), (e) => e.code === "no_master_key");
  assert.throws(() => loadMasterKey(undefined), (e) => e.code === "no_master_key");
  assert.throws(() => loadMasterKey("D:/definitely/not/here/master.key"), (e) => e.code === "no_master_key" && /ENOENT/.test(e.message));
  const k = mk();
  assert.ok(loadMasterKey("/x", { readFileSync: () => k.toString("base64") }).equals(k));
  assert.throws(() => loadMasterKey("/x", { readFileSync: () => "short" }), (e) => e.code === "bad_master_key");
});

test("main() 沒有主金鑰就拒絕啟動（在碰資料庫之前）", async () => {
  const { main } = require("../src/server");
  const { baseEnv } = require("./helpers");
  const env = baseEnv({ DATABASE_URL: "postgresql://u:p@127.0.0.1:1/none", GATEWAY_URL: "http://127.0.0.1:3001/v1", RPC_URL: "http://127.0.0.1:1", VAULT_ADDRESS: "0x" + "a".repeat(40), REGISTRY_ADDRESS: "0x" + "b".repeat(40) });
  await assert.rejects(main(env), /MASTER_KEY_FILE/);
  await assert.rejects(main({ ...env, MASTER_KEY_FILE: "D:/definitely/not/here/master.key" }), (e) => e.code === "no_master_key");
});

test("加密與解密：往返、每次的密文不同、密文不含明文", async () => {
  const repo = createMemoryPayRepo();
  const ring = createKeyRing({ masterKey: mk(), payRepo: repo });
  const secret = "session-private-key-0xdeadbeef and a request body";
  const a = await ring.seal(owner1, "session", "rec-1", secret);
  const b = await ring.seal(owner1, "session", "rec-1", secret);
  assert.ok(!a.equals(b), "隨機 IV：同樣的明文每次密文不同");
  assert.ok(!a.includes("deadbeef") && !a.includes("session-private-key"));
  assert.equal((await ring.open(owner1, "session", "rec-1", a)).toString("utf8"), secret);
  assert.deepEqual(await ring.openJson(owner1, "request", "r", await ring.sealJson(owner1, "request", "r", { method: "POST", n: [1, 2, { a: 3 }] })), { method: "POST", n: [1, 2, { a: 3 }] });
  // 位址大小寫視為同一人
  assert.equal((await ring.open(owner1.toUpperCase().replace("0X", "0x"), "session", "rec-1", a)).toString("utf8"), secret);
});

test("AAD 綁定：換記錄、換用途、換擁有者、竄改任何一個位元組，解密都失敗", async () => {
  const repo = createMemoryPayRepo();
  const ring = createKeyRing({ masterKey: mk(), payRepo: repo });
  const sealed = await ring.seal(owner1, "request", "rec-1", "hello");
  const failing = (p) => assert.rejects(p, (e) => e instanceof CryptoError && e.code === "decrypt_failed");
  await failing(ring.open(owner1, "request", "rec-2", sealed)); // 搬到別的記錄
  await failing(ring.open(owner1, "result", "rec-1", sealed)); // 請求原文冒充結果
  await failing(ring.open(owner2, "request", "rec-1", sealed)); // 別的擁有者（另一把資料金鑰）
  for (const i of [0, 1, 12, 13, 28, sealed.length - 1]) {
    const bad = Buffer.from(sealed);
    bad[i] ^= 1;
    await failing(ring.open(owner1, "request", "rec-1", bad));
  }
  await failing(ring.open(owner1, "request", "rec-1", sealed.subarray(0, 20)));
});

test("資料金鑰：每個擁有者一把、包裝後存放（不是明文）、並行建立只留一把；用錯主金鑰有明確的錯誤", async () => {
  const repo = createMemoryPayRepo();
  const master = mk();
  const ring = createKeyRing({ masterKey: master, payRepo: repo });
  // 並行：兩個不同的行程（金鑰環）同時為同一個擁有者建立資料金鑰
  const ring2 = createKeyRing({ masterKey: master, payRepo: repo });
  const [a, b] = await Promise.all([ring.seal(owner1, "x", "1", "same"), ring2.seal(owner1, "x", "1", "same")]);
  assert.equal((await ring.open(owner1, "x", "1", b)).toString(), "same", "另一個行程加密的，這個行程也解得開（用的是同一把）");
  assert.equal((await ring2.open(owner1, "x", "1", a)).toString(), "same");

  const row = await repo.getOwnerDataKey(owner1);
  assert.equal(row.wrapped.length, 1 + 4 + 12 + 16 + 32);
  await ring.seal(owner2, "x", "1", "other");
  assert.notDeepEqual((await repo.getOwnerDataKey(owner2)).wrapped, row.wrapped);

  // 另一把主金鑰：不能解開資料金鑰，錯誤指向主金鑰
  const wrong = createKeyRing({ masterKey: mk(), payRepo: repo });
  await assert.rejects(wrong.open(owner1, "x", "1", a), (e) => e.code === "wrong_master_key");
  assert.notEqual(wrong.keyId, ring.keyId);
  assert.equal(ring.keyId, ring2.keyId);
  // 包裝後的資料金鑰被改過（或搬給別人）：解不開
  await repo.insertOwnerDataKeyIfAbsent(owner2, row.wrapped, new Date()); // 已有，不會覆蓋
  const swapRepo = createMemoryPayRepo();
  await swapRepo.insertOwnerDataKeyIfAbsent(owner2, row.wrapped, new Date()); // 把 owner1 的包裝金鑰放到 owner2 名下
  await assert.rejects(createKeyRing({ masterKey: master, payRepo: swapRepo }).seal(owner2, "x", "1", "z"), (e) => e.code === "bad_data_key");
});

test("repo 裡存的請求原文、會話都是密文（沒有明文欄位可讀）", async () => {
  const { startPayEnv, P } = require("./pay-helpers");
  const env = await startPayEnv();
  try {
    const c = await env.connect();
    const m = await env.mcp(c.access);
    const r = await m.call("paid_call", { provider: env.providerAddress, path: P, body: { secret: "TOP-SECRET-PAYLOAD" } });
    const row = await env.payRepo.getPendingRequest(r.body.request_id);
    assert.ok(Buffer.isBuffer(row.requestCipher));
    assert.ok(!row.requestCipher.includes("TOP-SECRET-PAYLOAD") && !row.requestCipher.includes("secret"));
    assert.equal((await env.keyring.openJson(row.ownerAddress, "request", row.id, row.requestCipher)).body.secret, "TOP-SECRET-PAYLOAD");
    // 密文搬到另一個請求：解不開
    await assert.rejects(env.keyring.openJson(row.ownerAddress, "request", "another-request-id", row.requestCipher), (e) => e.code === "decrypt_failed");
    // 列上沒有任何欄位含明文
    assert.ok(!JSON.stringify(row, (_k, v) => (Buffer.isBuffer(v) ? v.toString("latin1") : typeof v === "bigint" ? v.toString() : v)).includes("TOP-SECRET-PAYLOAD"));
    await m.close();
  } finally {
    await env.close();
  }
});
