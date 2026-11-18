// test/unit/forge-deploy.test.js
// 測試網部署腳本的共用流程（scripts/testnet/forge-deploy.js）中的純函式：
//   - gas 倍數依節點的 eth_estimateGas 計算（forge 本機模擬低估時，部署交易會以 gasUsed == gasLimit 失敗）
//   - 由 forge 的 broadcast 紀錄找出部署交易（manifest 的 deployBlock 改用其收據的區塊號，不用 EVM 的 block.number）
// 不連任何鏈。

"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { gasMultiplierFor, findDeployTx, broadcastPath, txsOf, FALLBACK_MULTIPLIER, DEFAULT_MIN_MULTIPLIER } = require("../../scripts/testnet/forge-deploy");

test("gas 倍數：節點估計遠高於 forge 的模擬時，倍數足以涵蓋（測試網實例：1.4M → 9.85M）", () => {
  const m = gasMultiplierFor([{ forgeGas: "0x155cc0", nodeGas: 9_850_000n }]); // 0x155cc0 = 1,400,000
  // 9.85M / 1.4M = 7.036 倍，再加 25% → 至少 880%
  assert.ok(m >= 880, String(m));
  assert.ok((1_400_000n * BigInt(m)) / 100n >= 9_850_000n);
});

test("gas 倍數：兩者相近時仍有下限；多筆交易取最差的一筆；估不出來時用保守的預設值", () => {
  assert.equal(gasMultiplierFor([{ forgeGas: 1_000_000, nodeGas: 1_000_000n }]), DEFAULT_MIN_MULTIPLIER);
  assert.equal(gasMultiplierFor([{ forgeGas: 100, nodeGas: 90n }, { forgeGas: 100, nodeGas: 300n }]), 375);
  assert.equal(gasMultiplierFor([{ forgeGas: 100, nodeGas: null }]), FALLBACK_MULTIPLIER);
  assert.equal(gasMultiplierFor([]), FALLBACK_MULTIPLIER);
  assert.equal(gasMultiplierFor([{ forgeGas: 0, nodeGas: 5n }]), FALLBACK_MULTIPLIER);
});

test("broadcast 紀錄：以 contractAddress 找到部署交易與收據的區塊號（Arbitrum 的 L2 區塊，不是 block.number）", () => {
  const addr = "0x4B03cE5BcD1A399aBef09b29D50D6A201337E3CA";
  const broadcast = {
    transactions: [{ hash: "0xaa", contractAddress: addr.toLowerCase(), transaction: { from: "0x01", gas: "0x10", input: "0x60" } }],
    receipts: [
      { transactionHash: "0xbb", contractAddress: null, blockNumber: "0x1" },
      { transactionHash: "0xaa", contractAddress: addr, blockNumber: "0x13b0013b" }, // 330,301,755
    ],
  };
  assert.deepEqual(findDeployTx(broadcast, addr), { hash: "0xaa", blockNumber: 0x13b0013b });
  // 沒有收據時退回交易列表（之後由節點查收據）
  assert.deepEqual(findDeployTx({ transactions: broadcast.transactions, receipts: [] }, addr), { hash: "0xaa", blockNumber: null });
  assert.equal(findDeployTx(broadcast, "0x0000000000000000000000000000000000000001"), null);
  assert.equal(findDeployTx(null, addr), null);
});

test("broadcast 路徑與模擬紀錄的交易", () => {
  const p = broadcastPath("/f", "script/DeployRouters.s.sol:DeploySourceRouter", 421614, { dryRun: true });
  assert.equal(p, path.join("/f", "broadcast", "DeployRouters.s.sol", "421614", "dry-run", "run-latest.json"));
  assert.equal(broadcastPath("/f", "script/DeployRouters.s.sol:X", 1), path.join("/f", "broadcast", "DeployRouters.s.sol", "1", "run-latest.json"));
  const txs = txsOf({ transactions: [{ transaction: { from: "0x01", to: null, gas: "0x10", input: "0x6080", value: "0x0" } }, { hash: "0x" }] });
  assert.equal(txs.length, 1);
  assert.deepEqual(txs[0].call, { from: "0x01", to: null, data: "0x6080", value: 0n });
  assert.equal(txs[0].forgeGas, "0x10");
});
