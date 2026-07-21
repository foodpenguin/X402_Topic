// src/redis/test.js
// Redis 整合測試
//
// 前提: 本地 Redis 已啟動
// 執行: npm run redis:test
//
// 使用獨立的測試前綴避免污染正式資料。

"use strict";

// 強制使用 test 環境前綴
process.env.NODE_ENV = "test";
process.env.REDIS_URL = process.env.REDIS_URL || "redis://localhost:6379/0";

const { getClient, disconnect } = require("./client");
const { registerScripts } = require("./luaScripts");
const { keys, prefix } = require("./keyBuilder");

// Services
const balance = require("./services/balanceService");
const macaroon = require("./services/macaroonService");
const provider = require("./services/providerService");
const solver = require("./services/solverService");
const nonce = require("./services/nonceService");
const rateLimiter = require("./services/rateLimiter");
const lock = require("./services/lockService");
const dispute = require("./services/disputeService");
const indexer = require("./services/indexerService");
const gas = require("./services/gasService");

// 測試用地址
const USER1 = "0x1111111111111111111111111111111111111111";
const USER2 = "0x2222222222222222222222222222222222222222";
const PROVIDER1 = "0x3333333333333333333333333333333333333333";
const PROVIDER2 = "0x4444444444444444444444444444444444444444";
const SOLVER1 = "0x5555555555555555555555555555555555555555";

let passed = 0;
let failed = 0;

function assert(condition, message) {
  if (condition) {
    passed++;
    console.log(`  [PASS] ${message}`);
  } else {
    failed++;
    console.error(`  [FAIL] ${message}`);
  }
}

/**
 * 清除測試用 key
 */
async function cleanup(redis) {
  let cursor = "0";
  do {
    const [nextCursor, foundKeys] = await redis.scan(
      cursor,
      "MATCH",
      `${prefix}:*`,
      "COUNT",
      1000
    );
    cursor = nextCursor;
    if (foundKeys.length > 0) {
      await redis.del(...foundKeys);
    }
  } while (cursor !== "0");
}

// =============================================================================
// 測試組
// =============================================================================

async function testKeyBuilder() {
  console.log("\n--- keyBuilder ---");

  assert(
    keys.userAvailableBalance(USER1).startsWith("x402:v1:test:"),
    "Key 應有 test 前綴"
  );
  assert(
    keys.userAvailableBalance(USER1).includes(USER1),
    "Key 應包含地址"
  );

  // 地址大小寫正規化
  assert(
    keys.userAvailableBalance("0xABCDEF1234567890ABCDEF1234567890ABCDEF12") ===
      keys.userAvailableBalance("0xabcdef1234567890abcdef1234567890abcdef12"),
    "地址應正規化為 lowercase"
  );

  // 無效地址應拋錯
  let threw = false;
  try {
    keys.userAvailableBalance("invalid");
  } catch {
    threw = true;
  }
  assert(threw, "無效地址應拋出錯誤");
}

async function testBalanceService() {
  console.log("\n--- balanceService ---");

  // 初始餘額應為 0
  const initial = await balance.getBalance(USER1);
  assert(initial.available === 0n, "初始 available = 0");
  assert(initial.locked === 0n, "初始 locked = 0");

  // 增加可用餘額
  await balance.increaseAvailable(USER1, 1000000);
  const after = await balance.getBalance(USER1);
  assert(after.available === 1000000n, "INCRBY 後 available = 1000000");

  // 轉移到圈存
  const transfer = await balance.transferToLocked(USER1, 500000);
  assert(transfer.success, "transferToLocked 應成功");
  const afterTransfer = await balance.getBalance(USER1);
  assert(afterTransfer.available === 500000n, "轉移後 available = 500000");
  assert(afterTransfer.locked === 500000n, "轉移後 locked = 500000");

  // 餘額不足的轉移應失敗
  const insufficientTransfer = await balance.transferToLocked(USER1, 999999);
  assert(!insufficientTransfer.success, "餘額不足時 transferToLocked 應失敗");
  assert(
    insufficientTransfer.reason === "INSUFFICIENT_BALANCE",
    "失敗原因應為 INSUFFICIENT_BALANCE"
  );

  // 從圈存釋放
  await balance.releaseFromLocked(USER1, 200000);
  const afterRelease = await balance.getBalance(USER1);
  assert(afterRelease.available === 700000n, "釋放後 available = 700000");
  assert(afterRelease.locked === 300000n, "釋放後 locked = 300000");

  // 安全扣減
  const decr = await balance.decreaseAvailable(USER1, 100000);
  assert(decr.success, "安全扣減應成功");
  const failDecr = await balance.decreaseAvailable(USER1, 99999999);
  assert(!failDecr.success, "餘額不足時安全扣減應失敗");
}

