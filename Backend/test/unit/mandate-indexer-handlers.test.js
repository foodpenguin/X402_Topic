// test/unit/mandate-indexer-handlers.test.js
// 支出委託的 Indexer 處理器（AGENT_MANDATE_PLAN_2026-12 第 5.1、5.2 節）：
//   MandateRegistered（含登記交易 calldata 的簽名解碼）、MandateRevoked（含尚未登記就撤銷）、
//   DelegatedSettlementApplied（鎖順序、max 語意、重組還原）、MandateChallengeSkipped（稽核紀錄）。
// 單元測試：資料庫以記憶體替身代替（鎖順序與 undo 還原的真實行為見 test/integration/m01-mandate-indexer.test.js）。

"use strict";

const { test, before } = require("node:test");
const assert = require("node:assert/strict");
const { ethers } = require("ethers");

process.env.DATABASE_URL ||= "postgresql://unused:unused@127.0.0.1:1/unused";
process.env.X402_ENV_FILE = "none";
const { config } = require("../../src/core/config");
const VAULT = ethers.getAddress("0x" + "0".repeat(38) + "a1");
Object.assign(config.chain.contracts, {
  vault: VAULT,
  registry: ethers.getAddress("0x" + "0".repeat(38) + "a2"),
  dispute: ethers.getAddress("0x" + "0".repeat(38) + "a3"),
  exitManager: ethers.getAddress("0x" + "0".repeat(38) + "a4"),
  usdc: ethers.getAddress("0x" + "0".repeat(38) + "a5"),
});

const abis = require("../../src/chain/abis");
const chain = require("../../src/chain");
const eip712 = require("../../src/core/eip712");
const handlers = require("../../src/indexer/handlers");

const OWNER = ethers.getAddress("0x" + "0".repeat(38) + "b1");
const DELEGATE = ethers.getAddress("0x" + "0".repeat(38) + "b2");
const MANDATE = {
  owner: OWNER,
  delegate: DELEGATE,
  maxPerLock: 5_000000n,
  totalCap: 50_000000n,
  validAfter: 1_800_000_000n,
  expiresAt: 1_800_600_000n,
  registerBy: 1_800_000_500n,
  salt: "0x" + "11".repeat(32),
};
const HASH = eip712.mandateHash(MANDATE, { chainId: config.chain.chainId, vault: VAULT }).toLowerCase();
const OWNER_SIG = "0x" + "aa".repeat(65);
const DELEGATE_SIG = "0x" + "bb".repeat(65);
const MACAROON = "0x" + "cc".repeat(32);

/** Prisma.Decimal 的替身：名稱要是 Decimal（handlers 的 undo 編碼依此辨識） */
class Decimal {
  constructor(v) {
    this.v = String(v);
  }
  toFixed() {
    return this.v;
  }
  toJSON() {
    return this.v;
  }
}

/** 記憶體替身：只實作處理器用到的部分，並記錄呼叫順序 */
function fakeTx() {
  const rows = new Map();
  const audits = [];
  const calls = [];
  const tx = {
    rows,
    audits,
    calls,
    spendingMandate: {
      findUnique: async ({ where }) => (rows.has(where.mandateHash) ? { ...rows.get(where.mandateHash) } : null),
      create: async ({ data }) => {
        calls.push("mandate.create");
        const row = { used: new Decimal(0), revokedAt: null, registered: false, delegateAddress: null, ...data };
        if (data.maxPerLock !== undefined) row.maxPerLock = new Decimal(data.maxPerLock);
        if (data.totalCap !== undefined) row.totalCap = new Decimal(data.totalCap);
        for (const r of rows.values()) {
          if (data.delegateAddress && r.delegateAddress === data.delegateAddress) throw Object.assign(new Error("unique"), { code: "P2002" });
        }
        rows.set(data.mandateHash, row);
        return { ...row };
      },
      update: async ({ where, data }) => {
        calls.push("mandate.update");
        const row = rows.get(where.mandateHash);
        const next = { ...row, ...data };
        if (typeof data.used === "string") next.used = new Decimal(data.used);
        rows.set(where.mandateHash, next);
        return { ...next };
      },
      deleteMany: async ({ where }) => {
        rows.delete(where.mandateHash);
      },
    },
    auditLog: {
      create: async ({ data }) => {
        const row = { id: `audit-${audits.length + 1}`, ...data };
        audits.push(row);
        return row;
      },
      deleteMany: async ({ where }) => {
        const i = audits.findIndex((a) => a.id === where.id);
        if (i >= 0) audits.splice(i, 1);
      },
    },
    // ledger.lockAccount 的兩個語句 + 委託列的 FOR UPDATE
    $executeRawUnsafe: async (sql) => {
      if (/INSERT INTO "Account"/.test(sql)) calls.push("account.ensure");
      return 1;
    },
    $queryRawUnsafe: async (sql, ...args) => {
      if (/FROM "Account"/.test(sql)) {
        calls.push("account.lock");
        return [{ address: args[0] }];
      }
      if (/FROM "SpendingMandate"/.test(sql)) {
        calls.push("mandate.lock");
        const r = rows.get(args[0]);
        return r ? [{ ownerAddress: r.ownerAddress, used: r.used.toFixed() }] : [];
      }
      throw new Error("unexpected raw sql: " + sql);
    },
  };
  return tx;
}

