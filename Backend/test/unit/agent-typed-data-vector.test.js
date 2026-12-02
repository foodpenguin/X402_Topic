// test/unit/agent-typed-data-vector.test.js
// 代理付款核准的三種 EIP-712 型別（AGENT_APPROVAL_PLAN_2026-12 第 7 節第 6 點）：後端、SDK、Gateway 的 exact
// 對同一份固定向量（test/fixtures/agent-typed-data-vectors.json）必須得到相同的 digest 與簽名。
//
//   LockAuthorization          Solidity（解析 X402TypesVector.t.sol 的常數）、後端、SDK；前端見 frontend/libs/__tests__/agent-typed-data.test.mjs
//   SessionKey                 SDK；前端同上
//   TransferWithAuthorization  SDK、Gateway 的 exact；前端同上
//
// 向量由 test/fixtures/gen-agent-typed-data-vectors.js 產生；本檔另外確認檔案沒有過期、digest 與獨立的手算一致。
// 單元測試：不需要資料庫、Redis 或鏈。

"use strict";

process.env.X402_ENV_FILE = "none";
process.env.DATABASE_URL = process.env.DATABASE_URL || "postgresql://unused/unit";
process.env.REDIS_URL = process.env.REDIS_URL || "redis://unused";
process.env.CHAIN_ID = "84532";

const fs = require("fs");
const path = require("path");
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { ethers } = require("ethers");
const eip712 = require("../../src/core/eip712");
const { config } = require("../../src/core/config");
const gasless = require("../../src/gasless");
const exact = require("../../src/x402/exact");
const t = require("../../sdk/common/types");
const eip3009 = require("../../sdk/common/eip3009");
const session = require("../../sdk/common/session");
const { buildVectors, manualDigest } = require("../fixtures/gen-agent-typed-data-vectors");

const FIXTURE = require("../fixtures/agent-typed-data-vectors.json");
const { LockAuthorization: LOCK, SessionKey: SESSION, TransferWithAuthorization: TRANSFER } = FIXTURE.vectors;
const wallet = new ethers.Wallet(FIXTURE.testKey.privateKey);
const sessionWallet = new ethers.Wallet(FIXTURE.sessionKey.privateKey);

const sdkHash = (v, types) => ethers.TypedDataEncoder.hash(v.domain, types, v.message);
const fieldNames = (types) => Object.values(types)[0].map((f) => f.name);

test("向量檔沒有過期：與產生器的輸出完全相同（金鑰是公開測試值）", async () => {
  assert.deepEqual(JSON.parse(JSON.stringify(await buildVectors())), FIXTURE);
  assert.equal(FIXTURE.testKey.privateKey, "0x" + "01".repeat(32));
  assert.equal(FIXTURE.sessionKey.privateKey, "0x" + "02".repeat(32));
  assert.equal(wallet.address, FIXTURE.testKey.address);
  assert.equal(sessionWallet.address, FIXTURE.sessionKey.address);
});

test("每個向量的 digest 與獨立的手算相同，簽名可還原出測試金鑰", () => {
  for (const [name, v] of Object.entries(FIXTURE.vectors)) {
    const m = manualDigest(v.domain, name, v.types[name], v.message);
    assert.equal(m.digest, v.digest, `${name} digest`);
    assert.equal(m.typeString, v.typeString, `${name} type string`);
    assert.equal(ethers.id(v.typeString), v.typeHash, `${name} typehash`);
    assert.equal(ethers.recoverAddress(v.digest, v.signature), wallet.address, `${name} signature`);
    assert.equal(ethers.verifyTypedData(v.domain, v.types, v.message, v.signature), wallet.address, `${name} verifyTypedData`);
  }
});

// ── LockAuthorization：Solidity、後端、SDK ───────────────────────────────────

test("LockAuthorization：digest 與 Solidity 向量測試的常數相同（同一組固定輸入）", (ctx) => {
  const sol = path.resolve(__dirname, "../../../foundry/test/X402TypesVector.t.sol");
  if (!fs.existsSync(sol)) return ctx.skip("沒有 foundry/（只有 Backend 的環境）");
  const src = fs.readFileSync(sol, "utf8");
  // Solidity 端的 EXPECTED_LOCK_AUTH_DIGEST，由 forge test --match-contract X402TypesVectorTest 以真正的合約碼驗證
  const expected = /EXPECTED_LOCK_AUTH_DIGEST\s*=\s*(0x[0-9a-fA-F]{64});/.exec(src);
  assert.ok(expected, "找不到 EXPECTED_LOCK_AUTH_DIGEST");
  assert.equal(expected[1].toLowerCase(), LOCK.digest.toLowerCase());
  // 固定輸入也要相同：domain separator 與 macaroonId 的常數
  const domainSep = /EXPECTED_DOMAIN_SEPARATOR\s*=\s*(0x[0-9a-fA-F]{64});/.exec(src);
  assert.equal(domainSep[1].toLowerCase(), LOCK.domainSeparator.toLowerCase());
  const macaroon = /EXPECTED_MACAROON_ID\s*=\s*(0x[0-9a-fA-F]{64});/.exec(src);
  assert.equal(macaroon[1].toLowerCase(), LOCK.message.macaroonId.toLowerCase());
  // 型別字串與 X402Types.sol 的 LOCK_AUTHORIZATION_TYPEHASH 相同
  const types = fs.readFileSync(path.resolve(__dirname, "../../../foundry/src/lib/X402Types.sol"), "utf8");
  const typeString = /LOCK_AUTHORIZATION_TYPEHASH\s*=\s*keccak256\(\s*"([^"]+)"/.exec(types);
  assert.ok(typeString, "找不到 LOCK_AUTHORIZATION_TYPEHASH");
  assert.equal(typeString[1], LOCK.typeString);
});