async function testMacaroonService() {
  console.log("\n--- macaroonService ---");

  const macaroonId = "test-macaroon-001";

  // 建立圈存
  await macaroon.createLock(
    macaroonId,
    {
      userAddress: USER1,
      providerAddress: PROVIDER1,
      amount: 500000,
      chainId: 11155111,
      serviceId: "chat-completion",
    },
    600
  );

  // 確認存在
  assert(await macaroon.isLocked(macaroonId), "Macaroon 應處於 LOCKED 狀態");

  // 取得資訊
  const lockData = await macaroon.getLock(macaroonId);
  assert(lockData !== null, "getLock 應返回資料");
  assert(lockData.amount === "500000", "金額應為 500000");
  assert(lockData.serviceId === "chat-completion", "serviceId 應正確");

  // TTL
  const ttl = await macaroon.getRemainingTTL(macaroonId);
  assert(ttl > 0 && ttl <= 600, `TTL 應在 0~600 之間, 實際: ${ttl}`);

  // 準備結算用餘額
  const redis = getClient();
  await redis.set(keys.userAvailableBalance(USER1), "0");
  await redis.set(keys.userLockedBalance(USER1), "500000");
  await redis.set(keys.providerPendingBalance(PROVIDER1), "0");

  // 結算
  const settleResult = await macaroon.settle(macaroonId, {
    userAddress: USER1,
    providerAddress: PROVIDER1,
    maxCapAmount: 500000,
    actualAmount: 300000,
  });
  assert(settleResult.success, "結算應成功");

  // 結算後驗證餘額
  const userBal = await balance.getBalance(USER1);
  assert(userBal.available === 200000n, "結算後退款 200000 到 available");
  assert(userBal.locked === 0n, "結算後 locked = 0");

  const providerBal = await provider.getPendingBalance(PROVIDER1);
  assert(providerBal === 300000n, "供應商 pending = 300000");

  // 二次結算應失敗 (冪等保護)
  // 需要重建 macaroon lock 才能測試冪等鎖
  assert(await macaroon.isSettled(macaroonId), "應標記為已結算");
  const dupeSettle = await macaroon.settle(macaroonId, {
    userAddress: USER1,
    providerAddress: PROVIDER1,
    maxCapAmount: 500000,
    actualAmount: 300000,
  });
  assert(!dupeSettle.success, "二次結算應失敗");
  assert(
    dupeSettle.reason === "ALREADY_SETTLED",
    "失敗原因應為 ALREADY_SETTLED"
  );
}