let seq = 0;
const ev = (contract, name, args, extra = {}) => ({
  chainId: config.chain.chainId,
  contract,
  name,
  args,
  address: contract === "vault" ? VAULT : config.chain.contracts.exitManager,
  txHash: "0x" + String(++seq).padStart(64, "0"),
  logIndex: 0,
  blockNumber: 100 + seq,
  blockHash: "0x" + String(seq).padStart(64, "f"),
  timestamp: 1_800_000_100,
  gen: 0,
  ...extra,
});

const registeredArgs = () => ({
  mandateHash: HASH,
  owner: OWNER,
  delegate: DELEGATE,
  maxPerLock: MANDATE.maxPerLock.toString(),
  totalCap: MANDATE.totalCap.toString(),
  validAfter: MANDATE.validAfter.toString(),
  expiresAt: MANDATE.expiresAt.toString(),
  registerBy: MANDATE.registerBy.toString(),
  salt: MANDATE.salt,
});

const vaultIface = new ethers.Interface(abis.VAULT_ABI);
const registerData = (to = VAULT) => ({ to, data: vaultIface.encodeFunctionData("registerMandate", [MANDATE, OWNER_SIG, DELEGATE_SIG]) });

function stubTxFetch(fn) {
  chain.getProvider = () => ({ getTransaction: fn });
}

let warnings;
before(() => {
  const orig = console.error;
  console.error = (...a) => {
    const line = a.join(" ");
    if (line.includes('"level":"warn"')) warnings.push(JSON.parse(line));
    else if (!line.includes('"level":"alert"')) orig(...a);
  };
});
const reset = () => {
  warnings = [];
};

test("處理表：四個新事件都有處理器", () => {
  const { HANDLERS } = handlers._handlerTable;
  for (const n of ["MandateRegistered", "MandateRevoked", "DelegatedSettlementApplied"]) assert.equal(typeof HANDLERS.vault[n], "function", n);
  assert.equal(typeof HANDLERS.exitManager.MandateChallengeSkipped, "function");
});

test("decode：DelegatedSettlementApplied 的 owner 與 MandateRegistered 的 owner 都在事件的相關帳戶（死信時讓擁有者停止簽發）", () => {
  const enc = vaultIface.encodeEventLog("DelegatedSettlementApplied", [MACAROON, HASH, OWNER, 1_000000n, 1_000000n]);
  const d = handlers.decode({ address: VAULT, topics: enc.topics, data: enc.data });
  assert.equal(d.name, "DelegatedSettlementApplied");
  assert.ok(d.accounts.includes(OWNER), "owner must be a related account");
  assert.equal(d.args.spentAfter, "1000000");

  const reg = vaultIface.encodeEventLog("MandateRegistered", [HASH, OWNER, DELEGATE, 5_000000n, 50_000000n, 1n, 2n, 3n, MANDATE.salt]);
  const dr = handlers.decode({ address: VAULT, topics: reg.topics, data: reg.data });
  assert.ok(dr.accounts.includes(OWNER));
  const rev = vaultIface.encodeEventLog("MandateRevoked", [HASH, OWNER, 123n]);
  assert.ok(handlers.decode({ address: VAULT, topics: rev.topics, data: rev.data }).accounts.includes(OWNER));
});

