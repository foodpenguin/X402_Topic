// test/unit/agent-mcp-withdraw.test.js
// examples/agent-mcp/cli.js 的 withdraw 簽的 WithdrawRequest 與 Gateway（src/core/eip712.js）一致：
// 型別與欄位順序相同，Gateway 的驗證函式能由簽名還原出簽署的代理。
// （examples/ 不能引用 src/，所以這個交叉比對放在這裡；真實 Gateway 接受這份簽名由 examples/agent-mcp 的整合測試驗證。）

"use strict";

process.env.X402_ENV_FILE = "none";
process.env.DATABASE_URL = process.env.DATABASE_URL || "postgresql://unused/unit";
process.env.REDIS_URL = process.env.REDIS_URL || "redis://unused";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { ethers } = require("ethers");
const eip712 = require("../../src/core/eip712");
const t = require("../../sdk/common/types");
const { WITHDRAW_REQUEST_TYPES } = require("../../examples/agent-mcp/cli");

const CHAIN_ID = 84532;
const VAULT = ethers.getAddress("0x" + "0".repeat(38) + "a1");

test("WithdrawRequest：型別與 domain 和 Gateway 完全相同", () => {
  assert.deepEqual(WITHDRAW_REQUEST_TYPES, eip712.WITHDRAW_REQUEST_TYPES);
  assert.deepEqual(t.domain(CHAIN_ID, VAULT), eip712.domain(CHAIN_ID, VAULT));
});

test("WithdrawRequest：Gateway 的驗證函式能由簽名還原出代理；換帳戶、金額、時間、Vault 或鏈都還原不出", async () => {
  const agent = ethers.Wallet.createRandom();
  const req = { account: agent.address, amount: 2_000000n, timestamp: 1_800_000_000n };
  const sig = await agent.signTypedData(t.domain(CHAIN_ID, VAULT), WITHDRAW_REQUEST_TYPES, req);
  const opts = { chainId: CHAIN_ID, vault: VAULT };
  assert.equal(eip712.recoverWithdrawRequestSigner(req, sig, opts), agent.address);
  for (const [patch, o] of [
    [{ amount: 2_000001n }, opts],
    [{ timestamp: 1_800_000_001n }, opts],
    [{ account: ethers.Wallet.createRandom().address }, opts],
    [{}, { chainId: CHAIN_ID + 1, vault: VAULT }],
    [{}, { chainId: CHAIN_ID, vault: ethers.getAddress("0x" + "0".repeat(38) + "a2") }],
  ]) {
    assert.notEqual(eip712.recoverWithdrawRequestSigner({ ...req, ...patch }, sig, o), agent.address);
  }
});