async function testProviderService() {
  console.log("\n--- providerService ---");

  // 活躍供應商索引
  await provider.addActiveProvider(PROVIDER1, 1000000);
  await provider.addActiveProvider(PROVIDER2, 2000000);

  const list = await provider.listActiveProviders(0, 10);
  assert(list.length === 2, "應有 2 個活躍供應商");
  assert(
    list[0].address === PROVIDER2.toLowerCase(),
    "第一個應是質押金額較高的 PROVIDER2"
  );

  const count = await provider.countActiveProviders();
  assert(count === 2, "活躍供應商總數 = 2");

  // 鏈別索引
  await provider.addToChainIndex(PROVIDER1, 11155111);
  await provider.addToChainIndex(PROVIDER1, 1);
  await provider.addToChainIndex(PROVIDER2, 11155111);

  const sepoliaProviders = await provider.getProvidersByChain(11155111);
  assert(sepoliaProviders.length === 2, "Sepolia 鏈應有 2 個供應商");

  const mainnetProviders = await provider.getProvidersByChain(1);
  assert(mainnetProviders.length === 1, "Mainnet 應有 1 個供應商");

  // Metadata
  await provider.setMetadata(PROVIDER1, {
    endpointUrl: "https://api.test.com/v1",
    pubKey: "dGVzdA==",
    openapiURI: "ipfs://QmTest",
    stakeAmount: "1000000",
    isActive: "true",
    tags: ["llm", "gpt-4"],
    supportedChains: [1, 11155111],
  });

  const meta = await provider.getMetadata(PROVIDER1);
  assert(meta !== null, "metadata 應存在");
  assert(meta.endpointUrl === "https://api.test.com/v1", "endpointUrl 正確");
  assert(Array.isArray(meta.tags), "tags 應已反序列化為陣列");

  // OpenAPI Spec
  const spec = JSON.stringify({ openapi: "3.0.0", info: { title: "Test" } });
  await provider.setOpenapiSpec(PROVIDER1, spec);
  const cached = await provider.getOpenapiSpec(PROVIDER1);
  assert(cached === spec, "OpenAPI spec 快取應一致");

  // 移除
  await provider.removeActiveProvider(PROVIDER1);
  const afterRemove = await provider.countActiveProviders();
  assert(afterRemove === 1, "移除後剩 1 個供應商");
}

async function testSolverService() {
  console.log("\n--- solverService ---");

  // 流動性
  await solver.setLiquidity(SOLVER1, 10000000);
  const liq = await solver.getLiquidity(SOLVER1);
  assert(liq === 10000000n, "Solver 流動性 = 10000000");

  const decr = await solver.decreaseLiquidity(SOLVER1, 3000000);
  assert(decr.success, "減少流動性應成功");
  assert(decr.balance === 7000000n, "剩餘 = 7000000");

  // 分鏈流動性
  await solver.setChainLiquidity(SOLVER1, 11155111, 5000000);
  const chainLiq = await solver.getChainLiquidity(SOLVER1, 11155111);
  assert(chainLiq === 5000000n, "分鏈流動性 = 5000000");

  // 意圖追蹤
  const intentId =
    "0x" + "a".repeat(64);
  const created = await solver.createIntent(intentId, {
    solverAddress: SOLVER1,
    userAddress: USER1,
    sourceDomain: 0,
    destinationDomain: 6,
    grossAmount: 1000000,
    netAmount: 990000,
    platformFee: 5000,
    solverSpread: 5000,
  });
  assert(created, "建立意圖應成功");

  // 重複建立應失敗 (防重放)
  const dupe = await solver.createIntent(intentId, {
    solverAddress: SOLVER1,
    userAddress: USER1,
    sourceDomain: 0,
    destinationDomain: 6,
    grossAmount: 1000000,
    netAmount: 990000,
    platformFee: 5000,
    solverSpread: 5000,
  });
  assert(!dupe, "重複建立意圖應失敗 (防重放)");

  const intent = await solver.getIntent(intentId);
  assert(intent !== null, "取得意圖應有資料");
  assert(intent.status === "PENDING", "初始狀態應為 PENDING");

  // CCTP attestation
  const msgHash = "0xdeadbeef";
  await solver.cacheAttestation(msgHash, "0xattestationdata");
  const att = await solver.getAttestation(msgHash);
  assert(att === "0xattestationdata", "attestation 快取應一致");
}

async function testNonceService() {
  console.log("\n--- nonceService ---");

  const n1 = await nonce.getAndIncrement(USER1);
  assert(n1 === 1n, "第一次 INCR 應為 1");

  const n2 = await nonce.getAndIncrement(USER1);
  assert(n2 === 2n, "第二次 INCR 應為 2");

  const current = await nonce.getCurrent(USER1);
  assert(current === 2n, "getCurrent 應為 2");

  await nonce.resetTo(USER1, 100);
  const reset = await nonce.getCurrent(USER1);
  assert(reset === 100n, "重設後應為 100");
}