test("MandateRegistered：寫入全部欄位，兩份簽名由登記交易的 calldata 解出", async () => {
  reset();
  stubTxFetch(async () => registerData());
  const tx = fakeTx();
  const e = ev("vault", "MandateRegistered", registeredArgs());
  await handlers.apply(tx, e);
  const row = tx.rows.get(HASH);
  assert.equal(row.ownerAddress, OWNER);
  assert.equal(row.delegateAddress, DELEGATE);
  assert.equal(row.maxPerLock.toFixed(), "5000000");
  assert.equal(row.totalCap.toFixed(), "50000000");
  assert.equal(row.validAfter, MANDATE.validAfter);
  assert.equal(row.expiresAt, MANDATE.expiresAt);
  assert.equal(row.registerBy, MANDATE.registerBy);
  assert.equal(row.salt, MANDATE.salt);
  assert.equal(row.ownerSignature, OWNER_SIG);
  assert.equal(row.delegateSignature, DELEGATE_SIG);
  assert.equal(row.registered, true);
  assert.equal(row.registerTxHash, e.txHash);
  assert.equal(row.registerBlock, BigInt(e.blockNumber));
  assert.equal(row.used.toFixed(), "0");
  assert.deepEqual(warnings, []);
});

test("MandateRegistered：不是直接呼叫 Vault.registerMandate（經其他合約或 multicall）時簽名存 NULL 並記警告，事件不失敗", async () => {
  reset();
  // 經由另一個合約送出
  stubTxFetch(async () => registerData("0x" + "0".repeat(38) + "ee"));
  let tx = fakeTx();
  await handlers.apply(tx, ev("vault", "MandateRegistered", registeredArgs()));
  assert.equal(tx.rows.get(HASH).ownerSignature, null);
  assert.equal(tx.rows.get(HASH).delegateSignature, null);
  assert.equal(tx.rows.get(HASH).registered, true);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].type, "mandate_signatures_unavailable");

  // 目標是 Vault，但 calldata 是別的函式（例如 multicall 的外層）
  stubTxFetch(async () => ({ to: VAULT, data: "0x12345678" }));
  tx = fakeTx();
  await handlers.apply(tx, ev("vault", "MandateRegistered", registeredArgs()));
  assert.equal(tx.rows.get(HASH).ownerSignature, null);

  // 直接呼叫 registerMandate，但委託內容與事件的雜湊不符：不信任這份 calldata
  stubTxFetch(async () => ({ to: VAULT, data: vaultIface.encodeFunctionData("registerMandate", [{ ...MANDATE, salt: "0x" + "22".repeat(32) }, OWNER_SIG, DELEGATE_SIG]) }));
  tx = fakeTx();
  await handlers.apply(tx, ev("vault", "MandateRegistered", registeredArgs()));
  assert.equal(tx.rows.get(HASH).delegateSignature, null);
  assert.equal(warnings.length, 3);
});

test("MandateRegistered：抓不到登記交易（RPC 錯誤、節點落後）是暫時性錯誤，由 Indexer 重試，不存 NULL", async () => {
  stubTxFetch(async () => {
    throw new Error("rpc down");
  });
  await assert.rejects(
    () => handlers.apply(fakeTx(), ev("vault", "MandateRegistered", registeredArgs())),
    (e) => !e.permanent && /rpc down/.test(e.message)
  );
  stubTxFetch(async () => null);
  await assert.rejects(
    () => handlers.apply(fakeTx(), ev("vault", "MandateRegistered", registeredArgs())),
    (e) => !e.permanent && /not available/.test(e.message)
  );
});

test("MandateRegistered：鏡像已登記同一份、或委派金鑰已被另一份委託使用，是永久錯誤（鏡像與鏈不一致，不重試）", async () => {
  stubTxFetch(async () => registerData());
  const tx = fakeTx();
  await handlers.apply(tx, ev("vault", "MandateRegistered", registeredArgs()));
  await assert.rejects(() => handlers.apply(tx, ev("vault", "MandateRegistered", registeredArgs())), (e) => e.permanent === true);

  const other = fakeTx();
  other.rows.set("0x" + "99".repeat(32), { mandateHash: "0x" + "99".repeat(32), delegateAddress: DELEGATE, registered: true });
  await assert.rejects(() => handlers.apply(other, ev("vault", "MandateRegistered", registeredArgs())), (e) => e.permanent === true);
});

