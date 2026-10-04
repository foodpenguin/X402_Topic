// CCTP V2 訊息解析與 intentId：以 Circle 的真實訊息為向量（test/fixtures/cctp-v2-messages.json）。
// 合約測試使用自寫的模擬合約產生訊息；這裡確認解析的版面與真實的 Circle 訊息一致，不只是與模擬合約一致。
// 同一批向量也用於 foundry/test/CctpMessageV2.t.sol。

"use strict";

process.env.X402_ENV_FILE = "none";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const cctp = require("../../src/crosschain/cctp");
const fixture = require("../fixtures/cctp-v2-messages.json");

for (const v of fixture.vectors) {
  test(`parseMessage：真實的 Circle 訊息（${v.label}）`, () => {
    const m = cctp.parseMessage(v.message);
    const e = v.expected;
    assert.equal(m.sourceDomain, e.sourceDomain);
    assert.equal(m.destinationDomain, e.destinationDomain);
    assert.equal(m.nonce, e.nonce);
    assert.equal(m.sender, e.sender);
    assert.equal(m.recipient, e.recipient);
    assert.equal(m.destinationCaller, e.destinationCaller);
    assert.equal(m.mintRecipient, e.mintRecipient);
    assert.equal(m.minFinalityThreshold, e.minFinalityThreshold);
    assert.equal(m.amount, BigInt(e.amount));
    assert.equal(m.maxFee, BigInt(e.maxFee));
    assert.equal(m.feeExecuted, BigInt(e.feeExecuted));
    assert.equal(m.messageSender, e.messageSender);

    // hookData → 受益人與 salt；再由訊息欄位重算出與鏈上相同的 intentId
    const hook = cctp.parseHook(m.hookData, m.messageSender);
    assert.deepEqual([hook.beneficiary, hook.salt, hook.wellFormed], [e.beneficiary, e.salt, true]);
    const intentId = cctp.computeIntentId({
      chainId: fixture.destinationChainId,
      solver: fixture.solver,
      sourceDomain: m.sourceDomain,
      messageSender: m.messageSender,
      beneficiary: hook.beneficiary,
      amount: m.amount,
      maxFee: m.maxFee,
      salt: hook.salt,
    });
    assert.equal(intentId, e.intentId);
  });
}

test("parseMessage：長度不足回傳 null；parseHook 對不合格的 hookData 退回來源鏈的送出者", () => {
  assert.equal(cctp.parseMessage("0x1234"), null);
  const sender = cctp.toBytes32("0x07b2ef9DcD309385A637cC117CF77c092c3E4464");
  for (const bad of ["0x", "0xdeadbeef", "0x" + "00".repeat(64), "0x" + "ff".repeat(64)]) {
    const h = cctp.parseHook(bad, sender);
    assert.deepEqual([h.beneficiary, h.salt, h.wellFormed], ["0x07b2ef9DcD309385A637cC117CF77c092c3E4464", cctp.ZERO32, false], bad);
  }
  // 來源鏈的送出者也不是 EVM 地址：沒有可入帳的對象
  assert.equal(cctp.parseHook("0x", "0x" + "11".repeat(32)).beneficiary, null);
});

test("feeFor：依 bps 無條件進位；費率為 0 時為 0", () => {
  assert.equal(cctp.feeFor(3_000000n, 1), 300n);
  assert.equal(cctp.feeFor(2_000000n, 1), 200n);
  assert.equal(cctp.feeFor(1n, 1), 1n);
  assert.equal(cctp.feeFor(10_000001n, 1), 1001n);
  assert.equal(cctp.feeFor(5_000000n, 0), 0n);
  assert.equal(cctp.feeFor(1_000000n, 1.3), 130n);
});

test("quote：與合約相同的捨去方式；金額不足以支付費用時為 null", () => {
  assert.deepEqual(cctp.quote(5_000000n, 0n, 10, 20), { userAmount: 4_985000n, platformFee: 5000n, solverSpread: 10000n });
  assert.equal(cctp.quote(100n, 100n, 10, 20), null);
});