async function testRateLimiter() {
  console.log("\n--- rateLimiter ---");

  // 連續請求 11 次，第 11 次應被拒絕 (auth_macaroon 限制 10 次/分鐘)
  let lastResult;
  for (let i = 0; i < 11; i++) {
    lastResult = await rateLimiter.checkLimit("auth_macaroon", USER2);
  }
  assert(!lastResult.allowed, "第 11 次請求應被拒絕 (429)");
  assert(lastResult.remaining === 0, "remaining 應為 0");
  assert(lastResult.retryAfter > 0, "retryAfter 應 > 0");
}

async function testLockService() {
  console.log("\n--- lockService ---");

  const lockKey = keys.lockUserWithdraw(USER1);

  // 取得鎖
  const { acquired, token } = await lock.acquire(lockKey, 5000);
  assert(acquired, "應成功取得鎖");
  assert(token !== null, "token 不應為 null");

  // 同一 key 再次取得應失敗
  const { acquired: acquired2 } = await lock.acquire(lockKey, 5000);
  assert(!acquired2, "同一 key 不應重複取得鎖");

  // 釋放
  const released = await lock.release(lockKey, token);
  assert(released, "釋放鎖應成功");

  // 用錯誤 token 釋放應失敗
  const { token: token2 } = await lock.acquire(lockKey, 5000);
  const wrongRelease = await lock.release(lockKey, "wrong-token");
  assert(!wrongRelease, "錯誤 token 不應釋放鎖");
  await lock.release(lockKey, token2); // 清理

  // withLock 高階函式
  let executed = false;
  await lock.withLock(lockKey, async () => {
    executed = true;
    return "result";
  });
  assert(executed, "withLock 中的函式應被執行");
}

async function testDisputeService() {
  console.log("\n--- disputeService ---");

  // 凍結
  await dispute.freezeProvider(PROVIDER1, "dispute-001");
  const frozen = await dispute.isProviderFrozen(PROVIDER1);
  assert(frozen.frozen, "供應商應被凍結");
  assert(frozen.disputeIds.includes("dispute-001"), "disputeId 應正確");

  // F8 迴歸：多筆併發爭議時，解除其中一筆不得誤放行
  await dispute.freezeProvider(PROVIDER1, "dispute-002");
  const twoDisputes = await dispute.isProviderFrozen(PROVIDER1);
  assert(twoDisputes.disputeIds.length === 2, "應有 2 筆進行中爭議");

  const afterFirst = await dispute.unfreezeProvider(PROVIDER1, "dispute-002");
  assert(afterFirst.stillFrozen, "另一筆爭議仍進行中，必須維持凍結");
  assert(afterFirst.remaining === 1, "應剩 1 筆爭議");

  // 12.3 迴歸：權威層核對可清除殘留 flag（Indexer 崩潰情境）
  await dispute.freezeProvider(PROVIDER1, "dispute-stale");
  const verified = await dispute.isProviderFrozen(PROVIDER1, {
    // 模擬 PostgreSQL 查詢：只有 dispute-001 仍進行中
    verifyActive: async (id) => id === "dispute-001",
  });
  assert(verified.frozen, "仍有進行中爭議，應維持凍結");
  assert(
    verified.staleCleared.includes("dispute-stale"),
    "已結案的殘留 flag 應被自動清除"
  );
  assert(
    !(await dispute.getActiveDisputeIds(PROVIDER1)).includes("dispute-stale"),
    "殘留 flag 應已從 Redis 移除"
  );

  // fail-closed：verifier 拋錯時維持凍結，不得誤放行資金
  const failClosed = await dispute.isProviderFrozen(PROVIDER1, {
    verifyActive: async () => {
      throw new Error("DB unreachable");
    },
  });
  assert(failClosed.frozen, "verifier 失敗時必須 fail-closed 維持凍結");

  // 狀態快取
  await dispute.setDisputeStatus("dispute-001", {
    status: "EVIDENCE_PERIOD",
    userAddress: USER1,
    providerAddress: PROVIDER1,
    macaroonId: "mac-001",
    disputedAmount: 500000,
    evidenceDeadline: 1716120000,
  });

  const status = await dispute.getDisputeStatus("dispute-001");
  assert(status !== null, "爭議狀態應存在");
  assert(status.status === "EVIDENCE_PERIOD", "狀態應為 EVIDENCE_PERIOD");

  // 更新
  await dispute.updateDisputeStatus("dispute-001", {
    status: "ARBITRATION",
    userEvidenceCount: 2,
  });
  const updated = await dispute.getDisputeStatus("dispute-001");
  assert(updated.status === "ARBITRATION", "更新後狀態應為 ARBITRATION");

  // 解凍最後一筆 → 集合清空，凍結解除
  await dispute.unfreezeProvider(PROVIDER1, "dispute-001");
  const unfrozen = await dispute.isProviderFrozen(PROVIDER1);
  assert(!unfrozen.frozen, "所有爭議結案後不應被凍結");

  // 防呆：不得無差別清空整個凍結集合
  let threw = false;
  try {
    await dispute.unfreezeProvider(PROVIDER1);
  } catch (e) {
    threw = true;
  }
  assert(threw, "unfreezeProvider 未帶 disputeId 應拋錯");
}