test("MandateRevoked：只寫第一次撤銷；尚未登記就撤銷時建立「未登記」列", async () => {
  stubTxFetch(async () => registerData());
  const tx = fakeTx();
  await handlers.apply(tx, ev("vault", "MandateRegistered", registeredArgs()));
  const first = ev("vault", "MandateRevoked", { mandateHash: HASH, owner: OWNER, revokedAt: "1800000200" });
  await handlers.apply(tx, first);
  const row = tx.rows.get(HASH);
  assert.equal(row.revokedAt, 1800000200n);
  assert.equal(row.revokeTxHash, first.txHash);
  assert.equal(row.revokeBlock, BigInt(first.blockNumber));
  assert.equal(row.registered, true);
  // 第二個撤銷事件（合約不會發出；防禦）：不覆寫較早的時間
  await handlers.apply(tx, ev("vault", "MandateRevoked", { mandateHash: HASH, owner: OWNER, revokedAt: "1800000900" }));
  assert.equal(tx.rows.get(HASH).revokedAt, 1800000200n);

  // 尚未登記就撤銷
  const bare = fakeTx();
  const e = ev("vault", "MandateRevoked", { mandateHash: HASH, owner: OWNER, revokedAt: "1800000300" });
  await handlers.apply(bare, e);
  const u = bare.rows.get(HASH);
  assert.equal(u.registered, false);
  assert.equal(u.ownerAddress, OWNER);
  assert.equal(u.revokedAt, 1800000300n);
  assert.equal(u.chainId, config.chain.chainId);
  assert.equal(u.delegateAddress, null);
  assert.equal(u.revokeTxHash, e.txHash);
});

test("DelegatedSettlementApplied：先鎖帳戶列、再鎖委託列（plan 5.2 第 3 點）；used = max(used, spentAfter)，不會變小", async () => {
  stubTxFetch(async () => registerData());
  const tx = fakeTx();
  await handlers.apply(tx, ev("vault", "MandateRegistered", registeredArgs()));
  tx.calls.length = 0;

  const e1 = ev("vault", "DelegatedSettlementApplied", { macaroonId: MACAROON, mandateHash: HASH, owner: OWNER, amount: "2000000", spentAfter: "2000000" });
  const r1 = await handlers.apply(tx, e1);
  assert.deepEqual(tx.calls.slice(0, 4), ["account.ensure", "account.lock", "mandate.lock", "mandate.update"], "lock order: account row, then mandate row");
  assert.equal(tx.rows.get(HASH).used.toFixed(), "2000000");
  assert.equal(r1.undo.length, 1, "one patch recorded for the reorg rollback");

  // 沒有對應憑證的結算也一樣計入（由 spentAfter 決定，與憑證無關）
  await handlers.apply(tx, ev("vault", "DelegatedSettlementApplied", { macaroonId: "0x" + "dd".repeat(32), mandateHash: HASH, owner: OWNER, amount: "3000000", spentAfter: "5000000" }));
  assert.equal(tx.rows.get(HASH).used.toFixed(), "5000000");

  // 較小或相同的 spentAfter（重送、較早的事件）：不改、也不記 undo
  tx.calls.length = 0;
  const r3 = await handlers.apply(tx, ev("vault", "DelegatedSettlementApplied", { macaroonId: MACAROON, mandateHash: HASH, owner: OWNER, amount: "2000000", spentAfter: "2000000" }));
  assert.equal(tx.rows.get(HASH).used.toFixed(), "5000000");
  assert.equal(r3.undo.length, 0);
  assert.ok(!tx.calls.includes("mandate.update"));
});

test("DelegatedSettlementApplied：鏡像沒有這份委託、或擁有者不同，是永久錯誤（成為死信，擁有者停止簽發）", async () => {
  await assert.rejects(
    () => handlers.apply(fakeTx(), ev("vault", "DelegatedSettlementApplied", { macaroonId: MACAROON, mandateHash: HASH, owner: OWNER, amount: "1", spentAfter: "1" })),
    (e) => e.permanent === true && /not mirrored/.test(e.message)
  );
  stubTxFetch(async () => registerData());
  const tx = fakeTx();
  await handlers.apply(tx, ev("vault", "MandateRegistered", registeredArgs()));
  await assert.rejects(
    () => handlers.apply(tx, ev("vault", "DelegatedSettlementApplied", { macaroonId: MACAROON, mandateHash: HASH, owner: DELEGATE, amount: "1", spentAfter: "1" })),
    (e) => e.permanent === true
  );
});