test("LockAuthorization：後端的 digest、型別、typed data 與向量相同", () => {
  const opts = { chainId: LOCK.domain.chainId, vault: LOCK.domain.verifyingContract };
  assert.equal(eip712.lockAuthorizationDigest(LOCK.message, opts), LOCK.digest);
  assert.deepEqual(eip712.domain(opts.chainId, opts.vault), LOCK.domain);
  assert.deepEqual(eip712.LOCK_AUTHORIZATION_TYPES, LOCK.types);
  assert.equal(eip712.recoverLockAuthSigner(LOCK.message, LOCK.signature, opts), wallet.address);
  // /auth/macaroon/prepare 回給錢包的 typed data：欄位順序與型別相同，數值為字串
  const td = eip712.buildLockAuthTypedData(eip712.normalizeLockAuth(LOCK.message), opts);
  assert.deepEqual(td.domain, LOCK.domain);
  assert.deepEqual(td.types, LOCK.types);
  assert.equal(td.primaryType, "LockAuthorization");
  assert.deepEqual(td.message, { ...LOCK.message, macaroonId: LOCK.message.macaroonId });
  assert.equal(ethers.TypedDataEncoder.hash(td.domain, td.types, td.message), LOCK.digest);
});

test("LockAuthorization：SDK 的型別、domain 與 digest 和向量相同", () => {
  assert.deepEqual(t.LOCK_AUTHORIZATION_TYPES, LOCK.types);
  assert.deepEqual(t.domain(LOCK.domain.chainId, LOCK.domain.verifyingContract), LOCK.domain);
  assert.equal(sdkHash(LOCK, t.LOCK_AUTHORIZATION_TYPES), LOCK.digest);
  assert.deepEqual(fieldNames(t.LOCK_AUTHORIZATION_TYPES), fieldNames(eip712.LOCK_AUTHORIZATION_TYPES));
});

// ── SessionKey：SDK ──────────────────────────────────────────────────────────

test("SessionKey：SDK 的型別與 digest 和向量相同；signSessionKey 產生相同的簽名", async () => {
  assert.deepEqual(t.SESSION_KEY_TYPES, SESSION.types);
  assert.equal(sdkHash(SESSION, t.SESSION_KEY_TYPES), SESSION.digest);
  // SessionKey 與 LockAuthorization 共用 domain：型別名稱不同，簽名不能互相冒用
  assert.deepEqual(SESSION.domain, LOCK.domain);
  assert.notEqual(SESSION.typeHash, LOCK.typeHash);
  const ctx = { chainId: SESSION.domain.chainId, vault: SESSION.domain.verifyingContract };
  const signed = await session.signSessionKey(wallet, ctx, SESSION.message);
  assert.equal(signed.signature, SESSION.signature, "確定性簽名（RFC 6979）");
  assert.deepEqual(signed.grant, SESSION.message);
});

test("SessionKey：verifySessionKey 接受向量的簽名；錯的付款人、憑證或過期一律拒絕", () => {
  const ctx = { chainId: SESSION.domain.chainId, vault: SESSION.domain.verifyingContract };
  const envelope = { grant: SESSION.message, signature: SESSION.signature };
  const base = { payer: wallet.address, macaroonId: SESSION.message.macaroonId, now: 1716119000 };
  const ok = session.verifySessionKey(ctx, envelope, base);
  assert.equal(ok.ok, true, ok.reason);
  assert.equal(ok.sessionKey, sessionWallet.address);
  assert.equal(session.verifySessionKey(ctx, envelope, { ...base, payer: sessionWallet.address }).reason, "session_not_signed_by_payer");
  assert.equal(session.verifySessionKey(ctx, envelope, { ...base, macaroonId: ethers.id("other") }).reason, "session_wrong_credential");
  assert.equal(session.verifySessionKey(ctx, envelope, { ...base, now: 1716120000 }).reason, "session_expired");
  // 換 domain（另一個 Vault）簽名就不成立
  const other = { chainId: ctx.chainId, vault: ethers.getAddress("0x" + "0".repeat(38) + "ff") };
  assert.equal(session.verifySessionKey(other, envelope, base).reason, "session_not_signed_by_payer");
});