async function testIndexerService() {
  console.log("\n--- indexerService ---");

  const chainId = 11155111;
  const txHash = "0xabcdef1234567890";
  const logIndex = 0;

  // 首次標記應成功
  const first = await indexer.markEventProcessed(chainId, txHash, logIndex);
  assert(first, "首次標記應成功");

  // 重複標記應失敗
  const second = await indexer.markEventProcessed(chainId, txHash, logIndex);
  assert(!second, "重複標記應失敗 (冪等保護)");

  // 檢查
  const processed = await indexer.isEventProcessed(chainId, txHash, logIndex);
  assert(processed, "事件應已標記為已處理");

  const unprocessed = await indexer.isEventProcessed(chainId, txHash, 999);
  assert(!unprocessed, "未處理的事件應返回 false");
}

async function testGasService() {
  console.log("\n--- gasService ---");

  const total = await gas.deductGas(USER1, 50000);
  assert(total === 50000n, "累計扣除 = 50000");

  await gas.deductGas(USER1, 30000);
  const after = await gas.getGasDeducted(USER1);
  assert(after === 80000n, "累計扣除 = 80000");

  await gas.resetGasDeducted(USER1);
  const reset = await gas.getGasDeducted(USER1);
  assert(reset === 0n, "重設後 = 0");
}

// =============================================================================
// 執行
// =============================================================================

async function main() {
  console.log("=".repeat(60));
  console.log("  X402 Redis 整合測試");
  console.log(`  前綴: ${prefix}`);
  console.log("=".repeat(60));

  const redis = getClient();
  registerScripts(redis);

  try {
    await redis.ping();
    console.log("\nRedis 連線正常");
  } catch (err) {
    console.error("\n[FATAL] 無法連線到 Redis:", err.message);
    console.error("請確保本地 Redis 已啟動 (預設 localhost:6379)");
    process.exit(1);
  }

  try {
    // 清除舊的測試資料
    await cleanup(redis);

    // 執行所有測試
    await testKeyBuilder();
    await testBalanceService();
    await testMacaroonService();
    await testProviderService();
    await testSolverService();
    await testNonceService();
    await testRateLimiter();
    await testLockService();
    await testDisputeService();
    await testIndexerService();
    await testGasService();

    // 清除測試資料
    await cleanup(redis);

    console.log("\n" + "=".repeat(60));
    console.log(`  結果: ${passed} 通過, ${failed} 失敗`);
    console.log("=".repeat(60));

    if (failed > 0) {
      process.exit(1);
    }
  } catch (err) {
    console.error("\n[FATAL] 測試執行錯誤:", err);
    process.exit(1);
  } finally {
    await disconnect();
  }
}

main();