test("重組：revert 依 undo 逆序還原 used、撤銷欄位，並刪除建立的列", async () => {
  stubTxFetch(async () => registerData());
  const tx = fakeTx();
  const rec = [];
  rec.push(await handlers.apply(tx, ev("vault", "MandateRegistered", registeredArgs())));
  rec.push(await handlers.apply(tx, ev("vault", "DelegatedSettlementApplied", { macaroonId: MACAROON, mandateHash: HASH, owner: OWNER, amount: "2000000", spentAfter: "2000000" })));
  rec.push(await handlers.apply(tx, ev("vault", "DelegatedSettlementApplied", { macaroonId: "0x" + "dd".repeat(32), mandateHash: HASH, owner: OWNER, amount: "1000000", spentAfter: "3000000" })));
  rec.push(await handlers.apply(tx, ev("vault", "MandateRevoked", { mandateHash: HASH, owner: OWNER, revokedAt: "1800000200" })));
  // undo 記錄要能以 JSON 存進 ProcessedEvent.args（Decimal 與 BigInt 的編碼）
  const stored = rec.map((r) => JSON.parse(JSON.stringify(r)));
  assert.equal(tx.rows.get(HASH).used.toFixed(), "3000000");
  assert.equal(tx.rows.get(HASH).revokedAt, 1800000200n);

  // 撤銷最後兩個事件（重組）：由新到舊
  await handlers.revert(tx, stored[3]);
  assert.equal(tx.rows.get(HASH).revokedAt, null);
  await handlers.revert(tx, stored[2]);
  assert.equal(tx.rows.get(HASH).used.toFixed(), "2000000", "restored to the value before the event, not to zero");
  await handlers.revert(tx, stored[1]);
  assert.equal(tx.rows.get(HASH).used.toFixed(), "0");
  await handlers.revert(tx, stored[0]);
  assert.equal(tx.rows.has(HASH), false, "the row created by MandateRegistered is deleted");
});

test("重組：尚未登記就撤銷建立的列，撤銷時刪除", async () => {
  const tx = fakeTx();
  const r = await handlers.apply(tx, ev("vault", "MandateRevoked", { mandateHash: HASH, owner: OWNER, revokedAt: "5" }));
  assert.equal(tx.rows.has(HASH), true);
  await handlers.revert(tx, JSON.parse(JSON.stringify(r)));
  assert.equal(tx.rows.has(HASH), false);
});

test("MandateChallengeSkipped：寫入稽核紀錄（供應商與營運看得到），重組時一併刪除", async () => {
  const tx = fakeTx();
  const args = { account: OWNER, exitId: "7", macaroonId: MACAROON, mandateHash: HASH, why: "2" };
  const e = ev("exitManager", "MandateChallengeSkipped", args);
  const r = await handlers.apply(tx, e);
  assert.equal(tx.audits.length, 1);
  const a = tx.audits[0];
  assert.equal(a.action, "MANDATE_CHALLENGE_SKIPPED");
  assert.equal(a.targetId, MACAROON);
  assert.equal(a.details.reason, "QUOTA_EXCEEDED");
  assert.equal(a.details.exitId, "7");
  assert.equal(a.details.mandateHash, HASH);
  assert.equal(a.details.txHash, e.txHash);
  for (const [why, name] of [["1", "REVOKED_BEYOND_BOUND"], ["3", "EXHAUSTED"]]) {
    const t2 = fakeTx();
    await handlers.apply(t2, ev("exitManager", "MandateChallengeSkipped", { ...args, why }));
    assert.equal(t2.audits[0].details.reason, name);
  }
  await handlers.revert(tx, JSON.parse(JSON.stringify(r)));
  assert.equal(tx.audits.length, 0);

  const emIface = new ethers.Interface(abis.EXIT_MANAGER_ABI);
  const enc = emIface.encodeEventLog("MandateChallengeSkipped", [OWNER, 7n, MACAROON, HASH, 2]);
  const d = handlers.decode({ address: config.chain.contracts.exitManager, topics: enc.topics, data: enc.data });
  assert.equal(d.name, "MandateChallengeSkipped");
  assert.ok(d.accounts.includes(OWNER));
});