// ── TransferWithAuthorization：SDK、Gateway 的 exact ─────────────────────────

test("TransferWithAuthorization：SDK 與 Gateway 的型別、digest 和向量相同，也等於 USDC 的公開 typehash", () => {
  assert.deepEqual(eip3009.TRANSFER_TYPES, TRANSFER.types);
  assert.deepEqual(gasless.TRANSFER_TYPES, TRANSFER.types);
  assert.equal(sdkHash(TRANSFER, eip3009.TRANSFER_TYPES), TRANSFER.digest);
  assert.equal(sdkHash(TRANSFER, gasless.TRANSFER_TYPES), TRANSFER.digest);
  assert.equal(TRANSFER.typeHash, TRANSFER.canonicalTypeHash, "與 Circle FiatToken v2 的 TRANSFER_WITH_AUTHORIZATION_TYPEHASH 相同");
  // 欄位與 Receive 版本相同、型別名稱不同：簽名不能互相冒用
  assert.deepEqual(Object.values(eip3009.TRANSFER_TYPES)[0], Object.values(eip3009.RECEIVE_TYPES)[0]);
  assert.notEqual(ethers.TypedDataEncoder.hash(TRANSFER.domain, eip3009.RECEIVE_TYPES, TRANSFER.message), TRANSFER.digest);
});

test("TransferWithAuthorization：SDK 的 signTransfer 產生相同的簽名與 authorization", async () => {
  const m = TRANSFER.message;
  const signed = await eip3009.signTransfer(wallet, TRANSFER.domain, { to: m.to, value: m.value, validAfter: m.validAfter, validBefore: m.validBefore, nonce: m.nonce });
  assert.equal(signed.signature, TRANSFER.signature);
  assert.deepEqual(signed.authorization, m);
});

test("TransferWithAuthorization：Gateway 的 exact.verify 接受向量的簽名；改任何欄位都驗不過", async () => {
  const m = TRANSFER.message;
  const head = { number: 100, timestamp: Number(m.validBefore) - 3600 };
  // 與 test/unit/x402-exact.test.js 相同的替身：鏈上讀取不在本測試的範圍
  const saved = {
    usdc: config.chain.contracts?.usdc,
    enabled: config.x402.exact.enabled,
    stubs: ["getUsdcDomain", "recoverTransferAuthorizer", "latestBlock", "authorizationState", "walletBalance", "relayerAddress", "getUsdc"].map((k) => [k, gasless[k]]),
  };
  config.chain.contracts = { ...(config.chain.contracts || {}), usdc: TRANSFER.domain.verifyingContract };
  config.x402.exact.enabled = true;
  gasless.getUsdcDomain = async () => TRANSFER.domain;
  // 以 Gateway 自己的 TRANSFER_TYPES 還原簽署者（真正的 recoverTransferAuthorizer 要讀鏈上的 domain，這裡以向量的 domain 代替）
  gasless.recoverTransferAuthorizer = async (a, sig) => ethers.verifyTypedData(TRANSFER.domain, gasless.TRANSFER_TYPES, a, sig);
  gasless.latestBlock = async () => head;
  gasless.authorizationState = async () => false;
  gasless.walletBalance = async () => 10_000000n;
  gasless.relayerAddress = () => ethers.getAddress("0x" + "0".repeat(38) + "f6");
  gasless.getUsdc = () => ({ transferWithAuthorization: { staticCall: async () => {} } });
  try {
    const requirements = {
      scheme: "exact",
      network: "eip155:84532",
      asset: TRANSFER.domain.verifyingContract,
      payTo: m.to,
      amount: m.value,
      maxTimeoutSeconds: 60,
      extra: { name: TRANSFER.domain.name, version: TRANSFER.domain.version },
    };
    const payload = (authorization = m, signature = TRANSFER.signature) => ({
      x402Version: 2,
      accepted: { scheme: "exact", network: "eip155:84532" },
      payload: { signature, authorization },
    });
    const ok = await exact.verify(payload(), requirements);
    assert.equal(ok.isValid, true, ok.invalidReason);
    assert.equal(ok.payer, wallet.address);
    assert.equal(ok._auth.to, m.to);
    assert.equal(ok._auth.nonce, m.nonce);
    // 改金額、收款人、nonce：簽名不再成立（簽名涵蓋每一個欄位）
    assert.equal((await exact.verify(payload({ ...m, value: "10001" }), { ...requirements, amount: "10001" })).invalidReason, "invalid_signature");
    assert.equal((await exact.verify(payload({ ...m, to: wallet.address }), { ...requirements, payTo: wallet.address })).invalidReason, "invalid_signature");
    assert.equal((await exact.verify(payload({ ...m, nonce: ethers.id("x") }), requirements)).invalidReason, "invalid_signature");
  } finally {
    config.chain.contracts = { ...config.chain.contracts, usdc: saved.usdc };
    config.x402.exact.enabled = saved.enabled;
    for (const [k, fn] of saved.stubs) gasless[k] = fn;
  }
});
